"""End-to-end tests for the brain-dump endpoints: the real app (a subprocess)
talking to a local fake Claude API over real HTTP.

Covers what only the whole stack can show — auth/CSRF/mode gating, tenant
isolation, what actually lands on the board, idempotent replay, undo, and that a
slow Claude never blocks the user's other writes. Engine logic is unit-tested in
test_braindump.py.

Run:  python3 -m unittest -v test_braindump_http
"""
import json
import os
import threading
import time
import unittest
import urllib.request
from datetime import date, timedelta

import braindump
from braindump_testkit import FakeClaude, api_error, message, task
# Reuse the real-HTTP harness (subprocess app + cookie-jar Client) verbatim.
from test_isolation import Client, _ServerCase


ROUTES = ("/api/braindump", "/api/braindump/status", "/api/braindump/undo")


class _BraindumpServerCase(_ServerCase):
    """Boots the app with brain dump ON and its API base pointed at a FakeClaude.
    The env is patched only while the subprocess is spawned (it inherits a copy)."""
    MODE = "all"
    API_KEY = "sk-test-SECRET-key"
    RATE_MAX = "1000"

    @classmethod
    def setUpClass(cls):
        cls.claude = FakeClaude()
        overrides = {"KIROS_BRAINDUMP": cls.MODE, "ANTHROPIC_API_KEY": cls.API_KEY,
                     "KIROS_BRAINDUMP_BASE": "http://127.0.0.1:%d" % cls.claude.port,
                     "KIROS_BRAINDUMP_RATE_MAX": cls.RATE_MAX, "KIROS_BRAINDUMP_MODEL": ""}
        saved = {k: os.environ.get(k) for k in overrides}
        os.environ.update(overrides)
        try:
            super().setUpClass()
        finally:
            for k, v in saved.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        cls._ids = 0
        cls.user = cls.signup("dump@x.co")            # first signup bootstraps the admin
        cls.other = cls.signup("dump_other@x.co")

    @classmethod
    def tearDownClass(cls):
        cls.claude.stop()
        super().tearDownClass()

    @classmethod
    def signup(cls, email: str) -> Client:
        c = Client(cls.base)
        status, _ = c.post("/api/auth/signup", {"email": email, "name": "T", "password": "password1"},
                           with_csrf=False)
        assert status == 200, "signup failed for %s" % email
        return c

    def setUp(self):
        self.claude.reset()

    def new_id(self) -> str:
        type(self)._ids += 1
        return "%016x" % type(self)._ids

    def dump(self, client: Client, text="send the quote to bluebird and book the dentist", dump_id=None, **extra):
        return client.post("/api/braindump", {"text": text, "dump_id": dump_id or self.new_id(), **extra})

    @staticmethod
    def rows(client: Client, dump_id: str) -> list:
        prefix = "kiros:braindump:%s:" % dump_id
        return [r for r in client.get("/api/tasks")[1]["tasks"] if (r["url"] or "").startswith(prefix)]


class TestBraindumpEndpoint(_BraindumpServerCase):
    def test_me_advertises_the_feature(self):
        self.assertIs(self.user.get("/api/me")[1]["braindump"], True)

    def test_a_dump_becomes_categorised_inbox_tasks(self):
        self.claude.tasks = [
            task("Send revised quote to Bluebird", "AS-SALE", "Bluebird Café", "2026-12-04", "30m", "They pushed back on price."),
            task("Book the dentist", braindump.UNSURE),
        ]
        dump_id = self.new_id()
        users_today = (date.today() + timedelta(days=1)).isoformat()           # e.g. Bali, ahead of a UTC server
        status, body = self.dump(self.user, dump_id=dump_id, today=users_today)
        self.assertEqual(status, 200)
        self.assertEqual((body["ok"], body["created"], body["replayed"], body["dump_id"]), (True, 2, False, dump_id))

        first, second = body["tasks"]
        self.assertEqual((first["idx"], first["title"], first["front"], first["company"], first["frontName"]),
                         (0, "Send revised quote to Bluebird", "AS-SALE", "Acme Studio", "Sales"))
        self.assertEqual((first["group"], first["due"], first["est"], first["lane"]),
                         ("Bluebird Café", "2026-12-04", "30m", "inbox"))
        self.assertEqual(first["url"], "kiros:braindump:%s:0" % dump_id)
        self.assertTrue(first["raw"].startswith("- [ ] (AS-SALE) Send revised quote to Bluebird"))
        self.assertEqual((second["idx"], second["title"], second["front"], second["company"]),
                         (1, "Book the dentist", "", ""))

        # …and they are really on the board, in the Inbox, as the response says.
        rows = {r["url"]: r for r in self.rows(self.user, dump_id)}
        row = rows["kiros:braindump:%s:0" % dump_id]
        self.assertEqual((row["lane"], row["front"], row["group"], row["due"], row["est"]),
                         ("inbox", "AS-SALE", "Bluebird Café", "2026-12-04", "30m"))
        self.assertEqual(row["description"], "They pushed back on price.")     # the note → description sidecar
        self.assertEqual(row["added"], users_today)                            # stamped with the USER's date
        self.assertEqual(rows["kiros:braindump:%s:1" % dump_id]["lane"], "inbox")

    def test_priority_is_set_only_when_the_dump_stated_one(self):
        self.claude.tasks = [task("Plain"), task("Ranked", importance="3", urgency="5")]
        dump_id = self.new_id()
        self.dump(self.user, dump_id=dump_id)
        rows = {r["title"]: r for r in self.rows(self.user, dump_id)}
        self.assertEqual((rows["Plain"]["importance"], rows["Plain"]["urgency"]), (None, None))   # inherits its category
        self.assertEqual((rows["Ranked"]["importance"], rows["Ranked"]["urgency"]), (3, 5))

    def test_tasks_keep_their_spoken_order_in_the_board_file(self):
        self.claude.tasks = [task("First thing"), task("Second thing"), task("Third thing")]
        dump_id = self.new_id()
        self.dump(self.user, dump_id=dump_id)
        self.assertEqual([r["title"] for r in self.rows(self.user, dump_id)],
                         ["First thing", "Second thing", "Third thing"])

    def test_claude_is_sent_this_users_taxonomy_and_nobody_elses(self):
        self.other.post("/api/task/save", {"fields": {"title": "ZEBRA-SECRET audit", "front": "PR-HOME", "est": "1h"},
                                           "lane": "active"})
        self.dump(self.user, text="email the accountant")
        req = self.claude.requests[-1]
        self.assertEqual(req["path"], "/v1/messages")
        self.assertEqual(req["headers"]["x-api-key"], self.API_KEY)
        self.assertEqual(req["headers"]["anthropic-version"], braindump.API_VERSION)
        self.assertEqual(req["headers"]["anthropic-beta"], braindump.FALLBACK_BETA)
        self.assertEqual((req["json"]["model"], req["json"]["fallbacks"]), ("claude-sonnet-5-5", "default"))
        prompt = req["json"]["messages"][0]["content"]
        self.assertIn("<dump>\nemail the accountant\n</dump>", prompt)
        self.assertIn("AS-SALE — Acme Studio › Sales", prompt)
        self.assertIn("Follow up on the Bluebird quote", prompt)                 # an example title from the board
        self.assertNotIn("ZEBRA-SECRET", prompt)

    def test_the_clients_local_date_is_used_when_plausible(self):
        tomorrow = date.fromordinal(date.today().toordinal() + 1)                # ahead of a UTC server
        self.dump(self.user, today=tomorrow.isoformat())
        self.assertIn(tomorrow.strftime("%A, %Y-%m-%d"), self.claude.requests[-1]["json"]["messages"][0]["content"])
        self.dump(self.user, today="1999-01-01")                                 # nonsense → the server's own date
        self.assertNotIn("1999", self.claude.requests[-1]["json"]["messages"][0]["content"])

    def test_retrying_a_dump_replays_it_instead_of_duplicating(self):
        self.claude.tasks = [task("One"), task("Two")]
        dump_id = self.new_id()
        first = self.dump(self.user, dump_id=dump_id)[1]
        status, again = self.dump(self.user, dump_id=dump_id)
        self.assertEqual(status, 200)
        self.assertEqual((again["created"], again["replayed"]), (0, True))
        self.assertEqual([t["url"] for t in again["tasks"]], [t["url"] for t in first["tasks"]])
        self.assertEqual(len(self.rows(self.user, dump_id)), 2)
        self.assertEqual(len(self.claude.requests), 1)                           # the retry cost nothing

    def test_a_dump_with_nothing_actionable_writes_nothing(self):
        self.claude.tasks = []
        before = len(self.user.get("/api/tasks")[1]["tasks"])
        status, body = self.dump(self.user, text="um, hmm, never mind")
        self.assertEqual((status, body["ok"], body["created"], body["tasks"]), (200, True, 0, []))
        self.assertEqual(len(self.user.get("/api/tasks")[1]["tasks"]), before)

    def test_the_model_cannot_invent_a_category_or_break_the_board(self):
        fronts_before = self.user.get("/api/tasks")[1]["fronts"]
        self.claude.tasks = [task("Evil\n## 🔥 Hacked\n- [ ] injected · url:evil · importance:5", "XX-FAKE",
                                  project="Ghost · project\nline")]
        dump_id = self.new_id()
        status, body = self.dump(self.user, dump_id=dump_id)
        self.assertEqual(status, 200)
        data = self.user.get("/api/tasks")[1]
        self.assertEqual(data["fronts"], fronts_before)                          # taxonomy untouched
        row = self.rows(self.user, dump_id)[0]
        self.assertEqual((row["front"], row["lane"], row["importance"]), ("", "inbox", None))
        self.assertNotIn("\n", row["title"])
        self.assertNotIn("·", row["group"])
        self.assertEqual(len(self.rows(self.user, dump_id)), 1)                  # one line in → one task out
        self.assertNotIn("injected", [r["title"] for r in data["tasks"]])

    def test_a_slow_claude_does_not_block_the_users_other_writes(self):
        self.claude.hold()
        result = {}
        worker = threading.Thread(target=lambda: result.update(dump=self.dump(self.user)))
        worker.start()
        try:
            self.assertTrue(self.claude.arrived.wait(timeout=5), "the dump never reached Claude")
            status, _ = self.user.post("/api/task/save", {"fields": {"title": "Saved while Claude is thinking",
                                                                    "front": "PR-HOME", "est": "1h"}, "lane": "active"})
            self.assertEqual(status, 200)                                        # would time out if the lock were held
        finally:
            self.claude.gate.set()
            worker.join(timeout=10)
        self.assertEqual(result["dump"][0], 200)

    def test_only_one_dump_per_user_runs_at_a_time(self):
        # A retry fired while the first attempt is still at Claude (a double tap, a
        # reconnect after a dropped response) must wait for it — never pay twice.
        self.claude.hold()
        dump_id = self.new_id()
        result = {}
        worker = threading.Thread(target=lambda: result.update(first=self.dump(self.user, dump_id=dump_id)))
        worker.start()
        try:
            self.assertTrue(self.claude.arrived.wait(timeout=5), "the dump never reached Claude")
            status, body = self.dump(self.user, dump_id=dump_id)                 # the same dump, still running
            self.assertEqual((status, body["ok"], body["kind"]), (409, False, "in_progress"))
            self.assertEqual(self.dump(self.user)[0], 409)                       # a different dump waits its turn too
        finally:
            self.claude.gate.set()
            worker.join(timeout=10)
        self.assertEqual(result["first"][0], 200)
        self.assertEqual(self.dump(self.user, dump_id=dump_id)[1]["replayed"], True)   # the retry now replays…
        self.assertEqual(len(self.claude.requests), 1)                           # …and Claude was paid exactly once
        self.assertEqual(self.dump(self.user)[0], 200)                           # the slot is free again

    def test_status_says_whether_a_dump_landed_without_calling_claude(self):
        # What a client asks after losing the response (app suspended mid-sort): free,
        # and it must never start a sort on its own.
        dump_id = self.new_id()
        status, body = self.user.post("/api/braindump/status", {"dump_id": dump_id})
        self.assertEqual((status, body["ok"], body["replayed"], body["tasks"]), (200, True, False, []))
        self.claude.tasks = [task("Landed one"), task("Landed two")]
        self.dump(self.user, dump_id=dump_id)
        calls_after_the_dump = len(self.claude.requests)

        status, body = self.user.post("/api/braindump/status", {"dump_id": dump_id})
        self.assertEqual((status, body["replayed"]), (200, True))
        self.assertEqual([t["title"] for t in body["tasks"]], ["Landed one", "Landed two"])
        self.assertEqual(self.other.post("/api/braindump/status", {"dump_id": dump_id})[1]["tasks"], [])   # per user
        self.assertEqual(self.user.post("/api/braindump/status", {"dump_id": "nope"})[0], 400)
        self.assertEqual(len(self.claude.requests), calls_after_the_dump)

    def test_a_replay_reports_each_tasks_original_position(self):
        self.claude.tasks = [task("Zero"), task("One"), task("Two")]
        dump_id = self.new_id()
        first = self.dump(self.user, dump_id=dump_id)[1]["tasks"][0]
        self.assertEqual(self.user.post("/api/task/delete", {"raw": first["raw"]})[0], 200)
        again = self.dump(self.user, dump_id=dump_id)[1]
        self.assertEqual([(t["idx"], t["title"]) for t in again["tasks"]], [(1, "One"), (2, "Two")])

    def test_undo_removes_only_that_dumps_tasks_still_open_in_the_inbox(self):
        self.claude.tasks = [task("Keep me, I was triaged"), task("Remove me")]
        dump_id = self.new_id()
        kept = self.dump(self.user, dump_id=dump_id)[1]["tasks"][0]
        untouched_before = len(self.user.get("/api/tasks")[1]["tasks"])
        # Triage one of them out of the Inbox before undoing.
        self.assertEqual(self.user.post("/api/task/save", {
            "fields": {"title": kept["title"], "front": "", "est": kept["est"], "url": kept["url"], "added": kept["added"]},
            "lane": "active", "originalRaw": kept["raw"], "moved": True})[0], 200)

        self.assertEqual(self.other.post("/api/braindump/undo", {"dump_id": dump_id})[1], {"ok": True, "removed": 0})
        self.assertEqual(self.user.post("/api/braindump/undo", {"dump_id": dump_id})[1], {"ok": True, "removed": 1})
        left = self.rows(self.user, dump_id)
        self.assertEqual([(r["title"], r["lane"]) for r in left], [("Keep me, I was triaged", "active")])
        self.assertEqual(len(self.user.get("/api/tasks")[1]["tasks"]), untouched_before - 1)
        self.assertEqual(self.user.post("/api/braindump/undo", {"dump_id": dump_id})[1], {"ok": True, "removed": 0})

    def test_undo_drops_the_removed_tasks_notes(self):
        self.claude.tasks = [task("With a note", note="remember the invoice number")]
        dump_id = self.new_id()
        self.dump(self.user, dump_id=dump_id)
        self.user.post("/api/braindump/undo", {"dump_id": dump_id})
        # Re-create a task under the same key: no stale description may resurface.
        self.claude.tasks = [task("Fresh, no note")]
        self.dump(self.user, dump_id=dump_id)
        self.assertEqual(self.rows(self.user, dump_id)[0]["description"], "")

    def test_one_users_dump_never_reaches_another_users_board(self):
        dump_id = self.new_id()
        self.dump(self.user, dump_id=dump_id)
        self.assertEqual(len(self.rows(self.user, dump_id)), 1)
        self.assertEqual(self.rows(self.other, dump_id), [])

    def test_rejects_bad_input_without_calling_claude(self):
        cases = [
            ({"text": "   ", "dump_id": self.new_id()}, 400, "invalid"),
            ({"text": "ok", "dump_id": "../../etc"}, 400, "invalid"),
            ({"text": "ok", "dump_id": "abc"}, 400, "invalid"),
            ({"text": "ok"}, 400, "invalid"),
            ({"text": "ok", "dump_id": "abcdef12\n"}, 400, "invalid"),          # `$` would have let the newline through
            ({"text": "ok", "dump_id": 12345678}, 400, "invalid"),
            ({"text": ["not", "a", "string"], "dump_id": self.new_id()}, 400, "invalid"),
            ({"text": {"nested": "object"}, "dump_id": self.new_id()}, 400, "invalid"),
            ({"text": 42, "dump_id": self.new_id()}, 400, "invalid"),
            ({"text": "x" * (braindump.MAX_DUMP_CHARS + 1), "dump_id": self.new_id()}, 413, "too_long"),
        ]
        for payload, want_status, want_kind in cases:
            status, body = self.user.post("/api/braindump", payload)
            self.assertEqual((status, body["ok"], body["kind"]), (want_status, False, want_kind))
            self.assertTrue(body["error"])
        for bad_id in ("nope", "abcdef12\n", 12345678, None):
            self.assertEqual(self.user.post("/api/braindump/undo", {"dump_id": bad_id})[0], 400)
        self.assertEqual(self.claude.requests, [])

    def test_requires_a_session_and_a_csrf_token(self):
        payload = {"text": "ok", "dump_id": self.new_id()}
        for path in ROUTES:
            self.assertEqual(Client(self.base).post(path, payload)[0], 401)
            self.assertEqual(self.user.post(path, payload, with_csrf=False)[0], 403)
        self.assertEqual(self.claude.requests, [])

    def test_upstream_failures_write_nothing_and_explain_themselves_safely(self):
        overloaded = (529, api_error("overloaded_error", "Overloaded"))
        cases = [
            ([(401, api_error("authentication_error", "invalid x-api-key"))], 502, "auth"),
            ([overloaded, overloaded], 503, "busy"),
            ([(200, {"content": [], "stop_reason": "refusal"})], 422, "refused"),
            ([(200, message(text='{"tasks": [{"title": "Half', stop_reason="max_tokens"))], 422, "truncated"),
            ([(200, message(text="not json at all"))], 502, "malformed"),
            ([(400, api_error("invalid_request_error", "bad")), (400, api_error("invalid_request_error", "still bad"))], 502, "upstream"),
        ]
        before = len(self.user.get("/api/tasks")[1]["tasks"])
        for queue, want_status, want_kind in cases:
            self.claude.reset()
            self.claude.queue = list(queue)
            status, body = self.dump(self.user)
            self.assertEqual((status, body["ok"], body["kind"]), (want_status, False, want_kind), body)
            self.assertTrue(body["error"])
            self.assertNotIn(self.API_KEY, json.dumps(body))
            self.assertNotIn("x-api-key", json.dumps(body))                      # upstream detail stays in the server log
        self.assertEqual(len(self.user.get("/api/tasks")[1]["tasks"]), before)

    def test_a_transient_overload_is_retried_transparently(self):
        self.claude.queue = [(529, api_error("overloaded_error", "Overloaded"))]
        status, body = self.dump(self.user)
        self.assertEqual((status, body["created"]), (200, 1))
        self.assertEqual(len(self.claude.requests), 2)

    def test_the_api_key_is_never_sent_to_the_browser(self):
        dump_id = self.new_id()
        seen = [self.dump(self.user, dump_id=dump_id)[1], self.user.get("/api/me")[1],
                self.user.get("/api/tasks")[1], self.user.post("/api/braindump/status", {"dump_id": dump_id})[1],
                self.user.post("/api/braindump/undo", {"dump_id": dump_id})[1]]
        self.assertNotIn(self.API_KEY, json.dumps(seen))


class TestBraindumpRateLimit(_BraindumpServerCase):
    RATE_MAX = "2"

    def test_caps_dumps_per_user_but_not_free_replays(self):
        first_id = self.new_id()
        self.assertEqual(self.dump(self.user, dump_id=first_id)[0], 200)
        self.assertEqual(self.dump(self.user)[0], 200)
        status, body = self.dump(self.user)
        self.assertEqual((status, body["kind"]), (429, "rate_limited"))
        self.assertEqual(len(self.claude.requests), 2)                           # the third never reached Claude
        self.assertEqual(self.dump(self.user, dump_id=first_id)[1]["replayed"], True)   # replays cost nothing
        self.assertEqual(self.dump(self.other)[0], 200)                          # limits are per user


class TestBraindumpAdminOnly(_BraindumpServerCase):
    MODE = "admin"

    def test_only_admins_see_and_use_it(self):
        self.assertIs(self.user.get("/api/me")[1]["braindump"], True)            # first signup = admin
        self.assertIs(self.other.get("/api/me")[1]["braindump"], False)
        self.assertEqual(self.dump(self.user)[0], 200)
        payload = {"text": "ok", "dump_id": self.new_id()}
        for path in ROUTES:
            self.assertEqual(self.other.post(path, payload)[0], 404)
        self.assertEqual(len(self.claude.requests), 1)


class TestBraindumpWithoutKey(_BraindumpServerCase):
    API_KEY = ""

    def test_is_hidden_and_reports_unconfigured(self):
        self.assertIs(self.user.get("/api/me")[1]["braindump"], False)
        status, body = self.dump(self.user)
        self.assertEqual((status, body["kind"]), (503, "unconfigured"))
        self.assertEqual(self.claude.requests, [])


class TestBraindumpOff(_BraindumpServerCase):
    MODE = ""

    def test_is_off_by_default(self):
        self.assertIs(self.user.get("/api/me")[1]["braindump"], False)
        payload = {"text": "ok", "dump_id": self.new_id()}
        for path in ROUTES:
            self.assertEqual(self.user.post(path, payload)[0], 404)
        self.assertEqual(self.claude.requests, [])


class TestIngestStillWorks(_BraindumpServerCase):
    """The SolWhisper ingest and the brain dump share one inbox writer; the two url
    namespaces must stay separate and neither path may break the other."""

    def test_both_paths_write_through_the_shared_writer(self):
        token = self.user.post("/api/token/create", {})[1]["token"]
        req = urllib.request.Request(self.base + "/api/ingest/tasks", method="POST",
                                     data=json.dumps({"meeting_id": "m1", "tasks": [{"idx": 0, "title": "From a meeting"}]}).encode(),
                                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + token})
        with urllib.request.urlopen(req, timeout=5) as r:
            self.assertEqual(json.loads(r.read())["created"], 1)
        dump_id = self.new_id()
        self.assertEqual(self.dump(self.user, dump_id=dump_id)[1]["created"], 1)
        urls = {r["url"] for r in self.user.get("/api/tasks")[1]["tasks"] if r["url"]}
        self.assertIn("solwhisper:m1:0", urls)
        self.assertIn("kiros:braindump:%s:0" % dump_id, urls)




if __name__ == "__main__":
    unittest.main()
