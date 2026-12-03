// Unit tests for the offline layer.  Run:  node --test web/offline.test.js
//   1. the pure write logic (optimistic apply, raw-chain threading) — no IndexedDB/fetch;
//   2. per-account storage — the real offline.js against a browser profile in miniature
//      (in-memory IndexedDB, localStorage, cookie jar, a CSRF-checking server), bottom of file.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const nodeCrypto = require("node:crypto");
const off = require("./offline.js");

function fixture() {
  return {
    date: "2026-06-23",
    companies: ["Acme", "Personal"],
    lanes: ["inbox", "active", "today", "delegated", "parking"],
    fronts: [
      { code: "AC-DES", name: "Design", surface: "Acme", importance: 4, urgency: 3 },
      { code: "PR-HOME", name: "Home", surface: "Personal", importance: 2, urgency: 2 },
    ],
    tasks: [
      { title: "Logo", front: "AC-DES", frontName: "Design", company: "Acme", group: "Bluebird", lane: "active", done: false, importance: 5, urgency: 4, est: "2h", due: null, delegate: "", url: "", added: "2026-06-20", avoid: false, score: 10.3, raw: "- [ ] (AC-DES) Logo group:Bluebird imp:5" },
      { title: "Dishes", front: "PR-HOME", frontName: "Home", company: "Personal", group: "", lane: "inbox", done: false, est: "30m", score: 2, raw: "- [ ] (PR-HOME) Dishes est:30m" },
      { title: "Taxes", front: "PR-HOME", frontName: "Home", company: "Personal", group: "", lane: "active", done: false, est: "4h", score: 5, raw: "- [ ] (PR-HOME) Taxes est:4h" },
    ],
  };
}
const byTitle = (snap, t) => snap.tasks.find((x) => x.title === t);

test("complete marks the matching task done, leaves the snapshot immutable", () => {
  const snap = fixture();
  const { snap: out } = off.applyOp(snap, "/api/complete", { raw: "- [ ] (AC-DES) Logo group:Bluebird imp:5", done: true });
  assert.equal(byTitle(out, "Logo").done, true);
  assert.equal(byTitle(out, "Taxes").done, false);
  assert.equal(snap.tasks[0].done, false, "original snapshot must not mutate");
});

test("complete done:false un-completes", () => {
  const snap = fixture();
  snap.tasks[0].done = true;
  const { snap: out } = off.applyOp(snap, "/api/complete", { raw: snap.tasks[0].raw, done: false });
  assert.equal(byTitle(out, "Logo").done, false);
});

test("save edit updates fields in place and re-derives company/frontName from the front code", () => {
  const snap = fixture();
  const body = {
    originalRaw: "- [ ] (AC-DES) Logo group:Bluebird imp:5", lane: "active", moved: false,
    fields: { title: "Logo v2", front: "PR-HOME", group: "", importance: "3", urgency: "", est: "1h", energy: "", due: "2026-07-01", delegate: "", description: "", url: "", added: "2026-06-20", avoid: "" },
  };
  const { snap: out, createdRaw } = off.applyOp(snap, "/api/task/save", body);
  const t = byTitle(out, "Logo v2");
  assert.equal(createdRaw, null);
  assert.equal(t.front, "PR-HOME");
  assert.equal(t.company, "Personal", "company derived from the new front");
  assert.equal(t.frontName, "Home");
  assert.equal(t.importance, 3);
  assert.equal(t.urgency, null, "blank urgency → null");
  assert.equal(t.due, "2026-07-01");
  assert.equal(t.raw, body.originalRaw, "raw unchanged offline (threading fixes it on replay)");
});

test("save with a delegate routes to the delegated lane", () => {
  const snap = fixture();
  const body = { originalRaw: snap.tasks[2].raw, lane: "active", fields: { title: "Taxes", front: "PR-HOME", group: "", est: "4h", delegate: "Sam", importance: "", urgency: "", energy: "", due: "", description: "", url: "", added: "", avoid: "" } };
  const { snap: out } = off.applyOp(snap, "/api/task/save", body);
  assert.equal(byTitle(out, "Taxes").lane, "delegated");
  assert.equal(byTitle(out, "Taxes").delegate, "Sam");
});

test("save create (no originalRaw) appends a task with a pending placeholder raw", () => {
  const snap = fixture();
  const before = snap.tasks.length;
  const body = { lane: "active", fields: { title: "New thing", front: "AC-DES", group: "X", est: "1h", importance: "4", urgency: "2", energy: "", due: "", delegate: "", description: "", url: "", added: "", avoid: "" } };
  const { snap: out, createdRaw } = off.applyOp(snap, "/api/task/save", body);
  assert.equal(out.tasks.length, before + 1);
  assert.match(createdRaw, /^kiros:pending:/);
  const t = byTitle(out, "New thing");
  assert.equal(t.raw, createdRaw);
  assert.equal(t.company, "Acme");
  assert.equal(t.score, null, "no offline score → renders as ·");
});

test("capture appends an inbox task", () => {
  const snap = fixture();
  const { snap: out, createdRaw } = off.applyOp(snap, "/api/capture", { text: "Buy milk" });
  const t = byTitle(out, "Buy milk");
  assert.ok(t);
  assert.equal(t.lane, "inbox");
  assert.equal(t.raw, createdRaw);
});

test("delete removes the matching task", () => {
  const snap = fixture();
  const { snap: out } = off.applyOp(snap, "/api/task/delete", { raw: "- [ ] (PR-HOME) Dishes est:30m" });
  assert.equal(out.tasks.length, 2);
  assert.equal(byTitle(out, "Dishes"), undefined);
});

test("reorder permutes a lane's tasks to match the given order", () => {
  const snap = fixture();
  const body = { lane: "active", order: ["- [ ] (PR-HOME) Taxes est:4h", "- [ ] (AC-DES) Logo group:Bluebird imp:5"] };
  const { snap: out } = off.applyOp(snap, "/api/reorder", body);
  const active = out.tasks.filter((t) => t.lane === "active" && !t.done);
  assert.deepEqual(active.map((t) => t.title), ["Taxes", "Logo"]);
  assert.equal(out.tasks.find((t) => t.lane === "inbox").title, "Dishes", "other lanes untouched");
});

test("resolveChain follows a multi-hop raw chain", () => {
  assert.equal(off.resolveChain("a", { a: "b", b: "c" }), "c");
  assert.equal(off.resolveChain("x", {}), "x");
});

test("chained edits thread the server-echoed raw forward", () => {
  const rawMap = {};
  const op1 = { path: "/api/task/save", body: { originalRaw: "raw0", fields: { title: "T", front: "AC-DES" } } };
  const sent1 = off.threadBody(op1, rawMap);
  assert.equal(sent1.originalRaw, "raw0");
  off.recordEcho(op1, sent1, { ok: true, raw: "raw1" }, rawMap);

  const op2 = { path: "/api/task/save", body: { originalRaw: "raw0", fields: { title: "T2", front: "AC-DES" } } };
  const sent2 = off.threadBody(op2, rawMap);
  assert.equal(sent2.originalRaw, "raw1", "second edit targets the line the first edit produced");
  off.recordEcho(op2, sent2, { ok: true, raw: "raw2" }, rawMap);

  const op3 = { path: "/api/complete", body: { raw: "raw0", done: true } };
  const sent3 = off.threadBody(op3, rawMap);
  assert.equal(sent3.raw, "raw2", "completing the same task targets the latest line");
});

test("edit-then-complete: the complete threads onto the edited line", () => {
  const rawMap = {};
  const edit = { path: "/api/task/save", body: { originalRaw: "- [ ] (A) Old" } };
  const sentEdit = off.threadBody(edit, rawMap);
  off.recordEcho(edit, sentEdit, { ok: true, raw: "- [ ] (A) New" }, rawMap);
  const done = { path: "/api/complete", body: { raw: "- [ ] (A) Old", done: true } };
  assert.equal(off.threadBody(done, rawMap).raw, "- [ ] (A) New");
});

test("recordEcho flips the checkbox for a completed line so undo can thread", () => {
  const rawMap = {};
  off.recordEcho({ path: "/api/complete" }, { raw: "- [ ] (A) T", done: true }, { ok: true }, rawMap);
  assert.equal(rawMap["- [ ] (A) T"], "- [x] (A) T");
});

test("created task can be created then immediately edited (placeholder threads to the real raw)", () => {
  const rawMap = {};
  const create = { path: "/api/task/save", createdRaw: "kiros:pending:abc", body: { fields: { title: "N", front: "AC-DES" } } };
  const sentCreate = off.threadBody(create, rawMap);
  assert.equal(sentCreate.originalRaw, undefined);
  off.recordEcho(create, sentCreate, { ok: true, raw: "- [ ] (AC-DES) N" }, rawMap);
  const edit = { path: "/api/task/save", body: { originalRaw: "kiros:pending:abc", fields: { title: "N2", front: "AC-DES" } } };
  assert.equal(off.threadBody(edit, rawMap).originalRaw, "- [ ] (AC-DES) N");
});

// ===========================================================================
// Per-account storage: the cache and the write outbox belong to ONE account, so
// two accounts on one browser never see — or replay — each other's data.
//
// These run the real offline.js against a browser profile in miniature. A "page"
// is a fresh load of offline.js: its in-memory state dies with the page, the
// profile (IndexedDB, localStorage, cookies) survives — exactly what a reload, a
// second tab or the next person at the keyboard gets. The server, like
// kiros_web.py, knows the session by its HttpOnly cookie and refuses any POST
// whose X-Kiros-CSRF header is not that session's readable twin cookie.
// ===========================================================================
const sha256 = (s) => nodeCrypto.createHash("sha256").update(s).digest("hex");
const dbOf = (email) => "kiros-acct-" + sha256(email).slice(0, 24);   // the account's database: named by a hash, never the address
const LEGACY_DB = "kiros";                                            // what the pre-account build shared between everyone
const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(() => setImmediate(resolve))));
const ANA = "ana@example.com";
const BEN = "ben@example.com";

// Just enough IndexedDB for offline.js: several connections per database, async
// open/commit, versionchange on delete, and a delete that stays blocked while a
// connection refuses to close.
function fakeIndexedDB() {
  const dbs = new Map();                       // name → { version, stores: Map(name → { keyPath, seq, rows }), conns: Set }
  const disk = { stall: false };               // stall = IndexedDB stops answering: nothing opens, commits or deletes
  const soon = (fn) => setImmediate(() => { if (!disk.stall) fn(); });
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  const done = (result) => ({ result });       // a settled IDBRequest, as far as offline.js looks at one
  const storeApi = (s) => ({
    put(value, key) { s.rows.set(key, clone(value)); return done(key); },
    get(key) { return done(clone(s.rows.get(key))); },
    add(value) { const v = clone(value); v[s.keyPath] = ++s.seq; s.rows.set(v[s.keyPath], v); return done(v[s.keyPath]); },
    getAll() { return done([...s.rows.values()].map(clone)); },
    delete(key) { s.rows.delete(key); return done(undefined); },
    count() { return done(s.rows.size); },
    clear() { s.rows.clear(); return done(undefined); },
  });
  const record = (name) => {
    if (!dbs.has(name)) dbs.set(name, { version: 0, stores: new Map(), conns: new Set() });
    return dbs.get(name);
  };
  const connect = (name, rec) => {
    const db = {
      name, onversionchange: null,
      objectStoreNames: { contains: (n) => rec.stores.has(n) },
      createObjectStore(n, opts) { rec.stores.set(n, { keyPath: opts && opts.keyPath, seq: 0, rows: new Map() }); },
      transaction(storeName) {
        if (!rec.conns.has(db)) throw new Error("InvalidStateError: the database connection is closing");
        const tx = { oncomplete: null, onerror: null, onabort: null, objectStore: (n) => storeApi(rec.stores.get(n || storeName)) };
        soon(() => { if (tx.oncomplete) tx.oncomplete(); });
        return tx;
      },
      close() { rec.conns.delete(db); },
    };
    rec.conns.add(db);
    return db;
  };
  return Object.assign(disk, {
    open(name, version) {
      const req = { result: undefined, onupgradeneeded: null, onsuccess: null, onerror: null };
      soon(() => {
        const rec = record(name);
        req.result = connect(name, rec);
        const want = version || rec.version || 1;
        if (want > rec.version) { rec.version = want; if (req.onupgradeneeded) req.onupgradeneeded(); }
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
    deleteDatabase(name) {
      const req = { onsuccess: null, onerror: null, onblocked: null };
      soon(() => {
        const rec = dbs.get(name);
        if (rec) {
          [...rec.conns].forEach((db) => { if (db.onversionchange) db.onversionchange(); });
          if (rec.conns.size) { if (req.onblocked) req.onblocked(); return; }   // someone will not let go → stays pending
          dbs.delete(name);
        }
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
    // --- test-side access to "the disk" ---
    names: () => [...dbs.keys()],
    rows: (name, store) => { const rec = dbs.get(name); const s = rec && rec.stores.get(store); return s ? [...s.rows.values()] : []; },
    seed(name, stores) {                                   // a database some earlier build left behind
      const rec = record(name);
      rec.version = 2;
      Object.keys(stores).forEach((n) => rec.stores.set(n, { keyPath: "seq", seq: stores[n].length, rows: new Map(stores[n]) }));
    },
    hold(name) { connect(name, record(name)); },           // a connection that ignores versionchange and never closes
  });
}

// One browser profile + the server it talks to. Installed on globalThis, because
// that is where offline.js finds indexedDB / localStorage / document / fetch.
function useBrowser() {
  const local = new Map();
  const jar = { session: "", csrf: "" };       // kiros_session (HttpOnly) + kiros_csrf (readable): set and cleared together
  const sessions = new Map();                  // server side: session cookie → account
  const boards = new Map();                    // server side: account → titles written to its board
  const posts = [];
  const b = {
    idb: fakeIndexedDB(), local, jar, posts,
    attempts: 0,                               // POSTs that reached the server, refused ones included
    down: false,                               // true = the server is unreachable (offline)
    localBroken: false,                        // true = localStorage refuses writes (quota, blocked)
    onFetch: null,                             // hook: runs as a request leaves the page
    afterFetch: null,                          // hook: runs once the server has dealt with a request
    onCookieRead: null,                        // hook: runs whenever the page looks at document.cookie
    signIn(email) {                            // what a successful POST /api/auth/login leaves in the jar
      jar.session = nodeCrypto.randomUUID();
      jar.csrf = nodeCrypto.randomBytes(24).toString("base64url");
      sessions.set(jar.session, email);
    },
    expire() { sessions.delete(jar.session); },                                  // session over on the server; cookies linger
    signOut() { sessions.delete(jar.session); jar.session = ""; jar.csrf = ""; }, // POST /api/auth/logout clears both cookies
    board: (email) => boards.get(email) || [],
    fetch(path, opts) {
      opts = opts || {};
      if (b.onFetch) b.onFetch(path, opts);
      if (b.down) return Promise.reject(new TypeError("Failed to fetch"));
      const answer = b.serve(path, opts);
      if (b.afterFetch) b.afterFetch(path, opts);
      return Promise.resolve({ status: answer[0], ok: answer[0] < 400, json: () => Promise.resolve(answer[1]) });
    },
    serve(path, opts) {                        // kiros_web.py in a nutshell → [status, json]
      const isPost = (opts.method || "GET") !== "GET";
      if (isPost) b.attempts++;
      const user = sessions.get(jar.session);
      if (!user) return [401, { error: "auth required" }];
      if (!isPost) return [200, { tasks: b.board(user).map((title) => ({ title, front: "", group: "", raw: "- [ ] " + title })) }];
      if ((opts.headers || {})["X-Kiros-CSRF"] !== jar.csrf) return [403, { error: "bad csrf" }];
      const body = JSON.parse(opts.body);
      const title = body.text || (body.fields && body.fields.title) || "";
      posts.push({ path, user, title, csrf: opts.headers["X-Kiros-CSRF"] });
      if (title) boards.set(user, b.board(user).concat(title));
      return [200, { ok: true, raw: "- [ ] " + title }];
    },
  };
  const install = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  install("indexedDB", b.idb);
  install("localStorage", {
    getItem: (k) => (local.has(k) ? local.get(k) : null),
    setItem: (k, v) => { if (b.localBroken) throw new Error("QuotaExceededError"); local.set(k, String(v)); },
    removeItem: (k) => { local.delete(k); },
  });
  install("document", {
    get cookie() {
      if (b.onCookieRead) b.onCookieRead();
      return "kiros-theme=dark" + (jar.csrf ? "; kiros_csrf=" + jar.csrf : "");
    },
  });
  install("fetch", (path, opts) => b.fetch(path, opts));
  return b;
}

// Load the app's offline layer the way a page load does.
async function openPage() {
  delete require.cache[require.resolve("./offline.js")];
  const page = require("./offline.js");
  await page.start();
  return page;
}

// Go offline, queue one capture, come back online.
async function queueOffline(b, page, text) {
  b.down = true;
  const res = await page.queueWrite("/api/capture", { text });
  b.down = false;
  return res;
}

test("two accounts on one browser never read each other's snapshot", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();
  await page.identify(ANA);                                    // what api() does with a fresh /api/me
  await page.snapshotPut("/api/tasks", { tasks: [{ title: "Ana's task" }] });
  assert.deepEqual(await page.snapshotGet("/api/tasks"), { tasks: [{ title: "Ana's task" }] }, "sanity: Ana reads her own");

  b.expire(); b.signIn(BEN);                                   // Ana's session ended without a sign-out; Ben signs in
  page = await openPage();
  assert.equal(await page.snapshotGet("/api/tasks"), null, "until /api/me answers, the page is nobody: no snapshot at all");
  await page.identify(BEN);
  assert.equal(await page.snapshotGet("/api/tasks"), null, "Ben is never shown Ana's cached board");
  await page.snapshotPut("/api/tasks", { tasks: [{ title: "Ben's task" }] });

  b.expire(); b.signIn(ANA);
  page = await openPage();
  await page.identify(ANA);
  assert.deepEqual(await page.snapshotGet("/api/tasks"), { tasks: [{ title: "Ana's task" }] }, "and Ana gets hers back, not Ben's");
});

test("a write queued by one account is never replayed under another", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();
  await page.identify(ANA);
  const queued = await queueOffline(b, page, "Ana's private note");
  assert.equal(queued.offline, true);
  assert.equal(await page.countOps(), 1);

  b.expire(); b.signIn(BEN);                                   // Ana's session dies; Ben signs in and the app reconnects
  page = await openPage();
  await page.identify(BEN);
  assert.equal(await page.countOps(), 0, "Ben has nothing waiting");
  assert.equal((await page.drain()).drained, 0);
  assert.deepEqual(b.posts, [], "nothing of Ana's was sent under Ben's session");
  await queueOffline(b, page, "Ben's own note");
  assert.equal(await page.countOps(), 1, "Ben's queue holds Ben's write only");
  assert.deepEqual(await page.drain(), { drained: 1, remaining: 0, authFailed: false });
  assert.deepEqual(b.board(BEN), ["Ben's own note"]);

  b.expire(); b.signIn(ANA);                                   // Ana is back: only now is her write replayed — on her board
  page = await openPage();
  await page.identify(ANA);
  assert.equal(await page.countOps(), 1);
  assert.deepEqual(await page.drain(), { drained: 1, remaining: 0, authFailed: false });
  assert.deepEqual(b.board(ANA), ["Ana's private note"]);
  assert.deepEqual(b.board(BEN), ["Ben's own note"], "Ben's board never got it");
});

test("sign-out removes the account's offline data from the device", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();
  await page.identify(ANA);
  await page.snapshotPut("/api/tasks", fixture());
  await queueOffline(b, page, "not synced yet");
  assert.deepEqual(b.idb.names(), [dbOf(ANA)], "sanity: there was something to remove");

  await page.forget();                                         // what the Log out handler calls, before it ends the session
  assert.deepEqual(b.idb.names(), [], "no database left behind — cache and queued writes are gone");
  assert.ok(![...local(b)].join(" ").includes(sha256(ANA).slice(0, 24)), "and the device no longer names the account");
  b.signOut();

  b.signIn(ANA);                                               // even the same account starts from nothing
  page = await openPage();
  await page.identify(ANA);
  assert.equal(await page.snapshotGet("/api/tasks"), null);
  assert.equal(await page.countOps(), 0);
});

test("an expired session keeps the data: signing back in restores the cache and replays the queue", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();
  await page.identify(ANA);
  await page.snapshotPut("/api/tasks", fixture());
  await queueOffline(b, page, "written offline");

  b.expire();                                                  // the server forgets the session: api() gets a 401 → /login. No forget().
  page = await openPage();
  assert.deepEqual(await page.drain(), { drained: 0, remaining: 1, authFailed: true }, "401 → the write stays queued");
  assert.deepEqual(b.idb.names(), [dbOf(ANA)], "nothing was wiped");

  b.signIn(ANA);                                               // the same person signs back in — a NEW login session
  page = await openPage();
  assert.equal(await page.countOps(), 0, "untouched until /api/me says who this is");
  assert.equal(await page.identify(ANA), true, "newly confirmed → app.js knows to flush");
  const cached = await page.snapshotGet("/api/tasks");
  assert.ok(cached.tasks.some((t) => t.title === "written offline"), "her cache is still there, optimistic write included");
  assert.deepEqual(await page.drain(), { drained: 1, remaining: 0, authFailed: false });
  assert.deepEqual(b.board(ANA), ["written offline"]);
});

test("cookies that simply ran out are an expired session too: nothing is wiped, nothing is readable meanwhile", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();
  await page.identify(ANA);
  await queueOffline(b, page, "survives the gap");

  b.jar.session = ""; b.jar.csrf = "";                         // Max-Age elapsed: the browser dropped both cookies
  page = await openPage();
  assert.equal(await page.countOps(), 0, "no session → no account → nothing shown");
  assert.equal(await page.snapshotGet("/api/tasks"), null);
  assert.deepEqual(b.idb.names(), [dbOf(ANA)], "…but nothing was deleted");

  b.signIn(ANA);
  page = await openPage();
  await page.identify(ANA);
  assert.deepEqual(await page.drain(), { drained: 1, remaining: 0, authFailed: false });
  assert.deepEqual(b.board(ANA), ["survives the gap"]);
});

test("without a known account nothing is stored", async () => {
  const b = useBrowser();                                      // nobody signed in
  let page = await openPage();
  await page.snapshotPut("/api/tasks", fixture());
  assert.equal(await page.queueWrite("/api/capture", { text: "x" }), null, "no queue to put it in → the caller's write fails");
  assert.equal(await page.identify(ANA), false, "an answer with no session behind it proves nothing");
  assert.equal(await page.snapshotGet("/api/tasks"), null);
  assert.equal(await page.countOps(), 0);

  b.signIn(ANA);                                               // signed in, but /api/me has not answered yet
  page = await openPage();
  await page.snapshotPut("/api/tasks", fixture());
  assert.equal(await page.queueWrite("/api/capture", { text: "x" }), null);
  assert.equal(await page.snapshotGet("/api/tasks"), null);

  await settle();
  assert.deepEqual(b.idb.names(), [], "no database was ever created");
  assert.equal(b.local.size, 0, "and nothing in localStorage");
});

test("offline cold start: the same login session reopens its own data; a new one gets nothing until /api/me answers", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();
  assert.equal(await page.identify(ANA), true);
  await page.snapshotPut("/api/board", { today: ["Ana's task"] });

  b.down = true;                                               // the PWA is reopened with no network: same cookies, no /api/me
  page = await openPage();
  assert.deepEqual(await page.snapshotGet("/api/board"), { today: ["Ana's task"] });
  assert.equal((await page.queueWrite("/api/capture", { text: "offline again" })).offline, true);
  b.down = false;
  assert.equal(await page.identify(ANA), false, "already known in this session → nothing new to flush");

  b.expire(); b.signIn(BEN); b.down = true;                    // Ben signs in, and the network drops before the app has loaded
  page = await openPage();
  assert.equal(await page.snapshotGet("/api/board"), null, "Ben is not shown Ana's board");
  assert.equal(await page.countOps(), 0);
  assert.equal(await page.queueWrite("/api/capture", { text: "Ben's" }), null, "and Ben's write is not slipped into Ana's queue");
});

test("answers that land before /api/me are kept in memory, then stored once the account is known", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();                                 // first load after a login: the board can beat /api/me
  await page.snapshotPut("/api/board", { today: ["early"] });
  await settle();
  assert.deepEqual(b.idb.names(), [], "not on disk while nobody is confirmed");
  await page.identify(ANA);
  assert.deepEqual(await page.snapshotGet("/api/board"), { today: ["early"] });
  await page.snapshotPut("/api/board", { today: ["newer"] });  // a later answer still wins over the held one
  assert.deepEqual(await page.snapshotGet("/api/board"), { today: ["newer"] });

  b.expire(); b.signIn(BEN);                                   // …but they die with the login session they were fetched under
  page = await openPage();
  await page.snapshotPut("/api/board", { today: ["Ben's, fetched early"] });
  b.expire(); b.signIn(ANA);                                   // (another tab signs in as Ana before this page hears from /api/me)
  assert.equal(await page.identify(ANA), false);
  const anaPage = await openPage();
  await anaPage.identify(ANA);
  assert.deepEqual(await anaPage.snapshotGet("/api/board"), { today: ["newer"] }, "Ben's early answer never reached Ana's store");
});

test("a page stops using the store once the browser's cookies belong to another login", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const anaTab = await openPage();
  await anaTab.identify(ANA);
  await queueOffline(b, anaTab, "Ana's, still queued");

  b.expire(); b.signIn(BEN);                                   // in another tab Ben signs in: the cookie jar is his now
  const benTab = await openPage();
  await benTab.identify(BEN);

  // Ana's tab is still open, still showing her board — every request it makes now runs as Ben.
  await anaTab.snapshotPut("/api/tasks", { tasks: [{ title: "fetched with Ben's cookies" }] });
  assert.equal(await anaTab.snapshotGet("/api/tasks"), null);
  assert.equal(await anaTab.countOps(), 0);
  assert.equal(await anaTab.queueWrite("/api/capture", { text: "typed into the stale tab" }), null);
  assert.equal((await anaTab.drain()).drained, 0);
  assert.deepEqual(b.posts, [], "the stale tab replays nothing under Ben's session");
  assert.equal(await anaTab.identify(BEN), false, "and a late /api/me answer cannot move it to Ben's store");
  assert.equal(await benTab.snapshotGet("/api/tasks"), null, "nothing from Ana's tab landed in Ben's store");
  assert.equal(await benTab.countOps(), 0);
  assert.equal(b.idb.rows(dbOf(ANA), "outbox").length, 1, "Ana's queued write is still waiting for Ana");
});

test("replay is sent with the page's own session token, so the server refuses it if the cookies changed underway", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const page = await openPage();
  await page.identify(ANA);
  await queueOffline(b, page, "one");
  await queueOffline(b, page, "two");
  const anaToken = b.jar.csrf;

  let sent = 0;
  b.onFetch = (path, opts) => {                                // the second POST is already leaving when Ben's login lands
    if (opts.method === "POST" && ++sent === 2) { b.expire(); b.signIn(BEN); }
  };
  const result = await page.drain();
  b.onFetch = null;
  assert.equal(result.drained, 1);
  assert.equal(result.remaining, null, "the page can no longer see the queue: the browser is Ben's now");
  assert.deepEqual(b.posts, [{ path: "/api/capture", user: ANA, title: "one", csrf: anaToken }]);
  assert.deepEqual(b.board(BEN), [], "the server turned the second one away (403): it never reached Ben's board");
  assert.equal(b.idb.rows(dbOf(ANA), "outbox").length, 1, "and it is still queued for Ana");
});

test("no way a cookie swap can interleave with a replay puts a write on the other account's board", async () => {
  // Ben's login lands at the k-th moment the page looks at its cookie, or as the k-th request leaves.
  for (const moment of ["onCookieRead", "onFetch"]) {
    for (let k = 1; k <= 8; k++) {
      const b = useBrowser();
      b.signIn(ANA);
      const page = await openPage();
      await page.identify(ANA);
      await queueOffline(b, page, "Ana's first");
      await queueOffline(b, page, "Ana's second");
      const anaToken = b.jar.csrf;
      let seen = 0;
      b[moment] = () => { if (++seen === k) { b.expire(); b.signIn(BEN); } };
      await page.drain();
      b[moment] = null;
      const when = "swap at " + moment + " #" + k;
      assert.deepEqual(b.board(BEN), [], when + ": nothing of Ana's on Ben's board");
      assert.ok(b.posts.every((p) => p.user === ANA && p.csrf === anaToken), when + ": every accepted write was Ana's, in Ana's session");
    }
  }
});

test("a login that lands while a page is still naming its account leaves the newcomer's store alone", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const anaTab = await openPage();                             // first load after Ana's login

  // Hold back one hash — the one of Ana's address — so that Ben's login fits into the gap.
  const realCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const subtle = globalThis.crypto.subtle;
  let letGo = null;
  const slowOnce = (alg, data) => (letGo
    ? subtle.digest(alg, data)
    : new Promise((resolve) => { letGo = resolve; }).then(() => subtle.digest(alg, data)));
  Object.defineProperty(globalThis, "crypto", { value: { subtle: { digest: slowOnce } }, configurable: true, writable: true });
  try {
    const naming = anaTab.identify(ANA);                       // /api/me answered for Ana; hashing her address…
    await settle();
    assert.ok(letGo, "sanity: the page is in the middle of it");

    b.expire(); b.signIn(BEN);                                 // …when Ben signs in in another tab
    const benTab = await openPage();
    await benTab.identify(BEN);
    await benTab.snapshotPut("/api/tasks", { tasks: [{ title: "Ben's task" }] });

    letGo();
    assert.equal(await naming, false, "too late for Ana's page");
    assert.deepEqual(await benTab.snapshotGet("/api/tasks"), { tasks: [{ title: "Ben's task" }] }, "Ben's tab still has its store");
    assert.deepEqual(b.idb.names(), [dbOf(BEN)]);
  } finally {
    Object.defineProperty(globalThis, "crypto", realCrypto);
  }
});

test("once the cookies are someone else's the page stops sending — the rest of the queue waits, unsent", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const page = await openPage();
  await page.identify(ANA);
  await queueOffline(b, page, "one");
  await queueOffline(b, page, "two");
  await queueOffline(b, page, "three");

  b.afterFetch = (path, opts) => { if (opts.method === "POST") { b.expire(); b.signIn(BEN); } };   // Ben signs in right after "one" lands
  const result = await page.drain();
  b.afterFetch = null;
  assert.equal(result.drained, 1);
  assert.equal(b.attempts, 1, "\"two\" and \"three\" never left the page — not even to be refused");
  assert.deepEqual(b.board(ANA), ["one"]);
  assert.equal(b.idb.rows(dbOf(ANA), "outbox").length, 2, "they are still queued for Ana");
});

test("sign-out stops the page even if the device cannot take the note (localStorage refuses writes)", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const page = await openPage();
  await page.identify(ANA);
  await page.snapshotPut("/api/tasks", fixture());
  b.localBroken = true;                                        // the sign-out mark cannot be written: the device still names Ana

  await page.forget();
  await page.snapshotPut("/api/tasks", fixture());             // an answer that was in flight
  assert.equal(await page.queueWrite("/api/capture", { text: "late" }), null);
  assert.equal(await page.snapshotGet("/api/tasks"), null);
  await settle();
  assert.deepEqual(b.idb.names(), [], "wiped, and nothing on this page brought it back");
});

test("the device's note about who is signed in is not trusted with a database name", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  b.local.set("kiros.offline.who", JSON.stringify({ k: "../not-a-key", s: sha256(b.jar.csrf).slice(0, 24) }));   // tampered / corrupt
  const page = await openPage();
  await page.snapshotPut("/api/tasks", fixture());
  assert.equal(await page.snapshotGet("/api/tasks"), null);
  assert.equal(await page.queueWrite("/api/capture", { text: "x" }), null);
  await settle();
  assert.deepEqual(b.idb.names(), [], "no database was opened under that name");
  assert.equal(await page.identify(ANA), true, "a real /api/me answer puts it right");
  assert.deepEqual(b.idb.names().filter((n) => n !== dbOf(ANA)), []);
});

test("sign-out is final for that login session — for answers still in flight and for other tabs", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const tab1 = await openPage();
  const tab2 = await openPage();
  await tab1.identify(ANA);
  await tab2.snapshotPut("/api/tasks", fixture());             // same session → tab 2 uses the same store
  assert.ok(await tab2.snapshotGet("/api/tasks"));

  await tab1.forget();                                         // Log out in tab 1; the logout request is still on its way
  await tab1.snapshotPut("/api/tasks", fixture());             // an answer that was in flight on tab 1
  assert.equal(await tab1.identify(ANA), false);
  assert.equal(await tab2.identify(ANA), false, "tab 2 cannot re-arm the signed-out session");
  await tab2.snapshotPut("/api/tasks", fixture());
  assert.equal(await tab2.snapshotGet("/api/tasks"), null);
  assert.equal(await tab2.queueWrite("/api/capture", { text: "late" }), null);
  await settle();
  assert.deepEqual(b.idb.names(), [], "tab 2 let go of the database, so it could be deleted — and nothing re-created it");
});

test("deactivation: the server has already cleared the cookies when the data is removed — it still goes", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const page = await openPage();
  await page.identify(ANA);
  await page.snapshotPut("/api/tasks", fixture());
  await queueOffline(b, page, "never mind");

  b.signOut();                                                 // POST /api/profile/deactivate answered: session + cookies gone
  await page.forget();
  assert.deepEqual(b.idb.names(), []);
  assert.ok(![...local(b)].join(" ").includes(sha256(ANA).slice(0, 24)), "the device no longer names the account");
});

test("one account signing out leaves alone an account whose session merely expired here", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();
  await page.identify(ANA);
  await queueOffline(b, page, "Ana's unsynced write");

  b.expire(); b.signIn(BEN);                                   // Ana's session expires. Ben signs in and straight out again,
  page = await openPage();                                     // before /api/me ever answered: the device still names Ana
  await page.forget();
  b.signOut();
  assert.deepEqual(b.idb.names(), [dbOf(ANA)], "a sign-out that is not Ana's does not take Ana's data");

  b.signIn(BEN);                                               // Ben again — this time he works, then signs out
  page = await openPage();
  await page.identify(BEN);
  await page.snapshotPut("/api/tasks", { tasks: [{ title: "Ben's task" }] });
  await page.forget();
  b.signOut();
  assert.deepEqual(b.idb.names(), [dbOf(ANA)], "Ben's data is gone, Ana's is untouched");

  b.signIn(ANA);                                               // Ana signs back in: her write is still replayed
  page = await openPage();
  await page.identify(ANA);
  assert.deepEqual(await page.drain(), { drained: 1, remaining: 0, authFailed: false });
  assert.deepEqual(b.board(ANA), ["Ana's unsynced write"]);
});

test("Log out pressed in a tab the browser has since given to someone else wipes nobody's data", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const anaTab = await openPage();
  await anaTab.identify(ANA);
  await queueOffline(b, anaTab, "Ana's unsynced write");

  b.expire(); b.signIn(BEN);                                   // Ana's session expired; in another tab Ben signs in
  const benTab = await openPage();
  await benTab.identify(BEN);
  await benTab.snapshotPut("/api/tasks", { tasks: [{ title: "Ben's task" }] });

  await anaTab.forget();                                       // Log out in the tab still showing Ana's board
  assert.equal(b.idb.rows(dbOf(ANA), "outbox").length, 1, "Ana's session only expired: her queued write stays");
  assert.deepEqual(await benTab.snapshotGet("/api/tasks"), { tasks: [{ title: "Ben's task" }] }, "Ben's store is still his");
});

test("a write still under way when Log out is pressed cannot bring the wiped data back", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const page = await openPage();
  await page.identify(ANA);
  await page.snapshotPut("/api/tasks", fixture());
  b.down = true;
  const writing = page.queueWrite("/api/capture", { text: "half-way" }).catch(() => "failed");   // not awaited
  await page.forget();
  await writing;
  await settle();
  assert.deepEqual(b.idb.names(), [], "nothing re-created the database");
});

test("a sign-out whose wipe was cut short is finished on the next load, before anyone uses the store", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  let page = await openPage();
  await page.identify(ANA);
  await queueOffline(b, page, "must not come back");
  b.idb.stall = true;                                          // IndexedDB hangs; the page is closed mid-wipe
  page.forget();
  await settle();
  b.idb.stall = false;
  b.signOut();

  b.signIn(ANA);                                               // Ana signs in again
  page = await openPage();
  await page.identify(ANA);
  assert.equal(await page.countOps(), 0, "the write she signed out on is not replayed");
  assert.ok(![...local(b)].join(" ").includes('"w"'), "and the device no longer owes a wipe");
});

test("sign-out empties the store even if another connection keeps the database from being deleted", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const page = await openPage();
  await page.identify(ANA);
  await page.snapshotPut("/api/tasks", fixture());
  await queueOffline(b, page, "x");
  b.idb.hold(dbOf(ANA));                                       // e.g. a tab that never answers versionchange

  await page.forget();                                         // must not hang on the blocked delete
  assert.deepEqual(b.idb.rows(dbOf(ANA), "snapshots"), []);
  assert.deepEqual(b.idb.rows(dbOf(ANA), "outbox"), []);
});

test("a stuck IndexedDB delays the deletion, not the sign-out — and the session is cut off all the same", async (t) => {
  const b = useBrowser();
  b.signIn(ANA);
  const page = await openPage();
  await page.identify(ANA);
  await page.snapshotPut("/api/tasks", fixture());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  b.idb.stall = true;                                          // IndexedDB stops answering

  let left = false;
  const leaving = page.forget().then(() => { left = true; });
  await settle();
  assert.equal(left, false, "it does give the deletion a moment");
  t.mock.timers.tick(4000);
  await leaving;                                               // …but Log out goes ahead
  t.mock.timers.reset();

  b.idb.stall = false;
  const tab2 = await openPage();                               // same login session, another page
  assert.equal(await tab2.snapshotGet("/api/tasks"), null, "the signed-out session can no longer reach the data");
  assert.deepEqual(b.idb.names(), [], "and the next load finished the deletion");
  assert.equal(await tab2.identify(ANA), false);
});

test("naming the account never waits for IndexedDB (api() awaits it on every /api/me)", async () => {
  const b = useBrowser();
  b.signIn(ANA);
  const page = await openPage();
  await page.snapshotPut("/api/board", { today: ["early"] });  // something held back for the account
  b.idb.stall = true;
  assert.equal(await page.identify(ANA), true, "resolves although the database never opens");
});

test("the address is never written into a database name or localStorage — only a short hash of it", async () => {
  const b = useBrowser();
  b.signIn("ana.banana@example.com");
  const page = await openPage();
  await page.identify("  Ana.Banana@Example.com ");            // however the server spells it
  await page.snapshotPut("/api/prefs", { theme: "dark" });
  assert.deepEqual(b.idb.names(), [dbOf("ana.banana@example.com")], "one database, named by a hash of the normalised address");
  const written = b.idb.names().concat([...local(b)]).join(" ");
  assert.ok(!/ana|banana|example/i.test(written), "no part of the address in a name, key or value: " + written);
  assert.ok(!written.includes(b.jar.csrf), "nor the session's CSRF token");
  assert.notEqual(dbOf(ANA), dbOf(BEN));
});

test("the shared database left by the old build is dropped on first load — nobody inherits it", async () => {
  const b = useBrowser();
  b.idb.seed(LEGACY_DB, {
    snapshots: [["/api/tasks", fixture()], ["/api/me", { email: ANA }]],
    outbox: [[1, { seq: 1, path: "/api/capture", body: { text: "queued by whom?" } }]],
  });
  b.signIn(BEN);
  const page = await openPage();
  await page.identify(BEN);
  await settle();
  assert.ok(!b.idb.names().includes(LEGACY_DB), "the ownerless database is gone");
  assert.equal(await page.snapshotGet("/api/tasks"), null);
  assert.equal(await page.countOps(), 0);
  assert.equal((await page.drain()).drained, 0);
  assert.deepEqual(b.posts, [], "its queued write is not replayed for whoever happens to be signed in");
});

test("no WebCrypto (an insecure context) → no way to name an account → nothing is stored", async () => {
  const b = useBrowser();
  const real = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true, writable: true });
  try {
    b.signIn(ANA);
    const page = await openPage();
    assert.equal(await page.identify(ANA), false);
    await page.snapshotPut("/api/tasks", fixture());
    assert.equal(await page.queueWrite("/api/capture", { text: "x" }), null);
    await settle();
    assert.deepEqual(b.idb.names(), []);
  } finally {
    Object.defineProperty(globalThis, "crypto", real);
  }
});

// Every localStorage key and value of the profile, for "is X written anywhere?" checks.
function local(b) { return [...b.local.keys(), ...b.local.values()]; }
