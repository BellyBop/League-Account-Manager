'use strict';

// The Account list (src/renderer/accountList.js): the toolbar sort.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');
const { rankValue } = require('../../lib/rank');

const R = loadRenderer();

const acct = (cache, extra = {}) => ({ id: Math.random().toString(36), accountType: 'Main', cache, ...extra });

const rk = (tier, rank, lp) => ({ tier, rank, lp, wins: 1, losses: 1 });

test('rankSortValue (renderer copy) agrees with lib/rank.js rankValue for every tier/division', () => {
  for (const tier of ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER']) {
    for (const div of ['IV', 'III', 'II', 'I']) {
      const r = rk(tier, div, 37);
      assert.equal(R.rankSortValue(acct({ solo: r })), rankValue(r), `${tier} ${div}`);
    }
  }
  assert.equal(R.rankSortValue(acct(null)), -1);
  assert.equal(R.rankSortValue(acct({ solo: rk('UNRANKED', 'I', 0) })), -1);
  assert.equal(R.rankSortValue(acct({ flex: rk('GOLD', 'I', 0) }), 'flex'), rankValue(rk('GOLD', 'I', 0)));
});

test('compareBySort: per-queue rank sorts put unranked last in High->Low', () => {
  const gold = acct({ fives: rk('GOLD', 'I', 0) });
  const iron = acct({ fives: rk('IRON', 'IV', 0) });
  const none = acct({ fives: null });
  R.run("sortBy = 'fives-desc'");
  assert.deepEqual([none, iron, gold].sort(R.compareBySort), [gold, iron, none]);
  R.run("sortBy = 'fives-asc'");
  assert.deepEqual([gold, none, iron].sort(R.compareBySort), [none, iron, gold]);
  R.run("sortBy = ''");
  assert.equal(R.compareBySort(gold, iron), 0);
});
