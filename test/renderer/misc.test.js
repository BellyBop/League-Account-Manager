'use strict';

// App shell and shared helpers: escaping, queue names, modal close routing
// and focus, keyboard support, init(), the account modal's tag editor, the tray
// status push and CSV export feedback.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { loadRenderer, settle } = require('../helpers/rendererVm');
const { fromRoot } = require('../helpers/stubs');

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

test('escapeHtml escapes the characters that matter for element/attribute context', () => {
  assert.equal(R.escapeHtml('<img src=x onerror="a">&'), '&lt;img src=x onerror=&quot;a&quot;&gt;&amp;');
  assert.equal(R.escapeHtml(42), '42');
  assert.equal(R.escapeHtml("it's"), "it's", "single quote is not escaped — safe only while attributes stay double-quoted");
});

test('queueName uses the learned 5s ids from settings', () => {
  R.run('settings = { fivesQueueIds: [4242] }');
  assert.equal(R.queueName(4242), 'Ranked 5s');
  assert.equal(R.queueName(420), 'Ranked Solo/Duo');
  assert.equal(R.queueName(9999), 'Other queue');
});

// ---------------------------------------------------------------------------
// Modals, focus and keyboard
// ---------------------------------------------------------------------------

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

test('makeKeyboardClickable: focusable, named, Enter/Space click, other keys ignored', () => {
  const node = new R.FakeElement('span');
  R.makeKeyboardClickable(node, 'Copy Riot ID');
  assert.equal(node.attributes.role, 'button');
  assert.equal(node.tabIndex, 0);
  assert.equal(node.attributes['aria-label'], 'Copy Riot ID');
  assert.equal(node.dispatch('keydown', { key: 'Enter' }).defaultPrevented, true);
  node.dispatch('keydown', { key: ' ' });
  node.dispatch('keydown', { key: 'a' });
  assert.equal(node.clicks, 2);
});

test('queueName and the last-5 dimming treat learned 5s ids as tracked (L8)', () => {
  R.run('settings = { fivesQueueIds: [4242] }');
  assert.equal(R.queueName(4242), 'Ranked 5s');
  assert.equal(R.queueName(440), 'Ranked Flex');
});

// ---------------------------------------------------------------------------
// init()
// ---------------------------------------------------------------------------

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
      R.byId('fieldAccountType').value = 'Smurf';
      R.run('editingId = null');
      await R.saveAccountModal().catch(() => {});
      assert.ok(R.alerts.length > 0, 'some feedback is shown');
    }
  );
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
// Account modal tag editor
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Tray status push and CSV export
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Tray status pushed from the renderer
// ---------------------------------------------------------------------------
test('tray status push', async (t) => {
  const sent = [];
  const R = loadRenderer({ setTrayStatus: async (s) => { sent.push(s); return true; } });
  const card = (extra) => ({ id: 'a', accountType: 'Main', riotId: 'A#1', ...extra });

  await t.test('signed out, then signed in on a tracked account, sends only real changes', () => {
    R.run('signedInAccountStatus = { signedIn: false }; pushTrayStatus()');
    assert.deepEqual({ ...sent.pop() }, { signedIn: null, today: null });
    R.run('pushTrayStatus()');
    assert.equal(sent.length, 0, 'deduplicated');
    R.run(`accounts = [${JSON.stringify(card({ sessionLP: { solo: { wins: 2, losses: 1 } }, netLpToday: { solo: { total: 18, gamesCounted: 3 } } }))}];
      signedInAccountStatus = { signedIn: true, ign: 'A#1', matchedAccountType: 'Main', matchedAccountId: 'a' }; pushTrayStatus()`);
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'A#1 (Main)', today: '2W 1L · +18 LP' });
  });

  await t.test('a signed-in account that is not tracked shows its IGN and no day', () => {
    R.run("signedInAccountStatus = { signedIn: true, ign: 'Other#9', matchedAccountType: null, matchedAccountId: null }; pushTrayStatus()");
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'Other#9', today: null });
  });

  await t.test('render() after a refresh that changes the day pushes the new numbers', () => {
    R.run(`accounts = [${JSON.stringify(card({ sessionLP: { solo: { wins: 2, losses: 1 } } }))}];
      signedInAccountStatus = { signedIn: true, ign: 'A#1', matchedAccountType: 'Main', matchedAccountId: 'a' }; render()`);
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
