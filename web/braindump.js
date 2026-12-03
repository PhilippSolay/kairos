// Kiros brain dump — the client half of "dictate → AI-sorted Inbox tasks".
//
// You open a box, say (or type) everything on your mind, and hit Sort. The server
// asks Claude to split the ramble into tasks and files them in the Inbox
// (POST /api/braindump — see docs/braindump.md). This file owns the modal:
//
//   compose ──Sort──▶ sorting ──▶ result  (what was added · Undo · Dump more)
//       ▲                │
//       └──── error ◀────┘   (the text is never lost: it stays in the box and is
//                             saved on the device; "Save as one task" always works)
//
// Two things make a flaky connection safe: every submission carries an id that is
// kept on the device, so a retry of the same text is replayed by the server rather
// than filed twice; and before treating a dump as unsent the modal asks the server
// whether it landed after all (POST /api/braindump/status — free).
//
// Dictation needs no code here: a <textarea> gets the OS keyboard mic (iOS) and
// any system dictation (macOS) for free.
//
// UMD shape (same as offline.js / shortcuts.js): the browser gets
// `window.kirosBraindump`; Node (node:test) can require the same file to
// unit-test the pure helpers. Nothing below touches the DOM at load time —
// app.js calls mount() once it knows whether the feature is on for this user.
"use strict";

(function (factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;   // node:test
  if (typeof window !== "undefined") window.kirosBraindump = api;               // browser
})(function () {
  const STORAGE_PREFIX = "kiros.braindump.";         // everything this file keeps on the device
  const DRAFT_KEY = STORAGE_PREFIX + "draft";
  const ATTEMPT_KEY = STORAGE_PREFIX + "attempt";
  const ATTEMPT_MAX_AGE_MS = 12 * 60 * 60 * 1000;   // a retry key older than this is not reused
  const DUMP_ID_RE = /^[a-f0-9]{8,32}$/;             // what the server accepts
  const MAX_CHARS = 6000;               // mirrors braindump.MAX_DUMP_CHARS — the server is the authority
  const HINT_FROM = MAX_CHARS - 500;    // count down only over the last stretch
  const FALLBACK_TITLE_MAX = 80;        // "Save as one task": title length before the rest moves to the notes
  const DRAFT_SAVE_MS = 400;
  // Lucide "mic" (the project's icons are the same 2px-stroke / 24px-grid family).
  const MIC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19v3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><rect x="9" y="2" width="6" height="13" rx="3"/></svg>';

  // ---- Pure helpers (unit-tested in braindump.test.js) -------------------------

  function defaultRandomBytes() {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes);
  }

  /**
   * A fresh idempotency key: 16 lowercase hex chars (the server accepts 8–32).
   * @param {() => number[]} [randomBytes] injectable for tests
   * @returns {string}
   */
  function newDumpId(randomBytes) {
    return (randomBytes || defaultRandomBytes)().map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Decide the id for a submission. Re-sending the SAME text after a failure reuses
   * the id, so if the first attempt actually landed the server replays it instead
   * of filing everything twice. Edited text is a new dump.
   * @param {{dumpId: string, text: string} | null} previous the last unfinished attempt
   * @param {string} text
   * @param {() => string} [makeId]
   * @returns {{dumpId: string, text: string}}
   */
  function planSubmission(previous, text, makeId) {
    const reuse = !!previous && previous.text === text;
    return { dumpId: reuse ? previous.dumpId : (makeId || newDumpId)(), text };
  }

  /**
   * The user's LOCAL calendar date as YYYY-MM-DD ("by Friday" is resolved against it;
   * the server may sit in another timezone).
   * @param {Date} [now]
   * @returns {string}
   */
  function localToday(now) {
    const d = now || new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  // A dump is private text, and one browser can serve several accounts. So what is
  // kept on the device is kept per account (scopedStorage), and signing out drops
  // all of it (forgetDevice).

  /**
   * A short, stable tag for an account: 8 hex chars (FNV-1a over its address). It
   * keeps the address itself out of the browser's key names.
   * @param {string} account
   * @returns {string}
   */
  function accountTag(account) {
    let hash = 0x811c9dc5;
    for (const ch of String(account).trim().toLowerCase()) {
      hash = Math.imul(hash ^ ch.codePointAt(0), 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  /**
   * A view of `storage` in which every key belongs to one account. Without an
   * account there is no view: a dump is never kept under a key that whoever signs
   * in next on this browser would read.
   * @param {Storage | null} storage
   * @param {string} account who is signed in (their address)
   * @returns {{getItem: Function, setItem: Function, removeItem: Function} | null}
   */
  function scopedStorage(storage, account) {
    if (!storage || typeof account !== "string" || !account.trim()) return null;
    const scoped = (key) => `${key}.${accountTag(account)}`;
    return {
      getItem: (key) => storage.getItem(scoped(key)),
      setItem: (key, value) => storage.setItem(scoped(key), value),
      removeItem: (key) => storage.removeItem(scoped(key)),
    };
  }

  /**
   * Drop every draft and unfinished dump kept on this device, whoever's they are.
   * @param {Storage | null} storage the browser's own (unscoped) storage
   */
  function forgetDevice(storage) {
    try {
      if (!storage) return;
      const kept = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && key.startsWith(STORAGE_PREFIX)) kept.push(key);
      }
      kept.forEach((key) => storage.removeItem(key));
    } catch (e) { /* blocked storage — then nothing was kept either */ }
  }

  // Drafts are a per-device convenience: storage can be missing or blocked
  // (private window, cleared site data), so every access is guarded.
  function readDraft(storage) {
    try { return (storage && storage.getItem(DRAFT_KEY)) || ""; } catch (e) { return ""; }
  }
  function writeDraft(storage, text) {
    try {
      if (!storage) return;
      if (text && text.trim()) storage.setItem(DRAFT_KEY, text);
      else storage.removeItem(DRAFT_KEY);
    } catch (e) { /* blocked storage — the modal works without drafts */ }
  }
  function clearDraft(storage) { writeDraft(storage, ""); }

  /** @param {object[]} tasks @returns {string} */
  function summary(tasks) {
    const n = tasks.length;
    if (!n) return "Couldn’t find anything to act on in that. Add a little more detail?";
    return `${n} task${n === 1 ? "" : "s"} added to your Inbox`;
  }

  /** "Company · Category · Project", skipping whatever a task doesn't have. */
  function crumbs(task) {
    const category = (task.frontName || "").split("—")[0].trim();
    return [task.company, category, task.group].filter(Boolean).join(" · ");
  }

  /** A task Claude couldn't place — it's in the Inbox, uncategorised. */
  function isUnsorted(task) { return !task.front; }

  /**
   * What to tell the user when a dump didn't go through. The server's own message
   * is already user-safe; everything else gets a calm line that says the text is kept.
   * @param {number} status HTTP status, 0 when the request never got an answer
   * @param {{error?: string} | null} body
   * @param {boolean} online
   * @returns {string}
   */
  function failureMessage(status, body, online) {
    if (!online) return "You’re offline. Your dump is saved on this device — sort it when you’re back online.";
    if (body && typeof body.error === "string" && body.error) return body.error;
    if (status === 0) return "Couldn’t reach Kiros. Your dump is saved on this device — try again.";
    if (status === 404) return "Brain dump isn’t available on this account.";
    if (status === 403) return "Your session went stale. Reload the page — your dump is saved on this device.";
    return `Something went wrong (${status}). Your dump is still here — try again.`;
  }

  /**
   * "Save as one task": the whole dump as a single Inbox task. A short dump is the
   * title; a long one gets a shortened title and keeps every word in the notes.
   * @param {string} text
   * @returns {{title: string, description: string}}
   */
  function fallbackTask(text) {
    const flat = String(text || "").replace(/\s+/g, " ").trim();
    if (flat.length <= FALLBACK_TITLE_MAX) return { title: flat, description: "" };
    const cut = flat.slice(0, FALLBACK_TITLE_MAX);
    const lastSpace = cut.lastIndexOf(" ");
    const head = lastSpace > FALLBACK_TITLE_MAX / 2 ? cut.slice(0, lastSpace) : cut;
    return { title: head.trimEnd() + "…", description: flat };
  }

  /**
   * The length counter: silent until the dump is getting long.
   * @param {number} length
   * @returns {{text: string, over: boolean}}
   */
  function lengthHint(length) {
    const plural = (n) => `${n} character${n === 1 ? "" : "s"}`;
    if (length > MAX_CHARS) return { text: `${plural(length - MAX_CHARS)} over — split it into two dumps`, over: true };
    if (length >= HINT_FROM) return { text: `${plural(MAX_CHARS - length)} left`, over: false };
    return { text: "", over: false };
  }

  // An unfinished submission, kept on the device so a retry reuses its id even after
  // the page was reloaded or the app suspended mid-sort. Without this, a dump whose
  // response was lost (but which the server did file) would be filed a second time.
  function readAttempt(storage, now) {
    try {
      const saved = JSON.parse((storage && storage.getItem(ATTEMPT_KEY)) || "null");
      if (!saved || typeof saved.text !== "string" || !saved.text || !DUMP_ID_RE.test(String(saved.dumpId))) return null;
      const age = (now === undefined ? Date.now() : now) - saved.at;
      return age >= 0 && age < ATTEMPT_MAX_AGE_MS ? { dumpId: saved.dumpId, text: saved.text } : null;
    } catch (e) { return null; }
  }
  function writeAttempt(storage, attempt, now) {
    try {
      if (!storage) return;
      if (!attempt) { storage.removeItem(ATTEMPT_KEY); return; }
      const at = now === undefined ? Date.now() : now;
      storage.setItem(ATTEMPT_KEY, JSON.stringify({ dumpId: attempt.dumpId, text: attempt.text, at }));
    } catch (e) { /* blocked storage — retries then simply get a fresh id */ }
  }

  /**
   * What to say after an Undo.
   * @param {number} removed tasks the server took back
   * @param {number} total tasks the dump had created
   * @param {boolean} inBox whether the text went straight back into the box
   * @returns {string}
   */
  function undoMessage(removed, total, inBox) {
    const kept = total - removed;
    const what = kept > 0 ? `Removed ${removed} — ${kept} left as is (already moved or done).` : "Undone.";
    return what + (inBox ? " Your dump is back in the box." : " Your text is kept for your next dump.");
  }

  // ---- DOM wiring (browser only; runs when app.js calls mount) -------------------

  let mounted = null;   // { open, close, forget } once mount() has run with the feature on

  function safeLocalStorage() {
    try { return window.localStorage; } catch (e) { return null; }   // throws where site data is blocked
  }

  /**
   * Wire the modal. `deps` are app.js's own functions, passed in so this file has
   * no hidden coupling to its globals:
   *   enabled     — the feature is on for this user (/api/me → braindump)
   *   account     — who is signed in (their address): drafts are kept per account
   *   csrf()      — the CSRF token to echo
   *   isOnline()  — false only when the browser knows it is offline
   *   refresh()   — re-render the open screen (new Inbox cards show at once)
   *   openTask(url)      — open a task in the editor by its url
   *   saveAsTask(fields) — create one Inbox task (works offline via the outbox)
   *   toast(msg) / toastAction(msg, label, fn)
   */
  function mount(deps) {
    const byId = (id) => document.getElementById(id);
    const root = byId("braindump"), fab = byId("fab-dump");
    if (!root || !fab) return;
    const helpRow = byId("sc-dump-row");
    fab.hidden = !deps.enabled;
    if (helpRow) helpRow.hidden = !deps.enabled;
    if (!deps.enabled) return;
    fab.innerHTML = MIC_ICON;
    let storage = scopedStorage(safeLocalStorage(), deps.account);   // null once the user signs out

    const card = root.querySelector(".dump-card");
    const compose = byId("dump-compose"), result = byId("dump-result");
    const ta = byId("dump-text"), count = byId("dump-count"), error = byId("dump-error");
    const sortBtn = byId("dump-sort"), asIsBtn = byId("dump-asis");
    const summaryEl = byId("dump-summary"), list = byId("dump-list"), undoBtn = byId("dump-undo");

    // phase   — what the card shows: compose · sorting · result
    // attempt — the unfinished submission {dumpId, text}; persisted, so a retry reuses its id
    // last    — the dump whose result is on the sheet {dumpId, text, count}; what Undo takes back
    // parked  — text handed back by an Undo while the box was busy; goes in when the box is free
    // error   — the message on screen; survives closing and reopening the modal
    const state = { phase: "compose", attempt: readAttempt(storage), last: null, parked: null,
                    error: null, undone: new Set(), draftTimer: null, returnFocus: null };

    function setPhase(phase) {
      state.phase = phase;
      const busy = phase === "sorting";
      compose.hidden = phase === "result";
      result.hidden = phase !== "result";
      card.classList.toggle("is-busy", busy);
      card.setAttribute("aria-busy", String(busy));
      ta.readOnly = busy;
      sortBtn.disabled = busy;
      sortBtn.setAttribute("aria-busy", String(busy));    // an icon button: the card's sweep bar shows the work
    }

    function setError(message, offerAsIs) {
      state.error = message ? { message, offerAsIs: !!offerAsIs } : null;
      error.textContent = message || "";
      error.hidden = !message;
      asIsBtn.hidden = !(message && offerAsIs);
    }

    function setAttempt(attempt) {
      state.attempt = attempt;
      writeAttempt(storage, attempt);
    }

    function updateCount() {
      const hint = lengthHint(ta.value.trim().length);
      count.textContent = hint.text;
      count.classList.toggle("over", hint.over);
    }

    function saveDraftNow() {
      clearTimeout(state.draftTimer);
      writeDraft(storage, ta.value);
    }
    function saveDraftSoon() {
      clearTimeout(state.draftTimer);
      state.draftTimer = setTimeout(() => writeDraft(storage, ta.value), DRAFT_SAVE_MS);
    }
    function emptyBox() {
      ta.value = "";
      saveDraftNow();
    }

    // An empty box takes text an Undo handed back first, then the saved draft.
    function fillBox() {
      if (ta.value) return;
      if (state.parked) { ta.value = state.parked; state.parked = null; saveDraftNow(); return; }
      ta.value = readDraft(storage);
    }

    async function post(path, payload) {
      let res;
      try {
        res = await fetch(path, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Kiros-CSRF": deps.csrf() },
          body: JSON.stringify(payload),
        });
      } catch (e) {
        return { status: 0, body: null };                       // never got an answer
      }
      if (res.status === 401) { location.href = "/login"; return { status: 401, body: null }; }
      let body = null;
      try { body = await res.json(); } catch (e) { /* a proxy error page, or a bare 404 */ }
      return { status: res.status, body };
    }
    const succeeded = (res) => res.status === 200 && !!res.body && res.body.ok === true;
    const online = () => deps.isOnline() !== false;

    // Did this dump land after all? Free on the server (no Claude call).
    async function probe(attempt) {
      const res = await post("/api/braindump/status", { dump_id: attempt.dumpId });
      return succeeded(res) && (res.body.tasks || []).length ? res.body : null;
    }
    const isPending = (attempt) => !!attempt && state.attempt === attempt && attempt.text === ta.value.trim();

    // The app may have been suspended or reloaded while a dump was sorting: the text
    // is back in the box, yet it may already be in the Inbox. Ask before showing it
    // as if nothing happened.
    async function recoverLostDump() {
      const attempt = state.attempt;
      if (state.phase !== "compose" || !isPending(attempt)) return;
      const landed = await probe(attempt);
      if (landed && state.phase === "compose" && isPending(attempt)) onFiled(landed, attempt.text);
    }

    function open() {
      if (!root.hidden) return;
      state.returnFocus = document.activeElement;
      if (state.phase === "result") setPhase("compose");         // that result was already seen
      fillBox();
      updateCount();
      root.hidden = false;
      ta.focus();     // synchronous, inside the tap: iOS only raises the keyboard (and its mic) then
      recoverLostDump();
    }

    function close() {
      if (root.hidden) return;
      root.hidden = true;
      const back = state.returnFocus;
      if (back && typeof back.focus === "function" && document.contains(back)) back.focus({ preventScroll: true });
    }

    function row(task) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dump-row";
      const main = document.createElement("span");
      main.className = "dump-row-main";
      const title = document.createElement("span");
      title.className = "dump-row-title";
      title.textContent = task.title;                            // textContent: model text is never markup
      const meta = document.createElement("span");
      meta.className = "dump-row-meta" + (isUnsorted(task) ? " unsorted" : "");
      meta.textContent = isUnsorted(task) ? ["No category yet", crumbs(task)].filter(Boolean).join(" · ") : crumbs(task);
      main.append(title, meta);
      btn.append(main);
      if (task.due) {
        const due = document.createElement("span");
        due.className = "dump-row-due";
        due.textContent = new Date(task.due + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
        btn.append(due);
      }
      btn.title = "Open this task";
      btn.onclick = () => { close(); deps.openTask(task.url); };
      return btn;
    }

    function onFiled(body, text) {
      const tasks = body.tasks || [];
      if (!tasks.length) {                                       // nothing actionable: keep the text, say so
        setPhase("compose");
        setError(summary(tasks), false);
        return;
      }
      const filed = { dumpId: body.dump_id, text, count: tasks.length };
      setAttempt(null);
      state.last = filed;
      emptyBox();
      setError("", false);
      updateCount();
      summaryEl.textContent = summary(tasks);
      list.replaceChildren(...tasks.map(row));
      undoBtn.disabled = false;
      setPhase("result");
      deps.refresh();
      // Closed while it sorted → still say what happened. The Undo is bound to THIS dump.
      if (root.hidden) deps.toastAction(summary(tasks), "Undo", () => undo(filed));
    }

    async function submit() {
      if (state.phase !== "compose") return;
      const text = ta.value.trim();
      if (!text) { setError("Say or type something first.", false); ta.focus(); return; }
      if (text.length > MAX_CHARS) { setError(lengthHint(text.length).text + ".", false); return; }
      saveDraftNow();
      if (!online()) { setError(failureMessage(0, null, false), true); return; }
      const attempt = planSubmission(state.attempt, text);
      setAttempt(attempt);
      setError("", false);
      setPhase("sorting");
      const res = await post("/api/braindump", { text, dump_id: attempt.dumpId, today: localToday() });
      if (succeeded(res)) { onFiled(res.body, text); return; }
      setPhase("compose");
      // While an earlier try is still running, filing the text another way would duplicate it.
      const stillRunning = !!res.body && res.body.kind === "in_progress";
      setError(failureMessage(res.status, res.body, online()), !stillRunning);
      if (root.hidden) deps.toast("Brain dump didn’t go through — it’s saved, open it to retry.");
    }

    // Put an undone dump's text back. Straight into the box when that dump's result
    // is what's on screen, or the box is idle and empty; otherwise it is parked so it
    // never overwrites (or gets wiped by) a newer dump in progress.
    function restoreText(target) {
      const onSheet = state.phase === "result" && state.last === target;
      const idle = state.phase === "compose" && !ta.value.trim();
      if (!onSheet && !idle) {
        state.parked = state.parked ? state.parked + "\n" + target.text : target.text;
        return false;
      }
      ta.value = target.text;
      saveDraftNow();
      setPhase("compose");
      updateCount();
      return true;
    }

    async function undo(target) {
      if (!target || state.undone.has(target.dumpId)) return;
      state.undone.add(target.dumpId);                           // claimed: a second tap (button + toast) is a no-op
      const onSheet = () => state.phase === "result" && state.last === target;
      if (onSheet()) undoBtn.disabled = true;
      const res = await post("/api/braindump/undo", { dump_id: target.dumpId });
      if (!succeeded(res)) {
        state.undone.delete(target.dumpId);                      // nothing was removed — Undo stays available
        if (onSheet()) undoBtn.disabled = false;
        deps.toast(failureMessage(res.status, res.body, online()));
        return;
      }
      const inBox = restoreText(target);
      if (state.last === target) state.last = null;
      deps.refresh();
      deps.toast(undoMessage(res.body.removed, target.count, inBox));
    }

    async function saveAsIs() {
      const text = ta.value.trim();
      const task = fallbackTask(text);
      if (!task.title || asIsBtn.disabled) return;
      asIsBtn.disabled = true;
      try {
        // If a sort of this very text was tried, it may have landed without us hearing
        // back — in which case filing it again as one task would duplicate it.
        const attempt = state.attempt;
        const landed = attempt && attempt.text === text ? await probe(attempt) : null;
        if (landed) { onFiled(landed, text); return; }
        await deps.saveAsTask({ title: task.title, description: task.description, front: "", group: "", est: "1h" });
      } catch (e) {
        setError("Couldn’t save it. Your dump is still here.", true);
        return;
      } finally {
        asIsBtn.disabled = false;
      }
      setAttempt(null);
      emptyBox();
      setError("", false);
      close();
      deps.refresh();
      deps.toast("Saved to your Inbox as one task.");
    }

    fab.onclick = open;
    root.querySelectorAll("[data-dumpclose]").forEach((b) => { b.onclick = close; });
    sortBtn.onclick = submit;
    asIsBtn.onclick = saveAsIs;
    undoBtn.onclick = () => undo(state.last);
    byId("dump-more").onclick = () => { setPhase("compose"); setError("", false); fillBox(); updateCount(); ta.focus(); };
    ta.addEventListener("input", () => { setError("", false); updateCount(); saveDraftSoon(); });
    ta.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); submit(); }
    });

    // Signing out: stop the pending draft save and keep nothing typed from here on.
    function forgetAccount() {
      clearTimeout(state.draftTimer);
      storage = null;
    }

    setPhase("compose");
    mounted = { open, close, forget: forgetAccount };
  }

  /** Open the modal — a no-op until mount() ran with the feature on. */
  function open() { if (mounted) mounted.open(); }
  /** Close it (restoring focus) — also what Esc calls, via app.js. */
  function close() { if (mounted) mounted.close(); }
  /**
   * The account is leaving this browser (sign-out, deactivation): drop every dump
   * kept on the device. Works whether or not the feature is on for this user.
   */
  function forget() {
    if (mounted) mounted.forget();
    forgetDevice(safeLocalStorage());
  }

  return {
    mount, open, close, forget,
    newDumpId, planSubmission, localToday, readDraft, writeDraft, clearDraft, readAttempt, writeAttempt,
    accountTag, scopedStorage, forgetDevice,
    summary, crumbs, isUnsorted, failureMessage, fallbackTask, lengthHint, undoMessage,
    STORAGE_PREFIX, DRAFT_KEY, ATTEMPT_KEY, ATTEMPT_MAX_AGE_MS, MAX_CHARS, FALLBACK_TITLE_MAX,
  };
});
