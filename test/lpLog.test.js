'use strict';

process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recordLpDelta, computeNetLpToday } = require('../lib/lpLog');

// 2026-03-05 14:00 Sydney (AEDT, UTC+11) — mid-afternoon, nowhere near midnight.
const NOW = Date.UTC(2026, 2, 5, 3, 0);
const HOUR = 60 * 60 * 1000;
const YESTERDAY_2330 = Date.UTC(2026, 2, 4, 12, 30); // 23:30 local on the 4th
const TODAY_0005 = Date.UTC(2026, 2, 4, 13, 5);      // 00:05 local on the 5th

const rankState = (tier, division, leaguePoints, wins = 10, losses = 10) => ({ tier, division, leaguePoints, wins, losses });
const lp = (change, extra = {}) => ({ remake: false, promoted: false, demoted: false, lpChange: change, ...extra });
const empty = () => ({ total: 0, gamesCounted: 0, promotions: 0, demotions: 0, remakes: 0 });

function useClock(t, now = NOW) {
  t.mock.timers.enable({ apis: ['Date'], now });
}

test('computeNetLpToday', async (t) => {
  await t.test('returns a zeroed bucket per queue for an account with no log', (t) => {
    useClock(t);
    assert.deepEqual(computeNetLpToday({}), { solo: empty(), flex: empty(), fives: empty() });
    assert.deepEqual(computeNetLpToday({ lpLog: 'garbage' }), { solo: empty(), flex: empty(), fives: empty() });
  });

  await t.test('sums per queue', (t) => {
    useClock(t);
    const account = {
      lpLog: [
        { ...lp(20), queue: 'solo', capturedAt: NOW - 3 * HOUR },
        { ...lp(-18), queue: 'solo', capturedAt: NOW - 2 * HOUR },
        { ...lp(25), queue: 'flex', capturedAt: NOW - 2 * HOUR },
        { ...lp(-15), queue: 'fives', capturedAt: NOW - HOUR },
      ],
    };
    const net = computeNetLpToday(account);
    assert.deepEqual(net.solo, { ...empty(), total: 2, gamesCounted: 2 });
    assert.deepEqual(net.flex, { ...empty(), total: 25, gamesCounted: 1 });
    assert.deepEqual(net.fives, { ...empty(), total: -15, gamesCounted: 1 });
  });

  await t.test('legacy entries without a queue count as Solo', (t) => {
    useClock(t);
    const net = computeNetLpToday({ lpLog: [{ ...lp(19), capturedAt: NOW - HOUR }] });
    assert.equal(net.solo.total, 19);
    assert.equal(net.flex.gamesCounted, 0);
  });

  await t.test('entries with an unknown queue are ignored', (t) => {
    useClock(t);
    const net = computeNetLpToday({ lpLog: [{ ...lp(30), queue: 'tft', capturedAt: NOW - HOUR }] });
    assert.deepEqual(net, { solo: empty(), flex: empty(), fives: empty() });
  });

  await t.test('excludes yesterday (local-midnight boundary)', (t) => {
    useClock(t);
    const net = computeNetLpToday({
      lpLog: [
        { ...lp(40), queue: 'solo', capturedAt: YESTERDAY_2330 },
        { ...lp(10), queue: 'solo', capturedAt: TODAY_0005 },
      ],
    });
    assert.equal(net.solo.total, 10);
    assert.equal(net.solo.gamesCounted, 1);
  });

  await t.test('resets once the clock passes midnight, with no new games', (t) => {
    const account = { lpLog: [{ ...lp(20), queue: 'solo', capturedAt: NOW }] };
    useClock(t, NOW);
    assert.equal(computeNetLpToday(account).solo.total, 20);
    t.mock.timers.setTime(NOW + 12 * HOUR); // 02:00 next day
    assert.equal(computeNetLpToday(account).solo.total, 0);
  });

  await t.test('remakes are counted separately and never add LP', (t) => {
    useClock(t);
    const net = computeNetLpToday({
      lpLog: [{ remake: true, lpChange: null, queue: 'flex', capturedAt: NOW, promoted: false, demoted: false }],
    });
    assert.deepEqual(net.flex, { ...empty(), remakes: 1 });
  });

  await t.test('a remake entry that somehow carries a number still adds nothing', (t) => {
    useClock(t);
    const net = computeNetLpToday({ lpLog: [{ remake: true, lpChange: 15, queue: 'solo', capturedAt: NOW }] });
    assert.equal(net.solo.total, 0);
    assert.equal(net.solo.remakes, 1);
  });

  await t.test('promotion across a division uses rankValue carry-over', (t) => {
    useClock(t);
    // Gold II 90 -> Gold I 12 is +22 on the normalized scale.
    const net = computeNetLpToday({
      lpLog: [{
        queue: 'solo', remake: false, promoted: true, demoted: false, lpChange: null,
        pre: rankState('GOLD', 'II', 90), post: rankState('GOLD', 'I', 12, 11, 10), capturedAt: NOW,
      }],
    });
    assert.deepEqual(net.solo, { ...empty(), total: 22, gamesCounted: 1, promotions: 1 });
  });

  await t.test('promotion across a tier (Gold I -> Platinum IV)', (t) => {
    useClock(t);
    const net = computeNetLpToday({
      lpLog: [{
        queue: 'solo', remake: false, promoted: true, demoted: false, lpChange: null,
        pre: rankState('GOLD', 'I', 85), post: rankState('PLATINUM', 'IV', 5), capturedAt: NOW,
      }],
    });
    assert.equal(net.solo.total, 20);
  });

  await t.test('demotion is negative and counted', (t) => {
    useClock(t);
    const net = computeNetLpToday({
      lpLog: [{
        queue: 'flex', remake: false, promoted: false, demoted: true, lpChange: null,
        pre: rankState('EMERALD', 'IV', 0), post: rankState('PLATINUM', 'I', 75), capturedAt: NOW,
      }],
    });
    assert.deepEqual(net.flex, { ...empty(), total: -25, gamesCounted: 1, demotions: 1 });
  });

  await t.test('promotion into Master (apex) still diffs', (t) => {
    useClock(t);
    const net = computeNetLpToday({
      lpLog: [{
        queue: 'solo', lpChange: null, promoted: true,
        pre: rankState('DIAMOND', 'I', 90), post: rankState('MASTER', 'I', 15), capturedAt: NOW,
      }],
    });
    assert.equal(net.solo.total, 25);
  });

  await t.test('an entry with no lpChange and no usable pre/post is flagged but not counted', (t) => {
    useClock(t);
    const net = computeNetLpToday({
      lpLog: [{ queue: 'solo', lpChange: null, promoted: true, pre: null, post: rankState('GOLD', 'I', 1), capturedAt: NOW }],
    });
    assert.deepEqual(net.solo, { ...empty(), promotions: 1 });
  });

  await t.test('an unknown tier in pre/post is not counted', (t) => {
    useClock(t);
    const net = computeNetLpToday({
      lpLog: [{ queue: 'solo', lpChange: null, pre: rankState('UNRANKED', 'IV', 0), post: rankState('IRON', 'IV', 20), capturedAt: NOW }],
    });
    assert.equal(net.solo.gamesCounted, 0);
  });

  await t.test('lpChange of 0 counts as a played game', (t) => {
    useClock(t);
    const net = computeNetLpToday({ lpLog: [{ ...lp(0), queue: 'solo', capturedAt: NOW }] });
    assert.equal(net.solo.gamesCounted, 1);
    assert.equal(net.solo.total, 0);
  });
});

test('recordLpDelta', async (t) => {
  await t.test('appends, stamps capturedAt, sets lastLpDelta and recomputes netLpToday', (t) => {
    useClock(t);
    const account = {};
    const result = recordLpDelta(account, { ...lp(21), queue: 'flex', gameId: 123 });
    assert.equal(account.lpLog.length, 1);
    assert.equal(account.lpLog[0].capturedAt, NOW);
    assert.equal(account.lastLpDelta, account.lpLog[0]);
    assert.equal(result, account.netLpToday);
    assert.equal(result.flex.total, 21);
    assert.equal(result.solo.total, 0);
  });

  await t.test('does not mutate the delta it was given', (t) => {
    useClock(t);
    const delta = { ...lp(5), queue: 'solo' };
    recordLpDelta({}, delta);
    assert.equal('capturedAt' in delta, false);
  });

  await t.test('caps the log at 40 entries, dropping the oldest', (t) => {
    useClock(t);
    const account = {};
    for (let i = 0; i < 45; i++) recordLpDelta(account, { ...lp(1), queue: 'solo', gameId: i });
    assert.equal(account.lpLog.length, 40);
    assert.equal(account.lpLog[0].gameId, 5);
    assert.equal(account.lpLog[39].gameId, 44);
    assert.equal(account.netLpToday.solo.total, 40, 'only the retained entries are summed');
  });

  await t.test('replaces a non-array lpLog instead of throwing', (t) => {
    useClock(t);
    const account = { lpLog: { not: 'an array' } };
    recordLpDelta(account, { ...lp(3), queue: 'solo' });
    assert.equal(account.lpLog.length, 1);
  });

  await t.test('yesterday\'s entries survive in the log but drop out of the total', (t) => {
    useClock(t);
    const account = { lpLog: [{ ...lp(50), queue: 'solo', capturedAt: YESTERDAY_2330 }] };
    recordLpDelta(account, { ...lp(-10), queue: 'solo' });
    assert.equal(account.lpLog.length, 2);
    assert.equal(account.netLpToday.solo.total, -10);
  });

  await t.test('capturedAt is capture time, so a game ending 23:59 but captured 00:00:05 counts for the new day (documented behaviour)', (t) => {
    useClock(t, TODAY_0005);
    const account = {};
    recordLpDelta(account, { ...lp(20), queue: 'solo' });
    assert.equal(account.netLpToday.solo.total, 20);
  });
});
