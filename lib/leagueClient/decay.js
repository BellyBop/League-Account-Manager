'use strict';

const { getRankedEntries } = require('./gameflow');
const { isDiamondOrHigher } = require('../rank');

// Days Until Decay (see GLOSSARY.md) for the Signed-in Account, from the
// Solo/Duo entry of /lol-ranked/v1/current-ranked-stats. Confirmed live on a
// Diamond III Account (2026-12):
//   "warnings":{"daysUntilDecay":12,"demotionWarning":0,
//               "displayDecayWarning":false,"timeUntilInactivityStatusChanges":-1}
// The figure is there whether or not the client is showing its own warning
// (displayDecayWarning), so the flag is ignored. A negative figure, a missing
// warnings object or a tier below Diamond is "no reading".
//
// Decay only moves once a day or after a game, so it's cached per puuid and
// re-read on sign-in, a forced refresh, or after DECAY_TTL_MS. Not forced when
// a game ends: the ranked stats can lag the post-game screen by several
// seconds (see computeRankedLpDelta in gameflow.js). A reading taken in that
// gap misses the game and reads a day low (the safe direction) until the next
// read, at most DECAY_TTL_MS later.
const DECAY_TTL_MS = 10 * 60 * 1000;
let decayCache = { puuid: null, at: 0, value: null };

// Read through getRankedEntries (gameflow.js), the existing ranked-entries
// call, which keeps each entry's daysUntilDecay.
function readingFromRankedEntries(entries, now) {
  const solo = entries && entries.RANKED_SOLO_5x5;
  if (!solo || !isDiamondOrHigher(solo.tier)) return null;
  const days = solo.daysUntilDecay;
  if (!Number.isFinite(days) || days < 0) return null;
  return { daysUntilDecay: days, readAt: now };
}

/** @returns {Promise<null|{daysUntilDecay:number, readAt:number}>} */
async function getDecayReading(lockfile, puuid, force) {
  const now = Date.now();
  if (!force && decayCache.puuid === puuid && now - decayCache.at < DECAY_TTL_MS) return decayCache.value;
  // Unreadable right now (getRankedEntries gives null): no reading, and the
  // stored one is kept.
  const value = readingFromRankedEntries(await getRankedEntries(lockfile), now);
  decayCache = { puuid, at: now, value };
  return value;
}

module.exports = { getDecayReading };
