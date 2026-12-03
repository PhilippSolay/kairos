// Kiros service worker — app-shell cache only (offline READ).
//
// Deliberately dumb: it caches the static shell so the installed PWA opens
// offline, and PASSES /api/ straight through — data offline is handled in
// app.js (offline.js snapshot cache) where it's testable.
//
// VERSION + ASSETS are filled by kiros_web.py `_serve_sw` with the current
// deploy's combined md5, so every deploy ships a new SW → the browser
// reinstalls → the shell precache refreshes (no stale-asset trap behind
// Cloudflare). The raw file below is only ever served through that injector.
const VERSION = "__SW_VERSION__";
const ASSETS = __SW_ASSETS__;
const SHELL = "kiros-shell-" + VERSION;
const FONT_HOST = /^fonts\.(googleapis|gstatic)\.com$/;

// A shell response is only usable if it is the page that was asked for. Signed
// out, "/" answers 303 → /login; fetch follows it and hands back the login page
// with `redirected: true`. Stored under "/" and served to a navigation, the
// browser refuses it (net::ERR_FAILED) — so such a response is never cached and
// never served.
const usable = (res) => !!res && res.ok && !res.redirected;

// Fetch every shell asset that has no usable cached copy. A redirected answer is
// skipped (not an error): the worker still installs, and the shell is picked up
// by the next signed-in page load (see the fetch handler). Any other failure
// rejects, like cache.addAll did.
function precache() {
  return caches.open(SHELL).then((cache) => Promise.all(ASSETS.map((asset) =>
    cache.match(asset).then((hit) => usable(hit) || fetch(asset).then((res) => {
      if (res.redirected) return;
      if (!res.ok) throw new TypeError("precache " + asset + ": " + res.status);
      return cache.put(asset, res);
    }))
  )));
}

self.addEventListener("install", (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;                 // writes are never the SW's job
  const url = new URL(req.url);

  // Data: let it reach the network; app.js falls back to the IndexedDB snapshot.
  if (url.origin === self.location.origin && url.pathname.startsWith("/api/")) return;

  // App shell: cache-first (ignore ?v= cache-bust query so versioned refs match).
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then((hit) => {
        if (usable(hit)) return hit;
        return fetch(req).then((res) => {
          // A page that loaded straight from the network: top up a shell the
          // install had to skip (signed out then, signed in now). No-op when complete.
          if (req.mode === "navigate" && usable(res)) event.waitUntil(precache().catch(() => {}));
          return res;
        }).catch(() =>
          caches.match("/index.html", { ignoreSearch: true }).then((shell) => usable(shell) ? shell : Response.error())
        );
      })
    );
    return;
  }

  // Google Fonts: runtime cache-first so the serif survives offline.
  if (FONT_HOST.test(url.host)) {
    event.respondWith(
      caches.open(SHELL).then((cache) =>
        cache.match(req).then((hit) =>
          hit || fetch(req).then((res) => { cache.put(req, res.clone()); return res; })
        )
      )
    );
  }
});
