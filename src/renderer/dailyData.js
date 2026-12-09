// ---------------------------------------------------------------------------
// Daily Records in the renderer (see GLOSSARY.md): the loaded records, Queue
// names and history fill progress, plus the day arithmetic and per-Account
// sums the Rank history section and the Stats tab are built from.
//
// Interface: loadDailyRecords(), applyRefreshedRecord(accountId, dailyRecord),
// applyFilledRecords(accountId, days),
// dailyRecords, queueNames, fillProgress, historyComplete, setFillProgress(p);
// localDayKey, dayDate, addDays, dayRange, recordsFor, rankSeries, rankProgression,
// normalQueueKey, queueTotals, rankTrackedSince, historyStartsOn.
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

// The rank reading ({ tier, division, lp } or null) per day, for one ranked
// Queue ('solo', 'flex' or 'fives').
export function rankSeries(accountId, queue, days) {
  const records = recordsFor(accountId);
  return days.map((day) => {
    const rec = records[day];
    return (rec && rec.rank && rec.rank[queue]) || null;
  });
}

const sameReading = (a, b) => Boolean(a && b) && a.tier === b.tier && a.division === b.division && a.lp === b.lp;
// A gameRanks entry's rank after the game, as a reading.
const readingOf = (g) => ({ tier: g.tier, division: g.division, lp: g.lp });

/**
 * The rank progression chart's points for one Account and ranked Queue over
 * `days`, oldest first: every Captured Game (a record's gameRanks), plus a
 * day's Saved Rank where it shows games the app didn't capture.
 *
 * The Saved Rank is the rank when the day's last refresh ran, and games can
 * be captured after it. So it goes where its refresh's time (`rankAt`) puts
 * it among the day's games. A day saved before `rankAt` was kept has it
 * after its games. It's left out when it equals the rank before the day or
 * after one of its games (a reading the chart already has), unless games the
 * LP Log missed end on it: games that netted no LP still need an endpoint.
 *
 * Each point also lists the games the LP Log missed since the point before
 * it (`missed`): ranked games in match history (a record's rankedGames) that
 * no Captured Game accounts for. The chart estimates their rank from those
 * (estimateMissedGames in statsData.js); the first point has none, as
 * nothing says where they started.
 * @returns {Array<{ day, t, reading: { tier, division, lp }, game, missed }>}
 *   game is the gameRanks entry, or null for a day's Saved Rank; t (ms)
 *   orders points of several Accounts: the game's capture, the refresh, or
 *   else the end of the day; missed: [{ day, at, matchId, win, figures }]
 */
export function rankProgression(accountId, queue, days) {
  const records = recordsFor(accountId);
  const out = [];
  for (const day of days) {
    const rec = records[day];
    if (!rec) continue;
    const points = (Array.isArray(rec.gameRanks) ? rec.gameRanks : [])
      .filter((g) => g && g.queue === queue)
      .sort((a, b) => a.at - b.at)
      .map((g) => ({ day, t: g.at, reading: readingOf(g), game: g, missed: [] }));
    const saved = rec.rank && rec.rank[queue];
    if (saved) {
      const before = out.length ? out[out.length - 1].reading : null;
      const readings = [before, ...points.map((p) => p.reading)];
      const at = typeof rec.rankAt === 'number' ? rec.rankAt : null;
      const i = at == null ? -1 : points.findIndex((p) => p.game.at > at);
      points.splice(i === -1 ? points.length : i, 0, {
        day, t: at == null ? dayEndMs(day) : at, reading: saved, game: null, missed: [],
        repeat: readings.some((r) => sameReading(saved, r)),
      });
    }
    out.push(...points);
  }

  const unseen = missedGames(records, queue, days, out);
  for (let i = 1; i < out.length; i++) {
    const from = out[i - 1].t;
    out[i].missed = unseen.filter((g) => g.at > from && g.at <= out[i].t);
  }
  // A repeated Saved Rank with no Missed Games adds nothing; dropping it
  // leaves every other point's Missed Games as they are.
  return out
    .filter((p) => !(p.repeat && !p.missed.length))
    .map(({ repeat, ...p }) => p);
}

// A Captured Game is logged a little after its game ends.
const CAPTURE_WINDOW_MS = { before: 5 * 60 * 1000, after: 30 * 60 * 1000 };

// Ranked games in match history for `queue` over `days` that no captured
// game (in `points`) accounts for, by match or else by time, oldest first.
function missedGames(records, queue, days, points) {
  const captured = points.filter((p) => p.game);
  const capturedIds = new Set(captured.map((p) => p.game.matchId).filter(Boolean));
  const isCaptured = (g) => capturedIds.has(g.matchId)
    || captured.some((p) => !p.game.matchId && p.game.at >= g.at - CAPTURE_WINDOW_MS.before && p.game.at <= g.at + CAPTURE_WINDOW_MS.after);
  const out = [];
  for (const day of days) {
    const rec = records[day];
    for (const g of (rec && Array.isArray(rec.rankedGames) ? rec.rankedGames : [])) {
      if (g && g.queue === queue && typeof g.at === 'number' && !isCaptured(g)) out.push({ ...g, day });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

function dayEndMs(dayKey) {
  return dayDate(dayKey).setHours(23, 59, 59);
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
