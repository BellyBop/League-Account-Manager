'use strict';

const { ipcMain } = require('electron');
const channels = require('../ipcChannels');
const { getSettings, getAccounts } = require('../lib/store');
const { getLiveGameContext } = require('../lib/leagueClientApi');
const { signedInLookup, findSignedInAccount } = require('../lib/accountIdentity');
const { buildLiveView, isLivePhase } = require('../lib/liveGame');
const { fetchActiveGame, fetchRankEntries, fetchPuuidByRiotId, getChampionCatalogMap, getIconData } = require('../lib/riotApi');

function registerLiveGameIpc() {
  // The live game panel under the active-account widget — only ever for the
  // account signed in on this PC. The region is the tracked account's; for
  // an untracked one it is the client's Region, or the default region when
  // the client's is unknown.
  ipcMain.handle(channels.LIVE_GAME, async () => {
    try {
      const ctx = await getLiveGameContext();
      const settings = getSettings();
      // Match the signed-in account to a card by Riot ID, as the active-account
      // widget does — the client's puuid never equals a card's API puuid.
      // One Riot ID on two Regions: the client's Region picks the Account, and
      // with that unknown the player is treated as untracked. The lookup's
      // puuid is left out, for the reason above.
      const { riotId, region: clientRegion } = signedInLookup(ctx);
      const tracked = findSignedInAccount(getAccounts(), { riotId, region: clientRegion, alsoCachedName: true });
      const region = (tracked && tracked.region) || clientRegion || settings.defaultRegion || 'oce';
      // The puuid the Riot API knows this player by, for this API key: the
      // card's (resolved through this key), else looked up by Riot ID.
      let apiPuuid = tracked && tracked.cache && tracked.cache.puuid ? tracked.cache.puuid : null;
      if (!apiPuuid && isLivePhase(ctx.phase) && settings.apiKey && ctx.gameName && ctx.tagLine) {
        try {
          apiPuuid = await fetchPuuidByRiotId({ apiKey: settings.apiKey, region, gameName: ctx.gameName, tagLine: ctx.tagLine });
        } catch (e) {
          apiPuuid = null;
        }
      }
      const view = await buildLiveView({
        ctx,
        apiPuuid,
        apiKey: settings.apiKey,
        region,
        fivesQueueIds: settings.fivesQueueIds,
        deps: {
          fetchActiveGame,
          fetchRankEntries,
          resolvePuuid: fetchPuuidByRiotId,
          getChampions: getChampionCatalogMap,
          getIcons: getIconData,
        },
      });
      return { ok: true, ...view };
    } catch (e) {
      return { ok: false, state: 'error', error: e.message || String(e) };
    }
  });
}

module.exports = { registerLiveGameIpc };
