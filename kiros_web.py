#!/usr/bin/env python3
"""Kiros web — multi-user. A thin, calm UI over the same engine.

ALL prioritization logic stays in kiros.py. This file serves the SPA + auth
screens, authenticates via cookie sessions (store.py / auth.py), and resolves
every board/sidecar path PER REQUEST from the logged-in user's id — never from
anything the client sends. That single rule is the tenant-isolation guarantee.

No build step, stdlib only:
    KIROS_DEV=1 python3 kiros_web.py        # http://localhost:8765
"""
from __future__ import annotations

import base64
import contextlib
import dataclasses
import hashlib
import ipaddress
import json
import os
import re
import shutil
import sys
import threading
import traceback
import webbrowser
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import auth
import braindump
import kiros
from store import Store

ROOT = Path(__file__).parent


def _load_dotenv(path: Path) -> None:
    """Load KEY=VALUE pairs from a .env into os.environ (existing env always wins)."""
    try:
        raw_lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for raw in raw_lines:
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key, val = key.strip(), val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            os.environ.setdefault(key, val)


_load_dotenv(ROOT / ".env")

DATA = Path(os.environ.get("KIROS_DATA", str(ROOT / "data")))   # holds kiros.db + users/<uid>/
DB_PATH = Path(os.environ.get("KIROS_DB") or (DATA / "kiros.db"))
USERS_DIR = DATA / "users"
WEB_DIR = ROOT / "web"
HOST = os.environ.get("KIROS_HOST", "127.0.0.1")
PORT = int(os.environ.get("KIROS_PORT", "8765"))
DEV = bool(os.environ.get("KIROS_DEV"))          # local http: drop Secure cookie + expose reset link
TODAY_DEFAULT_N = 3
TODAY_SCREEN_N = 5
SESSION_MAX_AGE = 60 * 60 * 24 * 30
MAX_BODY = 1 << 20                                # reject request bodies larger than 1 MiB
# Field caps for interactive writes — the sizes the ingest path already enforces. Every
# one of these fields lands in the board, and the board is copied on each write (50
# snapshots), so without a cap a single request could add ~1 MiB fifty times over.
MAX_TASK_TITLE = 500                              # chars: task name, capture text
MAX_NAME = 120                                    # chars: company, category, project, delegate
MAX_TASK_URL = 2000                               # chars: a task's source link
MAX_EMAIL = 254                                   # chars: longest valid address (auth.valid_email)
# Cloudflare's published ranges (cloudflare.com/ips-v4, /ips-v6 — fetched 2026-12-03).
# CF-Connecting-IP is believed only from these peers: the origin also answers direct
# connections, where anyone can send that header. ASSUMES Cloudflare stays in front and
# this list is refreshed when theirs changes; a stale list fails safe (the limiter falls
# back to the proxy's peer address, as before).
CLOUDFLARE_NETS = tuple(ipaddress.ip_network(n) for n in (
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
    "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
    "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
    "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
    "2a06:98c0::/29", "2c0f:f248::/32"))
# The fields are capped, but tasks can still be added without end — so the board itself
# has a ceiling too (roughly 14,000 task lines). Past it, the routes that add or lengthen
# lines answer 413; completing, reordering and deleting stay open, so a full board can
# always be worked back down.
MAX_BOARD_BYTES = 2 << 20
BOARD_FULL_ERROR = "Your board is full. Delete some tasks (Done is a good place to start) to add more."
BOARD_GROWING_ROUTES = frozenset({"/api/capture", "/api/task/save", "/api/company/save",
                                  "/api/company/rename", "/api/project/save", "/api/front/update"})

# --- SolWhisper ingest (POST /api/ingest/tasks) limits ------------------------
MAX_INGEST_TASKS = 50                             # tasks per ingest call
MAX_INGEST_TITLE = 500                            # chars
MAX_INGEST_DESC = 5000                            # chars (lives in the JSON sidecar)
MAX_INGEST_SHORT = 120                            # company / category / project chars
MAX_INGEST_MEETING_ID = 200                       # chars
ENERGY_LEVELS = ("low", "med", "high")
# Day-one stance: the extractor's importance/urgency are validated but NOT applied
# (tasks inherit their front instead). Flip to True once the extraction is trusted.
TRUST_INGEST_PRIORITY = False
# Allowed `source` values → whether to keep the payload's importance/urgency. The
# source also namespaces the idempotency url (`<source>:<meeting_id>:<idx>`).
# "claude" = an assistant filing what the user told it directly (like the brain
# dump), so stated priority is kept; SolWhisper's meeting extractor stays a guess.
INGEST_SOURCES = {"solwhisper": TRUST_INGEST_PRIORITY, "claude": True}


def _env_int(name: str, default: int) -> int:
    try:
        return max(1, int(os.environ.get(name, "") or default))
    except ValueError:
        return default


# --- Brain dump (POST /api/braindump) — dictate → Claude → Inbox ----------------
# OFF unless KIROS_BRAINDUMP is "admin" (admins only) or "all" (every user). The
# API key is the server's, so in a multi-user deploy "admin" keeps the spend yours.
# See docs/braindump.md; the Claude-facing half lives in braindump.py.
BRAINDUMP_MODE = os.environ.get("KIROS_BRAINDUMP", "").strip().lower()
BRAINDUMP_RATE = auth.RateLimiter(max_hits=_env_int("KIROS_BRAINDUMP_RATE_MAX", 20),
                                  window_seconds=60 * 60)     # sorts per user per hour
# …and across ALL users together: in "all" mode anyone who can sign up can spend the
# key, so the per-user quota alone does not bound the bill. This does.
BRAINDUMP_GLOBAL_RATE = auth.RateLimiter(max_hits=_env_int("KIROS_BRAINDUMP_GLOBAL_MAX", 200),
                                         window_seconds=60 * 60)
BRAINDUMP_URL_PREFIX = braindump.URL_PREFIX                    # task url = <prefix>:<dump_id>:<idx>
_DUMP_ID_RE = re.compile(r"[a-f0-9]{8,32}")                   # client-generated idempotency key (use fullmatch)
BRAINDUMP_ROUTES = {                                          # POST path → Handler method
    "/api/braindump": "_braindump",                           # sort a dump into Inbox tasks (calls Claude)
    "/api/braindump/status": "_braindump_status",             # did this dump land? (free)
    "/api/braindump/undo": "_braindump_undo",                 # take a dump back
}
# kind → (HTTP status, what the user is told). Upstream detail never leaves the server log.
BRAINDUMP_ERRORS = {
    "invalid": (400, "Nothing to sort — say or type something first."),
    "too_long": (413, "That's a long one — split it into two dumps."),
    "full": (413, BOARD_FULL_ERROR),
    "in_progress": (409, "Still sorting your last dump — give it a few seconds, then try again."),
    "rate_limited": (429, "Brain dump has hit its hourly limit. Try again in a little while."),
    "refused": (422, "Claude declined to sort this one. Reword it, or save it as one task."),
    "truncated": (422, "Too much for one go — split the dump in two and try again."),
    "storage": (500, "Couldn't save the tasks. Nothing was added — try again."),
    "unconfigured": (503, "Brain dump isn't set up on this server yet."),
    "busy": (503, "Claude is busy right now. Try again in a moment."),
    "network": (503, "Couldn't reach Claude. Try again in a moment."),
    "auth": (502, "Brain dump is misconfigured on the server (API key, billing or model)."),
    "upstream": (502, "Claude couldn't process that. Try again."),
    "malformed": (502, "Claude returned something unreadable. Try again."),
}

# Per-user starter board, written on first login if the user has no board yet.
# A new user's first board is pre-filled with a small EXAMPLE set (cleared the
# moment they add their own contexts in onboarding — see /api/examples/clear).
# It exists to teach the one thing that isn't obvious: the three levels —
# Company · Category · Project — and that "Project" flexes by context:
#   • Acme Studio (an agency) → Project = the CLIENT  (Bluebird Café, across two categories)
#   • Northwind  (a product)  → Project = an INITIATIVE (Onboarding v2 / Growth)
#   • Personal                → no Project — two levels are plenty
# Tasks are deliberately date-free (no added:/due:) so they never drift stale or
# overdue for someone who signs up months from now. The "Start here" task carries
# a stable local description key (seeded in STARTER_DESCRIPTIONS below).
STARTER_BOARD = """# KIROS

## ⚙️ Tuning
- imp_mult = 2.0
- urg_mult = 1.5
- deadline_max = 12.0
- overdue_bonus = 6.0
- stale_days = 3
- stale_boost = 0.12
- stale_cap = 0.6
- avoid_flag_boost = 0.6
- wip_cap = 3
- day_capacity = 6

## 🏢 Companies
- Acme Studio
- Northwind
- Personal

## 🎯 Fronts

### Acme Studio
- [AS-DES] Design · importance:3 · surface:Acme Studio
- [AS-SALE] Sales · importance:4 · surface:Acme Studio

### Northwind
- [NW-APP] App · importance:4 · surface:Northwind
- [NW-MKT] Marketing · importance:3 · surface:Northwind

### Personal
- [PR-HLTH] Health · importance:3 · surface:Personal
- [PR-HOME] Home · importance:2 · surface:Personal

## 🔥 Active set
- [ ] (PR-HOME) 👋 Start here — tap to see how Kiros works · importance:3 · urgency:2 · est:30m · url:kiros:local:welcome
- [ ] (AS-DES) Send logo concepts to Bluebird Café · importance:4 · urgency:5 · est:1h · group:Bluebird Café
- [ ] (NW-APP) Wire up the signup screen · importance:4 · urgency:4 · est:2h · group:Onboarding v2

## ✅ Today
- [ ] (AS-SALE) Follow up on the Bluebird quote · importance:5 · urgency:4 · est:30m · group:Bluebird Café
- [ ] (PR-HLTH) Book the dentist · importance:3 · urgency:3 · est:30m

## 🤝 Delegated

## 📥 Inbox
- [ ] (PR-HOME) Rearrange the home office · importance:2 · urgency:1 · est:1h

## 🅿️ Parking lot
- [ ] (NW-MKT) Someday: start a newsletter · importance:2 · urgency:1 · est:4h · group:Growth

## 🏁 Done
"""

# The companies seeded above. The onboarding finish step purges these once the
# user has added contexts of their own (single source of truth for that cleanup).
EXAMPLE_COMPANIES = ("Acme Studio", "Northwind", "Personal")

# Seeded alongside STARTER_BOARD: the description shown when the user taps the
# "Start here" card. Keyed by that task's stable local url. This is the in-app
# explainer for the Company/Category/Project model and how priority is scored.
STARTER_DESCRIPTIONS = {
    "kiros:local:welcome": (
        "Welcome to Kiros — a calm filter for the few things that matter, not another endless list.\n\n"
        "This board is pre-filled with examples. Poke at them to see how it works. They clear "
        "themselves the moment you add your own contexts in setup — or remove them anytime in "
        "Settings ⚙ (open a company, Remove).\n\n"
        "THREE LEVELS organise everything — you can see them on the line of each card:\n"
        "• Company — an area of work or life (Acme Studio, Northwind, Personal)\n"
        "• Category — a type of work inside it (Design, App, Health)\n"
        "• Project — optional, and it flexes by context:\n"
        "   – agency? Project = the client — see “Bluebird Café”, which spans Design and Sales\n"
        "   – product? Project = an initiative — see “Onboarding v2” under Northwind\n"
        "   – personal? Skip it — Company + Category is plenty.\n\n"
        "PRIORITY ranks for you from three numbers — spread them out or nothing sorts:\n"
        "• Importance 1–5 · does this move something that matters?\n"
        "• Urgency 1–5 · the clock & other people — not your stress.\n"
        "• Effort 30m–8h · small + important floats to the top.\n\n"
        "That's the whole idea. Keep what's real, delete the rest."
    ),
}

CONTENT_TYPES = {".html": "text/html", ".css": "text/css", ".js": "text/javascript",
                 ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
                 ".webmanifest": "application/manifest+json", ".json": "application/json"}
PUBLIC_ASSET_EXT = {".css", ".js", ".png", ".svg", ".ico", ".webmanifest", ".woff", ".woff2"}
PUBLIC_PAGES = {"/login": "login.html", "/signup": "signup.html",
                "/forgot": "forgot.html", "/reset": "reset.html"}

# Content-Security-Policy, sent with every HTML page (see _serve_web_html). It fits the
# app AS IT IS, so inline script and style have to stay allowed: index.html and
# admin.html carry inline <script>/<style>, app.js renders two inline event handlers
# (onerror / onclick) and a few style="" attributes, and Cloudflare, in front of
# production, injects an inline bot-check script into the HTML it serves. What the
# policy still enforces: scripts, styles, fonts, images and fetches only from this
# origin (plus Google Fonts), no plugins, no <base> or form-action hijack, no framing.
# The service worker and the manifest fall back to script-src / default-src ('self').
# Dropping 'unsafe-inline' from script-src means moving those inline pieces out first.
CSP = "; ".join((
    "default-src 'self'",
    # Cloudflare also injects its analytics beacon (script + the endpoint it reports to).
    "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self' https://cloudflareinsights.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
))

STORE = Store(DB_PATH)
RATE = auth.RateLimiter()


# --- Per-user paths (the isolation backbone: derived only from a verified uid) -
def user_dir(uid: str) -> Path:
    return USERS_DIR / uid


def board_file(uid: str) -> Path:
    return user_dir(uid) / "KIROS.md"


def desc_file(uid: str) -> Path:
    return user_dir(uid) / "descriptions.json"


def done_file(uid: str) -> Path:
    return user_dir(uid) / "completions.jsonl"


def prefs_file(uid: str) -> Path:
    return user_dir(uid) / "prefs.json"


def icons_dir(uid: str) -> Path:
    return user_dir(uid) / "icons"


def ensure_user_data(uid: str) -> Path:
    d = user_dir(uid)
    d.mkdir(parents=True, exist_ok=True)
    board = board_file(uid)
    if not board.exists():
        board.write_text(STARTER_BOARD, encoding="utf-8")
        # Seed the "Start here" card's explainer alongside the example board.
        descs = desc_file(uid)
        if not descs.exists():
            descs.write_text(json.dumps(STARTER_DESCRIPTIONS, indent=2, ensure_ascii=False), encoding="utf-8")
    return board


def board_is_full(uid: str) -> bool:
    """True once this user's board has reached MAX_BOARD_BYTES (no board yet = not full)."""
    try:
        return board_file(uid).stat().st_size >= MAX_BOARD_BYTES
    except OSError:
        return False


_BOARD_LOCKS: dict = defaultdict(threading.Lock)   # one lock per uid; serializes that user's writes
BOARD_BACKUPS_KEEP = 50                             # timestamped board snapshots retained per user


def _snapshot_board(board: Path) -> None:
    """Copy the board to a timestamped snapshot under <user>/backups/ before a
    write, pruning to the last BOARD_BACKUPS_KEEP, and refresh the legacy
    <board>.bak. Unlike a single rolling .bak, this history survives later
    writes — so an accidental destructive edit (e.g. deleting a company) stays
    recoverable even if more edits land afterward."""
    try:
        bdir = board.parent / "backups"
        bdir.mkdir(exist_ok=True)
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%f")
        shutil.copy2(board, bdir / f"{board.name}.{ts}.bak")
        shutil.copy2(board, board.parent / (board.name + ".bak"))   # legacy single slot
        for stale in sorted(bdir.glob(f"{board.name}.*.bak"))[:-BOARD_BACKUPS_KEEP]:
            stale.unlink(missing_ok=True)
    except OSError:
        pass


@contextlib.contextmanager
def board_guard(uid: str):
    """Serialize writes to one user's board and snapshot it first, so concurrent
    requests (multi-tab / PWA + calendar refresh) can't clobber or truncate
    KIROS.md — and so a destructive edit stays recoverable (see _snapshot_board).
    Per-uid, so distinct users never contend."""
    with _BOARD_LOCKS[uid]:
        board = board_file(uid)
        if board.exists():
            _snapshot_board(board)
        yield


# --- Descriptions sidecar (rich imported notes; keyed by source url) ----------
def load_descriptions(path: Path) -> dict:
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {}


def save_descriptions(path: Path, texts: dict) -> None:
    """Set several descriptions ({url: text}) in one read + one write. An empty
    text removes that url's entry; entries without a url are ignored."""
    texts = {url: text for url, text in texts.items() if url}
    if not texts:
        return
    data = load_descriptions(path)
    for url, text in texts.items():
        if text.strip():
            data[url] = text
        else:
            data.pop(url, None)
    # Encoded before anything is opened, and unencodable characters (a lone surrogate
    # in a pasted note) dropped: write_text would truncate the file and THEN fail —
    # losing every note the user has. Then swapped in atomically.
    kiros.write_atomic(str(path), json.dumps(data, indent=2, ensure_ascii=False).encode("utf-8", "ignore"))


def save_description(path: Path, url: str, text: str) -> None:
    save_descriptions(path, {url: text})


def normalize_est(v) -> str:
    v = str(v or "").strip()
    if v in kiros.EST_EFFORT:
        return v
    if v.upper() in kiros.EST_EFFORT:
        return v.upper()
    return kiros.EFFORT_DEFAULT


def effort_of(est) -> float:
    return kiros.EST_EFFORT[normalize_est(est)]


def limiter_email(value):
    """The e-mail as a rate-limiter key (trimmed, lowercased) — or None when it is
    longer than any real address. The limiter keeps every key it sees, so an
    unbounded one would let each login attempt park up to 1 MiB in memory."""
    email = str(value or "").strip().lower()
    return email if len(email) <= MAX_EMAIL else None


def cloudflare_visitor(peer: str, claimed: str):
    """The visitor address Cloudflare reports (CF-Connecting-IP), but only when `peer`
    — the address our own proxy saw connect — really is Cloudflare. Otherwise None."""
    try:
        if not any(ipaddress.ip_address(peer) in net for net in CLOUDFLARE_NETS):
            return None
        return str(ipaddress.ip_address(claimed.strip()[:64]))
    except ValueError:                       # either address unparseable → not usable
        return None


def too_long(checks):
    """The first over-long field among (label, value, limit) checks, as a message fit
    to show the user — or None when every value is within its limit."""
    for label, value, limit in checks:
        if len(value) > limit:
            return "%s is too long (max %d characters)." % (label, limit)
    return None


# --- Ingest payload normalization (never trust the payload) -------------------
def ingest_clean(value, limit: int) -> str:
    """Single-line, '·'-stripped, length-bounded — same guard format_task_line
    applies, so a value stays identical whether it's stored or used as a key."""
    return kiros._oneline(str(value or "")).replace("·", "-").strip()[:limit]


def ingest_date(value):
    """Strict ISO date, or the date part of an ISO datetime (e.g. captured_at);
    None on anything unparseable. Used for both `due` and `added`."""
    if not value:
        return None
    try:
        return date.fromisoformat(str(value).strip()[:10])
    except ValueError:
        return None


def ingest_rank(value):
    """Coerce to an importance/urgency in 1–5, else None."""
    try:
        n = int(value)
    except (TypeError, ValueError, OverflowError):       # OverflowError: JSON 1e999 arrives as inf
        return None
    return n if 1 <= n <= 5 else None


def prepare_ingest_task(item, meeting_id: str, captured_at, url_prefix: str = "solwhisper",
                        trust_priority: bool = TRUST_INGEST_PRIORITY):
    """Validate + normalize one ingest task into a flat spec.
    Returns (spec, None) on success or (None, problem) on a hard validation error
    so the caller can reject the whole batch before writing anything.
    `url_prefix` namespaces the idempotency key (the brain dump uses its own).
    `trust_priority`: keep the item's importance/urgency. Off for the meeting ingest
    (an extractor's guess); on for the brain dump, where it is only ever what the
    user said in their own words."""
    if not isinstance(item, dict):
        return None, "must be an object"
    title = kiros._oneline(str(item.get("title", ""))).strip()
    if not title:
        return None, "title is required"
    if len(title) > MAX_INGEST_TITLE:
        return None, "title exceeds %d chars" % MAX_INGEST_TITLE
    idx = item.get("idx")
    if isinstance(idx, bool) or not isinstance(idx, int):
        if isinstance(idx, str) and idx.strip().lstrip("-").isdigit():
            idx = int(idx)
        else:
            return None, "idx (int) is required"
    energy = str(item.get("energy", "") or "").strip().lower()
    return {
        "idx": idx,
        "title": title,
        "front": ingest_clean(item.get("front", ""), MAX_INGEST_SHORT),
        "company": str(item.get("company", "") or "")[:MAX_INGEST_SHORT],
        "category": str(item.get("category", "") or "")[:MAX_INGEST_SHORT],
        "group": ingest_clean(item.get("project", ""), MAX_INGEST_SHORT),
        # Validated to 1–5 but suppressed unless we trust the extractor (inherit front).
        "importance": ingest_rank(item.get("importance")) if trust_priority else None,
        "urgency": ingest_rank(item.get("urgency")) if trust_priority else None,
        "est": normalize_est(item.get("est")),
        "due": ingest_date(item.get("due")),
        "energy": energy if energy in ENERGY_LEVELS else "",
        "avoid": bool(item.get("avoid")),
        "added": ingest_date(captured_at) or date.today(),
        "description": str(item.get("description", "") or "")[:MAX_INGEST_DESC],
        "url": "%s:%s:%d" % (url_prefix, meeting_id, idx),
    }, None


def write_inbox_tasks(uid: str, board, prepared: list) -> tuple:
    """File validated task specs (from prepare_ingest_task) into this user's Inbox.
    Shared by the SolWhisper ingest and the brain dump — the one place extracted
    tasks become board lines. Idempotent by url across EVERY lane incl. Done (a
    re-POST of an already completed task is still a duplicate, not a fresh inbox
    item), and it never creates a company or front: an unknown code simply leaves
    the task uncategorised. MUST be called inside board_guard(uid), with `board`
    read inside that same guard, so the dedupe can't race another writer.

    The batch is ONE board write (and one sidecar write), so it lands whole or not
    at all. Order: the LAST spec ends up on top of the Inbox, exactly as the
    one-by-one top insertion this replaces did. Returns (created, skipped, results)."""
    seen = {t.url for lst in board.sections.values() for t in lst if t.url}
    lines, notes, results = [], {}, []
    for spec in prepared:
        url = spec["url"]
        if url in seen:
            results.append({"idx": spec["idx"], "status": "duplicate", "url": url})
            continue
        code = kiros.resolve_front(board, spec["front"], spec["company"], spec["category"])
        task = kiros.Task(
            title=spec["title"], front=code, group=spec["group"],
            importance=spec["importance"], urgency=spec["urgency"],
            est=spec["est"], due=spec["due"], energy=spec["energy"],
            added=spec["added"], avoid=spec["avoid"], url=url)
        lines.append(kiros.format_task_line(task))
        if spec["description"]:
            notes[url] = spec["description"]
        seen.add(url)
        entry = {"idx": spec["idx"], "status": "created", "front": code, "url": url}
        if not code:
            entry["note"] = "no front match — inbox + group"
        results.append(entry)
    # Notes first: if the board write then fails, an orphan note is harmless (it is
    # keyed by a url no task has); the reverse would be a task that lost its note.
    save_descriptions(desc_file(uid), notes)
    kiros.add_task_lines(str(board_file(uid)), "inbox", list(reversed(lines)))
    return len(lines), len(results) - len(lines), results


# --- Brain dump helpers ---------------------------------------------------------
def braindump_allowed(user) -> bool:
    """Whether the deploy's mode lets this user use the brain dump at all."""
    return BRAINDUMP_MODE == "all" or (BRAINDUMP_MODE == "admin" and bool(user["is_admin"]))


def braindump_today(client_today) -> date:
    """The user's local date if the client sent a plausible one (a UTC server can
    be a day off from the user's wall clock, and "by Friday" is resolved against
    it); anything further than a day from the server's date is ignored."""
    today = date.today()
    claimed = ingest_date(client_today)
    return claimed if claimed and abs((claimed - today).days) <= 1 else today


def braindump_index(url: str) -> int:
    """A brain-dump task's position in its dump (the <idx> of its url)."""
    tail = url.rsplit(":", 1)[-1]
    return int(tail) if tail.isdigit() else 0


def braindump_tasks(board, dump_id: str) -> list:
    """The (lane, task) pairs one dump created that still exist, in spoken order."""
    prefix = "%s:%s:" % (BRAINDUMP_URL_PREFIX, dump_id)
    found = [(lane, t) for lane, tasks in board.sections.items() for t in tasks
             if t.url.startswith(prefix)]
    return sorted(found, key=lambda pair: braindump_index(pair[1].url))


def braindump_log(message: str) -> None:
    """One line to the server log. Callers pass reasons only — never the API key,
    never the dump text."""
    print("  [braindump] %s" % message, file=sys.stderr, flush=True)


def braindump_specs(tasks: list, dump_id: str, today: date) -> list:
    """Cleaned model tasks → ingest specs, through the same validator the SolWhisper
    ingest uses. `today` (the user's date) stamps `added`, so it agrees with the date
    the deadlines were resolved against. An item the validator rejects is dropped —
    and logged — rather than failing the whole dump."""
    specs = []
    for idx, t in enumerate(tasks):
        spec, problem = prepare_ingest_task(
            {"idx": idx, "title": t["title"], "front": t["front"], "project": t["project"],
             "est": t["est"], "due": t["due"], "description": t["note"],
             "importance": t.get("importance"), "urgency": t.get("urgency")},
            dump_id, today.isoformat(), url_prefix=BRAINDUMP_URL_PREFIX, trust_priority=True)
        if spec:
            specs.append(spec)
        else:
            braindump_log("dropped task %d of a dump: %s" % (idx, problem))
    return specs


_BRAINDUMP_ACTIVE: set = set()                     # uids with a dump waiting on Claude right now
_BRAINDUMP_ACTIVE_LOCK = threading.Lock()


@contextlib.contextmanager
def braindump_slot(uid: str):
    """One dump per user at a time. Yields True if the slot was free (and is now
    held until the block exits), False if this user already has a dump in flight —
    a retry fired while the first attempt is still running must wait for it, not
    pay Claude a second time for the same thing."""
    with _BRAINDUMP_ACTIVE_LOCK:
        free = uid not in _BRAINDUMP_ACTIVE
        if free:
            _BRAINDUMP_ACTIVE.add(uid)
    try:
        yield free
    finally:
        if free:
            with _BRAINDUMP_ACTIVE_LOCK:
                _BRAINDUMP_ACTIVE.discard(uid)


# --- Completions log ----------------------------------------------------------
def read_completions(path: Path) -> list:
    try:
        lines = Path(path).read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return []
    out = []
    for ln in lines:
        ln = ln.strip()
        if ln:
            try:
                out.append(json.loads(ln))
            except ValueError:
                continue
    return out


def log_completion(path: Path, entry: dict) -> None:
    with Path(path).open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, ensure_ascii=False) + "\n")


def _task_company(board, t) -> str:
    return kiros.task_company(board, t) or "—"


def _open_tasks(board) -> list:
    out = []
    for lane in ("inbox", "active", "today", "parking"):
        for t in board.sections.get(lane, []):
            if not t.done:
                out.append(t)
    return out


def stats_payload(comps: list, board, today: date, rng: str) -> dict:
    days = {"day": 1, "week": 7, "month": 30}.get(rng, 7)
    start = today - timedelta(days=days - 1)

    def cdate(c):
        try:
            return date.fromisoformat(c.get("date", ""))
        except ValueError:
            return None

    in_range = [c for c in comps if (cdate(c) and cdate(c) >= start)]

    counts: dict[str, int] = {}
    for c in in_range:
        counts[c.get("company") or "—"] = counts.get(c.get("company") or "—", 0) + 1
    by_company = sorted(({"company": k, "count": v} for k, v in counts.items()), key=lambda x: -x["count"])
    companies = [r["company"] for r in by_company]

    opens = _open_tasks(board)
    opened_by_date: dict[str, int] = {}
    for t in opens:
        if t.added:
            opened_by_date[t.added.isoformat()] = opened_by_date.get(t.added.isoformat(), 0) + 1

    by_day = []
    for i in range(days):
        d = (start + timedelta(days=i)).isoformat()
        same = [c for c in in_range if c.get("date") == d]
        dc: dict[str, int] = {}
        for c in same:
            dc[c.get("company") or "—"] = dc.get(c.get("company") or "—", 0) + 1
        by_day.append({"date": d, "count": len(same),
                       "effort": sum(effort_of(c.get("est")) for c in same),
                       "byCompany": dc, "opened": opened_by_date.get(d, 0)})

    open_counts: dict[str, int] = {}
    for t in opens:
        k = _task_company(board, t)
        open_counts[k] = open_counts.get(k, 0) + 1
    open_by_company = sorted(({"company": k, "count": v} for k, v in open_counts.items()), key=lambda x: -x["count"])
    ages = [(today - t.added).days for t in opens if t.added]

    active_set = {c["date"] for c in comps if c.get("date")}
    cur = today if today.isoformat() in active_set else today - timedelta(days=1)
    streak = 0
    while cur.isoformat() in active_set:
        streak += 1
        cur -= timedelta(days=1)
    all_counts: dict[str, int] = {}
    for c in comps:
        if c.get("date"):
            all_counts[c["date"]] = all_counts.get(c["date"], 0) + 1
    best_date, best_count = max(all_counts.items(), key=lambda kv: kv[1], default=("", 0))

    return {
        "range": rng, "total": len(in_range),
        "activeDays": len({c["date"] for c in in_range if c.get("date")}),
        "byDay": by_day, "byCompany": by_company, "companies": companies,
        "open": {"total": len(opens), "byCompany": open_by_company,
                 "overdue": sum(1 for t in opens if t.due and t.due < today),
                 "oldestDays": max(ages) if ages else 0,
                 "avoid": sum(1 for t in opens if t.avoid)},
        "effortDone": round(sum(d["effort"] for d in by_day), 1),
        "streak": streak, "best": {"date": best_date, "count": best_count},
        "recent": sorted(in_range, key=lambda c: c.get("ts", ""), reverse=True)[:8],
    }


# --- Serialization (board -> JSON) --------------------------------------------
def task_dict(task, board, today: date, score=None, lane: str = "", descriptions=None) -> dict:
    front = board.fronts.get(task.front)
    d = {
        "title": task.title, "front": task.front, "frontName": front.name if front else "",
        "group": task.group, "company": kiros.task_company(board, task),
        "importance": task.importance, "urgency": task.urgency, "est": task.est,
        "effort": effort_of(task.est),   # numeric effort (EST_EFFORT points) for client-side column totals
        "due": task.due.isoformat() if task.due else None, "energy": task.energy,
        "avoid": task.avoid, "delegate": task.delegate, "url": task.url,
        "description": (descriptions or {}).get(task.url, "") if task.url else "",
        "done": task.done, "lane": lane,
        "added": task.added.isoformat() if task.added else None,
        "raw": task.raw, "ageDays": (today - task.added).days if task.added else None,
    }
    if score is not None:
        d["score"] = round(score.value, 1)
        d["avoidance"] = round(score.avoidance, 2)
        d["breakdown"] = score.breakdown()
    return d


def board_payload(board, today: date, energy=None, minutes=None, n=TODAY_DEFAULT_N,
                  descs=None, comps=None, today_sort="score") -> dict:
    descs = descs or {}
    comps = comps if comps is not None else []
    active = [t for t in board.sections.get("active", []) if kiros.focusable(t)]
    ranked = kiros.rank(active, board, today, energy, minutes)
    cap = int(board.weights["wip_cap"])

    capacity = float(board.weights["day_capacity"])
    done_today = [c for c in comps if c.get("date") == today.isoformat()]
    effort_done = sum(effort_of(c.get("est")) for c in done_today)
    plan = kiros.fill_day_plan([t for t, _ in ranked], capacity, effort_done)
    today_pairs, more_pairs = ranked[:len(plan)], ranked[len(plan):]

    # Today screen: the tasks you put in the Today status. Default ranks by priority;
    # "manual" keeps the file order you arranged on the Board's Today column.
    today_lane_pool = [t for t in board.sections.get("today", []) if kiros.focusable(t)]
    if today_sort == "manual":
        today_lane_ranked = [(t, kiros.score_task(t, board.fronts.get(t.front),
                                                  board.weights, today))
                             for t in today_lane_pool]
    else:
        today_lane_ranked = kiros.rank(today_lane_pool, board, today, energy, minutes)

    front_counts: dict[str, int] = {}
    for t in active:
        front_counts[t.front] = front_counts.get(t.front, 0) + 1

    aging = sorted(((t, kiros.avoidance_boost(t, today, board.weights)) for t in active),
                   key=lambda p: p[1], reverse=True)

    return {
        "date": today.isoformat(), "todaySource": "active",
        "wip": {"active": len(active), "cap": cap, "ok": len(active) <= cap},
        "today": [task_dict(t, board, today, s, descriptions=descs) for t, s in today_pairs],
        "more": [task_dict(t, board, today, s, descriptions=descs) for t, s in more_pairs],
        "progress": {"done": len(done_today), "planned": len(done_today) + len(plan),
                     "effortDone": effort_done, "capacity": capacity,
                     "dayComplete": len(plan) == 0 and len(done_today) > 0},
        "todayLane": [task_dict(t, board, today, s, descriptions=descs)
                      for t, s in today_lane_ranked[:TODAY_SCREEN_N]],
        "todayLaneTotal": len(today_lane_ranked),
        "todayEffort": round(sum(effort_of(t.est) for t in today_lane_pool), 1),
        "todayProgress": {"done": len(done_today),
                          "planned": len(done_today) + len(today_lane_ranked),
                          "dayComplete": len(today_lane_ranked) == 0 and len(done_today) > 0},
        "fronts": [{"code": c, "name": f.name, "importance": f.importance, "open": front_counts.get(c, 0)}
                   for c, f in board.fronts.items()],
        "aging": [task_dict(t, board, today, None, descriptions=descs) | {"avoidance": round(b, 2)}
                  for t, b in aging if b > 0.3][:8],
        "inbox": list(board.inbox_raw),
    }


def task_from_fields(f: dict):
    # 1–5 or unset (= inherit the category's). An unbounded number would be written to
    # the board, and a huge one makes scoring overflow on every later read of that board.
    as_int = ingest_rank

    def as_date(v):
        try:
            return date.fromisoformat(v) if v else None
        except (TypeError, ValueError):
            return None

    return kiros.Task(
        title=str(f.get("title", "")).strip(), front=str(f.get("front", "")).strip(),
        group=str(f.get("group") or "").strip(), importance=as_int(f.get("importance")),
        urgency=as_int(f.get("urgency")), est=normalize_est(f.get("est")), due=as_date(f.get("due")),
        energy=str(f.get("energy") or "").lower(), delegate=str(f.get("delegate") or "").strip(),
        url=str(f.get("url") or "").strip(), added=as_date(f.get("added")) or date.today(),
        avoid=bool(f.get("avoid")), done=bool(f.get("done")),
    )


def projects_list(board) -> list:
    """Projects (a task's `group`) on open tasks, first-seen spelling, with the one
    company each belongs to ("" when unknown/ambiguous) and its open-task count.
    Done tasks don't keep a project alive: an LLM mapping new work should only see
    live projects. Sorted by name for a stable prompt."""
    seen: dict = {}
    for bucket, tasks in board.sections.items():
        if bucket == "done":
            continue
        for t in tasks:
            name = (t.group or "").strip()
            if not name:
                continue
            key = kiros._norm(name)
            if key not in seen:
                seen[key] = {"name": name, "company": kiros.project_company(board, name), "open": 0}
            seen[key]["open"] += 1
    return sorted(seen.values(), key=lambda p: p["name"].casefold())


def companies_list(board) -> list:
    surfaces = {f.surface for f in board.fronts.values() if f.surface}
    return list(board.companies) + sorted(s for s in surfaces if s not in board.companies)


def gen_front_code(board, company: str, name: str) -> str:
    existing = set(board.fronts.keys())
    prefix = next((f.code.split("-", 1)[0] for f in board.fronts.values()
                   if f.surface == company and "-" in f.code), None)
    if not prefix:
        prefix = ("".join(c for c in company if c.isalnum())[:2] or "XX").upper()
    namepart = ("".join(c for c in name if c.isalnum())[:4] or "PRJ").upper()
    code, n = f"{prefix}-{namepart}", 2
    while code in existing:
        code = f"{prefix}-{namepart}{n}"
        n += 1
    return code


def tasks_payload(board, today: date, descs: dict) -> dict:
    rows = []
    open_by_front = {}
    for lane in kiros.LANES:
        for t in board.sections.get(lane, []):
            # Parked is a deliberate "not now" — exempt it from the avoidance/aging boost + ↻ flag.
            score = kiros.score_task(t, board.fronts.get(t.front), board.weights, today,
                                     with_avoidance=(lane != "parking"))
            rows.append(task_dict(t, board, today, score, lane, descs))
            if not t.done:
                open_by_front[t.front] = open_by_front.get(t.front, 0) + 1
    active_open = len([t for t in board.sections.get("active", []) if kiros.focusable(t)])
    return {
        "date": today.isoformat(), "tasks": rows, "inbox": list(board.inbox_raw),
        "fronts": [{"code": c, "name": f.name, "surface": f.surface, "importance": f.importance,
                    "urgency": f.urgency, "open": open_by_front.get(c, 0)}
                   for c, f in board.fronts.items()],
        "companies": companies_list(board), "lanes": kiros.LANES,
        "wip": {"cap": int(board.weights["wip_cap"]), "active": active_open},
    }


# --- iCalendar feed -----------------------------------------------------------
# A due date further than this from today is a slip of the keyboard, not a plan. The
# feed leaves that task out instead of failing on it (due:9999-12-31 overflowed at
# `day + 1`), so one odd date can never cost a user their whole calendar — whichever
# way the date reached the board (editor, ingest, or a hand-edited file).
ICS_HORIZON_DAYS = 365 * 100


def _ics_escape(text: str) -> str:
    # CRLF and a lone CR are line breaks too. Left raw, a CR ends the content line for
    # lenient calendar clients, so a note could add properties or a whole event.
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return (text.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n"))


def _ics_fold(line: str) -> str:
    if len(line) <= 74:
        return line
    chunks, i = [line[:74]], 74
    while i < len(line):
        chunks.append(" " + line[i:i + 73])
        i += 73
    return "\r\n".join(chunks)


def _event_summary(task, front, company: str = "") -> str:
    project = front.name.split("—")[0].strip() if front else ""
    if project and project != company:
        return f"{company}: {project}: {task.title}"
    if company:
        return f"{company}: {task.title}"
    return task.title


def _vevent(day, task, front, descs, company: str = "") -> list:
    ymd, nxt = day.strftime("%Y%m%d"), (day + timedelta(days=1)).strftime("%Y%m%d")
    uid = "kiros-%s-%s@kiros.local" % (ymd, hashlib.md5(task.title.encode("utf-8")).hexdigest()[:8])
    eff = {"S": "small", "M": "medium", "L": "big", "XL": "huge"}.get(task.est, task.est)
    parts = ["Effort: %s%s" % (eff, "" if task.importance is None else " · Importance: %d" % task.importance)]
    note = descs.get(task.url, "") if task.url else ""
    if note:
        parts.append(note)
    if task.url and task.url.startswith(("http://", "https://")):   # only real web links; not local desc keys
        parts.append(task.url)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return ["BEGIN:VEVENT", "UID:%s" % uid, "DTSTAMP:%s" % stamp,
            "DTSTART;VALUE=DATE:%s" % ymd, "DTEND;VALUE=DATE:%s" % nxt,
            "SUMMARY:%s" % _ics_escape(_event_summary(task, front, company)),
            "DESCRIPTION:%s" % _ics_escape("\n\n".join(parts)),
            "CATEGORIES:%s" % _ics_escape(company or "Kiros"), "TRANSP:TRANSPARENT", "END:VEVENT"]


def ics_for(board, today, descs: dict, comps: list) -> str:
    active = [t for t in board.sections.get("active", []) if kiros.focusable(t)]
    ranked = kiros.rank(active, board, today, None, None)
    effort_done = sum(effort_of(c.get("est")) for c in comps if c.get("date") == today.isoformat())
    plan = kiros.fill_day_plan([t for t, _ in ranked], float(board.weights["day_capacity"]), effort_done)

    events, seen = [], set()
    for t in plan:
        events.append((today, t))
        seen.add((today.isoformat(), t.title))
    for lane in kiros.LANES:
        for t in board.sections.get(lane, []):
            if t.done or t.delegate or not t.due:
                continue
            if abs((t.due - today).days) > ICS_HORIZON_DAYS:
                continue
            key = (t.due.isoformat(), t.title)
            if key not in seen:
                events.append((t.due, t))
                seen.add(key)

    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Kiros//Day Plan//EN",
             "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:Kiros", "NAME:Kiros",
             "X-WR-CALDESC:Your right-sized day + deadlines",
             "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H"]
    for day, task in events:
        lines += _vevent(day, task, board.fronts.get(task.front), descs,
                         kiros.task_company(board, task))
    lines.append("END:VCALENDAR")
    return "\r\n".join(_ics_fold(ln) for ln in lines) + "\r\n"


# --- Per-user UI prefs (theme etc.) ------------------------------------------
DEFAULT_PREFS = {"theme": "system", "accent": "", "bgColor": "", "bgImage": None, "bgOpacity": 0.2,
                 "companyIcons": {}, "laneLabels": {}, "companyColors": {}, "companyColorStyle": "dot",
                 "onboarded": False}
COMPANY_COLOR_STYLES = ("dot", "bar", "outline", "tint")   # how per-company colours render on cards
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
BG_MAX_BYTES = 4 * 1024 * 1024
_BG_DATA_URL = re.compile(r"^data:image/(png|jpe?g|webp|gif);base64,(.+)$", re.DOTALL)

# --- Custom company icons (user-uploaded SVG) --------------------------------
# SVG is an XSS vector. The *guarantee* of safety is the render path: icons are
# served only via <img src> (browsers run no scripts in img-loaded SVGs) with
# X-Content-Type-Options: nosniff and a `sandbox` CSP, and only to the owning
# session — never cross-user. validate_svg() below is a fast-fail courtesy layer
# (defense in depth): it rejects the obvious vectors before storing, but the CSP
# + <img> model is what actually neutralises anything that slips through.
ICON_MAX_BYTES = 64 * 1024                                # keep in sync with the client pre-check in web/app.js (uploadCompanyIcon)
ICON_MAX_COUNT = 40                                       # per-user cap; unreferenced icons are reaped on upload (see prune_unreferenced_icons)
_ICON_ID_RE = re.compile(r"^[a-f0-9]{6,40}$")
_SVG_FORBIDDEN = re.compile(
    r"<\s*(?:script|foreignobject|iframe|embed|object|audio|video|set|animate[a-z]*|mpath|handler)\b"
    r"|<!doctype|<!entity|javascript:|data:text/html"
    r"|\son[a-z]+\s*=",                                  # inline event handlers (onload=, onclick=, ...)
    re.IGNORECASE)
# Reject external/data references in href/src/xlink:href (http(s):, protocol-relative //, or data:).
_SVG_EXT_REF = re.compile(r"(?:xlink:href|href|src)\s*=\s*[\"']?\s*(?:https?:|data:|//)", re.IGNORECASE)


def validate_svg(text: str):
    """Return (clean_svg, None) if safe to store, else (None, error_message)."""
    s = (text or "").strip()
    if not s:
        return None, "Empty file."
    if len(s.encode("utf-8")) > ICON_MAX_BYTES:
        return None, "SVG too large (max 64 KB)."
    if "<svg" not in s.lower():
        return None, "Not an SVG file."
    if _SVG_FORBIDDEN.search(s) or _SVG_EXT_REF.search(s):
        return None, "SVG contains disallowed content (scripts or external references)."
    try:
        root = ET.fromstring(s)                          # also rejects malformed / entity-laden XML
    except ET.ParseError:
        return None, "SVG isn't valid XML."
    if root.tag.rsplit("}", 1)[-1].lower() != "svg":     # strip namespace, require <svg> root
        return None, "Root element must be <svg>."
    return s, None


def load_prefs(uid: str) -> dict:
    try:
        return {**DEFAULT_PREFS, **json.loads(prefs_file(uid).read_text(encoding="utf-8"))}
    except (FileNotFoundError, ValueError):
        return dict(DEFAULT_PREFS)


def _clean_company_colors(raw) -> dict:
    """Keep only {company_name: '#rrggbb'} entries; drop anything malformed (values feed a CSS custom property)."""
    if not isinstance(raw, dict):
        return {}
    return {name: val.lower() for name, val in raw.items()
            if isinstance(name, str) and isinstance(val, str) and _HEX_COLOR_RE.match(val)}


def save_prefs(uid: str, data: dict) -> None:
    cur = load_prefs(uid)
    for k in ("theme", "accent", "bgColor", "bgImage", "bgOpacity", "companyIcons", "laneLabels", "onboarded"):
        if k in data:
            cur[k] = data[k]
    if "companyColors" in data:
        cur["companyColors"] = _clean_company_colors(data["companyColors"])
    if data.get("companyColorStyle") in COMPANY_COLOR_STYLES:
        cur["companyColorStyle"] = data["companyColorStyle"]
    user_dir(uid).mkdir(parents=True, exist_ok=True)
    prefs_file(uid).write_text(json.dumps(cur, indent=2), encoding="utf-8")


def referenced_icon_ids(uid: str) -> set:
    """Custom-icon ids currently referenced by this user's companyIcons map."""
    vals = (load_prefs(uid).get("companyIcons") or {}).values()
    return {v.split(":", 1)[1] for v in vals if isinstance(v, str) and v.startswith("custom:")}


def prune_unreferenced_icons(uid: str, keep=()) -> int:
    """Delete stored icon files no company points at (orphans from swaps/renames/removes).
    `keep` protects ids mid-upload. Returns the count removed."""
    d = icons_dir(uid)
    if not d.is_dir():
        return 0
    refs = referenced_icon_ids(uid) | set(keep)
    removed = 0
    for f in d.glob("*.svg"):
        if f.stem not in refs:
            try:
                f.unlink()
                removed += 1
            except OSError:
                pass
    return removed


def admin_users_payload() -> list:
    rows = []
    for u in STORE.list_users():
        m = {"companies": 0, "projects": 0, "tasks": 0}
        try:
            board = kiros.parse_board(board_file(u["id"]).read_text(encoding="utf-8"))
            m["companies"] = len(companies_list(board))
            m["projects"] = len(board.fronts)
            m["tasks"] = sum(1 for lane in kiros.LANES for t in board.sections.get(lane, []) if not t.done)
        except OSError:
            pass
        rows.append({"email": u["email"], "name": u["name"], "isAdmin": bool(u["is_admin"]),
                     "active": bool(u["is_active"]), "lastSeen": u["last_seen_at"],
                     "createdAt": u["created_at"], **m})
    return rows


# --- Cookies ------------------------------------------------------------------
def parse_cookies(header: str) -> dict:
    jar = SimpleCookie()
    try:
        jar.load(header or "")
    except Exception:
        return {}
    return {k: m.value for k, m in jar.items()}


def set_cookie(name: str, value: str, max_age: int, http_only: bool = True) -> str:
    parts = ["%s=%s" % (name, value), "Path=/", "SameSite=Lax", "Max-Age=%d" % max_age]
    if http_only:
        parts.append("HttpOnly")
    if not DEV:
        parts.append("Secure")
    return "; ".join(parts)


def clear_cookie(name: str) -> str:
    base = "%s=; Path=/; Max-Age=0; SameSite=Lax" % name
    return base if DEV else base + "; Secure"


# --- Request handling ---------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # keep the terminal calm
        pass

    # -- response helpers --
    def _send(self, status: int, body: bytes, content_type: str, cookies=None, extra=None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache, must-revalidate")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        for (hk, hv) in (extra or []):
            self.send_header(hk, hv)
        for c in (cookies or []):
            self.send_header("Set-Cookie", c)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _json(self, payload, status: int = 200, cookies=None) -> None:
        self._send(status, json.dumps(payload).encode("utf-8"), "application/json", cookies)

    def _redirect(self, location: str, cookies=None) -> None:
        self.send_response(303)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        for c in (cookies or []):
            self.send_header("Set-Cookie", c)
        self.end_headers()

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", 0) or 0)
        if not length:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return {}

    def _cookies(self) -> dict:
        return parse_cookies(self.headers.get("Cookie", ""))

    def _user(self):
        return auth.user_for_session(STORE, self._cookies().get(auth.SESSION_COOKIE))

    def _bearer_token(self) -> str:
        """The raw bearer token from the Authorization header, or "" if absent
        or malformed. Session-independent — never touches cookies or CSRF."""
        scheme, _, token = self.headers.get("Authorization", "").partition(" ")
        return token.strip() if scheme.lower() == "bearer" else ""

    def _api_user(self):
        """Resolve the active user from the request's bearer token, or None."""
        return auth.user_for_api_token(STORE, self._bearer_token())

    def _client_ip(self) -> str:
        # The rate-limiter key (paired with email keys below). Behind Traefik the socket
        # peer is the proxy, so the address comes from X-Forwarded-For — but only from
        # the LAST entry: that is the one the nearest proxy wrote (its own TCP peer).
        # Anything before it was sent by the client, who could otherwise pick a fresh
        # key per request. ASSUMES the app is reachable only through that proxy (true
        # in the compose deploy: no published port). Traefik currently drops
        # client-sent entries, leaving exactly one — so first == last today.
        hops = [h.strip() for h in ",".join(self.headers.get_all("X-Forwarded-For") or []).split(",")]
        hops = [h for h in hops if h]
        if hops:
            # Behind Cloudflare that peer is a Cloudflare edge (it rotates, and visitors
            # share it), so take the visitor Cloudflare names — see cloudflare_visitor.
            return cloudflare_visitor(hops[-1], self.headers.get("CF-Connecting-IP", "")) or hops[-1]
        return self.client_address[0] if self.client_address else "?"

    def _board(self, uid: str):
        return kiros.parse_board(board_file(uid).read_text(encoding="utf-8"))

    def _rejects_long(self, *checks) -> bool:
        """Answer 400 with a clear message when a (label, value, limit) field is over
        its cap. True means the request has been answered — the caller just returns."""
        problem = too_long(checks)
        if problem:
            self._json({"ok": False, "error": problem}, 400)
        return bool(problem)

    # -- GET --
    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/sw.js":                                      # version-injected, public
            self._serve_sw()
            return
        if Path(path).suffix in PUBLIC_ASSET_EXT:                 # static assets are public
            self._serve_static(path)
            return
        if path.startswith("/u/") and path.endswith("/kiros.ics"):  # tokenized per-user feed
            self._serve_ics(path.split("/")[2], parse_qs(parsed.query))
            return
        if path in PUBLIC_PAGES:
            if self._user():
                self._redirect("/")
            else:
                self._serve_web_html(PUBLIC_PAGES[path])
            return

        # Bearer-authed taxonomy read (SolWhisper prompt enrichment): handled
        # before the cookie session gate, same as the POST ingest endpoint.
        if path == "/api/ingest/fronts":
            self._ingest_fronts()
            return

        user = self._user()
        if not user:
            if path.startswith("/api/"):
                self._json({"error": "auth required"}, 401)
            else:
                self._redirect("/login")
            return

        uid = user["id"]
        ensure_user_data(uid)
        if path in ("/", "", "/index.html"):
            STORE.touch_last_seen(uid)
            self._serve_web_html("index.html")
        elif path == "/admin":
            if not user["is_admin"]:
                self._send(403, b"forbidden", "text/plain")
            else:
                self._serve_web_html("admin.html")
        elif path == "/api/me":
            self._json({"email": user["email"], "name": user["name"], "braindump": self._braindump_ready(user),
                        "isAdmin": bool(user["is_admin"]), "icsToken": user["ics_token"],
                        "hasApiToken": bool(user["api_token_hash"])})
        elif path == "/api/board":
            q = parse_qs(parsed.query)
            energy = (q.get("energy") or [None])[0]
            minutes = int(q["time"][0]) if q.get("time") else None
            today_sort = (q.get("todaySort") or ["score"])[0]
            self._json(board_payload(self._board(uid), date.today(), energy, minutes,
                                     descs=load_descriptions(desc_file(uid)),
                                     comps=read_completions(done_file(uid)),
                                     today_sort=today_sort))
        elif path == "/api/tasks":
            self._json(tasks_payload(self._board(uid), date.today(), load_descriptions(desc_file(uid))))
        elif path == "/api/stats":
            rng = (parse_qs(parsed.query).get("range") or ["week"])[0]
            self._json(stats_payload(read_completions(done_file(uid)), self._board(uid), date.today(), rng))
        elif path == "/api/prefs":
            self._json(load_prefs(uid))
        elif path == "/api/bg":
            self._serve_bg(uid)
        elif path.startswith("/api/icon/"):
            self._serve_icon(uid, path[len("/api/icon/"):])
        elif path == "/api/admin/users":
            if not user["is_admin"]:
                self._json({"error": "forbidden"}, 403)
            else:
                self._json({"users": admin_users_payload()})
        else:
            self._send(404, b"not found", "text/plain")

    def _serve_static(self, path: str) -> None:
        rel = path.lstrip("/")
        target = (WEB_DIR / rel).resolve()
        if WEB_DIR.resolve() not in target.parents or not target.is_file():
            self._send(404, b"not found", "text/plain")
            return
        ctype = CONTENT_TYPES.get(target.suffix, "application/octet-stream")
        self._send(200, target.read_bytes(), ctype)

    def _serve_web_html(self, name: str) -> None:
        target = (WEB_DIR / name).resolve()
        if WEB_DIR.resolve() not in target.parents or not target.is_file():
            self._send(404, b"not found", "text/plain")
            return
        html = target.read_text(encoding="utf-8")
        for asset in ("app.js", "offline.js", "shortcuts.js", "braindump.js", "styles.css", "auth.js", "auth.css",
                      "logo.png", "logo-wt.svg", "apple-touch-icon.png"):
            ref = "/" + asset
            p = WEB_DIR / asset
            if p.exists() and ref in html:
                v = hashlib.md5(p.read_bytes()).hexdigest()[:8]
                html = html.replace(ref, "%s?v=%s" % (ref, v))
        self._send(200, html.encode("utf-8"), "text/html", extra=[("Content-Security-Policy", CSP)])

    def _serve_sw(self) -> None:
        # Inject the deploy's combined shell md5 into web/sw.js so a change to ANY
        # shell asset reinstalls the SW (fresh precache, no Cloudflare stale-asset
        # trap). Mirrors the ?v= cache-bust _serve_web_html does for the page.
        target = (WEB_DIR / "sw.js").resolve()
        if WEB_DIR.resolve() not in target.parents or not target.is_file():
            self._send(404, b"not found", "text/plain")
            return
        shell = ("index.html", "app.js", "offline.js", "shortcuts.js", "braindump.js", "styles.css",
                 "manifest.webmanifest", "logo-wt.svg", "logo.png", "apple-touch-icon.png")
        digest = hashlib.md5()
        for name in shell:
            p = WEB_DIR / name
            if p.exists():
                digest.update(p.read_bytes())
        v = digest.hexdigest()[:8]
        assets = ["/", "/index.html"] + [
            "/%s?v=%s" % (name, v) for name in
            ("app.js", "offline.js", "shortcuts.js", "braindump.js", "styles.css", "manifest.webmanifest",
             "logo-wt.svg", "logo.png", "apple-touch-icon.png")]
        js = target.read_text(encoding="utf-8")
        js = js.replace("__SW_VERSION__", v).replace("__SW_ASSETS__", json.dumps(assets))
        self._send(200, js.encode("utf-8"), "text/javascript")

    def _serve_ics(self, token: str, query=None) -> None:
        u = STORE.get_user_by_ics_token(token)
        if not u or not u["is_active"]:
            self._send(404, b"not found", "text/plain")
            return
        uid = u["id"]
        ensure_user_data(uid)
        payload = ics_for(self._board(uid), date.today(),
                          load_descriptions(desc_file(uid)), read_completions(done_file(uid))).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/calendar; charset=utf-8")
        if (query or {}).get("download"):
            self.send_header("Content-Disposition", "attachment; filename=kiros-today.ics")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    _BG_CTYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
                  ".webp": "image/webp", ".gif": "image/gif"}

    def _serve_bg(self, uid: str) -> None:
        name = load_prefs(uid).get("bgImage")
        target = (user_dir(uid) / name) if name else None
        if not target or not target.is_file():
            self._send(404, b"no background", "text/plain")
            return
        self._send(200, target.read_bytes(), self._BG_CTYPES.get(target.suffix.lower(), "image/jpeg"))

    def _bg_upload(self, uid: str, body: dict) -> None:
        if body.get("clear"):
            prev = load_prefs(uid).get("bgImage")
            if prev:
                try:
                    (user_dir(uid) / prev).unlink()
                except OSError:
                    pass
            save_prefs(uid, {"bgImage": None})
            self._json({"ok": True, "image": None})
            return
        m = _BG_DATA_URL.match(str(body.get("dataUrl", "")))
        if not m:
            self._json({"ok": False, "error": "invalid image"}, 400)
            return
        ext = "jpg" if m.group(1) in ("jpeg", "jpg") else m.group(1)
        try:
            raw = base64.b64decode(m.group(2), validate=True)
        except (ValueError, TypeError):
            self._json({"ok": False, "error": "invalid image"}, 400)
            return
        if len(raw) > BG_MAX_BYTES:
            self._json({"ok": False, "error": "image too large"}, 413)
            return
        ensure_user_data(uid)
        name = "bg." + ext
        (user_dir(uid) / name).write_bytes(raw)
        save_prefs(uid, {"bgImage": name})
        self._json({"ok": True, "image": name})

    # -- custom company icons --
    def _serve_icon(self, uid: str, iid: str) -> None:
        iid = iid.split("/")[0]
        if not _ICON_ID_RE.match(iid):
            self._send(404, b"not found", "text/plain")
            return
        target = icons_dir(uid) / (iid + ".svg")      # path derives only from session uid
        if not target.is_file():
            self._send(404, b"not found", "text/plain")
            return
        self._send(200, target.read_bytes(), "image/svg+xml",
                   extra=[("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")])

    def _icon_upload(self, uid: str, body: dict) -> None:
        clean, err = validate_svg(str(body.get("svg", "")))
        if err:
            self._json({"ok": False, "error": err}, 400)
            return
        d = icons_dir(uid)
        d.mkdir(parents=True, exist_ok=True)
        iid = hashlib.sha256(clean.encode("utf-8")).hexdigest()[:16]   # content-addressed: dedups re-uploads
        target = d / (iid + ".svg")
        if not target.exists():
            if len(list(d.glob("*.svg"))) >= ICON_MAX_COUNT:
                prune_unreferenced_icons(uid, keep={iid})              # reap orphans so the cap counts live icons
                if len(list(d.glob("*.svg"))) >= ICON_MAX_COUNT:
                    self._json({"ok": False, "error": "Too many custom icons in use. Remove some first."}, 413)
                    return
            target.write_text(clean, encoding="utf-8")
        self._json({"ok": True, "id": iid})

    # -- profile --
    def _profile_name(self, uid: str, body: dict) -> None:
        name = str(body.get("name", "")).strip()
        if not name:
            self._json({"ok": False, "error": "Name can't be empty."}, 400)
            return
        if self._rejects_long(("Name", name, MAX_NAME)):
            return
        STORE.set_name(uid, name)
        self._json({"ok": True})

    def _profile_password(self, uid: str, body: dict) -> None:
        user = STORE.get_user(uid)
        if not user or not auth.verify_password(str(body.get("currentPassword", "")), user["pw_hash"]):
            self._json({"ok": False, "error": "Current password is wrong."}, 400)
            return
        problem = auth.password_problem(str(body.get("newPassword", "")))
        if problem:
            self._json({"ok": False, "error": problem}, 400)
            return
        STORE.set_password(uid, auth.hash_password(str(body.get("newPassword", ""))))
        STORE.delete_user_sessions(uid)             # sign out other devices...
        token = auth.issue_session(STORE, uid)      # ...but keep this session signed in
        self._json({"ok": True}, cookies=self._auth_cookies(token))

    def _profile_deactivate(self, uid: str, body: dict) -> None:
        user = STORE.get_user(uid)
        if not user or not auth.verify_password(str(body.get("password", "")), user["pw_hash"]):
            self._json({"ok": False, "error": "Password is wrong."}, 400)
            return
        STORE.deactivate(uid)                        # soft delete: data kept, login + sessions killed
        self._json({"ok": True, "redirect": "/login"},
                   cookies=[clear_cookie(auth.SESSION_COOKIE), clear_cookie(auth.CSRF_COOKIE)])

    # -- POST --
    def _rl(self, name: str) -> bool:
        return RATE.allow("%s:%s" % (self._client_ip(), name))

    def _auth_cookies(self, token: str) -> list:
        return [set_cookie(auth.SESSION_COOKIE, token, SESSION_MAX_AGE, http_only=True),
                set_cookie(auth.CSRF_COOKIE, auth.new_token(), SESSION_MAX_AGE, http_only=False)]

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        if int(self.headers.get("Content-Length", 0) or 0) > MAX_BODY:
            self._json({"error": "request too large"}, 413)
            return
        body = self._read_json()

        if path == "/api/auth/signup":
            return self._signup(body)
        if path == "/api/auth/login":
            return self._login(body)
        if path == "/api/auth/forgot":
            return self._forgot(body)
        if path == "/api/auth/reset":
            return self._reset(body)

        # Bearer-authed, session-independent: handled BEFORE the cookie/CSRF gate.
        # CSRF only protects cookie auth, so a bearer endpoint has no CSRF surface.
        if path == "/api/ingest/tasks":
            return self._ingest_tasks(body)

        user = self._user()
        if not user:
            self._json({"error": "auth required"}, 401)
            return

        # Every state change (logout included) requires a matching CSRF token.
        if not auth.csrf_ok(self._cookies().get(auth.CSRF_COOKIE), self.headers.get(auth.CSRF_HEADER, "")):
            self._json({"error": "bad csrf"}, 403)
            return

        if path == "/api/auth/logout":
            auth.end_session(STORE, self._cookies().get(auth.SESSION_COOKIE))
            self._json({"ok": True}, cookies=[clear_cookie(auth.SESSION_COOKIE), clear_cookie(auth.CSRF_COOKIE)])
            return

        uid = user["id"]
        ensure_user_data(uid)
        bp = str(board_file(uid))

        # Reads / non-board writes need no board snapshot.
        if path == "/api/now":
            payload = board_payload(self._board(uid), date.today(), body.get("energy") or None,
                                    body.get("time"), n=1, descs=load_descriptions(desc_file(uid)),
                                    comps=read_completions(done_file(uid)))
            self._json({"pick": (payload["today"] or [None])[0]})
            return
        # Brain dump waits on Claude, so it takes the board lock itself — only around
        # its final write, never while the network call is in flight.
        if path in BRAINDUMP_ROUTES:
            if not braindump_allowed(user):
                self._send(404, b"not found", "text/plain")     # off for this user = no such route
            else:
                getattr(self, BRAINDUMP_ROUTES[path])(user, body)
            return
        if path == "/api/prefs":
            save_prefs(uid, body if isinstance(body, dict) else {})
            self._json({"ok": True})
            return
        if path == "/api/bg":
            self._bg_upload(uid, body)
            return
        if path == "/api/icon":
            self._icon_upload(uid, body)
            return
        if path == "/api/profile/name":
            self._profile_name(uid, body)
            return
        if path == "/api/profile/password":
            self._profile_password(uid, body)
            return
        if path == "/api/profile/deactivate":
            self._profile_deactivate(uid, body)
            return
        if path == "/api/token/create":
            self._json({"ok": True, "token": auth.issue_api_token(STORE, uid)})
            return
        if path == "/api/token/revoke":
            STORE.clear_api_token(uid)
            self._json({"ok": True})
            return

        if path in BOARD_GROWING_ROUTES and board_is_full(uid):
            self._json({"ok": False, "error": BOARD_FULL_ERROR}, 413)
            return

        # Board mutations: serialized per-user + snapshotted first (see board_guard).
        with board_guard(uid):
            if path == "/api/capture":
                text = str(body.get("text", ""))
                if not self._rejects_long(("Capture", text, MAX_TASK_TITLE)):
                    self._json({"ok": kiros.add_capture(bp, text)})
            elif path == "/api/complete":
                self._complete(uid, bp, body)
            elif path == "/api/task/save":
                self._task_save(uid, bp, body)
            elif path == "/api/task/delete":
                self._json({"ok": kiros.remove_line(bp, str(body.get("raw", "")))})
            elif path == "/api/reorder":
                # Persist a custom (manual) sort: rewrite a section's task lines in the
                # given order. `order` = the column's task raws, new top-to-bottom order.
                lane = str(body.get("lane", ""))
                order = body.get("order")
                if lane not in kiros.LANES or not isinstance(order, list) \
                        or not all(isinstance(r, str) for r in order):
                    self._json({"ok": False, "error": "bad request"}, 400)
                else:
                    self._json({"ok": kiros.reorder_section(bp, lane, order)})
            elif path == "/api/company/save":
                name = str(body.get("name", "")).strip()
                if not self._rejects_long(("Company name", name, MAX_NAME)):
                    self._json({"ok": bool(name) and kiros.add_company(bp, name)})
            elif path == "/api/company/rename":
                new = str(body.get("new", "")).strip()
                if not self._rejects_long(("Company name", new, MAX_NAME)):
                    self._json({"ok": kiros.rename_company(bp, str(body.get("old", "")), new)})
            elif path == "/api/company/delete":
                self._json({"ok": kiros.remove_company(bp, str(body.get("name", "")))})
            elif path == "/api/examples/clear":
                # Retire the seeded example companies + their tasks once the user
                # has their own contexts (called from the onboarding finish step).
                removed = kiros.purge_companies(bp, EXAMPLE_COMPANIES)
                self._json({"ok": True, "removed": removed})
            elif path == "/api/project/save":
                self._project_save(uid, bp, body)
            elif path == "/api/project/delete":
                self._json({"ok": kiros.remove_front(bp, str(body.get("code", "")))})
            elif path == "/api/front/update":
                self._front_update(bp, body)
            else:
                self._send(404, b"not found", "text/plain")

    # -- auth endpoint handlers --
    def _signup(self, body: dict) -> None:
        if not self._rl("signup"):
            self._json({"error": "Too many attempts. Try again later."}, 429)
            return
        if self._rejects_long(("Name", str(body.get("name") or "").strip(), MAX_NAME)):
            return
        user, err = auth.signup(STORE, body.get("email", ""), body.get("name", ""), body.get("password", ""))
        if err:
            self._json({"error": err}, 400)
            return
        ensure_user_data(user["id"])
        token = auth.issue_session(STORE, user["id"])
        STORE.touch_last_seen(user["id"])
        self._json({"ok": True, "redirect": "/"}, cookies=self._auth_cookies(token))

    def _login(self, body: dict) -> None:
        if not self._rl("login"):
            self._json({"error": "Too many attempts. Try again later."}, 429)
            return
        email = limiter_email(body.get("email", ""))
        if email is None:                    # longer than any real address: same answer as a wrong one
            self._json({"error": "Wrong email or password."}, 400)
            return
        if not RATE.allow("login-email:" + email):
            self._json({"error": "Too many attempts. Try again later."}, 429)
            return
        user, err = auth.login(STORE, body.get("email", ""), body.get("password", ""))
        if err:
            self._json({"error": err}, 400)
            return
        ensure_user_data(user["id"])
        token = auth.issue_session(STORE, user["id"])
        STORE.touch_last_seen(user["id"])
        self._json({"ok": True, "redirect": "/"}, cookies=self._auth_cookies(token))

    def _forgot(self, body: dict) -> None:
        # Always respond identically so the endpoint can't enumerate accounts.
        token = auth.begin_reset(STORE, body.get("email", "")) if self._rl("forgot") else None
        resp = {"ok": True}
        if token:
            link = "/reset?token=%s" % token
            if DEV:                              # never log a live reset token in prod
                print("  [reset] %s -> %s" % (body.get("email", ""), link))
                resp["devResetLink"] = link
        self._json(resp)

    def _reset(self, body: dict) -> None:
        if not self._rl("reset"):
            self._json({"error": "Too many attempts. Try again later."}, 429)
            return
        uid, err = auth.complete_reset(STORE, str(body.get("token", "")), str(body.get("password", "")))
        if err:
            self._json({"error": err}, 400)
            return
        self._json({"ok": True, "redirect": "/login"})

    # -- per-user board mutations (engine calls, scoped to this user's file) --
    def _complete(self, uid: str, bp: str, body: dict) -> None:
        raw = str(body.get("raw", ""))
        done = bool(body.get("done", True))
        t = kiros.parse_task(raw)
        # Only flip the checkbox if the exact source line is still present. If it's
        # gone — already completed/edited in another tab, or a double-fire — adding a
        # fresh line would CLONE the task, so report the stale no-op instead.
        if not kiros.remove_line(bp, raw):
            self._json({"ok": False, "stale": True})
            return
        new_line = (raw.replace("[ ]", "[x]", 1) if done
                    else raw.replace("[x]", "[ ]", 1).replace("[X]", "[ ]", 1)).strip()
        kiros.add_task_line(bp, "done" if done else "active", new_line)
        if done and t:
            log_completion(done_file(uid), {
                "date": date.today().isoformat(),
                "ts": datetime.now().isoformat(timespec="seconds"),
                "title": t.title, "front": t.front,
                "company": kiros.task_company(self._board(uid), t), "est": t.est})
        self._json({"ok": True})

    def _task_save(self, uid: str, bp: str, body: dict) -> None:
        task = task_from_fields(body.get("fields", {}))
        if not task.title:
            self._json({"ok": False, "error": "title required"}, 400)
            return
        lane = "delegated" if task.delegate else (body.get("lane") or "active")
        if lane not in kiros.LANES:          # it names the section to write under — never free text
            self._json({"ok": False, "error": "unknown lane"}, 400)
            return
        if self._rejects_long(("Task name", task.title, MAX_TASK_TITLE), ("Project", task.group, MAX_NAME),
                              ("Delegate", task.delegate, MAX_NAME), ("Category", task.front, MAX_NAME),
                              ("Energy", task.energy, MAX_NAME), ("Link", task.url, MAX_TASK_URL)):
            return
        task = dataclasses.replace(task, done=(lane == "done"))
        # The description sidecar is keyed by URL (built for imported tasks). A manually
        # created task has no URL, so its notes would be dropped. Give a URL-less task that
        # carries notes a stable local key so the description persists — it round-trips as
        # `url:` meta; the client echoes it back so the key stays stable across edits, and
        # the UI only treats real http(s) URLs as clickable "source" links.
        desc_text = str(body.get("fields", {}).get("description", "") or "")
        if desc_text.strip() and not task.url:
            task = dataclasses.replace(task, url="kiros:local:" + os.urandom(8).hex())
        line = kiros.format_task_line(task)
        original = body.get("originalRaw")
        moved = bool(body.get("moved")) or bool(task.delegate)
        # An edit/move targets an EXISTING line (originalRaw). If that line is gone
        # — edited, moved, completed, or deleted in another tab, or a double-fire —
        # adding a fresh line would DUPLICATE the task. So only a genuine create (no
        # originalRaw) adds unconditionally; a stale edit/move is reported, not cloned.
        if not original:
            kiros.add_task_line(bp, lane, line)                  # brand-new task
        elif not moved:
            if not kiros.replace_line(bp, str(original), line):  # in-place edit
                self._json({"ok": False, "stale": True}, 409)
                return
        else:                                                    # lane / delegate move
            if not kiros.remove_line(bp, str(original)):
                self._json({"ok": False, "stale": True}, 409)
                return
            kiros.add_task_line(bp, lane, line)
        save_description(desc_file(uid), task.url, desc_text)
        self._json({"ok": True, "raw": line, "url": task.url})   # echo url so a local key stays stable across edits

    def _project_save(self, uid: str, bp: str, body: dict) -> None:
        name = str(body.get("name", "")).strip()
        company = str(body.get("company", "")).strip()
        if not name or not company:
            self._json({"ok": False, "error": "name and company required"}, 400)
            return
        if self._rejects_long(("Category name", name, MAX_NAME), ("Company name", company, MAX_NAME)):
            return
        board = self._board(uid)
        imp = ingest_rank(body.get("importance")) or 3       # 1–5, else the default
        code = gen_front_code(board, company, name)
        kiros.add_front(bp, code, name, company, imp)
        self._json({"ok": True, "code": code})

    def _front_update(self, bp: str, body: dict) -> None:
        imp, urg, nm = body.get("importance"), body.get("urgency"), body.get("name")
        name = str(nm).strip() if nm else None
        if self._rejects_long(("Category name", name or "", MAX_NAME)):
            return
        for label, value in (("Importance", imp), ("Urgency", urg)):
            if value is not None and ingest_rank(value) is None:
                self._json({"ok": False, "error": "%s must be 1 to 5." % label}, 400)
                return
        ok = kiros.update_front(bp, str(body.get("code", "")),
                                importance=ingest_rank(imp), urgency=ingest_rank(urg), name=name)
        self._json({"ok": ok})

    # -- Ingest (bearer auth; never mutates taxonomy; idempotent by url) --
    def _ingest_fronts(self) -> None:
        """Live taxonomy for a machine caller (SolWhisper, Claude) — companies,
        categories (fronts) and projects — so it maps to real names/codes and can
        show "connected · N companies". Read-only. `projects` is additive to the
        frozen contract; old callers ignore it."""
        user = self._api_user()
        if not user:
            self._json({"error": "invalid or missing token"}, 401)
            return
        uid = user["id"]
        ensure_user_data(uid)
        board = self._board(uid)
        self._json({
            "ok": True,
            "companies": companies_list(board),
            "fronts": [{"code": code, "name": front.name, "company": front.surface,
                        "importance": front.importance}
                       for code, front in board.fronts.items()],
            "projects": projects_list(board),
        })

    def _ingest_tasks(self, body) -> None:
        """SolWhisper → inbox. Authenticates by bearer alone, never trusts the
        payload, never creates a company/front, and is idempotent by task url.
        The whole batch is validated before any write, so one malformed task
        rejects the request (400) rather than half-filling the inbox."""
        raw_token = self._bearer_token()
        user = auth.user_for_api_token(STORE, raw_token)
        if not user:
            self._json({"error": "invalid or missing token"}, 401)
            return
        if not RATE.allow("ingest:" + auth.token_hash(raw_token)):
            self._json({"error": "rate limited"}, 429)
            return
        if board_is_full(user["id"]):
            self._json({"error": BOARD_FULL_ERROR}, 413)
            return
        if not isinstance(body, dict):
            self._json({"error": "malformed body"}, 400)
            return

        meeting_id = ingest_clean(body.get("meeting_id", ""), MAX_INGEST_MEETING_ID)
        source = str(body.get("source") or "solwhisper").strip().lower()
        if source not in INGEST_SOURCES:
            self._json({"error": "source must be one of: %s" % ", ".join(sorted(INGEST_SOURCES))}, 400)
            return
        tasks = body.get("tasks")
        if not meeting_id or not isinstance(tasks, list) or not tasks:
            self._json({"error": "meeting_id and a non-empty tasks[] are required"}, 400)
            return
        if len(tasks) > MAX_INGEST_TASKS:
            self._json({"error": "too many tasks (max %d)" % MAX_INGEST_TASKS}, 413)
            return

        # Validate the entire batch first — atomic-ish: no partial writes on bad input.
        prepared = []
        for i, item in enumerate(tasks):
            spec, problem = prepare_ingest_task(item, meeting_id, body.get("captured_at"),
                                                url_prefix=source,
                                                trust_priority=INGEST_SOURCES[source])
            if problem:
                self._json({"error": "task %d: %s" % (i, problem)}, 400)
                return
            prepared.append(spec)

        uid = user["id"]
        ensure_user_data(uid)
        with board_guard(uid):
            created, skipped, results = write_inbox_tasks(uid, self._board(uid), prepared)
        self._json({"ok": True, "created": created, "skipped": skipped, "results": results})

    # -- Brain dump (session auth; mode-gated in do_POST; see docs/braindump.md) --
    def _braindump_ready(self, user) -> bool:
        """What /api/me advertises: allowed for this user AND a usable key is configured."""
        return braindump_allowed(user) and not braindump.key_problem()

    def _braindump_fail(self, kind: str) -> None:
        status, text = BRAINDUMP_ERRORS.get(kind, BRAINDUMP_ERRORS["upstream"])
        self._json({"ok": False, "kind": kind, "error": text}, status)

    def _braindump_reply(self, uid: str, dump_id: str, created: int, replayed: bool) -> None:
        """Answer with the dump's tasks as they exist on the board right now, in the
        same shape /api/tasks uses — so the client can render and open them as-is."""
        board, today, descs = self._board(uid), date.today(), load_descriptions(desc_file(uid))
        tasks = [task_dict(t, board, today, lane=lane, descriptions=descs) | {"idx": braindump_index(t.url)}
                 for lane, t in braindump_tasks(board, dump_id)]
        self._json({"ok": True, "dump_id": dump_id, "created": created,
                    "replayed": replayed, "tasks": tasks})

    @staticmethod
    def _dump_id(body):
        """The request's dump id if it is a well-formed one, else None."""
        dump_id = body.get("dump_id") if isinstance(body, dict) else None
        return dump_id if isinstance(dump_id, str) and _DUMP_ID_RE.fullmatch(dump_id) else None

    def _braindump_status(self, user, body) -> None:
        """Did this dump land? Free — no Claude call, no quota. A client that lost
        the response (app suspended mid-sort, dropped connection) asks this instead
        of sorting the same text again or filing it a second way."""
        uid, dump_id = user["id"], self._dump_id(body)
        if not dump_id:
            return self._braindump_fail("invalid")
        landed = bool(braindump_tasks(self._board(uid), dump_id))
        self._braindump_reply(uid, dump_id, created=0, replayed=landed)

    def _braindump(self, user, body) -> None:
        """Dictation → Claude → Inbox: the gate. In order — well-formed input, a
        configured key, a free replay if this dump already landed, one dump per user
        at a time, the hourly quotas — and only then the paid call (_braindump_run)."""
        uid, dump_id = user["id"], self._dump_id(body)
        text = body.get("text") if isinstance(body, dict) else None
        if not dump_id or not isinstance(text, str) or not text.strip():
            return self._braindump_fail("invalid")
        text = text.strip()
        if len(text) > braindump.MAX_DUMP_CHARS:
            return self._braindump_fail("too_long")
        if braindump.key_problem():         # no key, or one that is not Anthropic's (never sent)
            return self._braindump_fail("unconfigured")
        if board_is_full(uid):              # like every other route that adds lines — and before the paid call
            return self._braindump_fail("full")
        if braindump_tasks(self._board(uid), dump_id):
            return self._braindump_reply(uid, dump_id, created=0, replayed=True)
        with braindump_slot(uid) as free:
            if not free:
                return self._braindump_fail("in_progress")
            # Quotas, not lockouts: a refused attempt is not counted, so retrying too
            # early can't keep a window full forever. Per user first — someone over
            # their own limit must not be able to eat into everybody's budget.
            if not BRAINDUMP_RATE.allow(uid, count_denied=False):
                return self._braindump_fail("rate_limited")
            # Then the budget all users share. Admins draw only on their own quota:
            # other accounts (signup is open) must never be able to use up the shared
            # budget and lock the owner out.
            if not user["is_admin"] and not BRAINDUMP_GLOBAL_RATE.allow("all-users", count_denied=False):
                BRAINDUMP_RATE.refund(uid)      # turned away by the shared budget: not this user's use
                return self._braindump_fail("rate_limited")
            self._braindump_run(uid, text, dump_id, braindump_today(body.get("today")))

    def _braindump_run(self, uid: str, text: str, dump_id: str, today: date) -> None:
        """Ask Claude (no lock held), then file the answer (lock held, one write).
        Every failure answers in JSON and writes nothing."""
        try:
            tasks = braindump.extract_tasks(braindump.client_from_env(), text,
                                            braindump.board_context(self._board(uid)), today)
        except braindump.BraindumpError as err:
            braindump_log(str(err))
            return self._braindump_fail(err.kind)
        except Exception as err:    # the HTTP boundary: an engine bug must not drop the connection
            # Type and location only — an arbitrary exception's message could quote the dump.
            where = traceback.extract_tb(err.__traceback__)[-1]
            braindump_log("unexpected %s at %s:%d" % (type(err).__name__, Path(where.filename).name, where.lineno))
            return self._braindump_fail("upstream")
        created = 0
        if tasks:
            # The writer puts the LAST spec on top, so hand it the dump reversed: the
            # Inbox then reads in the order the tasks were spoken.
            specs = list(reversed(braindump_specs(tasks, dump_id, today)))
            try:
                with board_guard(uid):
                    fresh = self._board(uid)
                    # Belt and braces behind braindump_slot: if this dump is somehow
                    # already on the board, keep those tasks and add none.
                    if not braindump_tasks(fresh, dump_id):
                        created, _skipped, _results = write_inbox_tasks(uid, fresh, specs)
            except (OSError, ValueError) as err:      # disk trouble · text that cannot be encoded
                braindump_log("could not write the board (%s)" % type(err).__name__)
                return self._braindump_fail("storage")
        self._braindump_reply(uid, dump_id, created, replayed=False)

    def _braindump_undo(self, user, body) -> None:
        """Take back one dump — but only what is still an open Inbox task. Anything
        already triaged, completed or deleted is the user's decision and stays."""
        uid, dump_id = user["id"], self._dump_id(body)
        if not dump_id:
            return self._braindump_fail("invalid")
        bp, removed = str(board_file(uid)), 0
        with board_guard(uid):
            for lane, t in braindump_tasks(self._board(uid), dump_id):
                if lane == "inbox" and not t.done and kiros.remove_line(bp, t.raw):
                    save_description(desc_file(uid), t.url, "")
                    removed += 1
        self._json({"ok": True, "removed": removed})


def main() -> None:
    USERS_DIR.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"  Kiros (multi-user) listening on {HOST}:{PORT}  (Ctrl-C to stop)")
    if DEV:
        print("  ⚠ DEV mode: cookies not Secure + reset links exposed. Localhost only.")
    if BRAINDUMP_MODE in ("admin", "all"):
        problem = braindump.key_problem()
        state = "⚠ %s — hidden" % problem if problem else "model %s" % braindump.model_name()
        print("  Brain dump: %s (%s)" % (BRAINDUMP_MODE, state))
    elif BRAINDUMP_MODE:
        print("  ⚠ KIROS_BRAINDUMP=%r is neither 'admin' nor 'all' — brain dump stays off." % BRAINDUMP_MODE)
    quiet = "--no-open" in sys.argv or os.environ.get("KIROS_NO_OPEN")
    if not quiet:
        threading.Timer(0.6, lambda: webbrowser.open(f"http://localhost:{PORT}")).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n  Stopped.")
        server.shutdown()


if __name__ == "__main__":
    main()
