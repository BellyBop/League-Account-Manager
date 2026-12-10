// ---------------------------------------------------------------------------
// Rank Progression (GLOSSARY.md): one Account's rank in one ranked Queue,
// game by game, built from Daily Records only (ADR-0001). The single reader
// of a Rank Progression: the Rank charts, the Stats tab, a card's Rank
// history and the Today strip all ask here, so their LP figures agree.
//
// Interface:
//   rankProgressionPoints(accountId, queue, days) - the chart's points
//   dayNetLp(accountId, queue, day)               - one day's net LP
//   rankFigures(accountId, queue, days)           - per-day rank and LP
//
// Inside: where a day's Saved Rank goes among its games, which ranked games
// are Missed Games, and their estimated rank and LP.
// ---------------------------------------------------------------------------

import { isFiniteNumber } from './shared.js';
import { recordsFor, dayDate, addDays, dayRange } from './dailyData.js';
import { rankPoints } from './charts.js';

const sameReading = (a, b) => Boolean(a && b) && a.tier === b.tier && a.division === b.division && a.lp === b.lp;
// A gameRanks entry's rank after the game, as a reading.
const readingOf = (g) => ({ tier: g.tier, division: g.division, lp: g.lp });

/**
 * The progression's readings for one Account and ranked Queue over `days`,
 * oldest first: every Captured Game (a record's gameRanks), plus a day's
 * Saved Rank where it shows games the app didn't capture.
 *
 * The Saved Rank is the rank when the day's last refresh ran, and games can
 * be captured after it. So it goes where its refresh's time (`rankAt`) puts
 * it among the day's games. A day saved before `rankAt` was kept has it
 * after its games. It's left out when it equals the rank before the day or
 * after one of its games (a reading the chart already has), unless games the
 * LP Log missed end on it: games that netted no LP still need an endpoint.
 *
 * Each point also lists the Missed Games since the point before it
 * (`missed`): ranked games in match history (a record's rankedGames) that no
 * Captured Game accounts for. The first point has none, as nothing says
 * where they started.
 * @returns {Array<{ day, t, reading: { tier, division, lp }, game, missed }>}
 *   game is the gameRanks entry, or null for a day's Saved Rank; t (ms)
 *   orders points of several Accounts: the game's capture, the refresh, or
 *   else the end of the day; missed: [{ day, at, matchId, win, figures }]
 */
function rankProgression(accountId, queue, days) {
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

// --- Missed Game estimates ---------------------------------------------------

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
function estimateSteps(from, to, wins) {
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
 * Points with the Missed Games put in, each with an estimated rank
 * (estimateSteps) between the point before them and where they ended: a
 * day's Saved Rank, which the last of them replaces, or a Captured Game's
 * rank before it (its rank after, less its LP change). Estimated points have
 * `game` null and `estimate`: { win, lpChange, matchId, figures }.
 */
function estimateMissedGames(points) {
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

// --- Interface -----------------------------------------------------------------

/**
 * One Account's Rank Progression as the Rank charts draw it: its points with
 * rank points as `value`, and the Missed Games estimated in.
 */
export function rankProgressionPoints(accountId, queue, days) {
  return estimateMissedGames(rankProgression(accountId, queue, days)
    .map((p) => ({ ...p, value: rankPoints(p.reading) }))
    .filter((p) => p.value != null));
}

// How far back a day's net LP looks for the last known rank before it.
const NET_LP_LOOKBACK_DAYS = 30;

// The progression's points over `days`, plus the lookback before them.
function pointsWithLookback(accountId, queue, days) {
  return rankProgressionPoints(accountId, queue, dayRange(addDays(days[0], -NET_LP_LOOKBACK_DAYS), days[days.length - 1]));
}

// One day's net LP from the points: the rank after the day's last point less
// the last known rank in the NET_LP_LOOKBACK_DAYS before the day. Without
// one, the first point counts only its own captured LP change.
function netLpOn(points, day) {
  const out = { total: 0, games: 0, estimated: false, captured: { lp: 0, games: 0 } };
  const lookbackFrom = addDays(day, -NET_LP_LOOKBACK_DAYS); // day keys sort as strings
  let prev = null;
  for (const p of points) {
    if (p.day > day) break;
    if (p.day < lookbackFrom) continue;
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

/**
 * One Account's LP gained on `day` in a ranked Queue, from the same points as
 * the chart, so games the app didn't see count too (their split per game
 * estimated).
 * @returns {{ total, games, estimated, captured: { lp, games } }} games:
 *   the day's games with a point (captured or estimated); captured: the
 *   Captured Games' own LP changes, so a caller can add captures newer than
 *   the records
 */
export function dayNetLp(accountId, queue, day) {
  return netLpOn(pointsWithLookback(accountId, queue, [day]), day);
}

/**
 * Per-day rank and LP for one Account in a ranked Queue over `days` (oldest
 * first), from the same points as the chart and dayNetLp.
 * @returns {{ values, daily, gained, lp, now, peak }}
 *   values: rank points at the end of each day (null on days with none);
 *   daily: each day's net LP (dayNetLp's total); gained: LP gained so far,
 *   null before the first day with a rank; lp: LP gained over the days (null
 *   when no rank is known); now / peak: the latest and highest day-end rank
 */
export function rankFigures(accountId, queue, days) {
  const points = days.length ? pointsWithLookback(accountId, queue, days) : [];
  const records = recordsFor(accountId);
  // A day with no point (no games, so its Saved Rank repeated and was left
  // out) still ends on its Saved Rank.
  const values = days.map((day) => {
    const own = points.filter((p) => p.day === day);
    if (own.length) return own[own.length - 1].value;
    const saved = records[day] && records[day].rank && records[day].rank[queue];
    return saved ? rankPoints(saved) : null;
  });
  const daily = days.map((day) => netLpOn(points, day).total);
  const first = values.findIndex((v) => v != null);
  let sum = 0;
  const gained = days.map((_, i) => {
    if (first === -1 || i < first) return null;
    sum += daily[i];
    return sum;
  });
  const known = values.filter((v) => v != null);
  return {
    values,
    daily,
    gained,
    lp: first === -1 ? null : sum,
    now: known.length ? known[known.length - 1] : null,
    peak: known.length ? Math.max(...known) : null,
  };
}
