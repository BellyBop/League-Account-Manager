'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub } = require('./helpers/stubs');

const { userDataDir } = installElectronStub();
const store = require('../lib/store');

function reset() {
  for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
}

test.beforeEach(reset);

test('paths all live under the (stubbed) userData dir', () => {
  for (const p of [store.settingsPath(), store.accountsPath(), store.matchCachePath(), store.autoBackupDir()]) {
    assert.equal(path.dirname(p), userDataDir);
  }
});

test('writeJson + readJson round-trip, pretty-printed', () => {
  const file = path.join(userDataDir, 'x.json');
  store.writeJson(file, { a: 1, list: [1, 2] });
  assert.deepEqual(store.readJson(file, null), { a: 1, list: [1, 2] });
  assert.match(fs.readFileSync(file, 'utf8'), /\n  "a": 1/);
});

test('writeJson leaves no temp file behind and replaces the target whole', () => {
  const file = path.join(userDataDir, 'x.json');
  store.writeJson(file, { v: 1 });
  store.writeJson(file, { v: 2 });
  assert.deepEqual(fs.readdirSync(userDataDir), ['x.json']);
  assert.deepEqual(store.readJson(file, null), { v: 2 });
});

test('writeJson failure leaves the previous file intact', () => {
  const file = path.join(userDataDir, 'x.json');
  store.writeJson(file, { v: 1 });
  const circular = {};
  circular.self = circular;
  assert.throws(() => store.writeJson(file, circular), TypeError);
  assert.deepEqual(store.readJson(file, null), { v: 1 });
});

test('readJson returns the fallback for a missing file', () => {
  assert.deepEqual(store.readJson(path.join(userDataDir, 'nope.json'), { d: 1 }), { d: 1 });
});

test('readJson returns the fallback for corrupt JSON', () => {
  const file = path.join(userDataDir, 'bad.json');
  fs.writeFileSync(file, '{"truncated": ');
  assert.equal(store.readJson(file, 'fallback'), 'fallback');
});

test('getSettings defaults when no file exists', () => {
  const s = store.getSettings();
  assert.equal(s.apiKey, '');
  assert.equal(s.defaultRegion, 'oce');
  assert.equal(s.autoUpdateCheck, true);
  assert.equal(s.backupPassphraseEncrypted, null);
});

test('getSettings merges defaults under an older/partial settings file', () => {
  fs.writeFileSync(store.settingsPath(), JSON.stringify({ apiKey: 'RGAPI-1', compactView: true }));
  const s = store.getSettings();
  assert.equal(s.apiKey, 'RGAPI-1');
  assert.equal(s.compactView, true);
  assert.equal(s.defaultRegion, 'oce');
  assert.equal(s.autoUpdateCheck, true);
  assert.deepEqual(s.fivesQueueIds, []);
});

test('accounts and mastery round-trip', () => {
  assert.deepEqual(store.getAccounts(), []);
  store.saveAccounts([{ id: 'a' }]);
  assert.deepEqual(store.getAccounts(), [{ id: 'a' }]);
  assert.equal(store.getMastery(), null);
  store.saveMastery({ topChampions: [] });
  assert.deepEqual(store.getMastery(), { topChampions: [] });
});

test('saveAccounts keeps a .bak copy in step', () => {
  store.saveAccounts([{ id: 'a' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.accountsPath() + '.bak', 'utf8')), [{ id: 'a' }]);
});

test('a corrupt accounts.json is moved aside and recovered from the .bak copy', () => {
  store.saveAccounts([{ id: 'a', label: 'Main' }]);
  fs.writeFileSync(store.accountsPath(), '[{"id":"a","label":"Main"');
  const notices = [];
  store.setAccountsRecoveryHandler((info) => notices.push(info));
  try {
    assert.deepEqual(store.getAccounts(), [{ id: 'a', label: 'Main' }]);
  } finally {
    store.setAccountsRecoveryHandler(null);
  }
  assert.equal(notices.length, 1);
  assert.equal(notices[0].recoveredFromBackup, true);
  // The damaged original is kept, not overwritten.
  assert.equal(fs.readFileSync(notices[0].quarantinedTo, 'utf8'), '[{"id":"a","label":"Main"');
  // And the main file is good again.
  assert.deepEqual(JSON.parse(fs.readFileSync(store.accountsPath(), 'utf8')), [{ id: 'a', label: 'Main' }]);
});

test('a corrupt accounts.json with no .bak is still moved aside, never overwritten', () => {
  fs.writeFileSync(store.accountsPath(), '{not json');
  const notices = [];
  store.setAccountsRecoveryHandler((info) => notices.push(info));
  try {
    assert.deepEqual(store.getAccounts(), []);
  } finally {
    store.setAccountsRecoveryHandler(null);
  }
  assert.equal(notices[0].recoveredFromBackup, false);
  assert.equal(fs.readFileSync(notices[0].quarantinedTo, 'utf8'), '{not json');
  store.saveAccounts([{ id: 'new' }]);
  assert.equal(fs.readFileSync(notices[0].quarantinedTo, 'utf8'), '{not json');
});

test('a missing accounts.json falls back to the .bak copy', () => {
  store.saveAccounts([{ id: 'a' }]);
  fs.rmSync(store.accountsPath());
  assert.deepEqual(store.getAccounts(), [{ id: 'a' }]);
});

test('updateStoredAccount patches one account in a single read-modify-write', () => {
  store.saveAccounts([{ id: 'a', notes: 'x' }, { id: 'b', notes: 'y' }]);
  const updated = store.updateStoredAccount('a', (acc) => { acc.cache = { n: 1 }; });
  assert.deepEqual(updated, { id: 'a', notes: 'x', cache: { n: 1 } });
  assert.deepEqual(store.getAccounts(), [{ id: 'a', notes: 'x', cache: { n: 1 } }, { id: 'b', notes: 'y' }]);
  assert.equal(store.updateStoredAccount('gone', () => { throw new Error('not called'); }), null);
});
