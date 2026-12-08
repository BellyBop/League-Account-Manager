'use strict';

// ---------------------------------------------------------------------------
// Riot API helper: the interface the rest of the app uses. Runs in the
// Electron MAIN process so the API key never touches the renderer and we
// avoid browser CORS restrictions.
//   http.js            riotGet + response parsing: the only way out to the API
//   dataDragon.js      static data (version, champions, spells, runes, icon URLs)
//   accountData.js     everything a card shows for one account
//   matches.js         match details and paging, game details popup, timelines
//   liveGameLookups.js active game, API puuids and ranks for the live game panel
//   mastery.js         the collective champion mastery widget
// ---------------------------------------------------------------------------

const { REGIONS } = require('../regions');
const { validateApiKey } = require('./http');
const {
  getDDragonVersion, champIconUrl, profileIconUrl,
  getChampionCatalog, getChampionCatalogMap, getChampionIdSet, getIconData,
} = require('./dataDragon');
const { fetchAccountData } = require('./accountData');
const {
  fetchMatchPage, summarizeMatch, fetchMatchSummary, summarizeTimeline, fetchMatchTimeline,
} = require('./matches');
const { fetchActiveGame, fetchRankEntries, fetchPuuidByRiotId } = require('./liveGameLookups');
const { computeMasteryWidget } = require('./mastery');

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
