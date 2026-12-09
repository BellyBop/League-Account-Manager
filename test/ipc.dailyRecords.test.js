'use strict';

// Daily Records written by the refresh (riot:fetch) into a temp userData
// dailyRecords.json, read back through stats:get, and pruned for deleted
// Accounts on start-up.

process.env.TZ = 'Australia/Sydney';

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('Daily Records: written on refresh', () => {
  freshWorld();

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

  const { invoke, userDataDir } = installElectronStub();

  const HOUR = 3600 * 1000;
  const NOW = Date.UTC(2026, 2, 5, 3, 0); // 14:00 Sydney, 2026-03-05
  const TODAY = '2026-03-05';

  const riotFake = {
    fetchImpl: null,
    REGIONS: { oce: { label: 'Oceania (OCE)' } },
    fetchAccountData: (opts) => riotFake.fetchImpl(opts),
    fetchMatchPage: async () => ({ matches: [], requestedCount: 0 }),
  };
  stubModule(fromRoot('lib/riotApi/index.js'), riotFake);

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  require('../ipc/riotDataIpc').registerRiotDataIpc();
  require('../ipc/statsIpc').registerStatsIpc();
  const { pruneDeletedAccounts } = require('../lib/dailyRecords');

  const game = (id, queueId, { win = true, remake = false, hoursAgo = 1, durationSec = 1800 } = {}) => ({
    matchId: `OC1_${id}`, queueId, win, remake, durationSec, gameEndTimestamp: NOW - hoursAgo * HOUR,
  });
  const cardData = (games, solo = { tier: 'GOLD', rank: 'II', lp: 50, wins: 1, losses: 1 }) => ({
    puuid: 'p1', ign: 'A#1', gameName: 'A', tagLine: '1', solo, flex: null, fives: null, games, fetchedAt: NOW,
  });

  function reset(t) {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-k' });
    store.saveAccounts([{ id: 'a1', accountType: 'Main', riotId: 'A#1', region: 'oce', cache: null }]);
  }

  test('a refresh writes today\'s record; a second refresh the same day overwrites it', async (t) => {
    reset(t);
    riotFake.fetchImpl = async () => cardData([game(1, 420), game(2, 450, { win: false, durationSec: 1000 })]);
    assert.equal((await invoke(ch.RIOT_FETCH, { id: 'a1' })).ok, true);
    let { records } = await invoke(ch.STATS_GET);
    assert.deepEqual(records.a1[TODAY], {
      queues: {
        solo: { games: 1, wins: 1, losses: 0, seconds: 1800 },
        q450: { games: 1, wins: 0, losses: 1, seconds: 1000 },
      },
      rank: { solo: { tier: 'GOLD', division: 'II', lp: 50 }, flex: null, fives: null },
      rankAt: NOW,
    });

    riotFake.fetchImpl = async () => cardData(
      [game(3, 420, { win: false, hoursAgo: 0.5 }), game(1, 420), game(2, 450, { win: false, durationSec: 1000 })],
      { tier: 'GOLD', rank: 'II', lp: 31, wins: 1, losses: 2 },
    );
    await invoke(ch.RIOT_FETCH, { id: 'a1' });
    ({ records } = await invoke(ch.STATS_GET));
    assert.deepEqual(Object.keys(records.a1), [TODAY], 'still one record for the day');
    assert.deepEqual(records.a1[TODAY].queues.solo, { games: 2, wins: 1, losses: 1, seconds: 3600 });
    assert.equal(records.a1[TODAY].rank.solo.lp, 31, 'the last refresh of the day is what is kept');
    assert.ok(fs.existsSync(path.join(userDataDir, 'dailyRecords.json')));
    assert.ok(!('dailyRecords' in store.getAccounts()[0]), 'kept out of accounts.json');
  });

  test("a refresh sends back the day as saved: the day's captured games kept, and when the rank was read", async (t) => {
    reset(t);
    const captured = { queue: 'solo', at: NOW - HOUR, tier: 'GOLD', division: 'II', lp: 70, lpChange: 20, matchId: null, figures: null };
    fs.writeFileSync(path.join(userDataDir, 'dailyRecords.json'), JSON.stringify({
      records: { a1: { [TODAY]: { queues: {}, rank: { solo: null, flex: null, fives: null }, gameRanks: [captured] } } },
      fill: {},
    }));
    riotFake.fetchImpl = async () => cardData([game(1, 420)]);
    const res = await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.equal(res.dailyRecord.day, TODAY);
    assert.deepEqual(res.dailyRecord.record.gameRanks, [captured], 'the renderer keeps the games it already had');
    assert.equal(res.dailyRecord.record.rankAt, NOW);
    assert.equal(res.dailyRecord.record.rank.solo.lp, 50);
  });

  test('a failed refresh writes nothing', async (t) => {
    reset(t);
    riotFake.fetchImpl = async () => { throw new Error('RATE_LIMITED'); };
    await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.deepEqual((await invoke(ch.STATS_GET)).records, {});
  });

  test('stats:get names the Queues it knows and leaves the rest to "Other"', async (t) => {
    reset(t);
    const { queueNames } = await invoke(ch.STATS_GET);
    assert.equal(queueNames.solo, 'Solo/Duo');
    assert.equal(queueNames.q450, 'ARAM');
    assert.equal(queueNames.q999999, undefined);
  });

  test('stats:get lists the current Accounts whose history fill reached the end', async (t) => {
    reset(t);
    store.saveAccounts([
      { id: 'a1', accountType: 'Main', riotId: 'A#1', region: 'oce', cache: null },
      { id: 'a2', accountType: 'Smurf', riotId: 'B#1', region: 'oce', cache: null },
    ]);
    fs.writeFileSync(path.join(userDataDir, 'dailyRecords.json'), JSON.stringify({
      records: {},
      fill: { a1: { back: { start: 870, done: true } }, a2: { back: { start: 10, done: false } }, gone: { back: { done: true } } },
    }));
    assert.deepEqual((await invoke(ch.STATS_GET)).historyComplete, ['a1']);
  });

  test('start-up pruning drops records of deleted Accounts, but never on an empty account list', async (t) => {
    reset(t);
    riotFake.fetchImpl = async () => cardData([game(1, 420)]);
    await invoke(ch.RIOT_FETCH, { id: 'a1' });
    const file = path.join(userDataDir, 'dailyRecords.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.records.gone = { [TODAY]: doc.records.a1[TODAY] };
    doc.fill = { gone: { done: true } };
    fs.writeFileSync(file, JSON.stringify(doc));

    pruneDeletedAccounts([]);
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).records.gone, 'an empty list may be an unreadable file: keep everything');
    assert.equal((await invoke(ch.STATS_GET)).records.gone, undefined, 'stats:get only serves current Accounts');

    pruneDeletedAccounts(['a1']);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(after.records), ['a1']);
    assert.deepEqual(after.fill, {});
  });
});
