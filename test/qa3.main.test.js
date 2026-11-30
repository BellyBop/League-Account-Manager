'use strict';

// Third QA pass (main-process side): the N2 restore hardening
// (sanitizeLpEntry / sanitizeGoal / derived state dropped), N10 store
// filtering, N11 setGoal validation, N4 zoom snapping and tags in backups.
// Same harness as the qa2 files: stubbed electron, temp userData, no network.

process.env.TZ = 'Australia/Sydney';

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
    const e = sanitizeLpEntry({ promoted: true, demoted: true, lpChange: '<b>', capturedAt: 'yesterday', queue: '__proto__' });
    assert.equal(e.promoted, false);
    assert.equal(e.demoted, false);
    assert.equal(e.lpChange, null);
    assert.equal(e.capturedAt, 0);
    assert.equal(e.queue, 'solo');
    assert.equal(sanitizeLpEntry([1, 2]), null);
    assert.equal(sanitizeLpEntry('x'), null);
  });

  await t.test(
    'an entry with an unknown queue key stays excluded from every total after a restore',
    { todo: 'BUG (Info): sanitizeLpEntry maps an unknown/future queue key to "solo", but computeNetLpToday ignores unknown queues — such an entry starts counting toward Solo/Duo after a round trip (cannot happen with today\'s LCU capture, which only records solo/flex/fives)' },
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

test('accounts:set-goal validation (N11)', async (t) => {
  const add = () => invoke(ch.ACCOUNTS_ADD, { riotId: 'A#1', region: 'oce' })[0];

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
