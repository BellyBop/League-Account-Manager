'use strict';

// The main process (CommonJS, lib/rank.js) and the renderer (ES modules,
// src/renderer/charts.js and dailyData.js) can't load one shared file, so each
// has its own copy of the rank scale and the local day key. This keeps them
// giving the same answers: a captured game's LP (main) and the Rank chart
// (renderer) must agree, and so must "today".

const test = require('node:test');
const assert = require('node:assert/strict');
const rank = require('../lib/rank');
const { loadRenderer } = require('./helpers/rendererVm');

const R = loadRenderer();

test('rank scale: main and renderer give the same points for every reading', () => {
  const tiers = [...rank.TIER_ORDER, 'UNRANKED', undefined];
  const divisions = ['IV', 'III', 'II', 'I', undefined, 'V'];
  for (const tier of tiers) {
    for (const division of divisions) {
      for (const lp of [0, 42, 99, 250]) {
        const main = rank.rankValue({ tier, rank: division, lp });
        const renderer = R.rankPoints({ tier, division, lp });
        assert.equal(main, renderer, `${tier} ${division} ${lp}: main ${main}, renderer ${renderer}`);
      }
    }
  }
});

test('day key: main and renderer agree on the local day, either side of midnight', () => {
  const at = (y, m, d, h, min) => new Date(y, m - 1, d, h, min).getTime();
  for (const ms of [at(2026, 3, 5, 0, 0), at(2026, 3, 4, 23, 59), at(2026, 12, 31, 23, 59), at(2027, 1, 1, 0, 1)]) {
    assert.equal(rank.dayKeyOf(ms), R.localDayKey(new Date(ms)));
    assert.equal(rank.midnightOf(rank.dayKeyOf(ms)), R.dayDate(R.localDayKey(new Date(ms))).getTime());
  }
});
