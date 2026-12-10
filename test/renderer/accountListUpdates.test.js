'use strict';

// Account list updates: a refresh, a League Client reading and a drag land on
// the renderer's in-memory Accounts (src/renderer/accountListUpdates.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const R = loadRenderer();
const plain = (v) => JSON.parse(JSON.stringify(v));
const setList = (list) => R.run(`setAccounts(${JSON.stringify(list)})`);
const list = () => plain(R.run('accounts'));

test('a refresh lands its Riot data on the Account and clears its error', () => {
  setList([{ id: 'a1', _error: 'RATE_LIMITED' }, { id: 'a2' }]);
  const changed = R.applyAccountRefresh('a1', {
    data: { solo: { tier: 'GOLD' } }, sessionLP: 12, goalProgress: null,
    netLpToday: 30, playtimeToday: 3600, decayState: undefined,
  });
  assert.equal(changed, true);
  assert.deepEqual(list()[0], {
    id: 'a1', _error: null, cache: { solo: { tier: 'GOLD' } }, sessionLP: 12,
    goalProgress: null, netLpToday: 30, playtimeToday: 3600, decayState: null,
  });
  assert.deepEqual(list()[1], { id: 'a2' });
});

test('a refresh for an Account no longer on the list changes nothing', () => {
  setList([{ id: 'a1' }]);
  assert.equal(R.applyAccountRefresh('gone', { data: {} }), false);
  assert.deepEqual(list(), [{ id: 'a1' }]);
});

test('a League Client reading mirrors only what main says changed', () => {
  setList([{ id: 'a1', inventory: { be: 1 }, loot: { chests: 1 } }, { id: 'a2' }]);
  const changed = R.applyLeagueClientReading({
    matchedAccountId: 'a1',
    inventory: { be: 500 }, inventoryChanged: true,
    loot: { chests: 9 }, lootChanged: false,
    standingAccountId: 'a2', standing: { honor: 3 }, standingChanged: true,
  });
  assert.equal(changed, true);
  assert.deepEqual(list(), [
    { id: 'a1', inventory: { be: 500 }, loot: { chests: 1 } },
    { id: 'a2', standing: { honor: 3 } },
  ]);
});

test('an unchanged League Client reading reports no change', () => {
  setList([{ id: 'a1', decayState: null }]);
  assert.equal(R.applyLeagueClientReading({ matchedAccountId: 'a1', inventory: { be: 5 }, inventoryChanged: false }), false);
  assert.equal(R.applyLeagueClientReading(null), false);
});

test('dragging an Account onto another moves it to that spot', () => {
  setList([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  assert.deepEqual(plain(R.moveAccount('c', 'a')), ['c', 'a', 'b']);
  assert.deepEqual(list().map((a) => a.id), ['c', 'a', 'b']);
  assert.equal(R.moveAccount('missing', 'a'), null);
});
