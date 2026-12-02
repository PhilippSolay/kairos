// State-machine tests for the brain-dump modal (the mount() half of braindump.js).
//
// The modal is driven end to end against a hand-rolled fake DOM and a fake server
// (fetch) — no browser, no dependencies. These cover the flows a unit test of the
// pure helpers cannot: what the modal does when a response is lost, when it is
// closed mid-sort, when Undo races a newer dump.
//
// Run:  node --test web/braindump.ui.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");

// ---- Fakes ------------------------------------------------------------------

function makeStorage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    keys: () => [...data.keys()],
  };
}

const ACCOUNT = "anna@example.com";   // who is signed in, unless a test says otherwise

// Just enough DOM for mount(): elements by id, classList, listeners, children.
function makeDom() {
  const doc = { activeElement: null, contains: () => true };
  const make = (id) => {
    const listeners = {};
    const classes = new Set();
    const el = {
      id, hidden: false, textContent: "", value: "", readOnly: false, disabled: false,
      title: "", innerHTML: "", className: "", type: "", children: [], attrs: {},
      classList: {
        toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => { el.attrs[k] = v; },
      addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
      fire: (type, ev) => (listeners[type] || []).map((fn) => fn(ev || {})),
      replaceChildren: (...kids) => { el.children = kids; },
      append: (...kids) => { el.children.push(...kids); },
      focus: () => { doc.activeElement = el; },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    return el;
  };
  const ids = ["braindump", "fab-dump", "sc-dump-row", "dump-compose", "dump-result", "dump-text", "dump-count",
    "dump-error", "dump-sort", "dump-asis", "dump-summary", "dump-list", "dump-undo", "dump-more"];
  const els = Object.fromEntries(ids.map((id) => [id, make(id)]));
  const card = make("card");
  const closers = [make("cancel"), make("done")];
  for (const id of ["braindump", "dump-result", "dump-error", "dump-asis", "fab-dump", "sc-dump-row"]) els[id].hidden = true;   // as in index.html
  els["dump-sort"].textContent = "Sort into Inbox";
  els.braindump.querySelector = (sel) => (sel === ".dump-card" ? card : null);
  els.braindump.querySelectorAll = (sel) => (sel === "[data-dumpclose]" ? closers : []);
  doc.getElementById = (id) => els[id] || null;
  doc.createElement = (tag) => make(tag);
  return { doc, els, card, closers };
}

// A fake server: each path has a queue of responders (the last one repeats). A path
// with no responder behaves like an unreachable network.
function makeServer() {
  const calls = [];
  const routes = {};
  const server = {
    calls,
    on(path, ...responders) { routes[path] = responders; return server; },
    posts: (path) => calls.filter((c) => c.path === path).map((c) => c.body),
    fetch: async (path, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ path, body, headers: opts.headers });
      const queue = routes[path] || [];
      const responder = queue.length > 1 ? queue.shift() : queue[0];
      if (!responder) throw new TypeError("network unreachable");
      const out = await responder(body);
      return { status: out.status, json: async () => { if (out.body === undefined) throw new Error("not json"); return out.body; } };
    },
  };
  return server;
}

const T = (title, extra) => Object.assign({ title, front: "AS-SALE", frontName: "Sales", company: "Acme Studio", group: "", due: null, url: "kiros:braindump:x:" + title }, extra || {});
const filed = (...tasks) => (body) => ({ status: 200, body: { ok: true, dump_id: body.dump_id, created: tasks.length, replayed: false, tasks } });
const failed = (status, kind, error) => () => ({ status, body: { ok: false, kind, error } });
const notLanded = (body) => ({ status: 200, body: { ok: true, dump_id: body.dump_id, created: 0, replayed: false, tasks: [] } });
const undone = (removed) => () => ({ status: 200, body: { ok: true, removed } });
const gate = () => { let open; const promise = new Promise((r) => { open = r; }); return { promise, open }; };
const settle = () => new Promise((r) => setImmediate(r));

// Mount a fresh copy of the module against the given (or new) DOM, storage and server.
function boot(options) {
  const o = options || {};
  const dom = o.dom || makeDom();
  const device = o.storage || makeStorage();              // the browser's storage, shared by every account
  const account = "account" in o ? o.account : ACCOUNT;
  const server = o.server || makeServer();
  const log = { toasts: [], actions: [], refreshed: 0, opened: [], saved: [] };
  const flags = { online: true, saveFails: false };
  globalThis.document = dom.doc;
  globalThis.window = { localStorage: device };
  globalThis.location = { href: "" };
  globalThis.fetch = server.fetch;
  delete require.cache[require.resolve("./braindump.js")];
  const bd = require("./braindump.js");
  bd.mount({
    enabled: o.enabled !== false,
    account,
    csrf: () => "csrf-token",
    isOnline: () => flags.online,
    refresh: () => { log.refreshed += 1; },
    openTask: (url) => { log.opened.push(url); },
    saveAsTask: async (fields) => { if (flags.saveFails) throw new Error("save failed"); log.saved.push(fields); return { ok: true }; },
    toast: (m) => { log.toasts.push(m); },
    toastAction: (m, label, fn) => { log.actions.push({ m, label, fn }); },
  });
  const els = dom.els;
  return {
    bd, dom, els, device, server, log, flags,
    storage: bd.scopedStorage(device, account),           // this account's drawer in it
    open: async () => { bd.open(); await settle(); },
    type: (text) => { els["dump-text"].value = text; els["dump-text"].fire("input"); },
    sort: () => els["dump-sort"].onclick(),
    undo: () => els["dump-undo"].onclick(),
    asIs: () => els["dump-asis"].onclick(),
    more: () => els["dump-more"].onclick(),
    text: () => els["dump-text"].value,
    phase: () => (!els["dump-result"].hidden ? "result" : dom.card.classList.contains("is-busy") ? "sorting" : "compose"),
    error: () => (els["dump-error"].hidden ? "" : els["dump-error"].textContent),
    offersAsIs: () => !els["dump-asis"].hidden,
    isOpen: () => !els.braindump.hidden,
  };
}

// ---- Feature gate -------------------------------------------------------------

test("with the feature off, the button stays hidden and opening does nothing", async () => {
  const ui = boot({ enabled: false });
  assert.equal(ui.els["fab-dump"].hidden, true);
  assert.equal(ui.els["sc-dump-row"].hidden, true);
  await ui.open();
  assert.equal(ui.isOpen(), false);
});

test("with the feature on, the button shows and opening focuses the box", async () => {
  const ui = boot();
  assert.equal(ui.els["fab-dump"].hidden, false);
  assert.match(ui.els["fab-dump"].innerHTML, /<svg/);
  await ui.open();
  assert.equal(ui.isOpen(), true);
  assert.equal(ui.dom.doc.activeElement, ui.els["dump-text"]);
  assert.equal(ui.phase(), "compose");
});

// ---- The happy path --------------------------------------------------------------

test("sorting a dump shows what landed, empties the box, and refreshes the board", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed(T("Send the quote", { due: "2026-12-04" }), T("Book the dentist", { front: "", frontName: "", company: "" })));
  await ui.open();
  ui.type("  send the quote and book the dentist  ");
  await ui.sort();

  const [sent] = ui.server.posts("/api/braindump");
  assert.equal(sent.text, "send the quote and book the dentist");
  assert.match(sent.dump_id, /^[a-f0-9]{16}$/);
  assert.match(sent.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(ui.server.calls[0].headers["X-Kiros-CSRF"], "csrf-token");

  assert.equal(ui.phase(), "result");
  assert.equal(ui.els["dump-summary"].textContent, "2 tasks added to your Inbox");
  const rows = ui.els["dump-list"].children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[0].children[0].textContent, "Send the quote");
  assert.equal(rows[0].children[0].children[1].textContent, "Acme Studio · Sales");
  assert.equal(rows[1].children[0].children[1].textContent, "No category yet");
  assert.equal(ui.text(), "");
  assert.equal(ui.bd.readDraft(ui.storage), "");
  assert.equal(ui.bd.readAttempt(ui.storage), null);
  assert.equal(ui.log.refreshed, 1);
  assert.deepEqual(ui.log.actions, [], "no toast while the modal is open — the sheet says it");
});

test("a second Sort while one is in flight is ignored", async () => {
  const ui = boot();
  const hold = gate();
  ui.server.on("/api/braindump", async (body) => { await hold.promise; return filed(T("One"))(body); });
  await ui.open();
  ui.type("one thing");
  const first = ui.sort();
  assert.equal(ui.phase(), "sorting");
  assert.equal(ui.els["dump-sort"].disabled, true);
  assert.equal(ui.els["dump-text"].readOnly, true);
  await ui.sort();                                       // double tap / Cmd+Enter again
  hold.open();
  await first;
  assert.equal(ui.server.posts("/api/braindump").length, 1);
  assert.equal(ui.phase(), "result");
});

test("Cmd/Ctrl+Enter submits; a plain Enter is just a newline", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed(T("One")));
  await ui.open();
  ui.type("one thing");
  ui.els["dump-text"].fire("keydown", { key: "Enter", metaKey: false, ctrlKey: false, preventDefault() {} });
  await settle();
  assert.equal(ui.server.posts("/api/braindump").length, 0);
  let prevented = false;
  ui.els["dump-text"].fire("keydown", { key: "Enter", metaKey: true, ctrlKey: false, preventDefault() { prevented = true; } });
  await settle();
  assert.equal(prevented, true);
  assert.equal(ui.server.posts("/api/braindump").length, 1);
});

test("a result row opens that task and closes the modal", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed(T("One", { url: "kiros:braindump:abc:0" })));
  await ui.open();
  ui.type("one thing");
  await ui.sort();
  ui.els["dump-list"].children[0].onclick();
  assert.equal(ui.isOpen(), false);
  assert.deepEqual(ui.log.opened, ["kiros:braindump:abc:0"]);
});

test("nothing actionable keeps the text and says so, without offering to file it raw", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed());
  await ui.open();
  ui.type("um, never mind");
  await ui.sort();
  assert.equal(ui.phase(), "compose");
  assert.match(ui.error(), /couldn’t find anything to act on/i);
  assert.equal(ui.offersAsIs(), false);
  assert.equal(ui.text(), "um, never mind");
});

// ---- Failures: the text is never lost ---------------------------------------------

test("a failed sort keeps the text, explains itself, and offers Save as one task", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", failed(503, "busy", "Claude is busy right now. Try again in a moment."));
  await ui.open();
  ui.type("call the supplier");
  await ui.sort();
  assert.equal(ui.phase(), "compose");
  assert.equal(ui.error(), "Claude is busy right now. Try again in a moment.");
  assert.equal(ui.offersAsIs(), true);
  assert.equal(ui.text(), "call the supplier");
  assert.equal(ui.bd.readDraft(ui.storage), "call the supplier");
});

test("empty and oversized dumps are stopped before any request", async () => {
  const ui = boot();
  await ui.open();
  await ui.sort();
  assert.match(ui.error(), /say or type something/i);
  ui.type("x".repeat(ui.bd.MAX_CHARS + 5));
  await ui.sort();
  assert.match(ui.error(), /5 characters over/);
  assert.equal(ui.server.calls.length, 0);
});

test("when the browser knows it is offline, no request is made and the text can still be filed", async () => {
  const ui = boot();
  await ui.open();
  ui.flags.online = false;
  ui.type("an offline thought");
  await ui.sort();
  assert.match(ui.error(), /offline/i);
  assert.equal(ui.offersAsIs(), true);
  assert.equal(ui.server.calls.length, 0);
  await ui.asIs();                                        // goes through app.js's offline outbox
  assert.deepEqual(ui.log.saved.map((f) => f.title), ["an offline thought"]);
});

test("retrying the same text reuses its id; editing it starts a new dump", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", failed(503, "busy", "busy"));
  await ui.open();
  ui.type("call the supplier");
  await ui.sort();
  await ui.sort();
  ui.type("call the supplier and the bank");
  await ui.sort();
  const ids = ui.server.posts("/api/braindump").map((b) => b.dump_id);
  assert.equal(ids[0], ids[1], "same text → same id, so the server can replay instead of duplicating");
  assert.notEqual(ids[1], ids[2]);
});

test("while an earlier try is still running, the text is not offered as one task", async () => {
  // Filing it another way now would duplicate the dump once that try lands.
  const ui = boot();
  ui.server.on("/api/braindump", failed(409, "in_progress", "Still sorting your last dump — give it a few seconds, then try again."));
  await ui.open();
  ui.type("call the supplier");
  await ui.sort();
  assert.match(ui.error(), /still sorting/i);
  assert.equal(ui.offersAsIs(), false);
});

test("an error survives closing and reopening the modal", async () => {
  const ui = boot();
  const hold = gate();
  ui.server
    .on("/api/braindump", async () => { await hold.promise; return failed(503, "busy", "Claude is busy right now. Try again in a moment.")(); })
    .on("/api/braindump/status", notLanded);
  await ui.open();
  ui.type("call the supplier");
  const sorting = ui.sort();
  ui.bd.close();                                          // walked away while it sorted
  hold.open();
  await sorting;
  assert.match(ui.log.toasts[0], /didn’t go through/);
  await ui.open();
  assert.equal(ui.error(), "Claude is busy right now. Try again in a moment.");
  assert.equal(ui.offersAsIs(), true);
  assert.equal(ui.text(), "call the supplier");
});

// ---- A lost response must not become a duplicate ------------------------------------

test("after a reload, re-sorting the restored draft reuses the original id", async () => {
  const storage = makeStorage();
  const first = boot({ storage });                        // no route → the request never gets an answer
  await first.open();
  first.type("send the quote and book the dentist");
  await first.sort();
  assert.match(first.error(), /couldn’t reach kiros/i);

  const server = makeServer().on("/api/braindump/status", notLanded).on("/api/braindump", filed(T("One")));
  const second = boot({ storage, server });               // the page was reloaded / the app relaunched
  await second.open();
  assert.equal(second.text(), "send the quote and book the dentist", "the draft is back in the box");
  await second.sort();
  assert.equal(server.posts("/api/braindump")[0].dump_id, first.server.posts("/api/braindump")[0].dump_id);
});

test("reopening after a lost response shows the dump that did land, instead of an unsent draft", async () => {
  const storage = makeStorage();
  const first = boot({ storage });
  await first.open();
  first.type("send the quote and book the dentist");
  await first.sort();                                     // server filed it; the response never arrived
  const lostId = first.server.posts("/api/braindump")[0].dump_id;

  const server = makeServer().on("/api/braindump/status", filed(T("Send the quote"), T("Book the dentist")));
  const second = boot({ storage, server });
  await second.open();
  assert.deepEqual(server.posts("/api/braindump/status"), [{ dump_id: lostId }]);
  assert.equal(second.phase(), "result");
  assert.equal(second.els["dump-summary"].textContent, "2 tasks added to your Inbox");
  assert.equal(second.text(), "");
  assert.equal(second.bd.readDraft(second.storage), "");
  assert.equal(server.posts("/api/braindump").length, 0, "nothing was sorted a second time");
});

test("an edited draft is not mistaken for the lost dump", async () => {
  const storage = makeStorage();
  const first = boot({ storage });
  await first.open();
  first.type("send the quote");
  await first.sort();

  const server = makeServer();
  const second = boot({ storage, server });
  second.els["dump-text"].value = "send the quote, and one more thing";   // typed before reopening
  await second.open();
  assert.equal(server.calls.length, 0, "the text differs from the attempt → nothing to recover");
});

test("Save as one task first checks the sort did not land after all", async () => {
  const ui = boot();
  ui.server
    .on("/api/braindump", () => { throw new TypeError("connection dropped"); })
    .on("/api/braindump/status", notLanded, filed(T("Send the quote"), T("Book the dentist")));
  await ui.open();                                        // (probe 1 is skipped: no attempt yet)
  ui.type("send the quote and book the dentist");
  await ui.sort();
  assert.equal(ui.offersAsIs(), true);
  // Meanwhile the server finished the first try. The user gives up and taps Save as one task:
  ui.server.on("/api/braindump/status", filed(T("Send the quote"), T("Book the dentist")));
  await ui.asIs();
  assert.deepEqual(ui.log.saved, [], "it is NOT filed a second time as one task");
  assert.equal(ui.phase(), "result");
  assert.equal(ui.els["dump-summary"].textContent, "2 tasks added to your Inbox");
});

test("Save as one task files the whole text when the sort really did not land", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", failed(502, "upstream", "Claude couldn't process that. Try again.")).on("/api/braindump/status", notLanded);
  await ui.open();
  const long = "call the supplier about the revised quote and then book the dentist and also remind Sam about the invoice before Friday";
  ui.type(long);
  await ui.sort();
  await ui.asIs();
  assert.equal(ui.log.saved.length, 1);
  assert.ok(ui.log.saved[0].title.endsWith("…"));
  assert.equal(ui.log.saved[0].description, long);
  assert.equal(ui.isOpen(), false);
  assert.equal(ui.text(), "");
  assert.equal(ui.bd.readDraft(ui.storage), "");
  assert.equal(ui.bd.readAttempt(ui.storage), null);
  assert.match(ui.log.toasts.at(-1), /saved to your inbox as one task/i);
});

test("if saving as one task fails too, the text is still there", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", failed(503, "busy", "busy")).on("/api/braindump/status", notLanded);
  await ui.open();
  ui.type("call the supplier");
  await ui.sort();
  ui.flags.saveFails = true;
  await ui.asIs();
  assert.match(ui.error(), /couldn’t save it/i);
  assert.equal(ui.text(), "call the supplier");
  assert.equal(ui.isOpen(), true);
  assert.equal(ui.els["dump-asis"].disabled, false);
});

// ---- Undo ----------------------------------------------------------------------------

test("Undo takes the dump back and returns the text to the box", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed(T("One"), T("Two"))).on("/api/braindump/undo", undone(2));
  await ui.open();
  ui.type("one and two");
  await ui.sort();
  const dumpId = ui.server.posts("/api/braindump")[0].dump_id;
  await ui.undo();
  assert.deepEqual(ui.server.posts("/api/braindump/undo"), [{ dump_id: dumpId }]);
  assert.equal(ui.phase(), "compose");
  assert.equal(ui.text(), "one and two");
  assert.equal(ui.bd.readDraft(ui.storage), "one and two");
  assert.match(ui.log.toasts.at(-1), /undone\. your dump is back in the box/i);
  await ui.undo();                                        // a stray second tap
  assert.equal(ui.server.posts("/api/braindump/undo").length, 1);
});

test("a partial Undo says what was left alone", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed(T("One"), T("Two"), T("Three"))).on("/api/braindump/undo", undone(2));
  await ui.open();
  ui.type("one two three");
  await ui.sort();
  await ui.undo();
  assert.match(ui.log.toasts.at(-1), /removed 2 — 1 left as is \(already moved or done\)/i);
});

test("a failed Undo changes nothing and can be tried again", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed(T("One"))).on("/api/braindump/undo", failed(500, "storage", "Couldn't save."), undone(1));
  await ui.open();
  ui.type("one");
  await ui.sort();
  await ui.undo();
  assert.equal(ui.phase(), "result");
  assert.equal(ui.els["dump-undo"].disabled, false);
  await ui.undo();
  assert.equal(ui.phase(), "compose");
  assert.equal(ui.text(), "one");
});

test("closing while it sorts announces the result in a toast whose Undo is bound to that dump", async () => {
  const ui = boot();
  const hold = gate();
  ui.server
    .on("/api/braindump", async (body) => { await hold.promise; return filed(T("A one"))(body); }, filed(T("B one")))
    .on("/api/braindump/undo", undone(1));
  await ui.open();
  ui.type("dump A");
  const sortingA = ui.sort();
  ui.bd.close();
  hold.open();
  await sortingA;
  assert.equal(ui.log.actions.length, 1);
  assert.equal(ui.log.actions[0].m, "1 task added to your Inbox");
  assert.equal(ui.log.actions[0].label, "Undo");
  const idA = ui.server.posts("/api/braindump")[0].dump_id;

  // A newer dump finishes before the old toast's Undo is tapped.
  await ui.open();
  ui.type("dump B");
  await ui.sort();
  const idB = ui.server.posts("/api/braindump")[1].dump_id;
  assert.notEqual(idA, idB);

  await ui.log.actions[0].fn();
  assert.deepEqual(ui.server.posts("/api/braindump/undo"), [{ dump_id: idA }], "it undoes the dump it announced, not the latest");
  assert.equal(ui.phase(), "result", "the newer dump's result stays on screen");
  assert.match(ui.log.toasts.at(-1), /your text is kept for your next dump/i);
  ui.more();
  assert.equal(ui.text(), "dump A", "the undone text is handed back once the box is free");
});

test("an Undo tapped while a newer dump is sorting never disturbs it", async () => {
  const ui = boot();
  const holdA = gate();
  const holdB = gate();
  ui.server
    .on("/api/braindump",
      async (body) => { await holdA.promise; return filed(T("A one"))(body); },
      async (body) => { await holdB.promise; return filed(T("B one"))(body); })
    .on("/api/braindump/undo", undone(1));
  await ui.open();
  ui.type("dump A");
  const sortingA = ui.sort();
  ui.bd.close();
  holdA.open();
  await sortingA;

  await ui.open();
  ui.type("dump B");
  const sortingB = ui.sort();
  await ui.log.actions[0].fn();                           // the old toast's Undo, mid-sort
  assert.equal(ui.phase(), "sorting", "B is still sorting — Sort is not re-enabled under it");
  assert.equal(ui.text(), "dump B", "B's text is not overwritten");
  holdB.open();
  await sortingB;
  assert.equal(ui.phase(), "result");
  assert.equal(ui.server.posts("/api/braindump").length, 2, "no third request slipped through");
  ui.more();
  assert.equal(ui.text(), "dump A", "A's text survived B finishing");
});

test("Dump more starts clean after a result", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed(T("One")));
  await ui.open();
  ui.type("one");
  await ui.sort();
  ui.more();
  assert.equal(ui.phase(), "compose");
  assert.equal(ui.text(), "");
  assert.equal(ui.error(), "");
});

test("reopening after a result that was already seen starts a fresh dump", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", filed(T("One")));
  await ui.open();
  ui.type("one");
  await ui.sort();
  ui.bd.close();
  await ui.open();
  assert.equal(ui.phase(), "compose");
  assert.equal(ui.text(), "");
});

test("a session that expired sends the user to log in, keeping the draft", async () => {
  const ui = boot();
  ui.server.on("/api/braindump", () => ({ status: 401, body: { error: "auth required" } }));
  await ui.open();
  ui.type("call the supplier");
  await ui.sort();
  assert.equal(globalThis.location.href, "/login");
  assert.equal(ui.bd.readDraft(ui.storage), "call the supplier");
});

// ---- One browser, several accounts ---------------------------------------------------

test("the next account on the same browser finds an empty box and no dump to recover", async () => {
  const storage = makeStorage();
  const anna = boot({ storage, account: "anna@example.com" });
  await anna.open();
  anna.type("ask my doctor about the results");
  await anna.sort();                                      // no answer: her unfinished dump stays on the device
  anna.bd.close();

  const server = makeServer().on("/api/braindump/status", filed(T("Ask the doctor")));
  const ben = boot({ storage, server, account: "ben@example.com" });
  await ben.open();
  assert.equal(ben.text(), "");
  assert.equal(ben.phase(), "compose");
  assert.deepEqual(server.calls, [], "her dump id is never sent under his session");

  const back = boot({ storage, account: "anna@example.com" });
  await back.open();
  assert.equal(back.text(), "ask my doctor about the results", "and it is still hers when she returns");
});

test("signing out wipes this device's dumps, and nothing typed afterwards is kept", async () => {
  const ui = boot();
  await ui.open();
  ui.type("call the supplier");
  await ui.sort();                                        // fails: a draft and an unfinished dump are stored
  assert.equal(ui.device.keys().length, 2);

  ui.bd.forget();
  assert.deepEqual(ui.device.keys(), []);
  ui.type("call the supplier again");                     // the page is still up for a moment
  ui.bd.close();                                          // closing saves the draft — but not after a sign-out
  await new Promise((r) => setTimeout(r, 450));           // nor does the delayed draft save
  assert.deepEqual(ui.device.keys(), []);
});

test("without a known account the modal works but keeps nothing on the device", async () => {
  const ui = boot({ account: "" });
  ui.server.on("/api/braindump", failed(503, "busy", "Claude is busy right now. Try again in a moment."));
  await ui.open();
  ui.type("call the supplier");
  await ui.sort();
  assert.equal(ui.text(), "call the supplier");           // still on screen
  ui.bd.close();
  assert.deepEqual(ui.device.keys(), []);
});
