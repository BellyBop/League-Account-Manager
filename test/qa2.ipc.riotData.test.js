'use strict';

process.env.TZ = 'Australia/Sydney';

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
