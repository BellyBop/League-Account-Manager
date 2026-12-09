'use strict';

// Everything a card shows for one account (fetchAccountData): Riot ID ->
// puuid, summoner level and icon, Solo / Flex / Ranked 5s rank, and the last
// 5 games (through getMatchDetails in matches.js).

const { queueKeyForQueueType } = require('../rank');
const { REGIONS } = require('../regions');
const { riotGet } = require('./http');
const { getDDragonVersion, champIconUrl, profileIconUrl } = require('./dataDragon');
const { getMatchDetails } = require('./matches');

// A cached puuid can itself be malformed (seen live: Riot's account-v1 handed
// back a puuid that every by-puuid endpoint then 400s on forever with
// "Exception decrypting <that puuid>" — retrying the same request never helps
// since the puuid itself will never decrypt). Detected by the error actually
// quoting the puuid we sent, so this can't misfire on an unrelated 400.
function isBadPuuidError(message, puuid) {
  return Boolean(puuid) && /exception decrypting/i.test(message || '') && message.includes(puuid);
}

// Parse "GameName#TAG" into its two parts.
function parseRiotId(riotId) {
  const idx = (riotId || '').lastIndexOf('#');
  if (idx === -1) return null;
  const gameName = riotId.slice(0, idx).trim();
  const tagLine = riotId.slice(idx + 1).trim();
  if (!gameName || !tagLine) return null;
  return { gameName, tagLine };
}

/**
 * Fetch everything we display for one account: IGN, rank, last 5 games.
 * @param {object} opts { apiKey, riotId, region, knownPuuid?, matchCache? }
 *   knownPuuid — if the caller already resolved this exact riotId before,
 *     passing its puuid skips the account-v1 lookup call entirely.
 *   matchCache — plain object keyed by `${matchId}:${puuid}`, shared with getMatchDetails
 *     to avoid re-fetching matches already seen (see main.js).
 */
async function fetchAccountData(opts) {
  try {
    return await fetchAccountDataWithPuuid(opts);
  } catch (e) {
    // The cached puuid we were told to trust turned out to be bad — re-resolve
    // it from scratch (ignoring the cache) and try exactly once more, rather
    // than surfacing an error that a retry of the same request could never fix.
    if (opts.knownPuuid && isBadPuuidError(e.message, opts.knownPuuid)) {
      return await fetchAccountDataWithPuuid({ ...opts, knownPuuid: null });
    }
    throw e;
  }
}

async function fetchAccountDataWithPuuid({ apiKey, riotId, region, knownPuuid, matchCache }) {
  if (!apiKey) throw new Error('NO_KEY');
  const routing = REGIONS[region];
  if (!routing) throw new Error(`Unknown region: ${region}`);

  const parsed = parseRiotId(riotId);
  if (!parsed) throw new Error('BAD_RIOT_ID');

  const version = await getDDragonVersion();

  // 1) Riot ID -> PUUID (account-v1, regional host) — skipped when the
  // caller already knows the puuid for this exact riotId string.
  let puuid = knownPuuid;
  let gameName = parsed.gameName;
  let tagLine = parsed.tagLine;
  if (!puuid) {
    const account = await riotGet(
      `https://${routing.account}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/` +
        `${encodeURIComponent(parsed.gameName)}/${encodeURIComponent(parsed.tagLine)}`,
      apiKey
    );
    puuid = account.puuid;
    gameName = account.gameName;
    tagLine = account.tagLine;
  }

  // 2) PUUID -> summoner (summoner-v4, platform host). Gives us profile icon + level.
  const summoner = await riotGet(
    `https://${routing.platform}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${puuid}`,
    apiKey
  );

  // 3) Ranked entries (league-v4, platform host). Only a 404 means "no
  // entries this way" and is worth the older summonerId-keyed fallback. Any
  // other failure (429, 5xx, timeout) is rethrown: treating it as "no ranked
  // entries" would cache and show the account as Unranked in every queue
  // until the next good refresh, while failing the refresh keeps its last
  // known ranks on screen.
  let rankEntries = [];
  try {
    rankEntries = await riotGet(
      `https://${routing.platform}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`,
      apiKey
    );
  } catch (e) {
    if (e.code !== 404) throw e;
    if (summoner.id) {
      try {
        rankEntries = await riotGet(
          `https://${routing.platform}.api.riotgames.com/lol/league/v4/entries/by-summoner/${summoner.id}`,
          apiKey
        );
      } catch (fallbackErr) {
        if (fallbackErr.code !== 404) throw fallbackErr;
      }
    }
  }
  if (!Array.isArray(rankEntries)) rankEntries = [];

  const solo = rankEntries.find((r) => r.queueType === 'RANKED_SOLO_5x5');
  const flex = rankEntries.find((r) => r.queueType === 'RANKED_FLEX_SR');
  // Ranked 5s' queueType isn't documented — it's whichever ranked entry is
  // neither Solo nor Flex (see queueKeyForQueueType). If more than one
  // unrecognised ranked entry ever shows up, there's no telling which is 5s,
  // so none is shown rather than guessing.
  const fivesCandidates = rankEntries.filter((r) => queueKeyForQueueType(r.queueType) === 'fives');
  const fives = fivesCandidates.length === 1 ? fivesCandidates[0] : null;
  // An entry without a tier (e.g. still in placements) is shown as unranked
  // rather than "undefined undefined · undefined LP".
  const toRank = (e) => (e && e.tier ? { tier: e.tier, rank: e.rank, lp: e.leaguePoints, wins: e.wins, losses: e.losses } : null);
  // Riot's `inactive` flag is the Decay fallback for a Diamond+ card with no
  // League Client reading (see lib/decay.js); Decay is Solo/Duo only.
  const soloRank = toRank(solo);
  if (soloRank && typeof solo.inactive === 'boolean') soloRank.inactive = solo.inactive;

  // 4) Last 5 match IDs (match-v5, regional match host) + their details,
  // reusing matchCache for any already fetched in a previous refresh.
  const matchIds = await riotGet(
    `https://${routing.match}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?start=0&count=5`,
    apiKey
  );
  const matchDetails = await getMatchDetails({ apiKey, region, puuid, matchIds, cache: matchCache });
  const games = matchDetails.map((m) => ({ ...m, championIcon: champIconUrl(version, m.championName) }));

  return {
    puuid,
    ign: `${gameName}#${tagLine}`,
    gameName,
    tagLine,
    summonerLevel: summoner.summonerLevel,
    profileIcon: profileIconUrl(version, summoner.profileIconId),
    solo: soloRank,
    flex: toRank(flex),
    fives: toRank(fives),
    games,
    fetchedAt: Date.now(),
  };
}

module.exports = { fetchAccountData };
