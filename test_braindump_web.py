"""In-process tests for the brain dump's web layer (the helpers and handler paths
in kiros_web.py that are awkward or impossible to reach over real HTTP: a failing
disk, an engine bug, the exact write the board receives).

No server boot: the handler's HTTP plumbing is stubbed (as in test_offline_sw.py)
and the Claude call is patched out. The end-to-end behaviour is covered in
test_braindump_http.py.

Run:  python3 -m unittest -v test_braindump_web
"""
import contextlib
import io
import os
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest import mock

_TMP = tempfile.mkdtemp(prefix="kiros-braindump-web-")
os.environ["KIROS_DATA"] = _TMP      # before the import (kiros_web reads it at load); never a real data dir

import braindump  # noqa: E402
import kiros  # noqa: E402
import kiros_web as web  # noqa: E402
from braindump_testkit import task  # noqa: E402

DUMP = "0123456789abcdef"
TODAY = date(2026, 12, 2)


def member(uid, admin=False):
    """The signed-in user as the route handlers receive it (the columns they read)."""
    return {"id": uid, "is_admin": 1 if admin else 0}


class _Handler(web.Handler):
    """HTTP plumbing stubbed: _json captures (status, payload) instead of writing."""

    def __init__(self):
        self.sent = None

    def _json(self, payload, status=200, cookies=None):
        self.sent = (status, payload)


class _UserCase(unittest.TestCase):
    """A fresh user (starter board) per test, under the temp data dir."""
    counter = 0

    def setUp(self):
        _UserCase.counter += 1
        self.uid = "braindump-web-%d" % _UserCase.counter
        web.ensure_user_data(self.uid)
        self.board_path = web.board_file(self.uid)

    def board(self):
        return kiros.parse_board(self.board_path.read_text(encoding="utf-8"))

    def specs(self, *titles, dump_id=DUMP):
        return web.braindump_specs([task(t) for t in titles], dump_id, TODAY)

    def inbox_titles(self):
        return [t.title for t in self.board().sections.get("inbox", [])]


class TestHelpers(unittest.TestCase):
    def test_env_int_falls_back_on_garbage_and_never_goes_below_one(self):
        with mock.patch.dict(os.environ, {"X_INT": "7", "X_BAD": "lots", "X_ZERO": "0", "X_EMPTY": ""}):
            self.assertEqual(web._env_int("X_INT", 20), 7)
            self.assertEqual(web._env_int("X_BAD", 20), 20)
            self.assertEqual(web._env_int("X_EMPTY", 20), 20)
            self.assertEqual(web._env_int("X_ZERO", 20), 1)
            self.assertEqual(web._env_int("X_UNSET_%d" % os.getpid(), 20), 20)

    def test_mode_decides_who_may_use_it(self):
        admin, member = {"is_admin": 1}, {"is_admin": 0}
        for mode, want in (("all", (True, True)), ("admin", (True, False)), ("", (False, False)),
                           ("1", (False, False)), ("true", (False, False))):
            with mock.patch.object(web, "BRAINDUMP_MODE", mode):
                self.assertEqual((web.braindump_allowed(admin), web.braindump_allowed(member)), want, mode)

    def test_the_users_date_is_trusted_only_within_a_day_of_the_servers(self):
        today = date.today()
        for claimed in (today, today + timedelta(days=1), today - timedelta(days=1)):
            self.assertEqual(web.braindump_today(claimed.isoformat()), claimed)
        for nonsense in ((today + timedelta(days=2)).isoformat(), "1999-01-01", "tomorrow", "", None, 42, ["x"]):
            self.assertEqual(web.braindump_today(nonsense), today)

    def test_a_tasks_position_comes_from_its_url(self):
        self.assertEqual(web.braindump_index("kiros:braindump:%s:7" % DUMP), 7)
        self.assertEqual(web.braindump_index("kiros:braindump:%s:x" % DUMP), 0)
        self.assertEqual(web.braindump_index(""), 0)

    def test_the_dump_id_pattern_admits_only_whole_hex_ids(self):
        ok = ("abcdef12", "0123456789abcdef", "a" * 32)
        bad = ("abcdef1", "a" * 33, "ABCDEF12", "abcdef12\n", " abcdef12", "abcdef12:0", "../abcdef12", "")
        self.assertTrue(all(web._DUMP_ID_RE.fullmatch(i) for i in ok))
        self.assertFalse(any(web._DUMP_ID_RE.fullmatch(i) for i in bad))

    def test_every_engine_failure_kind_has_a_user_message(self):
        kinds = {"unconfigured", "too_long", "auth", "busy", "network", "upstream", "malformed", "refused", "truncated"}
        self.assertLessEqual(kinds, set(web.BRAINDUMP_ERRORS))
        for status, text in web.BRAINDUMP_ERRORS.values():
            self.assertIn(status, (400, 409, 413, 422, 429, 500, 502, 503))
            self.assertTrue(text)


class TestSlot(unittest.TestCase):
    def test_a_user_holds_at_most_one_slot(self):
        with web.braindump_slot("u1") as first:
            self.assertTrue(first)
            with web.braindump_slot("u1") as second:
                self.assertFalse(second)
            with web.braindump_slot("u2") as other_user:
                self.assertTrue(other_user)                   # slots are per user
            with web.braindump_slot("u1") as still_held:
                self.assertFalse(still_held)                  # the refused attempt did not free it
        with web.braindump_slot("u1") as again:
            self.assertTrue(again)                            # released on exit

    def test_the_slot_is_released_even_if_the_work_blows_up(self):
        with self.assertRaises(RuntimeError):
            with web.braindump_slot("u3"):
                raise RuntimeError("boom")
        with web.braindump_slot("u3") as free:
            self.assertTrue(free)


class TestFindingADumpsTasks(_UserCase):
    def test_finds_only_that_dumps_tasks_in_spoken_order_across_lanes(self):
        other = "0123456789abcdef00"                           # shares a prefix, but is a different dump
        lines = ["- [ ] Third · est:1h · url:kiros:braindump:%s:2" % DUMP,
                 "- [ ] Another dump · est:1h · url:kiros:braindump:%s:0" % other,
                 "- [ ] First · est:1h · url:kiros:braindump:%s:0" % DUMP,
                 "- [ ] From a meeting · est:1h · url:solwhisper:%s:1" % DUMP]
        kiros.add_task_lines(str(self.board_path), "inbox", lines)
        kiros.add_task_line(str(self.board_path), "active", "- [ ] Second, triaged · est:1h · url:kiros:braindump:%s:1" % DUMP)
        found = web.braindump_tasks(self.board(), DUMP)
        self.assertEqual([(lane, t.title) for lane, t in found],
                         [("inbox", "First"), ("active", "Second, triaged"), ("inbox", "Third")])


class TestInboxWriter(_UserCase):
    def test_a_batch_is_one_board_write_and_one_notes_write(self):
        specs = web.braindump_specs([task("One", note="a note"), task("Two", note="another"), task("Three")], DUMP, TODAY)
        writes, swaps = [], []
        real_text, real_bytes, real_replace = Path.write_text, Path.write_bytes, os.replace

        def counting(real):
            def write(path, *args, **kwargs):
                writes.append(path.name)
                return real(path, *args, **kwargs)
            return write

        def swapping(src, dst, *args, **kwargs):
            swaps.append(Path(dst).name)
            return real_replace(src, dst, *args, **kwargs)

        with mock.patch.object(Path, "write_text", counting(real_text)), \
                mock.patch.object(Path, "write_bytes", counting(real_bytes)), \
                mock.patch.object(os, "replace", swapping):
            created, skipped, results = web.write_inbox_tasks(self.uid, self.board(), specs)
        self.assertEqual((created, skipped, len(results)), (3, 0, 3))
        self.assertEqual(sorted(swaps), ["KIROS.md", "descriptions.json"])          # each file swapped in once…
        self.assertEqual(sorted(writes), ["KIROS.md.tmp", "descriptions.json.tmp"])  # …and never written in place

    def test_a_note_that_cannot_be_encoded_costs_only_its_bad_characters(self):
        # A lone surrogate (half an emoji from a bad paste) used to truncate the notes
        # file and THEN fail — losing every note the user had.
        notes = web.desc_file(self.uid)
        web.save_description(notes, "kiros:keep:1", "an older note")
        web.save_description(notes, "kiros:bad:1", "broken \ud83d paste")
        saved = web.load_descriptions(notes)
        self.assertEqual(saved["kiros:keep:1"], "an older note")
        self.assertEqual(saved["kiros:bad:1"], "broken  paste")
        self.assertFalse(notes.with_name(notes.name + ".tmp").exists())             # no temp file left behind

    def test_the_last_spec_ends_up_on_top_like_one_by_one_insertion_did(self):
        web.write_inbox_tasks(self.uid, self.board(), self.specs("One", "Two", "Three"))
        self.assertEqual(self.inbox_titles()[:3], ["Three", "Two", "One"])

    def test_skips_what_is_already_on_the_board(self):
        web.write_inbox_tasks(self.uid, self.board(), self.specs("One", "Two"))
        created, skipped, results = web.write_inbox_tasks(self.uid, self.board(), self.specs("One", "Two", "Three"))
        self.assertEqual((created, skipped), (1, 2))
        self.assertEqual([r["status"] for r in results], ["duplicate", "duplicate", "created"])
        self.assertEqual(self.inbox_titles().count("One"), 1)

    def test_an_all_duplicate_batch_touches_nothing(self):
        web.write_inbox_tasks(self.uid, self.board(), self.specs("One"))
        before = self.board_path.read_text(encoding="utf-8")
        nothing = AssertionError("nothing should be written")
        with mock.patch.object(Path, "write_text", side_effect=nothing), \
                mock.patch.object(Path, "write_bytes", side_effect=nothing):
            self.assertEqual(web.write_inbox_tasks(self.uid, self.board(), self.specs("One"))[:2], (0, 1))
        self.assertEqual(self.board_path.read_text(encoding="utf-8"), before)

    def test_specs_carry_the_users_date_and_the_dumps_own_url_namespace(self):
        spec = self.specs("One")[0]
        self.assertEqual((spec["added"], spec["url"]), (TODAY, "kiros:braindump:%s:0" % DUMP))
        self.assertEqual((spec["importance"], spec["urgency"]), (None, None))     # nothing stated → inherits its category

    def test_a_priority_the_user_stated_is_written_to_the_task(self):
        specs = web.braindump_specs([task("Ranked", importance="3", urgency="4") | {"importance": 3, "urgency": 4},
                                     task("Unranked") | {"importance": None, "urgency": None}], DUMP, TODAY)
        self.assertEqual([(s["importance"], s["urgency"]) for s in specs], [(3, 4), (None, None)])
        web.write_inbox_tasks(self.uid, self.board(), specs)
        ranked = next(t for t in self.board().sections["inbox"] if t.title == "Ranked")
        self.assertEqual((ranked.importance, ranked.urgency), (3, 4))

    def test_the_meeting_ingest_still_does_not_trust_an_extractors_priority(self):
        spec, _ = web.prepare_ingest_task({"idx": 0, "title": "From a meeting", "importance": 5, "urgency": 5},
                                          "mtg1", TODAY.isoformat())
        self.assertEqual((spec["importance"], spec["urgency"]), (None, None))

    def test_an_item_the_validator_rejects_is_dropped_and_logged_not_fatal(self):
        too_long = task("x" * (web.MAX_INGEST_TITLE + 1))
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            specs = web.braindump_specs([task("Fine"), too_long, task("Also fine")], DUMP, TODAY)
        self.assertEqual([s["title"] for s in specs], ["Fine", "Also fine"])
        self.assertEqual([s["idx"] for s in specs], [0, 2])                       # positions are kept, not renumbered
        self.assertIn("dropped task 1", err.getvalue())
        self.assertNotIn("xxxx", err.getvalue())                                  # the log never carries dump content


class TestHandlerFailurePaths(_UserCase):
    """_braindump_run with the Claude call patched out: every failure must answer
    in JSON and leave the board exactly as it was."""

    def run_dump(self, **patches):
        handler = _Handler()
        env = {"ANTHROPIC_API_KEY": "sk-test-key", "KIROS_BRAINDUMP_BASE": "http://127.0.0.1:9"}
        err = io.StringIO()
        with mock.patch.dict(os.environ, env), contextlib.redirect_stderr(err), contextlib.ExitStack() as stack:
            for target, replacement in patches.items():
                owner, name = (braindump, target[len("engine_"):]) if target.startswith("engine_") else (web, target)
                stack.enter_context(mock.patch.object(owner, name, replacement))
            handler._braindump_run(self.uid, "some dump", DUMP, TODAY)
        return handler.sent, err.getvalue()

    def test_files_the_tasks_in_spoken_order_and_reports_them(self):
        (status, body), _ = self.run_dump(engine_extract_tasks=lambda *a, **k: [task("One"), task("Two")])
        self.assertEqual((status, body["ok"], body["created"], body["replayed"]), (200, True, 2, False))
        self.assertEqual([(t["idx"], t["title"]) for t in body["tasks"]], [(0, "One"), (1, "Two")])
        self.assertEqual(self.inbox_titles()[:2], ["One", "Two"])

    def test_an_engine_error_becomes_its_kind_and_its_reason_goes_to_the_log(self):
        def refuse(*args, **kwargs):
            raise braindump.BraindumpError("busy", "overloaded_error: Overloaded", 529, retryable=True)

        before = self.board_path.read_text(encoding="utf-8")
        (status, body), log = self.run_dump(engine_extract_tasks=refuse)
        self.assertEqual((status, body["ok"], body["kind"]), (503, False, "busy"))
        self.assertNotIn("overloaded_error", body["error"])                       # upstream detail stays server-side
        self.assertIn("overloaded_error", log)
        self.assertEqual(self.board_path.read_text(encoding="utf-8"), before)

    def test_an_unexpected_engine_bug_still_answers_in_json(self):
        def explode(*args, **kwargs):
            raise RuntimeError("surprise")

        (status, body), log = self.run_dump(engine_extract_tasks=explode)
        self.assertEqual((status, body["ok"], body["kind"]), (502, False, "upstream"))
        self.assertIn("RuntimeError", log)

    def test_a_failed_board_write_reports_storage_and_leaves_no_partial_dump(self):
        def disk_full(*args, **kwargs):
            raise OSError(28, "No space left on device")

        before = self.board_path.read_text(encoding="utf-8")
        (status, body), log = self.run_dump(engine_extract_tasks=lambda *a, **k: [task("One"), task("Two")],
                                            write_inbox_tasks=disk_full)
        self.assertEqual((status, body["ok"], body["kind"]), (500, False, "storage"))
        self.assertIn("OSError", log)
        self.assertEqual(self.board_path.read_text(encoding="utf-8"), before)
        self.assertEqual(web.braindump_tasks(self.board(), DUMP), [])             # a retry will not "replay" a half dump

    def test_a_dump_that_is_somehow_already_on_the_board_is_not_filed_twice(self):
        # Belt and braces behind the per-user slot: the write re-checks under the lock.
        web.write_inbox_tasks(self.uid, self.board(), self.specs("Already here"))
        (status, body), _ = self.run_dump(engine_extract_tasks=lambda *a, **k: [task("Late twin"), task("Another")])
        self.assertEqual((status, body["created"]), (200, 0))
        self.assertEqual([t["title"] for t in body["tasks"]], ["Already here"])
        self.assertNotIn("Late twin", self.inbox_titles())

    def gate(self, uid, dump_id, per_user, everyone, admin=False):
        """Run the gate (_braindump) with the paid step stubbed out; returns
        ("ran", None) or (status, kind)."""
        handler = _Handler()
        ran = []
        with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": "sk-ant-test-key"}), \
                mock.patch.object(web, "BRAINDUMP_RATE", per_user), \
                mock.patch.object(web, "BRAINDUMP_GLOBAL_RATE", everyone), \
                mock.patch.object(_Handler, "_braindump_run", lambda self, *a: ran.append(a)):
            handler._braindump(member(uid, admin), {"text": "some dump", "dump_id": dump_id})
        return ("ran", None) if ran else (handler.sent[0], handler.sent[1]["kind"])

    def test_a_user_over_their_own_quota_does_not_eat_into_everyone_elses_budget(self):
        per_user = web.auth.RateLimiter(max_hits=1, window_seconds=3600)
        everyone = web.auth.RateLimiter(max_hits=3, window_seconds=3600)
        self.assertEqual(self.gate(self.uid, "a" * 16, per_user, everyone), ("ran", None))
        for i in range(5):                                             # hammering past the personal limit…
            self.assertEqual(self.gate(self.uid, "b%015d" % i, per_user, everyone), (429, "rate_limited"))
        self.assertEqual(len(everyone._hits["all-users"]), 1)          # …used none of the shared budget

    def test_the_shared_budget_caps_all_users_together(self):
        per_user = web.auth.RateLimiter(max_hits=10, window_seconds=3600)
        everyone = web.auth.RateLimiter(max_hits=2, window_seconds=3600)
        users = ["shared-budget-%d-%d" % (_UserCase.counter, i) for i in range(3)]
        for uid in users:
            web.ensure_user_data(uid)
        outcomes = [self.gate(uid, "c%015d" % i, per_user, everyone) for i, uid in enumerate(users)]
        self.assertEqual(outcomes, [("ran", None), ("ran", None), (429, "rate_limited")])

    def test_a_refusal_by_the_shared_budget_costs_the_user_none_of_their_own(self):
        per_user = web.auth.RateLimiter(max_hits=1, window_seconds=3600)
        everyone = web.auth.RateLimiter(max_hits=1, window_seconds=3600)
        early, late = ("refund-%s-%d" % (who, _UserCase.counter) for who in ("early", "late"))
        for uid in (early, late):
            web.ensure_user_data(uid)
        self.assertEqual(self.gate(early, "a" * 16, per_user, everyone), ("ran", None))     # takes the shared budget
        self.assertEqual(self.gate(late, "b" * 16, per_user, everyone), (429, "rate_limited"))
        everyone._hits.clear()                                          # the shared hour rolls over
        self.assertEqual(self.gate(late, "b" * 16, per_user, everyone), ("ran", None),
                         "being turned away by the shared budget used up their own single sort")

    def test_other_accounts_cannot_use_up_the_pool_and_lock_the_owner_out(self):
        # Signup is open: with KIROS_BRAINDUMP=all anyone can spend the shared budget.
        # The owner (an admin) must still be able to dump — on their own quota only.
        per_user = web.auth.RateLimiter(max_hits=2, window_seconds=3600)
        everyone = web.auth.RateLimiter(max_hits=1, window_seconds=3600)
        stranger, owner = ("pool-%s-%d" % (who, _UserCase.counter) for who in ("stranger", "owner"))
        for uid in (stranger, owner):
            web.ensure_user_data(uid)
        self.assertEqual(self.gate(stranger, "d" * 16, per_user, everyone), ("ran", None))
        self.assertEqual(self.gate(stranger, "e" * 16, per_user, everyone), (429, "rate_limited"))   # pool is empty
        self.assertEqual(self.gate(owner, "f" * 16, per_user, everyone, admin=True), ("ran", None))
        self.assertEqual(self.gate(owner, "f" * 15 + "0", per_user, everyone, admin=True), ("ran", None))
        self.assertEqual(len(everyone._hits["all-users"]), 1)          # the owner drew nothing from the pool…
        self.assertEqual(self.gate(owner, "f" * 15 + "1", per_user, everyone, admin=True),
                         (429, "rate_limited"))                        # …but is still held to a personal quota

    def test_no_key_is_reported_as_unconfigured_before_anything_else_happens(self):
        handler = _Handler()
        with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": ""}), \
                mock.patch.object(braindump, "extract_tasks", side_effect=AssertionError("must not be called")):
            handler._braindump(member(self.uid), {"text": "some dump", "dump_id": DUMP})
        self.assertEqual((handler.sent[0], handler.sent[1]["kind"]), (503, "unconfigured"))

    def test_a_key_from_another_provider_counts_as_not_set_up(self):
        # An OpenAI key in ANTHROPIC_API_KEY must never reach Anthropic: the feature is
        # simply off (no button, 503) until a real key is configured.
        handler = _Handler()
        with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": "sk-proj-" + "q7" * 30}), \
                mock.patch.object(web, "BRAINDUMP_MODE", "all"), \
                mock.patch.object(braindump, "extract_tasks", side_effect=AssertionError("must not be called")):
            os.environ.pop("KIROS_BRAINDUMP_BASE", None)
            self.assertFalse(handler._braindump_ready(member(self.uid, admin=True)))
            handler._braindump(member(self.uid), {"text": "some dump", "dump_id": DUMP})
        self.assertEqual((handler.sent[0], handler.sent[1]["kind"]), (503, "unconfigured"))

    def test_with_a_usable_key_the_feature_is_advertised_to_those_allowed(self):
        handler = _Handler()
        with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": "sk-ant-test-key"}), \
                mock.patch.object(web, "BRAINDUMP_MODE", "admin"):
            os.environ.pop("KIROS_BRAINDUMP_BASE", None)
            self.assertTrue(handler._braindump_ready(member(self.uid, admin=True)))
            self.assertFalse(handler._braindump_ready(member(self.uid)))

    def test_a_full_board_takes_no_dump_and_makes_no_paid_call(self):
        # Every other route that adds lines stops at the board cap; a dump adds up to 40.
        handler = _Handler()
        with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": "sk-ant-test-key"}), \
                mock.patch.object(web, "MAX_BOARD_BYTES", 10), \
                mock.patch.object(_Handler, "_braindump_run", side_effect=AssertionError("must not be called")):
            os.environ.pop("KIROS_BRAINDUMP_BASE", None)
            handler._braindump(member(self.uid), {"text": "some dump", "dump_id": DUMP})
        self.assertEqual(handler.sent[0], 413)
        self.assertEqual(handler.sent[1]["error"], web.BOARD_FULL_ERROR)
        self.assertEqual(handler.sent[1]["kind"], "full")

    def test_status_and_undo_act_on_the_signed_in_user_only(self):
        web.write_inbox_tasks(self.uid, self.board(), self.specs("Mine"))
        other = "braindump-other-%d" % _UserCase.counter
        web.ensure_user_data(other)
        theirs, mine = _Handler(), _Handler()
        theirs._braindump_status(member(other), {"dump_id": DUMP})
        self.assertEqual((theirs.sent[1]["replayed"], theirs.sent[1]["tasks"]), (False, []))   # same id, not their dump
        theirs._braindump_undo(member(other), {"dump_id": DUMP})
        self.assertEqual(theirs.sent[1]["removed"], 0)
        mine._braindump_status(member(self.uid), {"dump_id": DUMP})
        self.assertEqual([t["title"] for t in mine.sent[1]["tasks"]], ["Mine"])                # untouched by the other user
        mine._braindump_undo(member(self.uid), {"dump_id": DUMP})
        self.assertEqual(mine.sent[1]["removed"], 1)
        self.assertNotIn("Mine", self.inbox_titles())


if __name__ == "__main__":
    unittest.main()
