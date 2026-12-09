'use strict';

// Pure Stats helpers (src/renderer/statsData.js and dailyData.js): Period
// windows, "Only main", "Rank tracked since", Queue grouping, daily net LP.

process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const R = loadRenderer();
const plain = (v) => JSON.parse(JSON.stringify(v));
const reading = (tier, division, lp) => ({ tier, division, lp });
const setRecords = (records) => R.run(`dailyRecords = ${JSON.stringify(records)}; queueNames = ${JSON.stringify({ solo: 'Solo/Duo', flex: 'Flex', fives: 'Ranked 5s', q450: 'ARAM', q830: 'Co-op vs AI', q840: 'Co-op vs AI' })}`);

test('Period windows', async (t) => {
  await t.test('7 and 30 days end today and include it', () => {
    const d7 = R.periodDays('7d', '2026-03-05', []);
    assert.equal(d7.length, 7);
    assert.equal(d7[0], '2026-02-27');
    assert.equal(d7[6], '2026-03-05');
    const d30 = R.periodDays('30d', '2026-03-05', []);
    assert.equal(d30.length, 30);
    assert.equal(d30[0], '2026-02-04');
  });

  await t.test('Season starts on the current ranked season\'s first day', () => {
    assert.equal(R.periodDays('season', '2026-03-05', [])[0], '2026-01-08');
    assert.equal(R.periodDays('season', '2026-01-07', [])[0], '2025-01-09', 'the day before a new season is still the old one');
    assert.equal(R.seasonStart('2026-12-08'), '2026-01-08');
  });

  await t.test('Lifetime starts at the earliest record of the given Accounts', () => {
    setRecords({ a: { '2025-11-02': {}, '2026-03-01': {} }, b: { '2024-06-30': {} } });
    assert.equal(R.periodDays('all', '2026-03-05', ['a'])[0], '2025-11-02');
    assert.equal(R.periodDays('all', '2026-03-05', ['a', 'b'])[0], '2024-06-30');
    assert.deepEqual(plain(R.periodDays('all', '2026-03-05', ['nobody'])), ['2026-03-05']);
  });

  await t.test('days are local calendar days across a DST change', () => {
    // Australia/Sydney leaves DST on the first Sunday of April.
    const days = R.dayRange('2026-04-03', '2026-04-07');
    assert.deepEqual(plain(days), ['2026-04-03', '2026-04-04', '2026-04-05', '2026-04-06', '2026-04-07']);
  });
});

test('"Only main" selects the Accounts whose Account Type is Main', () => {
  const ids = R.onlyMainIds([
    { id: 'a', accountType: 'Main' }, { id: 'b', accountType: 'Smurf' }, { id: 'c', accountType: ' main ' }, { id: 'd' },
  ]);
  assert.deepEqual(plain(ids), ['a', 'c']);
});

test('"Rank tracked since" is the earliest day with any rank among the given Accounts', () => {
  setRecords({
    a: { '2026-03-01': { queues: {}, rank: { solo: null, flex: null } }, '2026-03-03': { queues: {}, rank: { solo: reading('GOLD', 'I', 1), flex: null } } },
    b: { '2026-03-02': { queues: {}, rank: { solo: null, flex: reading('IRON', 'IV', 0) } } },
  });
  assert.equal(R.rankTrackedSince(['a']), '2026-03-03');
  assert.equal(R.rankTrackedSince(['a', 'b']), '2026-03-02');
  assert.equal(R.rankTrackedSince([]), null);
});

test('"Rank tracked since" for one Queue counts only readings for that Queue', () => {
  setRecords({
    a: {
      '2026-03-01': { queues: {}, rank: { solo: reading('GOLD', 'I', 1), flex: null } },
      '2026-03-04': { queues: {}, rank: { solo: null, flex: reading('IRON', 'IV', 0) } },
    },
  });
  assert.equal(R.rankTrackedSince(['a'], 'flex'), '2026-03-04');
  assert.equal(R.rankTrackedSince(['a'], 'solo'), '2026-03-01');
  assert.equal(R.rankTrackedSince(['a']), '2026-03-01');
});

test('Queues: grouped by name, ranked first, with hours and games for the Period', () => {
  setRecords({
    a: {
      '2026-03-04': { queues: { solo: { games: 2, wins: 1, losses: 1, seconds: 3600 }, q830: { games: 1, wins: 1, losses: 0, seconds: 900 }, q999999: { games: 1, wins: 0, losses: 1, seconds: 600 } } },
      '2026-03-05': { queues: { q840: { games: 2, wins: 2, losses: 0, seconds: 1800 }, q450: { games: 3, wins: 1, losses: 2, seconds: 3600 }, q6200: { games: 1, wins: 1, losses: 0, seconds: 2000 } } },
    },
  });
  R.run('settings.fivesQueueIds = [6200]');
  const queues = plain(R.statsQueues(['a'], ['2026-03-04', '2026-03-05']));
  assert.deepEqual(queues.map((q) => [q.id, q.name, q.games, q.seconds]), [
    ['solo', 'Solo/Duo', 2, 3600],
    ['flex', 'Flex', 0, 0],
    ['fives', 'Ranked 5s', 1, 2000],
    ['name:ARAM', 'ARAM', 3, 3600],
    ['name:Co-op vs AI', 'Co-op vs AI', 3, 2700],
    ['name:Other', 'Other', 1, 600],
  ]);
  assert.equal(queues[0].ranked, true);
  assert.equal(queues[3].ranked, false);
  const coop = R.queueMatcher('name:Co-op vs AI');
  assert.equal(coop('q830') && coop('q840') && !coop('q450'), true);
  assert.equal(R.queueMatcher('all')('q999999'), true);
  assert.equal(R.queueMatcher('name:Other')('q999999'), true);
  R.run('settings.fivesQueueIds = []');
});

test('daily net LP: each reading minus the one before it, on the day of the reading', () => {
  const days = ['d1', 'd2', 'd3', 'd4'];
  const points = [1200, null, 1250, 1230];
  assert.deepEqual(plain(R.dailyNetLp(points)), [0, 0, 50, -20]);
  assert.equal(days.length, 4);
});
