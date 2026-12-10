'use strict';

// Match history (match-v5): the light per-game details behind the "last 5
// games" list and today's matches (getMatchDetails, fetchMatchPage), and the
// full game details popup (fetchMatchSummary, fetchMatchTimeline). The
// summary and timeline caches live here with their fetchers.

const { REGIONS } = require('../regions');
const { riotGet, delay } = require('./http');
const { champIconUrl, getIconData } = require('./dataDragon');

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
        // For the rank progression chart's Game Panel (see gameRanks in
        // lib/dailyRecords.js).
        ...gamePanelFields(match.info, me),
      };
      if (cache) cache[cacheKey] = detail;
      results.push(detail);
    } catch (e) {
      // Skip a single bad match rather than failing the whole lookup.
    }
  }
  return results;
}

// Fetches a page of match history further back than the "last 5" list goes
// — used to find the true start of "today" when someone's played more ranked
// games than that, without paying for it on every refresh (see
// ensureTodayMatches in lib/todayMatches.js, which only pages back as far as
// it hasn't already scanned).
//
// startTime / endTime (epoch seconds, optional) narrow the list to a time
// window, which keeps page offsets stable while new games are played (the
// history fill in lib/historyFill.js pages a fixed window this way).
async function fetchMatchPage({ apiKey, puuid, region, start, count, cache, startTime, endTime }) {
  const routing = REGIONS[region];
  if (!routing) return { matches: [], requestedCount: 0 };
  let query = `start=${start}&count=${count}`;
  if (Number.isInteger(startTime)) query += `&startTime=${startTime}`;
  if (Number.isInteger(endTime)) query += `&endTime=${endTime}`;
  const matchIds = await riotGet(
    `https://${routing.match}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?${query}`,
    apiKey
  );
  // requestedCount (how many IDs Riot actually returned for this page) is
  // reported separately from the resolved matches — getMatchDetails silently
  // skips any individual match that fails to fetch (e.g. a transient 429), so
  // the matches array can come back shorter than matchIds. Callers paginating
  // off of this need the true page size to advance `start` correctly; using
  // the resolved count instead would re-request the same failed match
  // forever and could also misread a same-size failure as "end of history".
  // matchIds (in history order) lets a caller tell which games failed and
  // where they sit relative to the ones that loaded.
  const matches = await getMatchDetails({ apiKey, region, puuid, matchIds, cache });
  return { matches, requestedCount: matchIds.length, matchIds };
}

// --- Full game details (the "Last 5 games" popup) ---------------------------
// One match-v5 call, fetched only when a game is clicked, boiled down to
// what the popup shows for all ten players. Matches never change once over,
// so summaries are kept in memory for the session (small LRU).
const MATCH_SUMMARY_CACHE_MAX = 30;
const matchSummaryCache = new Map();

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
    // Arena: the pair the player was in, and where it finished.
    subteamId: num(p.playerSubteamId) || null,
    placement: num(p.placement) || null,
    };
  });
  // Arena puts every player on teamId 0 and pairs them by playerSubteamId,
  // so its teams are the subteams, ranked by placement.
  const subteamIds = [...new Set(players.map((p) => p.subteamId).filter(Boolean))];
  const arenaTeams = subteamIds.map((subteamId) => {
    const members = players.filter((p) => p.subteamId === subteamId);
    return {
      teamId: members[0].teamId,
      subteamId,
      placement: members[0].placement,
      win: members.some((p) => p.win),
      kills: members.reduce((sum, p) => sum + p.kills, 0),
      gold: members.reduce((sum, p) => sum + p.gold, 0),
    };
  }).sort((a, b) => (a.placement || 99) - (b.placement || 99));
  const teams = arenaTeams.length ? arenaTeams : (info.teams || []).map((t) => {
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
    // For the Game Panel.
    ...patchAndOpponent(info, (info.participants || []).find((p) => p.puuid === puuid)),
    teams,
    players,
  };
}

// "16.23" from a game version such as "16.23.734.1234", or null.
function patchOfVersion(gameVersion) {
  if (typeof gameVersion !== 'string') return null;
  const patch = gameVersion.split('.').slice(0, 2).join('.');
  return /^\d+\.\d+$/.test(patch) ? patch : null;
}

// The champion of `me`'s lane opponent (a raw match participant): the
// player on the other team in the same position, or null.
function laneOpponentChampion(info, me) {
  const participants = Array.isArray(info.participants) ? info.participants : [];
  const position = (me && me.teamPosition) || '';
  const opponent = position ? participants.find((p) => p.teamId !== me.teamId && p.teamPosition === position) : null;
  return opponent && opponent.championName ? opponent.championName : null;
}

// The game's patch and `me`'s lane opponent's champion, as both the match
// cache and the game details popup keep them.
function patchAndOpponent(info, me) {
  return { patch: patchOfVersion(info.gameVersion), opponentChampion: laneOpponentChampion(info, me) };
}

// The Game Panel's figures from a full match: CS, vision, the team's kills
// (for kill participation), the lane opponent's champion and the patch.
function gamePanelFields(info, me) {
  const participants = Array.isArray(info.participants) ? info.participants : [];
  return {
    cs: num(me.totalMinionsKilled) + num(me.neutralMinionsKilled),
    vision: num(me.visionScore),
    teamKills: participants.filter((p) => p.teamId === me.teamId).reduce((sum, p) => sum + num(p.kills), 0),
    ...patchAndOpponent(info, me),
  };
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

module.exports = {
  getMatchDetails,
  fetchMatchPage,
  summarizeMatch,
  fetchMatchSummary,
  summarizeTimeline,
  fetchMatchTimeline,
};
