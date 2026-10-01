'use strict';

// Second QA pass: renderer behaviour added by the fixes (note drafts across
// re-renders, modal close routing, focus handling, keyboard support, Today
// tabs, rank badge). Same approach as renderer.test.js — src/renderer.js runs
// unmodified in a vm with a fake DOM — but this fake DOM records event
// listeners so keyboard behaviour can be driven, and setTimeout callbacks are
// queued so tests can run them on demand.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const { fromRoot } = require('./helpers/stubs');

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  toggle(c, force) { const on = force === undefined ? !this.set.has(c) : force; on ? this.set.add(c) : this.set.delete(c); return on; }
  contains(c) { return this.set.has(c); }
}

let activeElement = null;

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = { setProperty(k, v) { this[k] = v; } };
    this.attributes = {};
    this.listeners = {};
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
    this.id = '';
    this.offsetParent = {};
    this.parent = null;
    this.clicks = 0;
  }
  set className(v) { this.classList = new FakeClassList(); String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c)); }
  get className() { return [...this.classList.set].join(' '); }
  appendChild(c) { this.children.push(c); c.parent = this; return c; }
  append(...cs) { cs.forEach((c) => this.appendChild(c)); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k]; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); }
  dispatch(type, init = {}) {
    const evt = { type, target: this, currentTarget: this, defaultPrevented: false, propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; }, ...init };
    for (const fn of this.listeners[type] || []) fn(evt);
    return evt;
  }
  click() { this.clicks += 1; this.dispatch('click'); }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() { activeElement = this; }
  select() {}
  closest() { return null; }
  scrollIntoView() {}
  setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; }
}

function loadRenderer() {
  const byId = new Map();
  const timers = [];
  const docListeners = {};
  const document = {
    getElementById: (id) => { if (!byId.has(id)) { const e = new FakeElement(); e.id = id; byId.set(id, e); } return byId.get(id); },
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener: (type, fn) => { docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn); },
    querySelectorAll: () => [],
    querySelector: () => null,
    contains: () => true,
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    get activeElement() { return activeElement; },
  };
  const never = () => new Promise(() => {});
  const ctx = {
    document,
    window: { api: new Proxy({}, { get: () => never }), focus: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {}, setInterval: () => 0,
    alert: () => {}, confirm: () => true,
    console,
    CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; ctx.__observers.push(this); }
      observe(target) { this.target = target; }
    },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    __observers: [],
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(fromRoot('src/renderer.js'), 'utf8'), ctx, { filename: 'renderer.js' });
  ctx.run = (code) => vm.runInContext(code, ctx);
  ctx.byId = (id) => document.getElementById(id);
  ctx.timers = timers;
  ctx.runTimers = () => { while (timers.length) timers.shift()(); };
  ctx.docListeners = docListeners;
  ctx.doc = document;
  return ctx;
}

const R = loadRenderer();

// --- note drafts across render() ------------------------------------------
// Simulates what render() does around rebuilding the cards: capture from the
// old textareas, then restore into freshly built ones.
// `base` is the notes text the textarea was rendered with (buildNotes sets
// dataset.base); a value different from it means the user typed.
function cardWithNotes(id, value, base = value) {
  const card = new FakeElement();
  card.dataset.id = id;
  const ta = new FakeElement('textarea');
  ta.value = value;
  ta.dataset.base = base;
  ta.selectionStart = ta.selectionEnd = value.length;
  ta.closest = () => card;
  card.querySelector = () => ta;
  return { card, ta };
}
function rerender(oldCards, newNotesById) {
  const cardsEl = R.run('cardsEl');
  cardsEl.querySelectorAll = () => oldCards.map((c) => c.ta);
  const drafts = R.captureNoteDrafts();
  const rebuilt = Object.fromEntries(Object.entries(newNotesById).map(([id, notes]) => [id, cardWithNotes(id, notes)]));
  cardsEl.querySelector = (sel) => {
    const m = /data-id="(.*)"/.exec(sel);
    return m && rebuilt[m[1]] ? rebuilt[m[1]].card : null;
  };
  R.restoreNoteDrafts(drafts);
  cardsEl.querySelectorAll = () => [];
  cardsEl.querySelector = () => null;
  return rebuilt;
}

test('note drafts (M8)', async (t) => {
  await t.test('a focused, unsaved note keeps its text and cursor through a re-render', () => {
    R.run("accounts = [{ id: 'a', notes: 'saved' }]");
    const old = cardWithNotes('a', 'saved + typing', 'saved');
    old.ta.selectionStart = 3; old.ta.selectionEnd = 5;
    activeElement = old.ta;
    const rebuilt = rerender([old], { a: 'saved' });
    assert.equal(rebuilt.a.ta.value, 'saved + typing');
    assert.equal(activeElement, rebuilt.a.ta, 'focus moved to the rebuilt textarea');
    assert.deepEqual([rebuilt.a.ta.selectionStart, rebuilt.a.ta.selectionEnd], [3, 5]);
    activeElement = null;
  });

  await t.test('an unfocused unsaved note is kept too', () => {
    R.run("accounts = [{ id: 'a', notes: 'saved' }]");
    const rebuilt = rerender([cardWithNotes('a', 'draft', 'saved')], { a: 'saved' });
    assert.equal(rebuilt.a.ta.value, 'draft');
  });

  await t.test('a note matching the saved value is not treated as a draft', () => {
    R.run("accounts = [{ id: 'a', notes: 'saved' }]");
    const drafts = (() => {
      R.run('cardsEl').querySelectorAll = () => [cardWithNotes('a', 'saved').ta];
      const d = R.captureNoteDrafts();
      R.run('cardsEl').querySelectorAll = () => [];
      return d;
    })();
    assert.equal(drafts.length, 0);
  });

  await t.test('a draft for a card that is gone (deleted / filtered out) is dropped quietly', () => {
    R.run("accounts = [{ id: 'a', notes: '' }]");
    assert.doesNotThrow(() => rerender([cardWithNotes('a', 'draft')], {}));
  });

  await t.test(
    'notes changed elsewhere (Edit modal, backup restore) are not overwritten by the stale card text',
    () => {
      // Card was rendered with notes 'old'; the Edit modal then saved 'new'
      // and reloaded accounts before calling render().
      R.run("accounts = [{ id: 'a', notes: 'new' }]");
      const rebuilt = rerender([cardWithNotes('a', 'old')], { a: 'new' });
      assert.equal(rebuilt.a.ta.value, 'new');
    }
  );

  await t.test('when notes change elsewhere while focused, the saved notes win but focus stays', () => {
    R.run("accounts = [{ id: 'a', notes: 'new' }]");
    const old = cardWithNotes('a', 'old + typing', 'old');
    activeElement = old.ta;
    const rebuilt = rerender([old], { a: 'new' });
    assert.equal(rebuilt.a.ta.value, 'new');
    assert.equal(activeElement, rebuilt.a.ta);
    activeElement = null;
  });
});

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
  const opener = new FakeElement('button');
  const first = new FakeElement('input'); first.parent = overlay;
  const last = new FakeElement('button'); last.parent = overlay;
  overlay.querySelectorAll = () => [first, last];
  R.doc.querySelectorAll = (sel) => (sel === '.modal-overlay' ? [overlay]
    : sel === '.modal-overlay:not(.hidden)' ? (overlay.classList.contains('hidden') ? [] : [overlay]) : []);
  R.__observers.length = 0;
  R.setupModalFocus();
  const observer = R.__observers[0];
  const tabHandler = R.docListeners.keydown[R.docListeners.keydown.length - 1];
  const tab = (shiftKey = false) => {
    const evt = { key: 'Tab', shiftKey, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    tabHandler(evt);
    return evt;
  };

  await t.test('Tab does nothing when no modal is open (no trap, no focus theft)', () => {
    activeElement = opener;
    const evt = tab();
    assert.equal(evt.defaultPrevented, false);
    assert.equal(activeElement, opener);
  });

  await t.test('opening moves focus inside, Tab wraps last->first and Shift+Tab first->last', () => {
    activeElement = opener;
    overlay.classList.remove('hidden');
    observer.cb([{ target: overlay }]);
    R.runTimers();
    assert.equal(activeElement, first);
    activeElement = last;
    assert.equal(tab().defaultPrevented, true);
    assert.equal(activeElement, first);
    assert.equal(tab(true).defaultPrevented, true);
    assert.equal(activeElement, last);
    activeElement = first;
    assert.equal(tab().defaultPrevented, false, 'Tab in the middle is left to the browser');
  });

  await t.test('focus that escaped the modal is pulled back in on Tab', () => {
    activeElement = opener;
    assert.equal(tab().defaultPrevented, true);
    assert.equal(activeElement, first);
  });

  await t.test('an opener that already focused something inside keeps that focus', () => {
    overlay.classList.add('hidden');
    observer.cb([{ target: overlay }]);
    activeElement = opener;
    overlay.classList.remove('hidden');
    observer.cb([{ target: overlay }]);
    activeElement = last; // e.g. openSettings() focusing the API key field
    R.runTimers();
    assert.equal(activeElement, last);
  });

  await t.test('closing returns focus to the element that opened it', () => {
    overlay.classList.add('hidden');
    observer.cb([{ target: overlay }]);
    assert.equal(activeElement, opener);
  });
});

test('makeKeyboardClickable: focusable, named, Enter/Space click, other keys ignored', () => {
  const node = new FakeElement('span');
  R.makeKeyboardClickable(node, 'Copy Riot ID');
  assert.equal(node.attributes.role, 'button');
  assert.equal(node.tabIndex, 0);
  assert.equal(node.attributes['aria-label'], 'Copy Riot ID');
  assert.equal(node.dispatch('keydown', { key: 'Enter' }).defaultPrevented, true);
  node.dispatch('keydown', { key: ' ' });
  node.dispatch('keydown', { key: 'a' });
  assert.equal(node.clicks, 2);
});

// --- Today tabs ------------------------------------------------------------
test('Today tabs: roving tabindex, ARIA wiring, arrow/Home/End keys', () => {
  const account = { id: 'acc1', sessionLP: { solo: { wins: 2, losses: 1 }, flex: { wins: 0, losses: 0 }, fives: { wins: 1, losses: 0 } }, netLpToday: null };
  const badge = R.todayBadge(account);
  const [head, body] = badge.children;
  const tabs = head.children[1];
  const buttons = tabs.children;
  const state = () => buttons.map((b) => [b.dataset.key, b.tabIndex, b.attributes['aria-selected']]);

  assert.equal(tabs.attributes.role, 'tablist');
  assert.equal(body.attributes.role, 'tabpanel');
  for (const b of buttons) assert.equal(b.attributes['aria-controls'], body.id);
  assert.deepEqual(state(), [['solo', 0, 'true'], ['flex', -1, 'false'], ['fives', -1, 'false']]);
  assert.equal(body.attributes['aria-labelledby'], buttons[0].id);

  const key = (k) => tabs.dispatch('keydown', { key: k });
  key('ArrowLeft');
  assert.deepEqual(state().map((s) => s[1]), [-1, -1, 0], 'ArrowLeft wraps to the last tab');
  assert.equal(activeElement, buttons[2]);
  key('Home');
  assert.deepEqual(state().map((s) => s[1]), [0, -1, -1]);
  key('ArrowRight');
  assert.equal(body.attributes['aria-labelledby'], buttons[1].id);
  key('End');
  assert.match(body.innerHTML, /1W/);
  const other = key('Tab');
  assert.equal(other.defaultPrevented, false, 'Tab is not swallowed');

  // The selected tab survives a rebuild (render() rebuilds every card).
  const again = R.todayBadge(account);
  assert.equal(again.children[0].children[1].children[2].tabIndex, 0);
});

// --- rank badge / goal / last-LP rendering ---------------------------------
test('rankBadge: apex tiers hide the division, numbers are coerced, null is Unranked', () => {
  const master = R.rankBadge('Solo/Duo', { tier: 'MASTER', rank: 'I', lp: 120, wins: 10, losses: 5 });
  assert.match(master.innerHTML, /Master · 120 LP/);
  const gold = R.rankBadge('Flex', { tier: 'GOLD', rank: 'II', lp: '<b>', wins: 'x', losses: 3 });
  assert.match(gold.innerHTML, /Gold II · 0 LP/);
  assert.match(gold.innerHTML, /0W 3L · 0% WR/);
  const none = R.rankBadge('5s', null);
  assert.ok(!/undefined/.test(none.innerHTML));
});

test(
  'buildGoalBlock escapes a non-numeric goalProgress.lpToGo (e.g. from an imported backup)',
  () => {
    const block = R.buildGoalBlock({ goal: { tier: 'GOLD', rank: 'I' }, goalProgress: { lpToGo: '<a href="https://evil">click</a>', reached: false } });
    assert.ok(!block.innerHTML.includes('<a href'), block.innerHTML);
  }
);

test(
  'the Today W/L numbers are escaped/coerced (sessionLP also comes verbatim from an imported backup)',
  () => {
    const html = R.formatWinLossToday({ wins: '<a href="https://evil">x</a>', losses: 0 });
    assert.ok(!html.includes('<a href'), html);
  }
);

test(
  'buildLastLpBlock / formatLpDeltaFlash survive a promotion record without post-game rank',
  () => {
    assert.doesNotThrow(() => R.buildLastLpBlock({ lastLpDelta: { promoted: true, capturedAt: Date.now() } }));
    assert.doesNotThrow(() => R.formatLpDeltaFlash({ demoted: true }));
  }
);

test('buildLastLpBlock uses textContent, so delta fields cannot inject markup', () => {
  const block = R.buildLastLpBlock({ lastLpDelta: { promoted: true, post: { tier: '<img src=x>', division: 'I' }, capturedAt: Date.now() } });
  assert.equal(block.innerHTML, '');
  assert.match(block.textContent, /<img src=x>/i);
});

test('queueName and the last-5 dimming treat learned 5s ids as tracked (L8)', () => {
  R.run('settings = { fivesQueueIds: [4242] }');
  assert.equal(R.queueName(4242), 'Ranked 5s');
  assert.equal(R.queueName(440), 'Ranked Flex');
});

test('keyFormatInvalid is driven by apiKeySet/apiKeyFormatOk only (L2)', () => {
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true }");
  assert.equal(R.keyFormatInvalid(), false);
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: false }");
  assert.equal(R.keyFormatInvalid(), true);
  R.run("settings = { apiKey: 'RGAPI-legacy' }");
  assert.equal(R.keyFormatInvalid(), true, 'a raw apiKey field is no longer consulted');
});
