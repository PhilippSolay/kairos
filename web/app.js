// Kiros web — thin client. All scoring comes from the server (kiros.py). This file
// only fetches, renders, and fires the two write actions (capture, complete).
"use strict";

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function cookie(name) {
  const m = document.cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : "";
}
async function api(path, opts) {
  opts = opts || {};
  const method = (opts.method || "GET").toUpperCase();
  if (method === "POST") {
    // Double-submit CSRF: echo the kiros_csrf cookie in a header the server checks.
    opts.headers = Object.assign({ "X-Kiros-CSRF": cookie("kiros_csrf") }, opts.headers || {});
  }
  try {
    const res = await fetch(path, opts);
    if (res.status === 401) { location.href = "/login"; throw new Error("auth required"); }
    if (!res.ok) throw new Error(`${path} → ${res.status}`);
    const data = await res.json();
    setNetState(true);                                         // a real response → online
    if (method === "GET" && path === "/api/me") await confirmAccount(data);  // whose session → whose offline store
    if (method === "GET") kirosOffline.snapshotPut(path, data);  // remember for offline (best-effort)
    return data;
  } catch (err) {
    if (isOfflineError(err)) {
      // GET → serve the last snapshot so the app still opens offline.
      if (method === "GET") {
        const cached = await kirosOffline.snapshotGet(path);
        if (cached !== null) { setNetState(false); return cached; }
      }
      // Queueable write → enqueue + optimistically apply; the caller's reload re-renders it.
      if (method === "POST" && OFFLINE_WRITES.has(path)) {
        setNetState(false);
        const queued = await kirosOffline.queueWrite(path, JSON.parse(opts.body || "{}"));
        if (queued) return queued;                             // null → no known account to queue it for: the write fails
      }
    }
    throw err;
  }
}

// Writes safe to make offline — they round-trip through the outbox + replay. Other
// POSTs (structure edits, prefs, login) still fail offline rather than queue.
const OFFLINE_WRITES = new Set(["/api/complete", "/api/task/save", "/api/capture", "/api/reorder", "/api/task/delete"]);

// A rejected fetch (TypeError) — or a known-offline navigator — means unreachable.
function isOfflineError(err) {
  return err instanceof TypeError || !navigator.onLine;
}

// --- Status chip + sync -----------------------------------------------------
// One multi-state chip: synced (hidden — no noise) / offline / syncing / pending.
let netOnline = true;
let pendingCount = 0;
function refreshChip() {
  const pill = document.getElementById("net-pill");
  if (!pill) return;
  let state, text;
  if (kirosOffline.isDraining()) { state = "syncing"; text = "Syncing…"; }
  else if (!netOnline) { state = "offline"; text = pendingCount ? `Offline · ${pendingCount}` : "Offline"; }
  else if (pendingCount) { state = "pending"; text = `${pendingCount} to sync`; }
  else { state = "synced"; text = "Synced"; }
  pill.dataset.state = state;
  pill.hidden = state === "synced";
  const label = pill.querySelector(".net-label");
  if (label) label.textContent = text;
}
function setNetState(online) { netOnline = online; refreshChip(); }
function updatePending() {
  return kirosOffline.countOps().then((n) => { pendingCount = n; refreshChip(); return n; });
}

// Re-render the open screen — each loader re-fetches (offline: from the mutated
// snapshot; online: server truth, which also un-freezes the priority scores).
function reloadActiveView() { switchView(viewFromHash()); }

// Flush now: if offline, probe first; then drain the outbox and reconcile. Also
// the chip's tap action and what fires on reconnect (online event / app focus).
let syncing = false;
async function syncNow() {
  if (syncing || kirosOffline.isDraining()) return;
  syncing = true;
  try {
    if (!netOnline) { try { await api("/api/me"); } catch (e) { /* probe */ } }
    if (!netOnline) return;                                 // still offline → nothing to flush
    if (!pendingCount) { reloadActiveView(); return; }
    const r = await kirosOffline.drain();
    if (r.authFailed) { location.href = "/login"; return; }
    await updatePending();
    reloadActiveView();                                     // reconcile with server truth
  } finally {
    syncing = false;
  }
}

// Offline data is kept per account (offline.js), and only a fresh /api/me can say whose
// session this is — until then nothing is cached or queued. An account that has just
// been named may have writes waiting from before its last session expired: flush them
// (in the background — api() must not wait on IndexedDB). Never throws: best-effort.
async function confirmAccount(me) {
  try {
    if (!(await kirosOffline.identify(me && me.email))) return;
    updatePending().then(() => { if (netOnline && pendingCount) syncNow(); });
  } catch (e) { /* carry on without the offline store */ }
}

window.addEventListener("offline", () => setNetState(false));
window.addEventListener("online", () => { setNetState(true); syncNow(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && netOnline && pendingCount) syncNow(); });
kirosOffline.start();                      // note the login session this page belongs to, before any request
kirosOffline.setOnChange(updatePending);   // identify/queueWrite/drain/forget change the count → chip refreshes
const netPillEl = document.getElementById("net-pill");
if (netPillEl) netPillEl.addEventListener("click", syncNow);
const isWebUrl = (u) => /^https?:\/\//i.test(u || "");   // a real, clickable source link — not a local description key

let nowChoice = { energy: null, time: "" };

// --- Rendering --------------------------------------------------------------
function circleChip(t) {
  if (!t.avoidance || t.avoidance <= 0.3) return "";
  const days = t.ageDays != null ? `${t.ageDays} days` : "a while";
  return `<div class="circle-chip">you've circled this ${days} — that's the signal, not a reason to wait</div>`;
}

// Effort estimate as a readable label — time buckets pass through ("1h", "30m"),
// legacy size codes expand (S→small … XL→huge).
function effortLabel(est) {
  return est ? ({ S: "small", M: "medium", L: "big", XL: "huge" }[est] || est) : "";
}

// Calendar glyph — matches the editor's #ed-cal button.
const CAL_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`;

function focusCard(t, eyebrow) {
  const card = el("div", "card");
  const section = (t.frontName || t.front || "").split("—")[0].trim();
  const crumbs = [t.company, section].filter(Boolean).map(esc).join(" · ");
  const proj = t.group ? `<span class="frog-proj">${esc(t.group)}</span><span class="frog-sep">|</span>` : "";
  card.innerHTML = `
    <div class="eyebrow">${esc(eyebrow)}</div>
    ${crumbs ? `<div class="frog-crumbs">${crumbs}</div>` : ""}
    <h1 class="frog-title">${proj}<span class="frog-task">${esc(t.title)}</span></h1>
    ${circleChip(t)}
    <p class="frog-why">Start with just 2 minutes — open it and make the first move. That's the whole commitment.</p>
    <div class="frog-actions"></div>`;
  const actions = card.querySelector(".frog-actions");
  const start = el("button", "primary", "Start · 2 min");
  const done = el("button", "ghost done", "Done ✓");
  const cal = el("button", "frog-cal", CAL_ICON);
  cal.type = "button";
  cal.title = "Add to Apple Calendar (today, 2am)";
  cal.setAttribute("aria-label", "Add to Apple Calendar");
  start.onclick = (e) => { e.stopPropagation(); startTimer(actions, start); };
  done.onclick = (e) => { e.stopPropagation(); complete(t.raw); };
  cal.onclick = (e) => { e.stopPropagation(); addTaskToCalendar(t); };
  actions.append(start, done, cal);
  card.style.cursor = "pointer";
  card.onclick = () => openEditor(t);                         // tap card to edit (its buttons stop propagation)
  return card;
}

function startTimer(actions, startBtn) {
  let left = 120;
  const clock = el("span", "primary");
  clock.style.pointerEvents = "none";
  startBtn.replaceWith(clock);
  const tick = () => {
    const m = Math.floor(left / 60), s = String(left % 60).padStart(2, "0");
    clock.textContent = `${m}:${s}`;
    if (left-- <= 0) {
      clearInterval(id);
      clock.textContent = "2 min up — momentum's yours";
      clock.style.background = "var(--done)";
    }
  };
  tick();
  const id = setInterval(tick, 1000);
}

function renderProgress(p, hours) {
  const box = $("#day-progress");
  if (!p || !p.planned) { box.innerHTML = ""; return; }
  const dots = Array.from({ length: p.planned },
    (_, i) => `<i class="${i < p.done ? "on" : ""}"></i>`).join("");
  let label;
  if (p.dayComplete) label = "That's the day. ✓ Plan's done — rest counts as productive.";
  else if (p.done === 0) label = `Today's plan: ${p.planned} ${p.planned === 1 ? "thing" : "things"} — a right-sized day.`;
  else label = `${p.done} of ${p.planned} done.`;
  const hoursTag = hours ? ` · <span class="dp-hours ${hours > DAY_CAP_HOURS ? "over" : ""}">${fmtHours(hours)}</span>` : "";
  box.innerHTML = `<div class="dp-dots">${dots}</div><div class="dp-label">${label}${hoursTag}</div>`;
}

// Day effort: total hours of Today-status tasks; 8h fills the bar, over 8h turns red.
const DAY_CAP_HOURS = 8;
function fmtHours(h) { return (Number.isInteger(h) ? h : Number(h.toFixed(1))) + "h"; }
function renderDayEffort(hours) {
  const box = $("#day-effort");
  if (!hours) { box.innerHTML = ""; return; }
  const over = hours > DAY_CAP_HOURS;
  const pct = Math.min(100, (hours / DAY_CAP_HOURS) * 100);
  box.innerHTML = `<div class="de-track"><span class="de-fill ${over ? "over" : ""}" style="width:${pct}%"></span></div>`;
}

// Today screen — the tasks you put in the Today status, top 5 by priority (or your
// arranged order under Custom). The order is shared with the Board's Today column.
let todaySort = localStorage.getItem("kiros.todaySort") || "score";
function renderToday(data) {
  renderDayEffort(data.todayEffort || 0);
  renderProgress(data.todayProgress, data.todayEffort || 0);
  const frog = $("#frog");
  frog.innerHTML = "";
  const items = data.todayLane || [];
  const total = data.todayLaneTotal || 0;
  if (data.todayProgress && data.todayProgress.dayComplete) {
    frog.appendChild(el("div", "clean",
      `<div class="big">That's the day. ✓</div>
       <div>You cleared everything in Today. Closing the laptop is the productive move now.</div>`));
    $("#more").innerHTML = "";
    $("#hidden-note").textContent = "";
    return;
  }
  if (!items.length) {
    frog.appendChild(el("div", "clean",
      `<div class="big">Nothing set for today.</div>
       <div>Drop a task into the <strong>Today</strong> column on the Board to line up your day.</div>`));
    $("#more").innerHTML = "";
    $("#hidden-note").textContent = "";
    return;
  }
  frog.appendChild(focusCard(items[0], "Your one thing today"));

  const more = $("#more");
  more.innerHTML = "";
  // The rest of Today uses the Board card (with effort shown). Reorder lives on the
  // Board, so these are drag-free — tap to edit, hover/swipe to complete.
  items.slice(1).forEach((t) => more.appendChild(boardCard(t, { effort: true, drag: false })));

  const hidden = total - items.length;
  const arranged = todaySort === "manual" ? "Your arranged order — drag to reorder on the Board. " : "";
  $("#hidden-note").innerHTML = hidden > 0
    ? `${arranged}${hidden} more in Today — the top ${items.length} are up. Do #1 first.`
    : `${arranged}Do #1 before anything new.`;
}

// --- Manage (the dense workhorse) ------------------------------------------
const LANE_LABEL = { inbox: "Inbox", active: "Next Up", today: "Today", delegated: "Delegated", parking: "Parked", done: "Done" };
function laneLabel(lane) { return (uiPrefs.laneLabels && uiPrefs.laneLabels[lane]) || LANE_LABEL[lane] || lane; }
let mg = { tasks: [], fronts: [], companies: [], lanes: [], inbox: [], date: "" };
const mgFilter = { q: "", company: "", lanes: new Set(), sort: "score", dir: -1 };
let edRows = [];   // the list the editor's ◂ ▸ step through — set per view (table / board / matrix)
let edIndex = -1;  // index of the open task within edRows (-1 = new/intake task)

function fillDatalist(elm, values) {
  elm.innerHTML = values.map((v) => `<option value="${esc(v)}"></option>`).join("");
}
function fillSelect(sel, pairs, current, placeholder) {
  sel.innerHTML = "";
  const all = placeholder != null ? [["", placeholder], ...pairs] : pairs;
  all.forEach(([value, label]) => {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    if (current != null && value === current) o.selected = true;
    sel.appendChild(o);
  });
}

// --- Company filter: icon toggle (Board + Matrix) --------------------------
// Companies with a shipped icon in /icons. Others fall back to a text label.
const COMPANY_ICONS = new Set(["all", "atmosa", "personal", "studiosolay", "trueself"]);
// Curated company colour palette — low-arousal, warm clay family, consistent lightness.
// Offered in the Categories colour picker; users may also pick any custom colour.
// (Stats keeps its own COMPANY_PALETTE below for the deterministic by-order fallback.)
const CO_SWATCHES = [
  { nm: "Terracotta", hx: "#C56A4E" }, { nm: "Clay",   hx: "#D97757" }, { nm: "Amber",  hx: "#D6A75C" },
  { nm: "Ochre",      hx: "#C79468" }, { nm: "Olive",  hx: "#A0A25E" }, { nm: "Sage",   hx: "#8AAE7F" },
  { nm: "Pine",       hx: "#5F9E88" }, { nm: "Teal",   hx: "#5E9DA8" }, { nm: "Sky",    hx: "#7BA0C4" },
  { nm: "Indigo",     hx: "#8790CE" }, { nm: "Plum",   hx: "#B085BE" }, { nm: "Rose",   hx: "#CE8095" },
];
const COMPANY_COLOR_STYLES = new Set(["dot", "bar", "outline", "tint"]);   // keep in sync with kiros_web.py
// Set the card's colour var + gate class from its company; also tag the company for live re-colouring.
function applyCoColor(card, t) {
  card.dataset.company = t.company || "";
  const co = companyColor(t.company);
  if (co) { card.style.setProperty("--co", co); card.classList.add("has-co"); }
}
// The colour cue treatment is global; the body attribute drives the per-treatment CSS.
function applyCompanyColorStyle(style) {
  document.body.dataset.cocolor = COMPANY_COLOR_STYLES.has(style) ? style : "dot";
}
// Re-colour already-rendered cards for one company after its colour changes (no full re-render).
function recolorCompanyCards(label) {
  const co = companyColor(label);
  document.querySelectorAll(".t-card, .b-card").forEach((card) => {
    if (card.dataset.company !== label) return;
    if (co) { card.style.setProperty("--co", co); card.classList.add("has-co"); }
    else { card.style.removeProperty("--co"); card.classList.remove("has-co"); }
  });
}
// Treatment selector (Categories panel) — reflect + persist the global colour style.
function syncColorStyleUI() {
  const cur = uiPrefs.companyColorStyle || "dot";
  document.querySelectorAll("#costyle-seg .seg-btn").forEach((b) => b.classList.toggle("on", b.dataset.costyle === cur));
}
function initColorStyleSeg() {
  const seg = document.querySelector("#costyle-seg");
  if (!seg) return;
  seg.querySelectorAll(".seg-btn").forEach((b) => {
    b.onclick = () => {
      const style = b.dataset.costyle;
      uiPrefs.companyColorStyle = style;
      applyCompanyColorStyle(style);
      saveUiPrefs({ companyColorStyle: style });
      syncColorStyleUI();
    };
  });
}
// Symbol library for company/context icons (Feather-style; inherit currentColor).
const ICON_PATHS = {
  briefcase: '<rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/>',
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  heart: '<path d="M20.8 5.6a5 5 0 0 0-7.1 0L12 7.3l-1.7-1.7a5 5 0 1 0-7.1 7.1L12 21l8.8-8.3a5 5 0 0 0 0-7.1z"/>',
  star: '<polygon points="12 2 15 9 22 9.3 16.5 14 18.5 21 12 17 5.5 21 7.5 14 2 9.3 9 9"/>',
  zap: '<polygon points="13 2 4 14 11 14 10 22 20 9 13 9 13 2"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  coffee: '<path d="M18 8h1a4 4 0 0 1 0 8h-1"/><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/><line x1="6" y1="1.5" x2="6" y2="4.5"/><line x1="10" y1="1.5" x2="10" y2="4.5"/><line x1="14" y1="1.5" x2="14" y2="4.5"/>',
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  box: '<path d="M21 16V8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.3 7 12 12 20.7 7"/><line x1="12" y1="22" x2="12" y2="12"/>',
  bag: '<path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/>',
  dollar: '<line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.9"/><path d="M16 3.1a4 4 0 0 1 0 7.8"/>',
  target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
  sun: '<circle cx="12" cy="12" r="4.5"/><line x1="12" y1="1.5" x2="12" y2="3.5"/><line x1="12" y1="20.5" x2="12" y2="22.5"/><line x1="4" y1="4" x2="5.5" y2="5.5"/><line x1="18.5" y1="18.5" x2="20" y2="20"/><line x1="1.5" y1="12" x2="3.5" y2="12"/><line x1="20.5" y1="12" x2="22.5" y2="12"/><line x1="4" y1="20" x2="5.5" y2="18.5"/><line x1="18.5" y1="5.5" x2="20" y2="4"/>',
  leaf: '<path d="M11 20A7 7 0 0 1 4 13C4 7 9 4 20 3c-1 11-4 16-9 17z"/><path d="M4 21c4-6 8-9 13-10"/>',
  compass: '<circle cx="12" cy="12" r="10"/><polygon points="16.2 7.8 14 14 7.8 16.2 10 10 16.2 7.8"/>',
  feather: '<path d="M20.2 3.8a5.5 5.5 0 0 0-7.8 0L3 13.2V21h7.8l9.4-9.4a5.5 5.5 0 0 0 0-7.8z"/><line x1="16" y1="8" x2="2" y2="22"/>',
};
function icoSvg(key) {
  const p = ICON_PATHS[key];
  return p ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>` : "";
}
function companySlug(name) { return (name || "").toLowerCase().replace(/[^a-z0-9]+/g, ""); }

// Custom (user-uploaded) icons are stored in companyIcons as "custom:<id>" and
// rendered via <img src="/api/icon/<id>"> — same safe path as the shipped icons.
function isCustomIcon(v) { return typeof v === "string" && v.startsWith("custom:"); }
function customIconUrl(v) { return "/api/icon/" + encodeURIComponent(v.slice(7)); }
// If a stored icon file is gone (e.g. reaped orphan), degrade to the label text rather than a blank slot.
function coIconFallback(img) {
  const span = document.createElement("span");
  span.className = "co-text";
  span.textContent = img.getAttribute("alt") || "";
  img.replaceWith(span);
}
function customImg(v, alt, cls) {
  return `<img class="co-custom${cls ? " " + cls : ""}" src="${customIconUrl(v)}" alt="${esc(alt || "")}" draggable="false" onerror="coIconFallback(this)" />`;
}
// Inner glyph markup for a small icon slot — built-in (inline svg) or custom (<img>).
function iconInner(v) { return isCustomIcon(v) ? customImg(v) : icoSvg(v); }
const UPLOAD_GLYPH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 9 12 4 17 9"/><line x1="12" y1="4" x2="12" y2="16"/></svg>';

function companyGlyph(slug, label) {
  const chosen = (uiPrefs.companyIcons || {})[label];     // user-chosen icon wins
  if (isCustomIcon(chosen)) return customImg(chosen, label);
  if (chosen && ICON_PATHS[chosen]) return `<span class="co-ico">${icoSvg(chosen)}</span>`;
  return COMPANY_ICONS.has(slug)
    ? `<img src="/icons/icon_company_${slug}.svg" alt="${esc(label)}" draggable="false" />`
    : `<span class="co-text">${esc(label)}</span>`;
}

// Upload an .svg File, returns its server-side id. Validates client-side first for fast feedback.
async function uploadCompanyIcon(file) {
  if (!file) throw new Error("No file chosen.");
  const fname = (file.name || "").toLowerCase();
  if (file.type !== "image/svg+xml" && !fname.endsWith(".svg")) throw new Error("Please choose an .svg file.");
  if (file.size > 64 * 1024) throw new Error("SVG too large (max 64 KB)."); // mirrors server ICON_MAX_BYTES (kiros_web.py)
  const svg = await file.text();
  const res = await fetch("/api/icon", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Kiros-CSRF": cookie("kiros_csrf") },
    body: JSON.stringify({ svg }),
  });
  if (res.status === 401) { location.href = "/login"; throw new Error("auth required"); }
  let data = {};
  try { data = await res.json(); } catch (e) { /* fall through to generic error */ }
  if (!res.ok || !data.ok) throw new Error(data.error || "Upload failed.");
  return data.id;
}

// Shared icon picker: built-in glyphs + an "upload SVG" tile (which also previews a chosen custom icon).
function buildIconPicker(pickEl, current, onPick) {
  pickEl.innerHTML = "";
  Object.keys(ICON_PATHS).forEach((k) => {
    const b = el("button", "onb-ico" + (k === current ? " on" : ""));
    b.type = "button"; b.innerHTML = icoSvg(k); b.title = k;
    b.onclick = () => onPick(k);
    pickEl.appendChild(b);
  });
  const isCustom = isCustomIcon(current);
  const up = el("button", "onb-ico onb-ico-up" + (isCustom ? " on" : ""));
  up.type = "button";
  up.title = isCustom ? "Change custom icon" : "Upload your own SVG";
  up.innerHTML = isCustom ? iconInner(current) : UPLOAD_GLYPH;
  const file = document.createElement("input");
  file.type = "file"; file.accept = ".svg,image/svg+xml"; file.hidden = true;
  up.onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files && file.files[0];
    file.value = "";
    if (!f) return;
    try { onPick("custom:" + await uploadCompanyIcon(f)); }
    catch (e) { toast(e.message || "Upload failed."); }
  };
  up.appendChild(file);
  pickEl.appendChild(up);
}

// Shared colour picker: curated palette swatches + a custom colour tile + a "no colour" clear tile.
function buildColorPicker(pickEl, current, onPick) {
  pickEl.innerHTML = "";
  const cur = (current || "").toLowerCase();
  CO_SWATCHES.forEach((c) => {
    const b = el("button", "co-sw" + (cur === c.hx.toLowerCase() ? " on" : ""));
    b.type = "button"; b.title = c.nm; b.style.background = c.hx;
    b.onclick = () => onPick(c.hx);
    pickEl.appendChild(b);
  });
  const lbl = el("label", "co-sw co-sw-custom");
  lbl.title = "Custom colour";
  const inp = document.createElement("input");
  inp.type = "color"; inp.value = current || "#D97757";
  inp.oninput = () => onPick(inp.value);
  lbl.appendChild(inp);
  pickEl.appendChild(lbl);
  const clr = el("button", "co-sw co-sw-clear" + (cur ? "" : " on"), "⊘");
  clr.type = "button"; clr.title = "No colour";
  clr.onclick = () => onPick("");
  pickEl.appendChild(clr);
}
// Render an "All" + per-company icon toggle into `sel`, wired to mutate `state.company`.
function buildCompanyToggle(sel, state, onChange) {
  const box = $(sel);
  if (!box) return;
  const opts = [["", "All"], ...mg.companies.map((c) => [c, c])];
  box.innerHTML = opts.map(([val, label]) => {
    const slug = val === "" ? "all" : companySlug(val);
    const active = state.company === val;
    return `<button type="button" class="co-btn${active ? " is-active" : ""}" data-co="${esc(val)}" title="${esc(label)}" aria-pressed="${active}">${companyGlyph(slug, label)}</button>`;
  }).join("");
  box.onclick = (e) => {
    const btn = e.target.closest(".co-btn");
    if (!btn) return;
    state.company = btn.dataset.co;
    box.querySelectorAll(".co-btn").forEach((b) => {
      const on = b.dataset.co === state.company;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", on);
    });
    onChange();
  };
}

// --- Status filter: multi-select checkbox dropdown --------------------------
function buildLaneMenu() {
  const menu = $("#mg-lane .mg-dd-menu");
  const opts = [["", "All statuses"], ...mg.lanes.filter((l) => l !== "delegated").map((l) => [l, laneLabel(l)])];
  menu.innerHTML = opts.map(([val, label]) => {
    const checked = val === "" ? mgFilter.lanes.size === 0 : mgFilter.lanes.has(val);
    return `<button type="button" class="mg-dd-opt${checked ? " on" : ""}" role="option" aria-selected="${checked}" data-val="${esc(val)}"><span class="mg-check" aria-hidden="true"></span><span>${esc(label)}</span></button>`;
  }).join("");
}
function toggleLane(val) {
  if (val === "") mgFilter.lanes.clear();
  else if (mgFilter.lanes.has(val)) mgFilter.lanes.delete(val);
  else mgFilter.lanes.add(val);
  buildLaneMenu();
  updateLaneLabel();
  renderTable();
}
function updateLaneLabel() {
  const n = mgFilter.lanes.size;
  const text = n === 0 ? "All statuses"
    : n === 1 ? (laneLabel([...mgFilter.lanes][0]))
    : `${n} statuses`;
  $("#mg-lane .mg-dd-label").textContent = text;
}
// generic dropdown open/close (shared by the status filter and the sort control)
function closeDD(dd) {
  dd.querySelector(".mg-dd-menu").hidden = true;
  dd.classList.remove("open");
  dd.querySelector(".mg-dd-toggle").setAttribute("aria-expanded", "false");
}
function openDD(dd, open) {
  const menu = dd.querySelector(".mg-dd-menu");
  const willOpen = open != null ? open : menu.hidden;
  if (willOpen) document.querySelectorAll(".mg-dd").forEach((d) => { if (d !== dd) closeDD(d); });
  menu.hidden = !willOpen;
  dd.classList.toggle("open", willOpen);
  dd.querySelector(".mg-dd-toggle").setAttribute("aria-expanded", String(willOpen));
}

// --- Sort control (icon dropdown — replaces header-click sorting) -----------
const SORT_OPTIONS = [
  ["score", "Priority"], ["due", "Deadline"], ["title", "Task"],
  ["company", "Company"], ["est", "Effort"], ["importance", "Importance"], ["urgency", "Urgency"],
];
function buildSortMenu() {
  const menu = $("#mg-sort .mg-dd-menu");
  menu.innerHTML = SORT_OPTIONS.map(([key, label]) => {
    const on = mgFilter.sort === key;
    const arrow = on ? (mgFilter.dir === -1 ? " ↓" : " ↑") : "";
    return `<button type="button" class="mg-dd-opt${on ? " on" : ""}" role="option" aria-selected="${on}" data-sort="${key}"><span class="mg-check" aria-hidden="true"></span><span>${label}${arrow}</span></button>`;
  }).join("");
}
function updateSortLabel() {
  const opt = SORT_OPTIONS.find(([k]) => k === mgFilter.sort);
  $("#mg-sort .mg-dd-label").textContent = (opt ? opt[1] : "Sort") + (mgFilter.dir === -1 ? " ↓" : " ↑");
}
function setSort(key) {
  if (mgFilter.sort === key) mgFilter.dir *= -1;      // same field → flip direction
  else { mgFilter.sort = key; mgFilter.dir = DEFAULT_DIR[key] || 1; }
  buildSortMenu();
  updateSortLabel();
  renderTable();
}

async function loadManage() {
  mg = await api("/api/tasks");
  fillSelect($("#mg-company"), [["", "All companies"], ...mg.companies.map((c) => [c, c])], mgFilter.company);
  buildLaneMenu();
  updateLaneLabel();
  buildSortMenu();
  updateSortLabel();
  renderIntake();
  renderTable();
}

function renderIntake() {
  const box = $("#intake");
  box.innerHTML = "";
  if (!mg.inbox.length) return;
  box.appendChild(el("span", "intake-label", `Intake · ${mg.inbox.length} to refine`));
  mg.inbox.forEach((text) => {
    const chip = el("button", "intake-chip", esc(text));
    chip.type = "button";
    chip.title = "Refine into a real task";
    chip.onclick = () => openEditor(null, text);
    box.appendChild(chip);
  });
}

const EST_ORDER = { "30m": 1, "1h": 2, "90m": 2, "2h": 3, "4h": 4, "6h": 4, "8h": 5, "Split": 6, S: 1, M: 2, L: 4, XL: 6 };
const DEFAULT_DIR = { score: -1, urgency: -1, importance: -1 };  // numbers high-first; text/date A→Z

function sortValue(t, key) {
  switch (key) {
    case "company": return (t.company || "").toLowerCase();
    case "project": return (t.frontName || "").toLowerCase();
    case "group": return (t.group || "~~~").toLowerCase();
    case "title": return (t.title || "").toLowerCase();
    case "lane": return mg.lanes.indexOf(t.lane);
    case "score": return t.score || 0;
    case "urgency": return t.urgency || 0;
    case "importance": return t.importance || 0;
    case "due": return t.due || "9999-99-99";
    case "est": return EST_ORDER[t.est] || 2;
    case "delegate": return (t.delegate || "~~~").toLowerCase();  // blanks sort last
    default: return 0;
  }
}
function renderTable() {
  const list = $("#mg-list");
  list.innerHTML = "";
  // "done" is a pseudo-status: when selected it surfaces completed tasks (hidden otherwise)
  let rows = mgFilter.lanes.size
    ? mg.tasks.filter((t) => (t.done ? mgFilter.lanes.has("done") : mgFilter.lanes.has(t.lane)))
    : mg.tasks.filter((t) => !t.done);
  if (mgFilter.company) rows = rows.filter((t) => t.company === mgFilter.company);
  if (mgFilter.q) {
    const q = mgFilter.q.toLowerCase();
    rows = rows.filter((t) => `${t.title} ${t.frontName} ${t.delegate || ""}`.toLowerCase().includes(q));
  }
  rows.sort((a, b) => {
    const va = sortValue(a, mgFilter.sort), vb = sortValue(b, mgFilter.sort);
    return (va < vb ? -1 : va > vb ? 1 : 0) * mgFilter.dir;
  });
  edRows = rows;
  updateSortLabel();
  if (!rows.length) {
    list.appendChild(el("div", "mg-empty", "No tasks match. Try clearing a filter."));
    return;
  }
  rows.forEach((t) => list.appendChild(taskCard(t)));
}

// Shared card body. Left: row1 Company · Section, row2 Project | Task Name (same size/weight).
// Right (stacked): Status · Priority · Deadline. Status is omitted on the board (column = status).
function cardBody(t, showStatus, showEffort) {
  const overdue = t.due && t.due < mg.date ? "due-over" : "";
  const section = (t.frontName || t.front || "").split("—")[0].trim();
  const crumbs = [t.company, section].filter(Boolean).map(esc).join(" · ");
  const coDot = t.company ? `<span class="co-dot" aria-hidden="true"></span>` : "";   // colour cue (shown by CSS only in "dot" style + has-co)
  const flag = t.avoidance > 0.3 ? ` <span class="t-flag" title="circling back">↻</span>` : "";
  const link = isWebUrl(t.url) ? ` <a class="t-link" href="${esc(t.url)}" target="_blank" rel="noopener" title="Open source ↗" onclick="event.stopPropagation()">↗</a>` : "";
  const proj = t.group ? `<span class="t-proj">${esc(t.group)}</span><span class="t-sep">|</span>` : "";
  const due = t.due ? `<span class="t-due ${overdue}">${esc(relativeDue(t.due, mg.date))}</span>` : "";
  const effort = showEffort && t.est ? `<span class="t-est" title="Effort">${esc(effortLabel(t.est))}</span>` : "";
  const status = showStatus ? `<span class="lane lane-${t.lane}">${esc(laneLabel(t.lane))}</span>` : "";
  return `
    <div class="t-main">
      ${crumbs ? `<div class="t-crumbs">${coDot}${crumbs}</div>` : ""}
      <div class="t-line">${proj}<span class="t-task">${esc(t.title)}</span>${flag}${link}</div>
    </div>
    <div class="t-side">${status}<span class="t-prio" title="Priority score">${t.score ?? "·"}</span>${effort}${due}</div>`;
}
function taskCard(t) {
  const card = el("div", "t-card");
  card.innerHTML = cardBody(t, true);
  applyCoColor(card, t);
  card.onclick = () => openEditor(t);
  return card;
}

function relativeDue(due, todayStr) {
  if (!due) return "—";
  const days = Math.round((new Date(due + "T00:00:00") - new Date(todayStr + "T00:00:00")) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days < 0) return Math.abs(days) + "d ago";
  if (days <= 6) return days + " days";
  if (days <= 13) return "Next week";
  return new Date(due + "T00:00:00").toLocaleDateString("en-US", { month: "long", day: "numeric" });
}

// --- Edit / refine slide-over ----------------------------------------------
const SEG = { num5: ["1", "2", "3", "4", "5"], est: ["30m", "1h", "2h", "4h", "8h", "Split"], energy: ["low", "med", "high"] };
const SEG_CLEARABLE = { num5: true, energy: true, est: false };
const SVG = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/* ════════════════════════════════════════════════════════════════════════════
 * DELEGATE FEATURE — HIDDEN 2026-06-07 ("not using for now"). To RE-ENABLE,
 * undo these (engine is untouched: LANES/SECTION_KEYS still have "delegated",
 * the `## 🤝 Delegated` section, and focusable() still excludes it):
 *   1. STATUS (just below) — re-add after "today":
 *      { lane: "delegated", label: "Delegated", icon: SVG('<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/>') },
 *   2. BOARD_LANES — re-add "delegated" before "done".
 *   3. buildLaneMenu — remove the `.filter(l => l !== "delegated")`.
 *   4. taskCard — restore the delegate detail (`const deleg` + `${deleg}` in .t-foot).
 *   5. renderMatrix — remove the `&& t.lane !== "delegated"` filter.
 *   6. styles.css — remove `#ed-delegate-fld { display: none }`.
 * ════════════════════════════════════════════════════════════════════════════ */
const STATUS = [
  { lane: "parking", label: "Parked", icon: SVG('<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>') },
  { lane: "inbox", label: "Inbox", icon: SVG('<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>') },
  { lane: "active", label: "Next Up", icon: SVG('<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>') },
  { lane: "today", label: "Today", icon: SVG('<circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="4.93" y1="4.93" x2="6.34" y2="6.34"/><line x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line x1="2" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22" y2="12"/><line x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line x1="17.66" y1="6.34" x2="19.07" y2="4.93"/>') },
  { lane: "done", label: "Mark done", action: "complete", icon: SVG('<polyline points="20 6 9 17 4 12"/>') },
];
function buildStatusToggle(current) {
  const box = $("#ed-status");
  box.innerHTML = "";
  STATUS.forEach((s) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "seg-b seg-stat" + (s.action ? " seg-done" : "") + (s.lane === current ? " on" : "");
    b.title = s.label;
    b.setAttribute("aria-label", s.label);
    b.innerHTML = s.icon;
    b.onclick = () => {
      if (s.action === "complete") return completeFromEditor();
      const ef = $("#editor-panel").elements;
      ef.lane.value = s.lane;
      if (s.lane !== "delegated") ef.delegate.value = "";  // an assignee forces the delegated lane
      updateDelegateField(s.lane);
      box.querySelectorAll(".seg-b").forEach((x) => x.classList.remove("on"));
      b.classList.add("on");
      if (s.lane === "delegated") setTimeout(() => ef.delegate.focus(), 30);
      scheduleSave(true, 200);  // lane change = a move
    };
    box.appendChild(b);
  });
}
let saveTimer, delTimer;
let pendingMoved = false;          // 'moved' flag for a debounced save not yet fired
let lastSave = Promise.resolve();  // settles when the most recent save finishes

const segEl = (field) => document.querySelector(`#ed-toggles .seg[data-field="${field}"]`);
function segValue(field) {
  const on = segEl(field).querySelector(".seg-b.on");
  return on ? on.dataset.val : "";
}
function buildSegments(field, kind, value) {
  const box = segEl(field);
  box.innerHTML = "";
  SEG[kind].forEach((val) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "seg-b" + (String(value) === val ? " on" : "");
    b.textContent = val;
    b.dataset.val = val;
    b.onclick = () => {
      const cur = box.querySelector(".seg-b.on")?.dataset.val;
      const next = (SEG_CLEARABLE[kind] && cur === val) ? "" : val;
      box.querySelectorAll(".seg-b").forEach((x) => x.classList.toggle("on", x.dataset.val === next));
      scheduleSave(false, 250);
    };
    box.appendChild(b);
  });
}

function todayPlus(days) {
  const d = new Date();
  d.setDate(d.getDate() + Number(days));
  return d.toISOString().slice(0, 10);
}
function fmtNoYear(iso) {
  return new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
function updateDateChips(due) {
  let matched = false;
  document.querySelectorAll("#ed-dates .dchip[data-days]").forEach((c) => {
    const on = !!due && todayPlus(c.dataset.days) === due;
    c.classList.toggle("on", on);
    if (on) matched = true;
  });
  // the date button shows a custom (non-preset) deadline, year omitted
  const btn = $("#ed-date-btn");
  if (btn) {
    const custom = !!due && !matched;
    btn.classList.toggle("on", custom);
    btn.textContent = custom ? fmtNoYear(due) : "Date";
  }
}

// the "Delegate to" field only matters when the task is delegated — hide it otherwise
function updateDelegateField(lane) {
  const fld = $("#ed-delegate-fld");
  if (fld) fld.style.display = lane === "delegated" ? "" : "none";
}
// prev/next pager: step through the currently-shown task list without leaving the dialog
function updateEdNav() {
  const prev = $("#ed-prev"), next = $("#ed-next");
  if (!prev || !next) return;
  const usable = edIndex >= 0 && edRows.length > 1;
  prev.hidden = next.hidden = !usable;
  if (usable) {
    prev.disabled = edIndex <= 0;
    next.disabled = edIndex >= edRows.length - 1;
  }
}
function edStep(delta) {
  const i = edIndex + delta;
  if (i >= 0 && i < edRows.length) openEditor(edRows[i]);
}
function frontsForCompany(company) { return mg.fronts.filter((f) => f.surface === company); }
// Company → its Category options + its Project suggestions.
function populateFronts(company, selected) {
  fillSelect($("#ed-front"), frontsForCompany(company).map((f) => [f.code, f.name]), selected, "Select");
  fillDatalist($("#groups"), projectsForCompany(company));
}

// --- Projects belong to a company -------------------------------------------
// A Project (a task's `group`) has no registry: it belongs to the company its
// tasks are filed under — the same link the server uses to give a category-less
// task its project's company (kiros.task_company), which arrives as t.company.
// `skipRaw` leaves the open task out, so it can't vouch for its own project.
function projectIndex(skipRaw) {
  const idx = new Map();   // lowercased name → { name, companies: Set }
  (mg.tasks || []).forEach((t) => {
    const name = (t.group || "").trim();
    if (!name || (skipRaw && t.raw === skipRaw)) return;
    const key = name.toLowerCase();
    if (!idx.has(key)) idx.set(key, { name, companies: new Set() });
    if (t.company) idx.get(key).companies.add(t.company);
  });
  return idx;
}
// A company's projects, A–Z — every project when no company is picked.
function projectsForCompany(company) {
  return [...projectIndex().values()]
    .filter((p) => !company || p.companies.has(company))
    .map((p) => p.name)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}
function projectInfo(name, skipRaw) { return projectIndex(skipRaw).get((name || "").trim().toLowerCase()); }
// The one company a project belongs to — "" when it's new or spans several.
function companyForProject(name, skipRaw) {
  const p = projectInfo(name, skipRaw);
  return p && p.companies.size === 1 ? [...p.companies][0] : "";
}
// Is this a project of other companies only? (New / unlinked projects fit anywhere.)
function projectBelongsElsewhere(name, company, skipRaw) {
  const p = projectInfo(name, skipRaw);
  return !!(p && company && p.companies.size && !p.companies.has(company));
}

// --- Quick entry: structured task creation from the title field -------------
// Type "@" in the task name to fill Company › Category › Project inline. Each
// part is a typeahead; ":" / Enter / click commits it, lifts it into the field
// above, and advances to the next. Category & Project are created on the fly if
// they don't exist; Company must already exist. This is the inverse of the
// "Company: Category: Project: Task" string calSummary() emits for calendar.
const QE_STAGES = ["company", "category", "project"];
const QE_LABEL = { company: "Company", category: "Category", project: "Project" };
const qe = { active: false, stage: null, hi: 0, rows: [], busy: false };

function qeInput() { return $("#editor-panel").elements.title; }
function qeMenu() { return $("#qe-menu"); }
function qeCompany() { return $("#editor-panel").elements.company.value; }
function qeGroups() { return projectsForCompany(qeCompany()); }
function qeNext(stage) { return QE_STAGES[QE_STAGES.indexOf(stage) + 1]; }

function qeClose() {
  qe.active = false; qe.stage = null; qe.hi = 0; qe.rows = [];
  const m = qeMenu(); m.hidden = true; m.innerHTML = "";
}

// The current query = the structured body (after "@") up to the next ":".
function qeQuery() {
  const v = qeInput().value;
  const body = v.startsWith("@") ? v.slice(1) : v;
  const ci = body.indexOf(":");
  return (ci === -1 ? body : body.slice(0, ci)).trim();
}

// Candidate rows for a stage given the query. Category/Project gain a "Create …"
// row when nothing matches exactly (Company never creates — it must exist).
function qeCandidates(stage, q) {
  const low = q.toLowerCase();
  const exists = (list) => list.some((n) => n.toLowerCase() === low);
  if (stage === "company") {
    return mg.companies.filter((c) => c.toLowerCase().includes(low))
      .map((c) => ({ stage, value: c, label: c }));
  }
  if (stage === "category") {
    const co = qeCompany();
    const fronts = frontsForCompany(co);
    const rows = fronts.filter((f) => f.name.toLowerCase().includes(low))
      .map((f) => ({ stage, code: f.code, value: f.name, label: f.name }));
    if (co && q && !exists(fronts.map((f) => f.name))) {
      rows.push({ stage, create: true, value: q, label: `Create category “${q}”` });
    }
    return rows;
  }
  const groups = qeGroups();
  const rows = groups.filter((g) => g.toLowerCase().includes(low))
    .map((g) => ({ stage, value: g, label: g }));
  if (q && !exists(groups)) rows.push({ stage, create: true, value: q, label: `Create project “${q}”` });
  return rows;
}

function qeHighlight() {
  qeMenu().querySelectorAll(".qe-opt").forEach((r, i) => r.classList.toggle("hi", i === qe.hi));
}

function qeRender() {
  const m = qeMenu();
  qe.rows = qeCandidates(qe.stage, qeQuery());
  if (qe.hi >= qe.rows.length) qe.hi = Math.max(0, qe.rows.length - 1);
  m.innerHTML = "";
  m.appendChild(el("div", "qe-head", QE_LABEL[qe.stage]));
  if (!qe.rows.length) {
    m.appendChild(el("div", "qe-empty",
      qe.stage === "company" ? "No matching company" : "Keep typing a name…"));
  }
  qe.rows.forEach((c, i) => {
    const row = el("button", "qe-opt" + (i === qe.hi ? " hi" : "") + (c.create ? " qe-create" : ""), esc(c.label));
    row.type = "button"; row.setAttribute("role", "option");
    row.onmousedown = (e) => { e.preventDefault(); qeChoose(c); };
    row.onmouseenter = () => { qe.hi = i; qeHighlight(); };
    m.appendChild(row);
  });
  m.appendChild(el("div", "qe-hint", "↵ pick · Esc keep as title"));
  m.hidden = false;
}

// Resolve typed text to a candidate for the ":"/Enter path: prefer an exact
// match, then best filter match, then create (category/project only).
function qeResolve(stage, head) {
  const q = head.trim();
  if (!q) return { stage, skip: true };          // "::" or empty Enter → skip this part
  const rows = qeCandidates(stage, q);
  const exact = rows.find((r) => !r.create && r.value.toLowerCase() === q.toLowerCase());
  if (exact) return exact;
  if (stage === "company") return rows[0] || null;
  return rows.find((r) => r.create) || rows[0] || null;
}

async function qeCreateCategory(company, name) {
  if (!company) return "";
  try {
    const r = await api("/api/project/save", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ company, name, importance: 3 }),
    });
    if (r && r.code) {
      mg.fronts = [...mg.fronts, { code: r.code, name, surface: company, importance: 3, urgency: null, open: 0 }];
      return r.code;
    }
  } catch (e) { toast("Couldn’t add category."); }
  return "";
}

// Apply a chosen candidate to the field above. No save here — the title still
// holds the "@…" sentinel mid-flow; the terminal path saves with a clean title.
async function qeCommit(c) {
  if (c.skip) return;
  const f = $("#editor-panel").elements;
  if (c.stage === "company") {
    f.company.value = c.value;
    populateFronts(c.value, "");
  } else if (c.stage === "category") {
    let code = c.code;
    if (c.create) code = await qeCreateCategory(qeCompany(), c.value);
    if (code) populateFronts(qeCompany(), code);   // rebuilds with the new front + selects it
  } else {
    f.group.value = c.value;
    if (!f.company.value) {                  // project with no company → its company follows it
      const co = companyForProject(c.value, f.originalRaw.value);
      if (co) { f.company.value = co; populateFronts(co, ""); }
    }
  }
}

// Commit + advance (Enter / click): the whole current query is consumed, so the
// field resets to a bare "@" prompt for the next stage, or clears when done.
async function qeChoose(c) {
  await qeCommit(c);
  const input = qeInput();
  const next = qeNext(qe.stage);
  if (next) { qe.stage = next; qe.hi = 0; input.value = "@"; qeRender(); }
  else { qeClose(); input.value = ""; scheduleSave(false, 250); }
  input.focus();
}

// Leave structured mode, keeping whatever's typed (minus the "@") as the title.
function qeExitAsTitle() {
  const input = qeInput();
  input.value = input.value.replace(/^@/, "");
  qeClose();
  scheduleSave(false, 250);
}

// Entry point from the title field's input event. Returns true when it handled
// the event so the caller skips the raw-title save (we must not persist "@…").
function qeOnInput() {
  const input = qeInput();
  if (!qe.active) {
    if (!input.value.startsWith("@")) return false;
    qe.active = true; qe.stage = "company"; qe.hi = 0;
  }
  qeProcess();
  return true;
}

// Consume any completed ":"-delimited parts, then render the menu for the rest.
async function qeProcess() {
  if (qe.busy) return;
  qe.busy = true;
  try {
    const input = qeInput();
    while (qe.active) {
      const v = input.value;
      if (!v.startsWith("@")) { qeClose(); scheduleSave(false, 700); return; }  // "@" deleted → plain title
      const body = v.slice(1);
      const ci = body.indexOf(":");
      if (ci === -1) break;                          // still typing the current part
      const head = body.slice(0, ci);
      const rest = body.slice(ci + 1).replace(/^\s+/, "");
      const cand = qeResolve(qe.stage, head);
      if (!cand) { input.value = "@" + head; break; }   // company with no match → drop the ":"
      await qeCommit(cand);
      const next = qeNext(qe.stage);
      if (next) { qe.stage = next; qe.hi = 0; input.value = "@" + rest; }
      else { qeClose(); input.value = rest; scheduleSave(false, 250); return; }
    }
    if (qe.active) qeRender();
  } finally {
    qe.busy = false;
  }
}

function qeOnKeydown(e) {
  if (!qe.active) return;
  if (e.key === "ArrowDown") { e.preventDefault(); qe.hi = Math.min(qe.hi + 1, qe.rows.length - 1); qeHighlight(); return; }
  if (e.key === "ArrowUp") { e.preventDefault(); qe.hi = Math.max(qe.hi - 1, 0); qeHighlight(); return; }
  if (e.key === "Enter" || e.key === "Tab") {
    const c = qe.rows[qe.hi] || qeResolve(qe.stage, qeQuery());
    if (c) { e.preventDefault(); qeChoose(c); }
    return;
  }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); qeExitAsTitle(); }
}

// --- "/" quick fill: reuse the last Company › Category › Project -------------
// Type "/" as the first character of a task name to copy the Company, Category
// and Project of the task you last saved — for entering a run of tasks under the
// same front. Remembered per browser; checked against the live taxonomy so a
// since-deleted company or category is never resurrected.
const LAST_TAX_KEY = "kiros.lastTax";
let lastTax = null;
try { lastTax = JSON.parse(localStorage.getItem(LAST_TAX_KEY) || "null"); } catch (e) { lastTax = null; }

function rememberTax(company, front, group) {
  if (!company) return;
  lastTax = { company, front: front || "", group: group || "" };
  try { localStorage.setItem(LAST_TAX_KEY, JSON.stringify(lastTax)); } catch (e) { /* storage blocked — keep in memory */ }
}

// The remembered taxonomy, trimmed to what still exists. null = nothing usable.
function resolveLastTax() {
  if (!lastTax || !mg.companies.includes(lastTax.company)) return null;
  const front = frontsForCompany(lastTax.company).find((f) => f.code === lastTax.front);
  return { company: lastTax.company, front: front ? front.code : "", frontName: front ? front.name : "", group: lastTax.group || "" };
}

// From the title's input event. Returns true when it consumed a leading "/".
function slashOnInput() {
  const input = qeInput();
  if (!input.value.startsWith("/")) return false;
  const t = resolveLastTax();
  if (!t) {
    if (input.value === "/") toast("Nothing to reuse yet — save a task with a Company first.");
    return false;   // keep the "/" as plain title text
  }
  const f = $("#editor-panel").elements;
  f.company.value = t.company;
  populateFronts(t.company, t.front);
  f.group.value = t.group;
  input.value = input.value.slice(1);
  toast("↺ " + [t.company, t.frontName, t.group].filter(Boolean).join(" › "));
  scheduleSave(false, 700);
  return true;
}

function openEditor(t, rawText, lane) {
  const f = $("#editor-panel").elements;
  const company = t ? (t.company || "") : "";    // new task → no preselection (shows "Select")
  fillSelect($("#ed-company"), mg.companies.map((c) => [c, c]), company, "Select");
  populateFronts(company, t ? t.front : "");
  f.title.value = t ? t.title : (rawText || "");
  f.lane.value = t ? (t.lane || "active") : (lane || "inbox");   // new tasks land in Inbox, or a preselected column
  buildStatusToggle(f.lane.value);
  f.group.value = t ? (t.group || "") : "";
  f.due.value = t && t.due ? t.due : "";
  buildSegments("importance", "num5", t ? (t.importance ?? "") : "");
  buildSegments("urgency", "num5", t ? (t.urgency ?? "") : "");
  buildSegments("est", "est", t ? (t.est || "1h") : "1h");
  f.energy.value = t ? (t.energy || "") : "";  // hidden — preserved, not edited
  f.description.value = t ? (t.description || "") : "";
  f.delegate.value = t ? (t.delegate || "") : "";
  updateDelegateField(f.lane.value);
  edIndex = t ? edRows.indexOf(t) : -1;
  updateEdNav();
  f.url.value = t ? (t.url || "") : "";
  f.added.value = t ? (t.added || "") : "";
  f.avoid.value = t && t.avoid ? "true" : "";
  f.originalRaw.value = t ? t.raw : (rawText ? "- " + rawText : "");
  const src = $("#ed-source");
  if (t && isWebUrl(t.url)) { src.hidden = false; src.href = t.url; } else { src.hidden = true; }
  updateDateChips(f.due.value);
  resetDelete();
  qeClose();
  $("#ed-saved").textContent = "";
  $("#ed-tips").classList.remove("show");
  $("#editor").hidden = false;
  setTimeout(() => f.title.focus(), 40);
}

// Refresh whatever screen is open (plus the header WIP meter) so edits show immediately.
function refreshAfterEdit() {
  load().catch(() => {});   // WIP meter + Today
  const v = viewFromHash();
  if (v === "board") loadBoard().catch(() => {});
  else if (v === "matrix") loadMatrix().catch(() => {});
  else if (v === "manage") loadManage().catch(() => {});
  else if (v === "stats") loadStats().catch(() => {});
}

// Run any queued/in-flight save to completion before we read the board back.
function flushSave() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; return autoSave(pendingMoved); }
  return lastSave;
}

function closeEditor() {
  qeClose();
  $("#editor").hidden = true;
  flushSave().then(refreshAfterEdit, refreshAfterEdit);
}

function collectFields() {
  const f = $("#editor-panel").elements;
  return {
    title: f.title.value, front: f.front.value, group: f.group.value,
    importance: segValue("importance"), urgency: segValue("urgency"),
    est: segValue("est") || "1h", energy: f.energy.value,
    due: f.due.value, delegate: f.delegate.value, description: f.description.value,
    url: f.url.value, added: f.added.value, avoid: f.avoid.value,
  };
}
function autoSave(moved) {
  clearTimeout(saveTimer);
  saveTimer = null;
  const f = $("#editor-panel").elements;
  const fields = collectFields();
  if (!fields.title.trim()) { $("#ed-saved").textContent = "needs a name"; return Promise.resolve(); }
  rememberTax(f.company.value, fields.front, fields.group);   // source for the "/" quick fill
  $("#ed-saved").textContent = "saving…";
  lastSave = api("/api/task/save", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fields, lane: f.lane.value, originalRaw: f.originalRaw.value || null, moved: !!moved }),
  }).then((r) => { if (r && r.raw) f.originalRaw.value = r.raw; if (r && r.url !== undefined) f.url.value = r.url; $("#ed-saved").textContent = "saved ✓"; })
    .catch(() => { $("#ed-saved").textContent = "save failed"; });
  return lastSave;
}
function scheduleSave(moved, delay) {
  clearTimeout(saveTimer);
  pendingMoved = moved;
  $("#ed-saved").textContent = "…";
  saveTimer = setTimeout(() => autoSave(moved), delay);
}

function resetDelete() { const b = $("#ed-delete"); b.classList.remove("armed"); b.textContent = "Delete"; }
function armDelete() {
  const b = $("#ed-delete");
  if (b.classList.contains("armed")) return doDelete();
  b.classList.add("armed");
  b.textContent = "Confirm Delete";
  clearTimeout(delTimer);
  delTimer = setTimeout(resetDelete, 3000);
}
function doDelete() {
  const raw = $("#editor-panel").elements.originalRaw.value;
  const done = () => { $("#editor").hidden = true; refreshAfterEdit(); toast("Deleted."); };
  if (!raw) return done();
  api("/api/task/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ raw }) }).then(done);
}
function doIt() {
  clearTimeout(saveTimer);
  $("#editor-panel").elements.lane.value = "active";
  autoSave(true).then(() => { $("#editor").hidden = true; refreshAfterEdit(); toast("On it — moved to Next Up."); });
}
// Done is a terminal status: flush any pending edits, then mark the task complete.
function completeFromEditor() {
  clearTimeout(saveTimer);
  const f = $("#editor-panel").elements;
  if (!f.title.value.trim()) { $("#ed-saved").textContent = "needs a name first"; return; }
  autoSave(false).then(() => {
    const raw = f.originalRaw.value;
    const finish = () => { $("#editor").hidden = true; refreshAfterEdit(); toast("Done. One less open loop."); };
    if (!raw) return finish();
    return api("/api/complete", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ raw, done: true }),
    }).then(finish);
  });
}

// --- Add to Apple Calendar -------------------------------------------------
// Build a single-event .ics (today 02:00–02:30, floating local time) and
// download it. Opening the file on macOS/iOS hands it to Apple Calendar with
// a one-tap "Add". Floating time (no Z/TZID) = 2am wherever it's opened.
function icsEscape(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
}
function icsFold(line) {
  if (line.length <= 74) return line;
  let out = line.slice(0, 74), i = 74;
  while (i < line.length) { out += "\r\n " + line.slice(i, i + 73); i += 73; }
  return out;
}
function calSlug(s) {
  return (s || "task").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "task";
}
function calSummary(f) {
  const front = mg.fronts.find((x) => x.code === f.front.value);
  const section = front ? front.name.split("—")[0].trim() : "";
  // Company: Section: Project: Task — empty parts dropped so it never reads "A: : C".
  return [f.company.value, section, f.group.value, f.title.value.trim()].filter(Boolean).join(": ");
}
// Build + download a single-event .ics (today 02:00–02:30, floating local time).
function downloadIcs(title, summary, description) {
  const p2 = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const ymd = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}`;
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const uid = `kiros-${ymd}-${calSlug(title)}@kiros.local`;
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Kiros//Task//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${stamp}`,
    `DTSTART:${ymd}T020000`, `DTEND:${ymd}T023000`,
    `SUMMARY:${icsEscape(summary)}`,
  ];
  if (description) lines.push(`DESCRIPTION:${icsEscape(description)}`);
  lines.push("END:VEVENT", "END:VCALENDAR");
  const ics = lines.map(icsFold).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([ics], { type: "text/calendar;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url; a.download = `${calSlug(title)}.ics`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast("Calendar file ready — open it to add to Apple Calendar.");
}

// "Company: Section: Project: Task" — empty parts dropped — from a task object.
function taskCalSummary(t) {
  const section = (t.frontName || t.front || "").split("—")[0].trim();
  return [t.company, section, t.group, (t.title || "").trim()].filter(Boolean).join(": ");
}

// From the editor form (uses the in-progress field values + inline button feedback).
function addToCalendar() {
  const f = $("#editor-panel").elements;
  const title = f.title.value.trim();
  if (!title) { $("#ed-saved").textContent = "needs a name first"; return; }
  const desc = [f.description.value, isWebUrl(f.url.value) ? f.url.value : ""].filter(Boolean).join("\n\n");
  downloadIcs(title, calSummary(f), desc);
  const btn = $("#ed-cal"); btn.classList.add("ok");
  setTimeout(() => btn.classList.remove("ok"), 1500);
}

// From a task object (e.g. the Today focus card) — same single-event .ics as the editor.
function addTaskToCalendar(t) {
  const title = (t.title || "").trim();
  if (!title) return;
  const desc = [t.description, isWebUrl(t.url) ? t.url : ""].filter(Boolean).join("\n\n");
  downloadIcs(title, taskCalSummary(t), desc);
}

// --- Stats (a mirror, not a scoreboard) ------------------------------------
let statsRange = "week";

// Earthy palette — company gets a stable color by its order in the legend.
const COMPANY_PALETTE = ["#D97757", "#8AAE7F", "#C79468", "#7E9CC2", "#B98AC7", "#D9B557"];
// A company's colour: the user's explicit choice (Categories) wins everywhere. Otherwise
// Stats falls back to a stable hue by order (`companies` passed); cards show no cue ("").
function companyColor(name, companies) {
  const explicit = name && (uiPrefs.companyColors || {})[name];
  if (explicit) return explicit;
  if (!companies) return "";
  const i = companies.indexOf(name);
  return COMPANY_PALETTE[(i < 0 ? companies.length : i) % COMPANY_PALETTE.length];
}
function niceDate(iso) {
  if (!iso) return "";
  return new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

async function loadStats() {
  const d = await api("/api/stats?range=" + statsRange);
  const companies = d.companies || [];
  const open = d.open || { total: 0, byCompany: [], overdue: 0, oldestDays: 0, avoid: 0 };
  $("#st-total").textContent = d.total;
  $("#st-streak").textContent = d.streak || 0;
  $("#st-effort").textContent = d.effortDone ?? 0;
  $("#st-avg").textContent = d.activeDays ? (d.total / d.activeDays).toFixed(1) : "0";
  $("#st-best").textContent = d.best && d.best.count
    ? `🔥 Best day so far: ${d.best.count} finished · ${niceDate(d.best.date)}`
    : "";
  renderChart(d.byDay, companies);
  renderLegend(companies);
  renderBars("#st-company", d.byCompany, (r) => companyColor(r.company, companies));
  renderBars("#st-open-company", open.byCompany, "var(--circle)");
  renderSignals(open);
  $("#st-note").textContent = d.total
    ? "Up is what you shipped, down is what's still open — a mirror, not a scoreboard."
    : "Nothing finished in this range yet. Completed tasks land here.";
}

function shortDay(iso) {
  const d = new Date(iso + "T00:00:00");
  return statsRange === "month" ? String(d.getDate()) : d.toLocaleDateString("en-US", { weekday: "short" })[0];
}

// Diverging chart: finished stacked-by-company above the line, still-open below it.
function renderChart(byDay, companies) {
  const box = $("#st-chart");
  box.innerHTML = "";
  const max = Math.max(1, ...byDay.map((d) => Math.max(d.count, d.opened || 0)));
  byDay.forEach((d) => {
    const col = el("div", "dcol");
    const up = el("div", "dcol-up");
    companies.forEach((co) => {
      const n = (d.byCompany && d.byCompany[co]) || 0;
      if (!n) return;
      const seg = el("div", "dseg");
      seg.style.height = (n / max) * 100 + "%";
      seg.style.background = companyColor(co, companies);
      seg.title = `${niceDate(d.date)} · ${co}: ${n}`;
      up.appendChild(seg);
    });
    const down = el("div", "dcol-down");
    if (d.opened) {
      const ob = el("div", "dbar-open");
      ob.style.height = (d.opened / max) * 100 + "%";
      ob.title = `${niceDate(d.date)} · opened, still open: ${d.opened}`;
      down.appendChild(ob);
    }
    col.appendChild(up);
    col.appendChild(down);
    col.appendChild(el("div", "dx", shortDay(d.date)));
    box.appendChild(col);
  });
}

function renderLegend(companies) {
  const box = $("#st-legend");
  box.innerHTML = "";
  companies.forEach((co) => {
    const item = el("div", "leg-item");
    item.innerHTML = `<span class="leg-dot" style="background:${companyColor(co, companies)}"></span>${esc(co)}`;
    box.appendChild(item);
  });
  if (companies.length) {
    const o = el("div", "leg-item");
    o.innerHTML = `<span class="leg-dot leg-open"></span>still open`;
    box.appendChild(o);
  }
}

function renderSignals(open) {
  const box = $("#st-signals");
  box.innerHTML = "";
  const chips = [
    { n: open.total, label: "open loops" },
    { n: open.overdue, label: "overdue", warn: open.overdue > 0 },
    { n: (open.oldestDays || 0) + "d", label: "oldest waiting", warn: (open.oldestDays || 0) >= 7 },
    { n: open.avoid, label: "avoiding", warn: open.avoid > 0 },
  ];
  chips.forEach((c) => {
    const chip = el("div", "signal" + (c.warn ? " warn" : ""));
    chip.innerHTML = `<div class="signal-num">${c.n}</div><div class="signal-label">${c.label}</div>`;
    box.appendChild(chip);
  });
}

// fill may be a CSS color string or a (row) => color function.
function renderBars(boxSel, rows, fill) {
  const box = $(boxSel);
  box.innerHTML = "";
  if (!rows || !rows.length) { box.appendChild(el("div", "bar-empty", "—")); return; }
  const max = Math.max(1, ...rows.map((r) => r.count));
  rows.forEach((r) => {
    const color = typeof fill === "function" ? fill(r) : fill;
    const row = el("div", "bar-row");
    row.innerHTML = `<span class="bar-label">${esc(r.company)}</span><span class="bar-track"><span class="bar-fill" style="width:${Math.max(6, (r.count / max) * 100)}%;background:${color}"></span></span><span class="bar-count">${r.count}</span>`;
    box.appendChild(row);
  });
}

// --- Actions ----------------------------------------------------------------
async function load() {
  const data = await api("/api/board?todaySort=" + encodeURIComponent(todaySort));
  renderToday(data);
}

async function complete(raw) {
  await api("/api/complete", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ raw, done: true }),
  });
  toast("Done. One less open loop.");
  load();
}

async function capture(text) {
  const r = await api("/api/capture", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (r.ok) { toast("Captured. Back to it."); load(); }
}

async function runNow() {
  const r = await api("/api/now", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ energy: nowChoice.energy, time: nowChoice.time ? Number(nowChoice.time) : null }),
  });
  const box = $("#now-result");
  box.innerHTML = "";
  if (!r.pick) {
    box.appendChild(el("div", "clean",
      `<div class="big">Nothing fits that window.</div>
       <div>Capture the noise below, then pick the smallest real thing.</div>`));
    return;
  }
  box.appendChild(focusCard(r.pick, "Just this one"));
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.classList.remove("toast-action");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
}
// Toast carrying a single tap-action (e.g. Undo). Stays a little longer so the action is reachable.
function toastAction(msg, label, fn) {
  const t = $("#toast");
  t.innerHTML = "";
  t.appendChild(el("span", "toast-msg", esc(msg)));
  const btn = el("button", "toast-act", esc(label));
  btn.type = "button";
  btn.onclick = () => {
    t.classList.remove("show", "toast-action");
    clearTimeout(toastTimer);
    try { fn(); } catch (err) { toast("Couldn’t undo: " + err.message); }
  };
  t.appendChild(btn);
  t.classList.add("show", "toast-action");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show", "toast-action"), 5200);
}

// --- Wiring -----------------------------------------------------------------
// --- Structure (companies & projects) --------------------------------------
function openStructure() { renderStructure(); syncColorStyleUI(); $("#structure").hidden = false; }
function closeStructure() { $("#structure").hidden = true; }

function renderStructure() {
  const box = $("#struct-list");
  box.innerHTML = "";
  const groups = {};
  mg.companies.forEach((c) => { groups[c] = []; });
  mg.fronts.forEach((f) => { (groups[f.surface] = groups[f.surface] || []).push(f); });
  Object.keys(groups).forEach((company) => {
    const sec = el("div", "struct-co");
    const cur = (uiPrefs.companyIcons || {})[company];
    const hasIco = isCustomIcon(cur) || (cur && !!ICON_PATHS[cur]);
    const head = el("div", "struct-co-head");
    const icoBtn = el("button", "struct-co-ico" + (hasIco ? "" : " empty"));
    icoBtn.type = "button";
    icoBtn.title = "Choose icon";
    icoBtn.innerHTML = hasIco ? iconInner(cur) : "+";
    const picker = el("div", "onb-iconpick struct-iconpick");
    picker.hidden = true;
    buildIconPicker(picker, cur, (val) => {
      const icons = { ...(uiPrefs.companyIcons || {}) };
      icons[company] = val;
      uiPrefs.companyIcons = icons;
      saveUiPrefs({ companyIcons: icons });
      renderStructure();
      refreshCompanyToggles();      // show the new icon in the nav
    });
    const curColor = companyColor(company);
    const colorBtn = el("button", "struct-co-color" + (curColor ? "" : " empty"));
    colorBtn.type = "button";
    colorBtn.title = curColor ? "Change colour" : "Set colour";
    if (curColor) colorBtn.style.setProperty("--co", curColor);
    const colorPick = el("div", "struct-colorpick");
    colorPick.hidden = true;
    buildColorPicker(colorPick, curColor, (val) => {
      const colors = { ...(uiPrefs.companyColors || {}) };
      if (val) colors[company] = val; else delete colors[company];
      uiPrefs.companyColors = colors;
      saveUiPrefs({ companyColors: colors });
      recolorCompanyCards(company);
      renderStructure();
    });
    icoBtn.onclick = () => { picker.hidden = !picker.hidden; colorPick.hidden = true; };
    colorBtn.onclick = () => { colorPick.hidden = !colorPick.hidden; picker.hidden = true; };
    const nameIn = document.createElement("input");
    nameIn.className = "struct-co-name-in";
    nameIn.value = company;
    nameIn.title = "Rename company";
    nameIn.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); nameIn.blur(); } };
    nameIn.onchange = () => { const v = nameIn.value.trim(); if (v && v !== company) renameCompany(company, v); else nameIn.value = company; };
    const coDel = el("button", "struct-co-del", "×");
    coDel.type = "button"; coDel.title = "Remove company";
    coDel.onclick = () => removeCompany(company);
    head.append(icoBtn, colorBtn, nameIn, coDel);
    sec.append(head, picker, colorPick);
    groups[company].forEach((f) => {
      const row = el("div", "struct-proj");
      const nameIn = document.createElement("input");
      nameIn.className = "struct-pname-in";
      nameIn.value = f.name;
      nameIn.title = "Rename category";
      nameIn.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); nameIn.blur(); } };
      nameIn.onchange = () => {
        const v = nameIn.value.trim();
        if (v && v !== f.name) structurePost("/api/front/update", { code: f.code, name: v }, "Category renamed.");
        else nameIn.value = f.name;
      };
      const open = f.open || 0;
      const count = el("span", "struct-pcount", String(open));
      count.title = `${open} open task${open === 1 ? "" : "s"}`;
      const impSel = document.createElement("select");
      impSel.className = "struct-imp-sel";
      impSel.title = "Default importance for tasks in this category";
      impSel.innerHTML = [1, 2, 3, 4, 5].map((i) => `<option value="${i}"${i === f.importance ? " selected" : ""}>Importance ${i}</option>`).join("");
      impSel.onchange = () => structurePost("/api/front/update", { code: f.code, importance: impSel.value }, "Importance set.");
      const del = el("button", "struct-del", "×");
      del.title = "Delete category";
      del.onclick = () => deleteProject(f.code, f.name);
      row.append(nameIn, count, impSel, del);
      sec.appendChild(row);
    });
    const form = document.createElement("form");
    form.className = "struct-addproj";
    const opts = [1, 2, 3, 4, 5].map((i) => `<option value="${i}"${i === 3 ? " selected" : ""}>Importance ${i}</option>`).join("");
    form.innerHTML = `<input name="pname" class="in" type="text" autocomplete="off" placeholder="+ add category" />
      <select name="pimp" class="in struct-impsel">${opts}</select>
      <button class="ghost" type="submit">Add</button>`;
    form.onsubmit = (e) => { e.preventDefault(); addProject(company, e.target.pname.value, e.target.pimp.value); };
    sec.appendChild(form);
    box.appendChild(sec);
  });
}

async function structurePost(path, payload, msg) {
  await api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  toast(msg);
  await loadManage();   // refresh companies, fronts, table, edit dropdown
  renderStructure();
  refreshCompanyToggles();   // reflect company add/rename/delete in the nav filters
}

function addCompany(name) {
  if (name.trim()) structurePost("/api/company/save", { name }, "Company added.");
}
function addProject(company, name, importance) {
  if (name.trim()) structurePost("/api/project/save", { company, name, importance }, "Category added.");
}
function deleteProject(code, name) {
  if (confirm(`Delete category "${name}"? Its tasks keep their code but lose their category mapping.`)) {
    structurePost("/api/project/delete", { code }, "Category removed.");
  }
}
function renameCompany(oldName, newName) {
  const icons = { ...(uiPrefs.companyIcons || {}) };
  if (icons[oldName]) { icons[newName] = icons[oldName]; delete icons[oldName]; uiPrefs.companyIcons = icons; saveUiPrefs({ companyIcons: icons }); }
  const colors = { ...(uiPrefs.companyColors || {}) };
  if (colors[oldName]) { colors[newName] = colors[oldName]; delete colors[oldName]; uiPrefs.companyColors = colors; saveUiPrefs({ companyColors: colors }); }
  structurePost("/api/company/rename", { old: oldName, new: newName }, "Company renamed.");
}
// Promise-based replacement for window.confirm on irreversible actions: clear
// copy, a red action button, and Cancel focused by default — so a reflexive
// Enter or click can't fire the destructive path. Resolves true only on Remove.
function confirmDanger({ title, message, confirmLabel = "Remove" }) {
  return new Promise((resolve) => {
    const root = $("#confirm");
    const okBtn = $("#confirm-ok");
    const cancelBtn = $("#confirm-cancel");
    const scrim = root.querySelector(".editor-scrim");
    $("#confirm-title").textContent = title;
    $("#confirm-msg").innerHTML = message;            // caller escapes dynamic values via esc()
    okBtn.textContent = confirmLabel;
    let settled = false;
    const close = (val) => {
      if (settled) return;
      settled = true;
      root.hidden = true;
      okBtn.onclick = cancelBtn.onclick = scrim.onclick = null;
      document.removeEventListener("keydown", onKey);
      resolve(val);
    };
    const onKey = (e) => { if (e.key === "Escape") close(false); };
    okBtn.onclick = () => close(true);
    cancelBtn.onclick = () => close(false);
    scrim.onclick = () => close(false);
    document.addEventListener("keydown", onKey);
    root.hidden = false;
    cancelBtn.focus();                                // safe default — not the red button
  });
}

async function removeCompany(name) {
  // Cascading delete (company + all its categories). The styled red-button
  // confirm spells out the consequences; tasks keep their codes, backups recover.
  const projects = (mg.fronts || []).filter((f) => f.surface === name);
  const n = projects.length;
  const cats = n
    ? `<br><br>This also removes ${n} categor${n === 1 ? "y" : "ies"}: <strong>${projects.map((f) => esc(f.name)).join(", ")}</strong>.`
    : "";
  const ok = await confirmDanger({
    title: "Remove company?",
    message: `Remove the company <strong>${esc(name)}</strong> and all of its categories?${cats}`
      + `<br><br>Tasks keep their codes but lose their category mapping. This can't be undone from the app.`,
    confirmLabel: "Remove company",
  });
  if (!ok) return;
  const icons = { ...(uiPrefs.companyIcons || {}) };
  if (icons[name]) { delete icons[name]; uiPrefs.companyIcons = icons; saveUiPrefs({ companyIcons: icons }); }
  const colors = { ...(uiPrefs.companyColors || {}) };
  if (colors[name]) { delete colors[name]; uiPrefs.companyColors = colors; saveUiPrefs({ companyColors: colors }); }
  structurePost("/api/company/delete", { name }, "Company removed.");
}
function refreshCompanyToggles() {
  buildCompanyToggle("#bd-company", boardFilter, renderBoard);
  buildCompanyToggle("#mx-company", matrixFilter, renderMatrix);
}

// --- Matrix (projects on Importance × Urgency) -----------------------------
const matrixFilter = { company: "", lanes: new Set() };
async function loadMatrix() {
  mg = await api("/api/tasks");
  buildCompanyToggle("#mx-company", matrixFilter, renderMatrix);
  buildMxStatusMenu();
  updateMxStatusLabel();
  renderMatrix();
}
// Matrix status filter — same multi-select checkbox dropdown as Manage (excludes delegated/done)
function buildMxStatusMenu() {
  const menu = $("#mx-status .mg-dd-menu");
  const opts = [["", "All statuses"], ...mg.lanes.filter((l) => l !== "delegated" && l !== "done").map((l) => [l, laneLabel(l)])];
  menu.innerHTML = opts.map(([val, label]) => {
    const checked = val === "" ? matrixFilter.lanes.size === 0 : matrixFilter.lanes.has(val);
    return `<button type="button" class="mg-dd-opt${checked ? " on" : ""}" role="option" aria-selected="${checked}" data-val="${esc(val)}"><span class="mg-check" aria-hidden="true"></span><span>${esc(label)}</span></button>`;
  }).join("");
}
function toggleMxStatus(val) {
  if (val === "") matrixFilter.lanes.clear();
  else if (matrixFilter.lanes.has(val)) matrixFilter.lanes.delete(val);
  else matrixFilter.lanes.add(val);
  buildMxStatusMenu();
  updateMxStatusLabel();
  renderMatrix();
}
function updateMxStatusLabel() {
  const n = matrixFilter.lanes.size;
  $("#mx-status .mg-dd-label").textContent = n === 0 ? "All statuses"
    : n === 1 ? (laneLabel([...matrixFilter.lanes][0])) : `${n} statuses`;
}
const MX_IMP_ROWS = [5, 4, 3, 2, 1];   // top → bottom
const MX_URG_COLS = [1, 2, 3, 4, 5];   // left → right
const clamp5 = (n) => Math.max(1, Math.min(5, Math.round(Number(n) || 3)));

// 5×5 grid: bucket each task into its Importance×Urgency cell, list cells top-down / left-right.
function renderMatrix() {
  const matrix = $("#matrix");
  matrix.innerHTML = "";
  const frontBy = {};
  mg.fronts.forEach((f) => { frontBy[f.code] = f; });
  let tasks = mg.tasks.filter((t) => !t.done && t.lane !== "delegated");
  if (matrixFilter.company) tasks = tasks.filter((t) => t.company === matrixFilter.company);
  if (matrixFilter.lanes.size) tasks = tasks.filter((t) => matrixFilter.lanes.has(t.lane));

  const impOf = (t) => { const f = frontBy[t.front]; return clamp5(t.importance ?? (f && f.importance) ?? 3); };
  const urgOf = (t) => { const f = frontBy[t.front]; return clamp5(t.urgency ?? (f && f.urgency != null ? f.urgency : 3)); };
  const bucket = {};
  tasks.forEach((t) => { const k = impOf(t) + "-" + urgOf(t); (bucket[k] = bucket[k] || []).push(t); });

  edRows = [];   // editor ◂ ▸ steps through cells in reading order
  MX_IMP_ROWS.forEach((imp) => {
    MX_URG_COLS.forEach((urg) => {
      const cell = el("div", "m-cell");
      cell.dataset.imp = imp; cell.dataset.urg = urg;
      const items = (bucket[imp + "-" + urg] || []).sort((a, b) => (b.score || 0) - (a.score || 0));
      items.forEach((t) => { edRows.push(t); cell.appendChild(matrixItem(t)); });
      matrix.appendChild(cell);
    });
  });
}
function matrixItem(t) {
  const proj = t.group || t.frontName || t.company || "";
  const card = el("div", "m-item");
  card.title = proj ? `${proj} — ${t.title}` : t.title;   // full text on native hover-tooltip
  card.innerHTML = `<span class="mi-proj">${esc(proj)}</span><span class="mi-name">${esc(t.title)}</span>`;
  makeMatrixDraggable(card, t);
  return card;
}
// Drag a chip into another cell to re-bin its Importance×Urgency; a tap opens the editor.
// Mouse drags on move; touch needs a long-press (so a swipe still scrolls the cell).
function makeMatrixDraggable(card, t) {
  card.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const isTouch = e.pointerType === "touch";
    const id = e.pointerId, sx = e.clientX, sy = e.clientY;
    const srcCell = card.closest(".m-cell");
    let dragging = false, armed = !isTouch, ghost = null;
    const lp = isTouch ? setTimeout(() => { armed = true; card.style.touchAction = "none"; if (navigator.vibrate) navigator.vibrate(12); }, 250) : 0;

    const cellAt = (x, y) => {
      const vis = ghost && ghost.style.display;
      if (ghost) ghost.style.display = "none";
      const node = document.elementFromPoint(x, y);
      if (ghost) ghost.style.display = vis;
      return node && node.closest(".m-cell");
    };
    const begin = (ev) => {
      dragging = true;
      try { card.setPointerCapture(id); } catch (_) {}
      ghost = card.cloneNode(true);
      ghost.className = "m-item m-ghost";
      ghost.style.width = card.getBoundingClientRect().width + "px";
      document.body.appendChild(ghost);
      card.classList.add("dragging");
      paint(ev);
    };
    const paint = (ev) => {
      ghost.style.left = ev.clientX + "px";
      ghost.style.top = ev.clientY + "px";
      const cell = cellAt(ev.clientX, ev.clientY);
      document.querySelectorAll(".m-cell").forEach((c) => c.classList.toggle("drop-on", c === cell && c !== srcCell));
    };
    const move = (ev) => {
      const far = Math.hypot(ev.clientX - sx, ev.clientY - sy) > 6;
      if (!dragging) {
        if (!armed) { if (far) end(ev, true); return; }   // pre-long-press move on touch = scroll → bail
        if (!far && !isTouch) return;
        begin(ev);
      }
      ev.preventDefault();
      paint(ev);
    };
    // iOS WebKit ignores preventDefault on pointermove (and honours touch-action only as set at
    // gesture start), so it scrolls and fires pointercancel mid-drag — "starts dragging then
    // drops". A non-passive touchmove that preventDefaults once armed is what actually holds it.
    const blockScroll = (ev) => { if (armed) ev.preventDefault(); };
    const end = (ev, bail) => {
      clearTimeout(lp);
      document.removeEventListener("pointermove", move);
      document.removeEventListener("touchmove", blockScroll);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", cancel);
      const wasDragging = dragging;
      if (dragging && !bail) {
        const cell = cellAt(ev.clientX, ev.clientY);
        if (cell && cell !== srcCell) updateTaskImpUrg(t, Number(cell.dataset.imp), Number(cell.dataset.urg));
      }
      if (ghost) ghost.remove();
      card.classList.remove("dragging");
      document.querySelectorAll(".m-cell").forEach((c) => c.classList.remove("drop-on"));
      try { card.releasePointerCapture(id); } catch (_) {}
      card.style.touchAction = "";   // restore CSS pan-y (it was set to none once the drag armed)
      if (!wasDragging && !bail) openEditor(t);   // it was a tap
    };
    const up = (ev) => end(ev, false);
    const cancel = () => end(e, true);
    document.addEventListener("pointermove", move, { passive: false });
    document.addEventListener("touchmove", blockScroll, { passive: false });
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", cancel);
  });
}
async function updateTaskImpUrg(t, importance, urgency) {
  const fields = {
    title: t.title, front: t.front, group: t.group || "",
    importance, urgency, est: t.est || "1h", energy: t.energy || "", due: t.due || "",
    delegate: t.delegate || "", description: t.description || "",
    url: t.url || "", added: t.added || "", avoid: t.avoid ? "true" : "",
  };
  try {
    await api("/api/task/save", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields, lane: t.lane, originalRaw: t.raw, moved: false }) });
    toast("Set.");
    loadMatrix();
    load();
  } catch (err) {
    toast("Update failed: " + err.message);
  }
}

// --- Board (kanban by status) ----------------------------------------------
const boardFilter = { company: "", sort: localStorage.getItem("kiros.boardSort") || "score", dir: -1, q: "" };
const BOARD_SORT = [["score", "Priority"], ["due", "Deadline"], ["company", "Company"], ["manual", "Custom"]];
const BOARD_LANES = ["parking", "inbox", "active", "today", "done"];  // column order; "done" is the [x] flag (Delegated hidden for now)

// Feather-style icon per sort dimension — the toggle shows the active one (icons only).
const SORT_ICONS = {
  score: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
  due: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
  company: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="7" width="20" height="14" rx="2" ry="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>',
  manual: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>',
};
// Icon-only sort control: toggle = active dimension's icon + direction; menu = icon + label per option.
function buildSortDD(sel, options, state) {
  const dir = state.dir === -1 ? "↓" : "↑";
  const hasDir = (key) => key !== "manual";   // Custom is file order — no asc/desc
  const menu = $(sel + " .mg-dd-menu");
  menu.innerHTML = options.map(([key, label]) => {
    const on = state.sort === key;
    return `<button type="button" class="mg-dd-opt sort-opt${on ? " on" : ""}" role="option" aria-selected="${on}" data-sort="${key}"><span class="sort-glyph" aria-hidden="true">${SORT_ICONS[key] || ""}</span><span class="sort-opt-label">${label}</span>${on && hasDir(key) ? `<span class="sort-dir">${dir}</span>` : ""}</button>`;
  }).join("");
  const cur = options.find(([k]) => k === state.sort);
  const tog = $(sel + " .mg-dd-toggle");
  const togDir = hasDir(state.sort) ? `<span class="sort-dir" aria-hidden="true">${dir}</span>` : "";
  tog.innerHTML = `<span class="sort-glyph" aria-hidden="true">${SORT_ICONS[state.sort] || ""}</span>${togDir}`;
  tog.title = "Sort: " + (cur ? cur[1] : "Sort") + (hasDir(state.sort) ? " " + dir : "");
}
function setBoardSort(key) {
  if (key === "manual") boardFilter.sort = "manual";       // Custom = file order, no direction
  else if (boardFilter.sort === key) boardFilter.dir *= -1;
  else { boardFilter.sort = key; boardFilter.dir = DEFAULT_DIR[key] || 1; }
  localStorage.setItem("kiros.boardSort", boardFilter.sort);  // remember the arrangement across reloads
  buildSortDD("#bd-sort", BOARD_SORT, boardFilter);
  renderBoard();
}
async function loadBoard() {
  mg = await api("/api/tasks");
  buildCompanyToggle("#bd-company", boardFilter, renderBoard);
  buildSortDD("#bd-sort", BOARD_SORT, boardFilter);
  renderBoard();
}
// --- Completing a board card (hover Done button + swipe-right) ---------------
// Swipe geometry: arm on a clear rightward intent, commit past the threshold.
const SWIPE_ARM_PX = 8;      // horizontal travel before we treat the gesture as a swipe (not scroll/drag)
const SWIPE_DONE_PX = 76;    // travel needed to commit the completion
const SWIPE_MAX_PX = 132;    // how far the card follows the finger
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prefersReducedMotion = () =>
  !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);

// The calm part: collapse the card's slot so neighbours close the gap. Resolves when settled.
function collapseCard(card) {
  return new Promise((resolve) => {
    if (prefersReducedMotion()) { resolve(); return; }
    const h = card.getBoundingClientRect().height;
    card.style.maxHeight = h + "px";
    card.classList.add("b-collapsing");
    void card.offsetHeight;                                   // commit the start height before transitioning
    requestAnimationFrame(() => { card.style.maxHeight = "0px"; card.style.opacity = "0"; });
    let settled = false;
    const finish = () => { if (settled) return; settled = true; resolve(); };
    card.addEventListener("transitionend", (e) => { if (e.propertyName === "max-height") finish(); }, { once: true });
    setTimeout(finish, 520);                                  // never hang if transitionend is missed
  });
}

// Complete a task from the board: animate the card out, hit the API, refresh, offer Undo.
// mode: "button" (check + settle) | "swipe" (flick right toward Done, then settle).
async function completeCard(card, t, mode) {
  if (card.dataset.completing === "1") return;               // guard against swipe + click double-fire
  card.dataset.completing = "1";
  if (navigator.vibrate) navigator.vibrate(18);
  if (!prefersReducedMotion()) {
    if (mode === "swipe") {
      card.classList.add("b-swipe-commit");
      card.style.transform = "translateX(115%)";   // fly right, toward the Done column
      await sleep(150);
    } else {
      await sleep(170);                                       // let the check-pop land before the card leaves
    }
  }
  try {
    await api("/api/complete", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ raw: t.raw, done: true }) });
    await collapseCard(card);
    toastAction("Done. One less open loop.", "Undo", () => undoComplete(t));
    loadBoard();
    load();                                                   // Today mirrors the board's Today column
  } catch (err) {
    card.dataset.completing = "";
    card.classList.remove("b-swipe-commit");
    card.style.transform = "";
    toast("Couldn’t complete: " + err.message);
    loadBoard();
  }
}

// Reverse a just-completed task. Backend un-done returns it to "Next Up" (active lane).
async function undoComplete(t) {
  try {
    const doneRaw = t.raw.replace("[ ]", "[x]").replace("[X]", "[x]");
    await api("/api/complete", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ raw: doneRaw, done: false }) });
    toast("Brought back.");
    loadBoard();
    load();
  } catch (err) {
    toast("Undo failed: " + err.message);
    loadBoard();
  }
}

// opts.effort → show the effort estimate; opts.drag === false → no board drag-drop
// (Today reuses this card but reorders on the Board, so it only keeps tap + swipe).
function boardCard(t, opts = {}) {
  const card = el("div", "b-card");
  card.innerHTML = cardBody(t, false, opts.effort);   // status hidden on the board — the column IS the status
  applyCoColor(card, t);
  if (opts.drag === false) card.classList.add("b-static");
  if (!t.done) addDoneButton(card, t);   // hover-reveal complete affordance (desktop); swipe covers touch
  makeCardDraggable(card, t, { noDrag: opts.drag === false });
  return card;
}

// A circular "mark done" control, revealed on card hover. Click → check + settle into Done.
function addDoneButton(card, t) {
  card.classList.add("has-done");
  const btn = el("button", "b-done-btn");
  btn.type = "button";
  btn.title = "Mark done";
  btn.setAttribute("aria-label", "Mark done");
  btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.2 4.4L19 7"/></svg>`;
  btn.addEventListener("pointerdown", (e) => e.stopPropagation());   // don't start a card drag / tap-to-edit
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    btn.classList.add("checked");
    completeCard(card, t, "button");
  });
  card.appendChild(btn);
}

// A swipe committed toward a neighbouring column: the card flies off that way, its slot
// closes, and the task moves (moveTask toasts and reloads the board).
async function swipeToLane(card, t, lane, dir) {
  if (card.dataset.completing === "1") return;
  card.dataset.completing = "1";
  if (navigator.vibrate) navigator.vibrate(14);
  if (!prefersReducedMotion()) {
    card.classList.add("b-swipe-commit");
    card.style.transform = "translateX(" + (dir > 0 ? "115%" : "-115%") + ")";
    await sleep(150);
    await collapseCard(card);
  }
  await moveTask(t, lane);
}

// Move a task to another status by drag-drop. "done" column → complete (logs Stats);
// any lane → rebuild the task in that lane (clears assignee unless target is Delegated; un-dones if it was done).
// insertIdx (Custom sort only) drops the moved card into that exact slot of the target column.
async function moveTask(t, targetLane, insertIdx) {
  try {
    if (targetLane === "done") {
      await api("/api/complete", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw: t.raw, done: true }) });
    } else {
      const fields = {
        title: t.title, front: t.front, group: t.group || "",
        importance: t.importance ?? "", urgency: t.urgency ?? "",
        est: t.est || "1h", energy: t.energy || "", due: t.due || "",
        delegate: targetLane === "delegated" ? (t.delegate || "") : "",
        description: t.description || "", url: t.url || "", added: t.added || "", avoid: t.avoid ? "true" : "",
      };
      const res = await api("/api/task/save", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fields, lane: targetLane, originalRaw: t.raw, moved: true }) });
      if (insertIdx != null) {   // place it where it was dropped (server may reformat → use the returned raw)
        const order = laneRaws(targetLane);   // target's tasks (the moved card isn't here yet)
        order.splice(insertIdx, 0, (res && res.raw) || t.raw);
        await api("/api/reorder", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lane: targetLane, order }) });
      }
    }
    toast("Moved to " + laneLabel(targetLane) + ".");
    loadBoard();
    load();
  } catch (err) {
    toast("Move failed: " + err.message);
  }
}

// Persist a within-column reorder (Custom sort). `order` = the lane's task raws, new order.
async function reorderLane(lane, order) {
  try {
    await api("/api/reorder", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lane, order }) });
    loadBoard();
    load();   // Today mirrors the Board's Today column — keep it fresh
  } catch (err) {
    toast("Reorder failed: " + err.message);
  }
}

// A lane's task raws in current (file) order — the order cards render in under Custom sort.
function laneRaws(lane) {
  return mg.tasks.filter((x) => (lane === "done" ? x.done : x.lane === lane && !x.done)).map((x) => x.raw);
}
// Insertion index for a drop at vertical position y, among a column's cards (excluding the dragged one).
function dropIndexIn(col, y) {
  const cards = [...col.querySelectorAll(".b-card:not(.b-dragging)")];
  for (let i = 0; i < cards.length; i++) {
    const r = cards[i].getBoundingClientRect();
    if (y < r.top + r.height / 2) return i;
  }
  return cards.length;
}
// A thin accent line showing where the card will land (Custom sort drag).
let dropLine = null;
function hideDropLine() { if (dropLine) { dropLine.remove(); dropLine = null; } }
function showDropLine(col, y) {
  hideDropLine();   // remove first so card measurements below are line-free
  const body = col.querySelector(".board-col-body");
  if (!body) return;
  const cards = [...body.querySelectorAll(".b-card:not(.b-dragging)")];
  let ref = null;
  for (const c of cards) { const r = c.getBoundingClientRect(); if (y < r.top + r.height / 2) { ref = c; break; } }
  dropLine = el("div", "b-drop-line");
  body.insertBefore(dropLine, ref);   // ref null → appended at the end
}

// Pointer-based drag for a board card: mouse drags on move; touch needs a long-press
// (so a quick swipe still scrolls the board). A tap (no drag) opens the editor.
function makeCardDraggable(card, t, opts = {}) {
  const noDrag = opts.noDrag;   // tap + swipe still work; only board drag-drop is suppressed
  card.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const isTouch = e.pointerType === "touch";
    const id = e.pointerId, sx = e.clientX, sy = e.clientY;
    let dragging = false, armed = !isTouch && !noDrag, ghost = null;
    // Touch swipe. On the Board: right → the next column, left → the previous one (right of
    // Today is Done, which completes it). Elsewhere (the Today screen): right → complete.
    let swiping = false, swiped = false, swipeDir = 0;
    const onBoard = !!card.closest(".board-col");
    const source = t.done ? "done" : t.lane;
    const at = BOARD_LANES.indexOf(source);
    const nextLane = onBoard ? (at >= 0 ? BOARD_LANES[at + 1] || null : null) : (t.done ? null : "done");
    const prevLane = onBoard && at > 0 ? BOARD_LANES[at - 1] : null;
    const laneFor = (dx) => (dx > 0 ? nextLane : prevLane);
    const canSwipe = isTouch && !!(nextLane || prevLane);
    const lp = (isTouch && !noDrag) ? setTimeout(() => { armed = true; card.style.touchAction = "none"; if (navigator.vibrate) navigator.vibrate(12); }, 250) : 0;
    const swipeTo = (dx) => {
      const d = swipeDir > 0 ? Math.min(SWIPE_MAX_PX, Math.max(0, dx)) : Math.max(-SWIPE_MAX_PX, Math.min(0, dx));
      card.style.transform = "translateX(" + d + "px)";
      const p = Math.min(1, Math.abs(d) / SWIPE_DONE_PX);
      card.style.setProperty("--swipe-p", p.toFixed(3));
      const ready = Math.abs(d) >= SWIPE_DONE_PX;
      if (ready !== swiped && navigator.vibrate) navigator.vibrate(ready ? 14 : 6);   // tick crossing the line
      swiped = ready;
      card.classList.toggle("b-swipe-ready", ready);
    };

    const colAt = (x, y) => {
      const vis = ghost && ghost.style.display;
      if (ghost) ghost.style.display = "none";
      const node = document.elementFromPoint(x, y);
      if (ghost) ghost.style.display = vis;
      return node && node.closest(".board-col");
    };
    const begin = (ev) => {
      dragging = true;
      try { card.setPointerCapture(id); } catch (_) {}
      ghost = card.cloneNode(true);
      ghost.className = "b-card b-ghost";
      ghost.style.width = card.getBoundingClientRect().width + "px";
      document.body.appendChild(ghost);
      card.classList.add("b-dragging");
      paint(ev);
    };
    const paint = (ev) => {
      ghost.style.left = ev.clientX + "px";
      ghost.style.top = ev.clientY + "px";
      const col = colAt(ev.clientX, ev.clientY);
      document.querySelectorAll(".board-col").forEach((c) => c.classList.toggle("drop-on", c === col));
      // Custom sort: show where the card will slot in within the hovered column.
      const source = t.done ? "done" : t.lane;
      if (boardFilter.sort === "manual" && col && col.dataset.lane !== "done" && source !== "done")
        showDropLine(col, ev.clientY);
      else hideDropLine();
    };
    const move = (ev) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      // Swipe: a clear sideways flick toward a column that exists, before the long-press arms.
      if (canSwipe && !dragging && !armed && !swiping &&
          Math.abs(dx) > SWIPE_ARM_PX && Math.abs(dx) > Math.abs(dy) * 1.3 && laneFor(dx)) {
        swiping = true;
        swipeDir = dx > 0 ? 1 : -1;
        const target = laneFor(dx);
        clearTimeout(lp);                 // this gesture is a swipe, never a drag
        card.style.touchAction = "none";
        card.dataset.swipeLabel = target === "done" ? "✓ done"
          : swipeDir > 0 ? laneLabel(target) + " →" : "← " + laneLabel(target);
        card.classList.add("b-swiping");
        card.classList.toggle("b-swipe-move", target !== "done");
        card.classList.toggle("b-swipe-back", swipeDir < 0);
      }
      if (swiping) { ev.preventDefault(); swipeTo(dx); return; }
      const far = Math.hypot(dx, dy) > 6;
      if (!dragging) {
        if (!armed) {
          const swipeIntent = canSwipe && Math.abs(dx) > Math.abs(dy) && !!laneFor(dx);   // may still become a swipe
          if (far && !swipeIntent) end(ev, true);   // pre-long-press move on touch = scroll → bail
          return;
        }
        if (!far && !isTouch) return;
        begin(ev);
      }
      ev.preventDefault();
      paint(ev);
    };
    // iOS WebKit ignores preventDefault on pointermove (and honours touch-action only as set at
    // gesture start), so it scrolls and fires pointercancel mid-drag — "starts dragging then
    // drops". A non-passive touchmove that preventDefaults once armed (or swiping) is what holds it.
    const blockScroll = (ev) => { if (armed || swiping) ev.preventDefault(); };
    const end = (ev, bail) => {
      clearTimeout(lp);
      document.removeEventListener("pointermove", move);
      document.removeEventListener("touchmove", blockScroll);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", cancel);
      if (swiping) {
        card.classList.remove("b-swiping", "b-swipe-ready");
        try { card.releasePointerCapture(id); } catch (_) {}
        const target = swipeDir > 0 ? nextLane : prevLane;
        if (!bail && swiped && target === "done") {
          completeCard(card, t, "swipe");                 // commit → flick out + collapse + complete
        } else if (!bail && swiped) {
          swipeToLane(card, t, target, swipeDir);         // commit → flick out + collapse + move
        } else {
          card.classList.add("b-swipe-snap");             // under threshold → spring back
          card.style.transform = "";
          card.style.removeProperty("--swipe-p");
          const reset = () => { card.classList.remove("b-swipe-snap"); card.style.touchAction = ""; };
          card.addEventListener("transitionend", reset, { once: true });
          setTimeout(reset, 320);
        }
        return;
      }
      const wasDragging = dragging;
      if (dragging && !bail) {
        const col = colAt(ev.clientX, ev.clientY);
        const target = col && col.dataset.lane;
        const source = t.done ? "done" : t.lane;
        const manual = boardFilter.sort === "manual";
        if (target && manual && target !== "done" && source !== "done") {
          const idx = dropIndexIn(col, ev.clientY);
          if (target === source) {                 // reorder within the column
            const order = laneRaws(target).filter((r) => r !== t.raw);
            order.splice(idx, 0, t.raw);
            reorderLane(target, order);
          } else {                                  // move lanes, landing at the dropped slot
            moveTask(t, target, idx);
          }
        } else if (target && target !== source) {
          moveTask(t, target);
        }
      }
      hideDropLine();
      if (ghost) ghost.remove();
      card.classList.remove("b-dragging");
      document.querySelectorAll(".board-col").forEach((c) => c.classList.remove("drop-on"));
      try { card.releasePointerCapture(id); } catch (_) {}
      card.style.touchAction = "";   // restore CSS pan-y (it was set to none once the drag armed)
      if (!wasDragging && !bail) openEditor(t);   // it was a tap
    };
    const up = (ev) => end(ev, false);
    const cancel = () => end(e, true);
    document.addEventListener("pointermove", move, { passive: false });
    document.addEventListener("touchmove", blockScroll, { passive: false });
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", cancel);
  });
}
function startLaneRename(span, lane) {
  const wrap = el("div", "lane-rename");
  const input = el("input", "lane-rename-in");
  input.value = laneLabel(lane);
  const save = el("button", "lane-rename-save", "✓");
  save.title = "Save name";
  let done = false;
  const onDoc = (e) => { if (!wrap.contains(e.target)) finish(false); };   // click away → cancel
  const finish = (saveIt) => {
    if (done) return;
    done = true;
    document.removeEventListener("mousedown", onDoc, true);
    if (saveIt) {
      const v = input.value.trim();
      const labels = { ...(uiPrefs.laneLabels || {}) };
      if (v && v !== (LANE_LABEL[lane] || lane)) labels[lane] = v; else delete labels[lane];   // back-to-default clears
      uiPrefs.laneLabels = labels;
      saveUiPrefs({ laneLabels: labels });
    }
    renderBoard();   // re-render with the saved name, or revert on cancel
  };
  save.onclick = (e) => { e.stopPropagation(); finish(true); };
  input.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  };
  wrap.append(input, save);
  span.replaceWith(wrap);
  input.focus(); input.select();
  setTimeout(() => document.addEventListener("mousedown", onDoc, true), 0);
}
// Today column gets a total-effort pill: sum each card's server-provided effort
// (EST_EFFORT points, same "h" unit as the Today screen), coloured by day load —
// green under 7h, amber through 9h, red beyond.
const EFFORT_OK_MAX_H = 7, EFFORT_WARN_MAX_H = 9;
function effortPill(items) {
  const total = items.reduce((sum, t) => sum + (t.effort || 0), 0);
  if (!total) return null;
  const tier = total < EFFORT_OK_MAX_H ? "ok" : total <= EFFORT_WARN_MAX_H ? "warn" : "over";
  const pill = el("span", `board-effort ${tier}`, fmtHours(total));
  pill.title = "Total effort in this column";
  return pill;
}

function renderBoard() {
  const board = $("#board");
  const keepX = board.scrollLeft;   // phones show one column at a time: a re-render must not jump back to the first
  board.innerHTML = "";
  let tasks = mg.tasks;
  if (boardFilter.company) tasks = tasks.filter((t) => t.company === boardFilter.company);
  if (boardFilter.q) {
    const q = boardFilter.q.toLowerCase();
    tasks = tasks.filter((t) => `${t.title} ${t.frontName || ""} ${t.company || ""} ${t.group || ""} ${t.delegate || ""}`.toLowerCase().includes(q));
  }
  const manual = boardFilter.sort === "manual";   // Custom: keep KIROS.md file order (the arranged order)
  const cmp = (a, b) => {
    const va = sortValue(a, boardFilter.sort), vb = sortValue(b, boardFilter.sort);
    return (va < vb ? -1 : va > vb ? 1 : 0) * boardFilter.dir;
  };
  edRows = [];   // editor ◂ ▸ steps through the board in column order
  BOARD_LANES.forEach((lane) => {
    const col = el("div", "board-col");
    col.dataset.lane = lane;
    const items = lane === "done"
      ? tasks.filter((t) => t.done)
      : tasks.filter((t) => t.lane === lane && !t.done);
    if (!manual) items.sort(cmp);
    const head = el("div", "board-head");
    const labelSpan = el("span", `lane lane-${lane}`, esc(laneLabel(lane)));
    labelSpan.title = "Click to rename";
    labelSpan.onclick = () => startLaneRename(labelSpan, lane);
    const right = el("div", "board-head-right");
    const pill = lane === "today" ? effortPill(items) : null;   // Today column shows its total effort
    if (pill) right.appendChild(pill);
    right.appendChild(el("span", "board-count", String(items.length)));
    head.append(labelSpan, right);
    col.appendChild(head);
    const body = el("div", "board-col-body");
    if (!items.length) body.appendChild(el("div", "board-empty", "—"));
    else items.forEach((t) => { edRows.push(t); body.appendChild(boardCard(t)); });
    col.appendChild(body);
    if (lane !== "done") {   // "done" is a completion flag, not a lane you create into
      const add = el("button", "board-add", `${SVG('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>')}<span>Add task</span>`);
      add.type = "button";
      add.title = `Add a task to ${laneLabel(lane)}`;
      add.onclick = () => openEditor(null, null, lane);
      col.appendChild(add);
    }
    board.appendChild(col);
  });
  board.scrollLeft = keepX;
}

function switchView(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("is-active", b.dataset.view === name));
  const pick = document.getElementById("view-pick");
  if (pick && [...pick.options].some((o) => o.value === name)) pick.value = name;   // phones: the pill shows the view
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("is-active", v.id === "view-" + name));
  document.querySelectorAll(".vtools").forEach((v) => v.classList.toggle("is-active", v.dataset.view === name));  // header filter/sort follows the active view
  if (name !== "board") { clearBoardSearch(); setSearchOpen(false); }  // collapse + clear board search when leaving it
  document.body.classList.toggle("wide", name === "matrix");
  document.body.classList.toggle("full", name === "board");  // board spans the whole width
  document.getElementById("fab-new").style.display = name === "matrix" ? "none" : "";
  if (name === "manage") loadManage().catch((err) => toast("Manage failed: " + err.message));
  if (name === "board") loadBoard().catch((err) => toast("Board failed: " + err.message));
  if (name === "today") load().catch((err) => toast("Today failed: " + err.message));  // refresh Today-status list
  if (name === "stats") loadStats().catch((err) => toast("Stats failed: " + err.message));
  if (name === "matrix") loadMatrix().catch((err) => toast("Matrix failed: " + err.message));
}

// --- URL routing: each view gets a hash slug so a reload reopens the same screen ---
// (Phones excepted: they always open on Today — see the boot call at the bottom.)
const VIEWS = ["board", "matrix", "today", "now", "stats", "manage"];
const DEFAULT_VIEW = "board";
const PHONE_MQ = "(max-width: 640px)";   // the phone layout's breakpoint in styles.css
const isPhone = () => !!(window.matchMedia && matchMedia(PHONE_MQ).matches);
function viewFromHash() {
  const h = location.hash.replace(/^#\/?/, "");
  return VIEWS.includes(h) ? h : DEFAULT_VIEW;
}
window.addEventListener("hashchange", () => switchView(viewFromHash()));

let resizeTimer;
window.addEventListener("resize", () => {
  if (!document.getElementById("view-matrix").classList.contains("is-active")) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(renderMatrix, 150);
});

document.querySelectorAll(".tab").forEach((b) => b.onclick = () => { location.hash = b.dataset.view; });
const viewPick = document.getElementById("view-pick");
if (viewPick) viewPick.onchange = () => { location.hash = viewPick.value; };

// Manage wiring
$("#editor-panel").onsubmit = (e) => e.preventDefault();
// The (+) on a phone's Board adds to the column in view (the per-column "Add task" buttons are
// hidden there); anywhere else a new task lands in the Inbox. "In view" = the column showing the
// most of itself, so a half-finished swipe still picks the one you're looking at.
function fabLane() {
  if (!isPhone() || viewFromHash() !== "board") return "";
  const board = $("#board"), view = board.getBoundingClientRect();
  let lane = "", most = 0;
  board.querySelectorAll(".board-col").forEach((col) => {
    const r = col.getBoundingClientRect();
    const shown = Math.min(r.right, view.right) - Math.max(r.left, view.left);
    if (shown > most) { most = shown; lane = col.dataset.lane; }
  });
  return lane === "done" ? "" : lane;   // "done" is a completion flag, not a lane you create into
}
$("#fab-new").onclick = () => openEditor(null, null, fabLane());
document.querySelectorAll("[data-close]").forEach((b) => b.onclick = closeEditor);
$("#ed-delete").onclick = armDelete;
$("#ed-doit").onclick = doIt;
$("#ed-cal").onclick = addToCalendar;
$("#ed-prev").onclick = () => edStep(-1);
$("#ed-next").onclick = () => edStep(1);
$("#ed-info").onclick = () => $("#ed-tips").classList.add("show");
$("#ed-tips-x").onclick = () => $("#ed-tips").classList.remove("show");
// Changing Company re-files the task: its Category resets, and a Project of
// another company doesn't come along (projects belong to their company).
$("#ed-company").onchange = (e) => {
  const f = $("#editor-panel").elements;
  populateFronts(e.target.value);
  if (projectBelongsElsewhere(f.group.value, e.target.value, f.originalRaw.value)) f.group.value = "";
  scheduleSave(false, 250);
};
$("#ed-front").onchange = () => scheduleSave(false, 250);
{
  const ef = $("#editor-panel").elements;
  ef.title.oninput = () => { if (qeOnInput() || slashOnInput()) return; scheduleSave(false, 700); };
  ef.title.onkeydown = qeOnKeydown;
  ef.title.onblur = () => { if (qe.active) setTimeout(() => { if (qe.active) qeExitAsTitle(); }, 150); };
  ef.group.oninput = () => scheduleSave(false, 700);
  ef.group.onchange = () => {              // Project picked with no Company → fill in its company
    const co = ef.company.value ? "" : companyForProject(ef.group.value, ef.originalRaw.value);
    if (co) { ef.company.value = co; populateFronts(co, ""); }
  };
  ef.description.oninput = () => scheduleSave(false, 700);
  ef.delegate.oninput = () => scheduleSave(false, 700);
  ef.due.onchange = () => { updateDateChips(ef.due.value); scheduleSave(false, 250); };
}
document.querySelectorAll("#ed-dates .dchip[data-days]").forEach((c) => c.onclick = () => {
  const ef = $("#editor-panel").elements;
  ef.due.value = todayPlus(c.dataset.days);
  updateDateChips(ef.due.value);
  scheduleSave(false, 250);
});
$("#ed-date-btn").onclick = () => {
  const input = $("#ed-dateinput");
  if (input.showPicker) input.showPicker();
  else input.focus();
};
$("#mg-search").oninput = (e) => { mgFilter.q = e.target.value; renderTable(); };
$("#mg-company").onchange = (e) => { mgFilter.company = e.target.value; renderTable(); };
$("#mg-lane .mg-dd-toggle").onclick = (e) => { e.stopPropagation(); openDD($("#mg-lane")); };
$("#mg-lane .mg-dd-menu").onclick = (e) => {
  e.stopPropagation();  // clicks inside the menu are "inside" — don't let the outside-click handler close it
  const opt = e.target.closest(".mg-dd-opt");
  if (opt) { toggleLane(opt.dataset.val); openDD($("#mg-lane"), false); }
};
$("#mg-sort .mg-dd-toggle").onclick = (e) => { e.stopPropagation(); openDD($("#mg-sort")); };
$("#mg-sort .mg-dd-menu").onclick = (e) => {
  e.stopPropagation();
  const opt = e.target.closest(".mg-dd-opt");
  if (opt) { setSort(opt.dataset.sort); openDD($("#mg-sort"), false); }
};
// #bd-company / #mx-company are icon toggles now — their click handlers are wired in buildCompanyToggle().
$("#mx-status .mg-dd-toggle").onclick = (e) => { e.stopPropagation(); openDD($("#mx-status")); };
$("#mx-status .mg-dd-menu").onclick = (e) => {
  e.stopPropagation();
  const opt = e.target.closest(".mg-dd-opt");
  if (opt) { toggleMxStatus(opt.dataset.val); openDD($("#mx-status"), false); }
};
$("#bd-sort .mg-dd-toggle").onclick = (e) => { e.stopPropagation(); openDD($("#bd-sort")); };
$("#bd-sort .mg-dd-menu").onclick = (e) => {
  e.stopPropagation();
  const opt = e.target.closest(".mg-dd-opt");
  if (opt) { setBoardSort(opt.dataset.sort); openDD($("#bd-sort"), false); }
};
// Board search — icon expands into a 250px field; collapses when emptied.
const bdSearch = $("#bd-search");
const bdSearchInput = bdSearch.querySelector(".srch-input");
function setSearchOpen(open) {
  bdSearch.classList.toggle("open", open);
  if (open) bdSearchInput.focus();
}
function clearBoardSearch() {
  bdSearchInput.value = "";
  if (boardFilter.q) { boardFilter.q = ""; renderBoard(); }
}
bdSearch.querySelector(".srch-btn").onclick = () => {
  const willOpen = !bdSearch.classList.contains("open");
  setSearchOpen(willOpen);
  if (!willOpen) clearBoardSearch();
};
bdSearch.querySelector(".srch-clear").onclick = () => { clearBoardSearch(); bdSearchInput.focus(); };
bdSearchInput.oninput = (e) => { boardFilter.q = e.target.value; renderBoard(); };
bdSearchInput.onkeydown = (e) => { if (e.key === "Escape") { clearBoardSearch(); setSearchOpen(false); bdSearchInput.blur(); } };
bdSearchInput.onblur = () => { if (!bdSearchInput.value) setSearchOpen(false); };
document.addEventListener("click", () => document.querySelectorAll(".mg-dd").forEach(closeDD));

// --- Global keyboard shortcuts --------------------------------------------
// Single-key, no-modifier shortcuts for power use. They fire only when you're
// not typing in a field and no modifier is held, so browser/OS chords (Cmd+1,
// Ctrl+L, …) stay untouched. Esc always closes the topmost overlay, even when
// shortcuts are toggled off — that's basic dialog dismissal, not a binding.
const SHORTCUTS_KEY = "kiros.shortcuts";
let shortcutsOn = localStorage.getItem(SHORTCUTS_KEY) !== "0";   // default on

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}
function anyDropdownOpen() { return !!document.querySelector(".mg-dd .mg-dd-menu:not([hidden])"); }
function editorOpen() { return !$("#editor").hidden; }
// The settings-style modals share the .editor shell; #confirm is excluded — it runs its own Esc handler.
function settingsModalOpen() {
  return document.querySelector("#appearance:not([hidden]), #profile:not([hidden]), #timely:not([hidden]), #structure:not([hidden]), #shortcuts:not([hidden]), #braindump:not([hidden])");
}
// A layer that should suppress view/action keys (the editor is handled separately, before this is called).
function overlayBlocking() {
  return !!settingsModalOpen() || !$("#onboarding").hidden || !!document.querySelector(".account-menu.open");
}

function openShortcuts() { const cb = $("#sc-enabled"); if (cb) cb.checked = shortcutsOn; $("#shortcuts").hidden = false; }
function closeShortcuts() { $("#shortcuts").hidden = true; }

function focusBoardSearch() {
  if (viewFromHash() !== "board") { location.hash = "board"; setTimeout(() => setSearchOpen(true), 60); }  // let hashchange→switchView run first
  else setSearchOpen(true);
}

// Esc: dismiss the topmost overlay, innermost first. Returns true if it consumed the press.
function handleEscape() {
  const tips = $("#ed-tips");
  if (tips.classList.contains("show")) { tips.classList.remove("show"); return true; }
  if (anyDropdownOpen()) { document.querySelectorAll(".mg-dd").forEach(closeDD); return true; }
  if (editorOpen()) { closeEditor(); return true; }
  const modal = settingsModalOpen();
  if (modal && modal.id === "braindump") { kirosBraindump.close(); return true; }   // its own close restores focus
  if (modal) { modal.hidden = true; return true; }
  if (bdSearch.classList.contains("open")) { clearBoardSearch(); setSearchOpen(false); return true; }
  const am = $("#account-menu");
  if (am && am.classList.contains("open")) { am.classList.remove("open"); return true; }
  return false;
}

// Thin dispatcher: kirosShortcuts.decide() (pure, unit-tested in shortcuts.test.js)
// owns the decision table; here we only snapshot DOM state and run the action.
document.addEventListener("keydown", (e) => {
  const action = kirosShortcuts.decide(
    { key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, typing: isTypingTarget(e.target) },
    { confirmOpen: !$("#confirm").hidden, shortcutsOn, editorOpen: editorOpen(), overlayBlocking: overlayBlocking(), view: viewFromHash() }
  );
  if (!action) return;
  if (action.type === "escape") { handleEscape(); return; }   // no preventDefault — mirrors native Esc dismissal
  e.preventDefault();
  switch (action.type) {
    case "edStep": edStep(action.delta); break;
    case "help":   openShortcuts(); break;
    case "nav":    location.hash = action.view; break;
    case "new":    openEditor(null); break;
    case "dump":   kirosBraindump.open(); break;
    case "search": focusBoardSearch(); break;
    case "runNow": runNow(); break;
  }
});

document.querySelectorAll("#stats-range .seg-btn").forEach((b) => b.onclick = () => {
  statsRange = b.dataset.range;
  document.querySelectorAll("#stats-range .seg-btn").forEach((x) => x.classList.toggle("is-active", x === b));
  loadStats().catch((e) => toast("Stats failed: " + e.message));
});

// Today: Priority ⇄ Custom. Custom shows the Today list in the order arranged on the Board.
document.querySelectorAll("#today-sort .seg-btn").forEach((b) => {
  b.classList.toggle("is-active", b.dataset.tsort === todaySort);
  b.onclick = () => {
    todaySort = b.dataset.tsort;
    localStorage.setItem("kiros.todaySort", todaySort);
    document.querySelectorAll("#today-sort .seg-btn").forEach((x) => x.classList.toggle("is-active", x === b));
    load().catch((e) => toast("Today failed: " + e.message));
  };
});

$("#account-structure").onclick = openStructure;
$("#company-form").onsubmit = (e) => { e.preventDefault(); addCompany(e.target.coname.value); e.target.coname.value = ""; };
document.querySelectorAll("[data-sclose]").forEach((b) => b.onclick = closeStructure);
initColorStyleSeg();

// Keyboard shortcuts: menu opens the cheat-sheet (click bubbles → account menu closes); toggle persists locally.
$("#account-shortcuts").onclick = openShortcuts;
document.querySelectorAll("#shortcuts [data-kclose]").forEach((b) => b.onclick = closeShortcuts);
{
  const cb = $("#sc-enabled");
  if (cb) {
    cb.checked = shortcutsOn;
    cb.onchange = () => {
      shortcutsOn = cb.checked;
      try { localStorage.setItem(SHORTCUTS_KEY, shortcutsOn ? "1" : "0"); } catch (e) {}
    };
  }
}

document.querySelectorAll(".picker-row").forEach((row) => {
  row.querySelectorAll(".chip").forEach((chip) => {
    chip.onclick = () => {
      row.querySelectorAll(".chip").forEach((c) => c.classList.remove("is-active"));
      chip.classList.add("is-active");
      if (row.dataset.group === "energy") nowChoice.energy = chip.dataset.energy;
      else nowChoice.time = chip.dataset.time;
    };
  });
});

$("#now-go").onclick = runNow;

$("#capture").onsubmit = (e) => {
  e.preventDefault();
  const input = $("#capture-input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  capture(text);
};

// --- Appearance: theme / accent / background image -------------------------
// "" = the theme's own accent (gold on Dark, clay on Light, cyan→violet on Midnight).
const ACCENTS = ["", "#D4704F", "#E0A458", "#8AAE7F", "#6C8EBF", "#9B7EBD", "#C97B91"];
const LEGACY_DEFAULT_ACCENT = "#d97757";   // the old built-in default — read as "theme default"
const ACCENT_PROPS = ["--accent", "--accent-hover", "--accent-soft", "--accent-2"];
const THEME_COLORS = { light: "#F6F3EC", dark: "#17120D", midnight: "#080B1A" };
function normAccent(c) { return c && String(c).toLowerCase() !== LEGACY_DEFAULT_ACCENT ? c : ""; }
function accentVars(c) {
  return {
    "--accent": c,
    "--accent-hover": `color-mix(in srgb, ${c} 82%, #fff)`,
    "--accent-soft": `color-mix(in srgb, ${c} 15%, transparent)`,
    "--accent-2": `color-mix(in srgb, ${c} 68%, #000)`,
  };
}
let uiPrefs = { theme: "system", accent: "", bgColor: "", bgImage: null, bgOpacity: 0.2, companyIcons: {}, laneLabels: {}, companyColors: {}, companyColorStyle: "dot" };

function resolveTheme(pref) {
  return pref === "system"
    ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark")
    : pref;
}
function applyTheme(pref) {
  const t = resolveTheme(pref);
  document.documentElement.dataset.theme = t;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && THEME_COLORS[t]) meta.content = THEME_COLORS[t];
  try { localStorage.setItem("kiros-theme", pref); } catch (e) {}
}
function applyAccent(color) {
  color = normAccent(color);
  const root = document.documentElement.style;
  ACCENT_PROPS.forEach((p) => root.removeProperty(p));
  if (color) { const v = accentVars(color); Object.keys(v).forEach((k) => root.setProperty(k, v[k])); }
  try { color ? localStorage.setItem("kiros-accent", color) : localStorage.removeItem("kiros-accent"); } catch (e) {}
}
function applyBg(image, opacity) {
  const layer = $("#bg-layer");
  if (!layer) return;
  if (image) {
    layer.style.backgroundImage = `url(/api/bg?t=${Date.now()})`;
    layer.style.opacity = String(opacity != null ? opacity : 0.2);
  } else {
    layer.style.backgroundImage = "";
    layer.style.opacity = "0";
  }
}
function saveUiPrefs(patch) {
  uiPrefs = { ...uiPrefs, ...patch };
  return api("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) }).catch(() => {});
}
function isAppearanceCustomized() {
  const customAccent = !!normAccent(uiPrefs.accent);
  return !!(customAccent || uiPrefs.bgColor || uiPrefs.bgImage);
}
function syncAppearanceUI() {
  const pref = uiPrefs.theme || "system";
  document.querySelectorAll("#theme-seg button").forEach((b) =>
    b.classList.toggle("on", b.dataset.themePref === pref));
  const note = $("#theme-custom-note"); if (note) note.hidden = !isAppearanceCustomized();
  document.querySelectorAll("#accent-swatches .swatch[data-color]").forEach((s) =>
    s.classList.toggle("on", s.dataset.color === normAccent(uiPrefs.accent)));
  document.querySelectorAll("#bgcolor-swatches .swatch[data-bgcolor]").forEach((s) =>
    s.classList.toggle("on", s.dataset.bgcolor === uiPrefs.bgColor));
  const op = $("#bg-opacity");
  if (op) op.value = String(Math.round((uiPrefs.bgOpacity != null ? uiPrefs.bgOpacity : 0.2) * 100));
  const clear = $("#bg-clear-btn"); if (clear) clear.hidden = !uiPrefs.bgImage;
  const row = $("#bg-opacity-row"); if (row) row.hidden = !uiPrefs.bgImage;
  const reset = $("#appearance-reset"); if (reset) reset.hidden = !isAppearanceCustomized();
}
function buildSwatches() {
  const wrap = $("#accent-swatches");
  if (!wrap || wrap.childElementCount) return;
  ACCENTS.forEach((c) => {
    const b = el("button", "swatch");
    b.type = "button"; b.dataset.color = c;
    if (c) { b.style.background = c; b.title = c; } else { b.classList.add("swatch-theme"); b.title = "Theme default"; }
    b.onclick = () => { applyAccent(c); saveUiPrefs({ accent: c }); syncAppearanceUI(); };
    wrap.appendChild(b);
  });
  const custom = el("button", "swatch swatch-custom");
  custom.type = "button"; custom.title = "Custom color";
  const inp = el("input"); inp.type = "color"; inp.value = normAccent(uiPrefs.accent) || ACCENTS[1];
  inp.oninput = () => applyAccent(inp.value);
  inp.onchange = () => { saveUiPrefs({ accent: inp.value }); syncAppearanceUI(); };
  custom.appendChild(inp); wrap.appendChild(custom);
}

// Background color → derive a cohesive, readable palette from one color.
const BG_COLORS = ["#1A1815", "#14161B", "#211A15", "#1C1620", "#F6F3EC", "#ECE7DC", "#E9EEF2"];
const BGVARS = ["--bg", "--glow", "--surface", "--surface-2", "--text", "--muted", "--border", "--logo-filter", "--bg-art"];
function hexToRgb(hex) {
  hex = String(hex || "").replace("#", "");
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  const n = parseInt(hex || "0", 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function relLum([r, g, b]) { return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; }
function mixHex(hex, target, t) {
  const a = hexToRgb(hex), b = hexToRgb(target);
  return "#" + a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, "0")).join("");
}
function bgColorVars(color) {
  const light = relLum(hexToRgb(color)) > 0.55;   // light bg → dark text, and vice versa
  return {
    "--bg": color,
    "--glow": mixHex(color, "#ffffff", 0.04),
    "--surface": mixHex(color, "#ffffff", light ? 0.5 : 0.06),
    "--surface-2": mixHex(color, light ? "#000000" : "#ffffff", light ? 0.05 : 0.13),
    "--text": light ? "#1c1a17" : "#ECEAE3",
    "--muted": light ? "rgba(28,26,23,0.62)" : "rgba(236,234,227,0.6)",
    "--border": light ? "rgba(28,26,23,0.13)" : "rgba(236,234,227,0.1)",
    "--logo-filter": light ? "brightness(0) opacity(0.7)" : "none",
    "--bg-art": "none",   // a chosen bg color replaces the theme's light leaks
  };
}
function applyBgColor(color) {
  const root = document.documentElement.style;
  if (!color) {
    BGVARS.forEach((p) => root.removeProperty(p));
    try { localStorage.removeItem("kiros-bgcolor"); localStorage.removeItem("kiros-bgvars"); } catch (e) {}
  } else {
    const vars = bgColorVars(color);
    Object.keys(vars).forEach((k) => root.setProperty(k, vars[k]));
    try { localStorage.setItem("kiros-bgcolor", color); localStorage.setItem("kiros-bgvars", JSON.stringify(vars)); } catch (e) {}
  }
}
function buildBgColorSwatches() {
  const wrap = $("#bgcolor-swatches");
  if (!wrap || wrap.childElementCount) return;
  BG_COLORS.forEach((c) => {
    const b = el("button", "swatch");
    b.type = "button"; b.dataset.bgcolor = c; b.style.background = c; b.title = c;
    b.onclick = () => { applyBgColor(c); saveUiPrefs({ bgColor: c }); syncAppearanceUI(); };
    wrap.appendChild(b);
  });
  const custom = el("button", "swatch swatch-custom");
  custom.type = "button"; custom.title = "Custom background color";
  const inp = el("input"); inp.type = "color"; inp.value = uiPrefs.bgColor || BG_COLORS[0];
  inp.oninput = () => applyBgColor(inp.value);
  inp.onchange = () => { applyBgColor(inp.value); saveUiPrefs({ bgColor: inp.value }); syncAppearanceUI(); };
  custom.appendChild(inp); wrap.appendChild(custom);
}
function resizeImage(file, maxDim, cb) {
  const img = new Image();
  const url = URL.createObjectURL(file);
  img.onload = () => {
    URL.revokeObjectURL(url);
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
    const canvas = el("canvas"); canvas.width = w; canvas.height = h;
    canvas.getContext("2d").drawImage(img, 0, 0, w, h);
    cb(canvas.toDataURL("image/jpeg", 0.82));
  };
  img.onerror = () => { URL.revokeObjectURL(url); cb(null); };
  img.src = url;
}
function applyUiPrefs(p) {
  uiPrefs = { ...uiPrefs, ...(p || {}) };
  uiPrefs.accent = normAccent(uiPrefs.accent);
  applyTheme(uiPrefs.theme || "system");
  applyAccent(uiPrefs.accent || "");
  applyBgColor(uiPrefs.bgColor || "");
  applyBg(uiPrefs.bgImage, uiPrefs.bgOpacity);
  applyCompanyColorStyle(uiPrefs.companyColorStyle || "dot");
  syncAppearanceUI();
}
// Profile (name / password / deactivate). Raw fetch so we can surface the server's error text.
async function profPost(path, data) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Kiros-CSRF": cookie("kiros_csrf") },
    body: JSON.stringify(data),
  });
  const body = await res.json().catch(() => ({}));
  const ok = res.ok && !body.error;
  // Deactivated: the account is gone from this device, so its offline cache + queued writes go too
  // (done here, before the #prof-deact-go handler navigates away).
  if (ok && path === "/api/profile/deactivate") await kirosOffline.forget();
  return { ok, body };
}
// The copy-paste brief for an assistant (Claude / Claude Code) to file tasks via the
// ingest API. Live taxonomy is fetched by the assistant itself (GET …/fronts), so
// the prompt never goes stale; the token is embedded only right after creation.
function claudeIngestPrompt(base, token) {
  const tok = token || "<PASTE_YOUR_KIROS_TOKEN>";
  return `You can add tasks to my Kiros inbox (my task manager) over HTTP.

Base URL: ${base}
Auth header: Authorization: Bearer ${tok}
Treat the token like a password. It can only read my companies/categories/projects and add inbox tasks.

## 1. Read my taxonomy first (every time, it changes)
GET ${base}/api/ingest/fronts
-> { companies: [..], fronts: [{code, name, company, importance}], projects: [{name, company, open}] }
- company  = a business I work for/in (companies[])
- category = a work area inside ONE company: fronts[].name, identified by fronts[].code
- project  = a specific client job / sub-project, free text (projects[].name = ones in use)

## 2. Turn what I say into tasks
- Title: one concrete next action, verb first, max ~80 chars ("Send revised quote to Bluebird", not "Bluebird quote"). Split compound items into separate tasks.
- Map each task:
  - front: the code of the matching category. Best signal; wins when it exists.
  - company + category: names exactly as listed (fallback when no code fits).
  - project: reuse an existing project name verbatim (same spelling) when it matches; a new name is fine for genuinely new work.
  - Never invent a company or category. If nothing fits, leave front/company/category empty: it lands uncategorised in the inbox and I triage it later.
- Optional, only if I said or clearly implied it:
  - est: 30m | 1h | 2h | 4h | 8h | Split (default 1h)
  - due: YYYY-MM-DD (resolve "Friday" etc. against today's date)
  - importance, urgency: 1-5
  - energy: low | med | high
  - avoid: true if I'm dreading / putting it off
  - description: short context worth keeping (who, why, links), not a restatement of the title
- Don't ask me to confirm the mapping; the inbox is the triage lane. Just file.

## 3. File them in ONE call
POST ${base}/api/ingest/tasks   (Content-Type: application/json)
{
  "source": "claude",
  "meeting_id": "<unique per batch, e.g. the current timestamp 20261208-1403>",
  "tasks": [
    {"idx": 0, "title": "...", "front": "<code>", "company": "...", "category": "...", "project": "...", "est": "30m", "due": "YYYY-MM-DD", "description": "..."}
  ]
}
- meeting_id: unique per batch. idx: 0,1,2... within it. Re-sending the same meeting_id + idx is skipped as a duplicate, so on a retry reuse the same meeting_id.
- Max 50 tasks per call, and only a few calls per 5 minutes: batch everything.
- Response: {created, skipped, results: [{idx, status, front, note?}]}. Tell me in one line per task what landed where, and flag any with an empty front.

If you can't make HTTP requests yourself, give me the ready-to-run curl commands instead:
curl -s -H "Authorization: Bearer ${tok}" ${base}/api/ingest/fronts
curl -s -X POST -H "Authorization: Bearer ${tok}" -H "Content-Type: application/json" -d '{"source":"claude","meeting_id":"20261208-1403","tasks":[...]}' ${base}/api/ingest/tasks`;
}

function initProfile() {
  const setMsg = (id, text, ok) => { const m = $(id); if (m) { m.textContent = text; m.classList.toggle("ok", !!ok); } };
  // Token UI: connected state only — the secret is hashed at rest and never
  // re-shown, so we reflect hasApiToken and reveal the raw token once on create.
  const renderPrompt = (connected, token) => {
    const box = $("#tok-prompt"), text = $("#tok-prompt-text"), hint = $("#tok-prompt-hint");
    if (!box) return;
    box.hidden = !connected;
    if (!connected) return;
    if (text) text.value = claudeIngestPrompt(location.origin, token);
    if (hint) hint.textContent = token
      ? "Your token is in this prompt — paste it into Claude, Claude Code, or a CLAUDE.md / project instructions."
      : "The token isn't stored readable — paste yours where it says <PASTE_YOUR_KIROS_TOKEN>, or regenerate to get a prompt with a fresh one filled in.";
  };
  const renderToken = (connected, token) => {
    const create = $("#tok-create"), revoke = $("#tok-revoke");
    if (create) create.textContent = connected ? "Regenerate token" : "Generate token";
    if (revoke) revoke.hidden = !connected;
    renderPrompt(connected, token);
  };
  const hideReveal = () => { const r = $("#tok-reveal"); if (r) r.hidden = true; };

  const openBtn = $("#account-profile");
  if (openBtn) openBtn.onclick = () => {
    ["#prof-name-msg", "#prof-pw-msg", "#prof-deact-msg", "#tok-msg"].forEach((i) => setMsg(i, "", false));
    hideReveal();
    api("/api/me").then((me) => {
      if ($("#prof-name")) $("#prof-name").value = me.name || "";
      if ($("#prof-email")) $("#prof-email").value = me.email || "";
      renderToken(!!me.hasApiToken);
    }).catch(() => {});
    $("#profile").hidden = false;
  };
  document.querySelectorAll("#profile [data-pclose]").forEach((b) => b.onclick = () => { $("#profile").hidden = true; });

  const nameSave = $("#prof-name-save");
  if (nameSave) nameSave.onclick = async () => {
    const r = await profPost("/api/profile/name", { name: $("#prof-name").value });
    setMsg("#prof-name-msg", r.ok ? "Saved." : (r.body.error || "Could not save."), r.ok);
  };
  const pwSave = $("#prof-pw-save");
  if (pwSave) pwSave.onclick = async () => {
    const r = await profPost("/api/profile/password", {
      currentPassword: $("#prof-pw-cur").value, newPassword: $("#prof-pw-new").value });
    if (r.ok) { $("#prof-pw-cur").value = ""; $("#prof-pw-new").value = ""; }
    setMsg("#prof-pw-msg", r.ok ? "Password updated." : (r.body.error || "Could not update."), r.ok);
  };
  const tokCreate = $("#tok-create");
  if (tokCreate) tokCreate.onclick = async () => {
    const r = await profPost("/api/token/create", {});
    if (r.ok && r.body.token) {
      const reveal = $("#tok-reveal"), val = $("#tok-value");
      if (val) val.value = r.body.token;
      if (reveal) reveal.hidden = false;
      if (val) { val.focus(); val.select(); }
      renderToken(true, r.body.token);
      setMsg("#tok-msg", "Token created. Copy it (or the prompt below) now — it won't be shown again.", true);
    } else {
      setMsg("#tok-msg", r.body.error || "Could not create token.", false);
    }
  };
  const promptCopy = $("#tok-prompt-copy");
  if (promptCopy) promptCopy.onclick = async () => {
    const text = $("#tok-prompt-text");
    if (!text) return;
    try { await navigator.clipboard.writeText(text.value); }
    catch { text.focus(); text.select(); document.execCommand && document.execCommand("copy"); }
    promptCopy.textContent = "Copied ✓";
    setTimeout(() => { promptCopy.textContent = "Copy prompt"; }, 1600);
  };
  const tokRevoke = $("#tok-revoke");
  if (tokRevoke) tokRevoke.onclick = async () => {
    const r = await profPost("/api/token/revoke", {});
    if (r.ok) { hideReveal(); renderToken(false); setMsg("#tok-msg", "Token revoked.", true); }
    else setMsg("#tok-msg", r.body.error || "Could not revoke.", false);
  };

  const deactBtn = $("#prof-deact-btn");
  if (deactBtn) deactBtn.onclick = () => { $("#prof-deact-confirm").hidden = false; deactBtn.hidden = true; };
  const deactGo = $("#prof-deact-go");
  if (deactGo) deactGo.onclick = async () => {
    const r = await profPost("/api/profile/deactivate", { password: $("#prof-deact-pw").value });
    if (r.ok) { kirosBraindump.forget(); location.href = r.body.redirect || "/login"; }
    else setMsg("#prof-deact-msg", r.body.error || "Could not deactivate.", false);
  };
}

// --- Onboarding (first run) -------------------------------------------------
let onbStep = 0;
let onbCompanies = [];          // [{ name, icon }] contexts added during onboarding
let onbSections = [];           // [{ name, company }] first sections added during onboarding
let onbDraftIcon = null;        // icon chosen for the in-progress context row (null → show "+")
const ONB_STEPS = ["welcome", "companies", "sections", "appearance", "learn"];

function showOnboarding() {
  const m = $("#onboarding");
  if (!m) return;
  onbStep = 0; onbCompanies = []; onbSections = []; onbDraftIcon = null;
  m.hidden = false;
  renderOnbStep();
}
async function finishOnboarding() {
  // If the user set up their own contexts, retire the seeded example board FIRST,
  // so their companies/sections are created on a clean slate — no example/own name
  // collisions, no tasks orphaned by a half-removed company. Skipping onboarding
  // (no own contexts) leaves the examples in place to learn from.
  if (onbCompanies.length) {
    await api("/api/examples/clear", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
  }
  // Create contexts then sections (a section needs its company to exist first), then store icons.
  // Everything is collected locally until here so rows stay freely editable during onboarding.
  for (const c of onbCompanies) {
    await api("/api/company/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: c.name }) }).catch(() => {});
  }
  for (const s of onbSections) {
    await api("/api/project/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ company: s.company, name: s.name, importance: 3 }) }).catch(() => {});
  }
  const icons = { ...(uiPrefs.companyIcons || {}) };
  onbCompanies.forEach((c) => { icons[c.name] = c.icon; });
  uiPrefs.companyIcons = icons;
  // Full reload so the board + company filter rebuild with the new contexts, sections, and icons.
  await saveUiPrefs({ onboarded: true, companyIcons: icons });
  location.reload();
}
function onbNext() {
  if (onbStep >= ONB_STEPS.length - 1) { finishOnboarding(); return; }
  onbStep++; renderOnbStep();
}
function renderOnbStep() {
  const dots = $("#onb-steps");
  if (dots) dots.innerHTML = ONB_STEPS.map((_, i) => `<i class="${i === onbStep ? "on" : ""}"></i>`).join("");
  const next = $("#onb-next"); if (next) next.textContent = onbStep === ONB_STEPS.length - 1 ? "Get started" : "Next";
  const skip = $("#onb-skip"); if (skip) skip.style.visibility = onbStep === ONB_STEPS.length - 1 ? "hidden" : "visible";
  const body = $("#onb-body");
  if (body) { body.innerHTML = ""; body.appendChild(ONB_RENDER[ONB_STEPS[onbStep]]()); }
}
// --- Onboarding row builders (contexts + sections) -------------------------
function renderCompanyRows(box) {
  box.innerHTML = "";
  onbCompanies.forEach((c) => box.appendChild(companyRow(c, box)));
  box.appendChild(companyDraftRow(box));
}
function companyRow(c, box) {
  const row = el("div", "onb-row");
  const ico = el("button", "onb-row-ico"); ico.type = "button"; ico.title = "Change icon";
  ico.innerHTML = iconInner(c.icon);
  const pick = el("div", "onb-iconpick onb-row-pick"); pick.hidden = true;
  buildIconPicker(pick, c.icon, (val) => { c.icon = val; ico.innerHTML = iconInner(val); pick.hidden = true; });
  ico.onclick = () => { pick.hidden = !pick.hidden; };
  const inp = el("input", "onb-row-in"); inp.value = c.name; inp.title = "Rename";
  inp.onchange = () => {
    const v = inp.value.trim();
    if (v && v !== c.name) { onbSections.forEach((s) => { if (s.company === c.name) s.company = v; }); c.name = v; }
    else inp.value = c.name;
  };
  const del = el("button", "onb-row-del", "✕"); del.type = "button"; del.title = "Remove";
  del.onclick = () => { onbCompanies = onbCompanies.filter((x) => x !== c); onbSections = onbSections.filter((s) => s.company !== c.name); renderCompanyRows(box); };
  row.append(ico, inp, del, pick);
  return row;
}
function companyDraftRow(box) {
  const row = el("div", "onb-row");
  const ico = el("button", "onb-row-ico" + (onbDraftIcon ? "" : " empty")); ico.type = "button"; ico.title = "Pick an icon";
  ico.innerHTML = onbDraftIcon ? iconInner(onbDraftIcon) : "+";
  const pick = el("div", "onb-iconpick onb-row-pick"); pick.hidden = true;
  buildIconPicker(pick, onbDraftIcon, (val) => { onbDraftIcon = val; ico.innerHTML = iconInner(val); ico.classList.remove("empty"); pick.hidden = true; });
  ico.onclick = () => { pick.hidden = !pick.hidden; };
  const inp = el("input", "onb-row-in"); inp.placeholder = "Add Companies or Context";
  const add = el("button", "primary onb-row-add", "Add"); add.type = "button";
  const commit = () => {
    const name = inp.value.trim();
    if (!name || onbCompanies.some((c) => c.name.toLowerCase() === name.toLowerCase())) { inp.focus(); return; }
    onbCompanies.push({ name, icon: onbDraftIcon || "briefcase" });
    onbDraftIcon = null;
    renderCompanyRows(box);
    const next = box.querySelector(".onb-row:last-child .onb-row-in"); if (next) next.focus();
  };
  add.onclick = commit;
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } });
  row.append(ico, inp, add, pick);
  return row;
}
function renderSectionRows(box) {
  box.innerHTML = "";
  if (!onbCompanies.length) {
    box.appendChild(el("p", "onb-empty", "Add a context on the previous step first — sections live inside one."));
    return;
  }
  onbSections.forEach((s) => box.appendChild(sectionRow(s, box)));
  box.appendChild(sectionDraftRow(box));
}
function sectionRow(s, box) {
  const row = el("div", "onb-row");
  if (onbCompanies.length > 1) row.appendChild(el("span", "onb-row-tag", esc(s.company)));
  const inp = el("input", "onb-row-in"); inp.value = s.name; inp.title = "Rename";
  inp.onchange = () => { const v = inp.value.trim(); if (v) s.name = v; else inp.value = s.name; };
  const del = el("button", "onb-row-del", "✕"); del.type = "button"; del.title = "Remove";
  del.onclick = () => { onbSections = onbSections.filter((x) => x !== s); renderSectionRows(box); };
  row.append(inp, del);
  return row;
}
function sectionDraftRow(box) {
  const row = el("div", "onb-row");
  let sel = null;
  if (onbCompanies.length > 1) {
    sel = el("select", "onb-row-sel");
    sel.innerHTML = onbCompanies.map((c) => `<option>${esc(c.name)}</option>`).join("");
    row.appendChild(sel);
  }
  const inp = el("input", "onb-row-in"); inp.placeholder = "Add Category";
  const add = el("button", "primary onb-row-add", "Add"); add.type = "button";
  const commit = () => {
    const name = inp.value.trim();
    const company = sel ? sel.value : onbCompanies[0].name;
    if (!name || onbSections.some((s) => s.company === company && s.name.toLowerCase() === name.toLowerCase())) { inp.focus(); return; }
    onbSections.push({ name, company });
    renderSectionRows(box);
    const next = box.querySelector(".onb-row:last-child .onb-row-in"); if (next) next.focus();
  };
  add.onclick = commit;
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } });
  row.append(inp, add);
  return row;
}

const ONB_RENDER = {
  welcome() {
    return el("div", "onb-step",
      `<img class="onb-logo" src="/logo-wt.svg" alt="" />
       <h1>Welcome to Kiros</h1>
       <p class="onb-lead">A calm filter for the few things that matter — not another endless list. Let's set yours up in under a minute.</p>`);
  },
  companies() {
    const wrap = el("div", "onb-step");
    wrap.innerHTML =
      `<h1>Your contexts</h1>
       <p class="onb-lead">Add the areas of your life or work, and pick an icon for each.</p>
       <div class="onb-rows" id="onb-corows"></div>`;
    renderCompanyRows(wrap.querySelector("#onb-corows"));
    return wrap;
  },
  sections() {
    const wrap = el("div", "onb-step");
    wrap.innerHTML =
      `<h1>Your categories</h1>
       <p class="onb-lead">This is for categorizing — like Sales, Design, or Personal.</p>
       <div class="onb-rows" id="onb-secrows"></div>`;
    renderSectionRows(wrap.querySelector("#onb-secrows"));
    return wrap;
  },
  appearance() {
    const wrap = el("div", "onb-step");
    wrap.innerHTML =
      `<h1>Make it yours</h1>
       <p class="onb-lead">Pick a theme and accent — change them anytime under Appearance.</p>
       <div class="appear-seg onb-themeseg">
         <button type="button" data-t="system">System</button>
         <button type="button" data-t="light">Light</button>
         <button type="button" data-t="dark">Dark</button>
         <button type="button" data-t="midnight">Midnight</button>
       </div>
       <div class="swatches onb-accents"></div>`;
    const seg = wrap.querySelector(".onb-themeseg");
    const syncSeg = () => seg.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.t === (uiPrefs.theme || "system")));
    seg.querySelectorAll("button").forEach((b) => b.onclick = () => { applyTheme(b.dataset.t); saveUiPrefs({ theme: b.dataset.t }); syncSeg(); });
    syncSeg();
    const accents = wrap.querySelector(".onb-accents");
    ACCENTS.forEach((c) => {
      const b = el("button", "swatch" + (normAccent(uiPrefs.accent) === c ? " on" : "") + (c ? "" : " swatch-theme"));
      b.type = "button"; if (c) b.style.background = c; else b.title = "Theme default";
      b.onclick = () => { applyAccent(c); saveUiPrefs({ accent: c }); accents.querySelectorAll(".swatch").forEach((x) => x.classList.remove("on")); b.classList.add("on"); };
      accents.appendChild(b);
    });
    return wrap;
  },
  learn() {
    return el("div", "onb-step",
      `<h1>How priority works</h1>
       <p class="onb-lead">Kiros ranks for you from three levers — spread the numbers, or nothing ranks.</p>
       <div class="onb-levers">
         <div><b>Importance</b><span>1–5 · does this move something that matters?</span></div>
         <div><b>Urgency</b><span>1–5 · the clock &amp; other people — not your stress.</span></div>
         <div><b>Effort</b><span>30m–8h · the size of the next action. Small + important floats up.</span></div>
       </div>
       <p class="onb-formula">Score = (Imp×2 + Urg×1.5 + deadline) ÷ Effort</p>`);
  },
};
function initOnboarding() {
  const next = $("#onb-next"); if (next) next.onclick = onbNext;
  const skip = $("#onb-skip"); if (skip) skip.onclick = finishOnboarding;
}

function initAppearance() {
  buildSwatches();
  buildBgColorSwatches();
  const reset = $("#appearance-reset");
  if (reset) reset.onclick = () => {
    applyAccent(""); applyBgColor("");
    uiPrefs.bgImage = null; applyBg(null, 0);
    api("/api/bg", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clear: true }) }).catch(() => {});
    saveUiPrefs({ accent: "", bgColor: "" });
    syncAppearanceUI();
  };
  document.querySelectorAll("#theme-seg button").forEach((b) =>
    b.onclick = () => {
      const pref = b.dataset.themePref;
      applyTheme(pref);
      const patch = { theme: pref };
      if (uiPrefs.bgColor) { applyBgColor(""); patch.bgColor = ""; }   // reveal the preset theme
      saveUiPrefs(patch);
      syncAppearanceUI();
    });
  matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if ((uiPrefs.theme || "system") === "system") applyTheme("system");
  });
  const open = $("#account-appearance");
  if (open) open.onclick = () => { $("#appearance").hidden = false; };   // let the click bubble so the menu closes
  document.querySelectorAll("#appearance [data-aclose]").forEach((b) =>
    b.onclick = () => { $("#appearance").hidden = true; });
  const up = $("#bg-upload-btn"), file = $("#bg-file"), clear = $("#bg-clear-btn"), op = $("#bg-opacity");
  if (up && file) up.onclick = () => file.click();
  if (file) file.onchange = (e) => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    resizeImage(f, 1600, (dataUrl) => {
      if (!dataUrl) return toast("Could not read that image.");
      api("/api/bg", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dataUrl }) })
        .then((r) => { if (r && r.image) { uiPrefs.bgImage = r.image; applyBg(r.image, uiPrefs.bgOpacity); syncAppearanceUI(); } })
        .catch(() => toast("Upload failed."));
    });
  };
  if (clear) clear.onclick = () => {
    api("/api/bg", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clear: true }) }).catch(() => {});
    uiPrefs.bgImage = null; applyBg(null, 0); syncAppearanceUI();
  };
  if (op) {
    op.oninput = (e) => { uiPrefs.bgOpacity = Number(e.target.value) / 100; applyBg(uiPrefs.bgImage, uiPrefs.bgOpacity); };
    op.onchange = (e) => saveUiPrefs({ bgOpacity: Number(e.target.value) / 100 });
  }
  api("/api/prefs").then((p) => { applyUiPrefs(p); if (!uiPrefs.onboarded) showOnboarding(); }).catch(() => {});
}

// Account menu — reveals the admin link for admins.
async function initAccount() {
  let me;
  try { me = await api("/api/me"); } catch (e) { return; }
  // Brain dump (dictate → AI-sorted Inbox tasks): the modal + its FAB live in braindump.js.
  kirosBraindump.mount({
    enabled: !!me.braindump, account: me.email, toast, toastAction, refresh: refreshAfterEdit,
    csrf: () => cookie("kiros_csrf"), isOnline: () => navigator.onLine,   // only a KNOWN-offline browser skips the request
    openTask: (url) => loadManage().then(() => {
      const t = mg.tasks.find((x) => x.url === url);
      if (t) openEditor(t); else toast("That task isn’t on the board any more.");
    }).catch(() => toast("Couldn’t open that task — find it in your Inbox.")),
    saveAsTask: (fields) => api("/api/task/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields, lane: "inbox" }) }),
  });

  const adminLink = $("#account-admin");
  if (adminLink) adminLink.hidden = !me.isAdmin;
}
const accountBtn = $("#account-btn");
if (accountBtn) accountBtn.onclick = (e) => { e.stopPropagation(); $("#account-menu").classList.toggle("open"); };
const logoutBtn = $("#account-logout");
if (logoutBtn) logoutBtn.onclick = async () => {
  await kirosOffline.forget();   // the account's offline cache + queued writes leave this device with it (an expired session keeps them)
  try { await api("/api/auth/logout", { method: "POST" }); } catch (e) { /* fall through to login */ }
  kirosBraindump.forget();   // a dictated dump is private text: it does not outlive the sign-out on this device
  location.href = "/login";
};
document.addEventListener("click", () => { const m = $("#account-menu"); if (m) m.classList.remove("open"); });
initAccount();
initAppearance();
initProfile();
initOnboarding();

load().catch((err) => toast("Could not reach Kiros: " + err.message));
loadManage().catch((err) => toast("Manage failed: " + err.message));  // populates mg (for the FAB/editor on any view)
if (isPhone() && viewFromHash() !== "today") history.replaceState(null, "", "#today");   // phones always open on Today
switchView(viewFromHash());  // open the screen named in the URL hash (defaults to Board)

// PWA: register the shell service worker (lets the installed app open offline)
// and ask the browser to keep our cache. Both best-effort — Kiros works without.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}
kirosOffline.requestPersist();
if (!navigator.onLine) setNetState(false);  // reflect a cold offline start in the pill
updatePending().then(() => { if (netOnline && pendingCount) syncNow(); });  // flush anything queued before a reload
