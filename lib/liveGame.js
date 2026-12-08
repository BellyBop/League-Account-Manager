'use strict';

// Live game panel for the account signed in on this PC: who's in your champ
// select / game and their ranks. Champ select comes from the League Client
// (ranked hides teammates' names until the game starts, so those show as
// "Hidden"); an in-progress game comes from Riot's spectator API, which
// lists all ten players. Riot calls are injected so this is testable
// without the network (see test/liveGame.test.js).

const { queueKeyForQueueId, queueKeyForQueueType } = require('./rank');

const IN_GAME_PHASES = new Set(['GameStart', 'InProgress', 'Reconnect']);
// An in-progress game's roster doesn't change; look it up once per game
// (plus a ceiling so a stuck entry can't live forever).
const IN_GAME_CACHE_MS = 90 * 60 * 1000;
const POSITION_ORDER = { TOP: 0, JUNGLE: 1, MIDDLE: 2, BOTTOM: 3, UTILITY: 4 };

let inGameCache = null; // { puuid, gameId, at, view }

function resetLiveGameCache() {
  inGameCache = null;
}

function rankFromEntries(entries, queueKey) {
  const list = Array.isArray(entries) ? entries : [];
  const pick = list.find((e) => queueKeyForQueueType(e.queueType) === queueKey)
    || list.find((e) => queueKeyForQueueType(e.queueType) === 'solo');
  if (!pick || !pick.tier) return null;
  return {
    queue: queueKeyForQueueType(pick.queueType),
    tier: pick.tier,
    rank: pick.rank,
    lp: pick.leaguePoints,
    wins: pick.wins,
    losses: pick.losses,
  };
}

// Ranks for a list of puuids, sequentially (the spacing and 429 handling
// live in riotGet). A failure for one player leaves just that one unknown;
// `out.failed` counts them so a view with gaps isn't cached as final (a
// rate limit during the ten lookups clears up a poll or two later — the
// successful ones are cached in lib/riotApi/liveGameLookups.js, so a retry only re-asks the gaps).
async function lookupRanks(puuids, { apiKey, region, queueKey, fetchRankEntries }) {
  const out = new Map();
  out.failed = 0;
  if (!apiKey) return out;
  for (const puuid of puuids) {
    if (!puuid || out.has(puuid)) continue;
    try {
      out.set(puuid, rankFromEntries(await fetchRankEntries({ apiKey, region, puuid }), queueKey));
    } catch (e) {
      if (e && (e.message === 'EXPIRED_KEY' || e.message === 'NO_KEY')) throw e;
      out.set(puuid, undefined); // unknown, not unranked
      out.failed += 1;
    }
  }
  return out;
}

// Teamfight Tactics queues (normal, ranked, Hyper Roll, Double Up, Choncc's
// Treasure): League's live game (spectator) data never has these, so the
// panel says so instead of waiting on a game that will never appear.
const TFT_QUEUE_IDS = new Set([1090, 1100, 1130, 1160, 1210]);
function isTftQueue(queueId) {
  return typeof queueId === 'number' && TFT_QUEUE_IDS.has(queueId);
}
// Custom games and the Practice Tool (queue id 0 or below) are sometimes in
// the live game data and sometimes not — tried, and if Riot has nothing the
// panel says so rather than "starting".
function isCustomQueue(queueId) {
  return typeof queueId === 'number' && queueId <= 0;
}

function splitRiotId(name) {
  const text = typeof name === 'string' ? name : '';
  const i = text.lastIndexOf('#');
  return i > 0 ? [text.slice(0, i), text.slice(i + 1)] : ['', ''];
}

function championView(championId, champions) {
  const c = champions && champions.byId && champions.byId.get(championId);
  if (!c) return { championName: championId ? `Champion ${championId}` : '', championIcon: null };
  return {
    championName: c.name,
    championIcon: champions.version ? `https://ddragon.leagueoflegends.com/cdn/${champions.version}/img/champion/${c.key}.png` : null,
  };
}

function spellIcon(id, icons) {
  const key = icons && icons.spellKeys && icons.spellKeys.get(id);
  return key && icons.version ? `https://ddragon.leagueoflegends.com/cdn/${icons.version}/img/spell/${key}.png` : null;
}

function runeView(id, icons) {
  const r = icons && icons.runes && icons.runes.get(id);
  return r ? { id, name: r.name, icon: r.icon } : null;
}

/**
 * @param {object} opts
 *   ctx        { phase, puuid, queueId, champSelect } from getLiveGameContext
 *   apiPuuid   the signed-in account's puuid *for this API key* (the
 *              client's own puuid is rejected by the Riot API)
 *   apiKey, region, fivesQueueIds
 *   deps       { fetchActiveGame, fetchRankEntries, resolvePuuid, getChampions, getIcons }
 * @returns {Promise<object>} { state: 'none' | 'champSelect' | 'starting' | 'inGame' | 'error', ... }
 */
async function buildLiveView({ ctx, apiPuuid, apiKey, region, fivesQueueIds = [], deps }) {
  if (!ctx || !ctx.puuid || !(ctx.phase === 'ChampSelect' || IN_GAME_PHASES.has(ctx.phase))) {
    inGameCache = null;
    return { state: 'none' };
  }
  const queueKey = queueKeyForQueueId(ctx.queueId, fivesQueueIds) || 'solo';
  const champions = await deps.getChampions().catch(() => null);

  if (ctx.phase === 'ChampSelect') {
    inGameCache = null;
    const cs = ctx.champSelect;
    if (!cs) return { state: 'champSelect', queueId: ctx.queueId, rankQueue: queueKey, myTeam: [], enemies: [] };
    // Visible teammates are looked up by Riot ID (their client puuid is no
    // use to the Riot API); you by your own API puuid. Hidden ones never.
    const apiIds = new Map(); // index -> api puuid
    let rankError = null;
    if (apiKey) {
      for (const [i, p] of cs.myTeam.entries()) {
        if (!p.puuid) continue;
        if (p.isMe && apiPuuid) {
          apiIds.set(i, apiPuuid);
          continue;
        }
        const [gameName, tagLine] = splitRiotId(p.name);
        if (!gameName) continue;
        try {
          const id = await deps.resolvePuuid({ apiKey, region, gameName, tagLine });
          if (id) apiIds.set(i, id);
        } catch (e) {
          if (e && (e.message === 'EXPIRED_KEY' || e.message === 'NO_KEY')) { rankError = e.message; break; }
        }
      }
    }
    let ranks = new Map();
    if (!rankError) {
      try {
        ranks = await lookupRanks([...apiIds.values()], { apiKey, region, queueKey, fetchRankEntries: deps.fetchRankEntries });
      } catch (e) {
        rankError = e.message;
      }
    }
    const myTeam = cs.myTeam
      .map((p, i) => ({
        name: p.name,
        hidden: !p.puuid,
        isMe: Boolean(p.isMe),
        position: p.position,
        ...championView(p.championId, champions),
        rank: apiIds.has(i) ? ranks.get(apiIds.get(i)) : undefined,
      }))
      .sort((a, b) => (POSITION_ORDER[a.position.toUpperCase()] ?? 9) - (POSITION_ORDER[b.position.toUpperCase()] ?? 9));
    const enemies = (cs.enemyChampionIds || []).filter(Boolean).map((id) => championView(id, champions));
    return { state: 'champSelect', queueId: ctx.queueId, rankQueue: queueKey, myTeam, enemies, rankError };
  }

  // In game.
  if (isTftQueue(ctx.queueId)) {
    inGameCache = null;
    return { state: 'unsupported', queueId: ctx.queueId };
  }
  if (!apiKey) return { state: 'error', error: 'NO_KEY' };
  if (!apiPuuid) return { state: 'error', error: 'NOT_FOUND' };
  // The cached view is only this game's: same player, same queue, and — when
  // the client says which game it is — the same game id. Otherwise a second
  // game with no champ select in between (TFT, a quick custom) could show the
  // previous game's players.
  if (inGameCache && inGameCache.puuid === apiPuuid && inGameCache.queueId === ctx.queueId
    && (!ctx.gameId || inGameCache.gameId === ctx.gameId)
    && Date.now() - inGameCache.at < IN_GAME_CACHE_MS) {
    return inGameCache.view;
  }
  inGameCache = null;
  let game;
  try {
    game = await deps.fetchActiveGame({ apiKey, region, puuid: apiPuuid });
  } catch (e) {
    return { state: 'error', error: e.message || String(e) };
  }
  // The spectator API can lag the client by a little at game start — but a
  // custom game / Practice Tool may simply never be in it.
  if (!game) return isCustomQueue(ctx.queueId) ? { state: 'unsupported', queueId: ctx.queueId } : { state: 'starting' };

  const icons = await deps.getIcons().catch(() => null);
  const participants = Array.isArray(game.participants) ? game.participants : [];
  const gameQueueKey = queueKeyForQueueId(game.gameQueueConfigId, fivesQueueIds) || queueKey;
  let ranks = new Map();
  let rankError = null;
  try {
    ranks = await lookupRanks(participants.map((p) => p.puuid), { apiKey, region, queueKey: gameQueueKey, fetchRankEntries: deps.fetchRankEntries });
  } catch (e) {
    rankError = e.message;
  }
  const rankGaps = ranks.failed || 0;
  const players = participants.map((p) => ({
    teamId: p.teamId,
    isMe: p.puuid === apiPuuid,
    name: typeof p.riotId === 'string' && p.riotId ? p.riotId : (p.bot ? 'Bot' : 'Player'),
    ...championView(Number(p.championId), champions),
    spells: [spellIcon(Number(p.spell1Id), icons), spellIcon(Number(p.spell2Id), icons)],
    keystone: runeView(p.perks && Array.isArray(p.perks.perkIds) ? Number(p.perks.perkIds[0]) : 0, icons),
    secondaryTree: runeView(p.perks ? Number(p.perks.perkSubStyle) : 0, icons),
    rank: p.puuid ? ranks.get(p.puuid) : undefined,
  }));
  const me = players.find((p) => p.isMe);
  const teamIds = [...new Set(players.map((p) => p.teamId))]
    .sort((a, b) => (me && a === me.teamId ? -1 : me && b === me.teamId ? 1 : a - b));
  const view = {
    state: 'inGame',
    gameId: game.gameId,
    queueId: game.gameQueueConfigId,
    rankQueue: gameQueueKey,
    startedAt: typeof game.gameStartTime === 'number' && game.gameStartTime > 0 ? game.gameStartTime : null,
    teams: teamIds.map((teamId) => ({ teamId, ally: Boolean(me && me.teamId === teamId), players: players.filter((p) => p.teamId === teamId) })),
    rankError,
  };
  // Don't pin a view whose ranks failed (all, or some) — try again next poll.
  if (!rankError && !rankGaps) {
    inGameCache = { puuid: apiPuuid, gameId: ctx.gameId || game.gameId, queueId: ctx.queueId, at: Date.now(), view };
  }
  return view;
}

function isLivePhase(phase) {
  return phase === 'ChampSelect' || IN_GAME_PHASES.has(phase);
}

module.exports = { buildLiveView, rankFromEntries, resetLiveGameCache, isLivePhase };
