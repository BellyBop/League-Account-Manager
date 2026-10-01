'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub, makeTempDir } = require('./helpers/stubs');

const { electron, userDataDir } = installElectronStub();
const store = require('../lib/store');
const backup = require('../lib/backup');
const cloud = require('../lib/cloudBackup');
const { encryptPassword, decryptPassword } = require('../lib/accountSecrets');
const { decryptWithPassphrase, encryptWithPassphrase } = require('../lib/passphraseCrypto');

const PASS = 'correct horse battery';

function reset() {
  for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  electron.safeStorage.available = true;
}

function seedAccounts() {
  store.saveAccounts([
    { id: 'a', label: 'Main', riotId: 'A#1', region: 'oce', notes: 'n', cache: { puuid: 'p' }, inventory: { blueEssence: 5 }, encryptedPassword: encryptPassword('pw-a'), lpLog: [] },
    { id: 'b', label: 'Smurf', riotId: 'B#2', region: 'na', cache: null },
  ]);
}

test.beforeEach(reset);

test('buildBackupPayload', async (t) => {
  await t.test('without a passphrase: strips cache, inventory and the machine-bound password', () => {
    seedAccounts();
    const payload = backup.buildBackupPayload(null);
    assert.equal(payload.version, 1);
    assert.equal(payload.passwordsIncluded, false);
    assert.equal(payload.defaultRegion, 'oce');
    for (const a of payload.accounts) {
      assert.equal('cache' in a, false);
      assert.equal('inventory' in a, false);
      assert.equal('encryptedPassword' in a, false);
      assert.equal('cloudPassword' in a, false);
    }
    assert.equal(payload.accounts[0].notes, 'n');
  });

  await t.test('with a passphrase: re-encrypts passwords portably', () => {
    seedAccounts();
    const payload = backup.buildBackupPayload(PASS);
    assert.equal(payload.passwordsIncluded, true);
    assert.equal(decryptWithPassphrase(payload.accounts[0].cloudPassword, PASS), 'pw-a');
    assert.equal('cloudPassword' in payload.accounts[1], false);
    assert.ok(!JSON.stringify(payload).includes('pw-a'), 'no plaintext anywhere in the payload');
  });

  await t.test('passwordsIncluded is false when no account has a password, even with a passphrase', () => {
    store.saveAccounts([{ id: 'x', label: 'L' }]);
    assert.equal(backup.buildBackupPayload(PASS).passwordsIncluded, false);
  });

  await t.test('an undecryptable local password is skipped, not fatal', () => {
    store.saveAccounts([{ id: 'x', encryptedPassword: Buffer.from('junk').toString('base64') }]);
    const payload = backup.buildBackupPayload(PASS);
    assert.equal(payload.passwordsIncluded, false);
    assert.equal(payload.accounts.length, 1);
  });
});

test('backup passphrase set / verify / clear', () => {
  backup.setBackupPassphrase(PASS);
  const s = store.getSettings();
  assert.ok(s.backupPassphraseEncrypted);
  assert.ok(!JSON.stringify(s).includes(PASS), 'passphrase is not stored in the clear');
  assert.equal(backup.decryptCachedPassphrase(), PASS);
  assert.equal(backup.verifyPassphrase(PASS), true);
  assert.equal(backup.verifyPassphrase('nope-nope'), false);

  store.saveSettings({ ...store.getSettings(), localBackupIncludePasswords: true, cloudBackupIncludePasswords: true });
  backup.clearBackupPassphrase();
  const cleared = store.getSettings();
  assert.equal(cleared.backupPassphraseEncrypted, null);
  assert.equal(cleared.backupVerifier, null);
  assert.equal(cleared.localBackupIncludePasswords, false);
  assert.equal(cleared.cloudBackupIncludePasswords, false);
  assert.equal(backup.decryptCachedPassphrase(), null);
  assert.equal(backup.verifyPassphrase(PASS), null, 'nothing to verify against');
});

test('createPasswordResolver', async (t) => {
  const raw = () => [
    { id: 'a', cloudPassword: encryptWithPassphrase('pw-a', PASS) },
    { id: 'b' },
  ];

  await t.test('no passphrase -> no resolver, nothing restored', () => {
    const r = backup.createPasswordResolver(raw(), null);
    assert.equal(r.resolvePassword, undefined);
    assert.equal(r.wasAnyPasswordRestored(), false);
  });

  await t.test('wrong passphrase -> BAD_PASSPHRASE before anything is touched', () => {
    assert.deepEqual(backup.createPasswordResolver(raw(), 'wrong-pass'), { error: 'BAD_PASSPHRASE' });
  });

  await t.test('right passphrase -> locally re-encrypted passwords', () => {
    const r = backup.createPasswordResolver(raw(), PASS);
    const restored = backup.normalizeRestoredAccounts(raw(), { resolvePassword: r.resolvePassword });
    assert.equal(decryptPassword(restored[0].encryptedPassword), 'pw-a');
    assert.equal('encryptedPassword' in restored[1], false);
    assert.equal(r.wasAnyPasswordRestored(), true);
  });

  await t.test('safeStorage unavailable -> not reported as restored', () => {
    electron.safeStorage.available = false;
    const r = backup.createPasswordResolver(raw(), PASS);
    const restored = backup.normalizeRestoredAccounts(raw(), { resolvePassword: r.resolvePassword });
    assert.equal('encryptedPassword' in restored[0], false);
    assert.equal(r.wasAnyPasswordRestored(), false);
  });
});

test('normalizeRestoredAccounts', async (t) => {
  await t.test('fills defaults and never restores cache', () => {
    const [a] = backup.normalizeRestoredAccounts([{ cache: { puuid: 'x' }, encryptedPassword: 'foreign-machine-blob' }]);
    assert.equal(a.label, 'Smurf');
    assert.equal(a.region, 'oce');
    assert.equal(a.cache, null);
    assert.equal(typeof a.id, 'string');
    assert.equal('encryptedPassword' in a, false, 'a raw DPAPI blob from the file is never trusted');
  });

  await t.test('keeps the fields users care about', () => {
    const [a] = backup.normalizeRestoredAccounts([{ id: 'k', label: 'Main', riotId: 'X#1', region: 'euw', notes: 'hi', favorite: true, goal: { tier: 'GOLD', setAt: 5 } }]);
    assert.deepEqual(
      { id: a.id, label: a.label, riotId: a.riotId, region: a.region, notes: a.notes, favorite: a.favorite, goal: a.goal },
      // A goal with no division gets the default (IV), as setAccountGoal would.
      { id: 'k', label: 'Main', riotId: 'X#1', region: 'euw', notes: 'hi', favorite: true, goal: { tier: 'GOLD', rank: 'IV', setAt: 5 } }
    );
  });

  await t.test('derived state is never restored, and a bogus goal is dropped', () => {
    const [a] = backup.normalizeRestoredAccounts([{
      sessionLP: { solo: { wins: '<b>' } },
      goalProgress: { lpToGo: '<img>' },
      todayMatches: { v: 3, matches: [] },
      goal: { tier: '<script>' },
    }]);
    assert.equal(a.sessionLP, null);
    assert.equal(a.goalProgress, null);
    assert.equal(a.todayMatches, null);
    assert.equal(a.goal, null);
    const [apex] = backup.normalizeRestoredAccounts([{ goal: { tier: 'MASTER', rank: 'II' } }]);
    assert.equal(apex.goal.rank, null);
  });

  await t.test('generates distinct ids for id-less accounts', () => {
    const out = backup.normalizeRestoredAccounts([{}, {}, {}]);
    assert.equal(new Set(out.map((a) => a.id)).size, 3);
  });

  await t.test(
    'rejects/normalises an unknown region from the backup file',
    () => {
      const [a] = backup.normalizeRestoredAccounts([{ region: '<img src=x>' }]);
      assert.ok(['oce', 'na', 'br', 'lan', 'las', 'euw', 'eune', 'tr', 'ru', 'kr', 'jp'].includes(a.region));
    }
  );

  await t.test(
    'keeps the LP log (lpLog / lastLpDelta) so a restore does not wipe today\'s captured LP',
    () => {
      const [a] = backup.normalizeRestoredAccounts([{ lpLog: [{ lpChange: 5 }, 'junk', null], lastLpDelta: { lpChange: 5 } }]);
      assert.equal(a.lpLog.length, 1);
      assert.equal(a.lpLog[0].lpChange, 5);
      assert.equal(a.lpLog[0].queue, 'solo', 'legacy entries are Solo/Duo');
      assert.equal(a.lastLpDelta.lpChange, 5);
    }
  );

  await t.test(
    'restored LP entries are rebuilt field by field (untrusted input)',
    () => {
      const [a] = backup.normalizeRestoredAccounts([{ lastLpDelta: {
        queue: '<b>', lpChange: '20', promoted: true, post: { tier: 'GOLD<', division: 'II' }, extra: 'x', capturedAt: 'now',
      } }]);
      const d = a.lastLpDelta;
      assert.equal(d.queue, 'solo');
      assert.equal(d.lpChange, null);
      assert.equal(d.post, null);
      assert.equal(d.promoted, false, 'a promotion needs the rank it ended on');
      assert.equal('extra' in d, false);
      assert.equal(d.capturedAt, 0);
      const [b] = backup.normalizeRestoredAccounts([{ lastLpDelta: { queue: 'flex', demoted: true, post: { tier: 'SILVER', division: 'I', leaguePoints: 75 } } }]);
      assert.deepEqual(b.lastLpDelta.post, { tier: 'SILVER', division: 'I', leaguePoints: 75, wins: 0, losses: 0 });
      assert.equal(b.lastLpDelta.demoted, true);
    }
  );
});

test('snapshotBeforeRestore / undoLastRestore', async (t) => {
  await t.test('nothing to protect when there is no accounts.json', () => {
    assert.deepEqual(backup.snapshotBeforeRestore(), { ok: false, reason: 'NOTHING_TO_PROTECT' });
    assert.deepEqual(backup.undoLastRestore(), { ok: false, error: 'NO_SNAPSHOT' });
  });

  await t.test('snapshot is byte-for-byte (keeps encryptedPassword) and undo restores it', () => {
    seedAccounts();
    const before = fs.readFileSync(store.accountsPath(), 'utf8');
    const snap = backup.snapshotBeforeRestore();
    assert.equal(snap.ok, true);
    store.saveAccounts([]);
    assert.deepEqual(backup.undoLastRestore(), { ok: true });
    assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
  });

  await t.test('keeps only the 10 most recent snapshots', (t) => {
    seedAccounts();
    let now = Date.UTC(2026, 0, 1);
    t.mock.timers.enable({ apis: ['Date'], now });
    for (let i = 0; i < 12; i++) {
      t.mock.timers.setTime(now += 1000);
      assert.equal(backup.snapshotBeforeRestore().ok, true);
    }
    assert.equal(backup.listPreRestoreSnapshots().length, 10);
  });
});

test('runAutoBackupIfDue', async (t) => {
  await t.test('does nothing with no accounts', () => {
    backup.runAutoBackupIfDue();
    assert.equal(fs.existsSync(store.autoBackupDir()), false);
  });

  await t.test('writes one backup, then is not due again within 24h', () => {
    seedAccounts();
    backup.runAutoBackupIfDue();
    backup.runAutoBackupIfDue();
    const files = fs.readdirSync(store.autoBackupDir());
    assert.equal(files.length, 1);
    assert.match(files[0], /^auto-backup-\d{4}-\d{2}-\d{2}-\d+\.json$/);
    const payload = JSON.parse(fs.readFileSync(path.join(store.autoBackupDir(), files[0]), 'utf8'));
    assert.equal(payload.passwordsIncluded, false);
  });

  await t.test('includes passwords only when enabled and a passphrase is cached', () => {
    seedAccounts();
    backup.setBackupPassphrase(PASS);
    store.saveSettings({ ...store.getSettings(), localBackupIncludePasswords: true });
    backup.runAutoBackupIfDue();
    const [file] = fs.readdirSync(store.autoBackupDir());
    const payload = JSON.parse(fs.readFileSync(path.join(store.autoBackupDir(), file), 'utf8'));
    assert.equal(payload.passwordsIncluded, true);
  });

  await t.test('prunes to the newest 7 and honours a custom folder', () => {
    seedAccounts();
    const dir = makeTempDir('lam-autobk-');
    store.saveSettings({ ...store.getSettings(), localBackupFolder: dir });
    const old = Date.now() - 48 * 3600 * 1000;
    for (let i = 0; i < 8; i++) {
      const f = path.join(dir, `auto-backup-2020-01-0${i + 1}-${1577836800000 + i}.json`);
      fs.writeFileSync(f, '{}');
      fs.utimesSync(f, old / 1000, old / 1000);
    }
    backup.runAutoBackupIfDue();
    const files = fs.readdirSync(dir).sort();
    assert.equal(files.length, 7);
    assert.ok(!files.includes('auto-backup-2020-01-01-1577836800000.json'), 'oldest pruned');
  });

  await t.test(
    'a write failure (e.g. read-only/unplugged target) does not throw out of the timer callback',
    () => {
      seedAccounts();
      // The folder exists (mkdir succeeds) but writing into it fails.
      const dir = makeTempDir('lam-autobk-ro-');
      store.saveSettings({ ...store.getSettings(), localBackupFolder: dir });
      const origWrite = fs.writeFileSync;
      fs.writeFileSync = (file, ...rest) => {
        if (String(file).startsWith(dir)) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
        return origWrite.call(fs, file, ...rest);
      };
      try {
        assert.doesNotThrow(() => backup.runAutoBackupIfDue());
      } finally {
        fs.writeFileSync = origWrite;
      }
    }
  );
});

test('cloud backup', async (t) => {
  await t.test('writeCloudBackupNow requires a folder', () => {
    assert.deepEqual(cloud.writeCloudBackupNow(null), { ok: false, error: 'NO_FOLDER' });
  });

  await t.test('writes a tagged payload, records lastCloudBackupAt, prunes to 5', () => {
    seedAccounts();
    const dir = makeTempDir('lam-cloud-');
    store.saveSettings({ ...store.getSettings(), cloudBackupFolder: dir });
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(dir, `league-acc-manager-cloud-backup-2020-01-01-${1577836800000 + i}.json`), '{}');
    const res = cloud.writeCloudBackupNow(null);
    assert.equal(res.ok, true);
    const payload = JSON.parse(fs.readFileSync(res.filePath, 'utf8'));
    assert.equal(payload.kind, cloud.CLOUD_BACKUP_KIND);
    assert.equal(cloud.listCloudBackups(dir).length, 5);
    assert.ok(store.getSettings().lastCloudBackupAt > 0);
  });

  await t.test('runCloudBackupIfDue respects the enable flag and the 6h interval', () => {
    seedAccounts();
    const dir = makeTempDir('lam-cloud2-');
    store.saveSettings({ ...store.getSettings(), cloudBackupFolder: dir, cloudBackupEnabled: false });
    cloud.runCloudBackupIfDue();
    assert.equal(cloud.listCloudBackups(dir).length, 0);
    store.saveSettings({ ...store.getSettings(), cloudBackupEnabled: true });
    cloud.runCloudBackupIfDue();
    cloud.runCloudBackupIfDue();
    assert.equal(cloud.listCloudBackups(dir).length, 1);
  });
});
