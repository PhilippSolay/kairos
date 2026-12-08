"""Tests for the SolWhisper → Kiros ingest feature.

K1 covers the API-token plumbing: the hashed-at-rest bearer token that
SolWhisper presents on every ingest call. Token crypto mirrors sessions/resets
(sha256 at rest, raw shown once), so these tests live alongside test_auth.py in
spirit: store-level persistence + auth-level orchestration, no HTTP.
"""
import json
import sqlite3
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import auth
from store import Store
# Reuse the real-HTTP harness (subprocess server + cookie-jar Client) verbatim.
from test_isolation import Client, _ServerCase


def fresh_store() -> Store:
    tmp = tempfile.mkdtemp()
    return Store(Path(tmp) / "kiros.db")


def bearer_get(base: str, path: str, token: str):
    """GET with `Authorization: Bearer`, no cookies — the SolWhisper call shape."""
    req = urllib.request.Request(base + path, headers={"Authorization": "Bearer " + token})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        body = None
        try:
            body = json.loads(e.read() or b"null")
        except ValueError:
            pass
        e.close()
        return e.code, body


def bearer_post(base: str, path: str, data: dict, token: str | None,
                extra_headers: dict | None = None):
    """POST with optional bearer + arbitrary headers, no cookies/CSRF."""
    headers = {"Content-Type": "application/json"}
    if token is not None:
        headers["Authorization"] = "Bearer " + token
    headers.update(extra_headers or {})
    req = urllib.request.Request(base + path, data=json.dumps(data).encode(),
                                 headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        body = None
        try:
            body = json.loads(e.read() or b"null")
        except ValueError:
            pass
        e.close()
        return e.code, body


# --- K1: token plumbing -------------------------------------------------------
class TestApiTokenStore(unittest.TestCase):
    def setUp(self):
        self.store = fresh_store()
        self.store.create_user("u1", "a@b.co", "A", "h")

    def test_new_user_has_no_api_token(self):
        self.assertIsNone(self.store.get_user("u1")["api_token_hash"])

    def test_set_and_lookup_by_hash(self):
        self.store.set_api_token_hash("u1", "deadbeef")
        self.assertEqual(self.store.get_user("u1")["api_token_hash"], "deadbeef")
        self.assertEqual(self.store.get_user_by_api_token_hash("deadbeef")["id"], "u1")

    def test_lookup_unknown_or_empty_hash_returns_none(self):
        self.store.set_api_token_hash("u1", "deadbeef")
        self.assertIsNone(self.store.get_user_by_api_token_hash("nope"))
        self.assertIsNone(self.store.get_user_by_api_token_hash(""))

    def test_clear_token(self):
        self.store.set_api_token_hash("u1", "deadbeef")
        self.store.clear_api_token("u1")
        self.assertIsNone(self.store.get_user("u1")["api_token_hash"])
        self.assertIsNone(self.store.get_user_by_api_token_hash("deadbeef"))

    def test_inactive_user_not_returned_by_hash(self):
        self.store.set_api_token_hash("u1", "deadbeef")
        self.store.deactivate("u1")
        self.assertIsNone(self.store.get_user_by_api_token_hash("deadbeef"))

    def test_token_is_scoped_to_one_user(self):
        self.store.create_user("u2", "c@d.co", "C", "h")
        self.store.set_api_token_hash("u1", "hash-a")
        self.store.set_api_token_hash("u2", "hash-b")
        self.assertEqual(self.store.get_user_by_api_token_hash("hash-a")["id"], "u1")
        self.assertEqual(self.store.get_user_by_api_token_hash("hash-b")["id"], "u2")


class TestApiTokenMigration(unittest.TestCase):
    """A DB created before K1 (no api_token_hash column) must self-upgrade on open."""

    def test_legacy_db_gets_column_added(self):
        tmp = tempfile.mkdtemp()
        db = Path(tmp) / "kiros.db"
        # Simulate a pre-K1 users table — no api_token_hash column.
        with sqlite3.connect(db) as c:
            c.execute(
                "CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, "
                "pw_hash TEXT, is_admin INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1, "
                "ics_token TEXT, created_at TEXT, last_seen_at TEXT)")
            c.execute("INSERT INTO users (id,email,name,pw_hash,created_at) "
                      "VALUES ('old','o@x.co','Old','h','2026-01-01')")
        store = Store(db)  # __init__ migration should ADD COLUMN
        self.assertIsNone(store.get_user("old")["api_token_hash"])
        store.set_api_token_hash("old", "h1")
        self.assertEqual(store.get_user_by_api_token_hash("h1")["id"], "old")


class TestApiTokenAuth(unittest.TestCase):
    def setUp(self):
        self.store = fresh_store()
        self.uid, _ = (lambda u: (u["id"], None))(
            auth.signup(self.store, "a@b.co", "A", "password1")[0])

    def test_issue_returns_raw_token_and_stores_only_hash(self):
        token = auth.issue_api_token(self.store, self.uid)
        self.assertTrue(token)                                   # raw secret returned
        stored = self.store.get_user(self.uid)["api_token_hash"]
        self.assertNotIn(token, stored or "")                    # never stored raw
        self.assertEqual(stored, auth.token_hash(token))         # sha256 at rest

    def test_resolve_user_by_token(self):
        token = auth.issue_api_token(self.store, self.uid)
        self.assertEqual(auth.user_for_api_token(self.store, token)["id"], self.uid)

    def test_bad_or_empty_token_resolves_none(self):
        auth.issue_api_token(self.store, self.uid)
        self.assertIsNone(auth.user_for_api_token(self.store, "wrong-token"))
        self.assertIsNone(auth.user_for_api_token(self.store, ""))

    def test_regenerate_invalidates_old_token(self):
        old = auth.issue_api_token(self.store, self.uid)
        new = auth.issue_api_token(self.store, self.uid)
        self.assertNotEqual(old, new)
        self.assertIsNone(auth.user_for_api_token(self.store, old))
        self.assertEqual(auth.user_for_api_token(self.store, new)["id"], self.uid)

    def test_revoke_invalidates_token(self):
        token = auth.issue_api_token(self.store, self.uid)
        self.store.clear_api_token(self.uid)
        self.assertIsNone(auth.user_for_api_token(self.store, token))

    def test_deactivated_user_token_rejected(self):
        token = auth.issue_api_token(self.store, self.uid)
        self.store.deactivate(self.uid)
        self.assertIsNone(auth.user_for_api_token(self.store, token))


# --- K2: front resolution (pure) ---------------------------------------------
class TestResolveFront(unittest.TestCase):
    def setUp(self):
        from kiros import Board, Front
        self.board = Board(fronts={
            "AS-SALE": Front(code="AS-SALE", name="Sales", surface="Acme Studio", importance=4),
            "AS-DSGN": Front(code="AS-DSGN", name="Design", surface="Acme Studio", importance=3),
            "NW-OPS": Front(code="NW-OPS", name="Ops", surface="Northwind", importance=2),
        })

    def resolve(self, explicit="", company="", category=""):
        from kiros import resolve_front
        return resolve_front(self.board, explicit, company, category)

    def test_explicit_code_wins_when_it_exists(self):
        self.assertEqual(self.resolve(explicit="AS-DSGN", company="Northwind"), "AS-DSGN")

    def test_explicit_code_ignored_when_unknown(self):
        # Unknown code falls through to company resolution (no pollution, no error).
        self.assertEqual(self.resolve(explicit="ZZ-NOPE", company="Northwind"), "NW-OPS")

    def test_company_plus_category_exact_match(self):
        # Acme has two fronts, so category is what disambiguates.
        self.assertEqual(self.resolve(company="Acme Studio", category="Sales"), "AS-SALE")
        self.assertEqual(self.resolve(company="Acme Studio", category="Design"), "AS-DSGN")

    def test_company_only_unique_match(self):
        self.assertEqual(self.resolve(company="Northwind"), "NW-OPS")

    def test_ambiguous_company_without_category_is_unmapped(self):
        self.assertEqual(self.resolve(company="Acme Studio"), "")

    def test_company_unique_but_category_mismatch_still_resolves_company(self):
        # Northwind is unique → step 3 catches it even when the category is wrong.
        self.assertEqual(self.resolve(company="Northwind", category="Sales"), "NW-OPS")

    def test_ambiguous_company_with_unknown_category_is_unmapped(self):
        self.assertEqual(self.resolve(company="Acme Studio", category="Marketing"), "")

    def test_no_match_returns_empty(self):
        self.assertEqual(self.resolve(company="Unknown Co", category="Sales"), "")

    def test_matching_is_case_and_whitespace_insensitive(self):
        self.assertEqual(self.resolve(company="  acme STUDIO ", category=" sales "), "AS-SALE")

    def test_empty_company_is_unmapped(self):
        self.assertEqual(self.resolve(company="", category="Sales"), "")
        self.assertEqual(self.resolve(), "")


class TestTokenEndpoints(_ServerCase):
    """Token create/revoke are session+CSRF endpoints; /api/me exposes only a flag."""

    def _signup(self, email: str) -> Client:
        c = Client(self.base)
        c.post("/api/auth/signup", {"email": email, "name": "X", "password": "password1"},
               with_csrf=False)
        return c

    def test_me_flag_tracks_token_lifecycle(self):
        c = self._signup("tok1@x.co")
        self.assertFalse(c.get("/api/me")[1]["hasApiToken"])
        status, body = c.post("/api/token/create", {})
        self.assertEqual(status, 200)
        self.assertTrue(body["token"])                       # raw token shown once
        self.assertTrue(c.get("/api/me")[1]["hasApiToken"])  # flag flips...
        self.assertNotIn("token", c.get("/api/me")[1])       # ...but token never re-exposed
        c.post("/api/token/revoke", {})
        self.assertFalse(c.get("/api/me")[1]["hasApiToken"])

    def test_regenerate_returns_a_new_token(self):
        c = self._signup("tok2@x.co")
        first = c.post("/api/token/create", {})[1]["token"]
        second = c.post("/api/token/create", {})[1]["token"]
        self.assertNotEqual(first, second)

    def test_token_endpoints_require_session_and_csrf(self):
        # No session at all → 401.
        self.assertEqual(Client(self.base).post("/api/token/create", {})[0], 401)
        # Valid session but missing CSRF header → 403 (state change is gated).
        c = self._signup("tok3@x.co")
        self.assertEqual(c.post("/api/token/create", {}, with_csrf=False)[0], 403)
        self.assertEqual(c.post("/api/token/revoke", {}, with_csrf=False)[0], 403)


# --- K3: POST /api/ingest/tasks ----------------------------------------------
class TestIngestTasks(_ServerCase):
    """One user, signed up once (signup is IP-rate-limited). Each test mints a
    FRESH token — a new hash → a clean `ingest:` rate bucket — and uses unique
    meeting_ids so writes never collide across tests."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.client = Client(cls.base)
        cls.client.post("/api/auth/signup",
                        {"email": "ing@x.co", "name": "A", "password": "password1"}, with_csrf=False)
        cls.other = Client(cls.base)
        cls.other.post("/api/auth/signup",
                       {"email": "ing_other@x.co", "name": "B", "password": "password1"}, with_csrf=False)

    def fresh_token(self) -> str:
        return self.client.post("/api/token/create", {})[1]["token"]

    def _row(self, client: Client, url: str):
        rows = client.get("/api/tasks")[1]["tasks"]
        return next((r for r in rows if r["url"] == url), None)

    def test_happy_path_lands_in_inbox_with_fields(self):
        c, tok = self.client, self.fresh_token()
        status, body = bearer_post(self.base, "/api/ingest/tasks", {
            "source": "solwhisper", "meeting_id": "m1",
            "meeting_title": "Client call", "captured_at": "2026-06-20T10:00:00Z",
            "tasks": [{
                "idx": 0, "title": "Send revised quote to Bluebird",
                "company": "Acme Studio", "category": "Sales", "project": "Bluebird Café",
                "importance": 5, "urgency": 5, "est": "30m", "due": "2026-07-02",
                "energy": "low", "description": "Client pushed back on price.",
            }],
        }, tok)
        self.assertEqual(status, 200)
        self.assertEqual((body["created"], body["skipped"]), (1, 0))
        self.assertEqual(body["results"][0]["status"], "created")
        self.assertEqual(body["results"][0]["front"], "AS-SALE")

        row = self._row(c, "solwhisper:m1:0")
        self.assertIsNotNone(row)
        self.assertEqual(row["lane"], "inbox")
        self.assertEqual(row["front"], "AS-SALE")
        self.assertEqual(row["group"], "Bluebird Café")
        self.assertEqual(row["est"], "30m")
        self.assertEqual(row["due"], "2026-07-02")
        self.assertEqual(row["energy"], "low")
        self.assertEqual(row["added"], "2026-06-20")          # captured_at, not import day
        self.assertEqual(row["description"], "Client pushed back on price.")

    def test_importance_urgency_suppressed_until_trusted(self):
        c, tok = self.client, self.fresh_token()
        bearer_post(self.base, "/api/ingest/tasks", {
            "meeting_id": "mt", "tasks": [
                {"idx": 0, "title": "Inherit my front", "importance": 5, "urgency": 1}]}, tok)
        row = self._row(c, "solwhisper:mt:0")
        # TRUST_INGEST_PRIORITY is False → extractor values dropped, inherit front (null).
        self.assertIsNone(row["importance"])
        self.assertIsNone(row["urgency"])

    def test_claude_source_namespaces_url_and_keeps_priority(self):
        c, tok = self.client, self.fresh_token()
        status, body = bearer_post(self.base, "/api/ingest/tasks", {
            "source": "claude", "meeting_id": "cl1", "tasks": [
                {"idx": 0, "title": "Told Claude directly", "importance": 5, "urgency": 2}]}, tok)
        self.assertEqual(status, 200)
        self.assertEqual(body["results"][0]["url"], "claude:cl1:0")
        row = self._row(c, "claude:cl1:0")
        # The user's own words → priority kept (unlike the meeting extractor).
        self.assertEqual((row["importance"], row["urgency"]), (5, 2))
        # Same meeting_id under the other source is a different key, not a duplicate.
        status, body = bearer_post(self.base, "/api/ingest/tasks", {
            "meeting_id": "cl1", "tasks": [{"idx": 0, "title": "Meeting twin"}]}, self.fresh_token())
        self.assertEqual(body["results"][0]["status"], "created")

    def test_unknown_source_rejected(self):
        status, _ = bearer_post(self.base, "/api/ingest/tasks", {
            "source": "../evil", "meeting_id": "us", "tasks": [{"idx": 0, "title": "x"}]},
            self.fresh_token())
        self.assertEqual(status, 400)

    def test_description_is_task_note_only(self):
        c, tok = self.client, self.fresh_token()
        bearer_post(self.base, "/api/ingest/tasks", {
            "meeting_id": "md", "meeting_title": "Sprint planning sync",
            "tasks": [{"idx": 0, "title": "Just the note", "description": "Only this."}]}, tok)
        row = self._row(c, "solwhisper:md:0")
        self.assertEqual(row["description"], "Only this.")     # no meeting_title woven in
        self.assertNotIn("Sprint planning", row["description"])

    def test_unmapped_keeps_group_and_blank_front(self):
        c, tok = self.client, self.fresh_token()
        status, body = bearer_post(self.base, "/api/ingest/tasks", {
            "meeting_id": "m2", "tasks": [{
                "idx": 0, "title": "Triage me", "company": "Unknown Co",
                "category": "Nope", "project": "SomeClient"}]}, tok)
        self.assertEqual(status, 200)
        self.assertEqual(body["results"][0]["front"], "")
        self.assertIn("note", body["results"][0])
        row = self._row(c, "solwhisper:m2:0")
        self.assertEqual(row["front"], "")
        self.assertEqual(row["group"], "SomeClient")
        self.assertEqual(row["lane"], "inbox")

    def test_idempotent_repost_skips_and_leaves_board_unchanged(self):
        c, tok = self.client, self.fresh_token()
        payload = {"meeting_id": "m3", "tasks": [{"idx": 0, "title": "Once only"}]}
        self.assertEqual(bearer_post(self.base, "/api/ingest/tasks", payload, tok)[1]["created"], 1)
        count_after_first = len(c.get("/api/tasks")[1]["tasks"])
        status, body = bearer_post(self.base, "/api/ingest/tasks", payload, tok)
        self.assertEqual(status, 200)
        self.assertEqual((body["created"], body["skipped"]), (0, 1))
        self.assertEqual(body["results"][0]["status"], "duplicate")
        self.assertEqual(len(c.get("/api/tasks")[1]["tasks"]), count_after_first)

    def test_missing_title_rejects_whole_batch(self):
        c, tok = self.client, self.fresh_token()
        status, _ = bearer_post(self.base, "/api/ingest/tasks", {
            "meeting_id": "m4", "tasks": [
                {"idx": 0, "title": "fine"}, {"idx": 1, "title": "   "}]}, tok)
        self.assertEqual(status, 400)
        # Atomic: the valid task in the same batch was NOT written.
        self.assertIsNone(self._row(c, "solwhisper:m4:0"))

    def test_bad_est_is_normalized_to_default(self):
        c, tok = self.client, self.fresh_token()
        bearer_post(self.base, "/api/ingest/tasks", {
            "meeting_id": "m5", "tasks": [{"idx": 0, "title": "Bad est", "est": "banana"}]}, tok)
        self.assertEqual(self._row(c, "solwhisper:m5:0")["est"], "1h")

    def test_too_many_tasks_rejected(self):
        tok = self.fresh_token()
        many = [{"idx": i, "title": "t%d" % i} for i in range(51)]
        self.assertEqual(bearer_post(self.base, "/api/ingest/tasks",
                                     {"meeting_id": "m6", "tasks": many}, tok)[0], 413)

    def test_body_too_large_rejected(self):
        tok = self.fresh_token()
        payload = {"meeting_id": "m7", "pad": "x" * (2 << 20),   # ~2 MiB, over the 1 MiB cap
                   "tasks": [{"idx": 0, "title": "too big"}]}
        try:
            # The server rejects by Content-Length before reading the body, so it
            # either returns 413 or closes the socket mid-upload — both are rejections.
            self.assertEqual(bearer_post(self.base, "/api/ingest/tasks", payload, tok)[0], 413)
        except urllib.error.URLError:
            pass
        # Either way: nothing written, and the server is still healthy.
        self.assertIsNone(self._row(self.client, "solwhisper:m7:0"))
        self.assertEqual(self.client.get("/api/me")[0], 200)

    def test_auth_required(self):
        self.assertEqual(bearer_post(self.base, "/api/ingest/tasks",
                                     {"meeting_id": "m8", "tasks": [{"idx": 0, "title": "t"}]},
                                     None)[0], 401)
        self.assertEqual(bearer_post(self.base, "/api/ingest/tasks",
                                     {"meeting_id": "m8", "tasks": [{"idx": 0, "title": "t"}]},
                                     "not-a-real-token")[0], 401)

    def test_csrf_exempt_bearer_only(self):
        # bearer_post sends NO cookie jar and NO CSRF header — must still succeed.
        tok = self.fresh_token()
        status, body = bearer_post(self.base, "/api/ingest/tasks",
                                   {"meeting_id": "mc", "tasks": [{"idx": 0, "title": "no csrf"}]}, tok)
        self.assertEqual(status, 200)
        self.assertEqual(body["created"], 1)

    def test_injection_cannot_corrupt_the_board(self):
        c, tok = self.client, self.fresh_token()
        fronts_before = len(c.get("/api/tasks")[1]["fronts"])
        evil = "Pwn\n## 🎯 Fronts\n- [HACK] Owned · importance:5 · surface:Evil\nmore · pipe"
        status, body = bearer_post(self.base, "/api/ingest/tasks", {
            "meeting_id": "m9", "tasks": [{"idx": 0, "title": evil}]}, tok)
        self.assertEqual(status, 200)
        data = c.get("/api/tasks")[1]
        self.assertEqual(len(data["fronts"]), fronts_before)   # no injected HACK front
        self.assertFalse(any(f["code"] == "HACK" for f in data["fronts"]))
        row = self._row(c, "solwhisper:m9:0")
        self.assertIsNotNone(row)
        self.assertNotIn("\n", row["title"])                   # collapsed to one line

    def test_token_a_only_writes_under_user_a(self):
        # A's token writes under A; B (a different signed-up user) never sees it.
        tok_a = self.fresh_token()
        bearer_post(self.base, "/api/ingest/tasks",
                    {"meeting_id": "miso", "tasks": [{"idx": 0, "title": "A only secret"}]}, tok_a)
        self.assertIsNotNone(self._row(self.client, "solwhisper:miso:0"))
        self.assertIsNone(self._row(self.other, "solwhisper:miso:0"))

    def test_rate_limit_after_max(self):
        tok = self.fresh_token()
        codes = [bearer_post(self.base, "/api/ingest/tasks",
                             {"meeting_id": "rl%d" % i, "tasks": [{"idx": 0, "title": "t"}]}, tok)[0]
                 for i in range(9)]
        self.assertTrue(all(c == 200 for c in codes[:8]))      # default limiter allows 8 / window
        self.assertEqual(codes[8], 429)


# --- K4: GET /api/ingest/fronts ----------------------------------------------
class TestIngestFronts(_ServerCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.client = Client(cls.base)
        cls.client.post("/api/auth/signup",
                        {"email": "fr@x.co", "name": "A", "password": "password1"}, with_csrf=False)

    def test_returns_companies_and_fronts(self):
        tok = self.client.post("/api/token/create", {})[1]["token"]
        status, body = bearer_get(self.base, "/api/ingest/fronts", tok)
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertIn("Acme Studio", body["companies"])
        sale = next(f for f in body["fronts"] if f["code"] == "AS-SALE")
        # Shape matches the frozen contract: code/name/company/importance.
        self.assertEqual(sale["name"], "Sales")
        self.assertEqual(sale["company"], "Acme Studio")   # front.surface → "company"
        self.assertEqual(sale["importance"], 4)

    def test_lists_open_projects_with_company(self):
        bearer_post(self.base, "/api/ingest/tasks", {
            "source": "claude", "meeting_id": "pj", "tasks": [
                {"idx": 0, "title": "Quote", "company": "Acme Studio", "category": "Sales",
                 "project": "Bluebird Café"},
                {"idx": 1, "title": "Loose", "project": "Orphan Project"}]},
            self.client.post("/api/token/create", {})[1]["token"])
        tok = self.client.post("/api/token/create", {})[1]["token"]
        body = bearer_get(self.base, "/api/ingest/fronts", tok)[1]
        by_name = {p["name"]: p for p in body["projects"]}
        self.assertEqual(by_name["Bluebird Café"]["company"], "Acme Studio")
        self.assertEqual(by_name["Orphan Project"]["company"], "")   # no category vouches
        self.assertGreaterEqual(by_name["Bluebird Café"]["open"], 1)

    def test_requires_bearer_token(self):
        self.assertEqual(bearer_get(self.base, "/api/ingest/fronts", "nope")[0], 401)


if __name__ == "__main__":
    unittest.main()
