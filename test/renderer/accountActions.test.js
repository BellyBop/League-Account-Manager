'use strict';

// What an Account's buttons do (src/renderer/accountActions.js): refreshing
// from the Riot API.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

test('N14: refreshOne picks up fivesQueueIds and playtimeToday from the result', async () => {
  const R = loadRenderer({
    fetchAccountData: async () => ({ ok: true, data: { ign: 'A#1' }, sessionLP: null, goalProgress: null, netLpToday: null,
      playtimeToday: { date: '2026-01-01', seconds: 60 }, fivesQueueIds: [3140] }),
  });
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true, fivesQueueIds: [] }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce' }]");
  await R.refreshOne('a');
  assert.deepEqual([...R.run('settings.fivesQueueIds')], [3140]);
  assert.deepEqual({ ...R.run('accounts[0].playtimeToday') }, { date: '2026-01-01', seconds: 60 });
});
