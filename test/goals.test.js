'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setAccountGoal, clearAccountGoal, computeGoalProgress } = require('../lib/goals');

const solo = (tier, rank, lp) => ({ solo: { tier, rank, lp, wins: 1, losses: 1 } });

test('setAccountGoal defaults the division to IV and drops it for apex tiers', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const a = {};
  assert.deepEqual(setAccountGoal(a, 'DIAMOND'), { tier: 'DIAMOND', rank: 'IV', setAt: 1000 });
  assert.deepEqual(setAccountGoal(a, 'EMERALD', 'II'), { tier: 'EMERALD', rank: 'II', setAt: 1000 });
  assert.deepEqual(setAccountGoal(a, 'MASTER', 'II'), { tier: 'MASTER', rank: null, setAt: 1000 });
  assert.equal(a.goal.tier, 'MASTER');
});

test('clearAccountGoal clears goal and progress', () => {
  const a = { goal: { tier: 'GOLD' }, goalProgress: { lpToGo: 5 } };
  clearAccountGoal(a);
  assert.equal(a.goal, null);
  assert.equal(a.goalProgress, null);
});

test('computeGoalProgress', async (t) => {
  await t.test('no goal -> null', () => {
    const a = { goalProgress: { stale: true } };
    assert.equal(computeGoalProgress(a, solo('GOLD', 'I', 0)), null);
    assert.equal(a.goalProgress, null);
  });

  await t.test('LP to go within the same tier', () => {
    const a = { goal: { tier: 'GOLD', rank: 'I' } };
    assert.deepEqual(computeGoalProgress(a, solo('GOLD', 'III', 40)), { tier: 'GOLD', rank: 'I', lpToGo: 160, reached: false });
  });

  await t.test('LP to go across tiers', () => {
    const a = { goal: { tier: 'EMERALD', rank: 'IV' } };
    assert.equal(computeGoalProgress(a, solo('PLATINUM', 'I', 75)).lpToGo, 25);
  });

  await t.test('reached exactly and beyond', () => {
    const a = { goal: { tier: 'GOLD', rank: 'IV' } };
    assert.deepEqual(computeGoalProgress(a, solo('GOLD', 'IV', 0)), { tier: 'GOLD', rank: 'IV', lpToGo: 0, reached: true });
    assert.equal(computeGoalProgress(a, solo('DIAMOND', 'I', 99)).reached, true);
    assert.equal(computeGoalProgress(a, solo('DIAMOND', 'I', 99)).lpToGo, 0);
  });

  await t.test('apex goal', () => {
    const a = { goal: { tier: 'MASTER', rank: null } };
    assert.equal(computeGoalProgress(a, solo('DIAMOND', 'II', 50)).lpToGo, 150);
    assert.equal(computeGoalProgress(a, solo('MASTER', 'I', 0)).reached, true);
  });

  await t.test('unranked (no solo entry) -> lpToGo null, not reached', () => {
    const a = { goal: { tier: 'GOLD', rank: 'IV' } };
    assert.deepEqual(computeGoalProgress(a, { solo: null }), { tier: 'GOLD', rank: 'IV', lpToGo: null, reached: false });
    assert.equal(computeGoalProgress(a, null).lpToGo, null);
  });

  await t.test('goal is Solo/Duo only — a high Flex rank does not count', () => {
    const a = { goal: { tier: 'GOLD', rank: 'IV' } };
    assert.equal(computeGoalProgress(a, { solo: null, flex: { tier: 'DIAMOND', rank: 'I', lp: 0 } }).reached, false);
  });
});
