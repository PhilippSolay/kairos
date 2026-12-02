// Kiros global keyboard-shortcut decision logic — the pure heart of the
// document keydown handler in app.js.
//
// decide(event, state) maps a keydown + a snapshot of the UI's overlay state to
// an action the handler then executes against the DOM. Keeping the decision
// table here (no DOM, no side effects) makes the shortcut behaviour unit-testable
// and leaves app.js as a thin dispatcher.
//
// UMD shape (same as offline.js): the browser gets `window.kirosShortcuts`;
// Node (node:test) can require the same file to unit-test decide().
"use strict";

(function (factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;   // node:test
  if (typeof window !== "undefined") window.kirosShortcuts = api;               // browser
})(function () {
  // Number-row → view slug. The order matches the header tabs (Today…Stats).
  const NAV_KEYS = { "1": "today", "2": "board", "3": "matrix", "4": "now", "5": "stats" };

  // Decide what a keydown should do. Pure: no DOM, no mutation.
  //
  // event: { key, metaKey, ctrlKey, altKey, typing }
  //   - key      : KeyboardEvent.key (the resolved character, e.g. "?" for Shift+/)
  //   - typing   : true when the event target is a text field (input/textarea/…)
  // state: { confirmOpen, shortcutsOn, editorOpen, overlayBlocking, view }
  //   - confirmOpen     : the destructive-confirm dialog is up (owns its own keys)
  //   - shortcutsOn      : the user's enable toggle
  //   - editorOpen       : the task editor modal is open
  //   - overlayBlocking  : a menu/settings modal/onboarding is up (suppresses view+action keys)
  //   - view             : the current view slug (for Enter-on-Next)
  //
  // Returns an action object, or null to ignore the key. Action types:
  //   { type: "escape" }            close the topmost overlay
  //   { type: "edStep", delta }     previous/next task in the editor
  //   { type: "help" }              open the shortcuts cheat-sheet
  //   { type: "nav", view }         switch to a view
  //   { type: "new" }               open a new-task editor
  //   { type: "dump" }              open the brain dump (a no-op where the feature is off)
  //   { type: "search" }            focus board search
  //   { type: "runNow" }            run the "give me one thing" oracle
  function decide(event, state) {
    if (state.confirmOpen) return null;                                  // confirm dialog owns its keys
    if (event.key === "Escape") return { type: "escape" };               // Esc always closes — even with shortcuts off
    if (!state.shortcutsOn) return null;
    if (event.metaKey || event.ctrlKey || event.altKey) return null;     // leave browser/OS chords alone
    if (event.typing) return null;                                        // never hijack typing

    if (state.editorOpen) {                                               // task editor: arrow-key task nav only
      if (event.key === "ArrowLeft") return { type: "edStep", delta: -1 };
      if (event.key === "ArrowRight") return { type: "edStep", delta: 1 };
      return null;                                                        // swallow all other keys while editing
    }
    if (state.overlayBlocking) return null;                              // a menu/modal is up — no view/action keys

    if (event.key === "?") return { type: "help" };
    if (Object.prototype.hasOwnProperty.call(NAV_KEYS, event.key)) return { type: "nav", view: NAV_KEYS[event.key] };
    if (event.key === "n" || event.key === "N") return { type: "new" };
    if (event.key === "b" || event.key === "B") return { type: "dump" };
    if (event.key === "/") return { type: "search" };
    if (event.key === "Enter" && state.view === "now") return { type: "runNow" };
    return null;
  }

  return { decide: decide, NAV_KEYS: NAV_KEYS };
});
