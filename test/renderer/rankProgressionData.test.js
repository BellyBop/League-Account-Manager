'use strict';

// rankFigures: the per-day rank and LP the Stats tab and a card's Rank
// history show, from the same Rank Progression as the Rank chart and the
// Today strip (src/renderer/rankProgressionData.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const R = loadRenderer();
const plain = (v) => JSON.parse(JSON.stringify(v));
const reading = (tier, division, lp) => ({ tier, division, lp });
const today = R.localDayKey();
const day = (n) => R.addDays(today, -n);
const at = (n, hour) => R.dayDate(day(n)).getTime() + hour * 3600 * 1000;
const setRecords = (records) => R.run(`dailyRecords = ${JSON.stringify({ a1: records })}`);
const figures = (n) => plain(R.rankFigures('a1', 'solo', R.dayRange(day(n - 1), today)));
const points = (r) => R.rankPoints(r);

test('LP gained is correct across a promotion and a demotion', () => {
  setRecords({
    [day(2)]: { queues: {}, rank: { solo: reading('GOLD', 'I', 80) } },
    [day(1)]: { queues: {}, rank: { solo: reading('PLATINUM', 'IV', 15) } }, // promoted: +35
    [day(0)]: { queues: {}, rank: { solo: reading('GOLD', 'I', 75) } }, // demoted: -40 from there
  });
  const f = figures(3);
  assert.deepEqual(f.daily, [0, 35, -40]);
  assert.deepEqual(f.gained, [0, 35, -5]);
  assert.equal(f.lp, -5);
  assert.equal(f.now, points(reading('GOLD', 'I', 75)));
  assert.equal(f.peak, points(reading('PLATINUM', 'IV', 15)));
});

test('LP gained starts on the first day with a rank; a day without one keeps the total', () => {
  setRecords({
    [day(3)]: { queues: {}, rank: { solo: reading('GOLD', 'II', 50) } },
    [day(2)]: { queues: {}, rank: { solo: reading('GOLD', 'II', 70) } },
    [day(0)]: { queues: {}, rank: { solo: reading('GOLD', 'II', 30) } },
  });
  const f = figures(5);
  const v = points(reading('GOLD', 'II', 50));
  assert.deepEqual(f.values, [null, v, v + 20, null, v - 20]);
  assert.deepEqual(f.gained, [null, 0, 20, 20, -20]);
  assert.deepEqual(f.daily, [0, 0, 20, 0, -40]);
  assert.deepEqual(plain(R.rankFigures('a1', 'flex', [today])), { values: [null], daily: [0], gained: [null], lp: null, now: null, peak: null });
});

test('an Account that played no games still has its rank: each day ends on its Saved Rank', () => {
  const g2 = reading('GOLD', 'II', 50);
  setRecords(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((n) => [day(n), { queues: {}, rank: { solo: g2 }, rankAt: at(n, 12) }])));
  const f = figures(7);
  const v = points(g2);
  assert.deepEqual(f.values, [v, v, v, v, v, v, v]);
  assert.deepEqual(f.daily, [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(f.lp, 0);
  assert.equal(f.now, v);
  assert.equal(f.peak, v);
});

test('a game captured after the day\'s refresh counts, so the Stats figures equal the Today strip', () => {
  setRecords({
    [day(1)]: { queues: {}, rank: { solo: reading('GOLD', 'II', 30) }, rankAt: at(1, 20) },
    [day(0)]: {
      queues: {}, rank: { solo: reading('GOLD', 'II', 50) }, rankAt: at(0, 12),
      gameRanks: [{ queue: 'solo', at: at(0, 14), tier: 'GOLD', division: 'II', lp: 70, lpChange: 20 }],
    },
  });
  const f = figures(2);
  assert.equal(f.daily[1], 40, 'Saved Rank +20, then the game captured after it +20');
  assert.equal(f.daily[1], R.dayNetLp('a1', 'solo', today).total);
  assert.equal(f.now, points(reading('GOLD', 'II', 70)), 'the day ends on the game, not the earlier Saved Rank');
});

test('a day looks back only 30 days for the rank before it, like the Today strip', () => {
  setRecords({
    [day(40)]: { queues: {}, rank: { solo: reading('IRON', 'IV', 0) } },
    [day(3)]: { queues: {}, rank: { solo: reading('GOLD', 'I', 80) } },
  });
  const f = figures(30);
  assert.equal(f.daily[26], 0, 'nothing known in the 30 days before: no LP claimed');
  assert.equal(f.daily[26], R.dayNetLp('a1', 'solo', day(3)).total);
});
