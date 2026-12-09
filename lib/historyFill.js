'use strict';

// The history fill: fills Daily Record `queues` (never `rank`, which Riot
// doesn't keep) for past days from each Account's match history, in the
// background, one Account and one page at a time. See
// docs/adr/0001-stats-from-daily-records.md.
//
// Each Account has a cursor in dailyRecords.json (doc.fill[accountId]),
// saved in the same write as the games it covers, so a restart carries on
// exactly where it stopped and never counts a game twice:
//   { token, anchor, back: { start, done }, rebuild: [dayKey], filledTo, fwd, games }
// Two passes, both over a fixed time window so page offsets stay stable while
// new games are played:
//   back     games before `anchor` (the day the fill began), newest first,
//            until Riot has no older ones. Days in `rebuild` already had
//            games (a restored backup, or a refresh that hit its scan cap):
//            the first game the pass finds for one drops that day's queues
//            (rank stays) so the day is rebuilt whole, never counted twice.
//            A day Riot has no history for keeps what it had.
//   forward  once a day has passed, the days from `filledTo` up to
//            yesterday are rebuilt from match history: that catches games
//            played after the day's last refresh, or with the app closed.
//            The window's games are folded into the cursor (`fwd.staged`,
//            per day) page by page, and replace each day's queues only in
//            the write that finishes the window, so a fill that pauses part
//            way (no key, an expired key) leaves every day as it was. A day
//            Riot has no games for keeps what it had. Their rank is kept.
// Today is never touched: the refresh owns it (ipc/riotDataIpc.js).
//
// Pacing: one page (one ids call, then a details call per game not in the
// Match Cache) and then a wait sized to the calls made, which keeps the fill
// well under a dev key's 100 calls / 2 minutes and leaves room for refreshes.
// It also waits while a user refresh is running. A 401/403 (expired key)
// pauses it until resume() (a new key saved).

const crypto = require('crypto');
const { getAccounts, getSettings } = require('./store');
const { loadMatchCache, saveMatchCache } = require('./matchCache');
const { updateDailyRecords, readDailyRecords, foldGame, isPlainObject } = require('./dailyRecords');

const DEFAULT_PAGE_SIZE = 10;
// One Riot call every 3s on average: 40 a 2-minute window, of the dev key's 100.
const DEFAULT_CALL_SPACING_MS = 3000;
const ERROR_RETRY_MS = 2 * 60 * 1000;
const IDLE_RECHECK_MS = 10 * 60 * 1000;
const BUSY_RECHECK_MS = 2000;
// A page with missing match details is retried; after this many tries in a
// row its missing games are given up on, so one match that never loads can't
// stop the fill for good.
const MAX_PARTIAL_TRIES = 3;
// Forward windows ask for games that started this long before the window, so
// a game that began before midnight and ended after it is still found.
const FORWARD_LOOKBACK_MS = 3 * 60 * 60 * 1000;

function dayKeyOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const emptyDay = () => ({ queues: {}, rank: { solo: null, flex: null, fives: null } });

// Local midnight at the start of a day key, in ms.
function midnightOf(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

const isExpiredKeyError = (e) => Boolean(e) && (e.code === 401 || e.code === 403 || e.message === 'EXPIRED_KEY');

// The back pass has reached the end of Riot's match history: older games
// can't be filled.
function reachedHistoryEnd(cursor) {
  return Boolean(cursor && cursor.back && cursor.back.done === true);
}

function isDone(cursor, today) {
  return reachedHistoryEnd(cursor) && !cursor.fwd && cursor.filledTo >= today;
}

/**
 * @param {object} deps
 *   fetchMatchPage  lib/riotApi's, or a stub
 *   now, sleep      clock and timer (injectable for tests)
 *   onProgress      called with getProgress() whenever it changes
 *   pageSize, callSpacingMs
 */
function createHistoryFill({
  fetchMatchPage,
  now = Date.now,
  sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }),
  onProgress = () => {},
  pageSize = DEFAULT_PAGE_SIZE,
  callSpacingMs = DEFAULT_CALL_SPACING_MS,
} = {}) {
  let pauseReason = null; // null, 'noKey' or 'expiredKey'
  let activeRefreshes = 0;
  let running = false;
  let started = false; // run() has been called: resume() may restart it
  let stopped = false;
  let wake = null; // resolves the run loop's current wait early
  const partialTries = new Map(); // `${accountId}:${position}` -> tries
  let lastPageCalls = 1; // Riot calls the last page made, for pacing

  const fillable = () => getAccounts().filter((a) => a && a.id && a.cache && typeof a.cache.puuid === 'string' && a.cache.puuid);

  function getProgress() {
    const accounts = fillable();
    const { fill } = readDailyRecords();
    const today = dayKeyOf(now());
    let accountsDone = 0;
    let gamesScanned = 0;
    for (const a of accounts) {
      const c = fill[a.id];
      if (isDone(c, today)) accountsDone += 1;
      if (c && Number.isFinite(c.games)) gamesScanned += c.games;
    }
    return { accountsDone, accountsTotal: accounts.length, gamesScanned, paused: pauseReason != null, pauseReason };
  }

  const report = () => onProgress(getProgress());

  function newCursor(doc, accountId, today) {
    const days = isPlainObject(doc.records[accountId]) ? doc.records[accountId] : {};
    const rebuild = Object.keys(days).filter((d) => d < today && isPlainObject(days[d].queues) && Object.keys(days[d].queues).length);
    return { token: crypto.randomBytes(6).toString('hex'), anchor: today, back: { start: 0, done: false }, rebuild, filledTo: today, fwd: null, games: 0 };
  }

  // The next piece of work for one cursor: a forward window first (recent
  // days matter most), then the back pass. null when there's none.
  function nextWindow(cursor, today) {
    if (!cursor.fwd && cursor.filledTo < today) {
      cursor.fwd = { from: cursor.filledTo, to: today, start: 0, staged: {} };
    }
    if (cursor.fwd) {
      const { from, to, start } = cursor.fwd;
      return {
        kind: 'fwd', start, from, to,
        startTime: Math.floor((midnightOf(from) - FORWARD_LOOKBACK_MS) / 1000),
        endTime: Math.floor(midnightOf(to) / 1000),
        counts: (day) => day >= from && day < to,
      };
    }
    if (!cursor.back.done) {
      return {
        kind: 'back', start: cursor.back.start,
        endTime: Math.floor(midnightOf(cursor.anchor) / 1000),
        counts: (day) => day < cursor.anchor,
      };
    }
    return null;
  }

  // One page for the first Account with work left. Returns 'page' (did one),
  // 'idle' (nothing left), 'busy' (a refresh is running), 'paused' (expired
  // key) or 'error' (try again later).
  async function step() {
    if (pauseReason) return 'paused';
    if (activeRefreshes > 0) return 'busy';
    const apiKey = getSettings().apiKey;
    const today = dayKeyOf(now());

    // Pick the Account and settle its cursor before any network call.
    let job = null;
    for (const account of fillable()) {
      job = updateDailyRecords((doc) => {
        if (!isPlainObject(doc.fill[account.id])) doc.fill[account.id] = newCursor(doc, account.id, today);
        const cursor = doc.fill[account.id];
        const win = nextWindow(cursor, today);
        if (!win) return null;
        return { account, win, token: cursor.token };
      });
      if (job) break;
    }
    if (!job) return 'idle';
    if (!apiKey) {
      pauseReason = 'noKey';
      report();
      return 'paused';
    }

    const { account, win, token } = job;
    const cache = loadMatchCache();
    const cachedBefore = Object.keys(cache).length;
    let page;
    try {
      page = await fetchMatchPage({
        apiKey, puuid: account.cache.puuid, region: account.region,
        start: win.start, count: pageSize, cache,
        startTime: win.startTime, endTime: win.endTime,
      });
    } catch (e) {
      if (isExpiredKeyError(e)) {
        pauseReason = 'expiredKey';
        report();
        return 'paused';
      }
      return 'error';
    }
    const detailCalls = Object.keys(cache).length - cachedBefore;
    try {
      saveMatchCache({ ...loadMatchCache(), ...cache });
    } catch (e) {
      // Only a cache: the games are still folded below.
    }

    const requested = page.requestedCount;
    const partialKey = `${account.id}:${win.kind}:${win.start}`;
    if (page.matches.length < requested) {
      const tries = (partialTries.get(partialKey) || 0) + 1;
      partialTries.set(partialKey, tries);
      if (tries < MAX_PARTIAL_TRIES) return 'error';
    }
    partialTries.delete(partialKey);

    updateDailyRecords((doc) => {
      const cursor = doc.fill[account.id];
      // A restore (or a prune) replaced the cursor while this page was
      // loading: the page belongs to a window that no longer exists.
      if (!isPlainObject(cursor) || cursor.token !== token) return;
      const days = isPlainObject(doc.records[account.id]) ? doc.records[account.id] : (doc.records[account.id] = {});
      for (const m of page.matches) {
        if (!m || !Number.isFinite(m.gameEndTimestamp)) continue;
        const day = dayKeyOf(m.gameEndTimestamp);
        if (!win.counts(day)) continue;
        cursor.games = (cursor.games || 0) + 1;
        // A window saved by an older version as `cleared: true` already
        // dropped its days up front: its games go straight into them.
        if (win.kind === 'fwd' && cursor.fwd.cleared !== true) {
          if (!isPlainObject(cursor.fwd.staged)) cursor.fwd.staged = {};
          if (!isPlainObject(cursor.fwd.staged[day])) cursor.fwd.staged[day] = {};
          foldGame(cursor.fwd.staged[day], m, getSettings().fivesQueueIds);
          continue;
        }
        if (!isPlainObject(days[day])) days[day] = emptyDay();
        if (!isPlainObject(days[day].queues)) days[day].queues = {};
        if (win.kind === 'back' && Array.isArray(cursor.rebuild) && cursor.rebuild.includes(day)) {
          days[day].queues = {};
          cursor.rebuild = cursor.rebuild.filter((d) => d !== day);
        }
        foldGame(days[day].queues, m, getSettings().fivesQueueIds);
      }
      const ended = requested < pageSize;
      if (win.kind === 'fwd') {
        if (ended) {
          // The whole window is in: each day it found games for takes them
          // in place of what it had (rank stays).
          const staged = isPlainObject(cursor.fwd.staged) ? cursor.fwd.staged : {};
          for (const [day, queues] of Object.entries(staged)) {
            if (!isPlainObject(days[day])) days[day] = emptyDay();
            days[day].queues = queues;
          }
          cursor.filledTo = cursor.fwd.to;
          cursor.fwd = null;
        } else {
          cursor.fwd.start += requested;
        }
      } else if (ended) {
        cursor.back.done = true;
        cursor.rebuild = [];
      } else {
        cursor.back.start += requested;
      }
    });
    report();
    lastPageCalls = 1 + Math.max(0, detailCalls);
    return 'page';
  }

  const wait = (ms) => new Promise((resolve) => {
    wake = resolve;
    sleep(ms).then(resolve);
  }).then(() => { wake = null; });

  async function run() {
    if (running) return;
    running = true;
    started = true;
    stopped = false;
    try {
      while (!stopped) {
        let result;
        try {
          result = await step();
        } catch (e) {
          result = 'error';
        }
        if (result === 'paused') break;
        if (result === 'page') await wait(lastPageCalls * callSpacingMs);
        else if (result === 'busy') await wait(BUSY_RECHECK_MS);
        else if (result === 'idle') await wait(IDLE_RECHECK_MS);
        else await wait(ERROR_RETRY_MS);
      }
    } finally {
      running = false;
    }
  }

  return {
    step,
    run,
    stop() { stopped = true; if (wake) wake(); },
    getProgress,
    // A new API key was saved: carry on.
    resume() {
      const wasPaused = pauseReason != null;
      pauseReason = null;
      if (wasPaused) report();
      if (wake) wake();
      if (started && !running && !stopped) run();
    },
    refreshStarted() { activeRefreshes += 1; },
    refreshFinished() { activeRefreshes = Math.max(0, activeRefreshes - 1); },
  };
}

// The app's one fill, made on first use with the real Riot client. Progress
// goes to whatever setFillProgressListener last set (ipc/statsIpc.js sends
// it to the window).
let appFill = null;
let progressListener = () => {};
function setFillProgressListener(fn) {
  progressListener = typeof fn === 'function' ? fn : () => {};
}
function getHistoryFill() {
  if (!appFill) {
    const { fetchMatchPage } = require('./riotApi');
    appFill = createHistoryFill({ fetchMatchPage, onProgress: (p) => progressListener(p) });
  }
  return appFill;
}

module.exports = { createHistoryFill, getHistoryFill, setFillProgressListener, reachedHistoryEnd, dayKeyOf, midnightOf };
