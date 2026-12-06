'use strict';

process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, fromRoot } = require('./helpers/stubs');

// lib/todayMatches.js destructures fetchMatchPage from ../lib/riotApi at load time,
// so the stub has to be in place first. `pageImpl` is swapped per test.
let pageImpl = async () => { throw new Error('fetchMatchPage not stubbed for this test'); };
const pageCalls = [];
stubModule(fromRoot('lib/riotApi.js'), {
  fetchMatchPage: (opts) => {
    pageCalls.push({ start: opts.start, count: opts.count, puuid: opts.puuid, region: opts.region });
    return pageImpl(opts);
  },
});

const { ensureTodayMatches, todayWinLoss } = require('../lib/todayMatches');

const HOUR = 60 * 60 * 1000;
// 2026-03-05 20:00 Sydney (AEDT).
const NOW = Date.UTC(2026, 2, 5, 9, 0);
const TODAY = '2026-03-05';
const YESTERDAY_TS = Date.UTC(2026, 2, 4, 12, 0); // 23:00 local on the 4th

let seq = 1000;
function match({ queueId = 420, hoursAgo = 1, win = true, remake = false, gameId, ts } = {}) {
  const id = gameId != null ? gameId : seq++;
  return { matchId: `OC1_${id}`, queueId, win, remake, gameEndTimestamp: ts != null ? ts : NOW - hoursAgo * HOUR };
}
const yesterday = (opts = {}) => match({ ...opts, ts: YESTERDAY_TS });

function page(matches, requestedCount = matches.length) {
  return { matches, requestedCount };
}

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  pageCalls.length = 0;
  pageImpl = async () => { throw new Error('unexpected fetchMatchPage call'); };
}

const account = (extra = {}) => ({ id: 'a1', region: 'oce', ...extra });
const data = (games) => ({ puuid: 'p1', games });

test('ensureTodayMatches — basics', async (t) => {
  await t.test('no recent games at all: complete, nothing counted, no paging', async (t) => {
    setup(t);
    const acc = account();
    const store = await ensureTodayMatches(acc, data([]), 'RGAPI-x', {}, []);
    assert.deepEqual(store, { v: 4, date: TODAY, fivesKey: '', seen: [], matches: [], durations: {}, complete: true });
    assert.equal(acc.todayMatches, store);
    assert.equal(pageCalls.length, 0);
  });

  await t.test('last-5 already reaches yesterday: counts today\'s ranked games only, no paging', async (t) => {
    setup(t);
    const games = [
      match({ queueId: 420, win: true }),
      match({ queueId: 440, win: false }),
      match({ queueId: 450, win: true }),            // ARAM — not counted
      match({ queueId: 420, win: true, remake: true }), // remake — not counted
      yesterday({ queueId: 420, win: false }),        // yesterday — not counted
    ];
    const store = await ensureTodayMatches(account(), data(games), 'RGAPI-x', {}, []);
    assert.equal(store.complete, true);
    assert.deepEqual(store.matches.map((m) => m.queueId), [420, 440]);
    assert.equal(pageCalls.length, 0);
    assert.deepEqual(todayWinLoss(store, []), {
      solo: { wins: 1, losses: 0 }, flex: { wins: 0, losses: 1 }, fives: { wins: 0, losses: 0 },
    });
  });

  await t.test('stored matches keep only the fields needed', async (t) => {
    setup(t);
    const g = { ...match({ queueId: 420 }), championName: 'Ahri', kills: 10 };
    const store = await ensureTodayMatches(account(), data([g, yesterday()]), 'k', {}, []);
    assert.deepEqual(Object.keys(store.matches[0]).sort(), ['gameEndTimestamp', 'matchId', 'queueId', 'win']);
  });

  await t.test('without an API key it stops early and stays incomplete', async (t) => {
    setup(t);
    const games = [1, 2, 3, 4, 5].map((h) => match({ hoursAgo: h }));
    const store = await ensureTodayMatches(account(), data(games), '', {}, []);
    assert.equal(store.complete, false);
    assert.equal(store.matches.length, 5);
    assert.equal(pageCalls.length, 0);
  });
});

test('ensureTodayMatches — pagination', async (t) => {
  await t.test('pages back from start=5 and stops at the first game from yesterday', async (t) => {
    setup(t);
    const recent = [1, 2, 3, 4, 5].map((h) => match({ hoursAgo: h }));
    pageImpl = async () => page([match({ hoursAgo: 6, queueId: 440 }), match({ hoursAgo: 7 }), yesterday(), match({ hoursAgo: 8 })]);
    const store = await ensureTodayMatches(account(), data(recent), 'k', {}, []);
    assert.deepEqual(pageCalls, [{ start: 5, count: 10, puuid: 'p1', region: 'oce' }]);
    assert.equal(store.complete, true);
    assert.equal(store.matches.length, 7, 'games after the yesterday boundary in the same batch are ignored');
  });

  await t.test('a page whose details partly failed stops the scan, and the next refresh retries it', async (t) => {
    setup(t);
    const recent = [1, 2, 3, 4, 5].map((h) => match({ hoursAgo: h / 10 }));
    const pageGames = [6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => match({ hoursAgo: h / 2 + 3 }));
    const missing = match({ hoursAgo: 11 });
    pageImpl = async () => page(pageGames, 10); // 10 IDs returned, one detail failed
    const acc = account();
    let store = await ensureTodayMatches(acc, data(recent), 'k', {}, []);
    assert.deepEqual(pageCalls.map((c) => c.start), [5]);
    assert.equal(store.complete, false, 'not marked scanned past the missing game');
    assert.equal(store.matches.length, 14);

    pageCalls.length = 0;
    pageImpl = async ({ start }) => (start === 5 ? page([...pageGames, missing], 10) : page([yesterday()], 1));
    store = await ensureTodayMatches(acc, data(recent), 'k', {}, []);
    assert.equal(store.complete, true);
    assert.equal(store.matches.length, 15, 'the previously missing game is counted, nothing double-counted');
  });

  await t.test('stops at the 20-game cap and marks the day complete', async (t) => {
    setup(t);
    const recent = [1, 2, 3, 4, 5].map((h) => match({ hoursAgo: h / 10 }));
    pageImpl = async ({ count }) => page(Array.from({ length: count }, () => match({ hoursAgo: 1 })));
    const store = await ensureTodayMatches(account(), data(recent), 'k', {}, []);
    assert.deepEqual(pageCalls.map((c) => [c.start, c.count]), [[5, 10], [15, 10]]);
    assert.equal(store.complete, true);
    assert.equal(store.matches.length, 25);

    // Complete means the next refresh doesn't page again.
    pageCalls.length = 0;
    await ensureTodayMatches(account({ todayMatches: store }), data(recent), 'k', {}, []);
    assert.equal(pageCalls.length, 0);
  });

  await t.test('an empty page (requestedCount 0) means end of history: complete', async (t) => {
    setup(t);
    const recent = [1, 2, 3, 4, 5].map((h) => match({ hoursAgo: h }));
    pageImpl = async () => page([], 0);
    const store = await ensureTodayMatches(account(), data(recent), 'k', {}, []);
    assert.equal(store.complete, true);
    assert.equal(pageCalls.length, 1);
  });

  await t.test('a short final page is followed by one more request that returns 0', async (t) => {
    setup(t);
    const recent = [1, 2, 3, 4, 5].map((h) => match({ hoursAgo: h }));
    let call = 0;
    pageImpl = async () => (++call === 1 ? page([match({ hoursAgo: 6 })], 1) : page([], 0));
    const store = await ensureTodayMatches(account(), data(recent), 'k', {}, []);
    assert.deepEqual(pageCalls.map((c) => c.start), [5, 6]);
    assert.equal(store.complete, true);
    assert.equal(store.matches.length, 6);
  });

  await t.test('a failed page does NOT mark the day complete, and the next refresh retries', async (t) => {
    setup(t);
    const recent = [1, 2, 3, 4, 5].map((h) => match({ hoursAgo: h }));
    pageImpl = async () => { throw new Error('RATE_LIMITED'); };
    const acc = account();
    const store = await ensureTodayMatches(acc, data(recent), 'k', {}, []);
    assert.equal(store.complete, false);
    assert.equal(store.matches.length, 5);

    pageImpl = async () => page([yesterday()]);
    const again = await ensureTodayMatches(acc, data(recent), 'k', {}, []);
    assert.equal(again.complete, true);
    assert.equal(pageCalls.length, 2);
  });

  await t.test('a failure on the second page keeps the first page\'s games and stays incomplete', async (t) => {
    setup(t);
    const recent = [1, 2, 3, 4, 5].map((h) => match({ hoursAgo: h / 10 }));
    let call = 0;
    pageImpl = async () => {
      if (++call === 1) return page(Array.from({ length: 10 }, () => match({ hoursAgo: 1 })));
      throw new Error('boom');
    };
    const store = await ensureTodayMatches(account(), data(recent), 'k', {}, []);
    assert.equal(store.complete, false);
    assert.equal(store.matches.length, 15);
  });

  await t.test('paging does not double-count a match already in the store', async (t) => {
    setup(t);
    const shared = match({ hoursAgo: 5 });
    const recent = [match({ hoursAgo: 1 }), match({ hoursAgo: 2 }), match({ hoursAgo: 3 }), match({ hoursAgo: 4 }), shared];
    pageImpl = async () => page([shared, yesterday()]);
    const store = await ensureTodayMatches(account(), data(recent), 'k', {}, []);
    assert.equal(store.matches.filter((m) => m.matchId === shared.matchId).length, 1);
  });
});

test('ensureTodayMatches — store lifecycle', async (t) => {
  await t.test('a store from yesterday is reset', async (t) => {
    setup(t);
    const acc = account({ todayMatches: { v: 4, date: '2026-03-04', fivesKey: '', seen: [], matches: [match()], complete: true } });
    const store = await ensureTodayMatches(acc, data([yesterday()]), 'k', {}, []);
    assert.equal(store.date, TODAY);
    assert.deepEqual(store.matches, []);
  });

  await t.test('a same-day store from an older format (unversioned, v2 or v3) is rebuilt', async (t) => {
    setup(t);
    const flexToday = match({ queueId: 440 });
    for (const old of [{ date: TODAY, matches: [], complete: true }, { v: 2, date: TODAY, matches: [], complete: true }, { v: 3, date: TODAY, fivesKey: '', seen: [], matches: [], complete: true }]) {
      const acc = account({ todayMatches: { ...old } });
      const store = await ensureTodayMatches(acc, data([flexToday, yesterday()]), 'k', {}, []);
      assert.equal(store.v, 4);
      assert.deepEqual(store.matches.map((m) => m.matchId), [flexToday.matchId]);
    }
  });

  await t.test('a store counted before a 5s queue id was learned (by any account) is rebuilt', async (t) => {
    setup(t);
    const fivesToday = match({ queueId: 4242, win: true });
    const acc = account({ todayMatches: { v: 4, date: TODAY, fivesKey: '', seen: [fivesToday.matchId], matches: [], complete: true } });
    const store = await ensureTodayMatches(acc, data([fivesToday, yesterday()]), 'k', {}, [4242]);
    assert.equal(store.fivesKey, '4242');
    assert.deepEqual(todayWinLoss(store, [4242]).fives, { wins: 1, losses: 0 });
  });

  await t.test('a complete same-day store still merges newly finished last-5 games', async (t) => {
    setup(t);
    const earlier = match({ hoursAgo: 3 });
    const acc = account({ todayMatches: { v: 4, date: TODAY, fivesKey: '', seen: [earlier.matchId], matches: [{ ...earlier }], complete: true } });
    const newer = match({ hoursAgo: 0.5, win: false });
    const store = await ensureTodayMatches(acc, data([newer, earlier, yesterday()]), 'k', {}, []);
    assert.equal(store.matches.length, 2);
    assert.equal(pageCalls.length, 0);
  });

  await t.test('resets correctly when the clock crosses midnight between refreshes', async (t) => {
    setup(t);
    const acc = account();
    await ensureTodayMatches(acc, data([match({ hoursAgo: 1 }), yesterday()]), 'k', {}, []);
    assert.equal(acc.todayMatches.matches.length, 1);
    t.mock.timers.setTime(NOW + 6 * HOUR); // 02:00 on the 6th
    const store = await ensureTodayMatches(acc, data([match({ ts: NOW - HOUR })]), 'k', {}, []);
    assert.equal(store.date, '2026-03-06');
    assert.equal(store.matches.length, 0, 'yesterday evening\'s game is not today\'s');
    assert.equal(store.complete, true);
  });

  await t.test(
    'games beyond the last 5 played after the day was marked complete are still counted',
    async (t) => {
      setup(t);
      // Morning refresh: nothing played yet today -> complete.
      const acc = account();
      await ensureTodayMatches(acc, data([yesterday()]), 'k', {}, []);
      assert.equal(acc.todayMatches.complete, true);

      // Seven ranked games later (app closed meanwhile), the launch refresh
      // sees only the most recent 5.
      const seven = [1, 2, 3, 4, 5, 6, 7].map((h) => match({ hoursAgo: h / 2 }));
      pageImpl = async () => page([...seven.slice(5), yesterday()]);
      const store = await ensureTodayMatches(acc, data(seven.slice(0, 5)), 'k', {}, []);
      assert.equal(store.matches.length, 7);
    }
  );
});

test('ensureTodayMatches — catching up after the day was marked complete', async (t) => {
  await t.test('pages back only until a game an earlier scan already covered', async (t) => {
    setup(t);
    const acc = account();
    const morning = [1, 2, 3, 4, 5].map((i) => match({ hoursAgo: 10 + i / 10 }));
    pageImpl = async () => page([yesterday()]);
    await ensureTodayMatches(acc, data(morning), 'k', {}, []);
    assert.equal(acc.todayMatches.matches.length, 5);

    // Six more games later: the last-5 no longer overlaps; the page holds the
    // 6th new game, then the morning's games (already scanned).
    const evening = [1, 2, 3, 4, 5, 6].map((i) => match({ hoursAgo: i / 10 }));
    pageCalls.length = 0;
    pageImpl = async () => page([evening[5], ...morning]);
    const store = await ensureTodayMatches(acc, data(evening.slice(0, 5)), 'k', {}, []);
    assert.equal(store.matches.length, 11);
    assert.equal(pageCalls.length, 1, 'stopped at the first already-scanned game');
    assert.equal(store.complete, true);
  });

  await t.test('a failed page leaves the gap to be paged again next refresh', async (t) => {
    setup(t);
    const acc = account();
    pageImpl = async () => page([yesterday()]);
    await ensureTodayMatches(acc, data([yesterday()]), 'k', {}, []);

    const seven = [1, 2, 3, 4, 5, 6, 7].map((h) => match({ hoursAgo: h / 2 }));
    pageImpl = async () => { throw new Error('429'); };
    let store = await ensureTodayMatches(acc, data(seven.slice(0, 5)), 'k', {}, []);
    assert.equal(store.complete, false);
    assert.equal(store.matches.length, 5);

    pageImpl = async () => page([...seven.slice(5), yesterday()]);
    store = await ensureTodayMatches(acc, data(seven.slice(0, 5)), 'k', {}, []);
    assert.equal(store.complete, true);
    assert.equal(store.matches.length, 7);
  });
});

test('ensureTodayMatches — Ranked 5s queue-id learning', async (t) => {
  await t.test('never learns a queue id Riot publishes for another mode', async (t) => {
    setup(t);
    const acc = account({ lpLog: [{ queue: 'fives', gameId: 31337, capturedAt: NOW - HOUR }] });
    const ids = [];
    await ensureTodayMatches(acc, data([match({ queueId: 450, gameId: 31337 }), yesterday()]), 'k', {}, ids);
    assert.deepEqual(ids, []);
  });

  const FIVES_QID = 4242;
  const capturedFives = (gameId) => ({ queue: 'fives', gameId, capturedAt: NOW - HOUR, lpChange: 10 });

  await t.test('learns the queueId of a captured 5s game from the last-5 list and counts it', async (t) => {
    setup(t);
    const acc = account({ lpLog: [capturedFives(777)] });
    const ids = [];
    const store = await ensureTodayMatches(acc, data([match({ queueId: FIVES_QID, gameId: 777, win: true }), yesterday()]), 'k', {}, ids);
    assert.deepEqual(ids, [FIVES_QID]);
    assert.deepEqual(todayWinLoss(store, ids).fives, { wins: 1, losses: 0 });
  });

  await t.test('gameId in the log may be a string (LCU) — still matches', async (t) => {
    setup(t);
    const acc = account({ lpLog: [capturedFives('777')] });
    const ids = [];
    await ensureTodayMatches(acc, data([match({ queueId: FIVES_QID, gameId: 777 }), yesterday()]), 'k', {}, ids);
    assert.deepEqual(ids, [FIVES_QID]);
  });

  await t.test('never relabels Solo (420) or Flex (440) as 5s, even if the LCU logged the game as 5s', async (t) => {
    setup(t);
    const acc = account({ lpLog: [capturedFives(801), capturedFives(802)] });
    const ids = [];
    const store = await ensureTodayMatches(acc, data([
      match({ queueId: 420, gameId: 801 }),
      match({ queueId: 440, gameId: 802 }),
      yesterday(),
    ]), 'k', {}, ids);
    assert.deepEqual(ids, []);
    assert.deepEqual(todayWinLoss(store, ids).fives, { wins: 0, losses: 0 });
  });

  await t.test('does not learn from games not captured as 5s (Solo-logged or uncaptured)', async (t) => {
    setup(t);
    const acc = account({ lpLog: [{ queue: 'solo', gameId: 900, capturedAt: NOW }, { queue: 'fives', capturedAt: NOW }] });
    const ids = [];
    await ensureTodayMatches(acc, data([match({ queueId: 1700, gameId: 900 }), match({ queueId: 450, gameId: 901 }), yesterday()]), 'k', {}, ids);
    assert.deepEqual(ids, []);
  });

  await t.test('matches the numeric suffix of the matchId regardless of platform prefix', async (t) => {
    setup(t);
    const acc = account({ lpLog: [capturedFives(555)] });
    const ids = [];
    const m = { ...match({ queueId: FIVES_QID }), matchId: 'EUW1_555' };
    await ensureTodayMatches(acc, data([m, yesterday()]), 'k', {}, ids);
    assert.deepEqual(ids, [FIVES_QID]);
  });

  await t.test('a newly learned id rebuilds an already-complete store so earlier 5s games count', async (t) => {
    setup(t);
    const uncapturedFives = match({ queueId: FIVES_QID, hoursAgo: 3, win: false });
    const acc = account({
      lpLog: [capturedFives(778)],
      todayMatches: { v: 4, date: TODAY, fivesKey: '', seen: [], matches: [], complete: true },
    });
    const ids = [];
    const store = await ensureTodayMatches(acc, data([
      match({ queueId: FIVES_QID, gameId: 778, hoursAgo: 1 }),
      uncapturedFives,
      yesterday(),
    ]), 'k', {}, ids);
    assert.deepEqual(todayWinLoss(store, ids).fives, { wins: 1, losses: 1 });
  });

  await t.test('an already-known id is not duplicated', async (t) => {
    setup(t);
    const acc = account({ lpLog: [capturedFives(779)] });
    const ids = [FIVES_QID];
    await ensureTodayMatches(acc, data([match({ queueId: FIVES_QID, gameId: 779 }), yesterday()]), 'k', {}, ids);
    assert.deepEqual(ids, [FIVES_QID]);
  });

  await t.test(
    '5s games seen on a page before the captured game (id learned mid-pagination) are still counted',
    async (t) => {
      setup(t);
      const acc = account({ lpLog: [capturedFives(9001)] });
      const recent = [1, 2, 3, 4, 5].map((h) => match({ queueId: 450, hoursAgo: h / 10 })); // ARAMs
      const uncaptured = match({ queueId: FIVES_QID, hoursAgo: 1, win: true });
      const captured = match({ queueId: FIVES_QID, gameId: 9001, hoursAgo: 2, win: true });
      pageImpl = async () => page([uncaptured, captured, yesterday()]);
      const ids = [];
      const store = await ensureTodayMatches(acc, data(recent), 'k', {}, ids);
      assert.deepEqual(ids, [FIVES_QID]);
      assert.deepEqual(todayWinLoss(store, ids).fives, { wins: 2, losses: 0 });
    }
  );
});

test('todayWinLoss', async (t) => {
  await t.test('handles a missing store', () => {
    const zero = { wins: 0, losses: 0 };
    assert.deepEqual(todayWinLoss(null, []), { solo: zero, flex: zero, fives: zero });
    assert.deepEqual(todayWinLoss({}, []), { solo: zero, flex: zero, fives: zero });
  });

  await t.test('buckets by queue and ignores unknown queues', () => {
    const store = {
      matches: [
        { queueId: 420, win: true }, { queueId: 420, win: false }, { queueId: 420, win: true },
        { queueId: 440, win: false },
        { queueId: 4242, win: true },
        { queueId: 450, win: true },
      ],
    };
    assert.deepEqual(todayWinLoss(store, [4242]), {
      solo: { wins: 2, losses: 1 }, flex: { wins: 0, losses: 1 }, fives: { wins: 1, losses: 0 },
    });
  });

  await t.test('a stored 5s match whose id is no longer in the learned list is dropped from the tally', () => {
    assert.deepEqual(todayWinLoss({ matches: [{ queueId: 4242, win: true }] }, []).fives, { wins: 0, losses: 0 });
  });

  await t.test('a missing/undefined win counts as a loss (documents current behaviour)', () => {
    assert.deepEqual(todayWinLoss({ matches: [{ queueId: 420 }] }, []).solo, { wins: 0, losses: 1 });
  });
});
