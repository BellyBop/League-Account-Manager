'use strict';

// Third QA pass (renderer): N1 note drafts against the real buildNotes,
// N10 init() error state, N7/N2 card blocks with restored (derived-state-free)
// accounts, and the custom-tags UI (tag editor keyboard handling, filter
// chips, Any/All radiogroup). src/renderer.js runs unmodified in a vm with a
// fake DOM, like qa2.renderer.test.js, but this fake DOM supports simple
// ".class" selectors, insertBefore/remove and a configurable window.api.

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

function makeDom() {
  const state = { activeElement: null };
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
      this.disabled = false;
      this.placeholder = '';
      this.offsetParent = {};
      this.parent = null;
    }
    set className(v) { this.classList = new FakeClassList(); String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c)); }
    get className() { return [...this.classList.set].join(' '); }
    appendChild(c) { if (c.parent) c.remove(); this.children.push(c); c.parent = this; return c; }
    append(...cs) { cs.forEach((c) => this.appendChild(c)); }
    insertBefore(c, ref) {
      if (c.parent) c.remove();
      const i = this.children.indexOf(ref);
      if (i === -1) this.children.push(c); else this.children.splice(i, 0, c);
      c.parent = this;
      return c;
    }
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter((x) => x !== this);
      this.parent = null;
      if (state.activeElement === this) state.activeElement = null;
    }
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
    click() { return this.dispatch('click'); }
    contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
    descendants() { const out = []; const walk = (n) => n.children.forEach((c) => { out.push(c); walk(c); }); walk(this); return out; }
    // Simple selectors only: ".class", "tag", '[data-x="v"]', and
    // descendant combinations of those (".notes-block textarea").
    matches(simple) {
      let m;
      if ((m = /^\.([\w-]+)$/.exec(simple))) return this.classList.contains(m[1]);
      if ((m = /^\[data-([\w-]+)="(.*)"\]$/.exec(simple))) return this.dataset[m[1]] === m[2].replace(/\\(.)/g, '$1');
      return this.tagName === simple.toUpperCase();
    }
    querySelectorAll(sel) {
      const parts = sel.trim().split(/\s+/);
      const last = parts.pop();
      return this.descendants().filter((n) => {
        if (!n.matches(last)) return false;
        let need = parts.length - 1;
        for (let a = n.parent; a && a !== this && need >= 0; a = a.parent) if (a.matches(parts[need])) need -= 1;
        return need < 0;
      });
    }
    querySelector(sel) {
      const found = this.querySelectorAll(sel)[0];
      if (found) return found;
      // Elements created through innerHTML aren't parsed: hand back a stable
      // placeholder for a class that the markup mentions.
      const m = /^\.([\w-]+)$/.exec(sel);
      if (m && new RegExp(`class="[^"]*\\b${m[1]}\\b`).test(this.innerHTML)) {
        this.placeholders = this.placeholders || {};
        if (!this.placeholders[sel]) { this.placeholders[sel] = new FakeElement(); this.placeholders[sel].className = m[1]; }
        return this.placeholders[sel];
      }
      return null;
    }
    focus() { state.activeElement = this; }
    blur() { if (state.activeElement === this) state.activeElement = null; this.dispatch('blur'); }
    select() {}
    closest(sel) {
      const m = /^\[data-([\w-]+)\]$/.exec(sel);
      for (let n = this; n; n = n.parent) if (m && n.dataset && n.dataset[m[1]] !== undefined) return n;
      return null;
    }
    scrollIntoView() {}
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; }
  }
  return { FakeElement, state };
}

// `api` overrides; anything not given returns a promise that never settles,
// so init() and friends park harmlessly.
function loadRenderer(api = {}) {
  const { FakeElement, state } = makeDom();
  const byId = new Map();
  const docListeners = {};
  const alerts = [];
  const storage = new Map();
  const document = {
    getElementById: (id) => { if (!byId.has(id)) { const e = new FakeElement(); e.id = id; byId.set(id, e); } return byId.get(id); },
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener: () => {},
    querySelectorAll: () => [],
    querySelector: () => null,
    contains: () => true,
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    get activeElement() { return state.activeElement; },
  };
  const never = () => new Promise(() => {});
  const apiProxy = new Proxy(api, { get: (target, k) => (k in target ? target[k] : never) });
  const ctx = {
    document,
    window: { api: apiProxy, focus: () => {} },
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0,
    alert: (m) => alerts.push(m), confirm: () => true,
    console,
    CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    MutationObserver: class { observe() {} },
    Option: class { constructor(text, value) { this.text = text; this.value = value === undefined ? text : value; } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(fromRoot('src/renderer.js'), 'utf8'), ctx, { filename: 'renderer.js' });
  ctx.run = (code) => vm.runInContext(code, ctx);
  ctx.byId = (id) => document.getElementById(id);
  ctx.state = state;
  ctx.docListeners = docListeners;
  ctx.alerts = alerts;
  ctx.storage = storage;
  ctx.FakeElement = FakeElement;
  return ctx;
}

const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 10; i++) await tick(); }

// ---------------------------------------------------------------------------
// N1 — note drafts, driven through the real buildNotes()
// ---------------------------------------------------------------------------
test('N1: note drafts with the real buildNotes()', async (t) => {
  const R = loadRenderer();
  const cardsEl = R.run('cardsEl');
  // Puts a card built by the real buildNotes into #cards, like render() does.
  const mount = (account) => {
    const card = new R.FakeElement('article');
    card.dataset.id = account.id;
    const block = R.buildNotes(account);
    card.appendChild(block);
    cardsEl.appendChild(card);
    return { card, ta: block.children.find((c) => c.tagName === 'TEXTAREA'), saveBtn: block.children[1].children[1] };
  };
  const redraw = () => {
    const drafts = R.captureNoteDrafts();
    cardsEl.children = [];
    const rebuilt = R.run('accounts').map(mount);
    R.restoreNoteDrafts(drafts);
    return rebuilt;
  };
  t.afterEach(() => { cardsEl.children = []; R.state.activeElement = null; });

  await t.test('buildNotes records the text it rendered as dataset.base', () => {
    const { ta } = mount({ id: 'a', notes: 'hello' });
    assert.equal(ta.dataset.base, 'hello');
    assert.equal(mount({ id: 'b' }).ta.dataset.base, '');
  });

  await t.test('an Edit-modal save that changed the notes wins over the unchanged card text', () => {
    R.run("accounts = [{ id: 'a', notes: 'A' }]");
    mount(R.run('accounts')[0]);
    R.run("accounts = [{ id: 'a', notes: 'B' }]"); // modal saved B, list reloaded
    const [card] = redraw();
    assert.equal(card.ta.value, 'B');
  });

  await t.test('a typed draft survives a refresh render when nothing changed elsewhere', () => {
    R.run("accounts = [{ id: 'a', notes: 'A' }]");
    const { ta } = mount(R.run('accounts')[0]);
    ta.value = 'A + more';
    const [card] = redraw();
    assert.equal(card.ta.value, 'A + more');
    // and survives a second render too (base is still the saved text)
    cardsEl.children = [card.card];
    const [again] = redraw();
    assert.equal(again.ta.value, 'A + more');
  });

  await t.test(
    'text typed after clicking the card\'s own "Save notes" survives the next render',
    () => {
      R.run("accounts = [{ id: 'a', notes: 'A' }]");
      const { ta, saveBtn } = mount(R.run('accounts')[0]);
      ta.value = 'C';
      saveBtn.click(); // account.notes = 'C' (synchronously, before the IPC await)
      ta.value = 'C, then more typing';
      ta.focus();
      const [card] = redraw();
      assert.equal(card.ta.value, 'C, then more typing');
    }
  );

  await t.test('a draft on a card that a filter hides is lost (pre-existing, documented)', () => {
    R.run("accounts = [{ id: 'a', notes: 'A' }]");
    const { ta } = mount(R.run('accounts')[0]);
    ta.value = 'draft';
    const drafts = R.captureNoteDrafts();
    cardsEl.children = []; // filtered out: no card rebuilt
    R.restoreNoteDrafts(drafts);
    cardsEl.children = [];
    const [card] = R.run('accounts').map(mount); // filter cleared later
    assert.equal(card.ta.value, 'A', 'the draft is gone once its card was not rendered');
  });
});

// ---------------------------------------------------------------------------
// N10 — init() when the account list can't be read
// ---------------------------------------------------------------------------
test('N10: init() with an unreadable account list', async (t) => {
  const failing = () => Promise.reject(new Error("Error invoking remote method 'accounts:get': Error: ACCOUNTS_UNREADABLE"));
  const R = loadRenderer({
    getRegions: async () => ({ oce: { label: 'OCE' } }),
    getSettings: async () => ({ apiKeySet: false, apiKeyFormatOk: false, defaultRegion: 'oce' }),
    getAccounts: failing,
    getMastery: async () => null,
    getAppVersion: async () => '1.3.6',
    getChampionCatalog: async () => null,
    addAccount: failing,
  });
  R.byId('loadError').classList.add('hidden'); // as in index.html
  await settle();

  await t.test('the #loadError banner is shown and the window stays usable (wireEvents ran)', () => {
    assert.equal(R.byId('loadError').classList.contains('hidden'), false);
    assert.deepEqual([...R.run('accounts')], []);
    assert.ok((R.byId('addBtn').listeners.click || []).length, 'buttons are wired');
    assert.ok((R.byId('settingsBtn').listeners.click || []).length);
    assert.ok((R.docListeners.keydown || []).length, 'keyboard shortcuts are wired');
    assert.equal(R.byId('emptyState').classList.contains('hidden'), false, 'empty state rendered (alongside the banner)');
  });

  await t.test('index.html has the banner, hidden by default, announced as an alert', () => {
    const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
    assert.match(html, /<div id="loadError" class="key-warning hidden" role="alert">/);
  });

  await t.test(
    'adding an account while the list is unreadable tells the user it failed',
    { todo: 'BUG (Low): saveAccountModal has no try/catch — window.api.addAccount rejects (ACCOUNTS_UNREADABLE), the promise rejection is unhandled, the modal just stays open with no message. Nothing is overwritten (main refuses), so it is UX only' },
    async () => {
      R.byId('fieldRiotId').value = 'New#1';
      R.byId('fieldLabel').value = 'Smurf';
      R.run('editingId = null');
      await R.saveAccountModal().catch(() => {});
      assert.ok(R.alerts.length > 0, 'some feedback is shown');
    }
  );
});

// ---------------------------------------------------------------------------
// N2 / N7 — cards for a freshly restored account (derived state dropped)
// ---------------------------------------------------------------------------
test('N2/N7: a restored account (sessionLP/goalProgress/todayMatches null) renders without errors', () => {
  const R = loadRenderer();
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true }");
  const restored = {
    id: 'r1', label: 'Smurf', riotId: 'R#1', region: 'oce', notes: '', tags: ['<b>x</b>'],
    sessionLP: null, todayMatches: null, goal: { tier: 'GOLD', rank: 'I', setAt: 1 }, goalProgress: null,
    lpLog: [], lastLpDelta: { queue: 'solo', promoted: false, demoted: false, remake: false, lpChange: null, pre: null, post: null, capturedAt: 0, gameId: null },
    cache: null,
  };
  assert.doesNotThrow(() => R.buildCard(restored));
  // Once a refresh fills the cache but before goal progress lands:
  const withCache = { ...restored, cache: { solo: { tier: 'GOLD', rank: 'II', lp: 10, wins: 1, losses: 1 }, games: [] } };
  assert.doesNotThrow(() => R.buildCard(withCache));
  assert.match(R.buildGoalBlock(withCache).innerHTML, /Goal: Gold I/);
  // A sanitised lastLpDelta with no usable change shows nothing rather than "NaN LP".
  assert.equal(R.buildLastLpBlock(withCache), null);
  // Today strip with null sessionLP/netLpToday.
  assert.match(R.formatWinLossToday(R.todayWinLossFor(null, 'solo')), /&nbsp;/);
  assert.match(R.formatNetLpToday(R.todayNetLpFor(undefined, 'solo')), /No LP tracked/);
});

test('N7: rankLabel/formatLpDeltaFlash with odd snapshots', () => {
  const R = loadRenderer();
  assert.equal(R.rankLabel({ tier: 'MASTER', division: 'NA' }), 'Master');
  assert.equal(R.rankLabel({ tier: 'GOLD', division: 'II' }), 'Gold II');
  assert.equal(R.rankLabel({ tier: 'GOLD' }), 'Gold', 'sanitised snapshot with no division');
  assert.equal(R.rankLabel({ tier: 5 }), 'Unknown');
  assert.equal(R.formatLpDeltaFlash({ queue: 'fives', promoted: true, post: { tier: 'SILVER', division: 'III' } }), '5s: Promoted! Silver III');
  assert.equal(R.formatLpDeltaFlash({ queue: 'flex', lpChange: 'x' }), 'Flex: Game recorded');
  assert.equal(R.formatLpDeltaFlash({ queue: 'flex', lpChange: NaN }), 'Flex: Game recorded');
  assert.equal(R.formatLpDeltaFlash({ remake: true }), 'Solo/Duo: Remake — no LP change');
  const block = R.buildLastLpBlock({ lastLpDelta: { queue: 'flex', demoted: true, post: { tier: 'DIAMOND', division: 'I' }, capturedAt: Date.now() } });
  assert.match(block.textContent, /^Last Flex game: Demoted to Diamond I/);
});

// ---------------------------------------------------------------------------
// Tags — editor keyboard handling
// ---------------------------------------------------------------------------
test('tag editor (setupTagEditor / commitTagInput / renderModalTags)', async (t) => {
  const R = loadRenderer();
  const editor = R.byId('fieldTags');
  const input = R.byId('fieldTagInput');
  editor.appendChild(input);
  R.setupTagEditor();
  const key = (k) => input.dispatch('keydown', { key: k });
  const tags = () => [...R.run('modalTags')];
  const chips = () => editor.querySelectorAll('.tag-chip');
  t.beforeEach(() => { R.setModalTags([]); input.value = ''; });

  await t.test('Enter with text adds the tag and is consumed (never reaches a submit/close)', () => {
    input.value = '  flex   only ';
    const evt = key('Enter');
    assert.equal(evt.defaultPrevented, true);
    assert.deepEqual(tags(), ['flex only']);
    assert.equal(input.value, '');
    assert.equal(chips().length, 1);
    assert.equal(chips()[0].children[0].textContent, 'flex only');
  });

  await t.test('comma adds; comma with nothing typed is swallowed; Enter with nothing typed is left alone', () => {
    input.value = 'duo';
    assert.equal(key(',').defaultPrevented, true);
    assert.deepEqual(tags(), ['duo']);
    assert.equal(key(',').defaultPrevented, true, 'a bare comma never lands in the input');
    assert.equal(key('Enter').defaultPrevented, false);
    assert.deepEqual(tags(), ['duo']);
  });

  await t.test('Backspace on an empty input removes the last tag; with text it does not', () => {
    R.setModalTags(['a', 'b']);
    input.value = 'x';
    key('Backspace');
    assert.deepEqual(tags(), ['a', 'b']);
    input.value = '';
    key('Backspace');
    assert.deepEqual(tags(), ['a']);
    key('Backspace');
    key('Backspace'); // nothing left: no throw
    assert.deepEqual(tags(), []);
  });

  await t.test('pasting "a, b, c" (input event) adds all three; case-insensitive duplicates are ignored', () => {
    R.setModalTags(['Duo']);
    input.value = 'a, b,DUO, c';
    input.dispatch('input');
    assert.deepEqual(tags(), ['Duo', 'a', 'b', 'c']);
    assert.equal(input.value, '');
  });

  await t.test('blur commits pending text; the commit in saveAccountModal afterwards does not double-add', () => {
    input.value = 'main';
    input.dispatch('blur');
    assert.deepEqual(tags(), ['main']);
    R.commitTagInput();
    assert.deepEqual(tags(), ['main']);
    assert.equal(chips().length, 1);
  });

  await t.test('at 12 tags the input is disabled with a hint; removing one re-enables and refocuses it', () => {
    R.setModalTags(Array.from({ length: 12 }, (_, i) => `t${i}`));
    assert.equal(input.disabled, true);
    assert.match(input.placeholder, /Up to 12 tags/);
    const remove = chips()[3].children.find((c) => c.classList.contains('tag-remove'));
    assert.equal(remove.getAttribute('aria-label'), 'Remove tag t3');
    remove.click();
    assert.deepEqual(tags().length, 11);
    assert.equal(tags().includes('t3'), false);
    assert.equal(input.disabled, false);
    assert.equal(R.state.activeElement, input);
  });

  await t.test('typing two tags with one slot left keeps the first and drops the rest silently', () => {
    R.setModalTags(Array.from({ length: 11 }, (_, i) => `t${i}`));
    input.value = 'x, y';
    key('Enter');
    assert.deepEqual(tags().slice(-1), ['x']);
    assert.equal(tags().length, 12);
  });

  await t.test('tag text with markup is shown as text, and suggestions are built as Options', () => {
    R.run(`accounts = [{ id: 'a', tags: ['<img src=x onerror=alert(1)>'] }]`);
    R.setModalTags(['<b>bold</b>']);
    assert.equal(chips()[0].children[0].textContent, '<b>bold</b>');
    assert.equal(chips()[0].innerHTML, '');
    const list = R.byId('tagSuggestions');
    assert.equal(list.children[0].text, '<img src=x onerror=alert(1)>');
    R.run('accounts = []');
  });

  await t.test(
    'pasting several comma-separated tags is not cut off by the input\'s maxlength',
    { todo: 'BUG (Low): #fieldTagInput has maxlength="24" (index.html:141), the per-tag limit — but the field also accepts comma-separated lists ("pasting a, b, c" is supported in setupTagEditor), and the browser truncates a pasted list to 24 characters before the input event, silently dropping the later tags. Drop maxlength (normalizeTagList already caps each tag) or enforce it per segment' },
    () => {
      const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
      const tag = /<input[^>]*id="fieldTagInput"[^>]*>/.exec(html)[0];
      const m = /maxlength="(\d+)"/.exec(tag);
      assert.ok(!m || Number(m[1]) >= 24 * 12 + 2 * 11, `maxlength=${m && m[1]}`);
    }
  );
});

// ---------------------------------------------------------------------------
// Tags — Enter in the modal, filters, chips, Any/All
// ---------------------------------------------------------------------------
test('tags: Enter inside the account modal does not close or submit it (global handlers)', async () => {
  const R = loadRenderer({
    getRegions: async () => ({}),
    getSettings: async () => ({}),
    getAccounts: async () => [],
    getMastery: async () => null,
    getAppVersion: async () => 'x',
    getChampionCatalog: async () => null,
  });
  await settle();
  R.byId('accountModal').classList.remove('hidden');
  let saved = false;
  R.byId('accountSaveBtn').listeners.click = [() => { saved = true; }];
  for (const fn of R.docListeners.keydown || []) fn({ key: 'Enter', target: R.byId('fieldTagInput'), preventDefault() {}, stopPropagation() {} });
  assert.equal(R.byId('accountModal').classList.contains('hidden'), false);
  assert.equal(saved, false);
  const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
  assert.equal(/<form/i.test(html), false, 'no <form> for Enter to implicitly submit');
});

test('tags: filter panel row, stale filter tags and the Any/All radiogroup', async (t) => {
  const R = loadRenderer();
  const any = R.byId('filterTagModeAny');
  const all = R.byId('filterTagModeAll');
  any.dataset.mode = 'any';
  all.dataset.mode = 'all';
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true }");
  t.afterEach(() => R.run("filterTags = []; filterTagMode = 'any'; accounts = []"));

  await t.test('a filter tag no account has any more still gets a chip so it can be cleared', () => {
    R.run(`accounts = [{ id: 'a', tags: ['duo'] }]; filterTags = ['Gone']; filterTagMode = 'all'`);
    assert.equal(R.matchesFilters(R.run('accounts')[0]), false, 'stale tag in "all" mode hides everything');
    R.buildFilterTagRow();
    const row = R.byId('filterTagRow');
    const labels = row.children.map((c) => c.children[0].textContent);
    assert.deepEqual(labels, ['duo', 'Gone']);
    const gone = row.children[1];
    assert.equal(gone.getAttribute('aria-pressed'), 'true');
    R.toggleTagFilter('gone'); // case-insensitive removal
    assert.deepEqual([...R.run('filterTags')], []);
  });

  await t.test('Any/All: exactly one radio checked and tabbable; arrows switch and move focus', () => {
    R.storage.clear();
    R.run("filterTagMode = 'any'");
    R.setupFilterPanel();
    R.buildFilterTagRow();
    assert.equal(any.getAttribute('aria-checked'), 'true');
    assert.equal(all.getAttribute('aria-checked'), 'false');
    assert.equal(any.tabIndex, 0);
    assert.equal(all.tabIndex, -1);
    const evt = any.dispatch('keydown', { key: 'ArrowRight' });
    assert.equal(evt.defaultPrevented, true);
    assert.equal(R.run('filterTagMode'), 'all');
    assert.equal(R.state.activeElement, all);
    assert.equal(all.getAttribute('aria-checked'), 'true', 'render() rebuilt the row');
    assert.equal(all.tabIndex, 0);
    all.dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(R.run('filterTagMode'), 'any');
    assert.equal(JSON.parse(R.storage.get('accountFilters')).tagMode, 'any', 'persisted');
  });

  await t.test('a card tag chip toggles the filter without bubbling to the card', () => {
    const acc = { id: 'a', label: 'Smurf', riotId: 'A#1', region: 'oce', tags: ['Duo'] };
    R.run('accounts = []');
    R.run('accounts').push(acc);
    const card = R.buildCard(acc);
    const identity = card.children[0].children.find((c) => c.classList.contains('card-identity'));
    const chip = identity.querySelector('.tag-chip');
    assert.equal(chip.title, 'Show only accounts tagged "Duo"');
    const evt = chip.click();
    assert.equal(evt.propagationStopped, true);
    assert.deepEqual([...R.run('filterTags')], ['Duo']);
    chip.click();
    assert.deepEqual([...R.run('filterTags')], []);
  });

  await t.test('saved filters: corrupt JSON, non-array tags and >12 tags are handled', () => {
    R.storage.set('accountFilters', '{not json');
    R.run("filterTags = ['keep']");
    assert.doesNotThrow(() => R.loadSavedFilters());
    R.storage.set('accountFilters', JSON.stringify({ tags: { 0: 'x' } }));
    R.loadSavedFilters();
    assert.deepEqual([...R.run('filterTags')], []);
    R.storage.set('accountFilters', JSON.stringify({ tags: Array.from({ length: 20 }, (_, i) => `t${i}`) }));
    R.loadSavedFilters();
    assert.equal(R.run('filterTags').length, 12);
  });
});
