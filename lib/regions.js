'use strict';

// Region routing. Riot splits endpoints across "platform" hosts (summoner /
// league) and "regional" hosts (account / match). See:
//   https://developer.riotgames.com/docs/lol#routing-values
// Kept in its own module (not lib/riotApi/) so anything that only needs to
// validate a region key — restores, IPC input checks — can do so without
// pulling in the Riot API client.
const REGIONS = {
  oce:  { label: 'Oceania (OCE)',        platform: 'oc1',  match: 'sea',      account: 'americas' },
  na:   { label: 'North America (NA)',   platform: 'na1',  match: 'americas', account: 'americas' },
  br:   { label: 'Brazil (BR)',          platform: 'br1',  match: 'americas', account: 'americas' },
  lan:  { label: 'Latin America N (LAN)',platform: 'la1',  match: 'americas', account: 'americas' },
  las:  { label: 'Latin America S (LAS)',platform: 'la2',  match: 'americas', account: 'americas' },
  euw:  { label: 'Europe West (EUW)',    platform: 'euw1', match: 'europe',   account: 'europe' },
  eune: { label: 'Europe Nordic (EUNE)', platform: 'eun1', match: 'europe',   account: 'europe' },
  tr:   { label: 'Turkey (TR)',          platform: 'tr1',  match: 'europe',   account: 'europe' },
  ru:   { label: 'Russia (RU)',          platform: 'ru',   match: 'europe',   account: 'europe' },
  kr:   { label: 'Korea (KR)',           platform: 'kr',   match: 'asia',     account: 'asia' },
  jp:   { label: 'Japan (JP)',           platform: 'jp1',  match: 'asia',     account: 'asia' },
};

function isKnownRegion(region) {
  return typeof region === 'string' && Object.prototype.hasOwnProperty.call(REGIONS, region);
}

module.exports = { REGIONS, isKnownRegion };
