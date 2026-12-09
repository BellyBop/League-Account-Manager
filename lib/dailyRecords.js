'use strict';

// Daily Records (see GLOSSARY.md and docs/adr/0001-stats-from-daily-records.md):
// one saved summary per Account per local day,
//   { queues: { [queueKey]: { games, wins, losses, seconds } },
//     rank: { solo, flex, fives } }   each { tier, division, lp } or null
// kept in dailyRecords.json in userData, apart from accounts.json so the
// account list stays small:
//   { v, records: { [accountId]: { [dayKey]: record } }, fill: { [accountId]: cursor } }
// `fill` belongs to the history fill (lib/historyFill.js). Nothing outside
// this module knows the file's layout.

const fs = require('fs');
const path = require('path');
const { dataDir, readJson, writeJson } = require('./store');
const { queueKeyForQueueId, isKnownTier, isKnownDivision, TIER_ORDER, TODAY_QUEUE_KEYS } = require('./rank');
const { MAX_LOG_ENTRIES } = require('./lpLog');

const FILE_VERSION = 1;
const recordsPath = () => path.join(dataDir(), 'dailyRecords.json');

// --- Queue keys ----------------------------------------------------------
// Ranked Queues keep the keys the rest of the app uses (solo, flex, fives);
// every other Queue is `q<queueId>`, so the id survives even when no display
// name is known for it yet (the renderer groups those under "Other"). A
// queue id that isn't a usable number at all is 'other'.
function queueKeyForGame(queueId, fivesQueueIds) {
  const ranked = queueKeyForQueueId(queueId, fivesQueueIds);
  if (ranked) return ranked;
  return Number.isInteger(queueId) && queueId >= 0 ? `q${queueId}` : 'other';
}

const QUEUE_KEY_RE = /^(solo|flex|fives|other|q\d{1,6})$/;
function isQueueKey(key) {
  return typeof key === 'string' && QUEUE_KEY_RE.test(key);
}

const emptyTally = () => ({ games: 0, wins: 0, losses: 0, seconds: 0 });

// Adds one game to a day's `queues`. Remakes count in games and time (that
// time was still spent) but not in W/L, matching Riot's ranked W/L.
function foldGame(queues, game, fivesQueueIds) {
  const key = queueKeyForGame(game.queueId, fivesQueueIds);
  const tally = queues[key] || (queues[key] = emptyTally());
  tally.games += 1;
  const sec = game.durationSec;
  if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) tally.seconds += Math.round(sec);
  if (!game.remake) {
    if (game.win) tally.wins += 1;
    else tally.losses += 1;
  }
  return queues;
}

// --- Rank readings -------------------------------------------------------
const APEX_FROM = TIER_ORDER.indexOf('MASTER');

// { tier, division, lp } from a league entry as fetchAccountData returns it
// ({ tier, rank, lp }), or null for no usable reading. Unranked is null,
// never 0: a 0 would draw as a real (Iron IV 0 LP) point on a rank chart.
function rankReading(entry) {
  if (!entry || !isKnownTier(entry.tier)) return null;
  const lp = entry.lp;
  if (typeof lp !== 'number' || !Number.isFinite(lp) || lp < 0) return null;
  const apex = TIER_ORDER.indexOf(entry.tier) >= APEX_FROM;
  if (!apex && !isKnownDivision(entry.rank)) return null;
  return { tier: entry.tier, division: apex ? null : entry.rank, lp: Math.round(lp) };
}

/**
 * A day's record from that day's games and the refresh's league entries.
 * @param {object} opts { games: [{ queueId, win, remake, durationSec }], solo, flex, fives, fivesQueueIds? }
 */
function buildDayRecord({ games, solo, flex, fives, fivesQueueIds }) {
  const queues = {};
  for (const g of games || []) foldGame(queues, g, fivesQueueIds);
  return { queues, rank: { solo: rankReading(solo), flex: rankReading(flex), fives: rankReading(fives) } };
}

// --- Rank readings from the LP log ------------------------------------------
// A day keeps its last refresh's rank, so the games of the first day a rank
// was saved are already inside that first reading and never show as LP
// gained. The LP log (lib/lpLog.js) keeps each captured game's rank before
// and after it: the last game of a day gives that day's closing reading, and
// the first game's "before" gives the day before's. Only games the app
// caught live are in the log, and it keeps only its newest entries, so what
// it gives is saved into the records, where it stays.

function dayKeyOfMs(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dayBefore(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return dayKeyOfMs(new Date(y, m - 1, d - 1).getTime());
}

// A logged rank snapshot ({ tier, division, leaguePoints }) as a reading.
const snapshotReading = (s) => (s && typeof s === 'object' ? rankReading({ tier: s.tier, rank: s.division, lp: s.leaguePoints }) : null);

/**
 * Rank readings the LP log gives, by day and ranked Queue.
 * @param {Array} lpLog an Account's lpLog
 * @returns {{ [dayKey]: { solo?, flex?, fives? } }}
 */
function ranksFromLpLog(lpLog) {
  const entries = (Array.isArray(lpLog) ? lpLog : [])
    .filter((e) => isPlainObject(e) && typeof e.capturedAt === 'number' && Number.isFinite(e.capturedAt) && e.capturedAt > 0)
    .sort((a, b) => a.capturedAt - b.capturedAt);
  // A full log has dropped older entries: its oldest day may have lost its
  // first games, so that day's earliest kept "before" is a mid-day rank.
  const trimmedDay = entries.length >= MAX_LOG_ENTRIES && entries.length ? dayKeyOfMs(entries[0].capturedAt) : null;
  const closes = {}; // queue -> day -> reading after the day's last game
  const opens = {}; // queue -> day -> reading before the day's first game, or null
  for (const e of entries) {
    // Entries from before Flex/5s were captured have no queue: Solo/Duo.
    const queue = e.queue || 'solo';
    if (!TODAY_QUEUE_KEYS.includes(queue)) continue;
    const day = dayKeyOfMs(e.capturedAt);
    const after = snapshotReading(e.post);
    if (after) (closes[queue] || (closes[queue] = {}))[day] = after;
    // Only the day's first game says where the day began: when it has no
    // usable "before" (a placement game), a later game's would be mid-day.
    const queueOpens = opens[queue] || (opens[queue] = {});
    if (!(day in queueOpens)) queueOpens[day] = day === trimmedDay ? null : snapshotReading(e.pre);
  }
  const out = {};
  const put = (day, queue, reading) => { (out[day] || (out[day] = {}))[queue] = reading; };
  for (const queue of TODAY_QUEUE_KEYS) {
    const queueCloses = closes[queue] || {};
    for (const [day, reading] of Object.entries(queueCloses)) put(day, queue, reading);
    for (const [day, reading] of Object.entries(opens[queue] || {})) {
      const prev = dayBefore(day);
      if (reading && !queueCloses[prev]) put(prev, queue, reading);
    }
  }
  return out;
}

// --- The file --------------------------------------------------------------
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function emptyDoc() {
  return { v: FILE_VERSION, records: {}, fill: {} };
}

// The whole file, or an empty one when it is missing or unreadable.
function readDailyRecords() {
  const doc = readJson(recordsPath(), null);
  if (!isPlainObject(doc)) return emptyDoc();
  return {
    v: FILE_VERSION,
    records: isPlainObject(doc.records) ? doc.records : {},
    fill: isPlainObject(doc.fill) ? doc.fill : {},
  };
}

// Read-modify-write in one synchronous step, so the refresh and the history
// fill can't undo each other's changes (same rule as updateStoredAccount in
// lib/store.js). `mutate` changes the doc in place; its return value is
// passed back.
function updateDailyRecords(mutate) {
  const doc = readDailyRecords();
  const result = mutate(doc);
  writeJson(recordsPath(), doc);
  return result;
}

// Overwrites one Account's record for one day: the last refresh of a day is
// what's kept for it.
function writeDayRecord(accountId, dayKey, record) {
  updateDailyRecords((doc) => {
    const days = isPlainObject(doc.records[accountId]) ? doc.records[accountId] : (doc.records[accountId] = {});
    days[dayKey] = record;
  });
}

/**
 * Saves the rank readings each Account's LP log gives (ranksFromLpLog) into
 * the days and Queues that have none. A saved reading, from a refresh, is
 * never replaced. Nothing is written when nothing changes.
 * @param {Array<{ id, lpLog }>} accounts
 * @returns {{ [accountId]: { [dayKey]: record } }} the days that changed
 */
function fillRanksFromLpLogs(accounts) {
  const found = [];
  for (const a of accounts || []) {
    if (!a || typeof a.id !== 'string' || !a.id) continue;
    const byDay = ranksFromLpLog(a.lpLog);
    if (Object.keys(byDay).length) found.push([a.id, byDay]);
  }
  if (!found.length) return {};
  const fill = (doc) => {
    const changed = {};
    for (const [id, byDay] of found) {
      const days = isPlainObject(doc.records[id]) ? doc.records[id] : null;
      for (const [day, readings] of Object.entries(byDay)) {
        const rec = days && isPlainObject(days[day]) ? days[day] : null;
        const rank = rec && isPlainObject(rec.rank) ? rec.rank : {};
        const missing = Object.keys(readings).filter((q) => !rank[q]);
        if (!missing.length) continue;
        const next = {
          queues: rec && isPlainObject(rec.queues) ? rec.queues : {},
          rank: { solo: rank.solo || null, flex: rank.flex || null, fives: rank.fives || null },
        };
        for (const q of missing) next.rank[q] = readings[q];
        if (!isPlainObject(doc.records[id])) doc.records[id] = {};
        doc.records[id][day] = next;
        (changed[id] || (changed[id] = {}))[day] = next;
      }
    }
    return changed;
  };
  // Look before writing: on most refreshes there's nothing new.
  if (!Object.keys(fill(readDailyRecords())).length) return {};
  return updateDailyRecords(fill);
}

// Drops the records and fill cursor of every Account not in `existingIds`.
// Run on start-up, when the delete-undo window (in memory only, see
// ipc/accountsIpc.js) can no longer bring a deleted Account back. An empty
// list is ignored: it can mean accounts.json was unreadable, and rank
// history can't be fetched again.
function pruneDeletedAccounts(existingIds) {
  const keep = new Set(existingIds || []);
  if (keep.size === 0 || !fs.existsSync(recordsPath())) return;
  updateDailyRecords((doc) => {
    for (const id of Object.keys(doc.records)) if (!keep.has(id)) delete doc.records[id];
    for (const id of Object.keys(doc.fill)) if (!keep.has(id)) delete doc.fill[id];
  });
}

// --- Backups ---------------------------------------------------------------
// A backup file is untrusted input (see normalizeRestoredAccounts in
// lib/backup.js): every field is rebuilt here, and anything malformed is
// dropped rather than repaired.
const DAY_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MAX_ID_LENGTH = 64;
const MAX_QUEUES_PER_DAY = 40;
const MAX_GAMES_PER_DAY = 500;
const MAX_SECONDS_PER_DAY = 2 * 24 * 60 * 60; // a day's games can end past midnight
const MAX_LP = 10000;

const isCount = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;

function sanitizeTally(t) {
  if (!isPlainObject(t)) return null;
  const { games, wins, losses, seconds } = t;
  if (!isCount(games, MAX_GAMES_PER_DAY) || !isCount(wins, games) || !isCount(losses, games - wins)) return null;
  if (!isCount(seconds, MAX_SECONDS_PER_DAY)) return null;
  return { games, wins, losses, seconds };
}

// A stored rank reading ({ tier, division, lp }) checked field by field.
function sanitizeRankReading(r) {
  if (!isPlainObject(r) || !isKnownTier(r.tier) || !isCount(r.lp, MAX_LP)) return null;
  const apex = TIER_ORDER.indexOf(r.tier) >= APEX_FROM;
  if (!apex && !isKnownDivision(r.division)) return null;
  return { tier: r.tier, division: apex ? null : r.division, lp: r.lp };
}

// A day's record, or null when nothing in it is usable.
function sanitizeDayRecord(rec) {
  if (!isPlainObject(rec)) return null;
  const queues = {};
  if (isPlainObject(rec.queues)) {
    for (const [key, tally] of Object.entries(rec.queues).slice(0, MAX_QUEUES_PER_DAY)) {
      const clean = isQueueKey(key) ? sanitizeTally(tally) : null;
      if (clean) queues[key] = clean;
    }
  }
  const rank = isPlainObject(rec.rank) ? rec.rank : {};
  const out = { queues, rank: { solo: sanitizeRankReading(rank.solo), flex: sanitizeRankReading(rank.flex), fives: sanitizeRankReading(rank.fives) } };
  const empty = !Object.keys(queues).length && !out.rank.solo && !out.rank.flex && !out.rank.fives;
  return empty ? null : out;
}

// { [accountId]: { [dayKey]: record } } with every bad key or value dropped.
function sanitizeRecords(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [id, days] of Object.entries(raw)) {
    if (!id || id.length > MAX_ID_LENGTH || !isPlainObject(days)) continue;
    const clean = {};
    for (const [day, rec] of Object.entries(days)) {
      if (!DAY_KEY_RE.test(day)) continue;
      const r = sanitizeDayRecord(rec);
      if (r) clean[day] = r;
    }
    if (Object.keys(clean).length) out[id] = clean;
  }
  return out;
}

// Games in a day's queues.
function gamesIn(queues) {
  if (!isPlainObject(queues)) return 0;
  return Object.values(queues).reduce((sum, q) => sum + (isPlainObject(q) && Number.isFinite(q.games) ? q.games : 0), 0);
}

// One day, ours and the backup's: whichever side has more games (ours on a
// tie), since a partial day (a capped refresh) is never more right than a
// fuller one; and per ranked Queue our rank unless ours is null. Rank history
// can't be fetched again, so a backup never replaces a reading with null.
function mergeDay(local, incoming) {
  if (!isPlainObject(local)) return incoming;
  const localQueues = isPlainObject(local.queues) ? local.queues : {};
  const localRank = isPlainObject(local.rank) ? local.rank : {};
  return {
    queues: gamesIn(incoming.queues) > gamesIn(localQueues) ? incoming.queues : localQueues,
    rank: {
      solo: localRank.solo || incoming.rank.solo,
      flex: localRank.flex || incoming.rank.flex,
      fives: localRank.fives || incoming.rank.fives || null,
    },
  };
}

function mergeDays(target, days) {
  for (const [day, rec] of Object.entries(days)) target[day] = mergeDay(target[day], rec);
}

/**
 * Merges restored records into dailyRecords.json and restarts the fill.
 * @param {object} incoming  raw records from a backup file, keyed by the
 *   backup's Account ids
 * @param {Map<string,string>} backupIdToRestoredId  where each backup id's
 *   Account ended up after the restore (absent: drop its records)
 * @param {Map<string,string>} localIdToRestoredId  this PC's Accounts that
 *   are the same Account as a restored one under another id: their records
 *   are copied over (kept under the old id too, for an Undo of the restore)
 */
function restoreDailyRecords(incoming, backupIdToRestoredId, localIdToRestoredId) {
  const clean = sanitizeRecords(incoming);
  updateDailyRecords((doc) => {
    for (const [localId, restoredId] of localIdToRestoredId) {
      const days = doc.records[localId];
      if (localId === restoredId || !isPlainObject(days)) continue;
      const target = isPlainObject(doc.records[restoredId]) ? doc.records[restoredId] : (doc.records[restoredId] = {});
      mergeDays(target, days);
    }
    for (const [backupId, days] of Object.entries(clean)) {
      const restoredId = backupIdToRestoredId.get(backupId);
      if (!restoredId) continue;
      const target = isPlainObject(doc.records[restoredId]) ? doc.records[restoredId] : (doc.records[restoredId] = {});
      mergeDays(target, days);
    }
    // Cursors aren't backed up: the fill starts again, and a day it already
    // has is rebuilt from match history where Riot still has it.
    doc.fill = {};
  });
}

module.exports = {
  sanitizeRecords,
  restoreDailyRecords,
  FILE_VERSION,
  recordsPath,
  isPlainObject,
  readDailyRecords,
  updateDailyRecords,
  writeDayRecord,
  fillRanksFromLpLogs,
  ranksFromLpLog,
  pruneDeletedAccounts,
  queueKeyForGame,
  isQueueKey,
  foldGame,
  rankReading,
  buildDayRecord,
};
