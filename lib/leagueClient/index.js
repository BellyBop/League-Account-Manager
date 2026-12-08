'use strict';

// The local League Client (LCU): the interface the rest of the app uses.
//   connection.js      lockfile + HTTP helpers every other part goes through
//   inventory.js       wallet and collection (BE, RP, champions, skins)
//   standing.js        honor and penalties
//   gameflow.js        gameflow phase tracking and per-game LP capture
//   summoner.js        the regular poll (getCurrentSummoner)
//   liveGameContext.js read-only phase / queue / champ select for the live game panel

const { closeLeagueClient } = require('./connection');
const { normalizeRestrictions, parseUserInfo } = require('./standing');
const { getCurrentSummoner } = require('./summoner');
const { getLiveGameContext, LIVE_PHASES } = require('./liveGameContext');

module.exports = {
  getCurrentSummoner,
  closeLeagueClient,
  getLiveGameContext,
  LIVE_PHASES,
  normalizeRestrictions,
  parseUserInfo,
};
