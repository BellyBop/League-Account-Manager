'use strict';

// Real per-game LP is something Riot's public API and even the LCU's own
// eog-stats-block don't expose (see computeRankedLpDelta in
// lib/leagueClient/gameflow.js) — it only exists because this app captures it live,
// game by game, at the moment each one ends. Unlike the Today W/L (which
// rebuilds from real match history via ensureTodayMatches and is always a
// complete picture of the day), a daily LP total can only ever include
// games this app was actually open to catch start-to-finish on this PC — so
// it's an honest running log of captured games, not a full-day guarantee.

const { isFromToday, rankValue, TODAY_QUEUE_KEYS, isKnownTier, isKnownDivision } = require('./rank');

const MAX_LOG_ENTRIES = 40; // a very heavy day of ranked games, with room to spare

// Appends one captured game's LP delta (see computeRankedLpDelta's return
// shape) onto the account, then recomputes today's running total from
// scratch from the log — so the total is always derived, never drifted.
function recordLpDelta(account, delta) {
  const entry = { ...delta, capturedAt: Date.now() };
  const log = Array.isArray(account.lpLog) ? account.lpLog : [];
  log.push(entry);
  account.lpLog = log.slice(-MAX_LOG_ENTRIES);
  account.lastLpDelta = entry;
  account.netLpToday = computeNetLpToday(account);
  return account.netLpToday;
}

// A promotion or demotion crosses a tier/division boundary, where a raw LP
// subtraction is meaningless (see computeRankedLpDelta's lpChange: null) —
// but Riot's actual ranked LP still carries over across that boundary (e.g.
// a win at 95 LP crosses 100, promotes, and the excess LP carries into the
// new division) rather than resetting to zero. So pre/post can still be
// diffed honestly on rankValue's normalized tier+division+lp scale instead
// of a raw subtraction. Remakes don't count as a played game at all.
function lpChangeFor(e) {
  if (typeof e.lpChange === 'number') return e.lpChange;
  if (!e.pre || !e.post) return null;
  const preValue = rankValue({ tier: e.pre.tier, rank: e.pre.division, lp: e.pre.leaguePoints });
  const postValue = rankValue({ tier: e.post.tier, rank: e.post.division, lp: e.post.leaguePoints });
  if (preValue == null || postValue == null) return null;
  return postValue - preValue;
}

// One running total per tracked ranked queue ({ solo, flex, fives }), one per
// "Today" tab on the card. Entries logged before Flex/5s were tracked have no
// `queue` field — back then only Solo/Duo was ever captured, so they're Solo.
function computeNetLpToday(account) {
  const log = Array.isArray(account.lpLog) ? account.lpLog : [];
  const todayStr = new Date().toDateString();
  const todays = log.filter((e) => isFromToday(e.capturedAt, todayStr));

  const byQueue = {};
  for (const key of TODAY_QUEUE_KEYS) {
    byQueue[key] = { total: 0, gamesCounted: 0, promotions: 0, demotions: 0, remakes: 0 };
  }

  for (const e of todays) {
    const net = byQueue[e.queue || 'solo'];
    if (!net) continue;

    if (e.remake) {
      net.remakes += 1;
      continue;
    }

    if (e.promoted) net.promotions += 1;
    if (e.demoted) net.demotions += 1;

    const change = lpChangeFor(e);
    if (typeof change === 'number') {
      net.total += change;
      net.gamesCounted += 1;
    }
  }

  return byQueue;
}

// LP entries normally come from computeRankedLpDelta, but a restored backup
// is untrusted input — rebuild each entry from only the fields the app
// uses, each type-checked, so nothing malformed (or markup) reaches the card.
// Returns null for anything that isn't an object.
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function sanitizeRankSnapshot(r) {
  if (!r || typeof r !== 'object' || !isKnownTier(r.tier)) return null;
  return {
    tier: r.tier,
    division: isKnownDivision(r.division) ? r.division : undefined,
    leaguePoints: num(r.leaguePoints) ?? 0,
    wins: num(r.wins) ?? 0,
    losses: num(r.losses) ?? 0,
  };
}

function sanitizeLpEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  // No queue means an entry from before Flex was captured (Solo/Duo). A queue
  // this version doesn't track is dropped: read as Solo it would start
  // counting toward Solo/Duo, which computeNetLpToday never did.
  if (e.queue != null && !TODAY_QUEUE_KEYS.includes(e.queue)) return null;
  const pre = sanitizeRankSnapshot(e.pre);
  const post = sanitizeRankSnapshot(e.post);
  return {
    queue: TODAY_QUEUE_KEYS.includes(e.queue) ? e.queue : 'solo',
    queueType: typeof e.queueType === 'string' ? e.queueType.slice(0, 64) : undefined,
    gameId: num(e.gameId),
    remake: e.remake === true,
    // A promotion/demotion line needs the rank it ended on.
    promoted: e.promoted === true && Boolean(post),
    demoted: e.demoted === true && Boolean(post),
    lpChange: num(e.lpChange),
    pre,
    post,
    capturedAt: num(e.capturedAt) ?? 0,
  };
}

module.exports = { recordLpDelta, computeNetLpToday, sanitizeLpEntry, lpChangeFor, MAX_LOG_ENTRIES };
