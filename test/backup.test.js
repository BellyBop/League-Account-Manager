'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

process.env.TZ = 'Australia/Sydney';

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('backup: local and cloud backup / restore', () => {
  freshWorld();

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, makeTempDir } = require('./helpers/stubs');

  const { electron, userDataDir } = installElectronStub();
  const store = require('../lib/store');
  const backup = require('../lib/backup');
  const { mergeDuplicateAccounts } = require('../lib/accountRecords');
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
      { id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', notes: 'n', cache: { puuid: 'p' }, inventory: { blueEssence: 5 }, encryptedPassword: encryptPassword('pw-a'), lpLog: [] },
      { id: 'b', accountType: 'Smurf', riotId: 'B#2', region: 'na', cache: null },
    ]);
  }

  test.beforeEach(reset);

  test('buildBackupPayload', async (t) => {
    await t.test('without a passphrase: strips cache, inventory and the machine-bound password', () => {
      seedAccounts();
      const payload = backup.buildBackupPayload(null);
      assert.equal(payload.version, 2);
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
      store.saveAccounts([{ id: 'x', accountType: 'L' }]);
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
      assert.equal(a.accountType, 'Smurf');
      assert.equal(a.region, 'oce');
      assert.equal(a.cache, null);
      assert.equal(typeof a.id, 'string');
      assert.equal('encryptedPassword' in a, false, 'a raw DPAPI blob from the file is never trusted');
    });

    await t.test('keeps the fields users care about', () => {
      const [a] = backup.normalizeRestoredAccounts([{ id: 'k', accountType: 'Main', riotId: 'X#1', region: 'euw', notes: 'hi', favorite: true, goal: { tier: 'GOLD', setAt: 5 } }]);
      assert.deepEqual(
        { id: a.id, accountType: a.accountType, riotId: a.riotId, region: a.region, notes: a.notes, favorite: a.favorite, goal: a.goal },
        // A goal with no division gets the default (IV), as setAccountGoal would.
        { id: 'k', accountType: 'Main', riotId: 'X#1', region: 'euw', notes: 'hi', favorite: true, goal: { tier: 'GOLD', rank: 'IV', setAt: 5 } }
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

    const lp = (gameId, lpChange, capturedAt) => ({ queue: 'solo', gameId, lpChange, capturedAt });

    await t.test('two Accounts on one Identity Key restore as one, based on the one with more history', () => {
      const out = backup.normalizeRestoredAccounts([
        { id: 'thin', accountType: 'Smurf', riotId: 'Faker#KR1', region: 'kr', lpLog: [lp(1, 10, 100)] },
        { id: 'other', riotId: 'Other#KR1', region: 'kr' },
        { id: 'rich', accountType: 'Main', riotId: 'faker # kr1', region: 'kr', lpLog: [lp(2, 15, 200), lp(3, -12, 300)] },
      ]);
      assert.deepEqual(out.map((a) => [a.id, a.riotId]), [['rich', 'faker # kr1'], ['other', 'Other#KR1']]);
      assert.equal(out[0].accountType, 'Main');
    });

    await t.test('equal history: the earlier Account in the backup is the base', () => {
      const out = backup.normalizeRestoredAccounts([
        { id: 'first', riotId: 'Faker#KR1', region: 'kr', lpLog: [lp(1, 10, 100)] },
        { id: 'second', riotId: 'Faker#KR1', region: 'kr', lpLog: [lp(2, 10, 200)] },
      ]);
      assert.deepEqual(out.map((a) => a.id), ['first']);
    });

    await t.test('fields missing from the base are filled from the other copy; its own are kept', () => {
      const [a] = backup.normalizeRestoredAccounts([
        { id: 'base', accountType: 'Smurf', riotId: 'Faker#KR1', region: 'kr', notes: 'keep me', email: '', lpLog: [lp(1, 10, 100), lp(2, 5, 200)] },
        { id: 'donor', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', notes: 'not me', email: 'f@x', loginUsername: 'faker1',
          goal: { tier: 'GOLD', rank: 'II', setAt: 5 }, tags: ['duo'], favorite: true, lastLpDelta: lp(9, 3, 50) },
      ]);
      assert.equal(a.id, 'base');
      assert.equal(a.notes, 'keep me');
      assert.equal(a.accountType, 'Main', 'the base had only the default Account Type');
      assert.equal(a.email, 'f@x');
      assert.equal(a.loginUsername, 'faker1');
      assert.deepEqual(a.goal, { tier: 'GOLD', rank: 'II', setAt: 5 });
      assert.deepEqual(a.tags, ['duo']);
      assert.equal(a.favorite, true);
      assert.equal(a.lastLpDelta.gameId, 9);
    });

    await t.test('a non-default Account Type on the base is not overwritten', () => {
      const [a] = backup.normalizeRestoredAccounts([
        { id: 'base', accountType: 'Duo & Flex', riotId: 'Faker#KR1', region: 'kr', lpLog: [lp(1, 10, 100)] },
        { id: 'donor', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' },
      ]);
      assert.equal(a.accountType, 'Duo & Flex');
    });

    await t.test('the saved password is taken from the other copy when the base has none', () => {
      const resolvePassword = (raw) => (raw.cloudPassword ? `local:${raw.cloudPassword}` : undefined);
      const [a] = backup.normalizeRestoredAccounts([
        { id: 'base', riotId: 'Faker#KR1', region: 'kr', lpLog: [lp(1, 10, 100)] },
        { id: 'donor', riotId: 'Faker#KR1', region: 'kr', cloudPassword: 'blob' },
      ], { resolvePassword });
      assert.equal(a.encryptedPassword, 'local:blob');
    });

    await t.test('any field the base has empty is filled from another copy, not only a listed few', () => {
      const [a] = mergeDuplicateAccounts([
        { id: 'base', accountType: 'Smurf', riotId: 'Faker#KR1', region: 'kr', tags: [], lpLog: [lp(1, 10, 100)], mainRole: '', pinnedNote: null },
        { id: 'donor', accountType: 'Smurf', riotId: 'faker # kr1', region: 'kr', tags: [], lpLog: [], mainRole: 'mid', pinnedNote: 'x', newField: { a: 1 } },
      ]);
      assert.equal(a.mainRole, 'mid');
      assert.equal(a.pinnedNote, 'x');
      assert.deepEqual(a.newField, { a: 1 });
      assert.deepEqual([a.id, a.riotId, a.region], ['base', 'Faker#KR1', 'kr'], 'identity always comes from the base');
    });

    await t.test('merged LP history has no duplicated entries and stays in capture order', () => {
      const [a] = backup.normalizeRestoredAccounts([
        { id: 'base', riotId: 'Faker#KR1', region: 'kr', lpLog: [lp(1, 10, 100), lp(3, -12, 300), lp(3, -12, 300)] },
        { id: 'donor', riotId: 'Faker#KR1', region: 'kr', lpLog: [lp(1, 10, 100), lp(2, 15, 200)] },
      ]);
      assert.deepEqual(a.lpLog.map((e) => e.gameId), [1, 2, 3]);
    });

    await t.test('a backup with no duplicates restores exactly as before', () => {
      const raw = [
        { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', notes: 'n', lpLog: [lp(1, 10, 100)] },
        { id: 'b', riotId: 'Faker#KR1', region: 'na' },
        { id: 'c', riotId: 'Other#KR1', region: 'kr' },
      ];
      const out = backup.normalizeRestoredAccounts(raw);
      assert.deepEqual(out.map((x) => [x.id, x.accountType, x.riotId, x.region, x.notes, x.lpLog.length]), [
        ['a', 'Main', 'Faker#KR1', 'kr', 'n', 1],
        ['b', 'Smurf', 'Faker#KR1', 'na', '', 0],
        ['c', 'Smurf', 'Other#KR1', 'kr', '', 0],
      ]);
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
          lpChange: '20', promoted: true, post: { tier: 'GOLD<', division: 'II' }, extra: 'x', capturedAt: 'now',
        } }]);
        const d = a.lastLpDelta;
        assert.equal(d.queue, 'solo', 'no queue: an entry from before Flex was captured');
        assert.equal(backup.normalizeRestoredAccounts([{ lastLpDelta: { queue: '<b>', lpChange: 20 } }])[0].lastLpDelta, null, 'an unknown queue is dropped');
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

    await t.test('Loot travels in the backup and restores as it was', () => {
      const loot = {
        orangeEssence: 1250, mythicEssence: 10, keys: 3, keyFragments: 2, chests: 1,
        eventTokens: 640, eventTokenName: 'Spirit Blossom Tokens', championShards: 4, skinShards: 0, fetchedAt: 1700,
      };
      store.saveAccounts([{ id: 'x', accountType: 'L', riotId: 'X#1', loot }]);
      const [exported] = backup.buildBackupPayload(null).accounts;
      assert.deepEqual(exported.loot, loot);
      const [a] = backup.normalizeRestoredAccounts([exported]);
      assert.deepEqual(a.loot, loot);
    });

    await t.test('the colour slot travels; a bad one is dropped for the next load to replace', () => {
      const [a, b] = backup.normalizeRestoredAccounts([{ id: 'a', colorSlot: 4 }, { id: 'b', colorSlot: 'red' }]);
      assert.equal(a.colorSlot, 4);
      assert.equal('colorSlot' in b, false);
    });

    await t.test('a malformed Loot object restores as clean numbers only (untrusted input)', () => {
      const [a] = backup.normalizeRestoredAccounts([{ loot: {
        orangeEssence: '1250', mythicEssence: -4, keys: 2.5, keyFragments: Infinity, chests: { n: 1 },
        eventTokens: 7, eventTokenName: 'x'.repeat(500), championShards: null, skinShards: 3, fetchedAt: 'yesterday', extra: '<img>',
      } }]);
      assert.deepEqual(a.loot, {
        orangeEssence: null, mythicEssence: null, keys: null, keyFragments: null, chests: null,
        eventTokens: 7, eventTokenName: 'x'.repeat(60), championShards: null, skinShards: 3, fetchedAt: null,
      });
      const [b] = backup.normalizeRestoredAccounts([{ loot: { eventTokens: 1, eventTokenName: 42 } }]);
      assert.equal(b.loot.eventTokenName, null);
      const [c] = backup.normalizeRestoredAccounts([{ loot: { eventTokens: 'x', eventTokenName: 'Old Tokens' } }]);
      assert.equal(c.loot.eventTokenName, null, 'no token count, no token name');
    });

    await t.test('an Account without Loot, or with a non-object one, restores with no Loot', () => {
      const out = backup.normalizeRestoredAccounts([{}, { loot: 'lots' }, { loot: [1, 2] }]);
      for (const a of out) assert.equal('loot' in a, false);
    });

    await t.test('the Decay reading travels in the backup; a malformed one is cleaned or dropped', () => {
      const decay = { daysUntilDecay: 12, readAt: 1700, lastSoloGameAt: 1600 };
      store.saveAccounts([{ id: 'x', accountType: 'L', riotId: 'X#1', decay }]);
      const [exported] = backup.buildBackupPayload(null).accounts;
      assert.deepEqual(backup.normalizeRestoredAccounts([exported])[0].decay, decay);

      const [cleaned, dropped, none] = backup.normalizeRestoredAccounts([
        { decay: { daysUntilDecay: 3, readAt: 1700, lastSoloGameAt: 'soon', extra: '<img>' } },
        { decay: { daysUntilDecay: '3', readAt: 1700 } },
        {},
      ]);
      assert.deepEqual(cleaned.decay, { daysUntilDecay: 3, readAt: 1700, lastSoloGameAt: null });
      assert.equal('decay' in dropped, false);
      assert.equal('decay' in none, false);
    });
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
});

describe('backup: restore hardening (LP log, goals, derived state, tags)', () => {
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
  const { recordLpDelta, computeNetLpToday, sanitizeLpEntry } = require('../lib/lpLog');
  const { sanitizeGoal } = require('../lib/goals');
  const { normalizeRestoredAccounts, buildBackupPayload } = require('../lib/backup');
  require('../ipc/accountsIpc').registerAccountsIpc();
  require('../ipc/settingsIpc').registerSettingsIpc();
  require('../ipc/backupIpc').registerBackupIpc();

  function reset() {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  }
  test.beforeEach(reset);

  const HOUR = 60 * 60 * 1000;
  const NOW = Date.UTC(2026, 2, 5, 9, 0); // 20:00 Sydney

  // LCU current-ranked-stats snapshots, as getRankedEntries builds them. Apex
  // tiers come back from the LCU with division "NA".
  const snap = (tier, division, leaguePoints, wins = 50, losses = 50) => ({ tier, division, leaguePoints, wins, losses });

  // Deltas shaped exactly like computeRankedLpDelta's return value.
  function delta(queue, pre, post, { remake = false, gameId = null, queueType } = {}) {
    const qt = queueType || { solo: 'RANKED_SOLO_5X5', flex: 'RANKED_FLEX_SR', fives: 'RANKED_PREMADE_5x5' }[queue];
    if (remake) return { queue, queueType: qt, gameId, remake: true, promoted: false, demoted: false, lpChange: null, pre, post };
    const { rankValue } = require('../lib/rank');
    const sameRank = pre.tier === post.tier && pre.division === post.division;
    const pv = rankValue({ tier: pre.tier, rank: pre.division, lp: pre.leaguePoints });
    const qv = rankValue({ tier: post.tier, rank: post.division, lp: post.leaguePoints });
    return {
      queue, queueType: qt, gameId, remake: false,
      promoted: !sameRank && pv != null && qv != null && qv > pv,
      demoted: !sameRank && pv != null && qv != null && qv < pv,
      lpChange: sameRank ? post.leaguePoints - pre.leaguePoints : null,
      pre, post,
    };
  }

  // A heavy, realistic day across all three queues: same-division wins and
  // losses, promotions with LP carry-over (division and tier), a demotion
  // across a tier, apex promotion/demotion (division "NA"), remakes, a 5s game
  // with a gameId, a placement-style entry from unranked, and one from yesterday.
  function buildRealisticAccount(t) {
    t.mock.timers.enable({ apis: ['Date'], now: NOW - 30 * HOUR });
    const account = { id: 'x' };
    recordLpDelta(account, delta('solo', snap('GOLD', 'I', 40), snap('GOLD', 'I', 58))); // yesterday
    t.mock.timers.setTime(NOW - 8 * HOUR);
    const steps = [
      delta('solo', snap('GOLD', 'II', 90), snap('GOLD', 'I', 8, 51)),           // promo, +18 carry
      delta('solo', snap('GOLD', 'I', 8), snap('GOLD', 'II', 75, 50, 51)),        // demo, -33
      delta('solo', snap('GOLD', 'II', 75), snap('GOLD', 'II', 95, 52)),          // +20
      delta('solo', snap('GOLD', 'II', 95), snap('GOLD', 'II', 95), { remake: true }),
      delta('solo', snap('PLATINUM', 'IV', 10), snap('GOLD', 'I', 75, 50, 52)),   // tier demo
      delta('flex', snap('DIAMOND', 'I', 90), snap('MASTER', 'NA', 8, 53)),       // apex promo
      delta('flex', snap('MASTER', 'NA', 8), snap('MASTER', 'NA', 27, 54)),       // apex same rank, +19
      delta('flex', snap('MASTER', 'NA', 27), snap('DIAMOND', 'I', 75, 54, 55)),  // apex demo
      delta('flex', snap('GRANDMASTER', 'NA', 520), snap('MASTER', 'NA', 498, 54, 56)), // GM -> M (apex LP is one ladder)
      delta('fives', snap('SILVER', 'III', 50), snap('SILVER', 'III', 72, 1), { gameId: 711746041 }),
      delta('fives', snap('NONE', 'NA', 0, 0, 0), snap('IRON', 'IV', 0, 1)),      // first ranked game from unranked
      delta('fives', snap('SILVER', 'III', 72), snap('SILVER', 'III', 72), { remake: true, gameId: 711746099 }),
    ];
    for (const d of steps) {
      t.mock.timers.setTime(Date.now() + 40 * 60 * 1000);
      recordLpDelta(account, d);
    }
    return account;
  }

  test('sanitizeLpEntry: a realistic LP log survives a backup -> restore round trip (N2)', async (t) => {
    await t.test('computeNetLpToday gives identical per-queue totals after a JSON round trip + restore', (t) => {
      const original = buildRealisticAccount(t);
      const before = computeNetLpToday(original);
      // What a backup file holds, then what a restore rebuilds.
      const fromFile = JSON.parse(JSON.stringify({ id: 'x', riotId: 'X#1', region: 'oce', lpLog: original.lpLog, lastLpDelta: original.lastLpDelta }));
      const [restored] = normalizeRestoredAccounts([fromFile]);
      assert.equal(restored.lpLog.length, original.lpLog.length, 'no entry dropped');
      assert.deepEqual(computeNetLpToday(restored), before);
      // Sanity: the fixture really exercises promo/demo/remakes on every queue.
      assert.equal(before.solo.promotions, 1);
      assert.equal(before.solo.demotions, 2);
      assert.equal(before.solo.remakes, 1);
      assert.equal(before.flex.promotions, 1);
      assert.equal(before.flex.demotions, 2);
      assert.equal(before.fives.remakes, 1);
      assert.equal(before.solo.total, 18 - 33 + 20 + (rv('GOLD', 'I', 75) - rv('PLATINUM', 'IV', 10)));
    });

    await t.test('sanitising is idempotent (restore of a restored backup changes nothing)', (t) => {
      const original = buildRealisticAccount(t);
      const once = original.lpLog.map(sanitizeLpEntry);
      const twice = JSON.parse(JSON.stringify(once)).map(sanitizeLpEntry);
      assert.deepEqual(JSON.parse(JSON.stringify(twice)), JSON.parse(JSON.stringify(once)));
    });

    await t.test('fields the app reads are kept: queue, gameId (5s learning), capturedAt, post rank for the card line', (t) => {
      const original = buildRealisticAccount(t);
      const [restored] = normalizeRestoredAccounts([JSON.parse(JSON.stringify({ lpLog: original.lpLog, lastLpDelta: original.lastLpDelta }))]);
      for (let i = 0; i < original.lpLog.length; i++) {
        const o = original.lpLog[i];
        const r = restored.lpLog[i];
        for (const k of ['queue', 'queueType', 'gameId', 'remake', 'promoted', 'demoted', 'lpChange', 'capturedAt']) {
          assert.deepEqual(r[k], o[k], `entry ${i} field ${k}`);
        }
        if (o.post && o.post.tier !== 'NONE') {
          assert.equal(r.post.tier, o.post.tier);
          if (o.post.division !== 'NA') assert.equal(r.post.division, o.post.division);
          assert.equal(r.post.leaguePoints, o.post.leaguePoints);
        }
      }
      assert.equal(restored.lastLpDelta.gameId, 711746099);
      assert.equal(restored.lastLpDelta.queue, 'fives');
    });

    await t.test('promoted/demoted without a usable post rank is dropped to a plain entry', () => {
      const e = sanitizeLpEntry({ promoted: true, demoted: true, lpChange: '<b>', capturedAt: 'yesterday' });
      assert.equal(e.promoted, false);
      assert.equal(e.demoted, false);
      assert.equal(e.lpChange, null);
      assert.equal(e.capturedAt, 0);
      assert.equal(e.queue, 'solo');
      assert.equal(sanitizeLpEntry({ queue: '__proto__', lpChange: 5 }), null, 'an unknown queue is dropped, not read as Solo');
      assert.equal(sanitizeLpEntry([1, 2]), null);
      assert.equal(sanitizeLpEntry('x'), null);
    });

    await t.test(
      'an entry with an unknown queue key stays excluded from every total after a restore',
      (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: NOW });
        const account = { lpLog: [{ queue: 'arena', lpChange: 40, capturedAt: NOW - HOUR }] };
        const [restored] = normalizeRestoredAccounts([JSON.parse(JSON.stringify(account))]);
        assert.deepEqual(computeNetLpToday(restored), computeNetLpToday(account));
      }
    );
  });

  function rv(tier, rank, lp) {
    return require('../lib/rank').rankValue({ tier, rank, lp });
  }

  test('sanitizeGoal (restore path)', () => {
    assert.deepEqual(sanitizeGoal({ tier: 'GOLD', rank: 'II', setAt: 5 }), { tier: 'GOLD', rank: 'II', setAt: 5 });
    assert.equal(sanitizeGoal({ tier: 'MASTER', rank: 'II', setAt: 5 }).rank, null, 'apex has no division');
    assert.equal(sanitizeGoal({ tier: 'GOLD', rank: '<b>' }).rank, 'IV');
    assert.equal(sanitizeGoal({ tier: 'GOLD', rank: 'constructor' }).rank, 'IV', 'prototype keys are not divisions');
    assert.equal(typeof sanitizeGoal({ tier: 'GOLD', setAt: 'x' }).setAt, 'number');
    for (const bad of [null, 'GOLD', { tier: 'gold' }, { tier: '<img>' }, { tier: 'constructor' }, [{ tier: 'GOLD' }]]) {
      assert.equal(sanitizeGoal(bad), null, JSON.stringify(bad));
    }
  });

  test('restore drops derived state; ACCOUNTS_GET recomputes Net LP from the restored log', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const dir = makeTempDir();
    const file = path.join(dir, 'b.json');
    fs.writeFileSync(file, JSON.stringify({ accounts: [{
      id: 'r1', riotId: 'R#1', region: 'oce',
      sessionLP: { solo: { wins: '<a href=x>', losses: 0 } },
      todayMatches: { v: 3, date: 'x', matches: [{ matchId: '<b>' }] },
      goal: { tier: 'GOLD', rank: 'I' },
      goalProgress: { lpToGo: '<img src=x>', reached: 'yes' },
      netLpToday: { solo: { total: '<b>', gamesCounted: 1 } },
      lpLog: [{ queue: 'flex', lpChange: 21, capturedAt: NOW - HOUR }, { queue: 'solo', lpChange: -9, capturedAt: NOW - 2 * HOUR }],
      tags: ['flex only', 'FLEX ONLY', '<b>x</b>'],
      inventory: { blueEssence: '<b>' },
      cache: { solo: { tier: '<img>' } },
    }] }));
    dialogQueue.open.push({ canceled: false, filePaths: [file] });
    const res = await invoke(ch.BACKUP_IMPORT, {});
    assert.equal(res.ok, true);
    const [saved] = store.getAccounts();
    assert.equal(saved.sessionLP, null);
    assert.equal(saved.todayMatches, null);
    assert.equal(saved.goalProgress, null);
    assert.equal(saved.cache, null);
    assert.equal('inventory' in saved, false);
    assert.equal('netLpToday' in saved, false, 'the file\'s netLpToday is not trusted');
    assert.deepEqual(saved.goal.tier, 'GOLD');
    assert.deepEqual(saved.tags, ['flex only', '<b>x</b>']);

    const [shown] = invoke(ch.ACCOUNTS_GET);
    assert.equal(shown.netLpToday.flex.total, 21);
    assert.equal(shown.netLpToday.solo.total, -9);
  });

  test('tags survive a full backup -> restore round trip (buildBackupPayload -> normalizeRestoredAccounts)', () => {
    invoke(ch.ACCOUNTS_ADD, { riotId: 'A#1', region: 'oce', tags: ['Duo', 'fresh 30'] });
    const payload = JSON.parse(JSON.stringify(buildBackupPayload(null)));
    const [restored] = normalizeRestoredAccounts(payload.accounts);
    assert.deepEqual(restored.tags, ['Duo', 'fresh 30']);
  });
});
