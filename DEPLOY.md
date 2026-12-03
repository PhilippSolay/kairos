# Deploying Kiros (multi-user) — kairos.solay.cloud

Kiros is a stdlib-only Python app (no build step). It runs in one small container behind
your Traefik proxy. **Multi-user:** every user signs up / logs in (cookie sessions, CSRF,
scrypt-hashed passwords) — there is **no HTTP Basic Auth**. Identity lives in
`data/kiros.db`; each user's board + sidecars live in `data/users/<uid>/`.

```
internet ──TLS──▶ Traefik (kairos.solay.cloud) ──http──▶ kairos:8765
                                                          └── cookie-session login
```

## Data layout (inside the `./data` volume)
| Path | What |
|------|------|
| `kiros.db` | users, sessions, password-reset tokens (SQLite) |
| `users/<uid>/KIROS.md` | that user's board |
| `users/<uid>/{descriptions.json,completions.jsonl,prefs.json}` | notes, history, UI prefs |
| `users/<uid>/icons/` | uploaded company icons |

## One-time migration: existing single-user prod → multi-user

The current container serves one board from `data/KIROS.md`. The migration creates
`kiros.db`, an **admin** account, and moves that board into `users/<uid>/`. It's idempotent
and reversible (you keep a backup). Run it on the VPS, where `docker-compose.yml` lives:

```bash
cd ~/kiros            # wherever the kairos compose + data/ live

# 1. BACK UP the data volume — your safety net.
cp -a data "data.bak-$(date +%Y%m%d-%H%M%S)"

# 2. Get the multi-user code (branch feat/multi-user).
git fetch origin && git checkout feat/multi-user && git pull
#    (no git checkout here? rsync the repo from your Mac, excluding data/ and .env)

# 3. Build the multi-user image.
docker compose build

# 4. Convert ./data in place. Admin email defaults to philipp.solay@gmail.com;
#    admin PASSWORD = your existing .env KIROS_AUTH_PASS (compose passes .env in).
docker compose run --rm -e SOURCE_DATA=/data kairos python3 migrate_to_multiuser.py
#    -> "created admin philipp.solay@gmail.com (<uid>) ... moved KIROS.md -> users/<uid>/KIROS.md"

# 5. Swap the running container to the multi-user image.
docker compose up -d

# 6. Watch it come up.
docker compose logs -f kairos        # "serving on 0.0.0.0:8765"
```

## Verify
```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8765/login   # 200 (login page)
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8765/        # 303 -> /login
```
Then open **https://kairos.solay.cloud** → you should see the **login page** (not a
Basic-Auth popup). Sign in as `philipp.solay@gmail.com` with your `KIROS_AUTH_PASS`. Your
full board + Stats history are there. Friends can now self-serve **Sign up** (the first
account — yours — is already the admin).

## Rollback (back to single-user)
```bash
cd ~/kiros
docker compose down
rm -rf data && mv data.bak-<stamp> data      # restore the pre-migration board
git checkout main && docker compose up -d --build
```

## Notes / gotchas
- **Never set `KIROS_DEV`** in `.env` or compose on prod — it drops the Secure cookie flag.
- `.env`'s `KIROS_AUTH_USER`/`KIROS_AUTH_PASS` are **legacy**: only the migration reads
  `KIROS_AUTH_PASS` (as the new admin password). The running app ignores them.
- Traefik routing, the `proxy` network, the cert resolver, and port **8765** are unchanged —
  no proxy or DNS edits needed.
- The `/u/<token>/kiros.ics` calendar feed is now **per-user, token-based** (no creds in the
  URL). Grab the new feed URL from the app after signing in.
- Zero-risk alternative: deploy a second container on a test host (e.g. a `kairos2.solay.cloud`
  Traefik router) against a **copy** of `data/`, verify, then cut `kairos.solay.cloud` over.

## SolWhisper task ingest (bearer API)

SolWhisper POSTs meeting action-items straight into your **inbox** via a per-user bearer
token. The token is **hashed at rest** (sha256, like sessions) and shown **once** on
creation — copy it then; if you lose it, regenerate (the old one dies instantly).

**Mint / revoke (in the app):** Settings (⚙) → **Profile → API access** → *Generate token*.
`/api/me` exposes only `hasApiToken` — the raw token is never returned again.

**Endpoints** (auth by `Authorization: Bearer <token>` alone — no cookie/CSRF):
| Method · path | Purpose |
|---|---|
| `POST /api/ingest/tasks` | File tasks into the inbox. Idempotent by `url` (`solwhisper:<meeting_id>:<idx>`); re-POSTing a meeting skips tasks already on the board. Max **50** tasks/call, body ≤ **1 MiB**, rate-limited per token. |
| `GET /api/ingest/fronts` | Live taxonomy (`companies` + `fronts[]`) to enrich the extraction prompt and show "connected · N companies". |

Smoke-test from the VPS (replace `$TOK`):
```bash
TOK=<token from the app>
# taxonomy read
curl -s -H "Authorization: Bearer $TOK" http://127.0.0.1:8765/api/ingest/fronts
# file one task
curl -s -X POST http://127.0.0.1:8765/api/ingest/tasks \
  -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" \
  -d '{"meeting_id":"demo1","tasks":[{"idx":0,"title":"Send revised quote",
       "company":"Acme Studio","category":"Sales","project":"Bluebird","est":"30m"}]}'
# -> {"ok":true,"created":1,"skipped":0,"results":[{"idx":0,"status":"created","front":"AS-SALE",...}]}
```

**TLS note:** TLS terminates at **Traefik**; requests reach the app as plain `http`, so the
app does **not** (and must not) enforce HTTPS in-process — HTTPS is the proxy's job. Always
hand SolWhisper the public `https://kairos.solay.cloud` base URL; the bearer token must only
ever travel over the TLS leg. The rate limiter keys on the **last** `X-Forwarded-For` entry —
the one Traefik writes (the address that connected to it). It never trusts entries a client
sent, so it relies on the app being reachable only through Traefik (no published port).
When that address is one of Cloudflare's (`CLOUDFLARE_NETS` in `kiros_web.py`), the visitor is
taken from `CF-Connecting-IP` instead — refresh that list if Cloudflare changes its ranges.

**Ingest never mutates the taxonomy.** An unmatched company/category does not create a
company or front — the task lands in the inbox with the project preserved as its `group`,
for weekly triage. (Extractor-supplied importance/urgency are validated but currently
ignored so tasks inherit their front; flip `TRUST_INGEST_PRIORITY` in `kiros_web.py` to
trust them.)

## Updating later
```bash
cd ~/kiros && git pull && docker compose up -d --build
```

## Backups
Back up the whole `data/` dir (`kiros.db` + `users/`). The container and image are disposable.

## Brain dump (optional — dictate → Claude → Inbox tasks)

Off by default. It is the one feature that calls an outside service and costs money per use
(~1¢ per dump on the default model), so it is opt-in per deploy. Full contract, security notes
and the plan review: [`docs/braindump.md`](docs/braindump.md).

Enable it by adding to the `.env` next to `docker-compose.yml`, then `docker compose up -d`
(the compose file already passes `.env` through — no compose change needed):

```
KIROS_BRAINDUMP=admin            # admin = admin accounts only · all = every account (signup is open!)
ANTHROPIC_API_KEY=sk-ant-...
```

| Var | Default | Meaning |
|-----|---------|---------|
| `KIROS_BRAINDUMP` | *(off)* | `admin` / `all`; anything else keeps it off (endpoints 404, no button). `all` means anyone who signs up — and signup is open |
| `ANTHROPIC_API_KEY` | — | the server's key — never logged, never sent to the browser. Must be an Anthropic key (`sk-ant-…`); anything else is treated as missing and never sent |
| `KIROS_BRAINDUMP_MODEL` | `claude-sonnet-5-5` | `claude-haiku-5-5` is ~20× cheaper |
| `KIROS_BRAINDUMP_RATE_MAX` | `20` | sorts per user per hour |
| `KIROS_BRAINDUMP_GLOBAL_MAX` | `200` | sorts per hour across all non-admin users — what strangers can spend in `all` mode (admins: own quota only) |

Whatever the mode, give the key its own workspace in the Claude Console with a spend limit:
the caps above bound the bill (a sort is ~1¢, at most ~15¢), the workspace limit is the hard stop.

Check: the container log prints `Brain dump: admin (model …)` on boot (or a warning if the key
is missing); `/api/me` returns `"braindump": true`; a mic button sits above the **+**.

The test suites run against a local stub, not the real API. The live smoke passed on 2026-12-02;
run it again with the deploy's key, and after changing the model (one request, ~1¢):

```bash
printf 'Anthropic API key (hidden): ' && read -rs ANTHROPIC_API_KEY && echo && ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" python3 braindump_smoke.py; unset ANTHROPIC_API_KEY
```

**Packaging note:** the Dockerfile copies Python modules by name. `braindump.py` is listed; any
future module `kiros_web.py` imports must be added too — `test_packaging.py` fails CI if not.
