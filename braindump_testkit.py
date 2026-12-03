"""Test doubles shared by the brain-dump test modules (not a test module itself,
and not shipped in the Docker image).

  message / task / api_error  — Claude Messages API bodies, built by hand
  FakeTransport / client_with — stands in for urllib inside ClaudeClient
  FakeClock                   — a monotonic clock the test moves by hand
  FakeClaude                  — a real local HTTP server posing as api.anthropic.com
"""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import braindump


def message(tasks=None, *, stop_reason="end_turn", text=None, leading=()):
    """A Messages API response body carrying `tasks` as structured-output JSON."""
    body = text if text is not None else json.dumps({"tasks": tasks or []})
    content = list(leading) + [{"type": "text", "text": body}]
    return {"id": "msg_test", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5",
            "content": content, "stop_reason": stop_reason,
            "usage": {"input_tokens": 10, "output_tokens": 10}}


def task(title="Send the quote", front="AS-SALE", project="", due="", est="", note="",
         importance="", urgency=""):
    return {"title": title, "front": front, "project": project, "due": due, "est": est, "note": note,
            "importance": importance, "urgency": urgency}


class FakeTransport:
    """Stands in for urllib: records every call, replays queued (status, body)
    pairs — or raises a queued exception — and repeats the last one after that."""

    def __init__(self, *responses):
        self.responses = list(responses) or [(200, message([task()]))]
        self.calls = []

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append({"method": method, "url": url, "headers": dict(headers),
                           "json": json.loads(body.decode("utf-8")), "timeout": timeout})
        nxt = self.responses.pop(0) if len(self.responses) > 1 else self.responses[0]
        if isinstance(nxt, Exception):
            raise nxt
        status, payload = nxt
        raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode("utf-8")
        return status, raw


def api_error(etype, msg="nope"):
    return {"type": "error", "error": {"type": etype, "message": msg}, "request_id": "req_test"}


def client_with(*responses):
    transport = FakeTransport(*responses)
    return braindump.ClaudeClient("sk-test-key", base="http://claude.test", transport=transport), transport



class FakeClock:
    """A monotonic clock the test moves by hand: each `tick` is the time one
    upstream attempt appears to take."""

    def __init__(self, *ticks):
        self.now, self.ticks = 1000.0, list(ticks)

    def __call__(self):
        return self.now

    def advance(self):
        self.now += self.ticks.pop(0) if self.ticks else 0.0



class FakeClaude:
    """A local stand-in for api.anthropic.com. Records every request it receives
    and answers with the queued (status, body) pairs first, then with a normal
    structured-output message carrying `self.tasks`. `hold()` makes it block
    mid-request so a test can observe what the app does while Claude is slow."""

    def __init__(self):
        self.requests = []
        self.queue = []
        self.tasks = [task()]
        self.gate = threading.Event()
        self.gate.set()
        self.arrived = threading.Event()
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0) or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
                stub.requests.append({"path": self.path, "json": payload,
                                      "headers": {k.lower(): v for k, v in self.headers.items()}})
                stub.arrived.set()
                stub.gate.wait(timeout=10)
                status, body = stub.queue.pop(0) if stub.queue else (200, message(stub.tasks))
                raw = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def reset(self):
        self.requests.clear()
        self.queue.clear()
        self.tasks = [task()]
        self.gate.set()
        self.arrived.clear()

    def hold(self):
        self.arrived.clear()
        self.gate.clear()

    def stop(self):
        self.gate.set()
        self.server.shutdown()
        self.server.server_close()

