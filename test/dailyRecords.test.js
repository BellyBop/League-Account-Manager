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
