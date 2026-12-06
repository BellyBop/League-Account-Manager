'use strict';

process.env.TZ = 'Australia/Sydney';

// ipc/riotDataIpc.js (riot:fetch) and ipc/leagueClientIpc.js, with lib/riotApi.js and
// the LCU client replaced by in-memory fakes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub, stubModule, fromRoot, deferred, flush } = require('./helpers/stubs');

const { invoke, userDataDir } = installElectronStub();

const NOW = Date.UTC(2026, 2, 5, 3, 0); // 14:00 Sydney
const HOUR = 3600 * 1000;

const riotFake = {
  fetchImpl: null,
  calls: [],
  REGIONS: { oce: { label: 'Oceania (OCE)' } },
  fetchAccountData: (opts) => { riotFake.calls.push(opts); return riotFake.fetchImpl(opts); },
  fetchMatchPage: async () => ({ matches: [], requestedCount: 0 }),
  validateApiKey: async () => ({ ok: true }),
  getChampionCatalog: async () => ({ version: '1', champions: [] }),
  getDDragonVersion: async () => '15.1.1',
  getChampionIdSet: async () => new Set([1, 2, 3]),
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
  riotFake.calls.length = 0;
  riotFake.fetchImpl = async () => cardData();
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
}

const cardData = (games = []) => ({
  puuid: 'p1', ign: 'A#1', gameName: 'A', tagLine: '1',
  solo: { tier: 'GOLD', rank: 'II', lp: 50, wins: 1, losses: 1 }, flex: null, fives: null,
  games, fetchedAt: NOW,
});
const game = (id, queueId, win = true, hoursAgo = 1) => ({ matchId: `OC1_${id}`, queueId, win, remake: false, gameEndTimestamp: NOW - hoursAgo * HOUR });
const yesterdayGame = (id) => ({ matchId: `OC1_${id}`, queueId: 420, win: true, remake: false, gameEndTimestamp: Date.UTC(2026, 2, 4, 12) });

function seed(extra = {}) {
  store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-k' });
  store.saveAccounts([{ id: 'a1', label: 'Main', riotId: 'A#1', region: 'oce', notes: 'original', cache: null, ...extra }]);
}

test('riot:fetch', async (t) => {
  await t.test('unknown account -> NOT_FOUND', async (t) => {
    reset(t);
    seed();
    assert.deepEqual(await invoke(ch.RIOT_FETCH, { id: 'nope' }), { ok: false, error: 'NOT_FOUND' });
  });

  await t.test('success caches data, stamps resolvedFor and computes today stats', async (t) => {
    reset(t);
    seed({ goal: { tier: 'GOLD', rank: 'I' } });
    riotFake.fetchImpl = async () => cardData([game(1, 420, true), game(2, 440, false), yesterdayGame(3)]);
    const res = await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.sessionLP.solo, { wins: 1, losses: 0 });
    assert.deepEqual(res.sessionLP.flex, { wins: 0, losses: 1 });
    assert.equal(res.goalProgress.lpToGo, 50); // Gold II 50 -> Gold I 0
    const [saved] = store.getAccounts();
    assert.equal(saved.cache.resolvedFor, 'A#1');
    assert.equal(saved.todayMatches.matches.length, 2);
    assert.ok(fs.existsSync(store.matchCachePath()));
  });

  await t.test('second fetch reuses the resolved puuid; editing the Riot ID forces a re-resolve', async (t) => {
    reset(t);
    seed();
    await invoke(ch.RIOT_FETCH, { id: 'a1' });
    await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.equal(riotFake.calls[0].knownPuuid, null);
    assert.equal(riotFake.calls[1].knownPuuid, 'p1');
    const accounts = store.getAccounts();
    accounts[0].riotId = 'Renamed#1';
    store.saveAccounts(accounts);
    await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.equal(riotFake.calls[2].knownPuuid, null);
  });

  await t.test('errors come back as { ok:false, error } and leave the cache alone', async (t) => {
    reset(t);
    seed({ cache: { puuid: 'old' } });
    riotFake.fetchImpl = async () => { throw new Error('RATE_LIMITED'); };
    assert.deepEqual(await invoke(ch.RIOT_FETCH, { id: 'a1' }), { ok: false, error: 'RATE_LIMITED' });
    assert.deepEqual(store.getAccounts()[0].cache, { puuid: 'old' });
  });

  await t.test('learns + persists the Ranked 5s queue id from a captured 5s game', async (t) => {
    reset(t);
    seed({ lpLog: [{ queue: 'fives', gameId: 777, lpChange: 20, capturedAt: NOW - HOUR }] });
    riotFake.fetchImpl = async () => cardData([game(777, 4242, true), yesterdayGame(1)]);
    const res = await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.deepEqual(store.getSettings().fivesQueueIds, [4242]);
    assert.deepEqual(res.sessionLP.fives, { wins: 1, losses: 0 });
    assert.equal(res.netLpToday.fives.total, 20);
  });

  await t.test('does not rewrite settings when nothing new was learned', async (t) => {
    reset(t);
    seed();
    const before = fs.statSync(store.settingsPath()).mtimeMs;
    await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.equal(fs.statSync(store.settingsPath()).mtimeMs, before);
    assert.deepEqual(store.getSettings().fivesQueueIds, []);
  });

  await t.test(
    'an edit made while a fetch is in flight is not overwritten',
    async (t) => {
      reset(t);
      seed();
      const gate = deferred();
      riotFake.fetchImpl = () => gate.promise;
      const pending = invoke(ch.RIOT_FETCH, { id: 'a1' });
      await flush();
      invoke(ch.ACCOUNTS_UPDATE, { id: 'a1', changes: { notes: 'typed during refresh' } });
      gate.resolve(cardData());
      await pending;
      assert.equal(store.getAccounts()[0].notes, 'typed during refresh');
    }
  );

  await t.test(
    'two concurrent fetches for different accounts both keep their results',
    async (t) => {
      reset(t);
      store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-k' });
      store.saveAccounts([
        { id: 'a1', riotId: 'A#1', region: 'oce', cache: null },
        { id: 'a2', riotId: 'B#2', region: 'oce', cache: null },
      ]);
      const gates = { 'A#1': deferred(), 'B#2': deferred() };
      riotFake.fetchImpl = (opts) => gates[opts.riotId].promise;
      const p1 = invoke(ch.RIOT_FETCH, { id: 'a1' });
      const p2 = invoke(ch.RIOT_FETCH, { id: 'a2' });
      await flush();
      gates['A#1'].resolve({ ...cardData(), puuid: 'pa' });
      await p1;
      gates['B#2'].resolve({ ...cardData(), puuid: 'pb' });
      await p2;
      const saved = store.getAccounts();
      assert.equal(saved[0].cache && saved[0].cache.puuid, 'pa');
      assert.equal(saved[1].cache && saved[1].cache.puuid, 'pb');
    }
  );
});

test('leagueClient:status', async (t) => {
  const delta = { queue: 'flex', queueType: 'RANKED_FLEX_SR', gameId: 5, remake: false, promoted: false, demoted: false, lpChange: 18 };

  await t.test('not signed in', async (t) => {
    reset(t);
    lcuFake.next = { signedIn: false, gameJustEnded: false };
    assert.deepEqual(await invoke(ch.LEAGUE_CLIENT_STATUS), { signedIn: false, gameJustEnded: false, standing: null, standingAccountId: null });
  });

  await t.test('records an LP delta onto the account matched by puuid', async (t) => {
    reset(t);
    seed({ cache: { puuid: 'p1' } });
    lcuFake.next = { signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', profileIconId: 3, gameJustEnded: true, lpDelta: delta };
    const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(res.matchedAccountId, 'a1');
    assert.equal(res.profileIcon, 'icon-15.1.1-3');
    const [saved] = store.getAccounts();
    assert.equal(saved.lpLog.length, 1);
    assert.equal(saved.netLpToday.flex.total, 18);
  });

  await t.test('falls back to a case-insensitive Riot ID match when there is no cached puuid', async (t) => {
    reset(t);
    seed({ riotId: '  a#1 ' });
    lcuFake.next = { signedIn: true, puuid: 'p-new', gameName: 'A', tagLine: '1', gameJustEnded: true, lpDelta: delta };
    const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(res.matchedAccountId, 'a1');
    assert.equal(store.getAccounts()[0].lpLog.length, 1);
  });

  await t.test('an untracked account gets nothing written', async (t) => {
    reset(t);
    seed();
    lcuFake.next = { signedIn: true, puuid: 'zzz', gameName: 'Other', tagLine: 'X', gameJustEnded: true, lpDelta: delta };
    const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(res.matchedAccountId, null);
    assert.equal(store.getAccounts()[0].lpLog, undefined);
  });

  await t.test('standing: honor + restrictions are stored on the puuid-matched card, only written on change', async (t) => {
    reset(t);
    seed({ cache: { puuid: 'p1' } });
    const chat = { kind: 'chat', type: 'TEXT_CHAT_RESTRICTION', reason: '', expiresAt: NOW + 86400000, gamesRemaining: null };
    const standing = { puuid: 'p1', honorLevel: 3, honorCheckpoint: 1, rewardsLocked: false, restrictions: [chat], restrictionsKnown: true, fetchedAt: NOW };
    lcuFake.next = { signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', gameJustEnded: false, lpDelta: null, standing };
    const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(res.standingAccountId, 'a1');
    const saved = store.getAccounts()[0].standing;
    assert.equal(saved.honorLevel, 3);
    assert.deepEqual(saved.restrictions, [chat]);
    const mtime = fs.statSync(store.accountsPath()).mtimeMs;
    lcuFake.next = { ...lcuFake.next, standing: { ...standing, fetchedAt: NOW + 5 } };
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(fs.statSync(store.accountsPath()).mtimeMs, mtime, 'unchanged standing -> no write');
  });

  await t.test('standing: a Riot-Client-only read (League closed) keeps the last honor and still records a ban', async (t) => {
    reset(t);
    seed({ cache: { puuid: 'p1' }, standing: { honorLevel: 2, honorCheckpoint: 0, rewardsLocked: true, restrictions: [], fetchedAt: NOW } });
    const ban = { kind: 'suspension', type: 'TIME_BAN', reason: '', expiresAt: NOW + 3600000, gamesRemaining: null };
    lcuFake.next = {
      signedIn: false, gameJustEnded: false,
      standing: { puuid: 'p1', honorLevel: null, honorCheckpoint: null, rewardsLocked: null, restrictions: [ban], restrictionsKnown: true, fetchedAt: NOW },
    };
    const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(res.signedIn, false);
    assert.equal(res.standingAccountId, 'a1');
    const saved = store.getAccounts()[0].standing;
    assert.equal(saved.honorLevel, 2);
    assert.equal(saved.rewardsLocked, true);
    assert.deepEqual(saved.restrictions, [ban]);
  });

  await t.test('standing: on the League ban screen the card is matched by Riot ID (client puuid differs from the cached API puuid)', async (t) => {
    reset(t);
    seed({ cache: { puuid: 'api-scoped-puuid' } });
    const ban = { kind: 'suspension', type: 'TIME_BAN', reason: '', expiresAt: NOW + 3600000, gamesRemaining: null };
    lcuFake.next = {
      signedIn: false, gameJustEnded: false,
      standing: { puuid: 'raw-client-puuid', riotId: 'a#1', honorLevel: null, honorCheckpoint: null, rewardsLocked: null, restrictions: [ban], restrictionsKnown: true, fetchedAt: NOW },
    };
    const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(res.standingAccountId, 'a1');
    assert.deepEqual(store.getAccounts()[0].standing.restrictions, [ban]);
  });

  await t.test('standing: an unreadable restriction list keeps the stored warning', async (t) => {
    reset(t);
    const ban = { kind: 'suspension', type: 'TIME_BAN', reason: '', expiresAt: NOW + 3600000, gamesRemaining: null };
    seed({ cache: { puuid: 'p1' }, standing: { honorLevel: 2, restrictions: [ban], fetchedAt: NOW } });
    lcuFake.next = {
      signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', gameJustEnded: false, lpDelta: null,
      standing: { puuid: 'p1', honorLevel: 2, honorCheckpoint: null, rewardsLocked: null, restrictions: [], restrictionsKnown: false, fetchedAt: NOW },
    };
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.deepEqual(store.getAccounts()[0].standing.restrictions, [ban]);
  });

  await t.test('inventory is intersected with the real champion list, deduped, and only written on change', async (t) => {
    reset(t);
    seed({ cache: { puuid: 'p1' } });
    lcuFake.next = {
      signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', gameJustEnded: false, lpDelta: null,
      inventory: { blueEssence: 100, riotPoints: 0, ownedChampionIds: [1, 1, 2, 999], ownedSkins: [], fetchedAt: NOW },
    };
    const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.deepEqual(res.inventory.ownedChampionIds, [1, 2]);
    assert.equal(res.inventory.championsOwned, 2);
    assert.equal(res.inventory.championsTotal, 3);
    const mtime = fs.statSync(store.accountsPath()).mtimeMs;
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    assert.equal(fs.statSync(store.accountsPath()).mtimeMs, mtime, 'unchanged inventory -> no write');
  });

  await t.test('a wallet-only read keeps the stored collection; repeated skins are stored once (N30, N35)', async (t) => {
    reset(t);
    seed({ cache: { puuid: 'p1' } });
    const status = (inventory) => ({ signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', gameJustEnded: false, lpDelta: null, inventory });
    const skin = { id: 1001, championId: 1, name: 'Skin' };
    lcuFake.next = status({ blueEssence: 100, riotPoints: 0, ownedChampionIds: [1, 2], ownedSkins: [skin, skin], fetchedAt: NOW });
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    let inv = store.getAccounts()[0].inventory;
    assert.deepEqual(inv.ownedChampionIds, [1, 2]);
    assert.deepEqual(inv.ownedSkins, [skin], 'deduped by id');
    assert.equal(inv.skinsLoaded, true);

    // Next poll: the client only had the wallet ready (lists are null = unknown).
    lcuFake.next = status({ blueEssence: 250, riotPoints: 5, ownedChampionIds: null, ownedSkins: null, fetchedAt: NOW });
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    inv = store.getAccounts()[0].inventory;
    assert.equal(inv.blueEssence, 250, 'the wallet still updates');
    assert.deepEqual(inv.ownedChampionIds, [1, 2], 'champions kept, not wiped');
    assert.equal(inv.championsOwned, 2);
    assert.deepEqual(inv.ownedSkins, [skin], 'skins kept, not wiped');
    assert.equal(inv.skinsLoaded, true);
  });

  await t.test('a first-ever wallet-only read stores unknown (not empty-but-loaded) collections', async (t) => {
    reset(t);
    seed({ cache: { puuid: 'p1' } });
    lcuFake.next = { signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', gameJustEnded: false, lpDelta: null,
      inventory: { blueEssence: 1, riotPoints: 0, ownedChampionIds: null, ownedSkins: null, fetchedAt: NOW } };
    await invoke(ch.LEAGUE_CLIENT_STATUS);
    const inv = store.getAccounts()[0].inventory;
    assert.equal(inv.championsOwned, null);
    assert.equal(inv.skinsLoaded, false);
  });
});
