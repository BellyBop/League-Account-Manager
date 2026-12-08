'use strict';

// App shell and shared helpers: escaping, queue names, keyboard support and
// init().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { loadRenderer, settle } = require('../helpers/rendererVm');
const { fromRoot } = require('../helpers/stubs');

const R = loadRenderer();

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
