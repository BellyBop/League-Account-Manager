'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

process.env.TZ = 'Australia/Sydney';

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('accounts IPC', () => {
  freshWorld();

  // ipc/accountsIpc.js, ipc/settingsIpc.js and ipc/miscIpc.js handlers, called
  // directly through a captured ipcMain.handle registry.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

  const env = installElectronStub();
  const { invoke, userDataDir, clipboardState, opened } = env;

  // miscIpc pulls in the Riot Client / LCU helpers — keep those off the real machine.
  stubModule(fromRoot('lib/riotClient.js'), {
    findRiotClientPath: () => null,
    endRiotClientSession: async () => ({ ok: true }),
    readInstallManifest: () => null,
    localApiRequest: async () => { throw new Error('no LCU in tests'); },
  });
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => ({ signedIn: false }),
    closeLeagueClient: async () => ({ ok: true }),
  });

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  const { decryptPassword } = require('../lib/accountSecrets');
  require('../ipc/accountsIpc').registerAccountsIpc();
  require('../ipc/settingsIpc').registerSettingsIpc();
  require('../ipc/miscIpc').registerMiscIpc();

  function reset() {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
    clipboardState.text = '';
    opened.length = 0;
  }
  test.beforeEach(reset);

  const addAccount = (fields = {}) => invoke(ch.ACCOUNTS_ADD, { accountType: 'Main', riotId: 'A#1', region: 'oce', ...fields }).accounts;

  test('accounts', async (t) => {
    await t.test('add fills defaults (region from settings) and returns sanitized accounts', () => {
      store.saveSettings({ ...store.getSettings(), defaultRegion: 'euw' });
      const result = invoke(ch.ACCOUNTS_ADD, { riotId: 'Defaults#1' });
      assert.equal(result.ok, true);
      const list = result.accounts;
      assert.equal(list.length, 1);
      assert.equal(list[0].accountType, 'Smurf');
      assert.equal(list[0].region, 'euw');
      assert.equal(list[0].hasPassword, false);
      assert.equal(typeof list[0].id, 'string');
    });

    await t.test('add ignores fields outside its whitelist', () => {
      const [a] = invoke(ch.ACCOUNTS_ADD, { riotId: 'A#1', encryptedPassword: 'x', cache: { puuid: 'evil' } }).accounts;
      assert.equal(a.hasPassword, false);
      assert.equal(a.cache, null);
    });

    await t.test('password is encrypted at rest and never returned to the renderer', () => {
      const [a] = addAccount();
      assert.deepEqual(invoke(ch.ACCOUNTS_SET_PASSWORD, { id: a.id, password: 'hunter2' }), { ok: true });
      const raw = fs.readFileSync(store.accountsPath(), 'utf8');
      assert.ok(!raw.includes('hunter2'));
      assert.equal(decryptPassword(store.getAccounts()[0].encryptedPassword), 'hunter2');

      const fromRenderer = invoke(ch.ACCOUNTS_GET);
      assert.equal(fromRenderer[0].hasPassword, true);
      assert.equal('encryptedPassword' in fromRenderer[0], false);
      for (const channel of [ch.ACCOUNTS_UPDATE, ch.ACCOUNTS_REORDER]) {
        const arg = channel === ch.ACCOUNTS_UPDATE ? { id: a.id, changes: { notes: 'x' } } : [a.id];
        const result = invoke(channel, arg);
        const list = channel === ch.ACCOUNTS_UPDATE ? result.accounts : result;
        assert.equal('encryptedPassword' in list[0], false, channel);
      }
    });

    await t.test('empty password clears a saved one', () => {
      const [a] = addAccount();
      invoke(ch.ACCOUNTS_SET_PASSWORD, { id: a.id, password: 'pw' });
      invoke(ch.ACCOUNTS_SET_PASSWORD, { id: a.id, password: '' });
      assert.equal('encryptedPassword' in store.getAccounts()[0], false);
    });

    await t.test('set password surfaces encryption being unavailable', (t) => {
      const [a] = addAccount();
      env.electron.safeStorage.available = false;
      t.after(() => { env.electron.safeStorage.available = true; });
      assert.deepEqual(invoke(ch.ACCOUNTS_SET_PASSWORD, { id: a.id, password: 'pw' }), { ok: false, error: 'ENCRYPTION_UNAVAILABLE' });
    });

    await t.test('copy password writes the clipboard and clears it after 30s only if unchanged', (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const [a] = addAccount();
      invoke(ch.ACCOUNTS_SET_PASSWORD, { id: a.id, password: 'pw-1' });
      assert.deepEqual(invoke(ch.ACCOUNTS_COPY_PASSWORD, a.id), { ok: true });
      assert.equal(clipboardState.text, 'pw-1');
      t.mock.timers.tick(29_999);
      assert.equal(clipboardState.text, 'pw-1');
      t.mock.timers.tick(1);
      assert.equal(clipboardState.text, '');

      invoke(ch.ACCOUNTS_COPY_PASSWORD, a.id);
      clipboardState.text = 'something the user copied since';
      t.mock.timers.tick(30_000);
      assert.equal(clipboardState.text, 'something the user copied since');
    });

    await t.test('copy password errors', () => {
      const [a] = addAccount();
      assert.deepEqual(invoke(ch.ACCOUNTS_COPY_PASSWORD, a.id), { ok: false, error: 'NO_PASSWORD' });
      assert.deepEqual(invoke(ch.ACCOUNTS_COPY_PASSWORD, 'nope'), { ok: false, error: 'NO_PASSWORD' });
      const accounts = store.getAccounts();
      accounts[0].encryptedPassword = Buffer.from('not-ours').toString('base64');
      store.saveAccounts(accounts);
      assert.deepEqual(invoke(ch.ACCOUNTS_COPY_PASSWORD, a.id), { ok: false, error: 'DECRYPT_FAILED' });
    });

    await t.test('get recomputes netLpToday from the log every time', (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 2, 5, 3) });
      const [a] = addAccount();
      const accounts = store.getAccounts();
      accounts[0].lpLog = [{ queue: 'flex', lpChange: 12, capturedAt: Date.now() }];
      accounts[0].netLpToday = { stale: true };
      store.saveAccounts(accounts);
      const [got] = invoke(ch.ACCOUNTS_GET);
      assert.equal(got.id, a.id);
      assert.equal(got.netLpToday.flex.total, 12);
    });

    await t.test('every Account sent to the renderer carries its Decay state as of now', (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 2, 5, 3) });
      addAccount({ riotId: 'A#1' });
      const list = addAccount({ riotId: 'B#2' });
      assert.equal(list[0].decayState, null, 'no rank yet');
      const accounts = store.getAccounts();
      accounts[0].cache = { solo: { tier: 'MASTER', rank: 'I', lp: 10, inactive: false }, games: [] };
      accounts[0].decay = { daysUntilDecay: 10, readAt: Date.now() - 2 * 24 * 3600 * 1000, lastSoloGameAt: null };
      accounts[1].cache = { solo: { tier: 'DIAMOND', rank: 'IV', lp: 0, inactive: true }, games: [] };
      store.saveAccounts(accounts);
      const [a, b] = invoke(ch.ACCOUNTS_GET);
      assert.deepEqual(a.decayState, { kind: 'countdown', daysLeft: 8 });
      assert.deepEqual(b.decayState, { kind: 'decaying' });
      assert.deepEqual(invoke(ch.ACCOUNTS_REORDER, [b.id, a.id])[0].decayState, { kind: 'decaying' });
    });

    await t.test('reorder keeps unknown ids out and appends accounts missing from the list', () => {
      addAccount({ riotId: 'A#1' });
      addAccount({ riotId: 'B#2' });
      const list = addAccount({ riotId: 'C#3' });
      const [a, b, c] = list.map((x) => x.id);
      const out = invoke(ch.ACCOUNTS_REORDER, [c, 'ghost', a]);
      assert.deepEqual(out.map((x) => x.id), [c, a, b]);
    });

    await t.test('colour slots: given on add and on the first load of an older list, kept through reorder and delete', () => {
      store.saveAccounts([{ id: 'old1', riotId: 'O#1', region: 'oce' }, { id: 'old2', riotId: 'O#2', region: 'oce' }]);
      assert.deepEqual(invoke(ch.ACCOUNTS_GET).map((x) => x.colorSlot), [0, 1], 'in list order, so colours stay as they were');
      assert.deepEqual(store.getAccounts().map((x) => x.colorSlot), [0, 1], 'saved');
      const added = addAccount({ riotId: 'N#3' });
      assert.equal(added[2].colorSlot, 2);
      invoke(ch.ACCOUNTS_REORDER, [added[2].id, 'old2', 'old1']);
      invoke(ch.ACCOUNTS_DELETE, 'old2');
      assert.deepEqual(invoke(ch.ACCOUNTS_GET).map((x) => [x.id, x.colorSlot]), [[added[2].id, 2], ['old1', 0]]);
    });

    await t.test('undoing a delete after another Account took the colour slot: the newer one keeps it', () => {
      addAccount({ riotId: 'A#1' });
      const [a] = addAccount({ riotId: 'B#2' });
      invoke(ch.ACCOUNTS_DELETE, a.id);
      const withC = addAccount({ riotId: 'C#3' });
      const c = withC.find((x) => x.riotId === 'C#3');
      assert.equal(c.colorSlot, a.colorSlot, 'the freed slot was reused');
      const after = invoke(ch.ACCOUNTS_RESTORE, { account: a }).accounts;
      const slots = after.map((x) => x.colorSlot);
      assert.equal(after.find((x) => x.id === c.id).colorSlot, a.colorSlot, 'C keeps its colour');
      assert.equal(new Set(slots).size, slots.length, 'no two Accounts share a slot');
      assert.deepEqual(invoke(ch.ACCOUNTS_GET).map((x) => x.colorSlot), slots, 'and it stays that way on load');
    });

    await t.test('delete + restore at the original index', () => {
      addAccount({ riotId: 'A#1' });
      const list = addAccount({ riotId: 'B#2' });
      const victim = list[0];
      invoke(ch.ACCOUNTS_DELETE, victim.id);
      const restored = invoke(ch.ACCOUNTS_RESTORE, { account: victim, index: 0 }).accounts;
      assert.equal(restored[0].id, victim.id);
      // Restoring twice is refused (the stash is spent) and inserts nothing.
      assert.equal(invoke(ch.ACCOUNTS_RESTORE, { account: victim, index: 0 }).ok, false);
      assert.equal(store.getAccounts().length, 2);
    });

    await t.test(
      'undo-delete keeps the saved password',
      () => {
        const [a] = addAccount();
        invoke(ch.ACCOUNTS_SET_PASSWORD, { id: a.id, password: 'pw' });
        const rendererCopy = invoke(ch.ACCOUNTS_GET)[0]; // what renderer.js deleteAccount() keeps for undo
        invoke(ch.ACCOUNTS_DELETE, a.id);
        invoke(ch.ACCOUNTS_RESTORE, { account: rendererCopy, index: 0 });
        const saved = store.getAccounts()[0];
        assert.ok(saved.encryptedPassword, 'saved password was lost');
        assert.equal(decryptPassword(saved.encryptedPassword), 'pw');
        assert.equal('hasPassword' in saved, false, 'renderer-only field leaked to disk');
      }
    );

    await t.test(
      'accounts:update only accepts known editable fields',
      () => {
        const [a] = addAccount();
        invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { notes: 'ok', password: 'plaintext!', id: 'hijack' } });
        const raw = fs.readFileSync(store.accountsPath(), 'utf8');
        assert.ok(!raw.includes('plaintext!'));
        assert.equal(store.getAccounts()[0].id, a.id);
      }
    );

    await t.test('goal set/clear and NOT_FOUND', () => {
      const [a] = addAccount();
      const res = invoke(ch.ACCOUNTS_SET_GOAL, { id: a.id, tier: 'GOLD', division: 'II' });
      assert.equal(res.ok, true);
      assert.deepEqual({ tier: res.goal.tier, rank: res.goal.rank }, { tier: 'GOLD', rank: 'II' });
      assert.equal(res.goalProgress, null, 'no cache yet');
      assert.deepEqual(invoke(ch.ACCOUNTS_CLEAR_GOAL, a.id), { ok: true });
      assert.equal(store.getAccounts()[0].goal, null);
      assert.deepEqual(invoke(ch.ACCOUNTS_SET_GOAL, { id: 'x', tier: 'GOLD' }), { ok: false, error: 'NOT_FOUND' });
      assert.deepEqual(invoke(ch.ACCOUNTS_CLEAR_GOAL, 'x'), { ok: false, error: 'NOT_FOUND' });
    });
  });

  test('settings', async (t) => {
    await t.test('get hides the passphrase blobs and exposes only whether one is set', () => {
      store.saveSettings({ ...store.getSettings(), backupPassphraseEncrypted: 'blob', backupVerifier: { v: 1 } });
      const s = invoke(ch.SETTINGS_GET);
      assert.equal('backupPassphraseEncrypted' in s, false);
      assert.equal('backupVerifier' in s, false);
      assert.equal(s.backupPassphraseSet, true);
    });

    await t.test('save cannot overwrite the passphrase blobs', () => {
      store.saveSettings({ ...store.getSettings(), backupPassphraseEncrypted: 'blob' });
      invoke(ch.SETTINGS_SAVE, { backupPassphraseEncrypted: 'evil', backupVerifier: 'evil', backupPassphraseSet: false, compactView: true });
      const s = store.getSettings();
      assert.equal(s.backupPassphraseEncrypted, 'blob');
      assert.equal(s.compactView, true);
      assert.equal('backupPassphraseSet' in s, false);
    });

    await t.test('apiKeySavedAt is stamped only when the key actually changes', (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: 5000 });
      invoke(ch.SETTINGS_SAVE, { apiKey: 'RGAPI-1' });
      assert.equal(store.getSettings().apiKeySavedAt, 5000);
      t.mock.timers.setTime(9000);
      invoke(ch.SETTINGS_SAVE, { apiKey: 'RGAPI-1', zoomLevel: 1 });
      assert.equal(store.getSettings().apiKeySavedAt, 5000);
      // An empty key field means "keep the saved key" (the renderer never sees
      // the key, so it can't pre-fill it).
      invoke(ch.SETTINGS_SAVE, { apiKey: '' });
      assert.equal(store.getSettings().apiKey, 'RGAPI-1');
      assert.equal(store.getSettings().apiKeySavedAt, 5000);
      t.mock.timers.setTime(12000);
      invoke(ch.SETTINGS_SAVE, { apiKey: 'RGAPI-2' });
      assert.equal(store.getSettings().apiKeySavedAt, 12000);
    });

    await t.test('partial saves merge with what is on disk', () => {
      invoke(ch.SETTINGS_SAVE, { apiKey: 'RGAPI-1', compactView: true });
      invoke(ch.SETTINGS_SAVE, { zoomLevel: 2 });
      const s = store.getSettings();
      assert.equal(s.apiKey, 'RGAPI-1');
      assert.equal(s.compactView, true);
      assert.equal(s.zoomLevel, 2);
    });

    await t.test('the API key is never returned to the renderer — only whether one is set and its last 4 chars', () => {
      const saved = invoke(ch.SETTINGS_SAVE, { apiKey: 'RGAPI-secret' });
      const got = invoke(ch.SETTINGS_GET);
      for (const view of [saved, got]) {
        assert.equal('apiKey' in view, false);
        assert.ok(!JSON.stringify(view).includes('RGAPI-secret'));
        assert.equal(view.apiKeySet, true);
        assert.equal(view.apiKeyFormatOk, true);
        assert.equal(view.apiKeyHint, 'cret');
      }
    });

    await t.test(
      'settings:save rejects values of the wrong type / unknown keys',
      () => {
        invoke(ch.SETTINGS_SAVE, { zoomLevel: 'huge', cloudBackupFolder: 'C:\\Windows\\System32', fivesQueueIds: [420] });
        const s = store.getSettings();
        assert.notEqual(s.zoomLevel, 'huge');
        assert.notDeepEqual(s.fivesQueueIds, [420]);
        assert.equal(s.cloudBackupFolder, '');
        invoke(ch.SETTINGS_SAVE, { zoomLevel: 99, defaultRegion: '<b>', compactView: 'yes' });
        const s2 = store.getSettings();
        assert.equal(s2.zoomLevel, 8, 'clamped');
        assert.equal(s2.defaultRegion, 'oce');
        assert.equal(s2.compactView, false);
      }
    );
  });

  test('misc: shell:open only opens http(s) URLs', () => {
    invoke(ch.SHELL_OPEN, 'https://www.op.gg/summoners/oce/A-1');
    invoke(ch.SHELL_OPEN, 'http://example.com');
    for (const bad of ['javascript:alert(1)', 'file:///C:/Windows/System32/calc.exe', 'ms-settings:', '\\\\evil\\share', ' https://x', 'HTTPS://upper.example', null, 42, { toString: () => 'https://x' }]) {
      invoke(ch.SHELL_OPEN, bad);
    }
    assert.deepEqual(opened, ['https://www.op.gg/summoners/oce/A-1', 'http://example.com']);
  });

  test('misc: clipboard:write coerces non-strings to empty', () => {
    invoke(ch.CLIPBOARD_WRITE, 'user#1');
    assert.equal(clipboardState.text, 'user#1');
    invoke(ch.CLIPBOARD_WRITE, { evil: true });
    assert.equal(clipboardState.text, '');
  });

  test('misc: launching with no Riot Client installed', () => {
    assert.deepEqual(invoke(ch.RIOTCLIENT_LAUNCH), { ok: false, error: 'CLIENT_NOT_FOUND' });
  });
});

describe('accounts IPC: undo-delete, allow-lists, settings and backup import', () => {
  freshWorld();

  // Second QA pass: undo-delete stash (M3), IPC allow-lists (M7), settings
  // sanitisation (L2) and backup-import validation (M4) through the real
  // handlers.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot, makeTempDir } = require('./helpers/stubs');

  const env = installElectronStub();
  const { invoke, userDataDir, dialogQueue } = env;

  stubModule(fromRoot('lib/riotClient.js'), {
    findRiotClientPath: () => null,
    endRiotClientSession: async () => ({ ok: true }),
    readInstallManifest: () => null,
    localApiRequest: async () => { throw new Error('no LCU in tests'); },
  });
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => ({ signedIn: false }),
    closeLeagueClient: async () => ({ ok: true }),
  });

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  const { decryptPassword } = require('../lib/accountSecrets');
  require('../ipc/accountsIpc').registerAccountsIpc();
  require('../ipc/settingsIpc').registerSettingsIpc();
  require('../ipc/backupIpc').registerBackupIpc();

  function reset() {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  }
  test.beforeEach(reset);

  const addAccount = (fields = {}) => invoke(ch.ACCOUNTS_ADD, { accountType: 'Main', riotId: 'A#1', region: 'oce', ...fields }).accounts;

  test('undo-delete', async (t) => {
    await t.test('restore uses the stashed account, never the renderer-supplied object', () => {
      const [a] = addAccount({ notes: 'real notes' });
      invoke(ch.ACCOUNTS_SET_PASSWORD, { id: a.id, password: 'pw' });
      invoke(ch.ACCOUNTS_DELETE, a.id);
      const forged = { id: a.id, notes: 'forged', encryptedPassword: 'attacker', cache: { evil: true }, hasPassword: true, _loading: true };
      const list = invoke(ch.ACCOUNTS_RESTORE, { account: forged, index: 0 }).accounts;
      const saved = store.getAccounts()[0];
      assert.equal(saved.notes, 'real notes');
      assert.equal(decryptPassword(saved.encryptedPassword), 'pw');
      assert.equal('hasPassword' in saved, false);
      assert.equal('_loading' in saved, false);
      assert.equal(list[0].hasPassword, true);
      assert.equal('encryptedPassword' in list[0], false, 'ciphertext still never returned');
    });

    await t.test('restore with an id that was never deleted inserts nothing', () => {
      addAccount();
      const result = invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'made-up', accountType: 'x' }, index: 0 });
      assert.deepEqual(result, { ok: false, error: 'UNDO_EXPIRED' });
      assert.deepEqual(invoke(ch.ACCOUNTS_RESTORE, {}), { ok: false, error: 'UNDO_EXPIRED' }, 'no payload is harmless');
      assert.equal(store.getAccounts().length, 1);
    });

    await t.test('an Undo after the stash expires (60 s) is refused and changes nothing', (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      addAccount({ riotId: 'B#2' });
      const [a] = addAccount();
      invoke(ch.ACCOUNTS_DELETE, a.id);
      const before = fs.readFileSync(store.accountsPath(), 'utf8');
      t.mock.timers.tick(60 * 1000 + 1);
      assert.deepEqual(invoke(ch.ACCOUNTS_RESTORE, { account: { id: a.id }, index: 0 }), { ok: false, error: 'UNDO_EXPIRED' });
      assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
    });

    await t.test('deleting an already-deleted id keeps the original stash', () => {
      const [a] = addAccount({ notes: 'keep me' });
      invoke(ch.ACCOUNTS_DELETE, a.id);
      invoke(ch.ACCOUNTS_DELETE, a.id);
      invoke(ch.ACCOUNTS_RESTORE, { account: { id: a.id }, index: 0 });
      assert.equal(store.getAccounts()[0].notes, 'keep me');
    });

    await t.test('two deletes in a row can each be undone (main keeps both stashes)', () => {
      addAccount({ riotId: 'A#1' });
      addAccount({ riotId: 'B#2' });
      const list = addAccount({ riotId: 'C#3' });
      invoke(ch.ACCOUNTS_DELETE, list[0].id);
      invoke(ch.ACCOUNTS_DELETE, list[1].id);
      // Undone in reverse (LIFO) order, both land back where they were. (Undoing
      // the older one first puts B before A — each stash only remembers its own
      // index — but the renderer only ever offers Undo for the latest delete.)
      invoke(ch.ACCOUNTS_RESTORE, { account: { id: list[1].id }, index: 0 });
      invoke(ch.ACCOUNTS_RESTORE, { account: { id: list[0].id }, index: 0 });
      assert.deepEqual(store.getAccounts().map((a) => a.riotId), ['A#1', 'B#2', 'C#3']);
    });

    await t.test('restore does not duplicate an id that reappeared meanwhile (e.g. via a backup restore)', () => {
      const [a] = addAccount();
      const stored = store.getAccounts()[0];
      invoke(ch.ACCOUNTS_DELETE, a.id);
      store.saveAccounts([stored]);
      assert.equal(invoke(ch.ACCOUNTS_RESTORE, { account: { id: a.id }, index: 0 }).accounts.length, 1);
    });
  });

  test('accounts:add / accounts:update allow-list', async (t) => {
    await t.test('wrong types and unknown regions are ignored', () => {
      const [a] = addAccount();
      invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { accountType: 42, region: 'mars', favorite: 'yes', notes: ['x'] } });
      const s = store.getAccounts()[0];
      assert.equal(s.accountType, 'Main');
      assert.equal(s.region, 'oce');
      assert.equal(s.favorite, undefined);
      assert.equal(s.notes, '');
      invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { favorite: true, region: 'euw' } });
      assert.equal(store.getAccounts()[0].favorite, true);
      assert.equal(store.getAccounts()[0].region, 'euw');
    });

    await t.test('ui.historyOpen (the card Rank history section) is the only ui flag the renderer sets', () => {
      const [a] = addAccount();
      invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { ui: { historyOpen: true, evil: '<b>' } } });
      assert.deepEqual(store.getAccounts()[0].ui, { historyOpen: true });
      invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { ui: { historyOpen: 'yes' } } });
      assert.deepEqual(store.getAccounts()[0].ui, { historyOpen: true }, 'a non-boolean changes nothing');
      invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { ui: { historyOpen: false } } });
      assert.deepEqual(store.getAccounts()[0].ui, { historyOpen: false });
      invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { ui: 'open' } });
      assert.deepEqual(store.getAccounts()[0].ui, { historyOpen: false });
    });

    await t.test('prototype-ish region keys are not "known"', () => {
      const [a] = addAccount();
      for (const region of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
        invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { region } });
        assert.equal(store.getAccounts()[0].region, 'oce', region);
      }
    });

    await t.test('field lengths are capped (notes 20000, others 200)', () => {
      const [a] = addAccount({ accountType: 'x'.repeat(500), notes: 'n'.repeat(30000) });
      const s = store.getAccounts()[0];
      assert.equal(s.accountType.length, 200);
      assert.equal(s.notes.length, 20000);
      assert.equal(a.id, s.id);
    });

    await t.test('add with an unknown region falls back to the default region', () => {
      store.saveSettings({ ...store.getSettings(), defaultRegion: 'kr' });
      const [a] = addAccount({ region: '<img>' });
      assert.equal(a.region, 'kr');
    });

    await t.test(
      'accounts:set-goal only accepts real tiers/divisions',
      () => {
        const [a] = addAccount();
        invoke(ch.ACCOUNTS_SET_GOAL, { id: a.id, tier: '<img src=x>', division: { evil: 1 } });
        const goal = store.getAccounts()[0].goal;
        assert.ok(!goal || ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'].includes(goal.tier));
      }
    );

    await t.test(
      'a null entry in accounts.json does not break every handler',
      () => {
        fs.writeFileSync(store.accountsPath(), '[null,{"id":"a","accountType":"x","riotId":"A#1","region":"oce"}]');
        assert.doesNotThrow(() => invoke(ch.ACCOUNTS_GET));
      }
    );
  });

  test('settings:save', async (t) => {
    await t.test(
      'a half-step zoom level (renderer ZOOM_STEP is 0.5) survives a save',
      () => {
        const res = invoke(ch.SETTINGS_SAVE, { zoomLevel: 1.5 });
        assert.equal(store.getSettings().zoomLevel, 1.5);
        assert.equal(res.zoomLevel, 1.5);
      }
    );

    await t.test('the open view and the Stats selection are saved, each checked', () => {
      const res = invoke(ch.SETTINGS_SAVE, { view: 'stats', statsPeriod: 'season', statsQueue: 'name:ARAM', statsAccounts: ['a', 'b'] });
      assert.equal(res.view, 'stats');
      let s = store.getSettings();
      assert.deepEqual([s.view, s.statsPeriod, s.statsQueue, s.statsAccounts], ['stats', 'season', 'name:ARAM', ['a', 'b']]);
      invoke(ch.SETTINGS_SAVE, { statsAccounts: null });
      assert.equal(store.getSettings().statsAccounts, null, 'null means every Account');
      invoke(ch.SETTINGS_SAVE, { view: 'evil', statsPeriod: 'forever', statsQueue: 'x'.repeat(500), statsAccounts: [1, '<b>', 'y'.repeat(500)] });
      s = store.getSettings();
      assert.deepEqual([s.view, s.statsPeriod, s.statsQueue], ['stats', 'season', 'name:ARAM'], 'bad values change nothing');
      assert.deepEqual(s.statsAccounts, ['<b>'], 'only short string ids are kept');
    });

    await t.test('a whitespace-only API key keeps the saved key; a padded key is trimmed', () => {
      invoke(ch.SETTINGS_SAVE, { apiKey: 'RGAPI-one' });
      invoke(ch.SETTINGS_SAVE, { apiKey: '   ' });
      assert.equal(store.getSettings().apiKey, 'RGAPI-one');
      invoke(ch.SETTINGS_SAVE, { apiKey: '  RGAPI-two \n' });
      assert.equal(store.getSettings().apiKey, 'RGAPI-two');
    });

    await t.test('there is no way to remove a saved API key through settings:save (documents current behaviour)', () => {
      invoke(ch.SETTINGS_SAVE, { apiKey: 'RGAPI-one' });
      for (const apiKey of ['', null, false]) invoke(ch.SETTINGS_SAVE, { apiKey });
      assert.equal(store.getSettings().apiKey, 'RGAPI-one');
    });

    await t.test('a non-RGAPI key is saved but flagged apiKeyFormatOk:false; the hint is the last 4 chars only', () => {
      const res = invoke(ch.SETTINGS_SAVE, { apiKey: 'not-a-riot-key-1234' });
      assert.equal(res.apiKeySet, true);
      assert.equal(res.apiKeyFormatOk, false);
      assert.equal(res.apiKeyHint, '1234');
    });

    await t.test('every payload the renderer sends is accepted in full', () => {
      // Mirrors each window.api.saveSettings(...) call in src/renderer.js.
      const payloads = [
        { compactView: true },
        { zoomLevel: 2 },
        { cloudBackupEnabled: true },
        { localBackupIncludePasswords: true },
        { cloudBackupIncludePasswords: true },
        { defaultRegion: 'euw', launchOnStartup: false, autoUpdateCheck: false, apiKey: 'RGAPI-x' },
      ];
      for (const p of payloads) {
        invoke(ch.SETTINGS_SAVE, p);
        const s = store.getSettings();
        for (const [k, v] of Object.entries(p)) assert.deepEqual(s[k], v, k);
      }
    });

    await t.test('folders and learned 5s ids cannot be set; non-object payloads are harmless', () => {
      for (const bad of [null, 'str', 42, [1]]) assert.doesNotThrow(() => invoke(ch.SETTINGS_SAVE, bad));
      invoke(ch.SETTINGS_SAVE, { localBackupFolder: 'C:\\evil', lastCloudBackupAt: 1, apiKeySavedAt: 1, backupVerifier: 'x' });
      const s = store.getSettings();
      assert.equal(s.localBackupFolder, '');
      assert.equal(s.lastCloudBackupAt, null);
      assert.equal(s.apiKeySavedAt, null);
      assert.equal(s.backupVerifier, null);
    });
  });

  test('backup import (renderer-facing handler) treats the file as untrusted', async (t) => {
    const dir = makeTempDir('lam-qa2-import-');
    const importFile = (payload) => {
      const file = path.join(dir, `b-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(file, JSON.stringify(payload));
      dialogQueue.open.push({ canceled: false, filePaths: [file] });
      return invoke(ch.BACKUP_IMPORT, {});
    };

    await t.test('bad region / defaultRegion / non-object entries are cleaned', async () => {
      store.saveAccounts([{ id: 'x', riotId: 'X#1', region: 'oce' }]);
      const res = await importFile({
        defaultRegion: '"><img src=x>',
        accounts: [null, 'str', { id: 'r1', riotId: 'R#1', region: '<b>x</b>', accountType: { a: 1 }, notes: 5, favorite: 'true' }],
      });
      assert.equal(res.ok, true);
      assert.equal(res.count, 1);
      const [a] = store.getAccounts();
      assert.deepEqual({ region: a.region, accountType: a.accountType, notes: a.notes, favorite: a.favorite }, { region: 'oce', accountType: 'Smurf', notes: '', favorite: false });
      assert.equal(store.getSettings().defaultRegion, 'oce');
      // .bak is in step with the restored list.
      assert.deepEqual(JSON.parse(fs.readFileSync(store.accountsPath() + '.bak', 'utf8')), store.getAccounts());
    });

    await t.test('lpLog / lastLpDelta survive a restore (L4)', async () => {
      const entry = { queue: 'solo', lpChange: 12, capturedAt: 1 };
      await importFile({ accounts: [{ id: 'r1', riotId: 'R#1', region: 'oce', lpLog: [entry, 'junk', null], lastLpDelta: entry }] });
      const [a] = store.getAccounts();
      // Entries are rebuilt field by field, so compare what the app uses.
      const pick = (e) => ({ queue: e.queue, lpChange: e.lpChange, capturedAt: e.capturedAt });
      assert.deepEqual(a.lpLog.map(pick), [entry]);
      assert.deepEqual(pick(a.lastLpDelta), entry);
    });

    await t.test(
      'nested restored objects are shape-checked (goalProgress.lpToGo must be a number)',
      async () => {
        await importFile({ accounts: [{ id: 'r1', riotId: 'R#1', region: 'oce', goal: { tier: 'GOLD', rank: 'I' }, goalProgress: { lpToGo: '<img src=x>' }, lastLpDelta: { promoted: true } }] });
        const [a] = store.getAccounts();
        assert.ok(!a.goalProgress || typeof a.goalProgress.lpToGo === 'number' || a.goalProgress.lpToGo === null);
        assert.ok(!a.lastLpDelta || !a.lastLpDelta.promoted || (a.lastLpDelta.post && a.lastLpDelta.post.tier));
      }
    );

    await t.test(
      'duplicate ids in a backup are de-duplicated',
      { todo: 'BUG (Low): normalizeRestoredAccounts keeps duplicate ids; afterwards update/delete/refresh only ever touch the first copy and the renderer\'s per-id maps collide' },
      async () => {
        await importFile({ accounts: [{ id: 'same', riotId: 'A#1', region: 'oce' }, { id: 'same', riotId: 'B#2', region: 'oce' }] });
        const ids = store.getAccounts().map((a) => a.id);
        assert.equal(new Set(ids).size, ids.length);
      }
    );
  });
});

describe('accounts IPC: set-goal validation and zoom snapping', () => {
  freshWorld();

  // Third QA pass (main-process side): the N2 restore hardening
  // (sanitizeLpEntry / sanitizeGoal / derived state dropped), N10 store
  // filtering, N11 setGoal validation, N4 zoom snapping and tags in backups.
  // Same harness as the qa2 files: stubbed electron, temp userData, no network.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot, makeTempDir } = require('./helpers/stubs');

  const env = installElectronStub();
  const { invoke, userDataDir, dialogQueue } = env;

  stubModule(fromRoot('lib/riotClient.js'), {
    findRiotClientPath: () => null,
    endRiotClientSession: async () => ({ ok: true }),
    readInstallManifest: () => null,
    localApiRequest: async () => { throw new Error('no LCU in tests'); },
  });
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => ({ signedIn: false }),
    closeLeagueClient: async () => ({ ok: true }),
  });

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  require('../ipc/accountsIpc').registerAccountsIpc();
  require('../ipc/settingsIpc').registerSettingsIpc();
  require('../ipc/backupIpc').registerBackupIpc();

  function reset() {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  }
  test.beforeEach(reset);

  test('accounts:set-goal validation (N11)', async (t) => {
    const add = () => invoke(ch.ACCOUNTS_ADD, { riotId: 'A#1', region: 'oce' }).accounts[0];

    await t.test('unknown tier/division -> INVALID_GOAL, nothing stored', () => {
      const a = add();
      for (const [tier, division] of [['<img>', 'I'], ['gold', 'I'], ['GOLD', 'V'], ['GOLD', ''], ['GOLD', { x: 1 }], ['constructor', 'I'], ['GOLD', 'constructor'], [undefined, undefined]]) {
        const res = invoke(ch.ACCOUNTS_SET_GOAL, { id: a.id, tier, division });
        assert.deepEqual(res, { ok: false, error: 'INVALID_GOAL' }, `${tier}/${JSON.stringify(division)}`);
      }
      assert.equal(store.getAccounts()[0].goal, undefined);
    });

    await t.test('everything the Edit modal can send is accepted', () => {
      const a = add();
      for (const tier of ['IRON', 'GOLD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER']) {
        for (const division of ['IV', 'III', 'II', 'I']) {
          const res = invoke(ch.ACCOUNTS_SET_GOAL, { id: a.id, tier, division });
          assert.equal(res.ok, true, `${tier} ${division}`);
          assert.equal(res.goal.rank, ['MASTER', 'GRANDMASTER', 'CHALLENGER'].includes(tier) ? null : division);
        }
      }
      assert.equal(invoke(ch.ACCOUNTS_SET_GOAL, { id: a.id, tier: 'GOLD', division: null }).goal.rank, 'IV');
    });

    await t.test('unknown id is still NOT_FOUND (checked before validation)', () => {
      assert.deepEqual(invoke(ch.ACCOUNTS_SET_GOAL, { id: 'nope', tier: '<b>' }), { ok: false, error: 'NOT_FOUND' });
    });
  });

  test('settings:save zoom snapping (N4)', () => {
    const cases = [
      [1.5, 1.5], [1.24, 1], [1.26, 1.5], [-0.5, -0.5], [-0.2, 0], [-0.25, 0], [-0.75, -0.5],
      [7.9, 8], [8.3, 8], [99, 8], [-6.6, -6], [-100, -6], [0, 0],
    ];
    for (const [input, expected] of cases) {
      const res = invoke(ch.SETTINGS_SAVE, { zoomLevel: input });
      assert.ok(Object.is(res.zoomLevel, expected), `${input} -> ${res.zoomLevel}, expected ${expected}`);
      assert.ok(Object.is(store.getSettings().zoomLevel, expected));
    }
    invoke(ch.SETTINGS_SAVE, { zoomLevel: 2 });
    for (const bad of [NaN, Infinity, -Infinity, '1.5', null, { valueOf: () => 3 }]) {
      invoke(ch.SETTINGS_SAVE, { zoomLevel: bad });
      assert.equal(store.getSettings().zoomLevel, 2, `ignored: ${String(bad)}`);
    }
  });
});
