'use strict';

// Second QA pass: edge cases of the v3 "seen"-based catch-up logic in
// lib/todayMatches.js (H2/M2 fixes). Same harness as todayMatches.test.js.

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
const NOW = Date.UTC(2026, 2, 5, 9, 0); // 20:00 Sydney, 2026-03-05
const YESTERDAY_TS = Date.UTC(2026, 2, 4, 12, 0);

let seq = 50000;
function match({ queueId = 420, hoursAgo = 1, win = true, remake = false, gameId, ts } = {}) {
  const id = gameId != null ? gameId : seq++;
  return { matchId: `OC1_${id}`, queueId, win, remake, gameEndTimestamp: ts != null ? ts : NOW - hoursAgo * HOUR };
}
const yesterday = (opts = {}) => match({ ...opts, ts: YESTERDAY_TS });
const page = (matches, requestedCount = matches.length) => ({ matches, requestedCount });
const account = (extra = {}) => ({ id: 'a1', region: 'oce', ...extra });
const data = (games) => ({ puuid: 'p1', games });
const soloCount = (store) => { const wl = todayWinLoss(store, []).solo; return wl.wins + wl.losses; };

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  pageCalls.length = 0;
  pageImpl = async () => { throw new Error('unexpected fetchMatchPage call'); };
}

// A fake match history (newest first) served page by page like match-v5 ids +
// details. `failDetails` holds match ids whose detail fetch "fails" (dropped
// from the page, but still counted in requestedCount, like getMatchDetails).
function history(list, { failDetails = new Set() } = {}) {
  return async ({ start, count }) => {
    const slice = list.slice(start, start + count);
    return page(slice.filter((m) => !failDetails.has(m.matchId)), slice.length);
  };
}

test('catch-up: a page that mixes new, already-seen and yesterday games', async (t) => {
  setup(t);
  const acc = account();
  const morning = [1, 2, 3, 4, 5, 6].map((i) => match({ hoursAgo: 10 + i / 10 }));
  const all1 = [...morning, yesterday()];
  pageImpl = history(all1);
  await ensureTodayMatches(acc, data(all1.slice(0, 5)), 'k', {}, []);
  assert.equal(soloCount(acc.todayMatches), 6);

  const evening = [1, 2, 3, 4, 5, 6, 7].map((i) => match({ hoursAgo: i / 10 }));
  const all2 = [...evening, ...morning, yesterday()];
  pageCalls.length = 0;
  pageImpl = history(all2);
  const store = await ensureTodayMatches(acc, data(all2.slice(0, 5)), 'k', {}, []);
  assert.equal(soloCount(store), 13, 'every game counted exactly once');
  assert.equal(new Set(store.matches.map((m) => m.matchId)).size, store.matches.length, 'no duplicates');
  assert.equal(pageCalls.length, 1);
});

test('catch-up: failure on the 2nd page after partial progress never double-counts on retry', async (t) => {
  setup(t);
  const acc = account();
  pageImpl = history([yesterday()]);
  await ensureTodayMatches(acc, data([yesterday()]), 'k', {}, []); // morning: complete, nothing played

  const day = Array.from({ length: 18 }, (_, i) => match({ hoursAgo: (i + 1) / 4, win: i % 2 === 0 }));
  const all = [...day, yesterday()];
  let calls = 0;
  const serve = history(all);
  pageImpl = async (opts) => { if (++calls === 2) throw new Error('RATE_LIMITED'); return serve(opts); };
  let store = await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
  assert.equal(store.complete, false);
  assert.equal(soloCount(store), 15, 'last-5 + first page kept');

  pageImpl = serve;
  store = await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
  assert.equal(store.complete, true);
  assert.equal(soloCount(store), 18);
  const wl = todayWinLoss(store, []).solo;
  assert.deepEqual(wl, { wins: 9, losses: 9 });
});

test('a 5s id learned mid-scan triggers exactly one rescan (bounded API cost)', async (t) => {
  setup(t);
  const FIVES = 4242;
  const acc = account({ lpLog: [{ queue: 'fives', gameId: 777, capturedAt: NOW - HOUR }] });
  const recent = [1, 2, 3, 4, 5].map((h) => match({ queueId: 450, hoursAgo: h / 10 }));
  const rest = [match({ queueId: FIVES, hoursAgo: 1 }), match({ queueId: FIVES, gameId: 777, hoursAgo: 2 }), yesterday()];
  pageImpl = history([...recent, ...rest]);
  const ids = [];
  const store = await ensureTodayMatches(acc, data(recent), 'k', {}, ids);
  assert.deepEqual(ids, [FIVES]);
  assert.equal(pageCalls.length, 2, 'one scan + one rescan');
  assert.deepEqual(todayWinLoss(store, ids).fives, { wins: 2, losses: 0 });
  assert.equal(store.fivesKey, String(FIVES));
});

test('a second id learned during the rescan does not trigger a third scan; the next refresh rebuilds', async (t) => {
  setup(t);
  const acc = account({ lpLog: [
    { queue: 'fives', gameId: 1, capturedAt: NOW - HOUR },
    { queue: 'fives', gameId: 2, capturedAt: NOW - HOUR },
  ] });
  const recent = [1, 2, 3, 4, 5].map((h) => match({ queueId: 450, hoursAgo: h / 10 }));
  const all = [...recent, match({ queueId: 5001, gameId: 1, hoursAgo: 1 }), match({ queueId: 5002, gameId: 2, hoursAgo: 2 }), yesterday()];
  pageImpl = history(all);
  const ids = [];
  await ensureTodayMatches(acc, data(recent), 'k', {}, ids);
  assert.ok(pageCalls.length <= 2, `at most two scans, got ${pageCalls.length}`);
  // Whatever was learned, the store's key must either match the ids or be
  // rebuilt on the next refresh.
  pageCalls.length = 0;
  const store = await ensureTodayMatches(acc, data(recent), 'k', {}, ids);
  assert.equal(store.fivesKey, [...ids].sort((a, b) => a - b).join(','));
  assert.deepEqual(todayWinLoss(store, ids).fives, { wins: 2, losses: 0 });
});

test('day rollover between two refreshes discards yesterday\'s seen list', async (t) => {
  setup(t);
  const acc = account();
  const g = match({ hoursAgo: 1 });
  pageImpl = history([g, yesterday()]);
  await ensureTodayMatches(acc, data([g, yesterday()]), 'k', {}, []);
  assert.ok(acc.todayMatches.seen.includes(g.matchId));
  t.mock.timers.setTime(NOW + 6 * HOUR);
  const store = await ensureTodayMatches(acc, data([g]), 'k', {}, []);
  assert.deepEqual(store.seen, []);
  assert.equal(soloCount(store), 0);
});

test('seen is capped at 300 ids', async (t) => {
  setup(t);
  const old = Array.from({ length: 300 }, (_, i) => `OC1_${i + 1}`);
  const acc = account({ todayMatches: { v: 4, date: '2026-03-05', fivesKey: '', seen: old, matches: [], complete: true } });
  const fresh = [1, 2, 3].map((h) => match({ hoursAgo: h / 10 }));
  await ensureTodayMatches(acc, data([...fresh, yesterday()]), 'k', {}, []);
  assert.equal(acc.todayMatches.seen.length, 300);
  for (const m of fresh) assert.ok(acc.todayMatches.seen.includes(m.matchId), 'newest ids are kept');
});

test(
  'a page whose match details partly failed is still committed as "seen", so those games are never counted',
  async (t) => {
    setup(t);
    const acc = account();
    const day = Array.from({ length: 8 }, (_, i) => match({ hoursAgo: (i + 1) / 4 }));
    const all = [...day, yesterday()];
    const flaky = day[6].matchId; // on the first extra page
    pageImpl = history(all, { failDetails: new Set([flaky]) });
    await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
    assert.equal(soloCount(acc.todayMatches), 7);

    // Next refresh: the detail would now resolve, but the scan never goes back.
    pageImpl = history(all);
    const store = await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
    assert.equal(soloCount(store), 8, 'the game whose detail failed is eventually counted');
  }
);

test(
  'a catch-up gap larger than the 20-match cap is never filled in later',
  { todo: 'BUG (Low): hitting MAX_EXTRA_TODAY_MATCHES commits `seen` and complete=true, so games between the cap and the earlier-seen games are skipped for the rest of the day' },
  async (t) => {
    setup(t);
    const acc = account();
    pageImpl = history([yesterday()]);
    await ensureTodayMatches(acc, data([yesterday()]), 'k', {}, []);
    const day = Array.from({ length: 30 }, (_, i) => match({ hoursAgo: (i + 1) / 4 }));
    const all = [...day, yesterday()];
    pageImpl = history(all);
    await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
    assert.equal(soloCount(acc.todayMatches), 25, 'cap reached on the first refresh (by design)');
    const store = await ensureTodayMatches(acc, data(all.slice(0, 5)), 'k', {}, []);
    assert.equal(soloCount(store), 30, 'the remaining 5 are picked up on a later refresh');
  }
);

test('a store whose fivesKey matches but seen is missing/not an array does not crash', async (t) => {
  setup(t);
  const acc = account({ todayMatches: { v: 4, date: '2026-03-05', fivesKey: '', matches: [], complete: true } });
  const g = match({ hoursAgo: 1 });
  await assert.doesNotReject(ensureTodayMatches(acc, data([g, yesterday()]), 'k', {}, []));
  assert.equal(soloCount(acc.todayMatches), 1);
});
