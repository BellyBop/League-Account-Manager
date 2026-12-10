// ---------------------------------------------------------------------------
// Daily Records in the renderer (see GLOSSARY.md): the loaded records, Queue
// names and history fill progress, plus the day arithmetic and per-Account
// sums the Rank history section and the Stats tab are built from. A Rank
// Progression is read only by rankProgressionData.js.
//
// Interface: loadDailyRecords(), applyRefreshedRecord(accountId, dailyRecord),
// applyFilledRecords(accountId, days),
// dailyRecords, queueNames, fillProgress, historyComplete, setFillProgress(p);
// localDayKey, dayDate, addDays, dayRange, recordsFor, normalQueueKey, queueTotals, rankTrackedSince, historyStartsOn.
// ---------------------------------------------------------------------------

// { [accountId]: { [dayKey]: record } }, records as lib/dailyRecords.js
// describes them ({ queues, rank, rankAt?, gameRanks?, rankedGames? }).
export let dailyRecords = {};
// { [queueKey]: display name } from the main process (lib/queues.js).
export let queueNames = {};
// The history fill's last progress report, or null before the first.
export let fillProgress = null;

// Ids of Accounts whose history fill reached the end of Riot's match history.
export let historyComplete = new Set();

export function setFillProgress(p) { fillProgress = p; }

export async function loadDailyRecords() {
  const result = await window.api.getDailyRecords();
  dailyRecords = (result && result.records) || {};
  queueNames = (result && result.queueNames) || {};
  historyComplete = new Set(result && Array.isArray(result.historyComplete) ? result.historyComplete : []);
}

// A refresh just wrote today's record ({ day, record }): keep it without
// reloading every record.
export function applyRefreshedRecord(accountId, dailyRecord) {
  if (!dailyRecord || typeof dailyRecord.day !== 'string' || !dailyRecord.record) return;
  if (!dailyRecords[accountId]) dailyRecords[accountId] = {};
  dailyRecords[accountId][dailyRecord.day] = dailyRecord.record;
}

// Past days a refresh just gave a rank from the LP Log ({ [dayKey]: record }).
export function applyFilledRecords(accountId, days) {
  if (!days || typeof days !== 'object') return;
  for (const [day, record] of Object.entries(days)) applyRefreshedRecord(accountId, { day, record });
}

// --- Days ------------------------------------------------------------------
// Day keys are local dates ("2026-03-05"), the same boundary as the Today
// strip and the main process (todayKey in lib/rank.js).

export function localDayKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// Local midnight at the start of a day key, as a Date.
export function dayDate(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(dayKey, n) {
  const date = dayDate(dayKey);
  date.setDate(date.getDate() + n);
  return localDayKey(date);
}

// Every day key from `from` to `to`, both included.
export function dayRange(from, to) {
  const out = [];
  for (let day = from; day <= to && out.length < 5000; day = addDays(day, 1)) out.push(day);
  return out;
}

// --- Reading records ---------------------------------------------------------
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function recordsFor(accountId) {
  const days = dailyRecords[accountId];
  return days && typeof days === 'object' ? days : {};
}

// The Queue key a record's key counts as: a learned Ranked 5s queue id
// stored before it was learned (q<id>) counts as 'fives'.
export function normalQueueKey(key, fivesQueueIds = []) {
  const m = /^q(\d+)$/.exec(key);
  return m && fivesQueueIds.includes(Number(m[1])) ? 'fives' : key;
}

/**
 * Games, wins, losses and seconds for one Account over `days`.
 * @param {(queueKey) => boolean} matches which Queue keys to count
 */
export function queueTotals(accountId, days, matches, fivesQueueIds = []) {
  const records = recordsFor(accountId);
  const t = { games: 0, wins: 0, losses: 0, seconds: 0 };
  for (const day of days) {
    const rec = records[day];
    if (!rec || !rec.queues) continue;
    for (const [key, q] of Object.entries(rec.queues)) {
      if (!q || !matches(normalQueueKey(key, fivesQueueIds))) continue;
      t.games += finite(q.games);
      t.wins += finite(q.wins);
      t.losses += finite(q.losses);
      t.seconds += finite(q.seconds);
    }
  }
  return t;
}

// The oldest day with games for an Account whose history fill is complete:
// Riot's match history goes no further back, so nothing before it can be
// counted. null while the fill is still going (or with no games at all).
export function historyStartsOn(accountId) {
  if (!historyComplete.has(accountId)) return null;
  let earliest = null;
  for (const [day, rec] of Object.entries(recordsFor(accountId))) {
    const played = rec && rec.queues && typeof rec.queues === 'object' && Object.keys(rec.queues).length > 0;
    if (played && (earliest == null || day < earliest)) earliest = day;
  }
  return earliest;
}

// The earliest day any of the Accounts has a rank reading, or null: in
// `queue` ('solo', 'flex' or 'fives') when given, otherwise in any.
export function rankTrackedSince(accountIds, queue) {
  let earliest = null;
  for (const id of accountIds) {
    for (const [day, rec] of Object.entries(recordsFor(id))) {
      const has = rec && rec.rank && (queue ? rec.rank[queue] : rec.rank.solo || rec.rank.flex || rec.rank.fives);
      if (has && (earliest == null || day < earliest)) earliest = day;
    }
  }
  return earliest;
}
