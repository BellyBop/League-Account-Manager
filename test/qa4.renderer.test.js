'use strict';

// Fourth QA pass (renderer): champion/skin Find, the tray status push,
// appearance pickers, CSV export feedback, playtime in the Today strip and
// the N14/N16 fixes. src/renderer.js runs unmodified in a vm with the same
// fake DOM as qa3.renderer.test.js (copied below, not shared, so the earlier
// pass's file stays untouched).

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
    // Unlike qa3's copy: assigning '' clears children (renderFindResults
    // empties its box that way). Other markup is still not parsed.
    get innerHTML() { return this._html || ''; }
    set innerHTML(v) {
      this._html = String(v);
      if (this._html === '' && this.children) { this.children.forEach((c) => { c.parent = null; }); this.children = []; }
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

// Walks a find-results row: [img?, info[name, sub, owners[chips..., missing?]]].
function rowParts(row) {
  const info = row.children.find((c) => c.classList.contains('find-info'));
  const [name, sub, owners] = info.children;
  const chips = owners.children.filter((c) => c.classList.contains('find-owner'));
  const missing = owners.children.find((c) => c.classList.contains('find-missing'));
  return { name: name.textContent, sub: sub.textContent, chips, owners: chips.map((c) => c.textContent), missing: missing && missing.textContent };
}
const findRows = (R) => R.byId('findResults').children.filter((c) => c.classList.contains('find-item'));
const findNotes = (R) => R.byId('findResults').children.filter((c) => c.classList.contains('find-empty')).map((c) => c.textContent);

// ---------------------------------------------------------------------------
// Find a champion / skin across accounts
// ---------------------------------------------------------------------------
test('find: champion / skin search across accounts', async (t) => {
  const R = loadRenderer();
  t.afterEach(() => R.run('accounts = []; findIndex = null; championById = new Map()'));

  await t.test('names, subtitles and owner chips are plain text (never markup)', () => {
    R.run(`
      championById = new Map([[103, { name: 'Ahri' }]]);
      accounts = [{ id: 'a', label: '<b>Main</b>', riotId: '<img src=x onerror=alert(1)>#1',
        inventory: { ownedChampionIds: [103], ownedSkins: [{ id: 103001, championId: 103, name: '<script>x</script> Ahri' }] } }];
      findIndex = buildOwnershipIndex();
      renderFindResults('ahri');
    `);
    const rows = findRows(R);
    assert.equal(rows.length, 2);
    const skin = rowParts(rows[1]);
    assert.equal(skin.name, '<script>x</script> Ahri');
    assert.deepEqual(skin.owners, ['<img src=x onerror=alert(1)>#1']);
    for (const n of [R.byId('findResults'), ...R.byId('findResults').descendants()]) assert.equal(n.innerHTML, '', 'no innerHTML anywhere');
  });

  await t.test('owner chips prefer the live IGN, then Riot ID, then label', () => {
    assert.equal(R.accountDisplayName({ cache: { ign: 'New#1' }, riotId: 'Old#1', label: 'L' }), 'New#1');
    assert.equal(R.accountDisplayName({ riotId: 'Old#1', label: 'L' }), 'Old#1');
    assert.equal(R.accountDisplayName({ label: 'L' }), 'L');
    assert.equal(R.accountDisplayName({}), 'Account');
  });

  await t.test('"not on" hint: names up to 3 accounts, then a count', () => {
    R.run(`
      championById = new Map([[1, { name: 'Annie' }], [2, { name: 'Olaf' }]]);
      accounts = ['a','b','c','d','e'].map((id, i) => ({ id, riotId: id.toUpperCase() + '#1',
        // championsOwned marks a collection that really loaded (an empty,
        // never-loaded one isn't counted — see inventoryKnown, N30).
        inventory: { championsOwned: i === 0 ? 2 : i < 2 ? 1 : 0, ownedChampionIds: i === 0 ? [1, 2] : i < 2 ? [2] : [], ownedSkins: [] } }));
      findIndex = buildOwnershipIndex();
    `);
    R.renderFindResults('annie');
    assert.equal(rowParts(findRows(R)[0]).missing, 'not on 4 other accounts');
    R.run('accounts = accounts.slice(0, 3); findIndex = buildOwnershipIndex()');
    R.renderFindResults('olaf');
    assert.equal(rowParts(findRows(R)[0]).missing, 'not on C#1');
    R.renderFindResults('annie');
    assert.equal(rowParts(findRows(R)[0]).missing, 'not on B#1, C#1');
  });

  await t.test('at most 50 rows, with a "showing the first 50 of N" note', () => {
    R.run(`
      championById = new Map([[1, { name: 'Annie' }]]);
      accounts = [{ id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [1],
        ownedSkins: Array.from({ length: 80 }, (_, i) => ({ id: 1001 + i, championId: 1, name: 'Annie skin ' + i })) } }];
      findIndex = buildOwnershipIndex();
    `);
    R.renderFindResults('annie');
    assert.equal(findRows(R).length, 50);
    assert.deepEqual(findNotes(R), ['Showing the first 50 of 81 — type more to narrow it down.']);
    assert.equal(rowParts(findRows(R)[0]).sub, 'Champion', 'champions sort before skins');
  });

  await t.test('empty states: no data, empty query, no match', () => {
    R.run("accounts = [{ id: 'a', riotId: 'A#1' }]; findIndex = buildOwnershipIndex()");
    R.renderFindResults('ahri');
    assert.match(findNotes(R)[0], /No collection data yet/);
    R.run("accounts = [{ id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [1], ownedSkins: [] } }]; findIndex = buildOwnershipIndex()");
    R.renderFindResults('  ');
    assert.deepEqual(findNotes(R), ['Type a champion or skin name.']);
    R.renderFindResults('zzz');
    assert.deepEqual(findNotes(R), ['None of your accounts own anything matching that.']);
  });

  await t.test('without the champion catalog: champions fall back to "Champion <id>", skins keep their client name', () => {
    R.run(`
      championById = new Map();
      accounts = [{ id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [103], ownedSkins: [{ id: 103015, name: 'Star Guardian Ahri' }, { id: 5 }] } }];
      findIndex = buildOwnershipIndex();
    `);
    const names = R.run('findIndex.items.map((i) => i.name)');
    assert.deepEqual([...names], ['Champion 103', 'Star Guardian Ahri', 'Skin 5']);
    assert.equal(R.findMatches('ahri').length, 1, 'only the skin: the champion name is unknown offline');
    assert.equal(R.run('findIndex.items[2]').img, null, 'a skin id below 1000 maps to champion 0: no picture URL');
    assert.equal(R.run('findIndex.items[1]').img, 'https://cdn.communitydragon.org/latest/champion/103/tile/skin/15', 'championId derived from the skin id');
  });

  await t.test('openFindModal loads the catalog when missing and reports coverage', async () => {
    let catalogCalls = 0;
    const R2 = loadRenderer({ getChampionCatalog: async () => { catalogCalls += 1; return { champions: [{ id: 103, name: 'Ahri' }] }; } });
    R2.run(`accounts = [
      { id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [103], ownedSkins: [] } },
      { id: 'b', riotId: 'B#1' },
    ]`);
    R2.byId('findModal').classList.add('hidden');
    await R2.openFindModal();
    assert.equal(catalogCalls, 1);
    assert.equal(R2.byId('findModal').classList.contains('hidden'), false);
    assert.match(R2.byId('findCoverage').textContent, /^Searching 1 of 2 accounts/);
    assert.equal(R2.state.activeElement, R2.byId('findInput'));
    assert.equal(R2.findMatches('ahri')[0].name, 'Ahri');
    await R2.openFindModal();
    assert.equal(catalogCalls, 1, 'not refetched once loaded');
  });

  await t.test('an owner chip closes the modal and jumps to the card (id escaped with CSS.escape)', () => {
    const cardsEl = R.run('cardsEl');
    const card = new R.FakeElement('article');
    card.dataset.id = 'we"ird';
    let scrolled = 0;
    card.scrollIntoView = () => { scrolled += 1; };
    cardsEl.appendChild(card);
    R.run(`accounts = [{ id: 'we"ird', riotId: 'A#1', inventory: { ownedChampionIds: [1], ownedSkins: [] } }];
      championById = new Map([[1, { name: 'Annie' }]]); findIndex = buildOwnershipIndex()`);
    R.byId('findModal').classList.remove('hidden');
    R.renderFindResults('annie');
    rowParts(findRows(R)[0]).chips[0].click();
    assert.equal(R.byId('findModal').classList.contains('hidden'), true);
    assert.equal(scrolled, 1);
    assert.ok(card.classList.contains('jump-highlight'));
    cardsEl.children = [];
  });

  await t.test(
    'an owner chip for an account hidden by the search/filters still gets the user there (or says why)',
    () => {
      R.run(`accounts = [{ id: 'hidden1', riotId: 'A#1', inventory: { ownedChampionIds: [1], ownedSkins: [] } }];
        championById = new Map([[1, { name: 'Annie' }]]); findIndex = buildOwnershipIndex()`);
      R.byId('findModal').classList.remove('hidden');
      R.renderFindResults('annie');
      rowParts(findRows(R)[0]).chips[0].click(); // no card with that id is rendered
      const modalStillOpen = !R.byId('findModal').classList.contains('hidden');
      const cardNowRendered = R.run('cardsEl').querySelectorAll('[data-id="hidden1"]').length > 0;
      assert.ok(modalStillOpen || cardNowRendered);
    }
  );

  await t.test(
    'a skin listed twice in one inventory gives that account one owner chip',
    () => {
      R.run(`championById = new Map([[103, { name: 'Ahri' }]]);
        accounts = [{ id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [103, 103], ownedSkins: [{ id: 103015, championId: 103, name: 'SG Ahri' }, { id: 103015, championId: 103, name: 'SG Ahri' }] } }];
        findIndex = buildOwnershipIndex()`);
      for (const it of R.findMatches('ahri')) assert.equal(it.owners.length, 1, it.name);
    }
  );

  await t.test(
    'an account whose collection never loaded (wallet-only inventory) is not reported as "not owning" things',
    () => {
      R.run(`championById = new Map([[103, { name: 'Ahri' }]]);
        accounts = [
          { id: 'a', riotId: 'A#1', inventory: { championsOwned: 1, ownedChampionIds: [103], ownedSkins: [] } },
          { id: 'w', riotId: 'Wallet#1', inventory: { blueEssence: 500, championsOwned: null, ownedChampionIds: [], ownedSkins: [] } },
        ];
        findIndex = buildOwnershipIndex()`);
      assert.deepEqual([...R.run('findIndex.withData.map((a) => a.id)')], ['a']);
    }
  );

  await t.test('performance: 30 accounts x 170 champions x 400 skins, 12 keystrokes', () => {
    R.run(`
      championById = new Map(Array.from({ length: 170 }, (_, i) => [i + 1, { name: 'Champ' + (i + 1) }]));
      accounts = Array.from({ length: 30 }, (_, a) => ({ id: 'acc' + a, riotId: 'P' + a + '#1', inventory: {
        ownedChampionIds: Array.from({ length: 170 }, (_, i) => i + 1),
        ownedSkins: Array.from({ length: 400 }, (_, i) => ({ id: ((i % 170) + 1) * 1000 + 1 + Math.floor(i / 170) + (a % 3), name: 'Skin ' + i })),
      } }));
    `);
    const t0 = process.hrtime.bigint();
    R.run('findIndex = buildOwnershipIndex()');
    const typed = 'champ12 skin';
    for (let i = 1; i <= typed.length; i++) R.renderFindResults(typed.slice(0, i));
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `took ${ms.toFixed(0)} ms`);
  });
});

// ---------------------------------------------------------------------------
// Tray status pushed from the renderer
// ---------------------------------------------------------------------------
test('tray status push', async (t) => {
  const sent = [];
  const R = loadRenderer({ setTrayStatus: async (s) => { sent.push(s); return true; } });
  const card = (extra) => ({ id: 'a', label: 'Main', riotId: 'A#1', ...extra });

  await t.test('signed out, then signed in on a tracked account, sends only real changes', () => {
    R.run('activeAccountStatus = { signedIn: false }; pushTrayStatus()');
    assert.deepEqual({ ...sent.pop() }, { signedIn: null, today: null });
    R.run('pushTrayStatus()');
    assert.equal(sent.length, 0, 'deduplicated');
    R.run(`accounts = [${JSON.stringify(card({ sessionLP: { solo: { wins: 2, losses: 1 } }, netLpToday: { solo: { total: 18, gamesCounted: 3 } } }))}];
      activeAccountStatus = { signedIn: true, ign: 'A#1', matchedLabel: 'Main', matchedAccountId: 'a' }; pushTrayStatus()`);
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'A#1 (Main)', today: '2W 1L · +18 LP' });
  });

  await t.test('a signed-in account that is not tracked shows its IGN and no day', () => {
    R.run("activeAccountStatus = { signedIn: true, ign: 'Other#9', matchedLabel: null, matchedAccountId: null }; pushTrayStatus()");
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'Other#9', today: null });
  });

  await t.test('render() after a refresh that changes the day pushes the new numbers', () => {
    R.run(`accounts = [${JSON.stringify(card({ sessionLP: { solo: { wins: 2, losses: 1 } } }))}];
      activeAccountStatus = { signedIn: true, ign: 'A#1', matchedLabel: 'Main', matchedAccountId: 'a' }; render()`);
    sent.length = 0;
    R.run('accounts[0].sessionLP = { solo: { wins: 3, losses: 1 } }; render()');
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'A#1 (Main)', today: '3W 1L' });
  });

  await t.test('deleting the matched account drops the day from the tray', () => {
    R.run('accounts = []; render()');
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'A#1 (Main)', today: null });
  });

  await t.test('net LP: a losing day shows a negative number without a "+"', () => {
    assert.equal(R.trayTodayText({ sessionLP: { solo: { wins: 0, losses: 2 } }, netLpToday: { solo: { total: -34, gamesCounted: 2 } } }), '0W 2L · -34 LP');
    assert.equal(R.trayTodayText({ sessionLP: { solo: { wins: 1, losses: 1 } }, netLpToday: { solo: { total: 0, gamesCounted: 2 } } }), '1W 1L · 0 LP');
    assert.equal(R.trayTodayText({ sessionLP: { solo: { wins: '9', losses: null } } }), 'no ranked games yet', 'non-numbers coerced');
  });

  await t.test(
    "after midnight the tray does not keep showing yesterday's W/L as today's",
    () => {
      const yesterdayAccount = {
        sessionLP: { solo: { wins: 5, losses: 3 } },
        todayMatches: { date: '2000-01-01' },
        playtimeToday: { date: '2000-01-01', seconds: 9000 },
      };
      assert.equal(R.trayTodayText(yesterdayAccount), 'no ranked games yet');
    }
  );
});

// ---------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------
test('appearance pickers', async (t) => {
  const saves = [];
  let respond = (changes, current) => ({ ...current, ...changes });
  const R = loadRenderer({ saveSettings: async (changes) => { saves.push(changes); return respond(changes, R.run('settings')); } });
  R.run('setupAppearance()');
  const swatches = () => R.byId('accentSwatches').children;
  const byKey = (k) => swatches().find((s) => s.dataset.accent === k);
  const root = () => R.document.documentElement;

  await t.test('six labelled radio swatches; exactly one checked and tabbable', () => {
    R.run("settings = { accentColor: 'gold', theme: 'dark' }; syncAppearancePickers()");
    assert.deepEqual(swatches().map((s) => s.dataset.accent), ['gold', 'blue', 'purple', 'green', 'red', 'pink']);
    for (const s of swatches()) {
      assert.equal(s.getAttribute('role'), 'radio');
      assert.ok(s.getAttribute('aria-label'));
      assert.equal(s.type, 'button');
    }
    assert.deepEqual(swatches().map((s) => s.getAttribute('aria-checked')), ['true', 'false', 'false', 'false', 'false', 'false']);
    assert.deepEqual(swatches().map((s) => s.tabIndex), [0, -1, -1, -1, -1, -1]);
  });

  await t.test('arrow keys wrap, select, move focus, apply live and save only the accent', async () => {
    saves.length = 0;
    const evt = byKey('gold').dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(evt.defaultPrevented, true);
    assert.equal(root().dataset.accent, 'pink');
    assert.equal(R.state.activeElement, byKey('pink'));
    assert.equal(byKey('pink').tabIndex, 0);
    assert.equal(byKey('gold').tabIndex, -1);
    await settle();
    assert.deepEqual(saves.map((s) => ({ ...s })), [{ accentColor: 'pink' }]);
    byKey('pink').dispatch('keydown', { key: 'ArrowDown' });
    assert.equal(root().dataset.accent, 'gold');
    byKey('gold').dispatch('keydown', { key: 'Tab' });
    await settle();
    assert.deepEqual(saves.map((s) => ({ ...s })), [{ accentColor: 'pink' }, { accentColor: 'gold' }], 'other keys do nothing');
  });

  await t.test('clicking a swatch and changing the theme select each save just that field', async () => {
    saves.length = 0;
    byKey('green').click();
    R.byId('fieldTheme').dispatch('change', { target: { value: 'midnight' } });
    await settle();
    assert.deepEqual(saves.map((s) => ({ ...s })), [{ accentColor: 'green' }, { theme: 'midnight' }]);
    assert.equal(root().dataset.theme, 'midnight');
    assert.equal(R.run('settings.accentColor'), 'green');
    assert.equal(R.run('settings.theme'), 'midnight');
  });

  await t.test('two quick changes end on the last one (responses arrive in order)', async () => {
    const pending = [];
    respond = (changes, current) => new Promise((res) => pending.push(() => res({ ...current, ...changes })));
    byKey('blue').click();
    byKey('purple').click();
    assert.equal(root().dataset.accent, 'purple');
    await settle();
    pending.shift()();
    await settle();
    pending.shift()();
    await settle();
    assert.equal(R.run('settings.accentColor'), 'purple');
    assert.equal(root().dataset.accent, 'purple');
    respond = (changes, current) => ({ ...current, ...changes });
  });

  await t.test(
    'an unknown saved accent (older/newer settings.json) still leaves the radiogroup reachable by keyboard',
    { todo: "BUG (Low): syncAppearancePickers (renderer.js:2473) uses settings.accentColor || 'gold' without the ACCENTS check applyAppearance does, so with an unknown value (e.g. 'teal' from a hand edit or a newer version) no swatch is aria-checked and every swatch has tabIndex -1: Tab skips the whole group. Use the same fallback as applyAppearance" },
    () => {
      R.run("settings = { accentColor: 'teal', theme: 'dark' }; applyAppearance(); syncAppearancePickers()");
      assert.equal(root().dataset.accent, 'gold');
      assert.equal(swatches().filter((s) => s.tabIndex === 0).length, 1);
      assert.equal(byKey('gold').getAttribute('aria-checked'), 'true');
    }
  );

  await t.test('an unknown saved theme shows Dark in the select', () => {
    R.run("settings = { accentColor: 'gold', theme: 'light' }; syncAppearancePickers()");
    assert.equal(R.byId('fieldTheme').value, 'dark');
  });
});

// ---------------------------------------------------------------------------
// Settings Save sends closeToTray; CSV export feedback; playtime in the strip
// ---------------------------------------------------------------------------
test('Settings Save carries closeToTray (and nothing appearance-related)', async () => {
  const saves = [];
  const R = loadRenderer({ saveSettings: async (c) => { saves.push(c); return { ...c }; }, validateApiKey: async () => ({ ok: true }) });
  R.run('settings = { apiKeySet: true, apiKeyFormatOk: true, accentColor: "pink" }');
  R.byId('fieldDefaultRegion').value = 'euw';
  R.byId('fieldCloseToTray').checked = true;
  R.byId('fieldLaunchOnStartup').checked = false;
  R.byId('fieldAutoUpdate').checked = true;
  R.byId('fieldApiKey').value = '';
  await R.saveSettings();
  assert.deepEqual({ ...saves[0] }, { defaultRegion: 'euw', launchOnStartup: false, autoUpdateCheck: true, closeToTray: true });
});

test('openSettings shows the saved closeToTray state', () => {
  const R = loadRenderer();
  R.run("settings = { closeToTray: true, accentColor: 'gold', theme: 'dark' }");
  R.openSettings();
  assert.equal(R.byId('fieldCloseToTray').checked, true);
  R.run("settings = { accentColor: 'gold', theme: 'dark' }");
  R.openSettings();
  assert.equal(R.byId('fieldCloseToTray').checked, false);
});

test('CSV export: success, failure and cancel feedback', async () => {
  let next;
  const R = loadRenderer({ exportAccountsCsv: async () => next });
  next = { ok: true, filePath: 'C:\\x\\a.csv', count: 1 };
  await R.exportCsv();
  assert.equal(R.alerts.pop(), 'Exported 1 account to:\nC:\\x\\a.csv');
  next = { ok: true, filePath: 'b.csv', count: 3 };
  await R.exportCsv();
  assert.match(R.alerts.pop(), /^Exported 3 accounts/);
  next = { ok: false, error: "EBUSY: resource busy or locked, open 'b.csv'" };
  await R.exportCsv();
  assert.match(R.alerts.pop(), /^Couldn't export the CSV: EBUSY/);
  next = { ok: false, error: 'CANCELED' };
  await R.exportCsv();
  assert.equal(R.alerts.length, 0);
});

test('playtime shows in the Today strip head as plain text, and not for another day', () => {
  const R = loadRenderer();
  const today = R.localTodayKey();
  const head = (account) => R.todayBadge(account).children.find((c) => c.classList.contains('today-head'));
  const pt = (account) => head(account).children.find((c) => c.classList.contains('today-playtime'));
  const node = pt({ id: 'a', sessionLP: { solo: { wins: 1, losses: 0 } }, playtimeToday: { date: today, seconds: 3 * 3600 + 5 * 60 } });
  assert.equal(node.textContent, '⏱ 3h 5m today');
  assert.equal(node.innerHTML, '');
  assert.equal(pt({ id: 'b', playtimeToday: { date: '2000-01-01', seconds: 9000 } }), undefined);
  assert.equal(pt({ id: 'c' }), undefined);
  assert.equal(R.formatDuration(89), '1m');
  assert.equal(R.formatDuration(59 * 60 + 40), '1h', 'rounding up to the hour shows "1h", not "60m"');
});

test('N14: refreshOne picks up fivesQueueIds and playtimeToday from the result', async () => {
  const R = loadRenderer({
    fetchAccountData: async () => ({ ok: true, data: { ign: 'A#1' }, sessionLP: null, goalProgress: null, netLpToday: null,
      playtimeToday: { date: '2026-01-01', seconds: 60 }, fivesQueueIds: [3140] }),
  });
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true, fivesQueueIds: [] }; accounts = [{ id: 'a', label: 'Main', riotId: 'A#1', region: 'oce' }]");
  await R.refreshOne('a');
  assert.deepEqual([...R.run('settings.fivesQueueIds')], [3140]);
  assert.deepEqual({ ...R.run('accounts[0].playtimeToday') }, { date: '2026-01-01', seconds: 60 });
});

test('init: appearance applied from saved settings; tray "Refresh all" is wired and queued while a refresh runs', async () => {
  let trayCb = null;
  const R = loadRenderer({
    getRegions: async () => ({ oce: { label: 'OCE' } }),
    getSettings: async () => ({ apiKeySet: false, apiKeyFormatOk: false, defaultRegion: 'oce', accentColor: 'blue', theme: 'slate' }),
    getAccounts: async () => [],
    getMastery: async () => null,
    getAppVersion: async () => '1.3.6',
    getChampionCatalog: async () => null,
    onTrayRefreshAll: (cb) => { trayCb = cb; return () => {}; },
    // syncMastery never settles, so the launch refreshAll() stays in progress.
  });
  await settle();
  assert.equal(typeof trayCb, 'function');
  assert.equal(R.document.documentElement.dataset.accent, 'blue');
  assert.equal(R.document.documentElement.dataset.theme, 'slate');
  assert.equal(R.run('refreshAllInProgress'), true);
  trayCb();
  assert.equal(R.run('refreshAllQueued'), true, 'a tray click during a running refresh is queued, not dropped');
});

// ---------------------------------------------------------------------------
// Stylesheet: WCAG contrast for every accent x theme, and theme coverage
// ---------------------------------------------------------------------------
function cssVars(block) {
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]));
}
function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

test('every accent x theme keeps WCAG AA contrast for text on the panels and the dark label text', () => {
  const css = fs.readFileSync(fromRoot('src/styles.css'), 'utf8');
  const base = cssVars(/:root\s*\{([^}]*)\}/.exec(css)[1]);
  const block = (sel) => { const m = new RegExp(`:root\[${sel}\]\s*\{([^}]*)\}`).exec(css); return m ? cssVars(m[1]) : {}; };
  const accents = ['gold', 'blue', 'purple', 'green', 'red', 'pink'];
  const themes = ['dark', 'midnight', 'slate'];
  const labelText = /\.card-label\s*\{[^}]*color:\s*(#[0-9a-fA-F]{6})/.exec(css)[1];
  const primaryText = /\.btn-primary\s*\{[^}]*color:\s*(#[0-9a-fA-F]{6})/.exec(css)[1];
  const failures = [];
  for (const th of themes) {
    for (const ac of accents) {
      const v = { ...base, ...block(`data-theme="${th}"`), ...block(`data-accent="${ac}"`) };
      const checks = [
        ['label text on accent', labelText, v.gold],
        ['primary button text on accent', primaryText, v.gold],
        ['accent text on panel-2', v.gold, v['bg-panel-2']],
        ['bright accent on panel-2', v['gold-bright'], v['bg-panel-2']],
        ['dim text on panel', v['text-dim'], v['bg-panel']],
        ['dim text on panel-2', v['text-dim'], v['bg-panel-2']],
        ['text on panel-2', v.text, v['bg-panel-2']],
        ['loss on panel-2', v.loss, v['bg-panel-2']],
        ['win on panel-2', v.win, v['bg-panel-2']],
      ];
      for (const [what, fg, bg] of checks) {
        const ratio = contrast(fg, bg);
        if (ratio < 4.5) failures.push(`${th}/${ac}: ${what} ${fg} on ${bg} = ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test(
  'theme-coloured surfaces follow the theme (no leftover navy literals outside :root)',
  () => {
    const css = fs.readFileSync(fromRoot('src/styles.css'), 'utf8');
    const outsideRoot = css.replace(/:root[^{]*\{[^}]*\}/g, '');
    assert.ok(!/rgba\(10,\s*14,\s*20/.test(outsideRoot), 'topbar');
    assert.ok(!/#0e131e/i.test(outsideRoot), 'card gradient');
  }
);
