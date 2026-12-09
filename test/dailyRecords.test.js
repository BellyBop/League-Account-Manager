'use strict';

// Daily Records (GLOSSARY.md, docs/adr/0001-stats-from-daily-records.md):
// the pure building blocks in lib/dailyRecords.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { installElectronStub } = require('./helpers/stubs');

installElectronStub();
const { foldGame, buildDayRecord } = require('../lib/dailyRecords');

const game = (queueId, { win = true, remake = false, durationSec = 1800 } = {}) => ({ queueId, win, remake, durationSec });

test('folding games into a day', async (t) => {
  await t.test('wins, losses and seconds add up per Queue', () => {
    const queues = {};
    foldGame(queues, game(420, { win: true, durationSec: 1500 }));
    foldGame(queues, game(420, { win: false, durationSec: 2000 }));
    foldGame(queues, game(450, { win: true, durationSec: 1200 }));
    assert.deepEqual(queues, {
      solo: { games: 2, wins: 1, losses: 1, seconds: 3500 },
      q450: { games: 1, wins: 1, losses: 0, seconds: 1200 },
    });
  });

  await t.test('a remake counts in games and time but not in W/L', () => {
    const queues = {};
    foldGame(queues, game(440, { win: false, remake: true, durationSec: 210 }));
    assert.deepEqual(queues, { flex: { games: 1, wins: 0, losses: 0, seconds: 210 } });
  });

  await t.test('Ranked 5s uses its learned queue id; an unusable queue id is Other', () => {
    const queues = {};
    foldGame(queues, game(6200), [6200]);
    foldGame(queues, game(undefined));
    foldGame(queues, game(-3));
    assert.deepEqual(Object.keys(queues).sort(), ['fives', 'other']);
    assert.equal(queues.other.games, 2);
  });

  await t.test('a missing or bad duration adds no time', () => {
    const queues = {};
    foldGame(queues, game(420, { durationSec: NaN }));
    foldGame(queues, game(420, { durationSec: -5 }));
    assert.equal(queues.solo.seconds, 0);
    assert.equal(queues.solo.games, 2);
  });
});

test('building a day record', async (t) => {
  await t.test('rank comes from the league entries; an unranked queue is null, never 0', () => {
    const record = buildDayRecord({
      games: [game(420)],
      solo: { tier: 'GOLD', rank: 'II', lp: 57, wins: 10, losses: 9 },
      flex: null,
    });
    assert.deepEqual(record.rank, { solo: { tier: 'GOLD', division: 'II', lp: 57 }, flex: null, fives: null });
    assert.deepEqual(record.queues.solo, { games: 1, wins: 1, losses: 0, seconds: 1800 });
  });

  await t.test('Ranked 5s has LP, so its rank is kept too', () => {
    const record = buildDayRecord({ games: [], fives: { tier: 'EMERALD', rank: 'III', lp: 8 } });
    assert.deepEqual(record.rank, { solo: null, flex: null, fives: { tier: 'EMERALD', division: 'III', lp: 8 } });
  });

  await t.test('apex tiers have no division; an unknown tier is no reading', () => {
    const record = buildDayRecord({ games: [], solo: { tier: 'MASTER', rank: 'I', lp: 120 }, flex: { tier: 'WOOD', rank: 'I', lp: 1 } });
    assert.deepEqual(record.rank, { solo: { tier: 'MASTER', division: null, lp: 120 }, flex: null, fives: null });
    assert.deepEqual(record.queues, {});
  });
});

// Rank readings from the per-game LP log, so the first tracked day's games
// count as LP gained (ranksFromLpLog, fillRanksFromLpLogs).
test('rank readings from the LP log', async (t) => {
  const { ranksFromLpLog, fillRanksFromLpLogs, readDailyRecords, writeDayRecord } = require('../lib/dailyRecords');
  const at = (day, hour) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, hour).getTime(); };
  const snap = (tier, division, leaguePoints) => ({ tier, division, leaguePoints, wins: 1, losses: 1 });
  const entry = (queue, day, hour, pre, post) => ({ queue, capturedAt: at(day, hour), pre, post });
  const d4 = (lp) => ({ tier: 'DIAMOND', division: 'IV', lp });

  await t.test("a day's close is its last game's after; the day before gets the first game's before", () => {
    const out = ranksFromLpLog([
      entry('flex', '2026-12-09', 20, snap('DIAMOND', 'IV', 24), snap('DIAMOND', 'IV', 45)),
      entry('flex', '2026-12-09', 18, snap('DIAMOND', 'IV', 0), snap('DIAMOND', 'IV', 24)),
    ]);
    assert.deepEqual(out, { '2026-12-09': { flex: d4(45) }, '2026-12-08': { flex: d4(0) } });
  });

  await t.test("a logged close on the day before wins over the next day's before", () => {
    const out = ranksFromLpLog([
      entry('solo', '2026-12-08', 20, snap('GOLD', 'II', 10), snap('GOLD', 'II', 30)),
      entry('solo', '2026-12-09', 20, snap('GOLD', 'II', 28), snap('GOLD', 'II', 50)),
    ]);
    assert.equal(out['2026-12-08'].solo.lp, 30);
    assert.equal(out['2026-12-07'].solo.lp, 10);
  });

  await t.test('no queue means Solo/Duo; apex tiers have no division; bad entries are skipped', () => {
    const out = ranksFromLpLog([
      { capturedAt: at('2026-12-09', 12), pre: null, post: snap('MASTER', 'NA', 83) },
      { queue: 'aram', capturedAt: at('2026-12-09', 13), post: snap('GOLD', 'I', 1) },
      { queue: 'flex', capturedAt: 0, post: snap('GOLD', 'I', 1) },
      { queue: 'flex', capturedAt: at('2026-12-09', 14), post: snap('WOOD', 'I', 1) },
      null,
    ]);
    assert.deepEqual(out, { '2026-12-09': { solo: { tier: 'MASTER', division: null, lp: 83 } } });
    assert.deepEqual(ranksFromLpLog(undefined), {});
  });

  await t.test("a day whose first game has no before gives the day before nothing, not a later game's mid-day rank", () => {
    const out = ranksFromLpLog([
      entry('flex', '2026-12-09', 10, null, snap('GOLD', 'IV', 0)),
      entry('flex', '2026-12-09', 12, snap('GOLD', 'IV', 0), snap('GOLD', 'IV', 20)),
    ]);
    assert.deepEqual(out, { '2026-12-09': { flex: { tier: 'GOLD', division: 'IV', lp: 20 } } });
  });

  await t.test("a full log's oldest day may have lost its first games: no before from it", () => {
    const { MAX_LOG_ENTRIES } = require('../lib/lpLog');
    const log = [];
    for (let i = 0; i < MAX_LOG_ENTRIES; i++) {
      const day = i < 2 ? '2026-12-01' : '2026-12-05';
      log.push({ queue: 'solo', capturedAt: at(day, 1) + i * 60000, pre: snap('GOLD', 'II', i), post: snap('GOLD', 'II', i + 1) });
    }
    const out = ranksFromLpLog(log);
    assert.equal(out['2026-11-30'], undefined);
    assert.equal(out['2026-12-04'].solo.lp, 2);
    assert.equal(out['2026-12-01'].solo.lp, 2);
    assert.equal(ranksFromLpLog(log.slice(1))['2026-11-30'].solo.lp, 1, 'a log with room to spare keeps it');
  });

  await t.test('fills only days and Queues with no reading, and reports what changed', () => {
    writeDayRecord('acct', '2026-12-09', { queues: { flex: { games: 1, wins: 1, losses: 0, seconds: 1721 } }, rank: { solo: null, flex: d4(24), fives: null } });
    const lpLog = [entry('flex', '2026-12-09', 18, snap('DIAMOND', 'IV', 0), snap('DIAMOND', 'IV', 20))];
    const changed = fillRanksFromLpLogs([{ id: 'acct', lpLog }]);
    assert.deepEqual(changed, { acct: { '2026-12-08': { queues: {}, rank: { solo: null, flex: d4(0), fives: null } } } });
    const days = readDailyRecords().records.acct;
    assert.deepEqual(days['2026-12-09'].rank.flex, d4(24), "a refresh's reading is never replaced");
    assert.equal(days['2026-12-09'].queues.flex.games, 1);
    assert.deepEqual(fillRanksFromLpLogs([{ id: 'acct', lpLog }]), {}, 'a second run changes nothing');
  });
});
