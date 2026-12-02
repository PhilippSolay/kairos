// Kiros offline cache + write outbox (offline READ + WRITE).
//
// Phase 0 gave us a snapshot of GET responses so the app opens offline.
// Phase 1 adds a durable write outbox: mutations made offline are queued AND
// applied optimistically to the cached /api/tasks snapshot (so the board reflects
// them immediately — the existing loaders re-render from that snapshot). On
// reconnect the queue is replayed against the real endpoints, threading the
// server-echoed `raw` forward across chained ops, with silent last-write-wins on
// conflict. No server changes — replay reuses the existing 409/stale OCC.
//
// ONE STORE PER ACCOUNT. Several people can sign in on one browser, so everything
// kept here belongs to exactly one account:
//   - each account has its own IndexedDB database, named by a short hash of its
//     address (never the address itself);
//   - a page touches a database only while three things agree: the browser still
//     holds the login session the page was loaded under (start), /api/me has named
//     that session's account (identify), and nobody has signed it out since
//     (forget). Otherwise nothing is read, stored, queued or replayed;
//   - sign-out and deactivation wipe the account's database (forget). An expired
//     session does not: the same person signing back in finds the cache again and
//     gets the queued writes replayed.
// The login session is recognised by the kiros_csrf cookie — the readable twin of
// the HttpOnly session cookie: one login response sets both, one logout clears both.
//
// UMD shape: the browser gets `window.kirosOffline`; Node (node:test) can require
// the same file to unit-test it (pure logic directly, storage against fakes).
// Load-time code never touches window/indexedDB/fetch — only the functions do.
"use strict";

(function (factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;   // node:test
  if (typeof window !== "undefined") window.kirosOffline = api;                 // browser
})(function () {
  const LEGACY_DB = "kiros";            // the one database every account used to share — start() drops it
  const DB_PREFIX = "kiros-acct-";      // + account key → that account's database
  const DB_VERSION = 1;
  const KEY_HEX = 24;                   // hash kept: 96 bits of SHA-256 — short, yet nobody can craft an address that collides
  const SNAP = "snapshots";
  const OUTBOX = "outbox";
  const WHO_KEY = "kiros.offline.who";  // localStorage { k: account key, s: session mark }: whose data is live on this device
  const SESSION_COOKIE = "kiros_csrf";
  const WIPE_WAIT_MS = 4000;            // the longest a sign-out waits for IndexedDB to finish deleting
  const TASKS_PATH = "/api/tasks";
  const PENDING_PREFIX = "kiros:pending:";   // placeholder raw for an offline-created task

  let boot = null;                      // { sid, mark }: the login session this page was loaded under
  let ready = Promise.resolve();        // settles once `boot` is known (hashing is async)
  let started = false;
  let closed = false;                   // forget() ran here → this page stores nothing more
  const wiped = {};                     // account keys this page has wiped → never opened here again
  let held = {};                        // path → answer that arrived before /api/me named the account
  const dbs = {};                       // account key → Promise<IDBDatabase>
  let draining = false;
  let onChange = function () {};        // app sets this to refresh the status chip
  const noop = function () {};

  // ---- whose data? ---------------------------------------------------------
  function cookie(name) {
    const m = document.cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
    try { return m ? decodeURIComponent(m[1]) : ""; } catch (e) { return ""; }   // a mangled cookie is no session
  }
  // Short hex SHA-256. Needs WebCrypto, i.e. a secure context (https or localhost) —
  // the same condition the service worker has; elsewhere it rejects and nothing is stored.
  function digest(text) {
    return new Promise(function (resolve) {
      resolve(crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
    }).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) { return (b < 16 ? "0" : "") + b.toString(16); })
        .join("").slice(0, KEY_HEX);
    });
  }
  function readWho() {
    try {
      const who = JSON.parse(localStorage.getItem(WHO_KEY) || "null");
      return who && typeof who === "object" ? who : null;
    } catch (e) { return null; }
  }
  function writeWho(who) {
    try { localStorage.setItem(WHO_KEY, JSON.stringify(who)); } catch (e) { /* storage blocked → no account → nothing stored */ }
  }
  function isKey(k) { return typeof k === "string" && k.length === KEY_HEX && /^[0-9a-f]+$/.test(k); }

  // Is the browser still in the login session this page was loaded under? A page
  // outlives its session when another tab signs in or out: from then on its
  // requests run as someone else (or nobody), so it must leave the store alone.
  function inBootSession() { return !closed && !!boot && cookie(SESSION_COOKIE) === boot.sid; }

  // The account whose data this page may touch right now — or null.
  function account() {
    if (!inBootSession()) return null;
    const who = readWho();
    if (!(who && who.s === boot.mark && isKey(who.k))) return null;
    return who.k;
  }

  /**
   * Call once per page load, before anything else: notes the login session the page
   * was loaded under and drops the database older builds shared between all accounts
   * (its cache and queued writes have no owner, so nobody may inherit them).
   * @returns {Promise<void>} settles when the page's session is known
   */
  function start() {
    if (started) return ready;
    started = true;
    try { indexedDB.deleteDatabase(LEGACY_DB); } catch (e) { /* no IndexedDB → nothing to drop */ }
    // A sign-out whose wipe was cut short (page closed, IndexedDB stuck) is finished first.
    const owed = readWho();
    const finish = owed && isKey(owed.w) ? atMost(WIPE_WAIT_MS, wipe(owed.w).then(function () { settle(owed.w); })) : Promise.resolve();
    const sid = cookie(SESSION_COOKIE);
    const known = sid ? digest(sid).then(function (mark) { boot = { sid: sid, mark: mark }; }, noop) : Promise.resolve();
    ready = finish.then(function () { return known; });
    return ready;
  }

  /**
   * Name the account of the page's login session. Only ever call it with the email
   * of an /api/me answer that came from the server just now — never a cached one.
   * @param {string} email
   * @returns {Promise<boolean>} true when this made the account known (it may have
   *   writes waiting from before its last session expired); false when it already
   *   was known, or cannot be: no session, another session, signed out.
   */
  function identify(email) {
    const address = String(email || "").trim().toLowerCase();
    return ready.then(function () {
      if (!address || !inBootSession()) return false;
      return digest(address).then(function (key) {
        if (!inBootSession()) return false;                       // hashing was async — look again
        const who = readWho();
        if (who && who.s === boot.mark && (who.gone || who.k === key)) return false;   // signed out here / already known
        if (who && who.w === key) return false;                   // its last sign-out is not wiped yet → not usable
        writeWho(who && isKey(who.w) ? { k: key, s: boot.mark, w: who.w } : { k: key, s: boot.mark });
        if (account() !== key) return false;                      // could not be recorded → still nobody
        const early = held;
        held = {};
        Object.keys(early).forEach(function (path) { put(key, path, early[path]).catch(noop); });   // not awaited: the caller is api()
        onChange();
        return true;
      });
    }).catch(function () { return false; });
  }

  /**
   * Sign-out / deactivation: remove this device's offline data for the page's account —
   * cache and queued writes — and keep its login session from storing anything again,
   * in any tab. Another account's data (say, one whose session merely expired here)
   * is not touched. Never call it for an expired session (a 401). Never rejects, and
   * never waits long: the session is cut off from the data at once, so a stuck
   * IndexedDB delays the deletion, not the sign-out.
   * @returns {Promise<void>}
   */
  function forget() {
    closed = true;                      // from this instant, late answers included
    held = {};
    return ready.then(function () {
      if (!boot) return;                // loaded without a session → this page never stored anything
      const who = readWho();
      const named = !!who && who.s === boot.mark;                 // the device's note is about this page's session
      const key = named && isKey(who.k) ? who.k : null;          // only this session's own account — never another's
      // `w` = a wipe still owed: start() finishes it on the next load if this page dies first.
      if (key) writeWho({ s: boot.mark, gone: 1, w: key });
      else if (named || cookie(SESSION_COOKIE) === boot.sid) writeWho({ s: boot.mark, gone: 1 });
      return key ? atMost(WIPE_WAIT_MS, wipe(key).then(function () { settle(key); })) : undefined;
    }).catch(noop).then(function () { onChange(); });
  }
  // The wipe of `key` went through: stop owing it.
  function settle(key) {
    const who = readWho();
    if (!who || who.w !== key) return;
    delete who.w;
    writeWho(who);
  }
  // Settles when `work` does, or after `ms` — whichever comes first.
  function atMost(ms, work) {
    return new Promise(function (resolve) {
      const timer = setTimeout(resolve, ms);
      work.then(noop, noop).then(function () { clearTimeout(timer); resolve(); });
    });
  }

  // ---- IndexedDB plumbing --------------------------------------------------
  function openDB(key) {
    if (wiped[key]) return Promise.reject(new Error("signed out"));   // a write still under way must not bring the data back
    if (dbs[key]) return dbs[key];
    const opening = new Promise(function (resolve, reject) {
      let req;
      try { req = indexedDB.open(DB_PREFIX + key, DB_VERSION); }
      catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains(SNAP)) db.createObjectStore(SNAP);
        if (!db.objectStoreNames.contains(OUTBOX)) db.createObjectStore(OUTBOX, { keyPath: "seq", autoIncrement: true });
      };
      req.onsuccess = function () {
        const db = req.result;
        // Another tab is deleting this account's data (its sign-out): let go, or the delete stays blocked.
        db.onversionchange = function () { db.close(); if (dbs[key] === opening) delete dbs[key]; };
        resolve(db);
      };
      req.onerror = function () { reject(req.error); };
    });
    dbs[key] = opening;
    opening.catch(function () { if (dbs[key] === opening) delete dbs[key]; });   // a failed open is not worth remembering
    return opening;
  }

  function run(key, store, mode, fn) {
    return openDB(key).then(function (db) {
      return new Promise(function (resolve, reject) {
        const t = db.transaction(store, mode);
        const request = fn(t.objectStore(store));
        t.oncomplete = function () { resolve(request ? request.result : undefined); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error); };
      });
    });
  }

  // Empty both stores first — that works even while another tab holds the database
  // open — then drop the database itself, without waiting on a delete that is blocked.
  function wipe(key) {
    return run(key, SNAP, "readwrite", function (os) { return os.clear(); })
      .then(function () { return run(key, OUTBOX, "readwrite", function (os) { return os.clear(); }); })
      .catch(noop)
      .then(function () {
        const opening = dbs[key];
        wiped[key] = true;
        delete dbs[key];
        return opening ? opening.then(function (db) { db.close(); }, noop) : undefined;
      })
      .then(function () {
        return new Promise(function (resolve) {
          let req;
          try { req = indexedDB.deleteDatabase(DB_PREFIX + key); } catch (e) { resolve(); return; }
          req.onsuccess = req.onerror = req.onblocked = function () { resolve(); };
        });
      });
  }

  // ---- snapshots (offline read) -------------------------------------------
  function put(key, path, data) { return run(key, SNAP, "readwrite", function (os) { return os.put(data, path); }); }
  function get(key, path) {
    return run(key, SNAP, "readonly", function (os) { return os.get(path); })
      .then(function (v) { return v === undefined ? null : v; });
  }
  function snapshotPut(path, data) {
    return ready.then(function () {
      const key = account();
      if (key) return put(key, path, data);
      // Nobody named yet (the first load after a login: answers can beat /api/me). Kept in
      // memory only — identify(), which checks the session again, is the one thing that stores it.
      held[path] = data;
    }).catch(noop);
  }
  function snapshotGet(path) {
    return ready.then(function () {
      const key = account();
      return key ? get(key, path) : null;
    }).catch(function () { return null; });
  }

  // ---- outbox --------------------------------------------------------------
  function addOp(key, op) { return run(key, OUTBOX, "readwrite", function (os) { return os.add(op); }); }
  function allOps(key) { return run(key, OUTBOX, "readonly", function (os) { return os.getAll(); }); }
  function delOp(key, seq) { return run(key, OUTBOX, "readwrite", function (os) { return os.delete(seq); }); }
  function countIn(key) { return run(key, OUTBOX, "readonly", function (os) { return os.count(); }).then(function (n) { return n || 0; }); }
  function countOps() {
    return ready.then(function () {
      const key = account();
      return key ? countIn(key) : 0;
    }).catch(function () { return 0; });
  }

  // ---- optimistic apply (PURE) --------------------------------------------
  function uid() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  }
  function placeholderRaw() { return PENDING_PREFIX + uid(); }
  function frontByCode(snap, code) { return (snap.fronts || []).find(function (f) { return f.code === code; }); }
  const numOrNull = function (v) { return v === "" || v === null || v === undefined ? null : Number(v); };
  const isTruthyFlag = function (v) { return v === true || v === "true"; };

  // Build/merge a task object from editor fields, deriving company/frontName from the
  // front code (the snapshot carries `fronts`). Score is left null → renders as "·".
  function taskFromFields(snap, fields, lane, base) {
    const f = frontByCode(snap, fields.front);
    const t = base ? Object.assign({}, base) : { raw: placeholderRaw(), score: null };
    return Object.assign(t, {
      title: fields.title, front: fields.front,
      frontName: f ? f.name : (base ? base.frontName : ""),
      company: f ? f.surface : (base ? base.company : ""),
      group: fields.group || "",
      importance: numOrNull(fields.importance), urgency: numOrNull(fields.urgency),
      est: fields.est || (base && base.est) || "1h", energy: fields.energy || "",
      due: fields.due || null,
      delegate: lane === "delegated" ? (fields.delegate || "") : "",
      description: fields.description || "", url: fields.url || (base ? base.url : ""),
      added: fields.added || (base ? base.added : null), avoid: isTruthyFlag(fields.avoid),
      lane: lane, done: lane === "done" ? true : (base ? base.done : false),
    });
  }

  function laneOf(body) {
    return (body.fields && body.fields.delegate) ? "delegated" : (body.lane || "active");
  }

  function applyReorder(snap, tasks, body) {
    const inLane = function (t) { return body.lane === "done" ? t.done : (t.lane === body.lane && !t.done); };
    const order = body.order || [];
    const byRaw = {};
    tasks.forEach(function (t) { if (inLane(t)) byRaw[t.raw] = t; });
    const reordered = order.map(function (r) { return byRaw[r]; }).filter(Boolean);
    tasks.forEach(function (t) { if (inLane(t) && order.indexOf(t.raw) === -1) reordered.push(t); });
    let k = 0;
    const out = tasks.map(function (t) { return inLane(t) ? reordered[k++] : t; });
    return Object.assign({}, snap, { tasks: out });
  }

  // Apply one op to a tasks-snapshot. Returns { snap, createdRaw }. Pure — no I/O.
  function applyOp(snap, path, body) {
    const tasks = (snap.tasks || []).slice();
    let createdRaw = null;
    if (path === "/api/complete") {
      const i = tasks.findIndex(function (t) { return t.raw === body.raw; });
      if (i >= 0) tasks[i] = Object.assign({}, tasks[i], { done: !!body.done });
    } else if (path === "/api/task/save") {
      const lane = laneOf(body);
      if (body.originalRaw) {
        const i = tasks.findIndex(function (t) { return t.raw === body.originalRaw; });
        if (i >= 0) {
          tasks[i] = taskFromFields(snap, body.fields, lane, tasks[i]);
        } else {                                   // target line gone → keep the edit as a new task
          const nt = taskFromFields(snap, body.fields, lane); createdRaw = nt.raw; tasks.push(nt);
        }
      } else {
        const nt = taskFromFields(snap, body.fields, lane); createdRaw = nt.raw; tasks.push(nt);
      }
    } else if (path === "/api/capture") {
      const nt = {
        title: body.text, front: "", frontName: "", company: "", group: "",
        importance: null, urgency: null, est: "1h", energy: "", due: null, delegate: "",
        description: "", url: "", added: null, avoid: false, done: false, lane: "inbox",
        score: null, raw: placeholderRaw(),
      };
      createdRaw = nt.raw; tasks.push(nt);
    } else if (path === "/api/task/delete") {
      const i = tasks.findIndex(function (t) { return t.raw === body.raw; });
      if (i >= 0) tasks.splice(i, 1);
    } else if (path === "/api/reorder") {
      return { snap: applyReorder(snap, tasks, body), createdRaw: null };
    }
    return { snap: Object.assign({}, snap, { tasks: tasks }), createdRaw: createdRaw };
  }

  // A stable, human identity for conflict matching when the raw line has moved.
  function fingerprintOf(snap, path, body) {
    if (path === "/api/task/save") {
      return { title: body.fields.title, front: body.fields.front, group: body.fields.group || "" };
    }
    const ref = body.raw;
    const t = (snap && snap.tasks || []).find(function (x) { return x.raw === ref; });
    return t ? { title: t.title, front: t.front, group: t.group || "" } : null;
  }

  // ---- raw-chain threading (PURE) -----------------------------------------
  // After an op succeeds, the server's line for that task changes; rawMap records
  // old→new so a later op on the same task targets the right (current) line.
  function resolveChain(raw, rawMap) {
    let r = raw, guard = 0;
    while (rawMap[r] && guard++ < 10000) r = rawMap[r];
    return r;
  }
  function threadBody(op, rawMap) {
    const body = Object.assign({}, op.body);
    if (op.path === "/api/complete" || op.path === "/api/task/delete") {
      if (body.raw) body.raw = resolveChain(body.raw, rawMap);
    } else if (op.path === "/api/task/save") {
      if (body.originalRaw) body.originalRaw = resolveChain(body.originalRaw, rawMap);
    } else if (op.path === "/api/reorder") {
      body.order = (body.order || []).map(function (r) { return resolveChain(r, rawMap); });
    }
    return body;
  }
  // Record the line change a successful op produced, so the chain stays current.
  function recordEcho(op, sentBody, res, rawMap) {
    if (op.path === "/api/task/save" && res && res.raw) {
      const from = sentBody.originalRaw || op.createdRaw;
      if (from) rawMap[from] = res.raw;
    } else if (op.path === "/api/complete" && sentBody.raw) {
      const flipped = sentBody.done
        ? sentBody.raw.replace("[ ]", "[x]")
        : sentBody.raw.replace("[x]", "[ ]").replace("[X]", "[ ]");
      rawMap[sentBody.raw] = flipped;
    } else if (op.path === "/api/capture" && res && res.raw && op.createdRaw) {
      rawMap[op.createdRaw] = res.raw;
    }
  }

  // ---- real network (replay only; bypasses the offline interception) -------
  // Signed with the token of the session this page was loaded under — not whatever
  // cookie the browser holds when the request leaves. If the cookies were swapped in
  // between (another tab signed in), the server's double-submit check turns the
  // write away, so a queued write can never land on another account's board.
  function postReal(path, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Kiros-CSRF": boot ? boot.sid : "" },
      body: JSON.stringify(body),
    }).then(function (res) {
      if (res.status === 204) return { status: res.status, json: { ok: true } };
      return res.json().catch(function () { return {}; }).then(function (json) { return { status: res.status, json: json }; });
    });
  }
  function getTasksReal() {
    return fetch(TASKS_PATH, { headers: { "Accept": "application/json" } })
      .then(function (res) { return res.ok ? res.json() : null; }).catch(function () { return null; });
  }

  // ---- the offline write entry point --------------------------------------
  // Apply optimistically to the cached snapshot, enqueue for replay, return a
  // synthetic response shaped like the server's so existing callers keep working.
  // Resolves null when there is no known account to queue it for: nothing is stored
  // and the caller's write fails, as any other write does offline.
  function queueWrite(path, body) {
    return ready.then(function () {
      const key = account();
      if (!key) return null;
      return get(key, TASKS_PATH).catch(function () { return null; }).then(function (snap) {
        let createdRaw = null;
        const op = { path: path, body: body };
        if (snap && snap.tasks) {
          const fp = fingerprintOf(snap, path, body);
          if (fp) op.fp = fp;
          const r = applyOp(snap, path, body);
          createdRaw = r.createdRaw;
          if (createdRaw) op.createdRaw = createdRaw;
          return put(key, TASKS_PATH, r.snap).catch(noop).then(function () { return addOp(key, op); }).then(function () { return createdRaw; });
        }
        return addOp(key, op).then(function () { return null; });
      }).then(function (createdRaw) {
        onChange();
        const res = { ok: true, offline: true };
        if (path === "/api/task/save") {
          res.raw = createdRaw || body.originalRaw || null;
          res.url = body.fields ? body.fields.url : undefined;
        }
        return res;
      });
    });
  }

  // ---- replay --------------------------------------------------------------
  // Silent last-write-wins: a 409/stale means the line moved on the server. Re-fetch,
  // match the task by fingerprint, and re-issue against its current raw (offline wins).
  function lwwResolve(op, sentBody, rawMap) {
    if (!op.fp || op.path === "/api/reorder") return Promise.resolve();   // order is least-critical; skip
    return getTasksReal().then(function (snap) {
      const match = snap && (snap.tasks || []).find(function (t) {
        return t.title === op.fp.title && t.front === op.fp.front && (t.group || "") === (op.fp.group || "");
      });
      let body2 = Object.assign({}, sentBody);
      if (match) {
        if (op.path === "/api/task/save") body2.originalRaw = match.raw;
        else body2.raw = match.raw;                                       // complete / delete
      } else if (op.path === "/api/task/save") {
        body2.originalRaw = null;                                         // gone → re-create the edit
      } else {
        return;                                                          // complete/delete of a vanished task → same end state
      }
      return postReal(op.path, body2).then(function (r) {
        if (r.status < 400 && !(r.json && r.json.stale)) recordEcho(op, body2, r.json, rawMap);
      });
    });
  }

  // Drain the signed-in account's outbox in order. Returns { drained, remaining, authFailed };
  // `remaining` is null when the page can no longer see the queue (the browser left the
  // account's session midway — whatever is left waits for that account to come back).
  function drain() {
    if (draining) return Promise.resolve({ drained: 0, remaining: null, busy: true });
    draining = true; onChange();
    const rawMap = {};
    let drained = 0, authFailed = false, stop = false, key = null;
    return ready.then(function () {
      key = account();
      return key ? allOps(key) : [];
    }).then(function (ops) {
      let chain = Promise.resolve();
      ops.forEach(function (op) {
        chain = chain.then(function () {
          if (stop) return;
          if (account() !== key) { stop = true; return; }                // no longer this account's session → its queue waits
          const sentBody = threadBody(op, rawMap);
          return postReal(op.path, sentBody).then(function (r) {
            if (r.status === 401) { authFailed = true; stop = true; return; }
            if (r.status === 409 || (r.json && r.json.stale)) {
              return lwwResolve(op, sentBody, rawMap).then(function () { return delOp(key, op.seq); }).then(function () { drained++; onChange(); });
            }
            if (r.status >= 400) { stop = true; return; }                // server error (or a refused token) → keep op, retry later
            recordEcho(op, sentBody, r.json, rawMap);
            return delOp(key, op.seq).then(function () { drained++; onChange(); });
          }, function () { stop = true; });                              // network gone → stop, keep remaining
        });
      });
      return chain;
    }).then(function () {
      if (!key) return 0;
      return account() === key ? countIn(key) : null;
    }).then(function (remaining) {
      draining = false; onChange();
      return { drained: drained, remaining: remaining, authFailed: authFailed };
    }, function () {
      draining = false; onChange();
      return { drained: drained, remaining: null, error: true };
    });
  }

  function requestPersist() {
    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    } catch (e) { /* no Storage API — fine */ }
  }

  return {
    TASKS_PATH: TASKS_PATH,
    start: start, identify: identify, forget: forget,
    snapshotGet: snapshotGet, snapshotPut: snapshotPut, requestPersist: requestPersist,
    queueWrite: queueWrite, drain: drain, countOps: countOps,
    isDraining: function () { return draining; },
    setOnChange: function (fn) { onChange = fn || function () {}; },
    // exposed for unit tests (pure):
    applyOp: applyOp, threadBody: threadBody, resolveChain: resolveChain,
    recordEcho: recordEcho, fingerprintOf: fingerprintOf,
  };
});
