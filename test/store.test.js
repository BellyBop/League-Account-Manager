'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

process.env.TZ = 'Australia/Sydney';

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('store: accounts and settings on disk', () => {
  freshWorld();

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
    store.saveAccounts([{ id: 'a', accountType: 'Main' }]);
    fs.writeFileSync(store.accountsPath(), '[{"id":"a","accountType":"Main"');
    const notices = [];
    store.setAccountsRecoveryHandler((info) => notices.push(info));
    try {
      assert.deepEqual(store.getAccounts(), [{ id: 'a', accountType: 'Main' }]);
    } finally {
      store.setAccountsRecoveryHandler(null);
    }
    assert.equal(notices.length, 1);
    assert.equal(notices[0].recoveredFromBackup, true);
    // The damaged original is kept, not overwritten.
    assert.equal(fs.readFileSync(notices[0].quarantinedTo, 'utf8'), '[{"id":"a","accountType":"Main"');
    // And the main file is good again.
    assert.deepEqual(JSON.parse(fs.readFileSync(store.accountsPath(), 'utf8')), [{ id: 'a', accountType: 'Main' }]);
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
});

describe('store: accounts.json recovery edge cases', () => {
  freshWorld();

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

  test('a lock that clears within a moment is waited out, not reported as unreadable', () => {
    store.saveAccounts([{ id: 'a' }]);
    const realRead = fs.readFileSync;
    const lockedUntil = Date.now() + 50; // e.g. a sync tool holding the file
    fs.readFileSync = (file, ...rest) => {
      if (file === store.accountsPath() && Date.now() < lockedUntil) { const e = new Error('EBUSY: resource busy or locked'); e.code = 'EBUSY'; throw e; }
      return realRead(file, ...rest);
    };
    try {
      assert.deepEqual(store.getAccounts(), [{ id: 'a' }]);
    } finally {
      fs.readFileSync = realRead;
    }
  });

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
});

describe('store: non-object entries and the unreadable-file guard', () => {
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

  test('store: non-object entries are dropped on read, and the next save cleans the file (N10)', () => {
    fs.writeFileSync(store.accountsPath(), JSON.stringify([null, 3, 'x', [], [{ id: 'nested' }], true, { id: 'a', riotId: 'A#1', region: 'oce' }]));
    const list = invoke(ch.ACCOUNTS_GET);
    assert.deepEqual(list.map((a) => a.id), ['a']);
    invoke(ch.ACCOUNTS_UPDATE, { id: 'a', changes: { notes: 'n' } });
    const onDisk = JSON.parse(fs.readFileSync(store.accountsPath(), 'utf8'));
    assert.deepEqual(onDisk.map((a) => a.id), ['a']);
    // No corrupt-* quarantine for a merely untidy list.
    assert.equal(fs.readdirSync(userDataDir).some((f) => f.startsWith('accounts.corrupt-')), false);
  });

  test('store: while accounts.json is unreadable, accounts:add refuses instead of overwriting it (N10)', () => {
    fs.writeFileSync(store.accountsPath(), '{ not json');
    const realRename = fs.renameSync;
    fs.renameSync = () => { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; };
    try {
      assert.throws(() => invoke(ch.ACCOUNTS_GET), /ACCOUNTS_UNREADABLE/);
      assert.throws(() => invoke(ch.ACCOUNTS_ADD, { riotId: 'New#1' }), /ACCOUNTS_UNREADABLE/);
      assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), '{ not json', 'original bytes untouched');
    } finally {
      fs.renameSync = realRename;
    }
  });
});
