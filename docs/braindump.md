# Brain dump — dictate → AI-sorted Inbox tasks

**Status:** built 2026-12-02 · **not deployed** (flag off by default) · **Owner:** Philipp
**Verified against the real Claude API on 2026-12-02** (live smoke test below: request accepted,
answer parsed, all expectations met). The test suites themselves run against a local fake —
re-run the smoke test after changing the model or the request shape.

**Scope**

| Piece | File |
|-------|------|
| Claude-facing engine (prompt, request, validation, HTTP client, retry/time budget) — no file I/O | `braindump.py` |
| Flag, three routes, the shared Inbox writer, the per-user slot + quota | `kiros_web.py` |
| Batch insert + atomic file replace used by the writer | `kiros.py` (`add_task_lines`, `write_atomic`) |
| Quota semantics for the limiter | `auth.py` (`RateLimiter.allow(count_denied=…)`, `.refund()`) |
| Modal (state machine + pure helpers), markup, styles, `B` shortcut | `web/braindump.js`, `web/index.html`, `web/styles.css`, `web/shortcuts.js`, 3 hooks in `web/app.js` |
| Tests | `test_braindump.py` (engine) · `test_braindump_web.py` (web layer, in-process) · `test_braindump_http.py` (end to end vs a fake Claude) · `test_packaging.py` · `web/braindump.test.js` · `web/braindump.ui.test.js` |
| Live check (one real request) | `braindump_smoke.py` |

## What it does

Open the brain-dump box (mic button above the **+**, or press `B`), dictate or type everything
on your mind, hit **Sort into Inbox**. Claude turns the ramble into separate tasks, each with an
actionable title and the right **Company · Category · Project** from *your* taxonomy, and files
them in the **Inbox**. You see what was created, can open any of them in the normal editor, or
**Undo** the whole batch. Triage happens later, on the Board — never at capture time.

Dictation needs no code: the textarea takes the OS keyboard mic (iOS) or any system dictation
(macOS, SolWhisper).

## Plan review — what changed from the first plan, and why

| # | First plan | Refined | Why |
|---|------------|---------|-----|
| 1 | Review-before-write (preview + commit endpoints, editable proposal cards) | **File immediately → result sheet → Undo** | Categorising at capture is the freeze Kiros exists to prevent. Matches the ask ("adds them to the inbox") and the SolWhisper precedent (auto-file, inbox-only, priority suppressed). Fixing a wrong guess reuses the real editor instead of a second, bespoke edit UI. Undo is the safety valve. |
| 2 | Model returns free-text company/category, matched by `resolve_front` | Model must pick a **front code from an enum** of the user's real codes (or `?`) | Exact-match on free text silently drops near-misses ("Sales & Marketing" vs "Sales/Marketing"). A schema-enforced enum can only return a real code. |
| 3 | Taxonomy names only in the prompt | + up to 2 **example task titles per category** + existing **project names** | The model doesn't know what "Atmosa › Biz" means. Real examples are what make categorisation accurate, and exact project spellings stop near-duplicate projects. |
| 4 | Haiku, forced tool-use JSON | **Sonnet 5.5** (per "use sonnet"), `effort: low`, **structured outputs** (`output_config.format`), API version `2026-10-21` | Forced `tool_choice` is rejected (400) on current models; structured outputs is the supported way to get schema-valid JSON. ~1¢ per dump. One env var switches the model. |
| 5 | One global on/off flag | `KIROS_BRAINDUMP=admin\|all` + a per-user hourly quota + a shared hourly budget + one dump per user at a time | Kiros is multi-user, signup is open, and the API key is yours. `admin` = only you can spend it. `all` = **anyone who signs up** can — bounded by the shared budget, which admins are exempt from so strangers can't lock you out. |
| 6 | (unspecified) | Claude is called **outside** the per-user board lock; the write is one atomic batch, idempotent by a client `dump_id` | A slow upstream must never block your other tabs' saves; a retried request must never file a dump twice. |
| 7 | (missed) | `braindump.py` added to the **Dockerfile `COPY`** + `test_packaging.py` guards it | The image copies modules by name. A new module that isn't listed crash-loops prod on import. The test fails CI before the image is built. |
| 8 | `ANTHROPIC_BASE_URL` for the test stub | `KIROS_BRAINDUMP_BASE` | Dev shells (incl. Claude Code) export `ANTHROPIC_BASE_URL`; honouring it would send your key to whatever that points at. |
| 9 | Offline → "raw capture" fallback | **Draft kept on the device** + **Save as one task** | Raw captures only render in the hidden Manage view. A real Inbox task is visible on the Board and works offline through the existing outbox. Capture never fails. |
| 10 | (unspecified) | Redirects are never followed; refusal fallback opted in | A redirect would forward `x-api-key` to another host. Dev-flavoured dumps ("pentest staging", "build LLM reviews") can trip safety classifiers; server-side fallback retries those on another model in the same call. |

### Caught while building (each is now a test)

Found by the tests, the browser check, an independent code review and an independent security
review — not by the plan:

- **Inbox tasks were being used as category examples.** Freshly dumped tasks showed up as the
  "examples" for their category — a feedback loop where one misfiled task teaches the model to
  misfile the next. Examples now come from work you triaged yourself (Today / Next Up / Parked),
  then Done, then Inbox tasks you filed by hand. Tasks an AI filed (brain dump, SolWhisper)
  that are still in the Inbox are never examples.
- **`bd-` is the Board's id prefix.** The modal's button was first `#bd-sort` — the same id as
  the Board's sort dropdown — and wiped it out on load. No unit test saw it; the browser check
  did. The modal now uses `dump-`, and `test_packaging.py` fails on any duplicate id.
- **A lost response could become a duplicate.** On a phone the app is often suspended mid-sort:
  the server files the tasks, the response never arrives, the draft is still in the box — and
  sorting it again got a *new* id. The id is now kept on the device with the draft; on reopen
  the modal asks the server whether that dump landed (`/api/braindump/status`, free) and shows
  the result instead of an "unsent" draft. "Save as one task" asks first, too.
- **The whole exchange had no time limit.** Three attempts × 75 s could outlast the proxy's
  100 s — the browser then sees an error for a dump that landed. One 90 s budget now covers
  every attempt; a retry that can't finish in time isn't made.
- **A retry could pay Claude twice.** A second request for a dump still in flight ran a second
  sort. Now one dump per user runs at a time; the retry is told to wait and then replays.
- **The limiter could lock someone out for good.** A denied attempt was itself counted, so
  retrying "too soon" kept the hour full. The brain dump uses it as a quota: refusals don't count.
- **`^…$` let a trailing newline through** in `dump_id`, which then never matched its own tasks
  again (no replay, no undo). Now `fullmatch`.
- **The batch was atomic in logic, not on disk** — one board rewrite per task. It is now one
  write for the board and one for the notes; a failed write returns JSON and leaves nothing.
- **More than 40 tasks were silently trimmed.** Now reported ("split the dump") — never dropped.
- **`shortcuts.js` was never cache-busted** (pre-existing): no `?v=`, so Cloudflare could serve
  a stale copy for hours after a deploy. `test_offline_sw.py` now derives the script list from
  `index.html`, so a script can't be half-registered again.

From the security review:

- **The prompt had no size limit.** Only the dump was capped (6000 chars); company, category and
  project names went in at full length, and those fields accept up to 1 MiB each. One padded
  board turned a 1¢ sort into dollars — the hourly caps count sorts, not tokens. The board
  context is now bounded (names cut to 60 chars, at most 100 categories and 80 projects),
  which keeps the message under 60 000 chars; a longer one would be refused, not sent.
- **The shared budget could be used to lock the owner out.** Ten throwaway accounts could spend
  the all-users budget for the hour. Admins now draw only on their own quota, and being turned
  away by the shared budget no longer costs a user one of their own sorts.
- **A draft outlived the person who wrote it.** The draft and the retry id sat in the browser
  under one key for everybody: on a shared browser the next account found the previous
  person's dictation in the box. They are now kept per account and dropped on sign-out.
- **The privacy note said less than is sent.** It named the dump and category names; the request
  also carries company and project names and a few task titles. The note was corrected — and
  later removed altogether (2026-12-03, owner's call: a minimal modal).
- **One bad character could erase every note.** A lone surrogate (half an emoji from a bad
  paste) in any description truncated `descriptions.json` to zero bytes and then failed. Both
  the notes file and the board are now encoded first and swapped in atomically.
- **The data block could be closed from inside** (`</</dump>dump>` survived one pass of
  stripping), **a title starting with `(CODE)` slipped a made-up category past the enum**, **any
  year from 1 to 9999 was accepted as a due date** (9999-12-31 broke that user's calendar
  feed), and **one unrelated 400 could switch the refusal fallback off for everyone until
  restart.** All four fixed, each with a test.
- **Test files were served publicly** (`web/*.test.js` are copied with `web/`). No secrets in
  them, but they are not part of the app: `.dockerignore` keeps them out and
  `test_packaging.py` checks it.

## Flow

```
textarea ──POST /api/braindump {text, dump_id, today}──▶ kiros_web
   1. well-formed? (text is a non-empty string ≤ 6000 chars, dump_id is 8–32 hex)
   2. key configured?                                   → else 503, nothing counted
   3. replay: tasks tagged kiros:braindump:<dump_id>:* exist → return them (free)
   4. slot:  this user already has a dump at Claude     → 409 in_progress
   5. quota: over the hourly limit (per user, then the budget all non-admins share)
                                                        → 429 (the refusal is not counted)
   6. read board → categories + example titles + projects      (no lock held; bounded in size)
   7. braindump.extract_tasks → Claude /v1/messages             (no lock held, ≤ 90 s in total)
   8. board_guard(uid): re-read the board, one batch write to the Inbox
   9. respond with the tasks as they now exist on the board
```

## API contract

All three routes are cookie-session + CSRF (the normal `do_POST` gate). When the feature is off
for the caller they return **404**, exactly like an unknown route.

### `POST /api/braindump`

```json
{ "text": "ok so I need to send the revised quote to Bluebird by Friday, and …",
  "dump_id": "9f1c2ab47de05c31",     // 8–32 lowercase hex, client-generated idempotency key
  "today": "2026-12-02" }            // optional: the user's local date (resolves "Friday",
                                     // stamps `added`); ignored unless within a day of the server's
```

`200` — each task is the same object `/api/tasks` returns (so the client can render it and
open it in the editor as-is), plus `idx`, its position in the dump (stable across replays):

```json
{ "ok": true, "dump_id": "9f1c2ab47de05c31", "created": 2, "replayed": false,
  "tasks": [
    { "idx": 0, "title": "Send revised quote to Bluebird", "front": "AS-SALE",
      "company": "Acme Studio", "frontName": "Sales", "group": "Bluebird Café",
      "due": "2026-12-04", "est": "30m", "lane": "inbox", "description": "They pushed back on price.",
      "url": "kiros:braindump:9f1c2ab47de05c31:0",
      "raw": "- [ ] (AS-SALE) Send revised quote to Bluebird · est:30m · …" } ] }
```

- `tasks: []` with `created: 0` → nothing actionable was found (nothing written).
- A task the model couldn't place has `front: ""` — it still lands in the Inbox, uncategorised.
- Re-POSTing the same `dump_id` returns the tasks that still exist, with `replayed: true`.

Errors (`{"ok": false, "kind": "…", "error": "<user-safe message>"}`) — nothing is written on any of them:

| Status | kind | When |
|--------|------|------|
| 400 | `invalid` | text missing / not a string / empty, malformed `dump_id` |
| 413 | `too_long` | text over 6000 characters |
| 409 | `in_progress` | this user already has a dump being sorted — wait, then retry (it will replay) |
| 429 | `rate_limited` | over the per-user quota (default 20 sorts/hour) or the budget all non-admin users share (default 200/hour); refused attempts don't count |
| 422 | `refused` / `truncated` | Claude declined · the answer was cut off or held more than 40 tasks |
| 500 | `storage` | the board could not be written |
| 502 | `upstream` / `malformed` / `auth` | Claude rejected the request · unreadable answer · bad key, billing or model (see server log) |
| 503 | `unconfigured` / `busy` / `network` | no API key · Claude overloaded or rate-limited · unreachable or too slow |

### `POST /api/braindump/status`

`{ "dump_id": "…" }` → the same shape as above, with the tasks of that dump that exist
(`replayed: true`) or `tasks: []` (`replayed: false`). Never calls Claude, never counts against
the quota. This is how a client that lost a response finds out whether the dump landed.

### `POST /api/braindump/undo`

`{ "dump_id": "…" }` → `{ "ok": true, "removed": 2 }`. Removes that dump's tasks **only while
they are still open in the Inbox** — anything already moved, completed or deleted is left alone.

### `GET /api/me`

Gains `"braindump": true|false` — true only when the mode allows this user **and** a key is set.

## Configuration (server env — `/opt/kairos/.env` in prod)

| Var | Default | Meaning |
|-----|---------|---------|
| `KIROS_BRAINDUMP` | *(off)* | `admin` = admins only · `all` = every account, and **signup is open — so anyone on the internet** · anything else = off (a warning is logged for an unrecognised value) |
| `ANTHROPIC_API_KEY` | — | required when on; never logged, never sent to the browser. Must be an Anthropic key (`sk-ant-…`): anything else counts as not set — the button stays hidden, the boot log says why, and the value is never sent |
| `KIROS_BRAINDUMP_MODEL` | `claude-sonnet-5-5` | e.g. `claude-haiku-5-5` (~20× cheaper) or `claude-opus-5-5` |
| `KIROS_BRAINDUMP_RATE_MAX` | `20` | sorts per user per hour |
| `KIROS_BRAINDUMP_GLOBAL_MAX` | `200` | sorts per hour across all **non-admin** users together — what strangers can spend in `all` mode. Admins are outside it (own quota only), so it can't be used to lock you out |
| `KIROS_BRAINDUMP_BASE` | `https://api.anthropic.com` | test stub only; must be `https://`, or `http://` on loopback — anything else is refused |

**What it can cost.** A normal sort is about 1¢ on the default model. The most one sort can
cost is roughly 15¢ (message capped at 60 000 chars, answer at 8000 tokens, $2 / $10 per million
tokens). So in `all` mode the default caps bound deliberate abuse at very roughly $30 an hour —
bounded, not small. Use `admin` unless you trust everyone who can sign up, and set a **spend
limit on the key's workspace** in the Claude Console: that is the only hard ceiling, and it
holds whatever this code does.

## What the model is asked for

One request, structured output, no tools, no sampling params, thinking left adaptive at
`effort: low`. Per task: `title` (verb-first, ≤ ~70 chars, the dump's language), `front`
(enum of real codes, or `?`), `project` (an existing project's exact name, a clearly named new
one, or empty), `due` (only if stated; relative dates resolved against `today`), `est` (only if
stated), `importance` / `urgency` (1–5, **only if you said it** — "medium importance" → 3, "in the
coming days" → urgency 3; nothing stated → the task inherits its category's defaults), `note`
(details that didn't fit the title, and nothing the other fields already hold). The model never
*guesses* a priority; the SolWhisper ingest still ignores an extractor's priority
(`TRUST_INGEST_PRIORITY = False`).

A task about a listed project gets that project's exact name even when it was said loosely
("USV R5" → "USV - R5"), and the project settles the company. Every project on the board is
listed (up to 80) — first use in production showed a per-company cap of 12 dropping the very
project the dump named, on a board with one company and dozens of projects.

Reliability: one retry of a transient failure (overload, rate limit, dropped connection); the
refusal fallback is dropped — once, remembered for the process, and logged — if the API rejects
it; all inside one 90-second budget.

## Security notes

- Tenant isolation is unchanged: uid comes only from the session; the prompt is built from that
  user's own board; tasks are written only to that user's board; a `dump_id` only ever matches
  tasks on the caller's own board.
- Model output is untrusted: it passes through `braindump.clean_task` and `prepare_ingest_task`
  (bounds, `_oneline`, `·` stripping), front codes are checked against the live board at write
  time, and the write never creates a company or category. A prompt-injected dump can at worst
  put odd tasks in your own Inbox.
- Sent to Anthropic's API: the dump text, company, category and project names, and up to two
  task titles per category as examples. The modal no longer says so (removed 2026-12-03 at the
  owner's request) — this document is where it is stated. In `all` mode that is other users'
  data going out under your API account.
- Cost is bounded per request (dump ≤ 6000 chars, the message built from it and the board
  ≤ 60 000 chars, `max_tokens` 8000, ≤ 3 attempts in 90 s), per user (one at a time, hourly quota) and across non-admin
  users (a shared hourly budget). A user over their own quota cannot eat into the shared
  budget; a user turned away by the shared budget is not charged one of their own; admins are
  outside the shared budget. See "What it can cost" above — the workspace spend limit is the
  hard ceiling.
- Model text is made safe to write before it touches the board: characters that cannot be
  encoded (a lone surrogate) are dropped, and both files are encoded first and then swapped in
  atomically (temp file + rename) — a bad character, a full disk or a crash leaves the old
  board and notes whole.
- On the device, the draft and the retry id are kept per account (the key carries a short hash
  of the address, not the address) and every brain-dump key is removed on sign-out and on
  account deactivation. An expired session keeps them: the same person signing back in gets
  their text back, anyone else gets an empty box.
- The key is only ever sent to `https://` (or loopback `http://`), in a header; redirects are
  not followed; `ANTHROPIC_BASE_URL` is ignored.
- Only an Anthropic key is ever sent to Anthropic. A value in `ANTHROPIC_API_KEY` that does not
  start with `sk-ant-` is somebody else's secret (an OpenAI key from the clipboard, say), and a
  header to `api.anthropic.com` would disclose it — so it is refused before any request is
  built (`braindump.key_problem`). Another host set via `KIROS_BRAINDUMP_BASE` (the test stub)
  may use its own key format.
- The server log gets reasons only (`[braindump] busy: overloaded_error: …`) — never the key,
  never the dump text.

## The modal (`web/braindump.js`)

- **Open:** the mic button above the **+**, or `B`. Hidden on Matrix (like the **+**) and
  entirely absent when `/api/me` says the feature is off.
- **Compose → Sorting → Result.** `⌘/Ctrl + Enter` submits. Closing while it sorts is fine —
  the result arrives as a toast with Undo (bound to that dump).
- **Result:** what landed, each row opening that task in the normal editor. **Undo** removes
  the batch and puts your text back in the box; **Dump more** starts a fresh one.
- **The text is never lost.** It is saved on the device as you type and restored on reopen; on
  any failure (offline, Claude busy, declined) it stays in the box, the error stays visible
  across close/reopen, and **Save as one task** files it as a single Inbox task — through the
  offline outbox if need be.
- **…and never shown to someone else.** What is saved on the device is saved per account and
  removed when you sign out.
- **A lost response is recovered, not repeated** (see "Caught while building").
- Element ids and classes use the `dump-` prefix. (`bd-` belongs to the Board toolbar.)

## Deploy

1. Push to `main` (CI runs the brain-dump suites + `test_packaging` before building the image).
2. On the VPS add to `/opt/kairos/.env`, then `docker compose up -d`:
   ```
   KIROS_BRAINDUMP=admin
   ANTHROPIC_API_KEY=sk-ant-…
   ```
3. Verify: the container log prints `Brain dump: admin (model …)`; `/api/me` shows
   `"braindump": true`; the mic button appears above the **+**.
4. Give the key its own workspace in the Claude Console with a monthly spend limit.

## Live smoke test (one real request, ~1¢)

```bash
printf 'Anthropic API key (hidden): ' && read -rs ANTHROPIC_API_KEY && echo && ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" python3 braindump_smoke.py; unset ANTHROPIC_API_KEY
```

(The key is typed at a hidden prompt, so it stays out of the shell history.)

It sends one synthetic, dictation-shaped dump and reports what only the live API can settle:
that the request is accepted (API version, structured-output schema with its `?`/`""` enum
values, `effort`), whether the refusal-fallback beta is enabled for the organisation, token
usage and cost, and whether the model files things where a person would.

`FAIL  auth: authentication_error: invalid x-api-key` (HTTP 401) means the key itself was
refused, before the request was even looked at — it says nothing about the request format.
The script then adds one line on what is wrong with the key's shape (quotes around it, a
`NAME=` prefix, a sign-in token instead of an API key, cut off, …) without printing any of it.

A key that is not Anthropic's at all is not sent: the script prints `NOT SENT` and the same
kind of hint, and makes no request.

**2026-12-02:** the first live runs got exactly that 401 — the key entered belonged to
another provider, and it went out to Anthropic's API in the header (hence the guard above).
With an Anthropic key the run then passed: HTTP 200 in 2.7 s on `claude-sonnet-5-5`, the
refusal-fallback beta accepted, 1424 tokens in / 173 out (≈ $0.005), three tasks, and all seven
expectations met (category, existing project spelling, "by friday" → the date, "half an hour"
→ 30m).

## Not built (deliberately)

- In-app speech recognition (the OS already does it, more reliably).
- AI-sorting of items already in the Inbox, guessed priorities (a stated one is kept),
  auto-creating categories.
- Per-user API keys, or an allowlist of accounts (`all` is everyone who signs up; `admin` is
  the safe setting until one of the two exists).
- Honouring `retry-after` on a 429 (one short retry, then the user decides).
