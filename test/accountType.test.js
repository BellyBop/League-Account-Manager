'use strict';

// Account Type (stored as `accountType`, 'Main' | 'Smurf'): the main-process
// side, driven through the real IPC handlers against a temp userData dir.
// Covers the one-time migration from the old `label` field, both backup
// restore paths accepting either shape, the new backup shape and the CSV
// column.

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('Account Type (main process)', () => {
  freshWorld();

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

  const env = installElectronStub();
  const { invoke, dialogQueue, userDataDir } = env;
  stubModule(fromRoot('lib/riotClient.js'), {
    findRiotClientPath: () => null,
    readInstallManifest: () => null,
    localApiRequest: async () => { throw new Error('offline'); },
  });
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => ({ signedIn: false }),
    closeLeagueClient: async () => ({ ok: true }),
  });

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  require('../ipc/accountsIpc').registerAccountsIpc();
  require('../ipc/backupIpc').registerBackupIpc();
  require('../ipc/cloudBackupIpc').registerCloudBackupIpc();

  test.beforeEach(() => {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  });

  const readStored = () => JSON.parse(fs.readFileSync(store.accountsPath(), 'utf8'));
  const seed = (accounts) => fs.writeFileSync(store.accountsPath(), JSON.stringify(accounts));

  test('an old-shape accounts file is migrated on read, saved, and left alone after that', () => {
    seed([
      { id: 'a', label: 'Main', riotId: 'A#1', region: 'oce' },
      { id: 'b', label: 'Smurf', riotId: 'B#2', region: 'na' },
    ]);

    const list = invoke(ch.ACCOUNTS_GET);
    assert.deepEqual(list.map((a) => [a.accountType, 'label' in a]), [['Main', false], ['Smurf', false]]);

    const onDisk = readStored();
    assert.deepEqual(onDisk.map((a) => a.accountType), ['Main', 'Smurf']);
    assert.ok(onDisk.every((a) => !('label' in a)));

    const before = fs.readFileSync(store.accountsPath(), 'utf8');
    const mtime = fs.statSync(store.accountsPath()).mtimeMs;
    invoke(ch.ACCOUNTS_GET);
    assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
    assert.equal(fs.statSync(store.accountsPath()).mtimeMs, mtime);
  });

  const CLOUD_KIND = 'league-acc-manager-cloud-backup';
  const backupAccounts = [
    { id: 'old', label: 'Main', riotId: 'Old#1', region: 'oce' },
    { id: 'new', accountType: 'Main', riotId: 'New#1', region: 'oce' },
    { id: 'both', accountType: 'Main', label: 'Smurf', riotId: 'Both#1', region: 'oce' },
    { id: 'none', riotId: 'None#1', region: 'oce' },
  ];
  const restoreCases = [
    ['local', ch.BACKUP_IMPORT, { version: 1 }],
    ['cloud', ch.CLOUD_BACKUP_RESTORE, { version: 1, kind: CLOUD_KIND }],
  ];

  for (const [name, channel, envelope] of restoreCases) {
    test(`${name} restore accepts old (label) and new (accountType) backups`, async () => {
      const file = path.join(userDataDir, `${name}-backup.json`);
      fs.writeFileSync(file, JSON.stringify({ ...envelope, accounts: backupAccounts }));
      dialogQueue.open.push({ canceled: false, filePaths: [file] });

      const res = await invoke(channel, {});
      assert.equal(res.ok, true);

      const byId = Object.fromEntries(invoke(ch.ACCOUNTS_GET).map((a) => [a.id, a]));
      assert.equal(byId.old.accountType, 'Main');
      assert.equal(byId.new.accountType, 'Main');
      assert.equal(byId.both.accountType, 'Main'); // accountType wins over label
      assert.equal(byId.none.accountType, 'Smurf');
      assert.ok(readStored().every((a) => !('label' in a)));
    });
  }

  // Releases up to 1.6.1 read only `label` and never check `version`, so a
  // new backup also carries the Account Type as `label` for them.
  test('a new backup is format version 2 and carries the Account Type as accountType and as label', async () => {
    seed([{ id: 'a', label: 'Main', riotId: 'A#1', region: 'oce' }, { id: 'b', accountType: 'Duo & Flex', riotId: 'B#1', region: 'oce' }]);
    const file = path.join(userDataDir, 'export.json');
    dialogQueue.save.push({ canceled: false, filePath: file });

    assert.equal((await invoke(ch.BACKUP_EXPORT)).ok, true);
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(payload.version, 2);
    assert.deepEqual(payload.accounts.map((a) => [a.accountType, a.label]), [['Main', 'Main'], ['Duo & Flex', 'Duo & Flex']]);
  });

  for (const [name, channel, envelope] of restoreCases) {
    test(`${name} restore refuses a backup made by a newer format version, and changes nothing`, async () => {
      store.saveAccounts([{ id: 'keep', accountType: 'Main', riotId: 'Keep#1', region: 'oce' }]);
      const before = fs.readFileSync(store.accountsPath(), 'utf8');
      const file = path.join(userDataDir, `${name}-future.json`);
      fs.writeFileSync(file, JSON.stringify({ ...envelope, version: 3, accounts: backupAccounts }));
      dialogQueue.open.push({ canceled: false, filePaths: [file] });

      const res = await invoke(channel, {});
      assert.deepEqual(res, { ok: false, error: 'NEWER_BACKUP_VERSION' });
      assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
    });

    if (name === 'cloud') {
      test('cloud restore refuses a file that is not a cloud backup, and changes nothing', async () => {
        store.saveAccounts([{ id: 'keep', accountType: 'Main', riotId: 'Keep#1', region: 'oce' }]);
        const before = fs.readFileSync(store.accountsPath(), 'utf8');
        const file = path.join(userDataDir, 'cloud-wrong-kind.json');
        fs.writeFileSync(file, JSON.stringify({ version: 2, accounts: backupAccounts }));
        dialogQueue.open.push({ canceled: false, filePaths: [file] });

        assert.deepEqual(await invoke(channel, {}), { ok: false, error: 'BAD_FILE' });
        assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
      });
    }

    test(`${name} restore reads a version 2 backup`, async () => {
      const file = path.join(userDataDir, `${name}-v2.json`);
      fs.writeFileSync(file, JSON.stringify({ ...envelope, version: 2, accounts: [{ id: 'v2', accountType: 'Main', label: 'Main', riotId: 'V#2', region: 'oce' }] }));
      dialogQueue.open.push({ canceled: false, filePaths: [file] });

      assert.equal((await invoke(channel, {})).ok, true);
      assert.equal(invoke(ch.ACCOUNTS_GET)[0].accountType, 'Main');
      assert.ok(readStored().every((a) => !('label' in a)));
    });
  }

  test('add defaults Account Type to Smurf; add and update set accountType, never label', () => {
    const [plain] = invoke(ch.ACCOUNTS_ADD, { riotId: 'P#1', region: 'oce' }).accounts;
    assert.equal(plain.accountType, 'Smurf');

    invoke(ch.ACCOUNTS_ADD, { accountType: 'Main', riotId: 'M#1', region: 'oce' });
    invoke(ch.ACCOUNTS_UPDATE, { id: plain.id, changes: { accountType: 'Main', label: 'ignored' } });

    const stored = readStored();
    assert.deepEqual(stored.map((a) => a.accountType), ['Main', 'Main']);
    assert.ok(stored.every((a) => !('label' in a)));
  });

  test('CSV export has an "Account Type" column filled from accountType', async () => {
    store.saveAccounts([{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce' }]);
    const file = path.join(userDataDir, 'out.csv');
    dialogQueue.save.push({ canceled: false, filePath: file });

    assert.equal((await invoke(ch.ACCOUNTS_EXPORT_CSV)).ok, true);
    const [header, row] = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').split('\r\n').map((l) => l.split(','));
    assert.equal(header[0], 'Account Type');
    assert.equal(row[0], 'Main');
  });
});
