'use strict';

// Daily Records (GLOSSARY.md, docs/adr/0001-stats-from-daily-records.md):
// the pure building blocks in lib/dailyRecords.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { installElectronStub } = require('./helpers/stubs');

installElectronStub();
const { foldGame, buildDayRecord } = require('../lib/dailyRecords');

const game = (queueId, { win = true, remake = false, durationSec = 1800 } = {}) => ({ queueId, win, remake, durationSec });

test('folding games into a day', async (t) => {
  await t.test('wins, losses and seconds add up per Queue', () => {
    const queues = {};
    foldGame(queues, game(420, { win: true, durationSec: 1500 }));
    foldGame(queues, game(420, { win: false, durationSec: 2000 }));
    foldGame(queues, game(450, { win: true, durationSec: 1200 }));
    assert.deepEqual(queues, {
      solo: { games: 2, wins: 1, losses: 1, seconds: 3500 },
      q450: { games: 1, wins: 1, losses: 0, seconds: 1200 },
    });
  });

  await t.test('a remake counts in games and time but not in W/L', () => {
    const queues = {};
    foldGame(queues, game(440, { win: false, remake: true, durationSec: 210 }));
    assert.deepEqual(queues, { flex: { games: 1, wins: 0, losses: 0, seconds: 210 } });
  });

  await t.test('Ranked 5s uses its learned queue id; an unusable queue id is Other', () => {
    const queues = {};
    foldGame(queues, game(6200), [6200]);
    foldGame(queues, game(undefined));
    foldGame(queues, game(-3));
    assert.deepEqual(Object.keys(queues).sort(), ['fives', 'other']);
    assert.equal(queues.other.games, 2);
  });

  await t.test('a missing or bad duration adds no time', () => {
    const queues = {};
    foldGame(queues, game(420, { durationSec: NaN }));
    foldGame(queues, game(420, { durationSec: -5 }));
    assert.equal(queues.solo.seconds, 0);
    assert.equal(queues.solo.games, 2);
  });
});

test('building a day record', async (t) => {
  await t.test('rank comes from the league entries; an unranked queue is null, never 0', () => {
    const record = buildDayRecord({
      games: [game(420)],
      solo: { tier: 'GOLD', rank: 'II', lp: 57, wins: 10, losses: 9 },
      flex: null,
    });
    assert.deepEqual(record.rank, { solo: { tier: 'GOLD', division: 'II', lp: 57 }, flex: null, fives: null });
    assert.deepEqual(record.queues.solo, { games: 1, wins: 1, losses: 0, seconds: 1800 });
  });

  await t.test('Ranked 5s has LP, so its rank is kept too', () => {
    const record = buildDayRecord({ games: [], fives: { tier: 'EMERALD', rank: 'III', lp: 8 } });
    assert.deepEqual(record.rank, { solo: null, flex: null, fives: { tier: 'EMERALD', division: 'III', lp: 8 } });
  });

  await t.test('apex tiers have no division; an unknown tier is no reading', () => {
    const record = buildDayRecord({ games: [], solo: { tier: 'MASTER', rank: 'I', lp: 120 }, flex: { tier: 'WOOD', rank: 'I', lp: 1 } });
    assert.deepEqual(record.rank, { solo: { tier: 'MASTER', division: null, lp: 120 }, flex: null, fives: null });
    assert.deepEqual(record.queues, {});
  });
});

// Rank readings from the per-game LP log, so the first tracked day's games
// count as LP gained (ranksFromLpLog, fillFromLpLogAndMatchCache).
test('rank readings from the LP log', async (t) => {
  const { ranksFromLpLog, fillFromLpLogAndMatchCache, readDailyRecords, writeDayRecord } = require('../lib/dailyRecords');
  const at = (day, hour) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, hour).getTime(); };
  const snap = (tier, division, leaguePoints) => ({ tier, division, leaguePoints, wins: 1, losses: 1 });
  const entry = (queue, day, hour, pre, post) => ({ queue, capturedAt: at(day, hour), pre, post });
  const d4 = (lp) => ({ tier: 'DIAMOND', division: 'IV', lp });

  await t.test("a day's close is its last game's after; the day before gets the first game's before", () => {
    const out = ranksFromLpLog([
      entry('flex', '2026-12-09', 20, snap('DIAMOND', 'IV', 24), snap('DIAMOND', 'IV', 45)),
      entry('flex', '2026-12-09', 18, snap('DIAMOND', 'IV', 0), snap('DIAMOND', 'IV', 24)),
    ]);
    assert.deepEqual(out, { '2026-12-09': { flex: d4(45) }, '2026-12-08': { flex: d4(0) } });
  });

  await t.test("a logged close on the day before wins over the next day's before", () => {
    const out = ranksFromLpLog([
      entry('solo', '2026-12-08', 20, snap('GOLD', 'II', 10), snap('GOLD', 'II', 30)),
      entry('solo', '2026-12-09', 20, snap('GOLD', 'II', 28), snap('GOLD', 'II', 50)),
    ]);
    assert.equal(out['2026-12-08'].solo.lp, 30);
    assert.equal(out['2026-12-07'].solo.lp, 10);
  });

  await t.test('no queue means Solo/Duo; apex tiers have no division; bad entries are skipped', () => {
    const out = ranksFromLpLog([
      { capturedAt: at('2026-12-09', 12), pre: null, post: snap('MASTER', 'NA', 83) },
      { queue: 'aram', capturedAt: at('2026-12-09', 13), post: snap('GOLD', 'I', 1) },
      { queue: 'flex', capturedAt: 0, post: snap('GOLD', 'I', 1) },
      { queue: 'flex', capturedAt: at('2026-12-09', 14), post: snap('WOOD', 'I', 1) },
      null,
    ]);
    assert.deepEqual(out, { '2026-12-09': { solo: { tier: 'MASTER', division: null, lp: 83 } } });
    assert.deepEqual(ranksFromLpLog(undefined), {});
  });

  await t.test("a day whose first game has no before gives the day before nothing, not a later game's mid-day rank", () => {
    const out = ranksFromLpLog([
      entry('flex', '2026-12-09', 10, null, snap('GOLD', 'IV', 0)),
      entry('flex', '2026-12-09', 12, snap('GOLD', 'IV', 0), snap('GOLD', 'IV', 20)),
    ]);
    assert.deepEqual(out, { '2026-12-09': { flex: { tier: 'GOLD', division: 'IV', lp: 20 } } });
  });

  await t.test("a full log's oldest day may have lost its first games: no before from it", () => {
    const { MAX_LOG_ENTRIES } = require('../lib/lpLog');
    const log = [];
    for (let i = 0; i < MAX_LOG_ENTRIES; i++) {
      const day = i < 2 ? '2026-12-01' : '2026-12-05';
      log.push({ queue: 'solo', capturedAt: at(day, 1) + i * 60000, pre: snap('GOLD', 'II', i), post: snap('GOLD', 'II', i + 1) });
    }
    const out = ranksFromLpLog(log);
    assert.equal(out['2026-11-30'], undefined);
    assert.equal(out['2026-12-04'].solo.lp, 2);
    assert.equal(out['2026-12-01'].solo.lp, 2);
    assert.equal(ranksFromLpLog(log.slice(1))['2026-11-30'].solo.lp, 1, 'a log with room to spare keeps it');
  });

  await t.test('a full log counts its unusable entries too: it has still dropped older ones', () => {
    const { MAX_LOG_ENTRIES } = require('../lib/lpLog');
    const log = [{ queue: 'solo', capturedAt: at('2026-12-01', 1), pre: snap('GOLD', 'II', 0), post: snap('GOLD', 'II', 20) }];
    while (log.length < MAX_LOG_ENTRIES) log.push({ queue: 'aram', capturedAt: at('2026-12-02', 1) });
    assert.equal(ranksFromLpLog(log)['2026-11-30'], undefined, 'one usable entry, but the log is full');
    assert.equal(ranksFromLpLog(log.slice(0, -1))['2026-11-30'].solo.lp, 0);
  });

  await t.test('fills only days and Queues with no reading, and reports what changed', () => {
    writeDayRecord('acct', '2026-12-09', { queues: { flex: { games: 1, wins: 1, losses: 0, seconds: 1721 } }, rank: { solo: null, flex: d4(24), fives: null } });
    const lpLog = [entry('flex', '2026-12-09', 18, snap('DIAMOND', 'IV', 0), snap('DIAMOND', 'IV', 20))];
    const changed = fillFromLpLogAndMatchCache([{ id: 'acct', lpLog }]);
    assert.deepEqual(changed.acct['2026-12-08'], { queues: {}, rank: { solo: null, flex: d4(0), fives: null } });
    assert.deepEqual(Object.keys(changed.acct).sort(), ['2026-12-08', '2026-12-09'], 'and the game itself on its day');
    const days = readDailyRecords().records.acct;
    assert.deepEqual(days['2026-12-09'].rank.flex, d4(24), "a refresh's reading is never replaced");
    assert.equal(days['2026-12-09'].queues.flex.games, 1);
    assert.deepEqual(fillFromLpLogAndMatchCache([{ id: 'acct', lpLog }]), {}, 'a second run changes nothing');
  });
});

// Each captured game's rank, saved per day for the rank progression chart
// (gameRanksFromLpLog, and gameRanks in fillFromLpLogAndMatchCache / writeDayRecord
// / backups).
test('per-game ranks from the LP log', async (t) => {
  const { gameRanksFromLpLog, fillFromLpLogAndMatchCache, readDailyRecords, writeDayRecord, sanitizeRecords } = require('../lib/dailyRecords');
  const at = (day, hour) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, hour).getTime(); };
  const snap = (tier, division, leaguePoints) => ({ tier, division, leaguePoints, wins: 1, losses: 1 });
  const logged = (hour, lp, over = {}) => ({ queue: 'solo', capturedAt: at('2026-12-09', hour), gameId: 700 + hour, lpChange: 20, pre: snap('GOLD', 'II', lp - 20), post: snap('GOLD', 'II', lp), ...over });
  const puuid = 'P1';
  const cached = (gameId, over = {}) => ({
    [`OC1_${gameId}:${puuid}`]: { championName: 'Jinx', win: true, kills: 11, deaths: 4, assists: 7, durationSec: 1361, cs: 245, vision: 15, teamKills: 32, opponentChampion: 'Lucian', patch: '16.23', ...over },
  });

  await t.test("each game's rank after it, its match and its figures from the match cache; remakes left out", () => {
    const out = gameRanksFromLpLog([logged(18, 46), logged(19, 46, { remake: true })], { region: 'oce', puuid, matchCache: cached(718) });
    assert.deepEqual(out, { '2026-12-09': [{
      queue: 'solo', at: at('2026-12-09', 18), tier: 'GOLD', division: 'II', lp: 46, lpChange: 20, matchId: 'OC1_718',
      figures: { champion: 'Jinx', opponent: 'Lucian', win: true, kills: 11, deaths: 4, assists: 7, cs: 245, vision: 15, teamKills: 32, durationSec: 1361, patch: '16.23' },
    }] });
  });

  await t.test('LP change is kept whole, as a backup keeps it', () => {
    const out = gameRanksFromLpLog([logged(18, 46, { lpChange: 19.6 })]);
    assert.equal(out['2026-12-09'][0].lpChange, 20);
    const clean = sanitizeRecords({ x: { '2026-12-09': { queues: {}, rank: {}, gameRanks: out['2026-12-09'] } } });
    assert.equal(clean.x['2026-12-09'].gameRanks[0].lpChange, 20, 'unchanged by a round trip');
  });

  await t.test('across a promotion, the LP change comes from the ranks before and after, as the LP log counts it', () => {
    // The League Client gives no LP change across a division: Gold II 90 -> Gold I 8 is +18.
    const promo = logged(18, 8, { lpChange: null, promoted: true, pre: snap('GOLD', 'II', 90), post: snap('GOLD', 'I', 8) });
    assert.equal(gameRanksFromLpLog([promo])['2026-12-09'][0].lpChange, 18);
    const placement = logged(19, 0, { lpChange: null, pre: null, post: snap('GOLD', 'IV', 0) });
    assert.equal(gameRanksFromLpLog([placement])['2026-12-09'][0].lpChange, null, 'no rank before: unknown, and the LP log skips it too');
  });

  await t.test('a match cached before the figures were kept gives no figures (the chart fetches it)', () => {
    const old = { 'OC1_718:P1': { championName: 'Jinx', win: true, kills: 1, deaths: 1, assists: 1 } };
    assert.equal(gameRanksFromLpLog([logged(18, 46)], { region: 'oce', puuid, matchCache: old })['2026-12-09'][0].figures, null);
    assert.equal(gameRanksFromLpLog([logged(18, 46)])['2026-12-09'][0].matchId, null, 'no region: no match id');
  });

  await t.test('saved once, figures added when the match arrives later, kept by a refresh', () => {
    const account = { id: 'g1', region: 'oce', cache: { puuid }, lpLog: [logged(18, 46)] };
    fillFromLpLogAndMatchCache([account], {});
    let day = readDailyRecords().records.g1['2026-12-09'];
    assert.equal(day.gameRanks.length, 1);
    assert.equal(day.gameRanks[0].figures, null);

    const changed = fillFromLpLogAndMatchCache([account], cached(718));
    assert.equal(changed.g1['2026-12-09'].gameRanks[0].figures.champion, 'Jinx');
    assert.deepEqual(fillFromLpLogAndMatchCache([account], cached(718)), {}, 'nothing new: nothing written');

    const saved = writeDayRecord('g1', '2026-12-09', { queues: {}, rank: { solo: { tier: 'GOLD', division: 'II', lp: 46 }, flex: null, fives: null } });
    day = readDailyRecords().records.g1['2026-12-09'];
    assert.equal(day.gameRanks.length, 1, "a refresh doesn't drop the day's games");
    assert.deepEqual(saved, day, 'the saved record is returned');
  });

  await t.test('a backup: entries checked field by field, merged with ours', () => {
    const good = { queue: 'flex', at: 5, tier: 'GOLD', division: 'I', lp: 3, lpChange: 12, matchId: 'OC1_1', figures: { champion: 'Jinx', win: true, kills: 1, patch: '16.2' } };
    const clean = sanitizeRecords({ x: { '2026-12-01': { queues: {}, rank: {}, gameRanks: [
      good,
      { ...good, queue: 'aram' },
      { ...good, at: -1 },
      { ...good, tier: 'WOOD' },
      { ...good, at: 6, matchId: '<script>', figures: { champion: '<img>' } },
    ] } } });
    const list = clean.x['2026-12-01'].gameRanks;
    assert.equal(list.length, 2);
    assert.equal(list[0].figures.champion, 'Jinx');
    assert.equal(list[0].figures.cs, null);
    assert.equal(list[1].matchId, null);
    assert.equal(list[1].figures, null);
    assert.equal(sanitizeRecords({ x: { '2026-12-02': { queues: {}, rank: {}, gameRanks: [good] } } }).x['2026-12-02'].gameRanks.length, 1, 'a day with only games is kept');
  });

  await t.test("when the refresh read the rank: saved, kept by the fill, checked in a backup", () => {
    const { buildDayRecord } = require('../lib/dailyRecords');
    const solo = { tier: 'GOLD', rank: 'II', lp: 30 };
    const rec = buildDayRecord({ games: [], solo, at: at('2026-12-10', 14) });
    assert.equal(rec.rankAt, at('2026-12-10', 14));
    assert.equal('rankAt' in buildDayRecord({ games: [], solo }), false, 'no time given: none saved');

    writeDayRecord('t1', '2026-12-10', rec);
    fillFromLpLogAndMatchCache([{ id: 't1', lpLog: [{ ...logged(18, 46), capturedAt: at('2026-12-10', 18) }] }]);
    const day = readDailyRecords().records.t1['2026-12-10'];
    assert.equal(day.gameRanks.length, 1);
    assert.equal(day.rankAt, at('2026-12-10', 14), 'adding a game keeps the time');

    const clean = sanitizeRecords({ x: { '2026-12-10': { ...rec, rankAt: 'soon' }, '2026-12-11': rec } });
    assert.equal('rankAt' in clean.x['2026-12-10'], false);
    assert.equal(clean.x['2026-12-11'].rankAt, rec.rankAt);
  });
});

// Every ranked game in match history, saved per day so the chart can
// estimate the games the LP log missed (rankedGamesFromMatchCache, and
// rankedGames in fillFromLpLogAndMatchCache / writeDayRecord / backups).
test('ranked games from the match cache', async (t) => {
  const { rankedGamesFromMatchCache, fillFromLpLogAndMatchCache, readDailyRecords, writeDayRecord, sanitizeRecords } = require('../lib/dailyRecords');
  const at = (day, hour) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, hour).getTime(); };
  const entry = (queueId, hour, over = {}) => ({
    championName: 'Jinx', win: true, kills: 1, deaths: 2, assists: 3, queueId, gameEndTimestamp: at('2026-12-10', hour), remake: false,
    durationSec: 1500, cs: 150, vision: 12, teamKills: 20, opponentChampion: null, patch: '16.24', ...over,
  });
  const cache = {
    'OC1_1:P1': entry(420, 10),
    'OC1_2:P1': entry(440, 11, { win: false }),
    'OC1_3:P1': entry(450, 12), // ARAM: not ranked
    'OC1_4:P1': entry(420, 13, { remake: true }),
    'OC1_5:P2': entry(420, 14), // another Account
    'OC1_6:P1': entry(2400, 15), // a learned Ranked 5s queue id
    'OC1_7:P1': { championName: 'Ahri', win: true, queueId: 420, gameEndTimestamp: at('2026-12-10', 9) }, // cached before figures were kept
  };

  await t.test("one Account's ranked games by day, oldest first; remakes, other Queues and other Accounts left out", () => {
    const out = rankedGamesFromMatchCache(cache, 'P1', [2400]);
    assert.deepEqual(out['2026-12-10'].map((g) => [g.matchId, g.queue, g.win]), [
      ['OC1_7', 'solo', true], ['OC1_1', 'solo', true], ['OC1_2', 'flex', false], ['OC1_6', 'fives', true],
    ]);
    assert.equal(out['2026-12-10'][1].figures.champion, 'Jinx');
    assert.equal(out['2026-12-10'][0].figures, null);
    assert.deepEqual(rankedGamesFromMatchCache(cache, null), {});
  });

  await t.test('saved by the fill, never shrunk, kept by a refresh and checked in a backup', () => {
    const account = { id: 'r1', region: 'oce', cache: { puuid: 'P1' }, lpLog: [] };
    const changed = fillFromLpLogAndMatchCache([account], cache, [2400]);
    assert.equal(changed.r1['2026-12-10'].rankedGames.length, 4);
    assert.deepEqual(fillFromLpLogAndMatchCache([account], cache, [2400]), {}, 'nothing new: nothing written');
    fillFromLpLogAndMatchCache([account], {}, [2400]);
    assert.equal(readDailyRecords().records.r1['2026-12-10'].rankedGames.length, 4, 'a pruned cache drops nothing saved');

    writeDayRecord('r1', '2026-12-10', { queues: {}, rank: { solo: null, flex: null, fives: null }, rankAt: at('2026-12-10', 16) });
    const day = readDailyRecords().records.r1['2026-12-10'];
    assert.equal(day.rankedGames.length, 4, "a refresh doesn't drop them");

    const clean = sanitizeRecords({ x: { '2026-12-10': { queues: {}, rank: {}, rankedGames: [
      ...day.rankedGames,
      { ...day.rankedGames[0], matchId: '<script>' },
      { ...day.rankedGames[0], queue: 'aram' },
    ] } } });
    assert.deepEqual(clean.x['2026-12-10'].rankedGames, day.rankedGames);
  });
});
