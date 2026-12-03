#!/usr/bin/env python3
"""Live smoke test for the brain dump — ONE real request to the Claude API (~1¢).

The test suite proves the logic against a local stub; this proves the wire against
the real thing. Run it once before relying on the feature, and again after
changing the model or the request shape:

    read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY     # hidden prompt: keeps the key out of shell history
    python3 braindump_smoke.py
    KIROS_BRAINDUMP_MODEL=claude-haiku-5-5 python3 braindump_smoke.py

(docs/braindump.md → "Live smoke test" has a one-liner that also unsets the key afterwards.)

What only a live call can settle (each is reported below):
  * the API accepts our request: version header, structured-output schema (an enum
    that includes "?" and ""), `effort`, no sampling params;
  * the refusal-fallback beta is enabled for this organisation (if not, the engine
    drops it and retries — the dump still works, and this script says so);
  * the answer parses, and the model actually files things where a person would.

Dev-only: not shipped in the Docker image. Never prints the key.
"""
import json
import string
import sys
import time
import urllib.error
from datetime import date, timedelta

import braindump
import kiros

BOARD = kiros.parse_board("""# KIROS

## 🎯 Fronts
- [AS-DES] Design · importance:3 · surface:Acme Studio
- [AS-SALE] Sales · importance:4 · surface:Acme Studio
- [NW-APP] App · importance:4 · surface:Northwind
- [NW-MKT] Marketing · importance:3 · surface:Northwind
- [PR-HLTH] Health · importance:3 · surface:Personal

## 🔥 Active set
- [ ] (AS-DES) Send logo concepts to Bluebird Café · est:1h · group:Bluebird Café
- [ ] (AS-SALE) Follow up on the Bluebird quote · est:30m · group:Bluebird Café
- [ ] (NW-APP) Wire up the signup screen · est:2h · group:Onboarding v2
- [ ] (NW-MKT) Draft the launch newsletter · est:2h · group:Growth
- [ ] (NW-APP) Calibrate the depth sensor · est:1h · group:USV - R5
- [ ] (PR-HLTH) Renew the gym membership · est:30m
""")

# Dictation-shaped on purpose: filler, a misheard company ("north wind"), a relative
# deadline, a stated duration, and three unrelated thoughts in one breath.
DUMP = ("ok so um I need to send the revised quote to bluebird cafe by friday, "
        "and the signup screen in the north wind app is still crashing so somebody has to fix that, "
        "oh and book the dentist, that's a quick one, maybe half an hour, "
        "and update the time switch on USV R5, medium importance, to be done in the coming days")

PRICES = {"claude-sonnet-5-5": (2.0, 10.0), "claude-haiku-5-5": (0.10, 0.50), "claude-opus-5-5": (4.0, 20.0)}

KEY_PREFIX = braindump.KEY_PREFIX   # every Anthropic credential starts like this
KEY_ALPHABET = frozenset(string.ascii_letters + string.digits + "-_")
KEY_QUOTES = "\"'`“”‘’"
KEY_MIN_LENGTH = 40                 # a full key is around 100 characters; under this it was cut off


def _odd_kind(char: str):
    """Which kind of not-a-key character this is (None for a legitimate one)."""
    if char in KEY_ALPHABET:
        return None
    if char in KEY_QUOTES:
        return "quotes"
    if char.isspace():
        return "spaces"
    return "control characters" if ord(char) < 32 or ord(char) == 127 else "other symbols"


def key_hint(key: str) -> str:
    """Why the API probably rejected this key, judged from its shape alone.

    Never returns any part of what was entered: this script's output is exactly
    what gets pasted into a chat or an issue when the check fails."""
    if not key.startswith(KEY_PREFIX):
        if KEY_PREFIX in key:
            return "there is extra text before the key (a NAME= prefix, a quote, paste leftovers) — enter the key alone"
        if key.startswith("sk-proj-"):
            return ("that is an OpenAI key (theirs start with sk-proj-) — the brain dump talks to Claude and needs "
                    "an Anthropic API key from the Claude Console")
        if key.startswith("sk-"):
            return "that looks like another provider's key — Anthropic's start with %s" % KEY_PREFIX
        return "that does not look like an Anthropic API key (they start with %s) — wrong clipboard?" % KEY_PREFIX
    odd = sorted({kind for kind in map(_odd_kind, key) if kind})
    if odd:
        return "the key contains %s — a key is only letters, digits, - and _" % " and ".join(odd)
    if key.startswith((KEY_PREFIX + "oat", KEY_PREFIX + "ort")):
        return "that is a sign-in (OAuth) token, not an API key — create an API key in the Claude Console"
    if key.startswith(KEY_PREFIX + "admin"):
        return "that is an Admin key: it manages the organisation and cannot send messages — create a normal API key"
    if len(key) < KEY_MIN_LENGTH:
        return "the key looks cut off (%d characters; a full one is around 100)" % len(key)
    return ("the key has the right shape (%d characters) — so it is mistyped, revoked, or its workspace is gone: "
            "create a fresh one in the Claude Console" % len(key))


class Recorder:
    """Wraps the real transport to note each attempt (status, timing, whether it
    carried the fallback) and keep the last successful body for the usage report."""

    def __init__(self, inner):
        self.inner, self.attempts, self.last_ok = inner, [], None

    def __call__(self, method, url, headers, body, timeout):
        started = time.time()
        try:
            status, raw = self.inner(method, url, headers, body, timeout)
        except urllib.error.HTTPError as e:
            status, raw = e.code, e.read()
            e.close()
        self.attempts.append({"status": status, "ms": round((time.time() - started) * 1000),
                              "fallback": "fallbacks" in json.loads(body)})
        if status == 200:
            self.last_ok = json.loads(raw)
        return status, raw


def next_weekday(today: date, weekday: int) -> date:
    return today + timedelta(days=(weekday - today.weekday()) % 7 or 7)


def main() -> int:
    if not braindump.api_key():
        print("Set ANTHROPIC_API_KEY first (this script makes one real, billed request).")
        return 2
    problem = braindump.key_problem()
    if problem:                                           # somebody else's secret: it stays here
        print("NOT SENT  %s" % problem)
        print("          %s" % key_hint(braindump.api_key()))
        return 2
    today, model = date.today(), braindump.model_name()
    print("model: %s   base: %s   today: %s" % (model, braindump.base_url(), today.strftime("%A %Y-%m-%d")))
    recorder = Recorder(braindump.client_from_env()._urllib_transport)
    client = braindump.client_from_env(transport=recorder)
    try:
        tasks = braindump.extract_tasks(client, DUMP, braindump.board_context(BOARD), today)
    except braindump.BraindumpError as err:
        for a in recorder.attempts:
            print("  attempt → HTTP %s in %d ms (fallback: %s)" % (a["status"], a["ms"], a["fallback"]))
        print("FAIL  %s" % err)
        if err.kind == "auth" and err.status == 401:      # the key itself was refused: say why, never the key
            print("      %s" % key_hint(braindump.api_key()))
        return 1

    for a in recorder.attempts:
        print("  attempt → HTTP %s in %d ms (fallback: %s)" % (a["status"], a["ms"], a["fallback"]))
    print("PASS  the API accepted the request and the answer parsed (%d tasks)" % len(tasks))

    served = recorder.attempts[-1]
    if model in braindump.FALLBACK_MODELS:
        print("%s  refusal-fallback beta %s" % (("PASS", "is enabled for this organisation") if served["fallback"]
                                                else ("NOTE", "was rejected — the engine dropped it and retried (dumps still work)")))
    msg = recorder.last_ok or {}
    usage = msg.get("usage") or {}
    tokens_in, tokens_out = usage.get("input_tokens", 0), usage.get("output_tokens", 0)
    cost = PRICES.get(model)
    print("  served by %s · stop_reason %s · blocks %s" % (msg.get("model"), msg.get("stop_reason"),
                                                         [b.get("type") for b in msg.get("content", [])]))
    print("  tokens in/out: %s / %s%s" % (tokens_in, tokens_out,
          "  ≈ $%.4f" % ((tokens_in * cost[0] + tokens_out * cost[1]) / 1e6) if cost else ""))

    print("\ntasks:")
    for t in tasks:
        print("  - %-48s front=%-8s project=%-14s due=%-10s est=%-4s imp=%s urg=%s" % (
            t["title"][:48], t["front"] or "(none)", t["project"] or "-", t["due"] or "-", t["est"] or "-",
            t["importance"] or "-", t["urgency"] or "-"))

    # Judgement calls — a miss here is a prompt/model-quality signal, not a broken wire.
    friday = next_weekday(today, 4).isoformat()
    quote = next((t for t in tasks if "quote" in t["title"].lower()), None)
    crash = next((t for t in tasks if any(w in t["title"].lower() for w in ("signup", "crash"))), None)
    dentist = next((t for t in tasks if "dentist" in t["title"].lower()), None)
    switch = next((t for t in tasks if "switch" in t["title"].lower()), None)
    expectations = [
        ("four separate thoughts → at least four tasks", len(tasks) >= 4),
        ("the quote is filed under Acme Studio › Sales", bool(quote) and quote["front"] == "AS-SALE"),
        ("…with the existing project's exact spelling", bool(quote) and quote["project"] == "Bluebird Café"),
        ("…and 'by friday' resolved to %s" % friday, bool(quote) and quote["due"] == friday),
        ("misheard 'north wind app' → Northwind › App", bool(crash) and crash["front"] == "NW-APP"),
        ("the dentist is Personal › Health, or left unsorted", bool(dentist) and dentist["front"] in ("PR-HLTH", "")),
        ("'half an hour' → est 30m", bool(dentist) and dentist["est"] == "30m"),
        ("loosely spoken 'USV R5' → the listed project 'USV - R5'", bool(switch) and switch["project"] == "USV - R5"),
        ("…and the project settles the company (a Northwind category)", bool(switch) and switch["front"].startswith("NW-")),
        ("'medium importance' → importance 3", bool(switch) and switch["importance"] == 3),
        ("'in the coming days' → urgency 3", bool(switch) and switch["urgency"] == 3),
        ("nothing stated → no priority set", bool(dentist) and dentist["importance"] is None),
    ]
    print("\nexpectations:")
    for label, ok in expectations:
        print("  %s  %s" % ("ok  " if ok else "MISS", label))
    return 0


if __name__ == "__main__":
    sys.exit(main())
