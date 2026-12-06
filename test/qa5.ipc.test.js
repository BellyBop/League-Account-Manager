'use strict';

process.env.TZ = 'Australia/Sydney';

// Fifth QA pass (main process): N31's dated sessionLP from riot:fetch, and
// N30/N35 edge cases in leagueClient:status (genuinely empty collections, a
// legacy stored inventory, an account switch, a Data Dragon outage). Same
// in-memory fakes as ipc.riotData.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

const { invoke, userDataDir } = installElectronStub();

const NOW = Date.UTC(2026, 2, 5, 3, 0); // 14:00 Sydney, 5 March
const HOUR = 3600 * 1000;

const riotFake = {
  fetchImpl: null,
  idSetImpl: async () => new Set([1, 2, 3]),
  REGIONS: { oce: { label: 'Oceania (OCE)' } },
  fetchAccountData: (opts) => riotFake.fetchImpl(opts),
  fetchMatchPage: async () => ({ matches: [], requestedCount: 0 }),
  validateApiKey: async () => ({ ok: true }),
  getChampionCatalog: async () => ({ version: '1', champions: [] }),
  getDDragonVersion: async () => '15.1.1',
  getChampionIdSet: () => riotFake.idSetImpl(),
  profileIconUrl: (v, id) => `icon-${v}-${id}`,
  computeMasteryWidget: async () => ({}),
};
stubModule(fromRoot('lib/riotApi.js'), riotFake);

const lcuFake = { next: { signedIn: false } };
stubModule(fromRoot('lib/leagueClientApi.js'), {
  getCurrentSummoner: async () => lcuFake.next,
  closeLeagueClient: async () => ({ ok: true }),
});
stubModule(fromRoot('lib/eogDebug.js'), { saveEogDebugSnapshot: () => {}, appendPhaseTrace: () => {} });

const ch = require('../ipcChannels');
const store = require('../lib/store');
require('../ipc/riotDataIpc').registerRiotDataIpc();
require('../ipc/leagueClientIpc').registerLeagueClientIpc();
require('../ipc/accountsIpc').registerAccountsIpc();

function reset(t) {
  for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  riotFake.fetchImpl = async () => cardData();
  riotFake.idSetImpl = async () => new Set([1, 2, 3]);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
}
const cardData = (games = []) => ({
  puuid: 'p1', ign: 'A#1', gameName: 'A', tagLine: '1',
  solo: { tier: 'GOLD', rank: 'II', lp: 50, wins: 1, losses: 1 }, flex: null, fives: null,
  games, fetchedAt: NOW,
});
const game = (id, queueId, win) => ({ matchId: `OC1_${id}`, queueId, win, remake: false, gameEndTimestamp: NOW - HOUR });
function seed(accounts) {
  store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-k' });
  store.saveAccounts(accounts.map((extra, i) => ({ id: `a${i + 1}`, label: 'L', riotId: `A${i + 1}#1`, region: 'oce', cache: null, ...extra })));
}
const status = (puuid, inventory) => ({ signedIn: true, puuid, gameName: 'A', tagLine: '1', gameJustEnded: false, lpDelta: null, inventory });

test('N31: riot:fetch stamps sessionLP with the local date', async (t) => {
  await t.test('stored and returned sessionLP carry date = todayKey(); the queue buckets are unchanged', async (t) => {
    reset(t);
    seed([{}]);
    riotFake.fetchImpl = async () => cardData([game(1, 420, true), game(2, 440, false)]);
    const res = await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.equal(res.ok, true);
    assert.equal(res.sessionLP.date, '2026-03-05');
    assert.deepEqual(res.sessionLP.solo, { wins: 1, losses: 0 });
    assert.deepEqual(res.sessionLP.flex, { wins: 0, losses: 1 });
    assert.deepEqual(store.getAccounts()[0].sessionLP, res.sessionLP);
    assert.equal(res.playtimeToday.date, res.sessionLP.date, 'same clock as playtimeToday');
  });

  await t.test('a failed refresh leaves yesterday-dated sessionLP alone, while accounts:get still recomputes today\'s LP (the data N42 hides)', async (t) => {
    reset(t);
    seed([{
      sessionLP: { date: '2026-03-04', solo: { wins: 5, losses: 3 } },
      lpLog: [{ queue: 'solo', lpChange: 21, capturedAt: NOW - HOUR }],
    }]);
    riotFake.fetchImpl = async () => { throw new Error('EXPIRED_KEY'); };
    assert.deepEqual(await invoke(ch.RIOT_FETCH, { id: 'a1' }), { ok: false, error: 'EXPIRED_KEY' });
    const [acc] = await invoke(ch.ACCOUNTS_GET);
    assert.equal(acc.sessionLP.date, '2026-03-04');
    assert.equal(acc.netLpToday.solo.total, 21);
    assert.equal(acc.netLpToday.solo.gamesCounted, 1);
  });
});

test('N30 / N35 edge cases in leagueClient:status', async (t) => {
  await t.test('a genuinely empty skin collection (0 skins) is stored as loaded', async (t) => {
    reset(t);
    seed([{ cache: { puuid: 'p1' } }]);
    lcuFake.next = status('p1', { blueEssence: 0, riotPoints: 0, ownedChampionIds: [1], ownedSkins: [], fetchedAt: NOW });
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    const inv = store.getAccounts()[0].inventory;
    assert.deepEqual(inv.ownedSkins, []);
    assert.equal(inv.skinsLoaded, true);
    assert.equal(inv.championsOwned, 1);
  });

  await t.test('a wallet-only read for a different account never borrows the previous account\'s collection', async (t) => {
    reset(t);
    seed([{ cache: { puuid: 'p1' } }, { cache: { puuid: 'p2' } }]);
    lcuFake.next = status('p1', { blueEssence: 1, riotPoints: 0, ownedChampionIds: [1, 2], ownedSkins: [{ id: 1001, name: 'S' }], fetchedAt: NOW });
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    lcuFake.next = status('p2', { blueEssence: 9, riotPoints: 0, ownedChampionIds: null, ownedSkins: null, fetchedAt: NOW });
    const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(res.matchedAccountId, 'a2');
    const [a1, a2] = store.getAccounts();
    assert.deepEqual(a1.inventory.ownedChampionIds, [1, 2], 'first account untouched');
    assert.equal(a2.inventory.championsOwned, null);
    assert.deepEqual(a2.inventory.ownedChampionIds, []);
    assert.deepEqual(a2.inventory.ownedSkins, []);
    assert.equal(a2.inventory.skinsLoaded, false);
  });

  await t.test('skins load after champions (separate polls): both end up stored', async (t) => {
    reset(t);
    seed([{ cache: { puuid: 'p1' } }]);
    lcuFake.next = status('p1', { blueEssence: 1, riotPoints: 0, ownedChampionIds: [1, 2], ownedSkins: null, fetchedAt: NOW });
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(store.getAccounts()[0].inventory.skinsLoaded, false);
    lcuFake.next = status('p1', { blueEssence: 1, riotPoints: 0, ownedChampionIds: [1, 2], ownedSkins: [{ id: 2001, name: 'S2' }], fetchedAt: NOW });
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    const inv = store.getAccounts()[0].inventory;
    assert.equal(inv.skinsLoaded, true);
    assert.equal(inv.ownedSkins.length, 1);
  });

  await t.test('a Data Dragon outage on a wallet-only read keeps the stored total and collection', async (t) => {
    reset(t);
    seed([{ cache: { puuid: 'p1' }, inventory: { blueEssence: 1, riotPoints: 0, championsOwned: 2, championsTotal: 3, ownedChampionIds: [1, 2], ownedSkins: [], skinsLoaded: true } }]);
    riotFake.idSetImpl = async () => { throw new Error('offline'); };
    lcuFake.next = status('p1', { blueEssence: 5, riotPoints: 0, ownedChampionIds: null, ownedSkins: null, fetchedAt: NOW });
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    const inv = store.getAccounts()[0].inventory;
    assert.equal(inv.blueEssence, 5);
    assert.equal(inv.championsOwned, 2);
    assert.equal(inv.championsTotal, 3);
  });

  await t.test(
    'a Data Dragon outage with a fresh raw champion list never stores "owned" above "total"',
    async (t) => {
      reset(t);
      seed([{ cache: { puuid: 'p1' }, inventory: { blueEssence: 1, riotPoints: 0, championsOwned: 2, championsTotal: 3, ownedChampionIds: [1, 2], ownedSkins: [], skinsLoaded: true } }]);
      riotFake.idSetImpl = async () => { throw new Error('offline'); };
      lcuFake.next = status('p1', { blueEssence: 1, riotPoints: 0, ownedChampionIds: [1, 1, 2, 999], ownedSkins: [], fetchedAt: NOW });
      await invoke(ch.LEAGUE_CLIENT_STATUS);
      const inv = store.getAccounts()[0].inventory;
      assert.ok(inv.championsTotal == null || inv.championsOwned <= inv.championsTotal, `${inv.championsOwned}/${inv.championsTotal}`);
    }
  );

  await t.test(
    'an inventory stored before skinsLoaded existed picks the flag up on the next full read, even if nothing else changed',
    { todo: 'BUG (Low, N44): sameInventory (ipc/leagueClientIpc.js:13-22) ignores skinsLoaded, so an account whose inventory was stored before this release that owns 0 skins keeps no skinsLoaded flag until its BE/RP/champion count changes, and Find treats its skins as unknown (safe direction: no wrong "not on")' },
    async (t) => {
      reset(t);
      const legacy = { blueEssence: 1, riotPoints: 0, championsOwned: 1, championsTotal: 3, ownedChampionIds: [1], ownedSkins: [], fetchedAt: NOW - HOUR };
      seed([{ cache: { puuid: 'p1' }, inventory: legacy }]);
      lcuFake.next = status('p1', { blueEssence: 1, riotPoints: 0, ownedChampionIds: [1], ownedSkins: [], fetchedAt: NOW });
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(res.inventory.skinsLoaded, true, 'the response has it');
      assert.equal(store.getAccounts()[0].inventory.skinsLoaded, true, 'and so does the stored copy');
    }
  );
});
