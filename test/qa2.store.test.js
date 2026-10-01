'use strict';

// Second QA pass: accounts.json recovery (H4 fix) edge cases.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub } = require('./helpers/stubs');

const { userDataDir } = installElectronStub();
const store = require('../lib/store');
const backup = require('../lib/backup');

function reset() {
  for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  store.setAccountsRecoveryHandler(null);
}
test.beforeEach(reset);

const corruptFiles = () => fs.readdirSync(userDataDir).filter((f) => f.startsWith('accounts.corrupt-'));

function withNotices(fn) {
  const notices = [];
  store.setAccountsRecoveryHandler((n) => notices.push(n));
  try { fn(notices); } finally { store.setAccountsRecoveryHandler(null); }
  return notices;
}

test('main and .bak both corrupt: main is quarantined, list reads empty, no backup claimed', () => {
  fs.writeFileSync(store.accountsPath(), '{bad');
  fs.writeFileSync(store.accountsPath() + '.bak', '[{bad');
  const notices = withNotices(() => assert.deepEqual(store.getAccounts(), []));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].recoveredFromBackup, false);
  assert.equal(corruptFiles().length, 1);
  assert.equal(fs.existsSync(store.accountsPath()), false, 'nothing written over the quarantined data');
});

test('repeated reads after an unrecoverable corruption do not pile up corrupt-* files or dialogs', () => {
  fs.writeFileSync(store.accountsPath(), '{bad');
  const notices = withNotices(() => {
    for (let i = 0; i < 5; i++) store.getAccounts();
  });
  assert.equal(notices.length, 1);
  assert.equal(corruptFiles().length, 1);
});

test('valid JSON that is not a list (e.g. {}) is treated as corruption, not as "no accounts"', () => {
  store.saveAccounts([{ id: 'keep' }]);
  fs.writeFileSync(store.accountsPath(), '{"id":"x"}');
  const notices = withNotices(() => assert.deepEqual(store.getAccounts(), [{ id: 'keep' }]));
  assert.equal(notices[0].recoveredFromBackup, true);
});

test('if the corrupt file cannot be moved aside, reads throw ACCOUNTS_UNREADABLE and nothing is overwritten', () => {
  fs.writeFileSync(store.accountsPath(), '{bad');
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes('accounts.corrupt-')) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realRename(from, to);
  };
  try {
    assert.throws(() => store.getAccounts(), /ACCOUNTS_UNREADABLE/);
    assert.throws(() => store.updateStoredAccount('x', () => {}), /ACCOUNTS_UNREADABLE/);
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), '{bad');
});

test(
  'a transient read error on a healthy accounts.json does not quarantine it or report damage',
  { todo: 'BUG (Low): readAccountsFile maps any non-ENOENT read error (EBUSY/EPERM from AV or sync locks) to "corrupt"; a healthy file is renamed to accounts.corrupt-*.json and the user is told it was damaged' },
  () => {
    store.saveAccounts([{ id: 'a' }]);
    const realRead = fs.readFileSync;
    let once = true;
    fs.readFileSync = (file, ...rest) => {
      if (once && file === store.accountsPath()) { once = false; const e = new Error('EBUSY: resource busy or locked'); e.code = 'EBUSY'; throw e; }
      return realRead(file, ...rest);
    };
    let notices;
    try {
      notices = withNotices(() => store.getAccounts());
    } finally {
      fs.readFileSync = realRead;
    }
    assert.equal(notices.length, 0, 'no "damaged" dialog for a lock');
    assert.equal(corruptFiles().length, 0);
  }
);

test('non-object entries in the list are skipped, so callers never crash on a.id', () => {
  fs.writeFileSync(store.accountsPath(), '[null, 3, "x", [], {"id":"a"}]');
  assert.deepEqual(store.getAccounts(), [{ id: 'a' }]);
  assert.doesNotThrow(() => store.updateStoredAccount('a', () => {}));
});

test('.bak stays in step after undoLastRestore', () => {
  store.saveAccounts([{ id: 'before' }]);
  assert.equal(backup.snapshotBeforeRestore().ok, true);
  store.saveAccounts([{ id: 'restored' }]);
  assert.equal(backup.undoLastRestore().ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.accountsPath() + '.bak', 'utf8')), [{ id: 'before' }]);
});

test(
  'a restore while only the .bak copy exists still takes an undo snapshot',
  { todo: 'BUG (Low): snapshotBeforeRestore checks only accounts.json; when it is missing but getAccounts() is serving the .bak, a restore returns NOTHING_TO_PROTECT and saveAccounts() then overwrites the .bak with no undo point' },
  () => {
    store.saveAccounts([{ id: 'only-in-bak' }]);
    fs.rmSync(store.accountsPath());
    assert.deepEqual(store.getAccounts(), [{ id: 'only-in-bak' }]);
    const snap = backup.snapshotBeforeRestore();
    assert.equal(snap.ok, true, `snapshot: ${JSON.stringify(snap)}`);
  }
);

test('getSettings tolerates a non-object settings.json', () => {
  for (const body of ['null', '"str"', '42', '[1,2]']) {
    fs.writeFileSync(store.settingsPath(), body);
    const s = store.getSettings();
    assert.equal(s.defaultRegion, 'oce', body);
    assert.equal(s.autoUpdateCheck, true, body);
  }
});
