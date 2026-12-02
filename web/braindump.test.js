// Unit tests for the brain-dump client logic (braindump.js). Pure helpers only —
// no DOM, no network. Run:  node --test web/braindump.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const bd = require("./braindump.js");

// A localStorage stand-in. `broken` makes every call throw, like a private window
// or blocked site data does.
function fakeStorage(broken) {
  const data = new Map();
  const guard = () => { if (broken) throw new Error("storage blocked"); };
  return {
    get length() { guard(); return data.size; },
    key: (i) => { guard(); return [...data.keys()][i] ?? null; },
    getItem: (k) => { guard(); return data.has(k) ? data.get(k) : null; },
    setItem: (k, v) => { guard(); data.set(k, String(v)); },
    removeItem: (k) => { guard(); data.delete(k); },
    keys: () => [...data.keys()],
  };
}

// --- Idempotency key ---------------------------------------------------------

test("a dump id is 16 lowercase hex chars — the shape the server accepts", () => {
  const id = bd.newDumpId(() => [0, 1, 15, 16, 171, 205, 239, 255]);
  assert.equal(id, "00010f10abcdefff");
  assert.match(bd.newDumpId(), /^[a-f0-9]{16}$/);
});

test("dump ids from the real RNG do not repeat", () => {
  const ids = new Set(Array.from({ length: 50 }, () => bd.newDumpId()));
  assert.equal(ids.size, 50);
});

test("retrying the same text reuses the id, so the server can replay instead of duplicating", () => {
  const first = bd.planSubmission(null, "call the supplier", () => "aaaaaaaaaaaaaaaa");
  assert.deepEqual(first, { dumpId: "aaaaaaaaaaaaaaaa", text: "call the supplier" });
  const retry = bd.planSubmission(first, "call the supplier", () => "bbbbbbbbbbbbbbbb");
  assert.equal(retry.dumpId, "aaaaaaaaaaaaaaaa");
});

test("editing the text after a failed attempt starts a new dump", () => {
  const first = bd.planSubmission(null, "call the supplier", () => "aaaaaaaaaaaaaaaa");
  const edited = bd.planSubmission(first, "call the supplier and the bank", () => "bbbbbbbbbbbbbbbb");
  assert.equal(edited.dumpId, "bbbbbbbbbbbbbbbb");
});

// --- The user's local date ("by Friday" is resolved against it) ---------------

test("today is the LOCAL calendar date, zero-padded", () => {
  assert.equal(bd.localToday(new Date(2026, 11, 2, 23, 30)), "2026-12-02");   // late evening stays the 2nd
  assert.equal(bd.localToday(new Date(2026, 0, 5, 0, 5)), "2026-01-05");
});

// --- Draft persistence (a dictated dump must survive a reload or a failure) ----

test("a draft round-trips through storage and can be cleared", () => {
  const s = fakeStorage();
  assert.equal(bd.readDraft(s), "");
  bd.writeDraft(s, "half a thought");
  assert.equal(bd.readDraft(s), "half a thought");
  bd.clearDraft(s);
  assert.equal(bd.readDraft(s), "");
});

test("writing an empty draft removes it", () => {
  const s = fakeStorage();
  bd.writeDraft(s, "something");
  bd.writeDraft(s, "   ");
  assert.equal(s.getItem(bd.DRAFT_KEY), null);
});

test("blocked storage never throws — the modal just works without drafts", () => {
  const s = fakeStorage(true);
  assert.equal(bd.readDraft(s), "");
  assert.doesNotThrow(() => bd.writeDraft(s, "x"));
  assert.doesNotThrow(() => bd.clearDraft(s));
  assert.equal(bd.readDraft(null), "");
});

// --- The retry key survives a reload (so a lost response can't become a duplicate) ---

test("an unfinished attempt round-trips through storage", () => {
  const s = fakeStorage();
  assert.equal(bd.readAttempt(s), null);
  bd.writeAttempt(s, { dumpId: "00010f10abcdefff", text: "call the supplier" }, 1000);
  assert.deepEqual(bd.readAttempt(s, 2000), { dumpId: "00010f10abcdefff", text: "call the supplier" });
  bd.writeAttempt(s, null);
  assert.equal(bd.readAttempt(s), null);
});

test("a stale attempt is not reused", () => {
  const s = fakeStorage();
  bd.writeAttempt(s, { dumpId: "00010f10abcdefff", text: "buy milk" }, 1000);
  assert.notEqual(bd.readAttempt(s, 1000 + bd.ATTEMPT_MAX_AGE_MS - 1), null);
  assert.equal(bd.readAttempt(s, 1000 + bd.ATTEMPT_MAX_AGE_MS), null, "too old: the same words are a new dump by now");
  assert.equal(bd.readAttempt(s, 500), null, "a timestamp from the future is not trusted either");
});

test("a corrupt or tampered attempt is ignored, never thrown on", () => {
  const cases = ["not json", "[]", '"text"', "{}", '{"dumpId":"../../etc","text":"x","at":1}',
    '{"dumpId":"00010f10abcdefff","text":"","at":1}', '{"dumpId":"00010f10abcdefff","text":42,"at":1}',
    '{"dumpId":"00010f10abcdefff","text":"x"}', '{"dumpId":"00010f10abcdefff\\n","text":"x","at":1}'];
  for (const raw of cases) {
    const s = fakeStorage();
    s.setItem(bd.ATTEMPT_KEY, raw);
    assert.equal(bd.readAttempt(s, 2), null, raw);
  }
  assert.equal(bd.readAttempt(fakeStorage(true)), null);
  assert.doesNotThrow(() => bd.writeAttempt(fakeStorage(true), { dumpId: "00010f10abcdefff", text: "x" }));
  assert.equal(bd.readAttempt(null), null);
});

// --- One browser, several accounts (a dictated dump is private text) ---------------

test("each account gets its own drawer on a shared browser", () => {
  const device = fakeStorage();
  const anna = bd.scopedStorage(device, "anna@example.com");
  const ben = bd.scopedStorage(device, "ben@example.com");
  bd.writeDraft(anna, "ask my doctor about the results");
  bd.writeAttempt(anna, { dumpId: "00010f10abcdefff", text: "ask my doctor about the results" }, 1000);

  assert.equal(bd.readDraft(ben), "", "the next person to sign in must not find it in their box");
  assert.equal(bd.readAttempt(ben, 2000), null);
  bd.clearDraft(ben);                                              // nor can they wipe it
  bd.writeAttempt(ben, null);
  assert.equal(bd.readDraft(anna), "ask my doctor about the results");
  assert.notEqual(bd.readAttempt(anna, 2000), null);
});

test("the same account finds its draft again, however the address is written", () => {
  const device = fakeStorage();
  bd.writeDraft(bd.scopedStorage(device, "Anna@Example.com "), "half a thought");
  assert.equal(bd.readDraft(bd.scopedStorage(device, "anna@example.com")), "half a thought");
});

test("the address itself is never written into the browser's key names", () => {
  const device = fakeStorage();
  bd.writeDraft(bd.scopedStorage(device, "anna@example.com"), "x");
  assert.equal(device.keys().length, 1);
  assert.match(device.keys()[0], /^kiros\.braindump\.draft\.[a-f0-9]{8}$/);
  assert.match(bd.accountTag("anna@example.com"), /^[a-f0-9]{8}$/);
  assert.notEqual(bd.accountTag("anna@example.com"), bd.accountTag("ben@example.com"));
});

test("without an account nothing is kept at all", () => {
  const device = fakeStorage();
  for (const nobody of ["", "   ", null, undefined, 42]) {
    const view = bd.scopedStorage(device, nobody);
    assert.equal(view, null);
    bd.writeDraft(view, "would be readable by whoever signs in next");
  }
  assert.deepEqual(device.keys(), []);
  assert.equal(bd.scopedStorage(null, "anna@example.com"), null);
});

test("signing out forgets every dump kept on the device, and nothing else", () => {
  const device = fakeStorage();
  device.setItem("kiros-accent", "#ff0000");
  bd.writeDraft(bd.scopedStorage(device, "anna@example.com"), "a");
  bd.writeAttempt(bd.scopedStorage(device, "anna@example.com"), { dumpId: "00010f10abcdefff", text: "a" });
  bd.writeDraft(bd.scopedStorage(device, "ben@example.com"), "b");
  device.setItem("kiros.braindump.draft", "left by an older build");
  bd.forgetDevice(device);
  assert.deepEqual(device.keys(), ["kiros-accent"]);
});

test("forgetting survives blocked or missing storage", () => {
  assert.doesNotThrow(() => bd.forgetDevice(fakeStorage(true)));
  assert.doesNotThrow(() => bd.forgetDevice(null));
});

// --- Undo copy ---------------------------------------------------------------------

test("the undo message says what happened to the tasks and where the text went", () => {
  assert.equal(bd.undoMessage(3, 3, true), "Undone. Your dump is back in the box.");
  assert.equal(bd.undoMessage(3, 3, false), "Undone. Your text is kept for your next dump.");
  assert.equal(bd.undoMessage(2, 3, true), "Removed 2 — 1 left as is (already moved or done). Your dump is back in the box.");
});

// --- Result sheet --------------------------------------------------------------

test("summary counts the tasks, singular and plural", () => {
  assert.equal(bd.summary([{}]), "1 task added to your Inbox");
  assert.equal(bd.summary([{}, {}, {}]), "3 tasks added to your Inbox");
});

test("summary says so when nothing actionable was found", () => {
  assert.match(bd.summary([]), /couldn’t find anything to act on/i);
});

test("crumbs read Company · Category · Project, skipping what is missing", () => {
  assert.equal(bd.crumbs({ company: "Acme Studio", frontName: "Sales", group: "Bluebird Café" }),
    "Acme Studio · Sales · Bluebird Café");
  assert.equal(bd.crumbs({ company: "Personal", frontName: "Health", group: "" }), "Personal · Health");
  assert.equal(bd.crumbs({ company: "", frontName: "", group: "Loose project" }), "Loose project");
  assert.equal(bd.crumbs({}), "");
});

test("a task without a category is flagged as unsorted", () => {
  assert.equal(bd.isUnsorted({ front: "" }), true);
  assert.equal(bd.isUnsorted({ front: "AS-SALE" }), false);
});

// --- Failure copy ---------------------------------------------------------------

test("offline is named as offline, and reassures that the dump is kept", () => {
  const msg = bd.failureMessage(0, null, false);
  assert.match(msg, /offline/i);
  assert.match(msg, /saved on this device/i);
});

test("a network failure while 'online' reads as a connection problem, not as offline", () => {
  assert.match(bd.failureMessage(0, null, true), /couldn’t reach kiros/i);
});

test("the server's own user-safe message wins when there is one", () => {
  assert.equal(bd.failureMessage(503, { ok: false, kind: "busy", error: "Claude is busy right now. Try again in a moment." }, true),
    "Claude is busy right now. Try again in a moment.");
});

test("unknown failures get a calm generic line that includes the status", () => {
  assert.match(bd.failureMessage(524, null, true), /524/);
  assert.match(bd.failureMessage(404, null, true), /isn’t available/i);
  assert.match(bd.failureMessage(403, null, true), /reload/i);
});

// --- "Save as one task" fallback -------------------------------------------------

test("a short dump becomes the task title as-is", () => {
  assert.deepEqual(bd.fallbackTask("  call   the\nsupplier "), { title: "call the supplier", description: "" });
});

test("a long dump gets a shortened title and keeps every word in the description", () => {
  const text = "call the supplier about the revised quote and then book the dentist and also remind Kris about the invoice for Bluebird before Friday";
  const t = bd.fallbackTask(text);
  assert.ok(t.title.length <= bd.FALLBACK_TITLE_MAX + 1, "title stays short");
  assert.ok(t.title.endsWith("…"));
  assert.ok(!/\s…$/.test(t.title), "cut at a word boundary, no dangling space");
  assert.ok(text.startsWith(t.title.slice(0, -1)));
  assert.equal(t.description, text);
});

// --- Length hint -------------------------------------------------------------------

test("the counter stays silent until the dump is getting long", () => {
  assert.deepEqual(bd.lengthHint(10), { text: "", over: false });
  assert.deepEqual(bd.lengthHint(bd.MAX_CHARS - 100), { text: "100 characters left", over: false });
  assert.deepEqual(bd.lengthHint(bd.MAX_CHARS + 25), { text: "25 characters over — split it into two dumps", over: true });
});
