'use strict';

// What the live game panel (lib/liveGame.js) asks the Riot API: the game a
// player is in right now (spectator-v5), and each player's API puuid and
// ranked entries, cached here for the session / 10 minutes.

const { REGIONS } = require('../regions');
const { riotGet } = require('./http');

// --- Live game (spectator) + per-player ranks ---------------------------------
// The League Client's puuid is NOT the one the Riot API understands: the API
// hands each API key its own encrypted puuids, and rejects any other with
// "Exception decrypting". So players the client names are looked up by Riot
// ID (account-v1) first. Cached for the session — an ID never changes.
const apiPuuidCache = new Map(); // `${region}:${name#tag lowercased}` -> puuid

async function fetchPuuidByRiotId({ apiKey, region, gameName, tagLine }) {
  const routing = REGIONS[region];
  if (!routing || !gameName || !tagLine) return null;
  const key = `${region}:${gameName}#${tagLine}`.toLowerCase();
  if (apiPuuidCache.has(key)) return apiPuuidCache.get(key);
  const account = await riotGet(
    `https://${routing.account}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/` +
      `${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`,
    apiKey
  );
  const puuid = account && account.puuid ? account.puuid : null;
  if (puuid) apiPuuidCache.set(key, puuid);
  return puuid;
}

const RANK_CACHE_MS = 10 * 60 * 1000;
const rankCache = new Map(); // `${region}:${puuid}` -> { at, entries }

// A player's ranked entries (league-v4), cached for 10 minutes — the live
// panel looks up up to ten players and is re-asked on every poll.
async function fetchRankEntries({ apiKey, region, puuid }) {
  const routing = REGIONS[region];
  if (!routing || !puuid) return [];
  const key = `${region}:${puuid}`;
  const hit = rankCache.get(key);
  if (hit && Date.now() - hit.at < RANK_CACHE_MS) return hit.entries;
  const entries = await riotGet(
    `https://${routing.platform}.api.riotgames.com/lol/league/v4/entries/by-puuid/${encodeURIComponent(puuid)}`,
    apiKey
  );
  const clean = Array.isArray(entries) ? entries : [];
  rankCache.set(key, { at: Date.now(), entries: clean });
  return clean;
}

// The game this player is in right now (spectator-v5), or null if none.
async function fetchActiveGame({ apiKey, region, puuid }) {
  if (!apiKey) throw new Error('NO_KEY');
  const routing = REGIONS[region];
  if (!routing) throw new Error(`Unknown region: ${region}`);
  try {
    return await riotGet(
      `https://${routing.platform}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${encodeURIComponent(puuid)}`,
      apiKey
    );
  } catch (e) {
    if (e.code === 404) return null;
    throw e;
  }
}

module.exports = { fetchPuuidByRiotId, fetchRankEntries, fetchActiveGame };
