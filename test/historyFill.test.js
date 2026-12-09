'use strict';

// The background history fill (lib/historyFill.js), driven one page at a
// time against a stubbed fetchMatchPage and a temp userData.

process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub } = require('./helpers/stubs');

const { userDataDir } = installElectronStub();
const store = require('../lib/store');
const { createHistoryFill } = require('../lib/historyFill');
const { readDailyRecords, writeDayRecord } = require('../lib/dailyRecords');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
// 2026-03-05 14:00 Sydney.
const NOW = Date.UTC(2026, 2, 5, 3, 0);

// Newest-first match history: `n` games, one every `spacingH` hours back
// from NOW, alternating Solo/Duo wins and ARAM losses.
function makeHistory(n, spacingH = 7) {
  return Array.from({ length: n }, (_, i) => ({
    matchId: `OC1_${1000 - i}`,
    queueId: i % 2 ? 450 : 420,
    win: i % 2 === 0,
    remake: false,
    durationSec: 1800,
    gameEndTimestamp: NOW - (i + 1) * spacingH * HOUR,
  }));
}

// Behaves like lib/riotApi/matches.js fetchMatchPage: optional startTime /
// endTime (epoch seconds, on game start), then start/count over what's left.
function fakeRiot(history) {
  const riot = {
    calls: [],
    failWith: null,
    fetchMatchPage: async (opts) => {
      riot.calls.push(opts);
      if (riot.failWith) throw riot.failWith;
      const startedAt = (m) => (m.gameEndTimestamp - m.durationSec * 1000) / 1000;
      const window = history.filter((m) =>
        (opts.startTime == null || startedAt(m) >= opts.startTime) && (opts.endTime == null || startedAt(m) < opts.endTime));
      const ids = window.slice(opts.start, opts.start + opts.count);
      for (const m of ids) opts.cache[`${m.matchId}:${opts.puuid}`] = m;
      return { matches: ids, requestedCount: ids.length };
    },
  };
  return riot;
}

let clock = NOW;
function makeFill(riot, extra = {}) {
  const progress = [];
  const fill = createHistoryFill({
    fetchMatchPage: riot.fetchMatchPage,
    now: () => clock,
    sleep: async () => {},
    onProgress: (p) => progress.push(p),
    pageSize: 10,
    ...extra,
  });
  return { fill, progress };
}

async function drain(fill, max = 100) {
  for (let i = 0; i < max; i++) {
    const r = await fill.step();
    if (r !== 'page') return r;
  }
  throw new Error('fill never finished');
}

function reset({ accounts = [{ id: 'a1', riotId: 'A#1', region: 'oce', cache: { puuid: 'p1' } }] } = {}) {
  for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  clock = NOW;
  store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-k' });
  store.saveAccounts(accounts);
}

const totals = (days) => {
  const t = { games: 0, wins: 0, losses: 0, seconds: 0 };
  for (const rec of Object.values(days || {})) {
    for (const q of Object.values(rec.queues)) for (const k of Object.keys(t)) t[k] += q[k];
  }
  return t;
};

test('fills past days to the end of history and marks the Account done', async () => {
  reset();
  const history = makeHistory(30); // reaches back ~9 days
  const riot = fakeRiot(history);
  const { fill, progress } = makeFill(riot);
  assert.equal(await drain(fill), 'idle');

  const days = readDailyRecords().records.a1;
  const pastGames = history.filter((m) => new Date(m.gameEndTimestamp).getDate() !== 5);
  assert.equal(totals(days).games, pastGames.length, 'every game before today, once');
  assert.equal(days['2026-03-05'], undefined, 'today belongs to the refresh, not the fill');
  assert.deepEqual(days['2026-03-04'].queues.solo, { games: 2, wins: 2, losses: 0, seconds: 3600 });
  assert.equal(days['2026-03-04'].queues.q450.losses, 1);
  assert.deepEqual(progress[progress.length - 1], { accountsDone: 1, accountsTotal: 1, gamesScanned: pastGames.length, paused: false, pauseReason: null });
  const calls = riot.calls.length;
  assert.equal(await fill.step(), 'idle');
  assert.equal(riot.calls.length, calls, 'a done Account costs no more calls');
});

test('never writes rank: a day the refresh wrote keeps its rank, filled days have none', async () => {
  reset();
  const gold = { tier: 'GOLD', division: 'II', lp: 40 };
  writeDayRecord('a1', '2026-03-05', { queues: {}, rank: { solo: gold, flex: null, fives: null } });
  const { fill } = makeFill(fakeRiot(makeHistory(12)));
  await drain(fill);
  const days = readDailyRecords().records.a1;
  assert.deepEqual(days['2026-03-05'].rank.solo, gold);
  for (const [day, rec] of Object.entries(days)) {
    if (day !== '2026-03-05') assert.deepEqual(rec.rank, { solo: null, flex: null, fives: null }, day);
  }
});

test('a restart resumes from the cursor without counting a game twice', async () => {
  reset();
  const history = makeHistory(35);
  const first = makeFill(fakeRiot(history)).fill;
  assert.equal(await first.step(), 'page');
  assert.equal(await first.step(), 'page');
  const riot = fakeRiot(history);
  const second = makeFill(riot).fill; // a new process: only the file carries over
  await drain(second);
  assert.equal(riot.calls[0].start, 20, 'carries on from the third page');
  const pastGames = history.filter((m) => new Date(m.gameEndTimestamp).getDate() !== 5);
  assert.equal(totals(readDailyRecords().records.a1).games, pastGames.length);
});

test('an expired key pauses the fill; saving a key resumes it', async () => {
  reset();
  const riot = fakeRiot(makeHistory(25));
  const { fill, progress } = makeFill(riot);
  assert.equal(await fill.step(), 'page');
  riot.failWith = Object.assign(new Error('EXPIRED_KEY'), { code: 401 });
  assert.equal(await fill.step(), 'paused');
  assert.equal(progress[progress.length - 1].paused, true);
  assert.equal(progress[progress.length - 1].pauseReason, 'expiredKey');
  const calls = riot.calls.length;
  assert.equal(await fill.step(), 'paused');
  assert.equal(riot.calls.length, calls, 'no calls while paused');

  riot.failWith = null;
  fill.resume();
  assert.equal(progress[progress.length - 1].paused, false);
  assert.equal(await drain(fill), 'idle');
});

test('no API key at all pauses with its own reason', async () => {
  reset();
  store.saveSettings({ ...store.getSettings(), apiKey: '' });
  const riot = fakeRiot(makeHistory(5));
  const { fill, progress } = makeFill(riot);
  assert.equal(await fill.step(), 'paused');
  assert.equal(riot.calls.length, 0);
  assert.equal(progress[progress.length - 1].pauseReason, 'noKey');
});

test('a 403 pauses too; other errors and half-loaded pages retry without moving on', async () => {
  reset();
  const history = makeHistory(25);
  const riot = fakeRiot(history);
  const { fill } = makeFill(riot);
  riot.failWith = Object.assign(new Error('RATE_LIMITED'), { code: 429 });
  assert.equal(await fill.step(), 'error');
  riot.failWith = null;
  const realPage = riot.fetchMatchPage;
  riot.fetchMatchPage = async (opts) => { const p = await realPage(opts); return { ...p, matches: p.matches.slice(1) }; };
  const half = makeFill(riot).fill;
  assert.equal(await half.step(), 'error', 'some details missing: the page is unknown, not empty');
  assert.equal(totals(readDailyRecords().records.a1).games, 0);
  riot.fetchMatchPage = realPage;
  riot.failWith = Object.assign(new Error('EXPIRED_KEY'), { code: 403 });
  assert.equal(await makeFill(riot).fill.step(), 'paused');
});

test('waits while a user refresh is running', async () => {
  reset();
  const riot = fakeRiot(makeHistory(5));
  const { fill } = makeFill(riot);
  fill.refreshStarted();
  assert.equal(await fill.step(), 'busy');
  assert.equal(riot.calls.length, 0);
  fill.refreshFinished();
  assert.equal(await fill.step(), 'page');
});

test('a day that already had games (a restore, or a capped refresh) is rebuilt from match history, not counted twice', async () => {
  reset();
  const history = makeHistory(30);
  const gold = { tier: 'GOLD', division: 'I', lp: 2 };
  writeDayRecord('a1', '2026-03-03', { queues: { solo: { games: 1, wins: 1, losses: 0, seconds: 9 } }, rank: { solo: gold, flex: null, fives: null } });
  const { fill } = makeFill(fakeRiot(history));
  await drain(fill);
  const day = readDailyRecords().records.a1['2026-03-03'];
  const thirdGames = history.filter((m) => new Date(m.gameEndTimestamp).getDate() === 3);
  assert.ok(thirdGames.length > 1);
  assert.equal(totals({ x: day }).games, thirdGames.length, 'every game of the 3rd, once');
  assert.deepEqual(day.rank.solo, gold, 'rank kept');
});

test('a restored day older than Riot has history for is kept as it was', async () => {
  reset();
  const restored = { queues: { solo: { games: 9, wins: 9, losses: 0, seconds: 9 } }, rank: { solo: null, flex: null, fives: null } };
  writeDayRecord('a1', '2024-01-03', restored);
  const { fill } = makeFill(fakeRiot(makeHistory(30)));
  await drain(fill);
  assert.deepEqual(readDailyRecords().records.a1['2024-01-03'], restored);
});

test('after midnight, the days since the fill began are rebuilt from match history, rank kept', async () => {
  reset();
  const history = makeHistory(20);
  const { fill } = makeFill(fakeRiot(history));
  await drain(fill);
  // The 5th's refresh wrote a partial day (one game) with its rank...
  const gold = { tier: 'GOLD', division: 'I', lp: 2 };
  writeDayRecord('a1', '2026-03-05', { queues: { solo: { games: 1, wins: 1, losses: 0, seconds: 1800 } }, rank: { solo: gold, flex: null, fives: null } });
  // ...then more was played that evening, and it's now the 6th.
  const later = [
    { matchId: 'OC1_2001', queueId: 450, win: true, remake: false, durationSec: 1200, gameEndTimestamp: NOW + 8 * HOUR },
    { matchId: 'OC1_2000', queueId: 420, win: false, remake: true, durationSec: 240, gameEndTimestamp: NOW + 6 * HOUR },
  ];
  history.unshift(...later);
  clock = NOW + DAY;
  assert.equal(await drain(fill), 'idle');
  const day = readDailyRecords().records.a1['2026-03-05'];
  const fifthGames = history.filter((m) => new Date(m.gameEndTimestamp).getDate() === 5);
  assert.equal(totals({ x: day }).games, fifthGames.length, 'every game of the 5th, from match history');
  assert.deepEqual(day.queues.solo.losses, 0, 'the remake is time, not a loss');
  assert.deepEqual(day.rank.solo, gold);
});

test('after midnight with no key or an expired key, the days the refresh wrote are kept until the fill can rebuild them', async () => {
  for (const pause of ['noKey', 'expiredKey']) {
    reset();
    const history = makeHistory(20);
    const riot = fakeRiot(history);
    const { fill } = makeFill(riot);
    await drain(fill);
    const partial = { queues: { solo: { games: 1, wins: 1, losses: 0, seconds: 1800 } }, rank: { solo: null, flex: null, fives: null } };
    writeDayRecord('a1', '2026-03-05', partial);
    clock = NOW + DAY;
    if (pause === 'noKey') store.saveSettings({ ...store.getSettings(), apiKey: '' });
    else riot.failWith = Object.assign(new Error('EXPIRED_KEY'), { code: 401 });
    assert.equal(await fill.step(), 'paused');
    assert.deepEqual(readDailyRecords().records.a1['2026-03-05'], partial, `${pause}: the 5th keeps its games`);
  }
});

test('a key that expires part-way through a forward window leaves every day as the refresh wrote it', async () => {
  reset();
  const history = makeHistory(10);
  const riot = fakeRiot(history);
  const { fill } = makeFill(riot);
  await drain(fill);
  // The refresh wrote 14 games for the 5th; Riot has 15, more than a page.
  const written = { queues: { solo: { games: 14, wins: 14, losses: 0, seconds: 14 * 600 } }, rank: { solo: null, flex: null, fives: null } };
  writeDayRecord('a1', '2026-03-05', written);
  history.unshift(...Array.from({ length: 15 }, (_, i) => ({
    matchId: `OC1_${4000 - i}`, queueId: 420, win: true, remake: false, durationSec: 600,
    gameEndTimestamp: NOW + 9 * HOUR - i * 10 * 60 * 1000,
  })));
  clock = NOW + DAY;
  assert.equal(await fill.step(), 'page', 'the first page of the window');
  riot.failWith = Object.assign(new Error('EXPIRED_KEY'), { code: 401 });
  assert.equal(await fill.step(), 'paused');
  assert.deepEqual(readDailyRecords().records.a1['2026-03-05'], written, 'not part of a page');
  riot.failWith = null;
  fill.resume();
  assert.equal(await drain(fill), 'idle');
  const fifthGames = history.filter((m) => new Date(m.gameEndTimestamp).getDate() === 5);
  assert.equal(totals({ x: readDailyRecords().records.a1['2026-03-05'] }).games, fifthGames.length, 'then every game, once');
});

test('a forward window that runs over several pages clears each day once, not again on a later page', async () => {
  reset();
  // 25 games on the 5th, after the fill began, so the window takes 3 pages.
  const history = makeHistory(10);
  const { fill } = makeFill(fakeRiot(history));
  await drain(fill);
  const evening = Array.from({ length: 25 }, (_, i) => ({
    matchId: `OC1_${3000 - i}`, queueId: 420, win: true, remake: false, durationSec: 600,
    gameEndTimestamp: NOW + 9 * HOUR - i * 10 * 60 * 1000,
  }));
  history.unshift(...evening);
  clock = NOW + DAY;
  assert.equal(await drain(fill), 'idle');
  const fifthGames = history.filter((m) => new Date(m.gameEndTimestamp).getDate() === 5);
  assert.equal(totals({ x: readDailyRecords().records.a1['2026-03-05'] }).games, fifthGames.length);
});

test('progress counts only Accounts with a known puuid and survives a restart', async () => {
  reset({ accounts: [
    { id: 'a1', riotId: 'A#1', region: 'oce', cache: { puuid: 'p1' } },
    { id: 'a2', riotId: 'B#1', region: 'oce', cache: null },
  ] });
  const { fill } = makeFill(fakeRiot(makeHistory(8)));
  await drain(fill);
  const again = makeFill(fakeRiot([])).fill;
  const p = again.getProgress();
  assert.equal(p.accountsTotal, 1);
  assert.equal(p.accountsDone, 1);
  assert.ok(p.gamesScanned > 0);
});
