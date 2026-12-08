# Kiros API Reference

The complete HTTP surface of `kiros_web.py`. Kiros is a single-file `http.server`
app (`BaseHTTPRequestHandler`, manual path routing — no framework). All state is
per-user, isolated on disk under `data/users/<uid>/`; every path derives only from
a verified session/token uid (the isolation backbone).

- **Base URL:** `https://kairos.solay.cloud` (prod) · `http://localhost:8765` (dev)
- **Content type:** requests + responses are JSON unless noted. Bodies over **1 MiB** → `413`.
- **No API versioning.** No `/v1` prefix; the SPA and server ship together.
- **Envelope:** Kiros-native, *not* `{success,data,error}`. Success is `{"ok": true, …}`;
  errors are `{"error": "message"}` (or `{"ok": false, …}` on mutations). See [Conventions](#conventions).

Two subsystems have frozen deep-dive contracts beside this file — this page is the index:
- Ingest: [solwhisper-ingest.md](solwhisper-ingest.md)
- Brain dump: [braindump.md](braindump.md)

---

## Authentication

Three models, checked in this order inside the handlers:

### 1. Cookie session (the browser SPA)

Sign up or log in → the server sets two cookies:

| Cookie | Flags | Purpose |
|---|---|---|
| `kiros_session` | `HttpOnly`, `SameSite=Lax`, `Secure`* | Opaque session token (stored hashed server-side) |
| `kiros_csrf` | `SameSite=Lax`, `Secure`* (readable by JS) | CSRF token, echoed back in a header |

\* `Secure` is dropped in dev (`KIROS_DEV=1`). Sessions last 30 days (`SESSION_MAX_AGE`).

Any GET/POST to a non-public route without a valid session → `401` (for `/api/*`) or
`303` redirect to `/login` (for pages).

### 2. CSRF (every authenticated POST)

Every state-changing POST under a cookie session — **including logout** — must send the
CSRF token from the `kiros_csrf` cookie back in:

```
X-Kiros-CSRF: <value of kiros_csrf cookie>
```

Missing/mismatched → `403 {"error": "bad csrf"}`. CSRF only guards cookie auth; bearer
endpoints have no CSRF surface and are exempt.

### 3. Bearer API token (integrations)

Per-user token for machine callers (the SolWhisper ingest). Mint it in Settings or via
`POST /api/token/create`; it's shown **once** and stored as `sha256` at rest. Re-issuing
instantly invalidates the previous token.

```
Authorization: Bearer <token>
```

Used only by the `/api/ingest/*` endpoints. These are handled *before* the cookie/CSRF
gate, so they need no session and no CSRF header.

---

## Conventions

**Status codes**

| Code | Meaning |
|---|---|
| `200` | OK (envelope says whether the operation succeeded) |
| `303` | Redirect (page routes for unauthenticated/already-authenticated users) |
| `400` | Bad/invalid input |
| `401` | Auth required / invalid token |
| `403` | Forbidden (bad CSRF, or non-admin hitting an admin route) |
| `409` | Stale write — the target line changed under you (`{"ok":false,"stale":true}`) |
| `413` | Body/upload too large |
| `429` | Rate limited |
| `404` | Unknown route (or a feature-gated route that's off for this user) |

Brain dump adds its own typed failures (`422/500/502/503`) — see that section.

**Security headers** (on every response): `Cache-Control: no-cache, must-revalidate`,
`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: strict-origin-when-cross-origin`.

**Rate limiting** — auth + ingest endpoints share a limiter, default **8 requests / 5 min**
per client IP (behind Traefik, keyed on `X-Forwarded-For`). Login also keys per-email.
Tune with `KIROS_RATE_MAX` / `KIROS_RATE_WINDOW`. Over the limit → `429`. Brain dump has
its own per-user + global hourly quotas (below).

---

## Core objects

### Task object

Returned by `/api/board`, `/api/tasks`, `/api/now` (each task is serialized by `task_dict`).

```json
{
  "title": "Send logo concepts to Bluebird Café",
  "front": "AS-DES",           // front (project) code
  "frontName": "Design",
  "company": "Acme Studio",    // the task's company (derived from its front)
  "group": "Bluebird Café",    // optional sub-grouping
  "importance": 4,             // 1–5 or null
  "urgency": 5,                // 1–5 or null
  "est": "1h",                 // effort bucket, see below
  "effort": 1.5,               // numeric effort points (for client column totals)
  "due": "2026-07-30",         // ISO date or null
  "energy": "high",            // low | med | high | ""
  "avoid": false,              // the "I'm avoiding this" flag
  "delegate": "",              // assignee if delegated
  "url": "solwhisper:mtg-1:0", // stable id; namespaces: kiros:local:… · http(s)://… · solwhisper:… · kiros:braindump:…
  "description": "…",          // note from the sidecar, keyed by url
  "done": false,
  "lane": "active",            // inbox|active|today|delegated|parking|done
  "added": "2026-07-20",
  "ageDays": 4,
  "raw": "- [ ] (AS-DES) Send logo concepts… · importance:4 · …"

  // + "score","avoidance","breakdown" when a score was computed (board/tasks)
  // + "idx" in brain-dump responses (the task's position within its dump)
}
```

**Effort buckets (`est`):** `30m · 1h · 2h · 4h · 8h · Split` (legacy: `90m,6h,S,M,L,XL`).
Default `1h`. `Split` = "too big, break it up".

**Lanes:** `inbox · active · today · delegated · parking · done`.

### Front object

A "front" is a **project** (level 3 of Company → Category → Project). `surface` = company.

```json
{ "code": "AS-DES", "name": "Design", "surface": "Acme Studio",
  "importance": 3, "urgency": null, "open": 2 }
```

---

## Endpoints

### Auth & session

| Method | Path | Auth | Body → Result |
|---|---|---|---|
| POST | `/api/auth/signup` | none (rate-limited) | `{email,name,password}` → sets cookies, `{ok,redirect:"/"}` |
| POST | `/api/auth/login` | none (rate-limited) | `{email,password}` → sets cookies, `{ok,redirect:"/"}` |
| POST | `/api/auth/logout` | session+CSRF | → clears cookies, `{ok}` |
| POST | `/api/auth/forgot` | none (rate-limited) | `{email}` → always `{ok}` (no account enumeration; dev echoes `devResetLink`) |
| POST | `/api/auth/reset` | none (rate-limited) | `{token,password}` → `{ok,redirect:"/login"}` |
| GET | `/api/me` | session | → `{email,name,isAdmin,icsToken,hasApiToken,braindump}` |

First account created on a fresh install becomes admin. `braindump` is `true` only when the
feature is enabled for this user *and* a usable server key is configured. Errors return
`{"error": …}` with `400` (validation) or `429` (rate limit).

### Board — reads

| Method | Path | Returns |
|---|---|---|
| GET | `/` · `/index.html` | The SPA shell (HTML). Touches `last_seen`. |
| GET | `/api/board` | The Today/Board payload (see below). Query: `energy=low\|med\|high`, `time=<minutes>`, `todaySort=score\|manual`. |
| GET | `/api/tasks` | Full task list for the Manage view: `{date,tasks[],inbox[],fronts[],companies[],lanes[],wip}`. |
| GET | `/api/stats` | Completion analytics. Query: `range=day\|week\|month` (default `week`). |

**`/api/board` payload** (abridged):

```json
{
  "date": "2026-07-24",
  "wip": { "active": 3, "cap": 3, "ok": true },
  "today":  [ Task, … ],   // the right-sized day plan (auto-filled to day_capacity)
  "more":   [ Task, … ],   // ranked overflow beyond today's plan
  "todayLane": [ Task, … ],// tasks parked in the Today lane
  "todayEffort": 1.0,
  "progress": { "done": 1, "planned": 4, "effortDone": 1.5, "capacity": 6, "dayComplete": false },
  "fronts": [ {"code","name","importance","open"}, … ],
  "aging":  [ Task+avoidance, … ],  // tasks you're avoiding (boost > 0.3), top 8
  "inbox":  [ "raw untriaged line", … ]
}
```

### Board — mutations

All under **session + CSRF**, serialized per-user and snapshotted first (`board_guard`).

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/api/capture` | `{text}` | `{ok}` — drop a raw line into the inbox |
| POST | `/api/complete` | `{raw, done?}` | `{ok}` / `{ok:false,stale:true}` — flip a task's checkbox; logs completion |
| POST | `/api/task/save` | `{fields, lane?, originalRaw?, moved?}` | `{ok, raw, url}` / `409 stale` — create/edit/move a task |
| POST | `/api/task/delete` | `{raw}` | `{ok}` |
| POST | `/api/reorder` | `{lane, order:[raw,…]}` | `{ok}` — persist a manual sort for one lane |
| POST | `/api/now` | `{energy?, time?}` | `{pick: Task\|null}` — the single "what now?" pick |

`fields` for `task/save` mirrors the Task object's writable keys:
`{title, front, group, importance, urgency, est, due, energy, delegate, url, added, avoid, description}`.
Only `title` is required. `originalRaw` targets an existing line for edit/move; omit it to
create. `moved:true` (or a non-empty `delegate`) moves across lanes instead of editing in place.

### Taxonomy (companies · projects · fronts)

Session + CSRF; `board_guard`. Ingest + brain dump never touch these — only the user does.

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/api/company/save` | `{name}` | `{ok}` |
| POST | `/api/company/rename` | `{old, new}` | `{ok}` |
| POST | `/api/company/delete` | `{name}` | `{ok}` |
| POST | `/api/examples/clear` | — | `{ok, removed}` — purge the seeded example companies (onboarding finish) |
| POST | `/api/project/save` | `{name, company, importance?}` | `{ok, code}` — mints a front code |
| POST | `/api/project/delete` | `{code}` | `{ok}` |
| POST | `/api/front/update` | `{code, importance?, urgency?, name?}` | `{ok}` |

### Profile & API tokens

Session + CSRF.

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/api/profile/name` | `{name}` | `{ok}` |
| POST | `/api/profile/password` | `{currentPassword, newPassword}` | `{ok}` — re-issues this session, signs out others |
| POST | `/api/profile/deactivate` | `{password}` | `{ok, redirect:"/login"}` — soft delete (data kept) |
| POST | `/api/token/create` | — | `{ok, token}` — the bearer token, **shown once** |
| POST | `/api/token/revoke` | — | `{ok}` |

### Personalization (prefs · background · icons)

Session; POSTs also CSRF.

| Method | Path | Body / Notes | Result |
|---|---|---|---|
| GET | `/api/prefs` | — | Prefs object (theme, accent, bgColor, bgOpacity, companyColors, companyIcons, laneLabels, onboarded, …) |
| POST | `/api/prefs` | partial prefs patch | `{ok}` |
| GET | `/api/bg` | — | The user's background image bytes, or `404` |
| POST | `/api/bg` | `{dataUrl}` or `{clear:true}` | `{ok, image}` — max 4 MiB; `413` if larger |
| GET | `/api/icon/{id}` | — | A company icon SVG (served `<img>`-safe under a `sandbox` CSP) |
| POST | `/api/icon` | `{svg}` | `{ok, id}` — content-addressed; validated + sanitized; max 64 KB, 40/user |

Prefs `theme`: `system\|light\|dark`. `companyColors`: `{name: "#rrggbb"}`.
`companyColorStyle`: `dot\|bar\|outline\|tint`.

### Ingest (Bearer — SolWhisper) → [full contract](solwhisper-ingest.md)

CSRF-exempt, session-independent, rate-limited (per token). Never mutates the taxonomy;
idempotent by task `url`.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/ingest/fronts` | — | `{ok, companies[], fronts[], projects[]}` — live taxonomy (projects = `{name, company, open}` on open tasks) for the extractor / Claude to map against |
| POST | `/api/ingest/tasks` | `{source?, meeting_id, captured_at?, tasks:[…]}` | `{ok, created, skipped, results[]}` — `source`: `solwhisper` (default) \| `claude`; namespaces the url and `claude` keeps stated importance/urgency |

Each task in `tasks[]` needs `idx` (int) + `title`; optional `front/company/category/project,
importance, urgency, est, due, energy, avoid, description`. The **whole batch is validated
before any write** (one bad task → `400`, no partial fill). Max 50 tasks/call. Each becomes
`url: solwhisper:<meeting_id>:<idx>`; a re-POST of an existing url returns `duplicate`.
Extractor `importance`/`urgency` are validated but **not applied** while
`TRUST_INGEST_PRIORITY = False`.

### Brain dump (dictate → Claude → Inbox) → [full contract](braindump.md)

Session + CSRF. **Off by default** — the routes `404` unless `KIROS_BRAINDUMP` is `admin`
(admins only) or `all` (every signed-up user), *and* `braindump_allowed` passes for the
caller. The Claude API key is the server's. Each task filed carries
`url: kiros:braindump:<dump_id>:<idx>`; `dump_id` is a client-generated idempotency key
(`[a-f0-9]{8,32}`).

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/api/braindump` | `{dump_id, text, today?}` | `{ok, dump_id, created, replayed, tasks[]}` — sorts dictation into Inbox via Claude (paid call) |
| POST | `/api/braindump/status` | `{dump_id}` | `{ok, dump_id, created:0, replayed, tasks[]}` — did this dump land? Free, no Claude call |
| POST | `/api/braindump/undo` | `{dump_id}` | `{ok, removed}` — take the dump back (only its still-open Inbox tasks) |

`text` max **6000 chars** (`413 too_long`). Idempotent: re-POSTing a `dump_id` that already
landed replays its tasks (`replayed:true`) instead of charging a second Claude call. Only one
dump per user may be in flight (`409 in_progress`). Quotas: per-user **20/hr**
(`KIROS_BRAINDUMP_RATE_MAX`) + a shared global **200/hr** (`KIROS_BRAINDUMP_GLOBAL_MAX`).
`tasks[]` are Task objects + an `idx` (position within the dump). Failures return
`{ok:false, kind, error}` — `kind` ∈ `invalid|too_long|in_progress|rate_limited|refused|
truncated|storage|unconfigured|busy|network|auth|upstream|malformed` (statuses `400/413/409/
429/422/500/503/502`); upstream detail stays in the server log.

### Admin

Session + `is_admin` (else `403`).

| Method | Path | Returns |
|---|---|---|
| GET | `/admin` | The admin HTML page |
| GET | `/api/admin/users` | `{users:[{email,name,isAdmin,active,lastSeen,createdAt,companies,projects,tasks}]}` |

### Calendar feed (public, tokenized)

| Method | Path | Returns |
|---|---|---|
| GET | `/u/{icsToken}/kiros.ics` | An iCalendar feed of today's plan + upcoming deadlines. `?download=1` forces a file download. Token comes from `/api/me → icsToken`; unguessable, no session needed (subscribe from any calendar app). |

### Static & PWA (public)

| Method | Path | Notes |
|---|---|---|
| GET | `/sw.js` | Service worker, with the deploy's asset digest injected (cache-busts the precache) |
| GET | `/login` · `/signup` · `/forgot` · `/reset` | Auth pages (redirect to `/` if already signed in) |
| GET | `*.css,.js,.png,.svg,.ico,.webmanifest,.woff,.woff2` | Static assets from `web/`, path-traversal-guarded |

---

## Configuration (environment variables)

| Var | Default | Purpose |
|---|---|---|
| `KIROS_HOST` | `127.0.0.1` | Bind host |
| `KIROS_PORT` | `8765` | Bind port |
| `KIROS_DATA` | `./data` | Data dir (holds `kiros.db` + `users/<uid>/`) |
| `KIROS_DB` | `$KIROS_DATA/kiros.db` | SQLite path override |
| `KIROS_DEV` | off | Drop `Secure` cookie + expose reset links (localhost only) |
| `KIROS_RATE_MAX` | `8` | Auth/ingest rate-limit: max requests per window |
| `KIROS_RATE_WINDOW` | `300` | Auth/ingest rate-limit: window in seconds |
| `KIROS_BRAINDUMP` | off | Enable brain dump: `admin` (admins only) or `all` (every user) |
| `KIROS_BRAINDUMP_RATE_MAX` | `20` | Brain dump: sorts per user per hour |
| `KIROS_BRAINDUMP_GLOBAL_MAX` | `200` | Brain dump: sorts across all users per hour |
| `KIROS_NO_OPEN` | off | Don't auto-open a browser on start |

Brain dump also reads the server's Claude API key + model from the environment — see
[braindump.md](braindump.md).

---

## Quick examples

```bash
# Log in, capturing cookies
curl -sc jar.txt https://kairos.solay.cloud/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"me@example.com","password":"…"}'

# Authenticated read (cookie only, no CSRF needed for GET)
curl -sb jar.txt https://kairos.solay.cloud/api/board

# Authenticated write (needs the CSRF header from the kiros_csrf cookie)
CSRF=$(grep kiros_csrf jar.txt | awk '{print $NF}')
curl -sb jar.txt https://kairos.solay.cloud/api/capture \
  -H 'Content-Type: application/json' -H "X-Kiros-CSRF: $CSRF" \
  -d '{"text":"Buy milk"}'

# Machine ingest (bearer token, CSRF-exempt)
curl -s https://kairos.solay.cloud/api/ingest/tasks \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{"meeting_id":"mtg-1","tasks":[{"idx":0,"title":"Follow up with client"}]}'
```
