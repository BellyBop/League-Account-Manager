'use strict';

// --- Today's ranked W-L (real match history, not a cumulative-counter diff) ---
// Unlike LP, per-game results ARE queryable from Riot after the fact — so
// instead of needing a same-day baseline (which can only start from whenever
// the app first checks, not true midnight), this pages back through actual
// match history until it crosses into yesterday, and counts real games.
// Capped per refresh to bound worst-case API usage on unusually heavy play
// days. Every match ID scanned today is remembered, so later refreshes only
// page back as far as the first game an earlier scan already covered — free
// when the last-5 list overlaps it, a page or two after a long session with
// the app closed.
//
// Tracks Solo/Duo, Flex and Ranked 5s (one "Today" tab each). Ranked 5s has
// no published queue ID, so it's learned: when the LCU captures a 5s game's
// LP (lib/leagueClient/gameflow.js records its gameId in the account's lpLog), the
// same game shows up here in match history under its real queueId.

const { fetchMatchPage } = require('./riotApi');
const { todayKey, isFromToday, queueKeyForQueueId, canBeFivesQueueId, TODAY_QUEUE_KEYS } = require('./rank');

const MAX_EXTRA_TODAY_MATCHES = 20;
const MAX_SEEN_IDS = 300;
// Bumped when what gets stored changes, so a same-day cache built under the
// old rules is rebuilt instead of silently missing games. v3 added `seen`
// (see below) and `fivesKey`; v4 added `durations` (playtime today); v5
// added `results` (every Queue's games today, for the Daily Record).
const STORE_VERSION = 5;

// match-v5 IDs are "<PLATFORM>_<gameId>", e.g. OC1_711746041.
function gameIdOf(matchId) {
  const idx = String(matchId || '').lastIndexOf('_');
  return idx === -1 ? null : Number(String(matchId).slice(idx + 1));
}

function capturedFivesGameIds(account) {
  const log = Array.isArray(account.lpLog) ? account.lpLog : [];
  return new Set(log.filter((e) => e.queue === 'fives' && e.gameId).map((e) => Number(e.gameId)));
}

// Adds m's queueId to fivesQueueIds if m is a game the LCU captured as Ranked
// 5s. Returns true when that's a newly learned ID. Never learns a queue ID
// Riot publishes for another mode (Solo, Flex, ARAM, Arena, ...), even if a
// capture were somehow mislabelled.
function learnFivesQueueId(m, fivesGameIds, fivesQueueIds) {
  if (!m || m.queueId == null || fivesQueueIds.includes(m.queueId)) return false;
  if (!fivesGameIds.has(gameIdOf(m.matchId))) return false;
  if (!canBeFivesQueueId(m.queueId)) return false;
  fivesQueueIds.push(m.queueId);
  return true;
}

// Ties a day's store to the 5s queue IDs it was counted with — if another
// account's refresh learns one, every store built without it is stale.
function fivesKeyOf(fivesQueueIds) {
  return [...fivesQueueIds].sort((a, b) => a - b).join(',');
}

function freshStore(today, fivesQueueIds) {
  return { v: STORE_VERSION, date: today, fivesKey: fivesKeyOf(fivesQueueIds), seen: [], matches: [], durations: {}, results: {}, complete: false };
}

/**
 * @param {number[]} fivesQueueIds learned Ranked 5s queue IDs — mutated in
 *   place when a new one is learned, so the caller can persist it.
 */
async function ensureTodayMatches(account, data, apiKey, matchCache, fivesQueueIds) {
  const today = todayKey();
  const recentGames = data.games || [];
  const fivesGameIds = capturedFivesGameIds(account);

  for (const g of recentGames) learnFivesQueueId(g, fivesGameIds, fivesQueueIds);

  const s = account.todayMatches;
  if (!s || s.date !== today || s.v !== STORE_VERSION || s.fivesKey !== fivesKeyOf(fivesQueueIds)) {
    account.todayMatches = freshStore(today, fivesQueueIds);
  }

  // A 5s queue ID learned partway through paging means games on earlier
  // pages were skipped under the old rules — start the day over, once.
  const learned = await scanToday(account, data, apiKey, matchCache, fivesQueueIds, fivesGameIds);
  if (learned) {
    account.todayMatches = freshStore(today, fivesQueueIds);
    await scanToday(account, data, apiKey, matchCache, fivesQueueIds, fivesGameIds);
  }
  return account.todayMatches;
}

// One pass over today's history. `seen` holds every match ID (any queue)
// already scanned today, so a later refresh only pages back until it reaches
// one of those — a "complete" day can't go stale when more than 5 games are
// played between refreshes (e.g. with the app closed). Returns true if a new
// 5s queue ID was learned while paging.
async function scanToday(account, data, apiKey, matchCache, fivesQueueIds, fivesGameIds) {
  const store = account.todayMatches;
  const recentGames = data.games || [];
  const todayStr = new Date().toDateString();
  const seenBefore = new Set(store.seen);
  const seenNow = new Set(store.seen);
  const counted = new Set(store.matches.map((m) => m.matchId));
  const isCountable = (m) =>
    queueKeyForQueueId(m.queueId, fivesQueueIds) !== null && !m.remake && isFromToday(m.gameEndTimestamp, todayStr);
  if (!store.durations || typeof store.durations !== 'object') store.durations = {};
  if (!store.results || typeof store.results !== 'object') store.results = {};
  const consider = (m) => {
    if (!isFromToday(m.gameEndTimestamp, todayStr)) return;
    seenNow.add(m.matchId);
    // Playtime counts every game today, any queue (remakes included — that
    // time was still spent), not just the ranked ones counted for W/L.
    if (typeof m.durationSec === 'number' && Number.isFinite(m.durationSec) && m.durationSec > 0) {
      store.durations[m.matchId] = m.durationSec;
    }
    // Every Queue's result, remakes included, for today's Daily Record
    // (lib/dailyRecords.js decides what counts toward W/L).
    store.results[m.matchId] = { queueId: m.queueId, win: Boolean(m.win), remake: Boolean(m.remake) };
    if (isCountable(m) && !counted.has(m.matchId)) {
      store.matches.push({ matchId: m.matchId, queueId: m.queueId, win: m.win, gameEndTimestamp: m.gameEndTimestamp });
      counted.add(m.matchId);
    }
  };
  const commitSeen = () => {
    store.seen = [...seenNow].slice(-MAX_SEEN_IDS);
  };

  // Games already fetched for the "last 5" display are free — merge them in.
  for (const g of recentGames) consider(g);

  const oldestFetched = recentGames[recentGames.length - 1];
  if (!oldestFetched || !isFromToday(oldestFetched.gameEndTimestamp, todayStr)) {
    // The last-5 list already reaches back into yesterday — nothing older today.
    store.complete = true;
    commitSeen();
    return false;
  }
  if (store.complete && seenBefore.has(oldestFetched.matchId)) {
    // Fewer than 5 new games since the last full scan — the last-5 list
    // overlaps it, so everything new is already merged above.
    commitSeen();
    return false;
  }

  // There are games today beyond the last 5 that haven't been scanned yet —
  // page back for them, apiKey permitting (no key yet just means try again
  // next refresh).
  if (!apiKey) return false;

  let learned = false;
  let start = recentGames.length;
  let checked = 0;
  let reachedEnd = false;
  let failed = false;
  while (checked < MAX_EXTRA_TODAY_MATCHES) {
    const batchSize = Math.min(10, MAX_EXTRA_TODAY_MATCHES - checked);
    let batch, requestedCount;
    try {
      const page = await fetchMatchPage({ apiKey, puuid: data.puuid, region: account.region, start, count: batchSize, cache: matchCache });
      batch = page.matches;
      requestedCount = page.requestedCount;
    } catch (e) {
      failed = true; // transient failure — try again next refresh
      break;
    }
    if (requestedCount === 0) {
      reachedEnd = true; // no more match history at all
      break;
    }
    // Advance by requestedCount (how many match IDs Riot actually returned),
    // not batch.length (how many of those resolved successfully) — a single
    // match that failed to fetch (e.g. a transient 429) would otherwise leave
    // `start` pointing at the same failed match forever, looping without
    // making progress until the cap below silently marks the day "complete".
    checked += requestedCount;
    start += requestedCount;

    for (const m of batch) {
      // Stop at yesterday, or at a game an earlier scan already covered.
      if (!isFromToday(m.gameEndTimestamp, todayStr) || seenBefore.has(m.matchId)) {
        reachedEnd = true;
        break;
      }
      if (learnFivesQueueId(m, fivesGameIds, fivesQueueIds)) learned = true;
      consider(m);
    }
    // Some of this page's match details didn't load (a long 429, a
    // timeout) — those games are unknown, not absent. Treat the page as
    // failed so `seen` isn't committed past them and the next refresh pages
    // over this stretch again (the match cache makes the retry cheap).
    if (batch.length < requestedCount) {
      failed = true;
      break;
    }
    if (reachedEnd) break;
  }

  if (failed) {
    // Not committing `seen` keeps this gap visible, so the next refresh
    // pages over it again instead of treating it as scanned.
    store.complete = false;
    return learned;
  }
  // Reached the boundary, or hit the cap on an extremely heavy play day —
  // either way stop for now rather than re-paying this cost every refresh.
  store.complete = true;
  commitSeen();
  return learned;
}

// { solo: { wins, losses }, flex: {...}, fives: {...} } for the card's tabs.
function todayWinLoss(store, fivesQueueIds) {
  const result = {};
  for (const key of TODAY_QUEUE_KEYS) result[key] = { wins: 0, losses: 0 };
  for (const m of (store && store.matches) || []) {
    const key = queueKeyForQueueId(m.queueId, fivesQueueIds);
    if (!key) continue;
    if (m.win) result[key].wins += 1;
    else result[key].losses += 1;
  }
  return result;
}

// Seconds spent in games today (any queue), from the day's scan.
function todayPlaytimeSeconds(store) {
  const durations = (store && store.durations) || {};
  let total = 0;
  for (const sec of Object.values(durations)) {
    if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) total += sec;
  }
  return total;
}

// Every game scanned today, any Queue, as { queueId, win, remake, durationSec }
// (the shape lib/dailyRecords.js folds into a day's record).
function todayGames(store) {
  const results = (store && store.results) || {};
  const durations = (store && store.durations) || {};
  return Object.entries(results).map(([matchId, r]) => ({ ...r, durationSec: durations[matchId] || 0 }));
}

module.exports = { ensureTodayMatches, todayWinLoss, todayPlaytimeSeconds, todayGames, gameIdOf };
