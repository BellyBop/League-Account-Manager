'use strict';

// Game flow and LP capture: watches the gameflow phase across the regular
// poll, snapshots ranked stats when a game starts and diffs them when it ends.
// All of it hangs off module-level state that only trackGameflow() advances,
// so it must only be driven from getCurrentSummoner's poll.

const { rankValue, queueKeyForQueueType } = require('../rank');
const { lcuGet } = require('./connection');

// Tracks gameflow-phase across polls so callers can detect two things:
// "a game just started" (the moment to snapshot pre-game ranked stats —
// see preGameRankedSnapshot below) and "a game that was in progress just
// ended" (used both to trigger one automatic refresh of the active
// account's card, and to trigger the post-game stats capture below).
// Deliberately NOT keyed on a literal "EndOfGame" phase string — a real
// captured phase trace showed this client version going straight from
// InProgress to "PreEndOfGame" to "Lobby" at a 15s poll interval, without
// ever landing exactly on "EndOfGame". Watching for that name specifically
// meant the capture silently never fired. Leaving InProgress is the one
// transition confirmed reliable at this poll granularity. Resets when the
// client isn't running, so stale state from a closed client can't fire a
// false positive against a later session.
let lastGameflowPhase = null;

async function pollGameflowTransition(lockfile) {
  let phase = null;
  try {
    const result = await lcuGet(lockfile, '/lol-gameflow/v1/gameflow-phase');
    if (typeof result === 'string') phase = result;
  } catch (e) {
    // Non-fatal — just means we can't tell right now.
  }
  const previous = lastGameflowPhase;
  // A failed read (null) mid-game isn't evidence the game ended — keep the
  // last real phase, or an InProgress → (blip) → Lobby sequence would lose
  // both the game-end transition and its LP capture. A closed client resets
  // this separately (see resetGameflow).
  if (phase != null) lastGameflowPhase = phase;
  return {
    phase,
    gameJustStarted: previous !== 'InProgress' && phase === 'InProgress',
    gameJustEnded: previous === 'InProgress' && phase !== 'InProgress' && phase != null,
  };
}

// The post-game stats block isn't available the instant a game ends — it
// turns out NOT to carry a ranked LP field at all (confirmed by inspecting
// a real captured block: it has combat stats, XP/IP rewards, and skin
// unlocks, but nothing resembling LP or a ranked-tier change). Real
// per-game LP instead comes from diffing current-ranked-stats before/after
// the game — see computeRankedLpDelta, which reads only whether the game
// was ranked, its queue type and its game id from this block. Retries
// with a real gap, since this is captured right as the game leaves
// InProgress (see the note above pollGameflowTransition) — earlier than the
// data is guaranteed to be ready.
async function getEndOfGameStats(lockfile) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
    try {
      return await lcuGet(lockfile, '/lol-end-of-game/v1/eog-stats-block');
    } catch (e) {
      // Not populated yet (or this game had no ranked stats) — retry.
    }
  }
  return null;
}

// Every ranked queue's entry from the LCU's own ranked-stats endpoint, keyed
// by queueType — this is what actually updates the instant a ranked game
// finishes (it's what draws the client's own "Victory! +18 LP" screen),
// unlike eog-stats-block. Snapshotting all of them (not just Solo) means the
// pre-game baseline is there whichever queue the game turns out to be.
async function getRankedEntries(lockfile) {
  try {
    const stats = await lcuGet(lockfile, '/lol-ranked/v1/current-ranked-stats');
    const queueMap = (stats && stats.queueMap) || {};
    const entries = {};
    for (const [queueType, entry] of Object.entries(queueMap)) {
      if (!entry) continue;
      entries[queueType] = {
        tier: entry.tier,
        division: entry.division,
        leaguePoints: entry.leaguePoints,
        wins: entry.wins,
        losses: entry.losses,
        // Days Until Decay, or null when the entry has none (see decay.js).
        daysUntilDecay: entry.warnings && Number.isFinite(entry.warnings.daysUntilDecay) ? entry.warnings.daysUntilDecay : null,
      };
    }
    return entries;
  } catch (e) {
    return null;
  }
}

async function getRankedEntry(lockfile, queueType) {
  const entries = await getRankedEntries(lockfile);
  return (entries && entries[queueType]) || null;
}

// Captured the moment a game starts (see pollGameflowTransition's
// gameJustStarted), consumed the moment that same game ends. One-shot by
// design: if the app wasn't running when the game started, there's no
// baseline to diff against, so no delta gets reported for it — rather than
// comparing against some older, unrelated snapshot.
let preGameRankedSnapshot = null;

// Diffs ranked-stats before vs. after a completed ranked game (Solo/Duo,
// Flex or 5s — see queueKeyForQueueType) to get a real per-game LP change —
// Riot's public API has no such field, and (as of this client version)
// neither does eog-stats-block, so this is the only source that actually
// has it locally.
async function computeRankedLpDelta(lockfile, endOfGameStats) {
  const snapshot = preGameRankedSnapshot;
  preGameRankedSnapshot = null;
  if (!snapshot) return null;
  if (!endOfGameStats || !endOfGameStats.ranked) return null;
  const queueType = endOfGameStats.queueType;
  const queue = queueKeyForQueueType(queueType);
  if (!queue) return null;
  const pre = snapshot[queueType];
  if (!pre) return null;
  // Kept so the 5s tab can learn that queue's match-v5 queueId from this
  // game once it shows up in match history (see lib/todayMatches.js).
  const gameId = endOfGameStats.gameId || null;

  // current-ranked-stats can lag the post-game screen by several seconds —
  // if the win/loss count hasn't moved yet, it's probably just not updated,
  // so retry with a real gap before concluding it genuinely didn't count
  // (a remake). The win/loss counter and the LP field don't always land in
  // the same read, either: a loss can show up before its LP hit does, which
  // reads as a real, non-remake game with tier/division/LP all identical to
  // pre — a combination that doesn't happen for a genuine result. Keep
  // retrying through that too, or it gets reported as a false "0 LP".
  let post = await getRankedEntry(lockfile, queueType);
  for (let attempt = 0; attempt < 3; attempt++) {
    const recordMoved = post && post.wins + post.losses > pre.wins + pre.losses;
    const lpLooksStale =
      recordMoved &&
      post.tier === pre.tier &&
      post.division === pre.division &&
      post.leaguePoints === pre.leaguePoints;
    if (recordMoved && !lpLooksStale) break;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    post = await getRankedEntry(lockfile, queueType);
  }
  if (!post) return null;

  if (post.wins + post.losses <= pre.wins + pre.losses) {
    // Ranked in queue-select, but didn't actually count — a remake.
    return { queue, queueType, gameId, remake: true, promoted: false, demoted: false, lpChange: null, pre, post };
  }

  const sameRank = pre.tier === post.tier && pre.division === post.division;
  const preValue = rankValue({ tier: pre.tier, rank: pre.division, lp: pre.leaguePoints });
  const postValue = rankValue({ tier: post.tier, rank: post.division, lp: post.leaguePoints });
  const rankImproved = !sameRank && preValue != null && postValue != null && postValue > preValue;
  const rankWorsened = !sameRank && preValue != null && postValue != null && postValue < preValue;

  return {
    queue,
    queueType,
    gameId,
    remake: false,
    promoted: rankImproved,
    demoted: rankWorsened,
    // A raw LP subtraction only means anything within the same tier/division
    // — crossing a promotion/demotion boundary resets the LP counter, so a
    // number there would be misleading rather than just imprecise.
    lpChange: sameRank ? post.leaguePoints - pre.leaguePoints : null,
    pre,
    post,
  };
}

// One poll's worth of game-flow tracking: advances the phase, takes the
// pre-game snapshot when a game starts, and returns the LP delta when one ends.
async function trackGameflow(lockfile) {
  const { gameJustStarted, gameJustEnded } = await pollGameflowTransition(lockfile);

  if (gameJustStarted) {
    preGameRankedSnapshot = await getRankedEntries(lockfile);
  }

  const lpDelta = gameJustEnded ? await computeRankedLpDelta(lockfile, await getEndOfGameStats(lockfile)) : null;
  return { gameJustEnded, lpDelta };
}

// The client isn't running: forget the phase and any pre-game snapshot so
// stale state can't fire a false transition against a later session.
function resetGameflow() {
  lastGameflowPhase = null;
  preGameRankedSnapshot = null;
}

// Last real gameflow phase (Lobby, ChampSelect, InProgress, ...).
function lastPhase() {
  return lastGameflowPhase;
}

module.exports = { trackGameflow, resetGameflow, lastPhase, getRankedEntries };
