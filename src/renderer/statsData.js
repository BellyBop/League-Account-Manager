// ---------------------------------------------------------------------------
// What the Stats tab computes from Daily Records: Period windows, the Queue
// list (grouped by display name), "Only main", and per-day net LP. Pure,
// apart from reading the loaded records (dailyData.js) and settings.
//
// Interface: periodDays, seasonStart, onlyMainIds, statsQueues, queueMatcher,
// dailyNetLp, RANKED_STATS_QUEUES.
// ---------------------------------------------------------------------------

import { settings } from './shared.js';
import { dailyRecords, queueNames, addDays, dayRange, normalQueueKey } from './dailyData.js';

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
