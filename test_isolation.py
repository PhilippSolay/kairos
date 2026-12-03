"""Integration tests: tenant isolation over real HTTP.

Boots kiros_web.py as a subprocess against a temp data dir, then drives it with
two independent cookie jars (two "browsers") to prove that one user can never
see another's data, and that auth, CSRF, and admin gating are enforced.
"""
import http.cookiejar
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Client:
    """A single 'browser' — its own cookie jar, so two Clients are two users."""

    def __init__(self, base: str):
        self.base = base
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def _csrf(self) -> str:
        return next((c.value for c in self.jar if c.name == "kiros_csrf"), "")

    def get(self, path: str):
        try:
            with self.opener.open(urllib.request.Request(self.base + path), timeout=5) as r:
                return r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            e.close()
            return e.code, None

    def get_raw(self, path: str):
        """GET returning (status, content_type, body_bytes, headers) for non-JSON endpoints."""
        try:
            with self.opener.open(urllib.request.Request(self.base + path), timeout=5) as r:
                return r.status, r.headers.get("Content-Type"), r.read(), dict(r.headers)
        except urllib.error.HTTPError as e:
            e.close()
            return e.code, None, b"", {}

    def post(self, path: str, data: dict, with_csrf: bool = True):
        headers = {"Content-Type": "application/json"}
        if with_csrf:
            headers["X-Kiros-CSRF"] = self._csrf()
        req = urllib.request.Request(self.base + path, data=json.dumps(data).encode(),
                                     headers=headers, method="POST")
        try:
            with self.opener.open(req, timeout=5) as r:
                return r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            try:
                body = json.loads(e.read() or b"null")
            except ValueError:
                body = None
            e.close()
            return e.code, body


class _ServerCase(unittest.TestCase):
    """Boots an isolated kiros_web.py + temp data dir per subclass (own admin bootstrap)."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.port = free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        env = dict(os.environ, KIROS_DATA=cls.tmp, KIROS_DEV="1",
                   KIROS_PORT=str(cls.port), KIROS_NO_OPEN="1")
        cls.proc = subprocess.Popen([sys.executable, str(HERE / "kiros_web.py"), "--no-open"],
                                    env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.time() + 10
        while time.time() < deadline:
            try:
                urllib.request.urlopen(cls.base + "/login", timeout=1).close()
                return
            except urllib.error.HTTPError:
                return  # any HTTP response means it's up
            except Exception:
                time.sleep(0.1)
        raise RuntimeError("server did not start in time")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except Exception:
            cls.proc.kill()


class TestIsolation(_ServerCase):
    def test_tenant_isolation_and_guards(self):
        a, b = Client(self.base), Client(self.base)

        # First signup bootstraps to admin; second is a regular user.
        self.assertEqual(a.post("/api/auth/signup",
                                {"email": "a@x.co", "name": "A", "password": "password1"},
                                with_csrf=False)[0], 200)
        self.assertEqual(b.post("/api/auth/signup",
                                {"email": "b@x.co", "name": "B", "password": "password1"},
                                with_csrf=False)[0], 200)

        # A creates a private task in their starter front (PR-HOME exists in STARTER_BOARD).
        status, _ = a.post("/api/task/save",
                           {"fields": {"title": "SECRET sauna quote", "front": "PR-HOME", "est": "1h"},
                            "lane": "active"})
        self.assertEqual(status, 200)

        # A sees it; B must never see it.
        a_titles = " ".join(t["title"] for t in a.get("/api/tasks")[1]["tasks"])
        b_titles = " ".join(t["title"] for t in b.get("/api/tasks")[1]["tasks"])
        self.assertIn("SECRET", a_titles)
        self.assertNotIn("SECRET", b_titles)

        # No session at all → API is 401.
        self.assertEqual(Client(self.base).get("/api/tasks")[0], 401)

        # Valid session but no CSRF header → 403 on a state change.
        self.assertEqual(a.post("/api/capture", {"text": "x"}, with_csrf=False)[0], 403)

        # Admin gating: A (first user) admin → 200; B → 403.
        self.assertEqual(a.get("/api/admin/users")[0], 200)
        self.assertEqual(b.get("/api/admin/users")[0], 403)

        # A cannot reach B's calendar feed contents are per-token (different tokens).
        a_me = a.get("/api/me")[1]
        b_me = b.get("/api/me")[1]
        self.assertNotEqual(a_me["icsToken"], b_me["icsToken"])

        # Logout invalidates the session.
        a.post("/api/auth/logout", {})
        self.assertEqual(a.get("/api/tasks")[0], 401)


class TestCustomIcons(_ServerCase):
    def test_custom_icon_upload_serve_and_isolation(self):
        a, b = Client(self.base), Client(self.base)
        a.post("/api/auth/signup", {"email": "ic_a@x.co", "name": "A", "password": "password1"}, with_csrf=False)
        b.post("/api/auth/signup", {"email": "ic_b@x.co", "name": "B", "password": "password1"}, with_csrf=False)

        good = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>'

        # Upload needs a session and a CSRF token.
        self.assertEqual(Client(self.base).post("/api/icon", {"svg": good})[0], 401)
        self.assertEqual(a.post("/api/icon", {"svg": good}, with_csrf=False)[0], 403)

        # Valid upload → id; serving it back is a sandboxed, nosniff SVG.
        status, body = a.post("/api/icon", {"svg": good})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        iid = body["id"]
        st, ctype, raw, hdrs = a.get_raw("/api/icon/" + iid)
        self.assertEqual(st, 200)
        self.assertEqual(ctype, "image/svg+xml")
        self.assertIn(b"<svg", raw)
        self.assertEqual(hdrs.get("X-Content-Type-Options"), "nosniff")
        self.assertIn("sandbox", hdrs.get("Content-Security-Policy", ""))

        # Isolation: B cannot fetch A's icon (serve path derives from B's own uid).
        self.assertEqual(b.get_raw("/api/icon/" + iid)[0], 404)

        # Content-addressed: re-uploading the same SVG returns the same id and keeps one file on disk.
        self.assertEqual(a.post("/api/icon", {"svg": good})[1]["id"], iid)
        self.assertEqual(len(list(Path(self.tmp).glob("users/*/icons/*.svg"))), 1)

        # Malicious / invalid SVGs are rejected at upload.
        for bad in (
            '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"><rect/></svg>',
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil/x.png"/></svg>',
            '<svg xmlns="http://www.w3.org/2000/svg"><animateTransform attributeName="x"/></svg>',
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,AAAA"/></svg>',
            '<html><body>nope</body></html>',
        ):
            self.assertEqual(a.post("/api/icon", {"svg": bad})[0], 400)

        # Bad ids never traverse out of the per-user icons dir.
        self.assertEqual(a.get_raw("/api/icon/not-hex-..%2F..%2Fprefs")[0], 404)
        self.assertEqual(a.get_raw("/api/icon/deadbeefdeadbeef")[0], 404)  # well-formed but absent


class TestSvgValidation(unittest.TestCase):
    """Unit coverage for the SVG sanitiser (no server needed)."""

    def setUp(self):
        import kiros_web
        self.validate = kiros_web.validate_svg

    def test_accepts_clean_svg(self):
        clean, err = self.validate('<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>')
        self.assertIsNone(err)
        self.assertIn("<svg", clean)

    def test_rejects_unsafe_or_invalid(self):
        for c in (
            "",
            "<svg><script>alert(1)</script></svg>",
            '<svg onload="x()"><rect/></svg>',
            '<svg><rect onclick="x()"/></svg>',
            "<svg><foreignObject/></svg>",
            '<svg><image href="https://evil/x"/></svg>',
            '<svg><image href="//evil/x"/></svg>',
            '<svg><a href="javascript:alert(1)"/></svg>',
            '<!DOCTYPE svg [<!ENTITY a "b">]><svg/>',
            "<html>no</html>",
            "<svg><rect>",            # malformed XML
            "<div><svg/></div>",      # well-formed but root isn't <svg>
        ):
            clean, err = self.validate(c)
            self.assertIsNotNone(err, f"should reject: {c!r}")
            self.assertIsNone(clean)

    def test_rejects_oversize(self):
        big = '<svg xmlns="http://www.w3.org/2000/svg">' + "<rect/>" * 20000 + "</svg>"
        _, err = self.validate(big)
        self.assertIsNotNone(err)


class TestIconGC(unittest.TestCase):
    """Unit coverage for orphan-icon reaping (no server; USERS_DIR pointed at a tmp dir)."""

    def setUp(self):
        import kiros_web
        self.kw = kiros_web
        self.tmp = tempfile.mkdtemp()
        self._orig = kiros_web.USERS_DIR
        kiros_web.USERS_DIR = Path(self.tmp) / "users"

    def tearDown(self):
        self.kw.USERS_DIR = self._orig
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_prune_removes_only_unreferenced(self):
        kw, uid = self.kw, "u1"
        d = kw.icons_dir(uid)
        d.mkdir(parents=True, exist_ok=True)
        for name in ("aaaaaa", "bbbbbb", "cccccc"):
            (d / (name + ".svg")).write_text("<svg/>", encoding="utf-8")
        kw.save_prefs(uid, {"companyIcons": {"X": "custom:aaaaaa", "Y": "home"}})  # only aaaaaa referenced

        self.assertEqual(kw.prune_unreferenced_icons(uid), 2)
        self.assertTrue((d / "aaaaaa.svg").exists())     # referenced → kept
        self.assertFalse((d / "bbbbbb.svg").exists())    # orphan → reaped
        self.assertFalse((d / "cccccc.svg").exists())

        # keep= protects an id mid-upload even though no company references it yet.
        (d / "dddddd.svg").write_text("<svg/>", encoding="utf-8")
        self.assertEqual(kw.prune_unreferenced_icons(uid, keep={"dddddd"}), 0)
        self.assertTrue((d / "dddddd.svg").exists())


class TestCompanyColors(unittest.TestCase):
    """Boundary validation for the per-company colour prefs (values feed a CSS var)."""

    def setUp(self):
        import kiros_web
        self.kw = kiros_web
        self.tmp = tempfile.mkdtemp()
        self._orig = kiros_web.USERS_DIR
        kiros_web.USERS_DIR = Path(self.tmp) / "users"

    def tearDown(self):
        self.kw.USERS_DIR = self._orig
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_valid_colors_stored_lowercased(self):
        kw, uid = self.kw, "u1"
        kw.save_prefs(uid, {"companyColors": {"Acme": "#D97757", "Home": "#5e9da8"}})
        self.assertEqual(kw.load_prefs(uid)["companyColors"], {"Acme": "#d97757", "Home": "#5e9da8"})

    def test_malformed_colors_dropped(self):
        kw, uid = self.kw, "u2"
        kw.save_prefs(uid, {"companyColors": {
            "ok": "#abc123",          # kept
            "short": "#fff",          # 3-digit not allowed → dropped
            "noHash": "d97757",       # missing # → dropped
            "js": "red; }body{x:1",   # injection attempt → dropped
            "num": 123,               # non-string → dropped
        }})
        self.assertEqual(kw.load_prefs(uid)["companyColors"], {"ok": "#abc123"})

    def test_non_dict_colors_reset_to_empty(self):
        kw, uid = self.kw, "u3"
        kw.save_prefs(uid, {"companyColors": ["#ffffff"]})
        self.assertEqual(kw.load_prefs(uid)["companyColors"], {})

    def test_color_style_whitelist(self):
        kw, uid = self.kw, "u4"
        self.assertEqual(kw.load_prefs(uid)["companyColorStyle"], "dot")   # default
        kw.save_prefs(uid, {"companyColorStyle": "outline"})
        self.assertEqual(kw.load_prefs(uid)["companyColorStyle"], "outline")
        kw.save_prefs(uid, {"companyColorStyle": "rainbow"})              # invalid → ignored
        self.assertEqual(kw.load_prefs(uid)["companyColorStyle"], "outline")


# --- Input hardening (crafted API calls; the UI never sends these) -------------
import datetime  # noqa: E402
import email.message  # noqa: E402
import re  # noqa: E402

from test_kiros import LINE_BREAKERS  # noqa: E402  every char str.splitlines() breaks on


class TestInputHardening(_ServerCase):
    """One signed-up user. Each test measures the board before and after, so the
    tests don't depend on each other's leftovers."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.client = Client(cls.base)
        cls.client.post("/api/auth/signup",
                        {"email": "hard@x.co", "name": "H", "password": "password1"}, with_csrf=False)

    def _board_lines(self) -> list:
        board = next(Path(self.tmp).glob("users/*/KIROS.md"))
        return board.read_text(encoding="utf-8").splitlines()

    def _shape(self) -> tuple:
        """(board line count, task count, front codes, companies) — what an injection would change."""
        data = self.client.get("/api/tasks")[1]
        return (len(self._board_lines()), len(data["tasks"]),
                [f["code"] for f in data["fronts"]], data["companies"])

    def test_task_save_line_breakers_cannot_inject_lines(self):
        lines, tasks, fronts, companies = self._shape()
        for n, ch in enumerate(LINE_BREAKERS):
            status, _ = self.client.post("/api/task/save", {"lane": "active", "fields": {
                "title": "sep %d" % n + ch + "- [ ] (PR-HOME) injected by title",
                "group": "g" + ch + "## 🎯 Fronts" + ch + "- [HACK] Owned · importance:5 · surface:Evil",
                "front": "PR-HOME", "est": "1h"}})
            self.assertEqual(status, 200, hex(ord(ch)))
        added = len(LINE_BREAKERS)                              # one task = one line, nothing else
        self.assertEqual(self._shape(), (lines + added, tasks + added, fronts, companies))

    def test_task_save_energy_cannot_inject_lines(self):
        lines, tasks, fronts, companies = self._shape()
        status, _ = self.client.post("/api/task/save", {"lane": "active", "fields": {
            "title": "energy probe", "front": "PR-HOME",
            "energy": "low\n## 🎯 Fronts\n- [HACK] Owned · importance:5 · surface:Evil"}})
        self.assertEqual(status, 200)
        self.assertEqual(self._shape(), (lines + 1, tasks + 1, fronts, companies))

    def test_task_save_rejects_unknown_lane(self):
        # `lane` picks the section to write under; anything else used to become a new
        # '## Heading' (or land the task in Companies / Fronts by substring match).
        shape = self._shape()
        for lane in ("nope", "compan", "front",
                     "x\n## 🎯 Fronts\n- [HACK] Owned · importance:5 · surface:Evil", ["active"], 7):
            status, body = self.client.post("/api/task/save", {
                "lane": lane, "fields": {"title": "lane probe", "front": "PR-HOME"}})
            self.assertEqual(status, 400, repr(lane))
            self.assertIn("lane", body["error"])
        self.assertEqual(self._shape(), shape)                  # nothing was written

    def test_task_save_still_accepts_every_real_lane(self):
        lines, tasks, fronts, companies = self._shape()
        for lane in ("inbox", "active", "today", "parking", "done", None):   # None → default lane
            status, body = self.client.post("/api/task/save", {
                "lane": lane, "fields": {"title": "lane ok %s" % lane, "front": "PR-HOME"}})
            self.assertEqual((status, body["ok"]), (200, True), repr(lane))
        self.assertEqual(self._shape(), (lines + 6, tasks + 6, fronts, companies))

    def test_absurd_due_date_does_not_take_the_calendar_feed_down(self):
        c = self.client
        soon = datetime.date.today() + datetime.timedelta(days=3)
        for title, due in (("end of time", "9999-12-31"), ("year one", "0001-01-01"),
                           ("sane deadline", soon.isoformat())):
            status, _ = c.post("/api/task/save", {"lane": "inbox", "fields": {
                "title": title, "front": "PR-HOME", "due": due}})
            self.assertEqual(status, 200, title)
        token = c.get("/api/me")[1]["icsToken"]
        status, ctype, raw, _ = c.get_raw("/u/%s/kiros.ics" % token)     # used to drop the connection
        self.assertEqual(status, 200)
        feed = raw.decode("utf-8")
        self.assertIn("BEGIN:VCALENDAR", feed)
        self.assertIn("DTSTART;VALUE=DATE:%s" % soon.strftime("%Y%m%d"), feed)
        self.assertNotIn("DATE:9999", feed)
        self.assertNotIn("DATE:0001", feed)

    def test_overlong_fields_are_rejected_with_a_clear_message(self):
        name, title, link = "n" * 121, "t" * 501, "https://x.co/" + "u" * 2000
        ok_task = {"title": "fine", "front": "PR-HOME"}
        cases = [
            ("/api/task/save", {"lane": "active", "fields": {**ok_task, "title": title}}, "Task name"),
            ("/api/task/save", {"lane": "active", "fields": {**ok_task, "group": name}}, "Project"),
            ("/api/task/save", {"lane": "active", "fields": {**ok_task, "delegate": name}}, "Delegate"),
            ("/api/task/save", {"lane": "active", "fields": {**ok_task, "front": name}}, "Category"),
            ("/api/task/save", {"lane": "active", "fields": {**ok_task, "energy": name}}, "Energy"),
            ("/api/task/save", {"lane": "active", "fields": {**ok_task, "url": link}}, "Link"),
            ("/api/capture", {"text": title}, "Capture"),
            ("/api/company/save", {"name": name}, "Company name"),
            ("/api/company/rename", {"old": "Personal", "new": name}, "Company name"),
            ("/api/project/save", {"company": "Personal", "name": name}, "Category name"),
            ("/api/project/save", {"company": name, "name": "Cat"}, "Company name"),
            ("/api/front/update", {"code": "PR-HOME", "name": name}, "Category name"),
        ]
        shape = self._shape()
        for path, payload, label in cases:
            status, body = self.client.post(path, payload)
            self.assertEqual(status, 400, "%s (%s)" % (path, label))
            self.assertFalse(body["ok"])
            self.assertIn(label + " is too long (max ", body["error"])
        self.assertEqual(self._shape(), shape)                  # nothing was written

    def test_fields_exactly_at_the_limit_are_accepted(self):
        c = self.client
        lines, tasks, fronts, companies = self._shape()
        status, body = c.post("/api/task/save", {"lane": "active", "fields": {
            "title": "t" * 500, "front": "PR-HOME", "group": "g" * 120,
            "url": "https://x.co/" + "u" * (2000 - len("https://x.co/"))}})
        self.assertEqual((status, body["ok"]), (200, True))
        self.assertEqual(c.post("/api/company/save", {"name": "c" * 120})[1]["ok"], True)
        status, body = c.post("/api/project/save", {"company": "Personal", "name": "p" * 120})
        self.assertEqual((status, body["ok"]), (200, True))
        self.assertEqual(c.post("/api/front/update", {"code": body["code"], "name": "q" * 120})[1]["ok"], True)
        after = self._shape()
        self.assertEqual((after[0], after[1]), (lines + 3, tasks + 1))
        self.assertEqual(len(after[2]), len(fronts) + 1)
        self.assertEqual(len(after[3]), len(companies) + 1)

    def test_out_of_range_priority_numbers_cannot_break_the_board(self):
        # A 400-digit importance used to be written to the board; scoring it (int x float)
        # then raised OverflowError on every /api/tasks and /api/board for that user.
        c, huge = self.client, 10 ** 400
        for n, bad in enumerate((huge, -3, 0, 6, float("inf"), "99")):
            status, body = c.post("/api/task/save", {"lane": "inbox", "fields": {
                "title": "priority probe %d" % n, "front": "PR-HOME", "importance": bad, "urgency": bad}})
            self.assertEqual((status, body["ok"]), (200, True), repr(bad)[:20])
        status, body = c.post("/api/project/save", {"company": "Personal", "name": "Huge", "importance": huge})
        self.assertEqual(status, 200)
        code = body["code"]
        for field in ("importance", "urgency"):
            for bad in (huge, 0, 6, "x"):
                status, body = c.post("/api/front/update", {"code": code, field: bad})
                self.assertEqual(status, 400, "%s=%r" % (field, str(bad)[:8]))
                self.assertIn("1 to 5", body["error"])
        self.assertTrue(c.post("/api/front/update", {"code": code, "importance": 5, "urgency": "2"})[1]["ok"])

        status, data = c.get("/api/tasks")                       # the board still loads
        self.assertEqual(status, 200)
        self.assertEqual(c.get("/api/board")[0], 200)
        probes = [t for t in data["tasks"] if t["title"].startswith("priority probe")]
        self.assertEqual(len(probes), 6)
        self.assertEqual({(t["importance"], t["urgency"]) for t in probes}, {(None, None)})   # unset → inherits
        front = next(f for f in data["fronts"] if f["code"] == code)
        self.assertEqual((front["importance"], front["urgency"]), (5, 2))

    def test_valid_priority_numbers_are_kept(self):
        c = self.client
        raw = c.post("/api/task/save", {"lane": "inbox", "fields": {
            "title": "keeps its numbers", "front": "PR-HOME", "importance": 5, "urgency": "1"}})[1]["raw"]
        self.assertIn("importance:5 · urgency:1", raw)

    def test_overlong_account_fields_are_refused(self):
        c, fresh = self.client, Client(self.base)
        status, body = fresh.post("/api/auth/signup", {"email": "long@x.co", "name": "n" * 121,
                                                       "password": "password1"}, with_csrf=False)
        self.assertEqual(status, 400)
        self.assertIn("Name is too long", body["error"])
        status, body = c.post("/api/profile/name", {"name": "n" * 121})
        self.assertEqual(status, 400)
        self.assertIn("Name is too long", body["error"])
        self.assertTrue(c.post("/api/profile/name", {"name": "n" * 120})[1]["ok"])
        # An e-mail longer than any real address never becomes a rate-limiter key.
        status, body = fresh.post("/api/auth/login", {"email": "a" * 300 + "@x.co", "password": "password1"},
                                  with_csrf=False)
        self.assertEqual((status, body["error"]), (400, "Wrong email or password."))
        import kiros_web
        self.assertEqual(kiros_web.limiter_email("A@X.co "), "a@x.co")
        self.assertIsNone(kiros_web.limiter_email("a" * 300 + "@x.co"))

    def test_structure_names_cannot_inject_lines(self):
        c = self.client
        for ch in ("\n", "\x85"):
            lines, tasks, fronts, companies = self._shape()
            headings = [ln for ln in self._board_lines() if ln.startswith("## ")]
            task_line = ch + "## 🔥 Active set" + ch + "- [ ] (PR-HOME) injected by name"
            front_line = ch + "- [HACK] Owned · importance:5 · surface:Evil"
            tag = "%02x" % ord(ch)

            self.assertEqual(c.post("/api/company/save", {"name": "Co" + tag + task_line})[0], 200)
            status, body = c.post("/api/project/save",
                                  {"company": "Personal", "name": "Cat" + tag + front_line, "importance": 3})
            self.assertEqual(status, 200)
            code = body["code"]
            self.assertEqual(c.post("/api/front/update", {"code": code, "name": "Ren" + tag + front_line})[0], 200)
            status, body2 = c.post("/api/project/save",
                                   {"company": "Grp" + tag + task_line, "name": "Cat", "importance": 3})
            self.assertEqual(status, 200)
            status, renamed = c.post("/api/company/rename",                      # stored name = the flattened one
                                     {"old": "Co" + tag + task_line.replace(ch, " "),
                                      "new": "Co" + tag + "b" + task_line})
            self.assertEqual((status, renamed["ok"]), (200, True), tag)

            after_lines, after_tasks, after_fronts, after_companies = self._shape()
            self.assertEqual(after_tasks, tasks, tag)                               # no task injected
            self.assertEqual(sorted(after_fronts), sorted(fronts + [code, body2["code"]]), tag)   # no HACK front
            self.assertEqual([ln for ln in self._board_lines() if ln.startswith("## ")], headings, tag)
            # company +1 line · category +1 · new company group +3 ('### x', front, blank) · renames +0
            self.assertEqual(after_lines, lines + 5, tag)
            self.assertEqual(len(after_companies), len(companies) + 2, tag)


class TestBoardSizeCap(_ServerCase):
    """A board at its size cap stops growing, but can still be worked back down."""

    def test_full_board_refuses_growth_but_can_be_worked_down(self):
        import kiros_web
        c = Client(self.base)
        c.post("/api/auth/signup", {"email": "big@x.co", "name": "B", "password": "password1"}, with_csrf=False)
        token = c.post("/api/token/create", {})[1]["token"]
        raw = c.post("/api/task/save", {"lane": "active", "fields": {
            "title": "made before the cap", "front": "PR-HOME"}})[1]["raw"]

        board = next(Path(self.tmp).glob("users/*/KIROS.md"))
        normal = board.read_text(encoding="utf-8")
        filler = "\n## Filler the parser skips\n" + ("x" * 99 + "\n") * (kiros_web.MAX_BOARD_BYTES // 100 + 1)
        board.write_text(normal + filler, encoding="utf-8")
        self.assertGreaterEqual(board.stat().st_size, kiros_web.MAX_BOARD_BYTES)

        new_task = {"lane": "active", "fields": {"title": "one more", "front": "PR-HOME"}}
        for path, payload in (("/api/task/save", new_task),
                              ("/api/capture", {"text": "one more thought"}),
                              ("/api/company/save", {"name": "One More Co"}),
                              ("/api/project/save", {"company": "Personal", "name": "One more"})):
            status, body = c.post(path, payload)
            self.assertEqual(status, 413, path)
            self.assertIn("board is full", body["error"])
        req = urllib.request.Request(                              # the bearer ingest path too
            self.base + "/api/ingest/tasks", method="POST",
            data=json.dumps({"meeting_id": "full", "tasks": [{"idx": 0, "title": "one more"}]}).encode(),
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + token})
        with self.assertRaises(urllib.error.HTTPError) as refused:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(refused.exception.code, 413)
        refused.exception.close()
        self.assertEqual(board.read_text(encoding="utf-8"), normal + filler)   # nothing was added

        # Finishing and deleting stay open, so the user can always get back under the cap.
        self.assertTrue(c.post("/api/complete", {"raw": raw, "done": True})[1]["ok"])
        self.assertTrue(c.post("/api/task/delete", {"raw": raw.replace("[ ]", "[x]", 1)})[1]["ok"])

        board.write_text(normal, encoding="utf-8")                 # under the cap again
        status, body = c.post("/api/task/save", new_task)
        self.assertEqual((status, body["ok"]), (200, True))


class TestStarterBoardRoundTrip(unittest.TestCase):
    """The hardening only changes what gets WRITTEN for hostile input. A board that
    already exists must read, and be re-written, exactly as before — checked on the
    board every new user starts with. (Passes on the pre-hardening code too.)"""

    def setUp(self):
        import kiros
        import kiros_web
        self.kiros, self.board_text = kiros, kiros_web.STARTER_BOARD

    def test_parsed_shape_is_unchanged(self):
        board = self.kiros.parse_board(self.board_text)
        self.assertEqual(board.companies, ["Acme Studio", "Northwind", "Personal"])
        self.assertEqual(list(board.fronts), ["AS-DES", "AS-SALE", "NW-APP", "NW-MKT", "PR-HLTH", "PR-HOME"])
        self.assertEqual({lane: len(tasks) for lane, tasks in board.sections.items()},
                         {"active": 3, "today": 2, "inbox": 1, "parking": 1})
        self.assertEqual(board.inbox_raw, [])
        self.assertEqual((board.weights["stale_cap"], board.weights["day_capacity"]), (0.6, 6.0))

    def test_every_task_and_category_line_reformats_to_itself(self):
        k, tasks, fronts = self.kiros, 0, 0
        for line in self.board_text.splitlines():
            task, front = k.parse_task(line), k.parse_front(line)
            if task:
                tasks += 1
                self.assertEqual(k.format_task_line(task), line)
            if front:
                fronts += 1
                self.assertEqual(k.format_front_line(front.code, front.name, front.surface,
                                                     front.importance, front.urgency), line)
        self.assertEqual((tasks, fronts), (7, 6))                # the loop really covered the board

    def test_writes_that_net_to_nothing_leave_the_file_byte_identical(self):
        k = self.kiros
        fh = tempfile.NamedTemporaryFile("w", suffix=".md", delete=False, encoding="utf-8")
        fh.write(self.board_text)
        fh.close()
        path, original = fh.name, Path(fh.name).read_bytes()

        line = k.format_task_line(k.Task(title="temporary", front="PR-HOME"))
        self.assertTrue(k.add_task_line(path, "active", line) and k.remove_line(path, line))
        self.assertTrue(k.add_capture(path, "temporary thought") and k.remove_line(path, "- temporary thought"))
        self.assertTrue(k.add_company(path, "Temp Co") and k.remove_company(path, "Temp Co"))
        self.assertTrue(k.add_front(path, "PR-TEMP", "Temp", "Personal", 3) and k.remove_front(path, "PR-TEMP"))
        self.assertTrue(k.rename_company(path, "Northwind", "Northwind X")
                        and k.rename_company(path, "Northwind X", "Northwind"))
        self.assertTrue(k.update_front(path, "AS-DES", importance=3, name="Design"))
        dentist = "- [ ] (PR-HLTH) Book the dentist · importance:3 · urgency:3 · est:30m"
        self.assertTrue(k.toggle_task_done(path, dentist, True)
                        and k.toggle_task_done(path, dentist.replace("[ ]", "[x]"), False))
        self.assertEqual(Path(path).read_bytes(), original)


class TestClientAddress(unittest.TestCase):
    """What the login / signup rate limiters key on. Only the entry the nearest proxy
    wrote is trustworthy, and a proxy always writes LAST — anything before it came
    from the client, who must not be able to choose its own limiter key."""

    def setUp(self):
        import kiros_web
        self.kw = kiros_web

    def _ip(self, *xff_headers, peer=("10.0.0.9", 5555)):
        handler = self.kw.Handler.__new__(self.kw.Handler)      # no socket: only what _client_ip reads
        handler.headers = email.message.Message()
        for value in xff_headers:
            handler.headers["X-Forwarded-For"] = value
        handler.client_address = peer
        return handler._client_ip()

    def test_single_entry_is_used_as_is(self):
        self.assertEqual(self._ip("203.0.113.7"), "203.0.113.7")

    def test_entries_the_client_put_in_front_are_ignored(self):
        self.assertEqual(self._ip("198.51.100.1, 203.0.113.7"), "203.0.113.7")
        self.assertEqual(self._ip("made-up,198.51.100.1 ,  203.0.113.7 "), "203.0.113.7")

    def test_a_second_header_line_from_the_client_is_ignored_too(self):
        self.assertEqual(self._ip("198.51.100.1", "203.0.113.7"), "203.0.113.7")

    def test_no_usable_header_falls_back_to_the_socket_peer(self):
        self.assertEqual(self._ip(), "10.0.0.9")
        self.assertEqual(self._ip(" , "), "10.0.0.9")

    # Behind Cloudflare the proxy's peer is a Cloudflare edge, not the visitor. Cloudflare
    # names the visitor in CF-Connecting-IP — believed only when the peer really is Cloudflare,
    # because the origin also answers direct connections, where anyone can send that header.
    def _ip_cf(self, xff, visitor):
        handler = self.kw.Handler.__new__(self.kw.Handler)
        handler.headers = email.message.Message()
        handler.headers["X-Forwarded-For"] = xff
        if visitor is not None:
            handler.headers["CF-Connecting-IP"] = visitor
        handler.client_address = ("10.0.0.9", 5555)
        return handler._client_ip()

    def test_visitor_address_is_taken_from_cloudflare_when_the_peer_is_cloudflare(self):
        self.assertEqual(self._ip_cf("172.68.1.2", "203.0.113.50"), "203.0.113.50")
        self.assertEqual(self._ip_cf("2606:4700::1234", "2001:db8::7"), "2001:db8::7")
        self.assertEqual(self._ip_cf("198.51.100.1, 162.158.9.9", " 203.0.113.50 "), "203.0.113.50")

    def test_cloudflare_header_is_ignored_from_a_direct_connection(self):
        self.assertEqual(self._ip_cf("203.0.113.7", "198.51.100.99"), "203.0.113.7")

    def test_cloudflare_peer_without_a_usable_header_keys_on_the_peer(self):
        self.assertEqual(self._ip_cf("172.68.1.2", None), "172.68.1.2")
        self.assertEqual(self._ip_cf("172.68.1.2", "not-an-address"), "172.68.1.2")
        self.assertEqual(self._ip_cf("172.68.1.2", "x" * 5000), "172.68.1.2")

    def test_cloudflare_ranges_match_the_published_list(self):
        # cloudflare.com/ips-v4 + ips-v6 as fetched 2026-12-03 — refresh both together.
        self.assertEqual(sorted(str(n) for n in self.kw.CLOUDFLARE_NETS), sorted([
            "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
            "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
            "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
            "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
            "2a06:98c0::/29", "2c0f:f248::/32"]))


class TestContentSecurityPolicy(_ServerCase):
    """Every HTML page carries the CSP; the policy must keep allowing what the pages
    actually load, or the app breaks silently in the browser."""

    HTML_PAGES = ("index.html", "admin.html", "login.html", "signup.html", "forgot.html", "reset.html")

    def _policy(self, headers: dict) -> dict:
        """{directive: [sources]} from a response's Content-Security-Policy header."""
        raw = headers.get("Content-Security-Policy", "")
        return {part.split()[0]: part.split()[1:] for part in raw.split(";") if part.strip()}

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.client = Client(cls.base)                                  # first signup = admin, so /admin serves
        cls.client.post("/api/auth/signup",
                        {"email": "csp@x.co", "name": "C", "password": "password1"}, with_csrf=False)

    def test_html_pages_carry_the_policy(self):
        c = self.client
        public = self._policy(Client(self.base).get_raw("/login")[3])  # signed out
        app, admin = self._policy(c.get_raw("/")[3]), self._policy(c.get_raw("/admin")[3])
        self.assertEqual(public, app)
        self.assertEqual(app, admin)
        self.assertEqual(app["default-src"], ["'self'"])
        self.assertEqual(app["object-src"], ["'none'"])
        self.assertEqual(app["frame-ancestors"], ["'none'"])
        self.assertEqual(app["base-uri"], ["'self'"])
        self.assertEqual(app["form-action"], ["'self'"])
        self.assertEqual(app["connect-src"], ["'self'", "https://cloudflareinsights.com"])
        for directive, sources in app.items():                        # never a blanket allow
            self.assertFalse({"*", "http:", "https:", "'unsafe-eval'"} & set(sources), directive)

    def test_policy_allows_every_origin_the_pages_load_from(self):
        import kiros_web
        policy = self._policy({"Content-Security-Policy": kiros_web.CSP})
        allowed = {s for sources in policy.values() for s in sources}
        web = HERE / "web"
        for page in self.HTML_PAGES:
            html = (web / page).read_text(encoding="utf-8")
            for origin in re.findall(r"""(?:href|src)=["'](https?://[^/"']+)""", html):
                self.assertIn(origin, allowed, "%s loads from %s" % (page, origin))
        # The font stylesheet (googleapis) pulls its font files from gstatic.
        self.assertIn("https://fonts.googleapis.com", policy["style-src"])
        self.assertIn("https://fonts.gstatic.com", policy["font-src"])

    def test_policy_allows_what_the_proxy_adds_in_production(self):
        # Cloudflare, in front of production, injects its analytics beacon into every
        # HTML page: a script from static.cloudflareinsights.com that reports to
        # cloudflareinsights.com. It is not in the repo's HTML, so the scan above
        # cannot see it — seen on the live login page, 2026-12-03.
        import kiros_web
        policy = self._policy({"Content-Security-Policy": kiros_web.CSP})
        self.assertIn("https://static.cloudflareinsights.com", policy["script-src"])
        self.assertIn("https://cloudflareinsights.com", policy["connect-src"])

    def test_json_and_icon_responses_keep_their_own_headers(self):
        c = self.client
        self.assertNotIn("Content-Security-Policy", c.get_raw("/api/me")[3])          # documents only
        svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>'
        iid = c.post("/api/icon", {"svg": svg})[1]["id"]
        self.assertIn("sandbox", c.get_raw("/api/icon/" + iid)[3]["Content-Security-Policy"])   # unchanged


class TestCalendarFeed(unittest.TestCase):
    """The ICS feed is built from board text and free-form notes. Neither may break
    out of its content line. (No server; ics_for is pure.)"""

    TODAY = datetime.date(2026, 6, 6)
    BOARD = ("## 🎯 Fronts\n- [PR-HOME] Home · importance:2 · surface:Personal\n\n"
             "## 🔥 Active set\n%s\n")

    def setUp(self):
        import kiros
        import kiros_web
        self.kiros, self.kw = kiros, kiros_web

    def _feed(self, task_lines: str, descs=None) -> str:
        board = self.kiros.parse_board(self.BOARD % task_lines)
        return self.kw.ics_for(board, self.TODAY, descs or {}, [])

    @staticmethod
    def _content_lines(feed: str) -> list:
        """Lines as a LENIENT calendar client sees them: CRLF, lone CR or lone LF all end one."""
        return re.split(r"\r\n|\r|\n", feed)

    def test_escape_maps_every_newline_style_to_the_escaped_newline(self):
        self.assertEqual(self.kw._ics_escape("a\r\nb\rc\nd"), "a\\nb\\nc\\nd")
        self.assertEqual(self.kw._ics_escape("semi;comma,back\\slash"), "semi\\;comma\\,back\\\\slash")

    def test_carriage_return_in_a_note_cannot_forge_an_event(self):
        task = "- [ ] (PR-HOME) Pay rent · est:30m · due:2026-06-10 · url:kiros:local:rent"
        honest = self._content_lines(self._feed(task, {"kiros:local:rent": "real note"}))
        note = "real note\rEND:VEVENT\rBEGIN:VEVENT\rSUMMARY:forged\r\nmore"
        feed = self._feed(task, {"kiros:local:rent": note})
        self.assertIsNone(re.search(r"\r(?!\n)", feed))                      # no bare CR anywhere
        lines = self._content_lines(feed)
        self.assertGreater(honest.count("BEGIN:VEVENT"), 0)
        self.assertEqual(lines.count("BEGIN:VEVENT"), honest.count("BEGIN:VEVENT"))   # same events as an honest note
        self.assertEqual(lines.count("END:VEVENT"), honest.count("END:VEVENT"))
        self.assertFalse(any(ln.startswith("SUMMARY:forged") for ln in lines))

    def _event_days(self, task_lines: str) -> set:
        return {ln.rsplit(":", 1)[1] for ln in self._content_lines(self._feed(task_lines))
                if ln.startswith("DTSTART")}

    def test_absurd_due_dates_are_left_out_instead_of_breaking_the_feed(self):
        # due:9999-12-31 used to raise OverflowError (day + 1) and fail the whole feed.
        days = self._event_days("\n".join([
            "- [ ] (PR-HOME) End of time · est:30m · due:9999-12-31",
            "- [ ] (PR-HOME) Year one · est:30m · due:0001-01-01",
            "- [ ] (PR-HOME) Real deadline · est:30m · due:2026-06-10"]))
        self.assertEqual(days, {"20260606", "20260610"})        # today's plan + the one real deadline

    def test_due_date_horizon_boundary(self):
        horizon = datetime.timedelta(days=self.kw.ICS_HORIZON_DAYS)
        one_day = datetime.timedelta(days=1)
        task = "- [ ] (PR-HOME) Edge · est:30m · due:%s"
        for due, shown in ((self.TODAY + horizon, True), (self.TODAY + horizon + one_day, False),
                           (self.TODAY - horizon, True), (self.TODAY - horizon - one_day, False)):
            days = self._event_days(task % due.isoformat())
            self.assertEqual(due.strftime("%Y%m%d") in days, shown, due.isoformat())

    def test_overdue_and_far_but_sane_deadlines_still_appear(self):
        days = self._event_days("\n".join([
            "- [ ] (PR-HOME) Long overdue · est:30m · due:2019-01-15",
            "- [ ] (PR-HOME) Ten years out · est:30m · due:2036-06-06"]))
        self.assertEqual(days, {"20260606", "20190115", "20360606"})


if __name__ == "__main__":
    unittest.main()
