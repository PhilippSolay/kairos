# PLAN — Offline support + sync

**Status (2026-06-23):** **Phase 0 SHIPPED to prod** (offline READ — commit `3677b7e`). **Phase 1 BUILT + verified locally** (offline WRITES — outbox + optimistic apply + replay), not yet deployed. **Phase 2 (font self-host) skipped as redundant** — the SW already runtime-caches the serif, so it survives offline after the first online load (which always happens).
**Update (2026-12-02):** the cache + outbox are now **per account** and wiped on sign-out — see §10 (branch `worktree-offline-per-account`, not yet on `main`).
**Decisions locked (Philipp):** offline scope = **Everything** (capture, complete, edit, move, *and* drag-reorder); conflict policy = **silent last-write-wins** (offline change wins, no prompt); rollout = **Phase 0 first**; offline scores = **frozen until resync** (no JS scoring port).

**Phase 1 verification (local, port 8766):** offline (fetch forced to fail) → completed a task + captured + edited another; all three applied optimistically (chip "Offline · 3", board re-rendered from the mutated snapshot); reconnect → outbox drained → server board confirmed: completed task now `[x]` in Done, edit persisted with the new title (no duplicate, fields preserved), both captures landed as Inbox intake lines. Outbox empty, chip back to synced. Pure logic (applyOp + raw-chain threading incl. chained-edit and edit-then-complete) covered by `web/offline.test.js` (13 node:test cases); both suites in CI (113 Python + 13 JS).

**Phase 0 verification (local, port 8766):** SW registered + activated + controlling; shell cache `kiros-shell-<md5>` holds all 9 versioned assets + the runtime-cached serif font; GETs (`/api/board`, `/api/tasks`, `/api/me`, `/api/prefs`) snapshotted to IndexedDB; with `fetch` forced to fail, Board + Today re-render from cache (7 cards) and a tappable multi-state status chip (● Offline + ⟳) shows; tapping it (or the browser's `online` event) probes, refreshes the screen, and hides it. `/sw.js` token-injection unit-tested (`test_offline_sw.py`); 113 tests green; no console errors.

---

## 1. Goal

Let Philipp keep working when offline — on the iOS home-screen PWA especially — then sync automatically when back online. "Out of sync" (a task changed on another device while offline) resolves silently in favour of the offline edit.

## 2. Why this stays small (guardrail check)

Real-demand-driven (he hits actual offline moments) → passes the [[kiros-project]] anti-expansion guardrail. We keep it minimal by **not** building the things that make offline hard *in general* but are unneeded *here*:

- **No CRDTs / Yjs / Automerge / Replicache / ElectricSQL / PouchDB.** Those solve *multi-writer collaborative* editing. Kiros is **single-writer-per-account** — last-write-wins is correct and trivial.
- **No dependence on Background Sync API.** It's Chromium-only; iOS Safari doesn't support it. We drain the queue on the `online` event + app foreground. (Background Sync added later only as optional enhancement on Android/desktop.)
- **No new runtime dependencies.** Hand-rolled Service Worker + a ~100-line IndexedDB wrapper. Honors the zero-dep ethos.
- **No stable task IDs in `KIROS.md`.** Keeps the board file clean (his repeated preference — custom-sort deliberately avoided an `order:` field). Cost: cross-device same-task conflicts resolve by *fingerprint* match, not ID (see §6, accepted edge).
- **Server is ~unchanged.** The hard half already shipped: line-level optimistic concurrency (`originalRaw` → `409 {stale}`), tested in `test_conflict.py`.

## 3. What we already have (leverage)

- **Single network choke-point:** every write goes through `api()` at `web/app.js:19`. Outbox interception lives there.
- **OCC conflict primitive:** `_task_save` / `_complete` in `kiros_web.py` reject a stale `originalRaw` with `409 {ok:false,stale}`. That *is* the out-of-sync detector.
- **PWA meta tags already present** (`web/index.html:9-15`) — only missing manifest + service worker.
- **Public static serving + cache-bust:** `_serve_static` serves `.js`/`.webmanifest` publicly; `_serve_web_html` rewrites shell refs to `?v=<md5>` (`kiros_web.py:862`). We reuse both.

## 4. Architecture (3 layers)

```
WRITE (offline)   api() intercepts ─┬─> IndexedDB outbox (durable, ordered)
                                    └─> mutate in-memory task + re-render   (optimistic UI)
READ  (offline)   load() fetch fails ──> render from cached board snapshot + "offline" pill
RECONNECT         online event / app foreground / startup ──> drainOutbox()
                     replay each op in order via real api()
                     success → thread echoed `raw` forward to later ops on same task
                     409/stale → silent LWW: re-fetch, fingerprint-match, re-issue (offline wins)
                     then re-fetch board to reconcile
```

- **Service Worker** (`web/sw.js`): caches the **app shell only** (HTML/CSS/JS/icons/font). Deliberately *bypasses `/api/`* — data offline is handled in app.js where it's testable. Keeps the SW dumb (~60 lines).
- **app.js**: board snapshot cache, outbox enqueue, optimistic in-memory updates, replay engine, offline/syncing indicator.
- **server**: serve `sw.js` + `manifest.webmanifest`, inject SW version. No logic/data change.

### The threading trick (why no porting, no stable IDs needed)

`originalRaw` is the OCC token. Offline edits chain (edit A: raw0→raw1, edit B: raw1→raw2), but **offline we never compute raw** — cards render from *fields*, not the raw line. Instead we assign each in-memory task a session id `_cid` and key outbox ops by it. At **replay time (online)** the server echoes the new `raw` on each save (`{ok:true, raw}`); before sending a later op for the same `_cid`, we patch its `originalRaw`/`raw` to that echoed value. Chains rebuild from server truth — no client-side line serialization, no `id:` meta field.

**Worked example** (offline: rename task, then complete it):
1. Enqueue `save{_cid:7, fields, originalRaw: raw0}`; enqueue `complete{_cid:7, raw: raw0}`. Update task in memory; re-render.
2. Reconnect. Replay `save` → server `replace_line(raw0)` → echoes `raw1`. Record `_cid:7 → raw1`.
3. Replay `complete` → patch its `raw` from `raw0` to `raw1` → server `remove_line(raw1)` succeeds. Done.

**Reorder** (`/api/reorder {lane, order:[raws]}`) threads the same way: store `order` as `_cid`s; at replay, map each `_cid` → its latest echoed raw → send. If the server lane changed underneath (permutation refused), re-fetch + re-issue best-effort (order is the least-critical field to preserve).

## 5. Phases

### Phase 0 — PWA shell + offline READ (ship first, standalone value)
- `web/manifest.webmanifest` (name/short_name, icons reuse `logo.png`+`apple-touch-icon.png`, `theme_color #1A1815`, `display: standalone`, `start_url: /`).
- `web/sw.js`: install→precache shell; activate→drop old caches + `clients.claim`; fetch→cache-first for shell (serve cached `index.html` for offline navigations), runtime cache-first for the Google font, **pass through `/api/`**.
- `web/index.html`: `<link rel="manifest">` + SW registration (in the existing inline boot script).
- `kiros_web.py`: serve `/sw.js` + `/manifest.webmanifest`; **`_serve_sw`** injects the combined shell md5 as `SW_VERSION` so the SW bytes change every deploy → browser auto-reinstalls → fresh precache (reuses the existing md5 mechanism; resolves the Cloudflare stale-asset trap noted in [[kiros-project]]).
- `web/offline.js` (new, small): IndexedDB wrapper. On board load, cache `/api/board` + `/api/tasks` JSON; if the fetch throws (offline), render from cache.
- **Header status chip** (`#net-pill`, a `<button>`): one multi-state element, `data-state` ∈ `synced` (hidden — no noise) · `offline` (amber, tap = retry/refresh) · `syncing` (spinner) · `pending` ("N to sync", coral). Phase 0 wires `synced`/`offline` + tap-to-retry; `syncing`/`pending` are styled-but-dormant so Phase 1 just lights them up (no redesign). Rationale: "sync" implies pushing queued writes, which don't exist until Phase 1 — so in Phase 0 the control is honestly a *retry*; same button, richer job later.
- **Outcome:** open the installed app offline → see your board. No writes yet. Low risk. Shippable alone.

### Phase 1 — Offline WRITES + outbox + replay (incl. reorder)
- `web/offline.js`: add `outbox` store; `enqueue()`, `drain()`, `_cid` threading, fingerprint-match LWW resolver.
- Wrap `api()`: POST while `!navigator.onLine` or on network error → enqueue + optimistic in-memory update + return synthetic `{ok:true, offline:true}`. (Callers already re-render.)
- Optimistic updates per action (field-level only — no markdown logic): `complete` (set `done`/lane), `task/save` (apply editor fields / new lane), `capture` (push new inbox task w/ `_cid`), `reorder` (reorder in-memory array), `updateTaskImpUrg`.
- Replay engine: FIFO drain on `online` + `visibilitychange→visible` + startup; serialize (no concurrent drains); thread echoed raws; on `409` do silent-LWW re-issue; on `401` pause + redirect `/login`, resume after re-auth (outbox persists); reconcile with a board re-fetch after drain.
- Header status chip: light up the `syncing` (spinner during drain) and `pending` ("N to sync", tap to flush) states already scaffolded in Phase 0; the tap handler gains the outbox-flush job on top of retry.
- `navigator.storage.persist()` on first write to resist iOS IndexedDB eviction.

### Phase 2 — polish
- Self-host the Cormorant font (true-offline serif; currently external → falls back offline).
- Optional Background Sync registration as enhancement (Android/desktop only).

## 6. Known limitations (accepted for v1, documented)

1. **Scores/day-plan freeze offline.** Priority is computed server-side (`kiros.py`); offline edits don't re-rank until resync. Porting scoring to JS = big + DRY violation → **out of scope**. Offline = execute/triage with last-synced order; reconnect re-ranks.
2. **Cross-device same-task conflict = fingerprint match.** With no stable IDs, a replay `409` resolves by matching `title+section+project`. Collision needs two tasks identical on all three — rare on a personal board. Worst case: a near-duplicate line, recoverable from board backups (commit `e50db9b`). If this ever bites, the fix is opt-in `id:` meta (deferred).
3. **Lost-response retry** (server applied the op but the response dropped): retry sees `409` → LWW re-issues identical content → no-op. Harmless.
4. **Offline capture shows as a board card, lands as intake.** `/api/capture` stores a raw `- text` intake line (not a parsed task), so the optimistic snapshot shows the capture as an Inbox card, but after sync+reconcile it appears in the Manage → Intake refine area instead. No data loss — the capture persists; only its location shifts after sync. Minor; matching it offline would mean modelling the intake collection too.

## 7. Files

| File | Change |
|------|--------|
| `web/manifest.webmanifest` | **new** |
| `web/sw.js` | **new** — shell cache, version-injected |
| `web/offline.js` | **new** — IndexedDB snapshot + outbox + replay + LWW |
| `web/offline.test.mjs` | **new** — `node:test` (zero-dep) unit tests for threading/LWW/collapse |
| `web/index.html` | manifest link + SW register + load `offline.js` |
| `web/app.js` | wrap `api()`, `_cid` assignment, optimistic updates, indicator, drain triggers |
| `web/styles.css` | offline/syncing pill |
| `kiros_web.py` | serve `/sw.js`+`/manifest.webmanifest`, `_serve_sw` version inject (no logic/data change) |
| `test_replay.py` | **new** — Python integration: sequential replay + concurrent-edit → 409 path |

## 8. Testing

- **Phase 0 (shipped):** `test_offline_sw.py` (Python, fits the existing suite) covers `/sw.js` version injection; offline read path verified manually via the preview with `fetch` forced to fail. Phase 0's `offline.js` is pure IndexedDB I/O (no logic worth a fake-indexeddb dep) so it gets no JS unit test — the JS test arrives in Phase 1 where the logic (threading/LWW) is pure and worth it.
- **Phase 1 — pure JS logic** (outbox threading, LWW resolver, op collapse) → `node:test` (built into Node, zero-dep) → 80%+ on `offline.js` logic.
- **Server replay** → `test_replay.py` drives endpoints in sequence (existing `test_conflict.py` already covers raw OCC).
- **Manual offline E2E** → preview/`/browse` daemon with network toggled: load offline, queue writes, reconnect, verify drain + reconcile. (Avoids adding Playwright as a dep.)

## 9. Deploy notes

- SW version = combined shell md5 → every `git push` (auto-deploy via cron-pull, [[kiros-multiuser-plan]]) ships a new SW → clients reinstall → fresh shell. No manual cache purge.
- First load after deploy: SW updates in background, takes control next navigation (`clients.claim`). Aligns with the existing `?v=<md5>` busting — they don't fight (SW matches shell with `ignoreSearch`).

## 10. Per-account storage (2026-12-02)

**Why:** Phases 0–1 predate open signup. One IndexedDB database (`kiros`) held everything, keyed by API path only, and sign-out cleared nothing. Reproduced in a browser before the fix: (1) with account B signed in and the server unreachable, B was shown A's cached board; (2) a task A queued offline was created on B's board when B signed in after A's session had expired.

**Now** (`web/offline.js`; wired from `api()`, the Log out handler and `profPost` in `web/app.js` — no server change):

- **One database per account:** `kiros-acct-<first 24 hex of SHA-256(email)>`. The address itself is in no database name or localStorage key. The stores are unchanged (`snapshots` by path, `outbox`).
- **A page touches a database only while three things agree:** the browser still holds the login session the page was loaded under (the `kiros_csrf` cookie — new on every login, cleared with the session cookie), a *fresh* `/api/me` has named that session's account (`identify`), and it has not been signed out (`forget`). `localStorage["kiros.offline.who"]` keeps the account key + a hash of the session token, so an offline cold start in the same session still finds its data. No known account → nothing is read, cached, queued or replayed; an offline write then fails visibly instead of queueing.
- **Replay** sends the page's own session token as `X-Kiros-CSRF`: if the cookies were swapped mid-drain, the server's double-submit check refuses the write.
- **Log out and deactivation wipe** the account's database on this device (stores emptied, then the database deleted) and mark that login session signed-out for every tab. Writes still un-synced at that moment are discarded with it. A wipe cut short (page closed, IndexedDB stuck > 4 s) is finished on the next load. Only the session's own account is wiped — Log out in a tab whose session has since been replaced wipes nothing.
- **An expired session (401 → `/login`) wipes nothing.** The same person signing back in gets the cache back and the queued writes replayed on the first load; someone else signing in or out in between does not touch them.
- **Upgrade:** the old shared `kiros` database is deleted on the first load of this build — its cache and queue have no owner, so nobody may inherit them. Writes queued under the old build and not yet synced when this build first loads are lost — e.g. queued offline in an old page and the app reopened before reconnecting.
- Needs WebCrypto, i.e. a secure context (https / localhost) — as the service worker does; elsewhere nothing is stored.

**Accepted edges:** an account that never signs out leaves its data on the device (readable with browser dev tools; never through the app by another account) — there is no expiry sweep; a tab left open while someone else signs in keeps *displaying* its old page until reloaded (its offline layer is inert from then on); Log out while offline wipes the device but cannot end the server session.

**Tests:** `web/offline.test.js` runs the real module against an in-memory IndexedDB / localStorage / cookie jar and a CSRF-checking fake server (27 cases: isolation both ways, no cross-account replay, sign-out + deactivation wipe, expired session keeps + replays, stale tab, legacy drop, no address in names, a stuck IndexedDB). Checked in a browser with the two `dev_seed.py` accounts.

**Deploy note:** the first page load that runs this build (the second load after the deploy — the first still runs the old cached shell) drops the old cache, and nothing is cached again until `/api/me` has answered once. Open the app online once after deploying before relying on it offline.
