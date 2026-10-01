'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { installElectronStub } = require('./helpers/stubs');

installElectronStub();
const { loadMatchCache, saveMatchCache } = require('../lib/matchCache');
const { matchCachePath } = require('../lib/store');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 5, 1);

test.beforeEach((t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  fs.rmSync(matchCachePath(), { force: true });
});

test('loads {} when there is no cache yet', () => {
  assert.deepEqual(loadMatchCache(), {});
});

test('drops entries older than 30 days, keeps undated ones', () => {
  saveMatchCache({
    'OC1_1:p': { gameEndTimestamp: NOW - DAY },
    'OC1_2:p': { gameEndTimestamp: NOW - 31 * DAY },
    'OC1_3:p': { gameEndTimestamp: null },
  });
  assert.deepEqual(Object.keys(loadMatchCache()).sort(), ['OC1_1:p', 'OC1_3:p']);
});

test('caps at 500 entries, keeping the newest', () => {
  const cache = {};
  for (let i = 0; i < 520; i++) cache[`OC1_${i}:p`] = { gameEndTimestamp: NOW - i * 1000 };
  saveMatchCache(cache);
  const saved = loadMatchCache();
  assert.equal(Object.keys(saved).length, 500);
  assert.ok(saved['OC1_0:p']);
  assert.ok(!saved['OC1_519:p']);
});

test('does not mutate the caller\'s cache object', () => {
  const cache = { 'OC1_2:p': { gameEndTimestamp: NOW - 40 * DAY } };
  saveMatchCache(cache);
  assert.ok(cache['OC1_2:p']);
});
