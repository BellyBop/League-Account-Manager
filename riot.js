'use strict';

// ---------------------------------------------------------------------------
// Riot API helper. Runs in the Electron MAIN process so the API key never
// touches the renderer and we avoid browser CORS restrictions.
// ---------------------------------------------------------------------------

const { queueKeyForQueueType } = require('./lib/rank');
const { REGIONS } = require('./lib/regions');

// Cache the Data Dragon version so we don't fetch it on every card refresh.
let ddragonVersion = null;
let ddragonVersionFetchedAt = 0;

async function getDDragonVersion() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  if (ddragonVersion && Date.now() - ddragonVersionFetchedAt < ONE_DAY) {
    return ddragonVersion;
  }
  try {
    const res = await fetch('https://ddragon.leagueoflegends.com/api/versions.json');
    const versions = await res.json();
    ddragonVersion = versions[0];
    ddragonVersionFetchedAt = Date.now();
  } catch (e) {
    ddragonVersion = ddragonVersion || '14.24.1'; // fallback so images still load
  }
  return ddragonVersion;
}

function champIconUrl(version, championName) {
  return `https://ddragon.leagueoflegends.com/cdn/${version}/img/champion/${championName}.png`;
}

function profileIconUrl(version, iconId) {
  return `https://ddragon.leagueoflegends.com/cdn/${version}/img/profileicon/${iconId}.png`;
}

// Full champion list from Data Dragon: numeric id, the Data Dragon key string
// (used to build icon/splash URLs), and the display name. Cached per version.
// The renderer uses this to turn an account's owned-champion / owned-skin ID
// lists (which come from the local League Client) into names and pictures.
let championCatalog = null;

// id -> { key, name }, for naming/iconing champions by numeric id (live game).
async function getChampionCatalogMap() {
  const catalog = await getChampionCatalog();
  return { version: catalog.version, byId: new Map((catalog.champions || []).map((c) => [c.id, c])) };
}
let championCatalogVersion = null;

async function getChampionCatalog() {
  const version = await getDDragonVersion();
  if (championCatalog && championCatalogVersion === version) {
    return { version, champions: championCatalog };
  }
  const res = await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/champion.json`);
  const json = await res.json();
  championCatalog = Object.keys(json.data).map((k) => ({
    id: Number(json.data[k].key),
    key: json.data[k].id,
    name: json.data[k].name,
  }));
  championCatalogVersion = version;
  return { version, champions: championCatalog };
}

// The set of numeric champion IDs that are real, currently-playable champions
// (per Data Dragon). The League Client's owned-champions list can include stale
// or non-playable IDs, so intersecting against this keeps "owned" from ever
// exceeding the true total (which is how the card showed "236/173").
async function getChampionIdSet() {
  const { champions } = await getChampionCatalog();
  return new Set(champions.map((c) => c.id));
}

// A key Riot just (re)issued can get a flat 401/403 for a stretch before their
// edge fully recognizes it — confirmed live: the exact same key, same call,
// went EXPIRED_KEY then 200 moments later with nothing else changed. This is
// the one place that's worth paying a few extra seconds for: telling someone
// their brand-new key is dead when it actually works is worse than this
// one-shot check taking a bit longer. NOT_FOUND/RATE_LIMITED etc. aren't
// retried — only EXPIRED_KEY, and only here (a routine per-account refresh
// still fails fast on a real 401, which is exactly what you want once a key
// has actually expired).
const KEY_VALIDATE_RETRY_DELAYS_MS = [1500, 3000, 6000];

/**
 * One cheap authenticated call to confirm a key is actually live right now.
 * lol-status-v4 platform-data is reachable by every dev key and needs no
 * summoner lookup, so it's the lightest possible "does this key work?" probe —
 * used the instant a new key is pasted so the UI can recover (or reject it)
 * immediately instead of waiting out a full per-account refresh cycle.
 * @param {object} opts { apiKey, region }
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function validateApiKey({ apiKey, region }) {
  if (!apiKey) return { ok: false, error: 'NO_KEY' };
  const routing = REGIONS[region] || REGIONS.na;
  const url = `https://${routing.platform}.api.riotgames.com/lol/status/v4/platform-data`;

  for (let attempt = 0; ; attempt++) {
    try {
      await riotGet(url, apiKey);
      return { ok: true };
    } catch (e) {
      const message = e.message || String(e);
      if (message !== 'EXPIRED_KEY' || attempt >= KEY_VALIDATE_RETRY_DELAYS_MS.length) {
        return { ok: false, error: message };
      }
      await delay(KEY_VALIDATE_RETRY_DELAYS_MS[attempt]);
    }
  }
}

// No single Riot call should ever hold up a refresh indefinitely — without a
// timeout, one hung request keeps refreshAll "in progress" for as long as
// the OS's own TCP timeouts take.
const REQUEST_TIMEOUT_MS = 10000;
// When Riot rate-limits us (429) it says how long to wait in Retry-After.
// Short waits are worth sitting out (it's usually the 1-second burst limit
// during Refresh All); long ones (the 2-minute window on a dev key) aren't —
// those surface as RATE_LIMITED and the account keeps its cached data.
const MAX_RETRY_AFTER_MS = 10000;
const MAX_RATE_LIMIT_RETRIES = 2;

// A small wrapper that surfaces Riot's error codes in a human-friendly way.
async function riotGet(url, apiKey) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: { 'X-Riot-Token': apiKey }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        const err = new Error('TIMEOUT');
        err.code = 'TIMEOUT';
        throw err;
      }
      throw e;
    }
    if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const retryAfterMs = Number(res.headers && res.headers.get && res.headers.get('Retry-After')) * 1000;
      if (retryAfterMs > 0 && retryAfterMs <= MAX_RETRY_AFTER_MS) {
        await delay(retryAfterMs);
        continue;
      }
    }
    return parseRiotResponse(res);
  }
}

async function parseRiotResponse(res) {
  if (res.status === 401 || res.status === 403) {
    const err = new Error('EXPIRED_KEY');
    err.code = res.status;
    throw err;
  }
  if (res.status === 404) {
    const err = new Error('NOT_FOUND');
    err.code = 404;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error('RATE_LIMITED');
    err.code = 429;
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Riot API ${res.status}: ${text}`);
  }
  return res.json();
}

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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MATCH_DETAIL_DELAY_MS = 200;

/**
 * Resolves a batch of match IDs into lightweight match summaries, reusing
 * `cache` (a plain object keyed by `${matchId}:${puuid}`, if supplied) instead of
 * re-fetching matches already known — match results never change once the
 * game ends, so anything already in the cache is a free hit. This is the
 * single source of match-detail fetching for both the "last 5 games" list
 * and the deeper today's-matches pagination, so both benefit from the cache.
 *
 * @param {object} opts { apiKey, region, puuid, matchIds, cache? }
 * @returns {Promise<object[]>} one entry per resolvable match ID
 */
async function getMatchDetails({ apiKey, region, puuid, matchIds, cache }) {
  const routing = REGIONS[region];
  if (!routing) return [];

  const results = [];
  let calledNetwork = false;
  for (const matchId of matchIds) {
    // Cache key includes puuid: match details (champion, K/D/A, remake) are
    // captured from one participant's perspective, so two tracked accounts
    // who duo'd the same match must not share a cache entry — otherwise
    // whichever account gets fetched first "wins" and the other account's
    // card ends up showing its duo partner's champion/KDA for that game.
    const cacheKey = `${matchId}:${puuid}`;
    const cached = cache && cache[cacheKey];
    if (cached) {
      results.push(cached);
      continue;
    }

    if (calledNetwork) await delay(MATCH_DETAIL_DELAY_MS); // space out real network calls only
    calledNetwork = true;
    try {
      const match = await riotGet(
        `https://${routing.match}.api.riotgames.com/lol/match/v5/matches/${matchId}`,
        apiKey
      );
      const me = match.info.participants.find((p) => p.puuid === puuid);
      if (!me) continue;
      const detail = {
        matchId,
        puuid,
        championName: me.championName,
        win: me.win,
        kills: me.kills,
        deaths: me.deaths,
        assists: me.assists,
        queueId: match.info.queueId,
        gameMode: match.info.gameMode,
        durationSec: match.info.gameDuration,
        gameEndTimestamp: match.info.gameEndTimestamp,
        // Remakes (early-surrendered AFK games) show a win/loss result here
        // but Riot excludes them from ranked wins/losses entirely — that's
        // how the "Solo W/L Today" tally can legitimately show fewer games
        // than are visible in the "last 5 games" list.
        remake: Boolean(me.gameEndedInEarlySurrender),
      };
      if (cache) cache[cacheKey] = detail;
      results.push(detail);
    } catch (e) {
      // Skip a single bad match rather than failing the whole lookup.
    }
  }
  return results;
}

// --- Full game details (the "Last 5 games" popup) ---------------------------
// One match-v5 call, fetched only when a game is clicked, boiled down to
// what the popup shows for all ten players. Matches never change once over,
// so summaries are kept in memory for the session (small LRU).
const MATCH_SUMMARY_CACHE_MAX = 30;
const matchSummaryCache = new Map();

// Summoner spell id -> Data Dragon image key ("SummonerFlash"), for icons.
let summonerSpellKeys = null;
let summonerSpellVersion = null;
async function getSummonerSpellKeys(version) {
  if (summonerSpellKeys && summonerSpellVersion === version) return summonerSpellKeys;
  const res = await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/summoner.json`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json();
  const map = new Map();
  for (const spell of Object.values((json && json.data) || {})) map.set(Number(spell.key), spell.id);
  summonerSpellKeys = map;
  summonerSpellVersion = version;
  return map;
}

// Rune / rune-tree id -> { name, icon } from Data Dragon's runesReforged.json
// (both keystones and the five trees), for the keystone + secondary-tree
// icons in game details and the live game panel.
let runeMap = null;
let runeMapVersion = null;
async function getRuneMap(version) {
  if (runeMap && runeMapVersion === version) return runeMap;
  const res = await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/runesReforged.json`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const trees = await res.json();
  const map = new Map();
  const iconUrl = (path) => (path ? `https://ddragon.leagueoflegends.com/cdn/img/${path}` : null);
  for (const tree of Array.isArray(trees) ? trees : []) {
    map.set(tree.id, { name: tree.name, icon: iconUrl(tree.icon) });
    for (const slot of tree.slots || []) {
      for (const rune of slot.runes || []) map.set(rune.id, { name: rune.name, icon: iconUrl(rune.icon) });
    }
  }
  runeMap = map;
  runeMapVersion = version;
  return map;
}

function runeInfo(runes, id) {
  const r = runes && runes.get(id);
  return r ? { id, name: r.name, icon: r.icon } : null;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function summarizeMatch(match, puuid, version, spellKeys, runes) {
  const info = match.info || {};
  const durationSec = num(info.gameDuration);
  const itemIcon = (id) => (id ? `https://ddragon.leagueoflegends.com/cdn/${version}/img/item/${id}.png` : null);
  const spellIcon = (id) => {
    const key = spellKeys && spellKeys.get(id);
    return key ? `https://ddragon.leagueoflegends.com/cdn/${version}/img/spell/${key}.png` : null;
  };
  const players = (info.participants || []).map((p) => {
    const styles = (p.perks && Array.isArray(p.perks.styles)) ? p.perks.styles : [];
    const primary = styles.find((st) => st && st.description === 'primaryStyle') || styles[0] || null;
    const secondary = styles.find((st) => st && st.description === 'subStyle') || styles[1] || null;
    const keystoneId = primary && Array.isArray(primary.selections) && primary.selections[0] ? num(primary.selections[0].perk) : 0;
    return {
    participantId: num(p.participantId),
    isMe: p.puuid === puuid,
    keystone: runeInfo(runes, keystoneId),
    secondaryTree: runeInfo(runes, secondary ? num(secondary.style) : 0),
    teamId: p.teamId,
    name: p.riotIdGameName ? `${p.riotIdGameName}#${p.riotIdTagline || ''}` : (p.summonerName || 'Player'),
    championName: p.championName || '',
    championIcon: p.championName ? champIconUrl(version, p.championName) : null,
    champLevel: num(p.champLevel),
    position: p.teamPosition || p.individualPosition || '',
    kills: num(p.kills),
    deaths: num(p.deaths),
    assists: num(p.assists),
    cs: num(p.totalMinionsKilled) + num(p.neutralMinionsKilled),
    gold: num(p.goldEarned),
    damage: num(p.totalDamageDealtToChampions),
    vision: num(p.visionScore),
    items: [p.item0, p.item1, p.item2, p.item3, p.item4, p.item5].map((id) => itemIcon(num(id))),
    trinket: itemIcon(num(p.item6)),
    spells: [spellIcon(num(p.summoner1Id)), spellIcon(num(p.summoner2Id))],
    win: Boolean(p.win),
    remake: Boolean(p.gameEndedInEarlySurrender),
    };
  });
  const teams = (info.teams || []).map((t) => {
    const o = t.objectives || {};
    const members = players.filter((p) => p.teamId === t.teamId);
    return {
      teamId: t.teamId,
      win: Boolean(t.win),
      kills: members.reduce((sum, p) => sum + p.kills, 0),
      gold: members.reduce((sum, p) => sum + p.gold, 0),
      towers: num(o.tower && o.tower.kills),
      dragons: num(o.dragon && o.dragon.kills),
      barons: num(o.baron && o.baron.kills),
      heralds: num(o.riftHerald && o.riftHerald.kills),
    };
  });
  return {
    matchId: match.metadata && match.metadata.matchId,
    queueId: info.queueId,
    gameMode: info.gameMode || '',
    durationSec,
    gameEndTimestamp: info.gameEndTimestamp || null,
    teams,
    players,
  };
}

// Spell + rune icon lookups, best-effort: icons are optional — the numbers
// still show without them.
async function getIconData() {
  let version = null;
  let spellKeys = null;
  let runes = null;
  try {
    version = await getDDragonVersion();
    spellKeys = await getSummonerSpellKeys(version);
    runes = await getRuneMap(version);
  } catch (e) {
    // fall through with whatever loaded
  }
  return { version, spellKeys, runes };
}

// --- Match timeline: gold / XP difference over time --------------------------
const timelineCache = new Map();

const OBJECTIVE_KINDS = {
  DRAGON: 'Dragon',
  BARON_NASHOR: 'Baron',
  RIFTHERALD: 'Herald',
  HORDE: 'Voidgrubs',
  ATAKHAN: 'Atakhan',
};

// Per minute: the account's team minus the enemy team, for total gold and
// total XP, plus the objectives each side took (for markers on the chart).
function summarizeTimeline(timeline, summary) {
  const me = (summary.players || []).find((p) => p.isMe);
  const teamOf = new Map((summary.players || []).map((p) => [p.participantId, p.teamId]));
  const allyTeam = me ? me.teamId : 100;
  const frames = (timeline && timeline.info && Array.isArray(timeline.info.frames)) ? timeline.info.frames : [];
  const points = [];
  const objectives = [];
  for (const frame of frames) {
    let gold = 0;
    let xp = 0;
    for (const pf of Object.values(frame.participantFrames || {})) {
      const sign = teamOf.get(num(pf.participantId)) === allyTeam ? 1 : -1;
      gold += sign * num(pf.totalGold);
      xp += sign * num(pf.xp);
    }
    // Frames are a minute apart, except the last (the game's end), which can
    // round onto the minute before it — give that one a decimal minute.
    let minute = Math.round(num(frame.timestamp) / 60000);
    const prev = points[points.length - 1];
    if (prev && minute <= prev.minute) minute = Math.round(num(frame.timestamp) / 6000) / 10;
    if (prev && minute <= prev.minute) continue;
    points.push({ minute, gold, xp });
    for (const ev of frame.events || []) {
      const minute = num(ev.timestamp) / 60000;
      if (ev.type === 'ELITE_MONSTER_KILL' && OBJECTIVE_KINDS[ev.monsterType]) {
        objectives.push({ minute, kind: OBJECTIVE_KINDS[ev.monsterType], ally: num(ev.killerTeamId) === allyTeam });
      } else if (ev.type === 'BUILDING_KILL') {
        // teamId is the team that LOST the building.
        const kind = ev.buildingType === 'INHIBITOR_BUILDING' ? 'Inhibitor' : 'Tower';
        objectives.push({ minute, kind, ally: num(ev.teamId) !== allyTeam });
      }
    }
  }
  return { points, objectives };
}

/**
 * Gold/XP difference over time for one game (the popup's graph tabs).
 * Fetched only when a graph tab is first opened; cached for the session.
 */
async function fetchMatchTimeline({ apiKey, region, matchId, puuid }) {
  const cacheKey = `${matchId}:${puuid}`;
  if (timelineCache.has(cacheKey)) return timelineCache.get(cacheKey);
  const summary = await fetchMatchSummary({ apiKey, region, matchId, puuid });
  const routing = REGIONS[region];
  const timeline = await riotGet(
    `https://${routing.match}.api.riotgames.com/lol/match/v5/matches/${encodeURIComponent(matchId)}/timeline`,
    apiKey
  );
  const result = summarizeTimeline(timeline, summary);
  timelineCache.set(cacheKey, result);
  while (timelineCache.size > MATCH_SUMMARY_CACHE_MAX) timelineCache.delete(timelineCache.keys().next().value);
  return result;
}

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

/**
 * Full details for one finished game, for the popup.
 * @returns {Promise<object>} see summarizeMatch
 */
async function fetchMatchSummary({ apiKey, region, matchId, puuid }) {
  if (!apiKey) throw new Error('NO_KEY');
  const routing = REGIONS[region];
  if (!routing) throw new Error(`Unknown region: ${region}`);
  const cacheKey = `${matchId}:${puuid}`;
  if (matchSummaryCache.has(cacheKey)) {
    const hit = matchSummaryCache.get(cacheKey);
    matchSummaryCache.delete(cacheKey); // refresh LRU position
    matchSummaryCache.set(cacheKey, hit);
    return hit;
  }
  const match = await riotGet(`https://${routing.match}.api.riotgames.com/lol/match/v5/matches/${encodeURIComponent(matchId)}`, apiKey);
  const { version, spellKeys, runes } = await getIconData();
  const summary = summarizeMatch(match, puuid, version || 'latest', spellKeys, runes);
  matchSummaryCache.set(cacheKey, summary);
  while (matchSummaryCache.size > MATCH_SUMMARY_CACHE_MAX) matchSummaryCache.delete(matchSummaryCache.keys().next().value);
  return summary;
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
    solo: toRank(solo),
    flex: toRank(flex),
    fives: toRank(fives),
    games,
    fetchedAt: Date.now(),
  };
}

// Fetches a page of match history further back than the "last 5" list goes
// — used to find the true start of "today" when someone's played more ranked
// games than that, without paying for it on every refresh (see
// ensureTodayMatches in lib/todayMatches.js, which only pages back as far as
// it hasn't already scanned).
async function fetchMatchPage({ apiKey, puuid, region, start, count, cache }) {
  const routing = REGIONS[region];
  if (!routing) return { matches: [], requestedCount: 0 };
  const matchIds = await riotGet(
    `https://${routing.match}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?start=${start}&count=${count}`,
    apiKey
  );
  // requestedCount (how many IDs Riot actually returned for this page) is
  // reported separately from the resolved matches — getMatchDetails silently
  // skips any individual match that fails to fetch (e.g. a transient 429), so
  // the matches array can come back shorter than matchIds. Callers paginating
  // off of this need the true page size to advance `start` correctly; using
  // the resolved count instead would re-request the same failed match
  // forever and could also misread a same-size failure as "end of history".
  const matches = await getMatchDetails({ apiKey, region, puuid, matchIds, cache });
  return { matches, requestedCount: matchIds.length };
}

// ---------------------------------------------------------------------------
// Collective champion mastery widget: the N champions with the highest
// combined mastery points across all accounts. Deliberately separate from
// fetchAccountData: this is refreshed on its own slow schedule (weekly)
// rather than on every card refresh.
// ---------------------------------------------------------------------------
const MASTERY_TOP_N = 5;

// One call per account returns ALL of that account's champion masteries —
// cheaper than querying champion-by-champion, and lets us find whichever
// champions actually rank highest instead of guessing a fixed list upfront.
async function fetchAllChampionMasteries({ apiKey, puuid, region }) {
  const routing = REGIONS[region];
  if (!routing) return [];
  try {
    return await riotGet(
      `https://${routing.platform}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}`,
      apiKey
    );
  } catch (e) {
    // A 404 genuinely means no mastery data at all for this account — a
    // real "nothing to add." Anything else (rate limited, expired key,
    // network blip) must NOT be swallowed: it needs to fail the whole
    // computation so the caller keeps whatever it had cached rather than
    // overwriting good data with an incomplete result.
    if (e.message === 'NOT_FOUND') return [];
    throw e;
  }
}

/**
 * @param {object} opts { apiKey, accounts: [{ id, puuid, region }] }
 */
async function computeMasteryWidget({ apiKey, accounts }) {
  const { version, champions } = await getChampionCatalog();
  // Keyed by numeric champion id -> { name, key }. `key` is the URL-safe
  // Data Dragon id (e.g. "MonkeyKing" for Wukong, "Kaisa" for Kai'Sa) —
  // different from the display name for several champions, and it's what
  // champIconUrl actually needs; using the display name directly there
  // would silently 404 for every champion where the two differ.
  const championById = new Map(champions.map((c) => [c.id, c]));
  const usable = accounts.filter((a) => a.puuid && a.region);

  const totals = new Map(); // championId -> { total, perAccount: { accountId: points } }

  for (let i = 0; i < usable.length; i++) {
    const account = usable[i];
    // Space requests out — this runs right after (or during) a much
    // heavier per-account refresh cycle, so stay gentle on the rate limit.
    if (i > 0) await delay(600);

    const masteries = await fetchAllChampionMasteries({ apiKey, puuid: account.puuid, region: account.region });
    for (const m of masteries) {
      if (!totals.has(m.championId)) totals.set(m.championId, { total: 0, perAccount: {} });
      const entry = totals.get(m.championId);
      const points = m.championPoints || 0;
      entry.total += points;
      entry.perAccount[account.id] = points;
    }
  }

  const topChampions = [...totals.entries()]
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, MASTERY_TOP_N)
    .map(([championId, entry]) => {
      const champ = championById.get(championId);
      return {
        championId,
        championName: (champ && champ.name) || `Champion ${championId}`,
        championIcon: champ ? champIconUrl(version, champ.key) : null,
        total: entry.total,
        perAccount: entry.perAccount,
      };
    });

  // Tracked separately from perAccount membership: an account can legitimately
  // contribute 0 to every top champion (so it'd never appear in perAccount),
  // which is different from "this account was never queried."
  return { fetchedAt: Date.now(), topChampions, accountIds: usable.map((a) => a.id) };
}

module.exports = {
  fetchAccountData,
  fetchMatchSummary,
  summarizeMatch,
  fetchMatchTimeline,
  summarizeTimeline,
  fetchActiveGame,
  fetchRankEntries,
  fetchPuuidByRiotId,
  getIconData,
  getChampionCatalogMap,
  champIconUrl,
  REGIONS,
  computeMasteryWidget,
  fetchMatchPage,
  getDDragonVersion,
  getChampionIdSet,
  getChampionCatalog,
  profileIconUrl,
  validateApiKey,
};
