'use strict';

// live:game handler: which puuid it sends to the Riot API. The League
// Client's puuid is never accepted by the Riot API ("Exception decrypting"),
// so the signed-in player must be matched to a card by Riot ID and use that
// card's API puuid — or be resolved by Riot ID when untracked.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

const { invoke, userDataDir } = installElectronStub();

let ctx = null;
stubModule(fromRoot('lib/leagueClientApi.js'), {
  getLiveGameContext: async () => ctx,
  getCurrentSummoner: async () => ({ signedIn: false }),
});
const sent = { active: [], resolved: [] };
stubModule(fromRoot('lib/riotApi.js'), {
  fetchActiveGame: async ({ puuid, region }) => {
    sent.active.push([puuid, region]);
    if (!String(puuid).startsWith('api-')) throw new Error(`Exception decrypting ${puuid}`);
    return null; // "starting" — enough to prove the right puuid went out
  },
  fetchRankEntries: async () => [],
  fetchPuuidByRiotId: async ({ gameName, tagLine, region }) => {
    sent.resolved.push([`${gameName}#${tagLine}`, region]);
    return `api-resolved-${gameName}`;
  },
  getChampionCatalogMap: async () => ({ version: 'v', byId: new Map() }),
  getIconData: async () => ({}),
});

const store = require('../lib/store');
const ch = require('../ipcChannels');
const { resetLiveGameCache } = require('../lib/liveGame');
require('../ipc/liveGameIpc').registerLiveGameIpc();

test.beforeEach(() => {
  for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  sent.active.length = 0;
  sent.resolved.length = 0;
  resetLiveGameCache();
  store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-test', defaultRegion: 'na' });
});

test('a tracked account uses its card\'s API puuid and region, matched by Riot ID', async () => {
  store.saveAccounts([{ id: 'a', riotId: 'Belly腹#999', region: 'oce', cache: { puuid: 'api-belly', ign: 'Belly腹#999' } }]);
  ctx = { phase: 'InProgress', puuid: 'client-belly', gameName: 'Belly腹', tagLine: '999' };
  const res = await invoke(ch.LIVE_GAME);
  assert.equal(res.state, 'starting');
  assert.deepEqual(sent.active, [['api-belly', 'oce']]);
  assert.deepEqual(sent.resolved, [], 'no lookup needed');
});

test('an untracked account is resolved by Riot ID in the default region', async () => {
  store.saveAccounts([]);
  ctx = { phase: 'InProgress', puuid: 'client-x', gameName: 'Someone', tagLine: 'EUW' };
  const res = await invoke(ch.LIVE_GAME);
  assert.equal(res.state, 'starting');
  assert.deepEqual(sent.resolved, [['Someone#EUW', 'na']]);
  assert.deepEqual(sent.active, [['api-resolved-Someone', 'na']]);
});

test('the client puuid is never sent to the Riot API', async () => {
  store.saveAccounts([{ id: 'a', riotId: 'Other#1', region: 'oce', cache: { puuid: 'client-belly' } }]);
  ctx = { phase: 'InProgress', puuid: 'client-belly', gameName: 'Belly', tagLine: '999' };
  await invoke(ch.LIVE_GAME);
  for (const [puuid] of sent.active) assert.ok(puuid.startsWith('api-'), puuid);
});

test('outside champ select / a game: nothing is looked up', async () => {
  ctx = { phase: 'Lobby', puuid: 'client-x', gameName: 'A', tagLine: 'B' };
  const res = await invoke(ch.LIVE_GAME);
  assert.equal(res.state, 'none');
  assert.equal(sent.active.length + sent.resolved.length, 0);
});
