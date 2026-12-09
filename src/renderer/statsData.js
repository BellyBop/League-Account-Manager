// ---------------------------------------------------------------------------
// What the Stats tab computes from Daily Records: Period windows, the Queue
// list (grouped by display name), "Only main", per-day net LP, and the Rank
// Progression points the Rank charts and the Today strip share, with Missed
// Games estimated. Pure, apart from reading the loaded records (dailyData.js)
// and settings.
//
// Interface: periodDays, seasonStart, onlyMainIds, statsQueues, queueMatcher,
// dailyNetLp, RANKED_STATS_QUEUES;
// rankProgressionPoints(accountId, queue, days), estimateSteps(from, to, wins),
// estimateMissedGames(points), dayNetLp(accountId, queue, day).
// ---------------------------------------------------------------------------

import { settings, isFiniteNumber } from './shared.js';
import { dailyRecords, queueNames, addDays, dayRange, normalQueueKey, rankProgression } from './dailyData.js';
import { rankPoints } from './charts.js';

// The first day of each ranked season (one ranked reset a year), oldest
// first. Add the next date when Riot announces it; until then the latest
// entry stays the current season.
//   2025: 9 Jan 2025 (Season 2025, patch 25.S1.1)
//   2026: 8 Jan 2026 (Season 2026 "For Demacia", patch 26.1, ranked reset)
const SEASON_STARTS = ['2025-01-09', '2026-01-08'];

export function seasonStart(today) {
  let start = SEASON_STARTS[0];
  for (const s of SEASON_STARTS) if (s <= today) start = s;
  return start;
}

/**
 * The day keys of a Period, oldest first, ending today.
 * @param {'7d'|'30d'|'season'|'all'} period
 * @param {string[]} accountIds Lifetime starts at their earliest record
 */
export function periodDays(period, today, accountIds) {
  if (period === '7d') return dayRange(addDays(today, -6), today);
  if (period === 'season') return dayRange(seasonStart(today), today);
  if (period === 'all') {
    let earliest = today;
    for (const id of accountIds) {
      for (const day of Object.keys(dailyRecords[id] || {})) if (day < earliest) earliest = day;
    }
    return dayRange(earliest, today);
  }
  return dayRange(addDays(today, -29), today);
}

export function onlyMainIds(list) {
  return list.filter((a) => typeof a.accountType === 'string' && a.accountType.trim().toLowerCase() === 'main').map((a) => a.id);
}

// Ranked Queues, always listed (so they can be picked before any games).
export const RANKED_STATS_QUEUES = [
  { id: 'solo', name: 'Solo/Duo' },
  { id: 'flex', name: 'Flex' },
  { id: 'fives', name: 'Ranked 5s' },
];
const RANKED_IDS = new Set(RANKED_STATS_QUEUES.map((q) => q.id));

// A record's Queue key -> the Queue the Stats tab shows it under: ranked
// keys as they are, every other key by its display name ("Other" when it
// has none), so ids that share a name are one Queue.
function statsQueueId(key) {
  const k = normalQueueKey(key, settings.fivesQueueIds || []);
  if (RANKED_IDS.has(k)) return k;
  return `name:${(k !== 'other' && queueNames[k]) || 'Other'}`;
}

// (recordKey) => whether it counts toward the Stats Queue `id` ('all' for
// every Queue).
export function queueMatcher(id) {
  if (id === 'all') return () => true;
  return (key) => statsQueueId(key) === id;
}

/**
 * Every Queue the Accounts played over `days`, ranked first (Solo/Duo and
 * Flex always; Ranked 5s when played), then the rest by playtime.
 * @returns {{ id, name, ranked, games, wins, losses, seconds }[]}
 */
export function statsQueues(accountIds, days) {
  const byId = new Map();
  for (const q of RANKED_STATS_QUEUES) byId.set(q.id, { ...q, ranked: true, games: 0, wins: 0, losses: 0, seconds: 0 });
  for (const id of accountIds) {
    const records = dailyRecords[id] || {};
    for (const day of days) {
      const rec = records[day];
      if (!rec || !rec.queues) continue;
      for (const [key, t] of Object.entries(rec.queues)) {
        const qid = statsQueueId(key);
        if (!byId.has(qid)) byId.set(qid, { id: qid, name: qid.slice(5), ranked: false, games: 0, wins: 0, losses: 0, seconds: 0 });
        const q = byId.get(qid);
        for (const f of ['games', 'wins', 'losses', 'seconds']) q[f] += Number.isFinite(t && t[f]) ? t[f] : 0;
      }
    }
  }
  const ranked = [...byId.values()].filter((q) => q.ranked && (q.id !== 'fives' || q.games > 0));
  const rest = [...byId.values()].filter((q) => !q.ranked).sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name));
  return [...ranked, ...rest];
}

// Net LP per day from rank points per day: each reading minus the reading
// before it, on the day of the later reading (0 on days without one).
export function dailyNetLp(points) {
  let prev = null;
  return points.map((p) => {
    if (p == null) return 0;
    const net = prev == null ? 0 : p - prev;
    prev = p;
    return net;
  });
}

// --- Rank Progression points ------------------------------------------------

// Past this many LP a game, an estimate assuming each win and loss moved the
// same LP is not believed.
const MAX_ESTIMATED_LP = 60;

/**
 * The rank (points) after each of `wins.length` games that took a rank from
 * `from` to `to`, when only their results are known. Riot's match history
 * gives no LP, so each win and each loss is taken to move the same LP:
 * (to - from) / (wins - losses). When the results can't explain the change
 * (e.g. more losses than wins yet a gain), the change is spread evenly. The
 * last game always lands on `to`.
 */
export function estimateSteps(from, to, wins) {
  const n = wins.length;
  const change = to - from;
  const w = wins.filter(Boolean).length;
  const perGame = w !== n - w ? change / (w - (n - w)) : NaN;
  const steps = perGame > 0 && perGame <= MAX_ESTIMATED_LP
    ? wins.map((win) => (win ? perGame : -perGame))
    : wins.map(() => change / n);
  let at = from;
  const out = steps.map((s) => Math.round((at += s)));
  out[n - 1] = to;
  return out;
}

/**
 * Points with the games the LP Log missed put in, each with an estimated
 * rank (estimateSteps) between the point before them and where they ended:
 * a day's Saved Rank, which the last of them replaces, or a Captured Game's
 * rank before it (its rank after, less its LP change). Estimated points have
 * `game` null and `estimate`: { win, lpChange, matchId, figures }.
 */
export function estimateMissedGames(points) {
  const out = [];
  for (const p of points) {
    const prev = out[out.length - 1];
    const missed = p.missed || [];
    const end = !p.game ? p.value : isFiniteNumber(p.game.lpChange) ? p.value - p.game.lpChange : null;
    if (!prev || !missed.length || end == null) { out.push(p); continue; }
    const values = estimateSteps(prev.value, end, missed.map((g) => g.win === true));
    missed.forEach((g, k) => out.push({
      day: g.day, t: g.at, value: values[k], game: null,
      estimate: { win: g.win === true, lpChange: values[k] - (k ? values[k - 1] : prev.value), matchId: g.matchId || null, figures: g.figures || null },
    }));
    if (p.game) out.push(p);
  }
  return out;
}

/**
 * One Account's Rank Progression as the Rank charts draw it: its points
 * (rankProgression in dailyData.js) with rank points as `value`, and the
 * games the LP Log missed estimated in (estimateMissedGames).
 */
export function rankProgressionPoints(accountId, queue, days) {
  return estimateMissedGames(rankProgression(accountId, queue, days)
    .map((p) => ({ ...p, value: rankPoints(p.reading) }))
    .filter((p) => p.value != null));
}

// How far back dayNetLp looks for the last known rank before the day.
const NET_LP_LOOKBACK_DAYS = 30;

/**
 * One Account's LP gained on `day` in a ranked Queue, from the same points
 * as the chart: the rank after the day's last point less the last known rank
 * before the day, so games the app didn't see count too (their split per
 * game estimated, see estimateMissedGames). Without a known rank before the
 * day, the first point counts only its own captured LP change.
 * @returns {{ total, games, estimated, captured: { lp, games } }} games:
 *   the day's games with a point (captured or estimated); captured: the
 *   Captured Games' own LP changes, so a caller can add captures newer than
 *   the records
 */
export function dayNetLp(accountId, queue, day) {
  const points = rankProgressionPoints(accountId, queue, dayRange(addDays(day, -NET_LP_LOOKBACK_DAYS), day));
  const out = { total: 0, games: 0, estimated: false, captured: { lp: 0, games: 0 } };
  let prev = null;
  for (const p of points) {
    if (p.day === day) {
      const own = p.game && isFiniteNumber(p.game.lpChange) ? p.game.lpChange : null;
      const change = prev ? p.value - prev.value : own;
      if (change != null) out.total += change;
      if (p.game || p.estimate) out.games += 1;
      if (p.estimate || (prev && prev.estimate)) out.estimated = true;
      if (own != null) { out.captured.lp += own; out.captured.games += 1; }
    }
    prev = p;
  }
  return out;
}
