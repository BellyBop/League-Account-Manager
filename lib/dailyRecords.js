'use strict';

// Daily Records (see GLOSSARY.md and docs/adr/0001-stats-from-daily-records.md):
// one saved summary per Account per local day,
//   { queues: { [queueKey]: { games, wins, losses, seconds } },
//     rank: { solo, flex } }   each { tier, division, lp } or null
// kept in dailyRecords.json in userData, apart from accounts.json so the
// account list stays small:
//   { v, records: { [accountId]: { [dayKey]: record } }, fill: { [accountId]: cursor } }
// `fill` belongs to the history fill (lib/historyFill.js). Nothing outside
// this module knows the file's layout.

const fs = require('fs');
const path = require('path');
const { dataDir, readJson, writeJson } = require('./store');
const { queueKeyForQueueId, isKnownTier, isKnownDivision, TIER_ORDER } = require('./rank');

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
 * @param {object} opts { games: [{ queueId, win, remake, durationSec }], solo, flex, fivesQueueIds? }
 */
function buildDayRecord({ games, solo, flex, fivesQueueIds }) {
  const queues = {};
  for (const g of games || []) foldGame(queues, g, fivesQueueIds);
  return { queues, rank: { solo: rankReading(solo), flex: rankReading(flex) } };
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

module.exports = {
  FILE_VERSION,
  recordsPath,
  isPlainObject,
  readDailyRecords,
  updateDailyRecords,
  writeDayRecord,
  pruneDeletedAccounts,
  queueKeyForGame,
  isQueueKey,
  foldGame,
  rankReading,
  buildDayRecord,
};
