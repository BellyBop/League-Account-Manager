'use strict';

const { readLockfile, lcuGet, readClientRegion } = require('./connection');

// --- Live game context (read-only) -----------------------------------------
// Used by the live game panel. Deliberately separate from getCurrentSummoner:
// that one advances the gameflow-transition state that LP capture depends
// on, so it must only run from the regular poll — this only reads.
const LIVE_PHASES = new Set(['ChampSelect', 'GameStart', 'InProgress', 'Reconnect']);

async function getLiveGameContext() {
  const lockfile = readLockfile();
  if (!lockfile) return { phase: null, puuid: null, champSelect: null };
  let phase = null;
  let puuid = null;
  let gameName = '';
  let tagLine = '';
  try {
    const result = await lcuGet(lockfile, '/lol-gameflow/v1/gameflow-phase');
    if (typeof result === 'string') phase = result;
    const summoner = await lcuGet(lockfile, '/lol-summoner/v1/current-summoner');
    puuid = summoner && summoner.puuid ? summoner.puuid : null;
    gameName = (summoner && summoner.gameName) || '';
    tagLine = (summoner && summoner.tagLine) || '';
  } catch (e) {
    return { phase, puuid, gameName, tagLine, region: null, champSelect: null };
  }
  const region = await readClientRegion(lockfile);
  let queueId = null;
  let gameId = null;
  if (LIVE_PHASES.has(phase)) {
    try {
      const session = await lcuGet(lockfile, '/lol-gameflow/v1/session');
      const gameData = (session && session.gameData) || {};
      const id = gameData.queue && gameData.queue.id;
      if (typeof id === 'number') queueId = id;
      // Lets the live panel tell this game from the previous one.
      if (typeof gameData.gameId === 'number' && gameData.gameId > 0) gameId = gameData.gameId;
    } catch (e) {
      // queue unknown — ranks fall back to Solo/Duo
    }
  }
  let champSelect = null;
  if (phase === 'ChampSelect') {
    try {
      const session = await lcuGet(lockfile, '/lol-champ-select/v1/session');
      const ally = Array.isArray(session.myTeam) ? session.myTeam : [];
      champSelect = {
        myTeam: await Promise.all(ally.map(async (p) => {
          // Ranked champ select hides teammates' names (and puuids) until the
          // game starts — only show who they are when the client does.
          const hidden = p.nameVisibilityType === 'HIDDEN' || !p.puuid;
          let name = null;
          if (!hidden) {
            try {
              const who = await lcuGet(lockfile, `/lol-summoner/v2/summoners/puuid/${encodeURIComponent(p.puuid)}`);
              if (who && who.gameName) name = `${who.gameName}#${who.tagLine || ''}`;
            } catch (e) {
              // name stays unknown
            }
          }
          // Note: this is the League Client's puuid. It only says "this
          // player is visible"; Riot API lookups go by the Riot ID (name).
          return {
            puuid: hidden ? null : p.puuid,
            name,
            championId: Number(p.championId) || Number(p.championPickIntent) || 0,
            position: typeof p.assignedPosition === 'string' ? p.assignedPosition : '',
            isMe: p.cellId === session.localPlayerCellId,
          };
        })),
        enemyChampionIds: (Array.isArray(session.theirTeam) ? session.theirTeam : []).map((p) => Number(p.championId) || 0),
      };
    } catch (e) {
      champSelect = null;
    }
  }
  return { phase, puuid, gameName, tagLine, region, queueId, gameId, champSelect };
}

module.exports = { getLiveGameContext, LIVE_PHASES };
