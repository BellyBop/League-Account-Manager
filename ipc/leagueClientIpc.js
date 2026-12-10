'use strict';

const { ipcMain } = require('electron');
const channels = require('../ipcChannels');
const { getCurrentSummoner } = require('../lib/leagueClient');
const { getAccounts } = require('../lib/store');
const { reconcileSignedInReading, applySignedInPatches } = require('../lib/signedInReading');
const { isLivePhase, resetLiveGameCache } = require('../lib/liveGame');
const { getDDragonVersion, getChampionIdSet, profileIconUrl } = require('../lib/riotApi');

function registerLeagueClientIpc() {
  ipcMain.handle(channels.LEAGUE_CLIENT_STATUS, async (_e, opts) => {
    const summoner = await getCurrentSummoner(opts && opts.forceInventory);
    // Out of champ select / a game: forget the last live game, so the next
    // game always starts from a fresh lookup (see lib/liveGame.js).
    if (!isLivePhase(summoner.phase)) resetLiveGameCache();

    // Data Dragon's champion roster, so "owned" can't exceed the total. When
    // it's unreachable the client's list is kept as it is.
    let validChampionIds = null;
    if (summoner.signedIn && summoner.inventory) {
      try {
        validChampionIds = await getChampionIdSet();
      } catch (e) {
        // Non-fatal.
      }
    }
    const result = reconcileSignedInReading(getAccounts(), summoner, { validChampionIds, now: Date.now() });
    const capturedDays = applySignedInPatches(result.patches);
    const { standing } = result;

    if (!summoner.signedIn) {
      return {
        signedIn: false,
        gameJustEnded: summoner.gameJustEnded || false,
        standing: standing ? standing.standing : null,
        standingAccountId: standing ? standing.accountId : null,
        standingChanged: result.changed.standing,
      };
    }

    let profileIcon = null;
    if (summoner.profileIconId != null) {
      try {
        const version = await getDDragonVersion();
        profileIcon = profileIconUrl(version, summoner.profileIconId);
      } catch (e) {
        // Non-fatal — the widget just shows no icon.
      }
    }

    const { matched } = result;
    return {
      signedIn: true,
      ign: summoner.gameName && summoner.tagLine ? `${summoner.gameName}#${summoner.tagLine}` : (summoner.gameName || 'Unknown'),
      summonerLevel: summoner.summonerLevel,
      profileIcon,
      matchedAccountId: matched ? matched.id : null,
      matchedAccountType: matched ? matched.accountType : null,
      inventory: result.inventory,
      loot: result.loot,
      // The matched Account's Decay state with any new reading (see
      // lib/decay.js); the renderer mirrors it onto the card.
      decayState: result.decayState,
      standing: standing ? standing.standing : null,
      standingAccountId: standing ? standing.accountId : null,
      // What changed on the stored Accounts, so the renderer mirrors only that.
      inventoryChanged: result.changed.inventory,
      lootChanged: result.changed.loot,
      standingChanged: result.changed.standing,
      gameJustEnded: summoner.gameJustEnded,
      lpDelta: summoner.lpDelta,
      // The Daily Record days the capture changed ({ [dayKey]: record }), for
      // the matched Account.
      dailyRecordDays: capturedDays,
      phase: typeof summoner.phase === 'string' ? summoner.phase : null,
    };
  });
}

module.exports = { registerLeagueClientIpc };
