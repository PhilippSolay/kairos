// Unit tests for the global keyboard-shortcut decision table (shortcuts.js).
// Pure logic — no DOM. Run:  node --test web/shortcuts.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const sc = require("./shortcuts.js");

// Default state: shortcuts on, nothing blocking, on the Board, focus not in a field.
const S = (over) => Object.assign(
  { confirmOpen: false, shortcutsOn: true, editorOpen: false, overlayBlocking: false, view: "board" },
  over || {});
// Default event: a bare keypress with no modifiers, not typing.
const E = (key, over) => Object.assign(
  { key, metaKey: false, ctrlKey: false, altKey: false, typing: false },
  over || {});

// --- Navigation -------------------------------------------------------------

test("number keys 1-5 map to the five views in tab order", () => {
  const want = { "1": "today", "2": "board", "3": "matrix", "4": "now", "5": "stats" };
  for (const key of Object.keys(want)) {
    assert.deepEqual(sc.decide(E(key), S()), { type: "nav", view: want[key] });
  }
});

test("digits outside 1-5 are not navigation", () => {
  assert.equal(sc.decide(E("6"), S()), null);
  assert.equal(sc.decide(E("0"), S()), null);
});

// --- Actions ----------------------------------------------------------------

test("n and N both open a new task", () => {
  assert.deepEqual(sc.decide(E("n"), S()), { type: "new" });
  assert.deepEqual(sc.decide(E("N"), S()), { type: "new" });
});

test("/ focuses search and ? opens the cheat-sheet", () => {
  assert.deepEqual(sc.decide(E("/"), S()), { type: "search" });
  assert.deepEqual(sc.decide(E("?"), S()), { type: "help" });
});

test("b and B open the brain dump", () => {
  assert.deepEqual(sc.decide(E("b"), S()), { type: "dump" });
  assert.deepEqual(sc.decide(E("B"), S()), { type: "dump" });
});

test("the brain-dump key respects every guard", () => {
  assert.equal(sc.decide(E("b", { typing: true }), S()), null, "never while typing");
  assert.equal(sc.decide(E("b", { metaKey: true }), S()), null, "Cmd+B stays the browser's");
  assert.equal(sc.decide(E("b"), S({ shortcutsOn: false })), null);
  assert.equal(sc.decide(E("b"), S({ editorOpen: true })), null);
  assert.equal(sc.decide(E("b"), S({ overlayBlocking: true })), null);
});

test("Enter runs the oracle only on the Next view", () => {
  assert.deepEqual(sc.decide(E("Enter"), S({ view: "now" })), { type: "runNow" });
  assert.equal(sc.decide(E("Enter"), S({ view: "board" })), null);
  assert.equal(sc.decide(E("Enter"), S({ view: "today" })), null);
});

test("unbound keys are ignored", () => {
  assert.equal(sc.decide(E("z"), S()), null);
  assert.equal(sc.decide(E("Tab"), S()), null);
  assert.equal(sc.decide(E("ArrowLeft"), S()), null, "arrows do nothing outside the editor");
});

// --- Escape (always-on dismissal) ------------------------------------------

test("Escape closes overlays even when shortcuts are toggled off", () => {
  assert.deepEqual(sc.decide(E("Escape"), S()), { type: "escape" });
  assert.deepEqual(sc.decide(E("Escape"), S({ shortcutsOn: false })), { type: "escape" });
});

test("Escape wins over the editor and over blocking overlays", () => {
  assert.deepEqual(sc.decide(E("Escape"), S({ editorOpen: true })), { type: "escape" });
  assert.deepEqual(sc.decide(E("Escape"), S({ overlayBlocking: true })), { type: "escape" });
});

test("Escape still fires when a modifier is held (native-dismiss parity)", () => {
  assert.deepEqual(sc.decide(E("Escape", { ctrlKey: true }), S()), { type: "escape" });
});

// --- The confirm dialog owns its own keys ----------------------------------

test("nothing is decided while the confirm dialog is open — including Escape", () => {
  assert.equal(sc.decide(E("Escape"), S({ confirmOpen: true })), null);
  assert.equal(sc.decide(E("2"), S({ confirmOpen: true })), null);
  assert.equal(sc.decide(E("n"), S({ confirmOpen: true })), null);
});

// --- Guards: toggle off, modifiers, typing ---------------------------------

test("shortcuts off suppresses every non-Escape key", () => {
  const off = S({ shortcutsOn: false });
  for (const key of ["1", "2", "n", "/", "?", "Enter"]) {
    assert.equal(sc.decide(E(key), off), null, key + " should be inert when off");
  }
});

test("held Cmd/Ctrl/Alt leaves browser & OS chords alone", () => {
  assert.equal(sc.decide(E("2", { metaKey: true }), S()), null);
  assert.equal(sc.decide(E("2", { ctrlKey: true }), S()), null);
  assert.equal(sc.decide(E("2", { altKey: true }), S()), null);
});

test("keys are ignored while typing in a field", () => {
  assert.equal(sc.decide(E("2", { typing: true }), S()), null);
  assert.equal(sc.decide(E("n", { typing: true }), S()), null);
  assert.equal(sc.decide(E("/", { typing: true }), S()), null);
});

// --- Editor context ---------------------------------------------------------

test("in the editor, arrows step between tasks", () => {
  assert.deepEqual(sc.decide(E("ArrowLeft"), S({ editorOpen: true })), { type: "edStep", delta: -1 });
  assert.deepEqual(sc.decide(E("ArrowRight"), S({ editorOpen: true })), { type: "edStep", delta: 1 });
});

test("in the editor, all other shortcut keys are swallowed (no view jump, no help)", () => {
  const ed = S({ editorOpen: true });
  for (const key of ["1", "2", "3", "n", "/", "?", "Enter"]) {
    assert.equal(sc.decide(E(key), ed), null, key + " must not act while the editor is open");
  }
});

// --- Blocking overlays (menu / settings modal / onboarding) ----------------

test("a blocking overlay suppresses view and action keys", () => {
  const blk = S({ overlayBlocking: true });
  for (const key of ["1", "2", "n", "/", "?", "Enter"]) {
    assert.equal(sc.decide(E(key), blk), null, key + " must not act behind an overlay");
  }
});

// --- Purity / exported table ------------------------------------------------

test("decide does not mutate the event or state it is given", () => {
  const ev = E("2"), st = S();
  const evCopy = JSON.parse(JSON.stringify(ev));
  const stCopy = JSON.parse(JSON.stringify(st));
  sc.decide(ev, st);
  assert.deepEqual(ev, evCopy, "event untouched");
  assert.deepEqual(st, stCopy, "state untouched");
});

test("NAV_KEYS exposes exactly the five view bindings", () => {
  assert.deepEqual(sc.NAV_KEYS, { "1": "today", "2": "board", "3": "matrix", "4": "now", "5": "stats" });
});
