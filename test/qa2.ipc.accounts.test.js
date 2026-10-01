'use strict';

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
stubModule(fromRoot('lib/leagueClientApi.js'), {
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

const addAccount = (fields = {}) => invoke(ch.ACCOUNTS_ADD, { label: 'Main', riotId: 'A#1', region: 'oce', ...fields });

test('undo-delete', async (t) => {
  await t.test('restore uses the stashed account, never the renderer-supplied object', () => {
    const [a] = addAccount({ notes: 'real notes' });
    invoke(ch.ACCOUNTS_SET_PASSWORD, { id: a.id, password: 'pw' });
    invoke(ch.ACCOUNTS_DELETE, a.id);
    const forged = { id: a.id, notes: 'forged', encryptedPassword: 'attacker', cache: { evil: true }, hasPassword: true, _loading: true };
    const list = invoke(ch.ACCOUNTS_RESTORE, { account: forged, index: 0 });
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
    const list = invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'made-up', label: 'x' }, index: 0 });
    assert.equal(list.length, 1);
    assert.equal(invoke(ch.ACCOUNTS_RESTORE, {}).length, 1, 'no payload is harmless');
  });

  await t.test('the stash expires after 60 s', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [a] = addAccount();
    invoke(ch.ACCOUNTS_DELETE, a.id);
    t.mock.timers.tick(60 * 1000 + 1);
    assert.equal(invoke(ch.ACCOUNTS_RESTORE, { account: { id: a.id }, index: 0 }).length, 0);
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
    assert.equal(invoke(ch.ACCOUNTS_RESTORE, { account: { id: a.id }, index: 0 }).length, 1);
  });
});

test('accounts:add / accounts:update allow-list', async (t) => {
  await t.test('wrong types and unknown regions are ignored', () => {
    const [a] = addAccount();
    invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { label: 42, region: 'mars', favorite: 'yes', notes: ['x'] } });
    const s = store.getAccounts()[0];
    assert.equal(s.label, 'Main');
    assert.equal(s.region, 'oce');
    assert.equal(s.favorite, undefined);
    assert.equal(s.notes, '');
    invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { favorite: true, region: 'euw' } });
    assert.equal(store.getAccounts()[0].favorite, true);
    assert.equal(store.getAccounts()[0].region, 'euw');
  });

  await t.test('prototype-ish region keys are not "known"', () => {
    const [a] = addAccount();
    for (const region of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      invoke(ch.ACCOUNTS_UPDATE, { id: a.id, changes: { region } });
      assert.equal(store.getAccounts()[0].region, 'oce', region);
    }
  });

  await t.test('field lengths are capped (notes 20000, others 200)', () => {
    const [a] = addAccount({ label: 'x'.repeat(500), notes: 'n'.repeat(30000) });
    const s = store.getAccounts()[0];
    assert.equal(s.label.length, 200);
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
      fs.writeFileSync(store.accountsPath(), '[null,{"id":"a","label":"x","riotId":"A#1","region":"oce"}]');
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
      accounts: [null, 'str', { id: 'r1', riotId: 'R#1', region: '<b>x</b>', label: { a: 1 }, notes: 5, favorite: 'true' }],
    });
    assert.equal(res.ok, true);
    assert.equal(res.count, 1);
    const [a] = store.getAccounts();
    assert.deepEqual({ region: a.region, label: a.label, notes: a.notes, favorite: a.favorite }, { region: 'oce', label: 'Smurf', notes: '', favorite: false });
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
