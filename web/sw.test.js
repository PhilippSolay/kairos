// Service-worker behaviour tests: the app shell must never be cached or served
// as a redirected response (signed out, "/" answers 303 → /login; a redirected
// response handed to a navigation is refused by the browser → ERR_FAILED).
// Runs the real web/sw.js in a vm with fake caches/fetch. Run:  node --test web/sw.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ORIGIN = "https://kiros.test";
const ASSETS = ["/", "/index.html", "/app.js?v=abc", "/styles.css?v=abc"];
const SRC = fs.readFileSync(path.join(__dirname, "sw.js"), "utf8")
  .replace("__SW_VERSION__", "abc")
  .replace("__SW_ASSETS__", JSON.stringify(ASSETS));

function res(url, body, extra) {
  const r = Object.assign({ url: ORIGIN + url, body, status: 200, ok: true, redirected: false, type: "basic" }, extra);
  r.clone = () => r;
  return r;
}
const NETWORK_ERROR = { type: "error", ok: false, status: 0, redirected: false };

// A fake origin: `signedIn` decides whether the shell documents answer directly
// or redirect to the login page; `online:false` makes every fetch reject.
function makeWorld({ signedIn = true, online = true, stores = new Map() } = {}) {
  const world = { signedIn, online, stores, listeners: {}, fetched: [] };
  const abs = (x) => new URL(typeof x === "string" ? x : x.url, ORIGIN);
  const find = (store, x, opts) => {
    const u = abs(x);
    for (const [key, val] of store) {
      const k = new URL(key);
      if (k.pathname === u.pathname && (opts && opts.ignoreSearch || k.search === u.search)) return val;
    }
    return undefined;
  };
  const cacheFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    const put = (x, r) => { store.set(abs(x).href, r); };
    return {
      match: async (x, opts) => find(store, x, opts),
      put: async (x, r) => put(x, r),
      addAll: async (list) => {            // like the real one: follows redirects, rejects on !ok
        const got = await Promise.all(list.map((a) => world.fetch(a)));
        if (got.some((r) => !r.ok)) throw new TypeError("addAll: bad response");
        list.forEach((a, i) => put(a, got[i]));
      },
    };
  };
  world.caches = {
    open: async (name) => cacheFor(name),
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    match: async (x, opts) => {
      for (const store of stores.values()) { const hit = find(store, x, opts); if (hit) return hit; }
      return undefined;
    },
  };
  world.fetch = async (x) => {
    const u = abs(x);
    world.fetched.push(u.pathname + u.search);
    if (!world.online) throw new TypeError("Failed to fetch");
    if (u.pathname === "/" || u.pathname === "/index.html") {
      return world.signedIn ? res(u.pathname, "APP SHELL") : res("/login", "LOGIN PAGE", { redirected: true });
    }
    if (u.pathname === "/login") return res("/login", "LOGIN PAGE");
    return res(u.pathname + u.search, "asset " + u.pathname);
  };
  const self = {
    location: new URL(ORIGIN + "/sw.js"),
    addEventListener: (type, fn) => { world.listeners[type] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  vm.runInNewContext(SRC, {
    self, caches: world.caches, fetch: (x) => world.fetch(x), URL, Promise,
    Response: { error: () => NETWORK_ERROR },
  });

  // Run a lifecycle event to completion (everything passed to waitUntil).
  world.lifecycle = async (type) => {
    const pending = [];
    world.listeners[type]({ waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
  };
  // Dispatch a GET and return what the worker answered (undefined = not handled).
  world.get = async (url, mode = "no-cors") => {
    const pending = [];
    let answer;
    world.listeners.fetch({
      request: { url: ORIGIN + url, method: "GET", mode },
      respondWith: (p) => { answer = Promise.resolve(p); },
      waitUntil: (p) => pending.push(p),
    });
    const out = answer && await answer.catch(() => NETWORK_ERROR);
    await Promise.all(pending);
    return out;
  };
  world.navigate = (url) => world.get(url, "navigate");
  world.cached = (url) => world.caches.match(url);
  return world;
}

test("install while signed in precaches the shell", async () => {
  const w = makeWorld({ signedIn: true });
  await w.lifecycle("install");
  assert.equal((await w.cached("/")).body, "APP SHELL");
  assert.equal((await w.cached("/index.html")).body, "APP SHELL");
  assert.ok(await w.cached("/app.js?v=abc"));
  assert.ok(await w.cached("/styles.css?v=abc"));
});

test("install while signed out never stores the login redirect as the shell", async () => {
  const w = makeWorld({ signedIn: false });
  await w.lifecycle("install");                       // must still install
  assert.equal(await w.cached("/"), undefined);
  assert.equal(await w.cached("/index.html"), undefined);
  assert.ok(await w.cached("/app.js?v=abc"), "static assets are still precached");
});

test("worker installed signed out: '/' after sign-in is the real shell, then gets cached", async () => {
  const w = makeWorld({ signedIn: false });
  await w.lifecycle("install");
  w.signedIn = true;
  const first = await w.navigate("/");
  assert.equal(first.redirected, false);
  assert.equal(first.body, "APP SHELL");
  // the signed-in load healed the precache → opening offline works from now on
  w.online = false;
  const offline = await w.navigate("/");
  assert.equal(offline.body, "APP SHELL");
  assert.equal(offline.redirected, false);
  assert.equal((await w.cached("/index.html")).body, "APP SHELL");
});

test("a redirected entry already in the cache is never served, and is replaced", async () => {
  // Same shell version → same cache name, so a cache poisoned by the old worker survives the update.
  const poisoned = new Map([["kiros-shell-abc", new Map([
    [ORIGIN + "/", res("/login", "LOGIN PAGE", { redirected: true })],
    [ORIGIN + "/index.html", res("/login", "LOGIN PAGE", { redirected: true })],
  ])]]);
  const w = makeWorld({ signedIn: true, stores: poisoned });
  const got = await w.navigate("/");
  assert.equal(got.redirected, false);
  assert.equal(got.body, "APP SHELL");
  assert.equal((await w.cached("/")).redirected, false);
  assert.equal((await w.cached("/index.html")).redirected, false);
});

test("offline with only a redirected entry answers a network error, not the login page", async () => {
  const w = makeWorld({ signedIn: false });
  w.stores.set("kiros-shell-abc", new Map([[ORIGIN + "/index.html", res("/login", "LOGIN PAGE", { redirected: true })]]));
  w.online = false;
  const got = await w.navigate("/");
  assert.equal(got.type, "error");
});

test("signed-out navigations keep passing through and store nothing for the shell", async () => {
  const w = makeWorld({ signedIn: false });
  await w.lifecycle("install");
  const login = await w.navigate("/login");
  assert.equal(login.body, "LOGIN PAGE");
  assert.equal(await w.cached("/"), undefined);
  assert.equal(await w.cached("/login"), undefined, "only the shell is ever cached");
});

test("shell installed signed in is served cache-first and offline", async () => {
  const w = makeWorld({ signedIn: true });
  await w.lifecycle("install");
  w.fetched.length = 0;
  assert.equal((await w.navigate("/")).body, "APP SHELL");
  assert.equal((await w.get("/app.js?v=abc")).body, "asset /app.js");
  assert.deepEqual(w.fetched, [], "a complete shell is answered without touching the network");
  w.online = false;
  assert.equal((await w.navigate("/")).body, "APP SHELL");
  assert.equal((await w.navigate("/some/deep/link")).body, "APP SHELL", "offline fallback is the shell");
});

test("/api/ and non-GET requests are left to the network", async () => {
  const w = makeWorld();
  assert.equal(await w.get("/api/board"), undefined);
  let handled = false;
  w.listeners.fetch({ request: { url: ORIGIN + "/api/complete", method: "POST" }, respondWith: () => { handled = true; } });
  assert.equal(handled, false);
});
