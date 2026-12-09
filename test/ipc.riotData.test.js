'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

process.env.TZ = 'Australia/Sydney';

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('riot-data IPC', () => {
  freshWorld();

  // ipc/riotDataIpc.js (riot:fetch) and ipc/leagueClientIpc.js, with lib/riotApi and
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
  stubModule(fromRoot('lib/riotApi/index.js'), riotFake);

  const lcuFake = { next: { signedIn: false } };
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => lcuFake.next,
    closeLeagueClient: async () => ({ ok: true }),
  });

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
    store.saveAccounts([{ id: 'a1', accountType: 'Main', riotId: 'A#1', region: 'oce', notes: 'original', cache: null, ...extra }]);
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
      assert.equal(res.decayState, null, 'below Diamond: no Decay state');
    });

    await t.test('a refresh sends the Decay state its new games and rank give', async (t) => {
      reset(t);
      seed({ decay: { daysUntilDecay: 6, readAt: NOW - 24 * HOUR, lastSoloGameAt: null } });
      const diamond = (games) => ({ ...cardData(games), solo: { tier: 'DIAMOND', rank: 'II', lp: 50, wins: 1, losses: 1 } });
      riotFake.fetchImpl = async () => diamond([]);
      assert.deepEqual((await invoke(ch.RIOT_FETCH, { id: 'a1' })).decayState, { kind: 'countdown', daysLeft: 5 });
      riotFake.fetchImpl = async () => diamond([game(1, 420)]);
      assert.deepEqual((await invoke(ch.RIOT_FETCH, { id: 'a1' })).decayState, { kind: 'stale' }, 'a Solo/Duo game since the reading');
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

    await t.test('reports the matched account\'s Account Type', async (t) => {
      reset(t);
      seed({ accountType: 'Main', cache: { puuid: 'p1' } });
      lcuFake.next = { signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', gameJustEnded: false, lpDelta: null };
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(res.matchedAccountType, 'Main');
      assert.ok(!('matchedLabel' in res));
    });

    await t.test('falls back to a case-insensitive Riot ID match when there is no cached puuid', async (t) => {
      reset(t);
      seed({ riotId: '  a#1 ' });
      lcuFake.next = { signedIn: true, puuid: 'p-new', gameName: 'A', tagLine: '1', gameJustEnded: true, lpDelta: delta };
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(res.matchedAccountId, 'a1');
      assert.equal(store.getAccounts()[0].lpLog.length, 1);
    });

    await t.test('an Account renamed since it was added is matched by its last fetched name, as the live game does', async (t) => {
      reset(t);
      seed({ riotId: 'Old#1', cache: { puuid: 'api-a', ign: 'New#1' } });
      lcuFake.next = {
        signedIn: true, puuid: 'raw-client', gameName: 'New', tagLine: '1', region: 'oce', gameJustEnded: true, lpDelta: delta,
        standing: { puuid: 'raw-client', riotId: 'New#1', honorLevel: 3, honorCheckpoint: 0, rewardsLocked: false, restrictions: [], restrictionsKnown: true, fetchedAt: NOW },
      };
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(res.matchedAccountId, 'a1');
      assert.equal(res.standingAccountId, 'a1');
      assert.equal(store.getAccounts()[0].lpLog.length, 1);
      assert.equal(store.getAccounts()[0].standing.honorLevel, 3);
    });

    // One Riot ID tracked on two Regions: client data goes to the Account for
    // the client's Region, and to neither when that Region is unknown.
    const twoRegions = () => {
      store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-k' });
      store.saveAccounts([
        { id: 'euw', accountType: 'Main', riotId: 'Main#EUW', region: 'euw', cache: null },
        { id: 'na', accountType: 'Smurf', riotId: 'main #euw', region: 'na', cache: null },
      ]);
    };
    const twoRegionStatus = (region) => ({
      signedIn: true, puuid: 'raw-client', gameName: 'Main', tagLine: 'EUW', region, gameJustEnded: true, lpDelta: delta,
      inventory: { blueEssence: 100, riotPoints: 0, ownedChampionIds: [1], ownedSkins: [], fetchedAt: NOW },
      standing: { puuid: 'raw-client', riotId: 'Main#EUW', honorLevel: 4, honorCheckpoint: 0, rewardsLocked: false, restrictions: [], restrictionsKnown: true, fetchedAt: NOW },
    });
    const byId = () => Object.fromEntries(store.getAccounts().map((a) => [a.id, a]));

    await t.test('same Riot ID on two Regions: inventory, honor and LP go to the Account for the client\'s Region only', async (t) => {
      reset(t);
      twoRegions();
      lcuFake.next = twoRegionStatus('na');
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(res.matchedAccountId, 'na');
      assert.equal(res.standingAccountId, 'na');
      const { euw, na } = byId();
      assert.equal(na.inventory.blueEssence, 100);
      assert.equal(na.standing.honorLevel, 4);
      assert.equal(na.lpLog.length, 1);
      assert.equal(euw.inventory, undefined);
      assert.equal(euw.standing, undefined);
      assert.equal(euw.lpLog, undefined);
    });

    await t.test('same Riot ID on two Regions and the client\'s Region unknown: nothing is saved to either', async (t) => {
      reset(t);
      twoRegions();
      lcuFake.next = twoRegionStatus(null);
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(res.matchedAccountId, null);
      assert.equal(res.standingAccountId, null);
      for (const a of store.getAccounts()) {
        assert.equal(a.inventory, undefined, a.id);
        assert.equal(a.standing, undefined, a.id);
        assert.equal(a.lpLog, undefined, a.id);
      }
    });

    await t.test('one Account matching the Riot ID still gets the data, whatever the client\'s Region', async (t) => {
      reset(t);
      seed();
      lcuFake.next = { ...twoRegionStatus('euw'), gameName: 'A', tagLine: '1', standing: { ...twoRegionStatus('euw').standing, riotId: 'A#1' } };
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(res.matchedAccountId, 'a1');
      assert.equal(res.standingAccountId, 'a1');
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
});

describe('riot-data IPC: riot:fetch lost-update interleavings', () => {
  freshWorld();

  // Second QA pass: riot:fetch lost-update fix (H1) under more interleavings.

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
    REGIONS: { oce: { label: 'Oceania (OCE)' } },
    fetchAccountData: (opts) => riotFake.fetchImpl(opts),
    fetchMatchPage: async () => ({ matches: [], requestedCount: 0 }),
    validateApiKey: async () => ({ ok: true }),
    getChampionCatalog: async () => ({ version: '1', champions: [] }),
    getDDragonVersion: async () => '15.1.1',
    getChampionIdSet: async () => new Set([1, 2, 3]),
    profileIconUrl: (v, id) => `icon-${v}-${id}`,
    computeMasteryWidget: async () => ({}),
  };
  stubModule(fromRoot('lib/riotApi/index.js'), riotFake);
  const lcuFake = { next: { signedIn: false } };
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => lcuFake.next,
    closeLeagueClient: async () => ({ ok: true }),
  });

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  require('../ipc/riotDataIpc').registerRiotDataIpc();
  require('../ipc/leagueClientIpc').registerLeagueClientIpc();
  require('../ipc/accountsIpc').registerAccountsIpc();

  function reset(t) {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-k' });
  }

  const cardData = (extra = {}) => ({
    puuid: 'p1', ign: 'A#1', gameName: 'A', tagLine: '1',
    solo: { tier: 'GOLD', rank: 'II', lp: 50, wins: 1, losses: 1 }, flex: null, fives: null,
    games: [], fetchedAt: NOW, ...extra,
  });
  const game = (id, queueId, hoursAgo = 1) => ({ matchId: `OC1_${id}`, queueId, win: true, remake: false, gameEndTimestamp: NOW - hoursAgo * HOUR });
  const yesterdayGame = (id) => ({ matchId: `OC1_${id}`, queueId: 420, win: true, remake: false, gameEndTimestamp: Date.UTC(2026, 2, 4, 12) });

  test('an account deleted while its fetch is in flight is not resurrected', async (t) => {
    reset(t);
    store.saveAccounts([{ id: 'a1', riotId: 'A#1', region: 'oce' }, { id: 'a2', riotId: 'B#2', region: 'oce' }]);
    const gate = deferred();
    riotFake.fetchImpl = () => gate.promise;
    const pending = invoke(ch.RIOT_FETCH, { id: 'a1' });
    await flush();
    invoke(ch.ACCOUNTS_DELETE, 'a1');
    gate.resolve(cardData());
    assert.deepEqual(await pending, { ok: false, error: 'NOT_FOUND' });
    assert.deepEqual(store.getAccounts().map((a) => a.id), ['a2']);
  });

  test('a whole-list replacement (backup restore) during a fetch is not reverted', async (t) => {
    reset(t);
    store.saveAccounts([{ id: 'a1', riotId: 'A#1', region: 'oce', notes: 'old' }, { id: 'gone', riotId: 'G#1', region: 'oce' }]);
    const gate = deferred();
    riotFake.fetchImpl = () => gate.promise;
    const pending = invoke(ch.RIOT_FETCH, { id: 'a1' });
    await flush();
    store.saveAccounts([{ id: 'a1', riotId: 'A#1', region: 'oce', notes: 'from backup', cache: null }, { id: 'new', riotId: 'N#1', region: 'oce' }]);
    gate.resolve(cardData());
    const res = await pending;
    assert.equal(res.ok, true);
    const saved = store.getAccounts();
    assert.deepEqual(saved.map((a) => a.id), ['a1', 'new']);
    assert.equal(saved[0].notes, 'from backup');
    assert.equal(saved[0].cache.puuid, 'p1');
  });

  test('an LP delta recorded while a fetch is in flight survives, and netLpToday includes it', async (t) => {
    reset(t);
    store.saveAccounts([{ id: 'a1', riotId: 'A#1', region: 'oce', cache: { puuid: 'p1', resolvedFor: 'A#1' } }]);
    const gate = deferred();
    riotFake.fetchImpl = () => gate.promise;
    const pending = invoke(ch.RIOT_FETCH, { id: 'a1' });
    await flush();
    lcuFake.next = { signedIn: true, puuid: 'p1', gameName: 'A', tagLine: '1', lpDelta: { queue: 'solo', remake: false, promoted: false, demoted: false, lpChange: 21 } };
    await invoke(ch.LEAGUE_CLIENT_STATUS, {});
    lcuFake.next = { signedIn: false };
    gate.resolve(cardData());
    const res = await pending;
    const saved = store.getAccounts()[0];
    assert.equal(saved.lpLog.length, 1);
    assert.equal(res.netLpToday.solo.total, 21);
    assert.equal(saved.netLpToday.solo.total, 21);
  });

  test('a password set during a fetch is kept', async (t) => {
    reset(t);
    store.saveAccounts([{ id: 'a1', riotId: 'A#1', region: 'oce' }]);
    const gate = deferred();
    riotFake.fetchImpl = () => gate.promise;
    const pending = invoke(ch.RIOT_FETCH, { id: 'a1' });
    await flush();
    assert.deepEqual(invoke(ch.ACCOUNTS_SET_PASSWORD, { id: 'a1', password: 'pw' }), { ok: true });
    gate.resolve(cardData());
    await pending;
    assert.ok(store.getAccounts()[0].encryptedPassword);
  });

  test('5s queue ids learned by two overlapping fetches are both kept (union with disk)', async (t) => {
    reset(t);
    store.saveAccounts([
      { id: 'a1', riotId: 'A#1', region: 'oce', lpLog: [{ queue: 'fives', gameId: 11, capturedAt: NOW - HOUR, lpChange: 5 }] },
      { id: 'a2', riotId: 'B#2', region: 'oce', lpLog: [{ queue: 'fives', gameId: 22, capturedAt: NOW - HOUR, lpChange: 5 }] },
    ]);
    const gates = { 'A#1': deferred(), 'B#2': deferred() };
    riotFake.fetchImpl = (opts) => gates[opts.riotId].promise;
    const p1 = invoke(ch.RIOT_FETCH, { id: 'a1' });
    const p2 = invoke(ch.RIOT_FETCH, { id: 'a2' });
    await flush();
    gates['A#1'].resolve(cardData({ games: [game(11, 5001), yesterdayGame(12)] }));
    await p1;
    gates['B#2'].resolve(cardData({ puuid: 'p2', games: [game(22, 5002), yesterdayGame(23)] }));
    await p2;
    assert.deepEqual([...store.getSettings().fivesQueueIds].sort(), [5001, 5002]);
  });

  test('editing the Riot ID during a fetch: the stale result is stamped for the old ID, so the next fetch re-resolves', async (t) => {
    reset(t);
    store.saveAccounts([{ id: 'a1', riotId: 'Old#1', region: 'oce' }]);
    const gate = deferred();
    const seen = [];
    riotFake.fetchImpl = (opts) => { seen.push(opts); return seen.length === 1 ? gate.promise : Promise.resolve(cardData({ puuid: 'pNew' })); };
    const pending = invoke(ch.RIOT_FETCH, { id: 'a1' });
    await flush();
    invoke(ch.ACCOUNTS_UPDATE, { id: 'a1', changes: { riotId: 'New#1' } });
    gate.resolve(cardData({ puuid: 'pOld' }));
    await pending;
    const saved = store.getAccounts()[0];
    assert.equal(saved.riotId, 'New#1');
    assert.equal(saved.cache.resolvedFor, 'Old#1');
    await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.equal(seen[1].knownPuuid, null, 'old puuid not reused for the new Riot ID');
    assert.equal(seen[1].riotId, 'New#1');
  });

  test('a failed refresh leaves the previously cached ranks on disk (H3 end to end)', async (t) => {
    reset(t);
    const cached = cardData({ solo: { tier: 'DIAMOND', rank: 'I', lp: 10, wins: 5, losses: 5 } });
    store.saveAccounts([{ id: 'a1', riotId: 'A#1', region: 'oce', cache: { ...cached, resolvedFor: 'A#1' } }]);
    riotFake.fetchImpl = async () => { throw new Error('RATE_LIMITED'); };
    assert.deepEqual(await invoke(ch.RIOT_FETCH, { id: 'a1' }), { ok: false, error: 'RATE_LIMITED' });
    assert.equal(store.getAccounts()[0].cache.solo.tier, 'DIAMOND');
  });

  test('riot:fetch with no argument does not throw', async (t) => {
    reset(t);
    assert.deepEqual(await invoke(ch.RIOT_FETCH), { ok: false, error: 'NOT_FOUND' });
  });
});

describe('riot-data IPC: dated sessionLP and leagueClient:status edge cases', () => {
  freshWorld();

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
  stubModule(fromRoot('lib/riotApi/index.js'), riotFake);

  const lcuFake = { next: { signedIn: false } };
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => lcuFake.next,
    closeLeagueClient: async () => ({ ok: true }),
  });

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
    store.saveAccounts(accounts.map((extra, i) => ({ id: `a${i + 1}`, accountType: 'L', riotId: `A${i + 1}#1`, region: 'oce', cache: null, ...extra })));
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

  test('Loot in leagueClient:status', async (t) => {
    const loot = (keys) => ({
      orangeEssence: 1250, mythicEssence: 0, keys, keyFragments: 2, chests: 1,
      eventTokens: null, eventTokenName: null, championShards: 4, skinShards: 2, fetchedAt: NOW,
    });
    const inv = (l) => ({ blueEssence: 100, riotPoints: 0, ownedChampionIds: [1], ownedSkins: [], loot: l, fetchedAt: NOW });

    await t.test('Loot is stored on the matched Account, outside its inventory, and returned', async (t) => {
      reset(t);
      seed([{ cache: { puuid: 'p1' } }, { cache: { puuid: 'p2' } }]);
      lcuFake.next = status('p1', inv(loot(3)));
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      const [a1, a2] = store.getAccounts();
      assert.deepEqual(a1.loot, loot(3));
      assert.equal(a1.inventory.loot, undefined);
      assert.deepEqual(res.loot, loot(3));
      assert.equal(a2.loot, undefined, 'a never-read Account has no Loot object');
    });

    await t.test('no Loot in the read keeps the stored Loot; changed Loot replaces it', async (t) => {
      reset(t);
      seed([{ cache: { puuid: 'p1' }, loot: loot(3) }]);
      lcuFake.next = status('p1', inv(null));
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.deepEqual(store.getAccounts()[0].loot, loot(3));
      assert.deepEqual(res.loot, loot(3));
      lcuFake.next = status('p1', inv(loot(5)));
      await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(store.getAccounts()[0].loot.keys, 5);
    });

    await t.test('a re-read with the same counts still moves the stored age on; the same read again writes nothing', async (t) => {
      reset(t);
      seed([{ cache: { puuid: 'p1' }, loot: { ...loot(3), fetchedAt: NOW - HOUR } }]);
      lcuFake.next = status('p1', inv(loot(3)));
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(store.getAccounts()[0].loot.fetchedAt, NOW);
      assert.equal(res.loot.fetchedAt, NOW);
      const mtime = fs.statSync(store.accountsPath()).mtimeMs;
      await invoke(ch.LEAGUE_CLIENT_STATUS); // the client's cached read: same fetchedAt
      assert.equal(fs.statSync(store.accountsPath()).mtimeMs, mtime);
    });
  });

  // The card's Decay state is worked out here (lib/decay.js) and sent with the
  // status; the raw reading stays in the main process.
  test('Decay in leagueClient:status', async (t) => {
    const DAY = 24 * HOUR;
    const withDecay = (puuid, decay) => ({ ...status(puuid, null), decay });
    const soloGame = (endedAt) => ({ matchId: `OC1_${endedAt}`, queueId: 420, win: true, remake: false, gameEndTimestamp: endedAt });
    const diamond = (games = []) => ({ puuid: 'p1', solo: { tier: 'DIAMOND', rank: 'II', lp: 10 }, games });

    await t.test('a reading is stored on the matched Account with the newest Solo/Duo game it knew of, and its state returned', async (t) => {
      reset(t);
      seed([{ cache: diamond([soloGame(NOW - 2 * DAY), { ...soloGame(NOW - HOUR), queueId: 440 }]) }, { cache: { puuid: 'p2' } }]);
      lcuFake.next = withDecay('p1', { daysUntilDecay: 12, readAt: NOW });
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      const [a1, a2] = store.getAccounts();
      assert.deepEqual(a1.decay, { daysUntilDecay: 12, readAt: NOW, lastSoloGameAt: NOW - 2 * DAY });
      assert.deepEqual(res.decayState, { kind: 'countdown', daysLeft: 12 });
      assert.equal(res.decay, undefined, 'the raw reading stays in the main process');
      assert.equal(a2.decay, undefined);
    });

    await t.test('no matched Account: no Decay state', async (t) => {
      reset(t);
      seed([{ cache: { puuid: 'p2' } }]);
      lcuFake.next = withDecay('p1', { daysUntilDecay: 12, readAt: NOW });
      assert.equal((await invoke(ch.LEAGUE_CLIENT_STATUS)).decayState, null);
    });

    await t.test('no reading keeps the stored one', async (t) => {
      reset(t);
      const stored = { daysUntilDecay: 9, readAt: NOW - DAY, lastSoloGameAt: null };
      seed([{ cache: diamond(), decay: stored }]);
      lcuFake.next = withDecay('p1', null);
      const res = await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.deepEqual(store.getAccounts()[0].decay, stored);
      assert.deepEqual(res.decayState, { kind: 'countdown', daysLeft: 8 }, 'counted down from the stored reading');
    });

    await t.test('the same count on the same local day writes nothing; a new day or a new count is saved', async (t) => {
      reset(t);
      seed([{ cache: diamond(), decay: { daysUntilDecay: 12, readAt: NOW - HOUR, lastSoloGameAt: null } }]);
      lcuFake.next = withDecay('p1', { daysUntilDecay: 12, readAt: NOW });
      const mtime = fs.statSync(store.accountsPath()).mtimeMs;
      await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(fs.statSync(store.accountsPath()).mtimeMs, mtime);
      assert.equal(store.getAccounts()[0].decay.readAt, NOW - HOUR, 'the count still dates from that day');

      lcuFake.next = withDecay('p1', { daysUntilDecay: 13, readAt: NOW });
      await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.deepEqual(store.getAccounts()[0].decay, { daysUntilDecay: 13, readAt: NOW, lastSoloGameAt: null });

      // Played a game yesterday (+1) and a day passed (-1): same count, new day.
      lcuFake.next = withDecay('p1', { daysUntilDecay: 13, readAt: NOW + DAY });
      await invoke(ch.LEAGUE_CLIENT_STATUS);
      assert.equal(store.getAccounts()[0].decay.readAt, NOW + DAY);
    });
  });
});
