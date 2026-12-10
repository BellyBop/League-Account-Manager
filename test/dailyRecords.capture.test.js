'use strict';

// recordCapturedGame: a Captured Game goes into the LP Log and that day's
// Daily Record in one step, so the Rank chart and the Today strip have it as
// soon as it's captured (ADR-0001, amended).

const test = require('node:test');
const assert = require('node:assert/strict');
const { installElectronStub } = require('./helpers/stubs');

installElectronStub();
const { recordCapturedGame, readDailyRecords } = require('../lib/dailyRecords');
const { dayKeyOf } = require('../lib/rank');

const snap = (tier, division, leaguePoints, wins) => ({ tier, division, leaguePoints, wins, losses: 10 });

test('a Captured Game is in its day\'s record as soon as it is recorded', () => {
  const account = { id: 'cap1', region: 'oce', cache: { puuid: 'p1' }, lpLog: [] };
  const delta = { queue: 'solo', gameId: 777, remake: false, promoted: false, demoted: false, lpChange: 21, pre: snap('GOLD', 'II', 40, 10), post: snap('GOLD', 'II', 61, 11) };
  const days = recordCapturedGame(account, delta, {}, []);

  const today = dayKeyOf(Date.now());
  assert.equal(account.lpLog.length, 1, 'the LP Log has it');
  assert.equal(account.netLpToday.solo.total, 21);
  assert.ok(today in days, 'the changed day comes back');
  const before = Object.keys(days).find((d) => d !== today);
  assert.deepEqual(days[before].rank.solo, { tier: 'GOLD', division: 'II', lp: 40 }, "the game's rank before it goes on the day before (ADR-0001)");
  const saved = readDailyRecords().records.cap1[today];
  assert.equal(saved.gameRanks.length, 1);
  assert.deepEqual(
    { queue: saved.gameRanks[0].queue, tier: saved.gameRanks[0].tier, division: saved.gameRanks[0].division, lp: saved.gameRanks[0].lp, lpChange: saved.gameRanks[0].lpChange, matchId: saved.gameRanks[0].matchId },
    { queue: 'solo', tier: 'GOLD', division: 'II', lp: 61, lpChange: 21, matchId: 'OC1_777' },
  );
  assert.deepEqual(days[today], saved);
});

test('a remake goes into the LP Log only: it moves no rank', () => {
  const account = { id: 'cap2', region: 'oce', lpLog: [] };
  const delta = { queue: 'solo', remake: true, promoted: false, demoted: false, lpChange: null, pre: snap('GOLD', 'II', 40, 10), post: snap('GOLD', 'II', 40, 10) };
  const days = recordCapturedGame(account, delta, {}, []);
  assert.equal(account.lpLog.length, 1);
  const rec = (readDailyRecords().records.cap2 || {})[dayKeyOf(Date.now())];
  assert.ok(!rec || !(rec.gameRanks || []).length, 'no game rank for a remake');
  assert.deepEqual(Object.keys(days).filter((d) => (days[d].gameRanks || []).length), []);
});
