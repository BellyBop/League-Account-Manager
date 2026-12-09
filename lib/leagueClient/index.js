'use strict';

// The local League Client (LCU): the interface the rest of the app uses.
//   connection.js      League Client lockfile + LCU HTTP helpers every other part goes through
//   inventory.js       wallet and collection (BE, RP, champions, skins)
//   standing.js        honor and penalties
//   decay.js           Days Until Decay (Diamond+ Solo/Duo)
//   gameflow.js        gameflow phase tracking and per-game LP capture
//   signedInPoll.js    the regular poll of the Signed-in Account (getCurrentSummoner)
//   liveGameContext.js read-only phase / queue / champ select for the live game panel

const { closeLeagueClient } = require('./connection');
const { normalizeRestrictions, parseUserInfo } = require('./standing');
const { getCurrentSummoner } = require('./signedInPoll');
const { getLiveGameContext, LIVE_PHASES } = require('./liveGameContext');

module.exports = {
  getCurrentSummoner,
  closeLeagueClient,
  getLiveGameContext,
  LIVE_PHASES,
  normalizeRestrictions,
  parseUserInfo,
};
