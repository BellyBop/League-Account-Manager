'use strict';

const { readLockfile, lcuGet, readClientRegion } = require('./connection');
const { getAccountInventory } = require('./inventory');
const { getAccountStanding } = require('./standing');
const { getDecayReading } = require('./decay');
const { trackGameflow, resetGameflow, lastPhase } = require('./gameflow');

// The regular poll's view of the League Client: who's signed in, their
// inventory, standing and Days Until Decay, and this poll's game-flow result (game just ended,
// real LP delta).

/**
 * @returns {Promise<object>} { signedIn: false } if the client isn't running
 *   or nobody's logged in yet, else { signedIn: true, puuid, gameName,
 *   tagLine, region, summonerLevel, profileIconId } (region: the client's
 *   Region key, or null when unknown). Always includes `gameJustEnded`
 *   (true for exactly one poll right after an in-progress game ends) and
 *   `lpDelta` (the real ranked LP change for that
 *   game, only on the poll where a game just ended and a pre-game snapshot
 *   existed to diff against — null otherwise).
 */
// Tracks which account the last poll saw signed in, so the poll right after an
// account switch can force a fresh inventory read instead of waiting out the
// retry gap.
let lastSignedInPuuid = null;

async function getCurrentSummoner(forceInventory) {
  const lockfile = readLockfile();
  if (!lockfile) {
    resetGameflow();
    lastSignedInPuuid = null;
    // League isn't open — but a suspended account can still be signed in to
    // the Riot Client (League won't let it in), and that's exactly when the
    // ban is worth knowing about.
    const standing = await getAccountStanding(null, null, false).catch(() => null);
    return { signedIn: false, gameJustEnded: false, lpDelta: null, standing };
  }

  const { gameJustEnded, lpDelta } = await trackGameflow(lockfile);

  // League is open but nobody's logged in to it — notably a suspended account,
  // which sits on League's ban screen (confirmed live: current-summoner 404s
  // "You are not logged in" while the Riot Client still serves the account's
  // userinfo with its restrictions). Read standing from the Riot Client only:
  // League's honor profile answers 0 in this state, which isn't real.
  const notSignedIn = async () => ({
    signedIn: false,
    gameJustEnded,
    lpDelta,
    standing: await getAccountStanding(null, null, false).catch(() => null),
  });

  try {
    const summoner = await lcuGet(lockfile, '/lol-summoner/v1/current-summoner');
    if (!summoner || !summoner.puuid) return await notSignedIn();
    const justSignedIn = lastSignedInPuuid !== summoner.puuid;
    lastSignedInPuuid = summoner.puuid;
    const inventory = await getAccountInventory(lockfile, summoner, forceInventory || justSignedIn).catch(() => null);
    const standing = await getAccountStanding(lockfile, summoner.puuid, forceInventory || justSignedIn).catch(() => null);
    const decay = await getDecayReading(lockfile, summoner.puuid, forceInventory || justSignedIn).catch(() => null);
    return {
      signedIn: true,
      puuid: summoner.puuid,
      region: await readClientRegion(lockfile),
      gameName: summoner.gameName || summoner.displayName || '',
      tagLine: summoner.tagLine || '',
      summonerLevel: summoner.summonerLevel,
      profileIconId: summoner.profileIconId,
      inventory,
      standing,
      // Days Until Decay for a Diamond+ Account, or null (see decay.js).
      decay,
      // Last real gameflow phase (Lobby, ChampSelect, InProgress, ...) — the
      // renderer uses it to know when to show the live game panel.
      phase: lastPhase(),
      gameJustEnded,
      lpDelta,
    };
  } catch (e) {
    // Client running but not signed in yet (still at the login screen), or
    // this LCU endpoint's shape changed — either way, just report "unknown."
    return notSignedIn();
  }
}

module.exports = { getCurrentSummoner };
