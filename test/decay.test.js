'use strict';

// Decay (GLOSSARY.md): the pure rules behind a card's Decay state and the
// optional notification. Local days are Sydney days here.

process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const { daysLeft, decayState, sanitizeDecay, takeDecayNotifications } = require('../lib/decay');

// 2026-03-05 10:00 Sydney (AEDT, UTC+11).
const at = (day, hour = 10, minute = 0) => new Date(2026, 2, day, hour, minute).getTime();

test('days left counts down by whole local days since the reading', () => {
  const reading = { daysUntilDecay: 12, readAt: at(5, 23) };
  assert.equal(daysLeft(reading, at(5, 23, 30)), 12, 'same evening');
  assert.equal(daysLeft(reading, at(6, 0)), 11, 'just past local midnight is a new day');
  assert.equal(daysLeft(reading, at(10, 9)), 7);
});

test('days left counts local days across a DST change', () => {
  // Sydney leaves daylight saving at 03:00 on Sunday 2026-04-05: a 25-hour day.
  const april = (day, hour) => new Date(2026, 3, day, hour).getTime();
  const reading = { daysUntilDecay: 10, readAt: april(4, 23) };
  assert.equal(daysLeft(reading, april(5, 23)), 9, 'the 25-hour day is one day');
  assert.equal(daysLeft(reading, april(6, 0)), 8);
  // And entering it, 03:00 on Sunday 2026-10-04: a 23-hour day.
  const october = (day, hour) => new Date(2026, 9, day, hour).getTime();
  assert.equal(daysLeft({ daysUntilDecay: 10, readAt: october(3, 23) }, october(5, 0)), 8);
});

test('days left never goes below 0', () => {
  assert.equal(daysLeft({ daysUntilDecay: 2, readAt: at(5) }, at(20)), 0);
});

// An Account as stored: Riot API ranks and recent games in `cache`, the
// League Client reading in `decay`.
const account = ({ tier = 'DIAMOND', inactive = false, games = [], todayMatches = null, decay = null } = {}) => ({
  id: 'a',
  cache: { solo: tier ? { tier, rank: 'III', lp: 7, inactive } : null, games },
  todayMatches,
  decay,
});
const soloGame = (endedAt, extra = {}) => ({ matchId: `OC1_${endedAt}`, queueId: 420, remake: false, gameEndTimestamp: endedAt, ...extra });

test('a Diamond+ Account with a reading counts down', () => {
  const decay = { daysUntilDecay: 12, readAt: at(5), lastSoloGameAt: at(4) };
  for (const tier of ['DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER']) {
    assert.deepEqual(decayState(account({ tier, decay, games: [soloGame(at(4))] }), at(8)), { kind: 'countdown', daysLeft: 9 }, tier);
  }
});

test('below Diamond, or unranked in Solo/Duo, there is no Decay state', () => {
  const decay = { daysUntilDecay: 3, readAt: at(5), lastSoloGameAt: null };
  assert.equal(decayState(account({ tier: 'EMERALD', decay, inactive: true }), at(5)), null);
  assert.equal(decayState(account({ tier: null, decay }), at(5)), null);
  assert.equal(decayState({ id: 'a', cache: null, decay }, at(5)), null, 'never refreshed');
});

test('with no reading, Riot\'s inactive flag decides: Decaying, or nothing', () => {
  assert.deepEqual(decayState(account({ inactive: true }), at(5)), { kind: 'decaying' });
  assert.equal(decayState(account({ inactive: false }), at(5)), null);
  const noFlag = account();
  delete noFlag.cache.solo.inactive; // cached before the flag was kept
  assert.equal(decayState(noFlag, at(5)), null);
});

test('inactive is only the fallback: a stored reading wins over it', () => {
  const decay = { daysUntilDecay: 10, readAt: at(5), lastSoloGameAt: null };
  assert.deepEqual(decayState(account({ inactive: true, decay }), at(6)), { kind: 'countdown', daysLeft: 9 });
});

test('a countdown that has run out is never left at "starts today"', async (t) => {
  const decay = { daysUntilDecay: 2, readAt: at(5), lastSoloGameAt: null };
  await t.test('on its last day it still says 0', () => {
    assert.deepEqual(decayState(account({ decay }), at(7)), { kind: 'countdown', daysLeft: 0 });
  });
  await t.test('past it, Riot\'s inactive flag decides again: Decaying', () => {
    assert.deepEqual(decayState(account({ decay, inactive: true }), at(8)), { kind: 'decaying' });
  });
  await t.test('past it, with Riot not saying inactive: sign in to read it again', () => {
    assert.deepEqual(decayState(account({ decay, inactive: false }), at(8)), { kind: 'stale', reason: 'expired' });
    assert.deepEqual(decayState(account({ decay, inactive: false }), at(30)), { kind: 'stale', reason: 'expired' });
  });
  await t.test('and it is not notified about', () => {
    assert.deepEqual(takeDecayNotifications([account({ decay })], at(8), new Map()), []);
  });
});

test('a Solo/Duo game ending after lastSoloGameAt makes the reading stale', async (t) => {
  const decay = { daysUntilDecay: 5, readAt: at(5, 12), lastSoloGameAt: at(4) };

  await t.test('from the last games on the card', () => {
    const games = [soloGame(at(6, 20)), soloGame(at(4))];
    assert.deepEqual(decayState(account({ decay, games }), at(7)), { kind: 'stale' });
  });

  await t.test('from today\'s scanned games', () => {
    const todayMatches = { date: '2026-03-07', matches: [{ matchId: 'OC1_9', queueId: 420, win: true, gameEndTimestamp: at(7, 9) }] };
    assert.deepEqual(decayState(account({ decay, games: [soloGame(at(4))], todayMatches }), at(7)), { kind: 'stale' });
  });

  await t.test('even one that ended before readAt (match history caught up after the reading)', () => {
    const games = [soloGame(at(5, 11)), soloGame(at(4))];
    assert.deepEqual(decayState(account({ decay, games }), at(7)), { kind: 'stale' });
  });

  await t.test('but not the game the reading knew about', () => {
    assert.deepEqual(decayState(account({ decay, games: [soloGame(at(4))] }), at(7)), { kind: 'countdown', daysLeft: 3 });
  });

  await t.test('with no game known at the reading, any Solo/Duo game', () => {
    const none = { ...decay, lastSoloGameAt: null };
    assert.deepEqual(decayState(account({ decay: none, games: [soloGame(at(3))] }), at(7)), { kind: 'stale' });
    assert.deepEqual(decayState(account({ decay: none }), at(7)), { kind: 'countdown', daysLeft: 3 });
  });

  await t.test('and not another Queue, or a remake', () => {
    const games = [soloGame(at(6), { queueId: 440 }), soloGame(at(6, 11), { remake: true }), soloGame(at(4))];
    assert.deepEqual(decayState(account({ decay, games }), at(7)), { kind: 'countdown', daysLeft: 3 });
  });
});

test('a backup\'s reading is rebuilt from finite numbers only', () => {
  assert.deepEqual(sanitizeDecay({ daysUntilDecay: 12, readAt: at(5), lastSoloGameAt: at(4), extra: '<b>' }),
    { daysUntilDecay: 12, readAt: at(5), lastSoloGameAt: at(4) });
  assert.deepEqual(sanitizeDecay({ daysUntilDecay: 12, readAt: at(5), lastSoloGameAt: 'yesterday' }),
    { daysUntilDecay: 12, readAt: at(5), lastSoloGameAt: null }, 'an unknown last game is null');
  for (const bad of [null, 'x', [], { daysUntilDecay: '12', readAt: at(5) }, { daysUntilDecay: Infinity, readAt: at(5) },
    { daysUntilDecay: -1, readAt: at(5) }, { daysUntilDecay: 12, readAt: NaN }, { daysUntilDecay: 12 }]) {
    assert.equal(sanitizeDecay(bad), undefined, JSON.stringify(bad));
  }
});

test('notifications: 3 or fewer days left, at most once per Account per local day', () => {
  const reading = (daysUntilDecay) => ({ daysUntilDecay, readAt: at(5), lastSoloGameAt: null });
  const accounts = [
    { ...account({ decay: reading(3) }), id: 'three', riotId: 'Three#1' },
    { ...account({ decay: reading(4) }), id: 'four', riotId: 'Four#1' },
    { ...account({ decay: reading(0) }), id: 'zero', riotId: 'Zero#1' },
    { ...account({ tier: 'EMERALD', decay: reading(1) }), id: 'emerald', riotId: 'Em#1' },
    { ...account({ inactive: true }), id: 'inactive', riotId: 'In#1' },
    { ...account({ decay: reading(1), games: [soloGame(at(5, 20))] }), id: 'stale', riotId: 'St#1' },
  ];
  const notifiedOn = new Map();
  const ids = (list) => list.map((n) => `${n.account.id}:${n.daysLeft}`);

  assert.deepEqual(ids(takeDecayNotifications(accounts, at(5, 11), notifiedOn)), ['three:3', 'zero:0']);
  assert.deepEqual(ids(takeDecayNotifications(accounts, at(5, 23), notifiedOn)), [], 'already told today');
  assert.deepEqual(ids(takeDecayNotifications(accounts, at(6, 8), notifiedOn)), ['three:2', 'four:3'], 'a new local day (zero has run out: no more "starts today")');
});
