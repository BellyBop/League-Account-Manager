'use strict';

// Fixed timezone so day-boundary tests mean the same thing on every machine.
// Australia/Sydney is also where this app's default region (OCE) lives, and
// has a DST transition (2026-10-04 02:00 local) to test against.
process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const rank = require('../lib/rank');

const {
  rankValue, todayKey, isFromToday, queueKeyForQueueType, queueKeyForQueueId,
  RANKED_SOLO_QUEUE_ID, RANKED_FLEX_QUEUE_ID, TODAY_QUEUE_KEYS,
} = rank;

test('rankValue', async (t) => {
  await t.test('orders every tier and division strictly ascending', () => {
    const ladder = [];
    for (const tier of ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND']) {
      for (const div of ['IV', 'III', 'II', 'I']) ladder.push({ tier, rank: div, lp: 0 });
    }
    ladder.push({ tier: 'MASTER', rank: 'I', lp: 0 });
    ladder.push({ tier: 'GRANDMASTER', rank: 'I', lp: 0 });
    ladder.push({ tier: 'CHALLENGER', rank: 'I', lp: 0 });
    const values = ladder.map(rankValue);
    for (let i = 1; i < values.length; i++) {
      assert.ok(values[i] > values[i - 1], `${JSON.stringify(ladder[i])} should outrank ${JSON.stringify(ladder[i - 1])}`);
    }
  });

  await t.test('uses 100 per division and 400 per tier', () => {
    assert.equal(rankValue({ tier: 'IRON', rank: 'IV', lp: 0 }), 0);
    assert.equal(rankValue({ tier: 'IRON', rank: 'I', lp: 50 }), 350);
    assert.equal(rankValue({ tier: 'GOLD', rank: 'II', lp: 42 }), 3 * 400 + 2 * 100 + 42);
  });

  await t.test('apex tiers ignore the division and keep uncapped LP', () => {
    assert.equal(rankValue({ tier: 'MASTER', rank: 'I', lp: 0 }), 7 * 400);
    assert.equal(rankValue({ tier: 'MASTER', rank: 'IV', lp: 0 }), 7 * 400, 'division is irrelevant at apex');
    assert.equal(rankValue({ tier: 'MASTER', rank: 'I', lp: 850 }), 7 * 400 + 850);
    // Known limitation, not a bug: a very high-LP Master sorts above a
    // low-LP Grandmaster on this scale (apex LP is uncapped).
    assert.ok(rankValue({ tier: 'MASTER', rank: 'I', lp: 850 }) > rankValue({ tier: 'GRANDMASTER', rank: 'I', lp: 300 }));
  });

  await t.test('Diamond I 100 LP ties with Master 0 LP (boundary)', () => {
    assert.equal(rankValue({ tier: 'DIAMOND', rank: 'I', lp: 100 }), rankValue({ tier: 'MASTER', rank: 'I', lp: 0 }));
  });

  await t.test('returns null for missing or unknown tiers', () => {
    assert.equal(rankValue(null), null);
    assert.equal(rankValue(undefined), null);
    assert.equal(rankValue({ tier: 'UNRANKED', rank: 'IV', lp: 0 }), null);
    assert.equal(rankValue({ tier: 'gold', rank: 'IV', lp: 0 }), null, 'tier match is case-sensitive (Riot sends upper-case)');
  });

  await t.test('no known division below Master has no place on the scale (as on the Rank chart)', () => {
    assert.equal(rankValue({ tier: 'GOLD', rank: 'V', lp: 10 }), null);
    assert.equal(rankValue({ tier: 'GOLD', rank: undefined, lp: 10 }), null);
    assert.equal(rankValue({ tier: 'MASTER', rank: undefined, lp: 10 }), 7 * 400 + 10, 'apex tiers have no division');
  });
});

test('todayKey / isFromToday', async (t) => {
  await t.test('todayKey is the local calendar date, zero-padded', (t) => {
    // 2026-03-04 23:30 in Sydney is still 2026-03-04 12:30 UTC.
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 2, 4, 12, 30) });
    assert.equal(todayKey(), '2026-03-04');
  });

  await t.test('todayKey rolls over at local midnight, not UTC midnight', (t) => {
    // 2026-03-04 13:30 UTC == 2026-03-05 00:30 Sydney (AEDT, UTC+11).
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 2, 4, 13, 30) });
    assert.equal(todayKey(), '2026-03-05');
  });

  await t.test('isFromToday compares local dates', () => {
    const todayStr = new Date(Date.UTC(2026, 2, 5, 1, 0)).toDateString(); // 12:00 Sydney on the 5th
    assert.equal(isFromToday(Date.UTC(2026, 2, 4, 13, 1), todayStr), true, '00:01 local on the 5th');
    assert.equal(isFromToday(Date.UTC(2026, 2, 4, 12, 59), todayStr), false, '23:59 local on the 4th');
  });

  await t.test('isFromToday treats a falsy timestamp as not-today', () => {
    const todayStr = new Date().toDateString();
    assert.equal(isFromToday(0, todayStr), false);
    assert.equal(isFromToday(null, todayStr), false);
    assert.equal(isFromToday(undefined, todayStr), false);
  });

  await t.test('DST start day (2026-10-04, Sydney) is a single day', () => {
    // 01:30 AEST and 03:30 AEDT are both on 4 Oct even though the clock jumps.
    const before = Date.UTC(2026, 9, 3, 15, 30); // 01:30 +10
    const after = Date.UTC(2026, 9, 3, 16, 30);  // 03:30 +11
    const todayStr = new Date(after).toDateString();
    assert.equal(isFromToday(before, todayStr), true);
    assert.equal(isFromToday(after, todayStr), true);
  });
});

test('queue key mapping', async (t) => {
  await t.test('exposes exactly the three Today queues', () => {
    assert.deepEqual(TODAY_QUEUE_KEYS, ['solo', 'flex', 'fives']);
    assert.equal(RANKED_SOLO_QUEUE_ID, 420);
    assert.equal(RANKED_FLEX_QUEUE_ID, 440);
  });

  await t.test('queueKeyForQueueType maps Solo and Flex', () => {
    assert.equal(queueKeyForQueueType('RANKED_SOLO_5x5'), 'solo');
    assert.equal(queueKeyForQueueType('RANKED_FLEX_SR'), 'flex');
  });

  await t.test('queueKeyForQueueType excludes TFT, legacy Twisted Treeline and empty input', () => {
    for (const q of ['RANKED_TFT', 'RANKED_TFT_TURBO', 'RANKED_TFT_DOUBLE_UP', 'RANKED_TFT_PAIRS', 'RANKED_FLEX_TT', 'RANKED_3x3']) {
      assert.equal(queueKeyForQueueType(q), null, q);
    }
    assert.equal(queueKeyForQueueType(''), null);
    assert.equal(queueKeyForQueueType(null), null);
    assert.equal(queueKeyForQueueType(undefined), null);
  });

  await t.test('queueKeyForQueueType: unknown ranked types are 5s, known non-5s types are not', () => {
    // The 5s inference is still a deny-list (Riot hasn't published the real
    // queueType), but it now excludes the known non-5s ladders and is
    // case-insensitive for Solo/Flex.
    assert.equal(queueKeyForQueueType('RANKED_PREMADE_5x5'), 'fives');
    assert.equal(queueKeyForQueueType('CHERRY'), null, 'Arena');
    assert.equal(queueKeyForQueueType('NONE'), null);
    assert.equal(queueKeyForQueueType('ranked_solo_5x5'), 'solo');
    assert.equal(queueKeyForQueueType('ranked_flex_sr'), 'flex');
  });

  await t.test('queueKeyForQueueId maps 420/440 and learned 5s IDs only', () => {
    assert.equal(queueKeyForQueueId(420, []), 'solo');
    assert.equal(queueKeyForQueueId(440, []), 'flex');
    assert.equal(queueKeyForQueueId(4242, [4242]), 'fives');
    assert.equal(queueKeyForQueueId(4242, []), null);
    assert.equal(queueKeyForQueueId(4242, undefined), null);
    assert.equal(queueKeyForQueueId(450, [4242]), null, 'ARAM');
    assert.equal(queueKeyForQueueId(1700, [4242]), null, 'Arena');
    assert.equal(queueKeyForQueueId(450, [450]), null, 'a known non-5s id is refused even if it was stored');
  });

  await t.test('Solo/Flex win over a (bad) learned list that contains 420/440', () => {
    assert.equal(queueKeyForQueueId(420, [420]), 'solo');
    assert.equal(queueKeyForQueueId(440, [440]), 'flex');
  });

  await t.test('queue ids are matched by strict equality (a string "420" is not Solo)', () => {
    assert.equal(queueKeyForQueueId('420', []), null);
  });
});
