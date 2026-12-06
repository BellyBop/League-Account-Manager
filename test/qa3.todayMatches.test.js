'use strict';

// Third QA pass: the N3 fix in lib/todayMatches.js (a page whose match
// details only partly loaded is treated as failed). Checks retry behaviour,
// double counting and the cost/blocking impact of a detail that never loads.
// Same harness as qa2.todayMatches.test.js.

process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, fromRoot } = require('./helpers/stubs');

let pageImpl = async () => { throw new Error('fetchMatchPage not stubbed for this test'); };
const pageCalls = [];
stubModule(fromRoot('lib/riotApi.js'), {
  fetchMatchPage: (opts) => {
    pageCalls.push({ start: opts.start, count: opts.count });
    return pageImpl(opts);
  },
});

const { ensureTodayMatches, todayWinLoss } = require('../lib/todayMatches');

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 2, 5, 9, 0); // 20:00 Sydney
const YESTERDAY_TS = Date.UTC(2026, 2, 4, 12, 0);

let seq = 90000;
function match({ queueId = 420, hoursAgo = 1, win = true, ts } = {}) {
  return { matchId: `OC1_${seq++}`, queueId, win, remake: false, gameEndTimestamp: ts != null ? ts : NOW - hoursAgo * HOUR };
}
const yesterday = () => match({ ts: YESTERDAY_TS });
const account = () => ({ id: 'a1', region: 'oce' });
const data = (games) => ({ puuid: 'p1', games });
const solo = (store) => todayWinLoss(store, []).solo;

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  pageCalls.length = 0;
}

// Serves a newest-first history page by page; ids in `fail` (a Set, or a
// function of the call number) are dropped from the details but still count
// toward requestedCount, exactly like lib/riotApi.js getMatchDetails/fetchMatchPage.
function history(list, fail) {
  let call = 0;
  return async ({ start, count }) => {
    call += 1;
    const failing = typeof fail === 'function' ? fail(call) : (fail || new Set());
    const slice = list.slice(start, start + count);
    return { matches: slice.filter((m) => !failing.has(m.matchId)), requestedCount: slice.length };
  };
}

test('N3: a transient detail failure is retried on the next refresh and counted exactly once', async (t) => {
  setup(t);
  const acc = account();
  const day = Array.from({ length: 14 }, (_, i) => match({ hoursAgo: (i + 1) / 4, win: i % 3 !== 0 }));
  const all = [...day, yesterday()];
  const flaky = day[8].matchId; // first extra page
  pageImpl = history(all, (call) => (call === 1 ? new Set([flaky]) : new Set()));
  let store = await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
  assert.equal(store.complete, false);
  const partial = solo(store).wins + solo(store).losses;
  assert.equal(partial, 13, 'everything that did load is merged');

  store = await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
  assert.equal(store.complete, true);
  const expectedWins = day.filter((m) => m.win).length;
  assert.deepEqual(solo(store), { wins: expectedWins, losses: 14 - expectedWins });
  assert.equal(new Set(store.matches.map((m) => m.matchId)).size, store.matches.length, 'no duplicates');

  // A third refresh with nothing new costs nothing and changes nothing.
  pageCalls.length = 0;
  store = await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
  assert.equal(pageCalls.length, 0);
  assert.deepEqual(solo(store), { wins: expectedWins, losses: 14 - expectedWins });
});

test('N3: a failure that moves around between refreshes never double counts', async (t) => {
  setup(t);
  const acc = account();
  const day = Array.from({ length: 24 }, (_, i) => match({ hoursAgo: (i + 1) / 5, win: i % 2 === 0 }));
  const all = [...day, yesterday()];
  const plan = [new Set([day[6].matchId]), new Set([day[17].matchId]), new Set([day[22].matchId]), new Set()];
  let refresh = 0;
  for (; refresh < plan.length; refresh++) {
    const failing = plan[refresh];
    pageImpl = history(all, () => failing);
    await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
    const ids = acc.todayMatches.matches.map((m) => m.matchId);
    assert.equal(new Set(ids).size, ids.length, `no duplicates after refresh ${refresh + 1}`);
  }
  assert.deepEqual(solo(acc.todayMatches), { wins: 12, losses: 12 });
  assert.equal(acc.todayMatches.complete, true);
});

test('N3: a match whose detail never loads costs at most one page per refresh (bounded)', async (t) => {
  setup(t);
  const acc = account();
  const day = Array.from({ length: 9 }, (_, i) => match({ hoursAgo: (i + 1) / 4 }));
  const all = [...day, yesterday()];
  pageImpl = history(all, new Set([day[6].matchId]));
  for (let i = 0; i < 5; i++) {
    pageCalls.length = 0;
    await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
    assert.equal(pageCalls.length, 1, `refresh ${i + 1}: one page`);
    assert.equal(acc.todayMatches.complete, false);
  }
  assert.equal(solo(acc.todayMatches).wins, 8, 'every loadable game counted, none twice');
});

test(
  'N3: a match whose detail never loads does not hide the rest of today\'s games behind it',
  { todo: 'BUG (Medium): a permanently failing detail (match-v5 404/500 for one match, or a match where the puuid is not among participants — getMatchDetails `if (!me) continue`) makes every refresh stop at that page, so today\'s games on later pages are never counted all day (before N3 they were). Suggest: let fetchMatchPage report the failed ids; retry each a bounded number of times (or for a few refreshes), then treat it as unknown and keep paging' },
  async (t) => {
    setup(t);
    const acc = account();
    const day = Array.from({ length: 20 }, (_, i) => match({ hoursAgo: (i + 1) / 4 }));
    const all = [...day, yesterday()];
    pageImpl = history(all, new Set([day[6].matchId])); // first extra page, forever
    for (let i = 0; i < 5; i++) await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
    assert.equal(solo(acc.todayMatches).wins, 19, 'games on the second extra page are eventually counted');
  }
);

test(
  'N3: a failed detail for a game older than today (past the boundary) does not keep the day incomplete',
  { todo: 'BUG (Low): when the boundary page reaches yesterday, a failed detail for one of yesterday\'s games still trips `batch.length < requestedCount`, so complete stays false and every refresh re-pages (forever if that detail never loads). Needs the failed ids/positions from fetchMatchPage to tell whether the gap is before or after the boundary' },
  async (t) => {
    setup(t);
    const acc = account();
    const day = Array.from({ length: 7 }, (_, i) => match({ hoursAgo: (i + 1) / 4 }));
    const old = [yesterday(), yesterday(), yesterday()];
    const all = [...day, ...old];
    pageImpl = history(all, new Set([old[2].matchId]));
    await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
    assert.equal(solo(acc.todayMatches).wins, 7);
    assert.equal(acc.todayMatches.complete, true);
  }
);
