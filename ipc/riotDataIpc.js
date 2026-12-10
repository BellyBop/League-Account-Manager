'use strict';

const { ipcMain } = require('electron');
const channels = require('../ipcChannels');
const { fetchAccountData, fetchMatchSummary, fetchMatchTimeline, REGIONS, validateApiKey, getChampionCatalog } = require('../lib/riotApi');
const { getSettings, saveSettings, getAccounts, updateStoredAccount } = require('../lib/store');
const { loadMatchCache, saveMatchCache } = require('../lib/matchCache');
const { ensureTodayMatches, todayWinLoss, todayPlaytimeSeconds, todayGames } = require('../lib/todayMatches');
const { buildDayRecord, writeDayRecord, fillFromLpLogAndMatchCache } = require('../lib/dailyRecords');
const { getHistoryFill } = require('../lib/historyFill');
const { todayKey } = require('../lib/rank');
const { computeGoalProgress } = require('../lib/goals');
const { computeNetLpToday } = require('../lib/lpLog');
const { decayState } = require('../lib/decay');

// Shared by the game-details handlers: the renderer only names the account
// and the match; region and puuid come from the stored account, and the
// match ID must look like one.
async function withMatchAccount(payload, fetchIt) {
  const { id, matchId } = payload && typeof payload === 'object' ? payload : {};
  if (typeof matchId !== 'string' || !/^[A-Z0-9]{2,6}_\d{1,20}$/.test(matchId)) return { ok: false, error: 'BAD_MATCH_ID' };
  const account = getAccounts().find((a) => a.id === id);
  if (!account || !account.cache || !account.cache.puuid) return { ok: false, error: 'NOT_FOUND' };
  try {
    const result = await fetchIt({ apiKey: getSettings().apiKey, region: account.region, matchId, puuid: account.cache.puuid });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

function registerRiotDataIpc() {
  // The history fill steps aside while a refresh the user asked for runs.
  ipcMain.handle(channels.RIOT_FETCH, async (_e, args) => {
    const fill = getHistoryFill();
    fill.refreshStarted();
    try {
      return await refreshAccount(args);
    } finally {
      fill.refreshFinished();
    }
  });

  async function refreshAccount({ id } = {}) {
    const settings = getSettings();
    const account = getAccounts().find((a) => a.id === id);
    if (!account) return { ok: false, error: 'NOT_FOUND' };

    try {
      const matchCache = loadMatchCache();
      // If we already resolved a puuid for this exact Riot ID before, reuse
      // it and skip the account-v1 lookup call — the resolution only needs
      // to happen again if the Riot ID string itself changes (e.g. edited
      // in the app, or the summoner renamed and you updated it to match).
      const canSkipResolve = Boolean(account.cache && account.cache.puuid && account.cache.resolvedFor === account.riotId);

      const data = await fetchAccountData({
        apiKey: settings.apiKey,
        riotId: account.riotId,
        region: account.region,
        knownPuuid: canSkipResolve ? account.cache.puuid : null,
        matchCache,
      });
      data.resolvedFor = account.riotId; // stamp so the next fetch knows this puuid is still valid

      // Ranked 5s' queueId isn't published by Riot — it's learned from a
      // captured 5s game (see lib/todayMatches.js) and shared by every account.
      const fivesQueueIds = Array.isArray(settings.fivesQueueIds) ? [...settings.fivesQueueIds] : [];
      const learnedBefore = fivesQueueIds.length;
      // `account` is a scratch copy from before the awaits — ensureTodayMatches
      // only builds its todayMatches here; it's copied onto the stored
      // account below.
      const todayMatches = await ensureTodayMatches(account, data, settings.apiKey, matchCache, fivesQueueIds);
      if (fivesQueueIds.length !== learnedBefore) {
        // Union with whatever's on disk now — another account's refresh may
        // have learned an ID while this one was waiting on the network.
        const current = getSettings();
        const merged = [...new Set([...(current.fivesQueueIds || []), ...fivesQueueIds])];
        saveSettings({ ...current, fivesQueueIds: merged });
      }
      // Dated, like playtimeToday, so yesterday's W/L is never shown as today's.
      const sessionLP = { date: todayKey(), ...todayWinLoss(todayMatches, fivesQueueIds) };
      // Dated so a value from yesterday is never shown as today's.
      const playtimeToday = { date: todayKey(), seconds: todayPlaytimeSeconds(todayMatches) };

      // Everything above took seconds of network time, during which notes,
      // passwords, goals, a captured LP change, another account's refresh or
      // even a backup restore may all have been saved. So re-read and patch
      // only the fields this refresh owns, in one synchronous step — never
      // save the list as it was read before the awaits.
      let goalProgress = null;
      const stored = updateStoredAccount(id, (a) => {
        a.cache = data;
        a.todayMatches = todayMatches;
        a.sessionLP = sessionLP;
        a.playtimeToday = playtimeToday;
        goalProgress = computeGoalProgress(a, data);
        // Recomputed on every refresh (same reason ACCOUNTS_GET does — see
        // its comment): it's date-scoped ("today"), so a value computed once
        // at launch goes stale the moment the calendar day rolls over.
        a.netLpToday = computeNetLpToday(a);
      });
      saveMatchCache({ ...loadMatchCache(), ...matchCache });
      if (!stored) return { ok: false, error: 'NOT_FOUND' }; // deleted while we were fetching
      // Today's Daily Record, overwritten on every successful refresh so the
      // day's last refresh is what's kept: every Queue from today's scan, and
      // the end-of-day rank from this refresh's league entries.
      const dailyRecord = buildDayRecord({ games: todayGames(todayMatches), solo: data.solo, flex: data.flex, fives: data.fives, fivesQueueIds, at: Date.now() });
      const savedRecord = writeDayRecord(id, sessionLP.date, dailyRecord);
      // A game captured since the last refresh may give past days a rank
      // (see ranksFromLpLog), and today's games just scanned are now in the
      // match cache: both go into the Daily Records (today's included).
      const rankFilled = fillFromLpLogAndMatchCache([stored], loadMatchCache(), fivesQueueIds)[id] || {};
      // New games or a new rank can change what the card says about Decay.
      return {
        ok: true, data, sessionLP, goalProgress, playtimeToday, netLpToday: stored.netLpToday, fivesQueueIds,
        decayState: decayState(stored, Date.now()),
        dailyRecord: { day: sessionLP.date, record: savedRecord },
        rankFilled,
      };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  }

  // Full details of one game from an account's "Last 5 games", for the popup.
  ipcMain.handle(channels.RIOT_MATCH_DETAILS, (_e, args) =>
    withMatchAccount(args, async (opts) => ({ match: await fetchMatchSummary(opts) })));
  // Gold/XP over time for the popup's graph tabs — fetched on first open.
  ipcMain.handle(channels.RIOT_MATCH_TIMELINE, (_e, args) =>
    withMatchAccount(args, async (opts) => ({ timeline: await fetchMatchTimeline(opts) })));

  ipcMain.handle(channels.RIOT_REGIONS, () => REGIONS);

  // Cheap "is this key live right now?" probe, run the instant a new key is
  // saved so the UI recovers immediately instead of waiting out a full refresh.
  ipcMain.handle(channels.RIOT_VALIDATE_KEY, async () => {
    const settings = getSettings();
    return validateApiKey({ apiKey: settings.apiKey, region: settings.defaultRegion });
  });

  // Champion id/key/name list from Data Dragon — needs no API key. Used by the
  // renderer's "owned champions / skins" browser to render names and pictures.
  ipcMain.handle(channels.RIOT_CHAMPION_CATALOG, async () => {
    try {
      return await getChampionCatalog();
    } catch (e) {
      return { version: null, champions: [] };
    }
  });
}

module.exports = { registerRiotDataIpc };
