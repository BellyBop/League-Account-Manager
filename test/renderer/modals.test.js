'use strict';

// What every modal shares: close routing (Escape/backdrop) and focus.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

// setTimeout callbacks are queued so tests can run them on demand, and
// MutationObservers are recorded so modal open/close can be driven.
const timers = [];
const observers = [];
const R = loadRenderer({}, {
  setTimeout: (fn) => { timers.push(fn); return timers.length; },
  MutationObserver: class {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe(target) { this.target = target; }
  },
});
const runTimers = () => { while (timers.length) timers.shift()(); };

// --- modal close routing / focus ------------------------------------------
test('closeOverlay routes Escape/backdrop to each modal\'s own close function (L7)', () => {
  R.byId('fieldPassword').value = 'hunter2';
  R.run("editingId = 'abc'");
  R.byId('accountModal').classList.remove('hidden');
  R.closeOverlay(R.byId('accountModal'));
  assert.equal(R.byId('accountModal').classList.contains('hidden'), true);
  assert.equal(R.byId('fieldPassword').value, '');
  assert.equal(R.run('editingId'), null);

  R.run("collectionState = { x: 1 }");
  R.closeOverlay(R.byId('collectionModal'));
  assert.equal(R.run('collectionState'), null);

  const other = R.byId('confirmModal');
  other.classList.remove('hidden');
  R.closeOverlay(other);
  assert.equal(other.classList.contains('hidden'), true);
});

test('setupModalFocus', async (t) => {
  const overlay = R.byId('settingsModal');
  overlay.classList.add('modal-overlay', 'hidden');
  const opener = new R.FakeElement('button');
  const first = new R.FakeElement('input'); first.parent = overlay;
  const last = new R.FakeElement('button'); last.parent = overlay;
  overlay.querySelectorAll = () => [first, last];
  R.document.querySelectorAll = (sel) => (sel === '.modal-overlay' ? [overlay]
    : sel === '.modal-overlay:not(.hidden)' ? (overlay.classList.contains('hidden') ? [] : [overlay]) : []);
  observers.length = 0;
  R.setupModalFocus();
  const observer = observers[0];
  const tabHandler = R.docListeners.keydown[R.docListeners.keydown.length - 1];
  const tab = (shiftKey = false) => {
    const evt = { key: 'Tab', shiftKey, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    tabHandler(evt);
    return evt;
  };

  await t.test('Tab does nothing when no modal is open (no trap, no focus theft)', () => {
    R.state.activeElement = opener;
    const evt = tab();
    assert.equal(evt.defaultPrevented, false);
    assert.equal(R.state.activeElement, opener);
  });

  await t.test('opening moves focus inside, Tab wraps last->first and Shift+Tab first->last', () => {
    R.state.activeElement = opener;
    overlay.classList.remove('hidden');
    observer.cb([{ target: overlay }]);
    runTimers();
    assert.equal(R.state.activeElement, first);
    R.state.activeElement = last;
    assert.equal(tab().defaultPrevented, true);
    assert.equal(R.state.activeElement, first);
    assert.equal(tab(true).defaultPrevented, true);
    assert.equal(R.state.activeElement, last);
    R.state.activeElement = first;
    assert.equal(tab().defaultPrevented, false, 'Tab in the middle is left to the browser');
  });

  await t.test('focus that escaped the modal is pulled back in on Tab', () => {
    R.state.activeElement = opener;
    assert.equal(tab().defaultPrevented, true);
    assert.equal(R.state.activeElement, first);
  });

  await t.test('an opener that already focused something inside keeps that focus', () => {
    overlay.classList.add('hidden');
    observer.cb([{ target: overlay }]);
    R.state.activeElement = opener;
    overlay.classList.remove('hidden');
    observer.cb([{ target: overlay }]);
    R.state.activeElement = last; // e.g. openSettings() focusing the API key field
    runTimers();
    assert.equal(R.state.activeElement, last);
  });

  await t.test('closing returns focus to the element that opened it', () => {
    overlay.classList.add('hidden');
    observer.cb([{ target: overlay }]);
    assert.equal(R.state.activeElement, opener);
  });
});
