'use strict';

// Fifth QA pass: lib/leagueClientApi.js inventory reads that feed N30's
// skinsLoaded flag, against a fake LCU (no sockets). A list the client
// genuinely returns empty must come through as [] ("loaded, none"), not
// null ("unknown").

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { stubModule, fromRoot, makeTempDir } = require('./helpers/stubs');

const leagueDir = makeTempDir('lam-lcu5-');
fs.writeFileSync(path.join(leagueDir, 'lockfile'), 'LeagueClient:1234:50000:pw:https');

const lcu = { running: true, champions: null, skins: null, puuid: 'p1' };
const respond = (status, body) => Promise.resolve({ status, body: status >= 200 && status < 300 ? JSON.stringify(body) : String(body) });

stubModule(fromRoot('lib/riotClient.js'), {
  readInstallManifest: () => (lcu.running ? { associated_client: { [leagueDir]: 'x' } } : null),
  localApiRequest: (_lockfile, _method, endpoint) => {
    if (endpoint === '/lol-gameflow/v1/gameflow-phase') return respond(200, 'None');
    if (endpoint === '/lol-summoner/v1/current-summoner') return respond(200, { puuid: lcu.puuid, summonerId: 77, gameName: 'A', tagLine: '1' });
    if (endpoint === '/lol-inventory/v1/wallet/lol_blue_essence,RP') return respond(200, { lol_blue_essence: 100, RP: 0 });
    if (endpoint.endsWith('/champions-minimal')) return lcu.champions ? respond(200, lcu.champions) : respond(404, 'warming');
    if (endpoint.endsWith('/skins-minimal')) return lcu.skins ? respond(200, lcu.skins) : respond(404, 'warming');
    return respond(404, 'not found');
  },
  findRiotClientPath: () => null,
  endRiotClientSession: async () => ({ ok: true }),
});
stubModule(fromRoot('lib/eogDebug.js'), { appendPhaseTrace: () => {}, saveEogDebugSnapshot: () => {} });

const { getCurrentSummoner } = require('../lib/leagueClientApi');

const champList = [{ id: 1, ownership: { owned: true } }, { id: 2, ownership: { owned: true } }];
const baseSkinsOnly = [{ id: 1000, isBase: true, ownership: { owned: true } }, { id: 2000, isBase: true, ownership: { owned: true } }];

test.beforeEach(async (t) => {
  t.mock.method(console, 'log', () => {});
  lcu.running = false;
  await getCurrentSummoner(false); // resets module state
  lcu.running = true;
  lcu.champions = null;
  lcu.skins = null;
});

test('an account with 0 skins read in one go reports ownedSkins: []', async () => {
  lcu.champions = champList;
  lcu.skins = baseSkinsOnly;
  const res = await getCurrentSummoner(true);
  assert.deepEqual(res.inventory.ownedChampionIds, [1, 2]);
  assert.deepEqual(res.inventory.ownedSkins, []);
});

test(
  'an account with 0 skins whose first read was wallet-only still reports ownedSkins: [] once the lists load',
  { todo: 'BUG (Low, N45): mergeInventory pickList (lib/leagueClientApi.js:113, 117) treats an empty fresh list as "nothing new" and keeps the cached null, so after a warming-up first read a 0-skin account reports ownedSkins: null for the rest of the session; leagueClientIpc then never sets skinsLoaded and Find calls its skins unknown (safe direction)' },
  async () => {
    lcu.puuid = 'p2'; // the inventory cache is per puuid and outlives a client restart
    const first = await getCurrentSummoner(true); // champions/skins still warming: wallet only
    assert.equal(first.inventory.ownedSkins, null);
    lcu.champions = champList;
    lcu.skins = baseSkinsOnly;
    const res = await getCurrentSummoner(true);
    assert.deepEqual(res.inventory.ownedChampionIds, [1, 2]);
    assert.deepEqual(res.inventory.ownedSkins, []);
  }
);
