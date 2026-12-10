'use strict';

// Static game data from Data Dragon (Riot's public CDN, no API key): the
// current version, champion catalog, summoner spell and rune lookups, and the
// image URLs built from them. Each lookup is cached here, per version.

const { REQUEST_TIMEOUT_MS } = require('./http');

// Cache the Data Dragon version so we don't fetch it on every card refresh.
let ddragonVersion = null;
let ddragonVersionFetchedAt = 0;

async function getDDragonVersion() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  if (ddragonVersion && Date.now() - ddragonVersionFetchedAt < ONE_DAY) {
    return ddragonVersion;
  }
  try {
    const res = await fetch('https://ddragon.leagueoflegends.com/api/versions.json', {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const versions = await res.json();
    ddragonVersion = versions[0];
    ddragonVersionFetchedAt = Date.now();
  } catch (e) {
    ddragonVersion = ddragonVersion || '14.24.1'; // fallback so images still load
  }
  return ddragonVersion;
}

function champIconUrl(version, championName) {
  return `https://ddragon.leagueoflegends.com/cdn/${version}/img/champion/${championName}.png`;
}

function profileIconUrl(version, iconId) {
  return `https://ddragon.leagueoflegends.com/cdn/${version}/img/profileicon/${iconId}.png`;
}

// Full champion list from Data Dragon: numeric id, the Data Dragon key string
// (used to build icon/splash URLs), and the display name. Cached per version.
// The renderer uses this to turn an account's owned-champion / owned-skin ID
// lists (which come from the local League Client) into names and pictures.
let championCatalog = null;

// id -> { key, name }, for naming/iconing champions by numeric id (live game).
async function getChampionCatalogMap() {
  const catalog = await getChampionCatalog();
  return { version: catalog.version, byId: new Map((catalog.champions || []).map((c) => [c.id, c])) };
}
let championCatalogVersion = null;

async function getChampionCatalog() {
  const version = await getDDragonVersion();
  if (championCatalog && championCatalogVersion === version) {
    return { version, champions: championCatalog };
  }
  const res = await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/champion.json`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json();
  championCatalog = Object.keys(json.data).map((k) => ({
    id: Number(json.data[k].key),
    key: json.data[k].id,
    name: json.data[k].name,
  }));
  championCatalogVersion = version;
  return { version, champions: championCatalog };
}

// The set of numeric champion IDs that are real, currently-playable champions
// (per Data Dragon). The League Client's owned-champions list can include stale
// or non-playable IDs, so intersecting against this keeps "owned" from ever
// exceeding the true total (which is how the card showed "236/173").
async function getChampionIdSet() {
  const { champions } = await getChampionCatalog();
  return new Set(champions.map((c) => c.id));
}

// Summoner spell id -> Data Dragon image key ("SummonerFlash"), for icons.
let summonerSpellKeys = null;
let summonerSpellVersion = null;
async function getSummonerSpellKeys(version) {
  if (summonerSpellKeys && summonerSpellVersion === version) return summonerSpellKeys;
  const res = await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/summoner.json`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = await res.json();
  const map = new Map();
  for (const spell of Object.values((json && json.data) || {})) map.set(Number(spell.key), spell.id);
  summonerSpellKeys = map;
  summonerSpellVersion = version;
  return map;
}

// Rune / rune-tree id -> { name, icon } from Data Dragon's runesReforged.json
// (both keystones and the five trees), for the keystone + secondary-tree
// icons in game details and the live game panel.
let runeMap = null;
let runeMapVersion = null;
async function getRuneMap(version) {
  if (runeMap && runeMapVersion === version) return runeMap;
  const res = await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/runesReforged.json`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const trees = await res.json();
  const map = new Map();
  const iconUrl = (path) => (path ? `https://ddragon.leagueoflegends.com/cdn/img/${path}` : null);
  for (const tree of Array.isArray(trees) ? trees : []) {
    map.set(tree.id, { name: tree.name, icon: iconUrl(tree.icon) });
    for (const slot of tree.slots || []) {
      for (const rune of slot.runes || []) map.set(rune.id, { name: rune.name, icon: iconUrl(rune.icon) });
    }
  }
  runeMap = map;
  runeMapVersion = version;
  return map;
}

// Spell + rune icon lookups, best-effort: icons are optional — the numbers
// still show without them.
async function getIconData() {
  let version = null;
  let spellKeys = null;
  let runes = null;
  try {
    version = await getDDragonVersion();
    spellKeys = await getSummonerSpellKeys(version);
    runes = await getRuneMap(version);
  } catch (e) {
    // fall through with whatever loaded
  }
  return { version, spellKeys, runes };
}

module.exports = {
  getDDragonVersion,
  champIconUrl,
  profileIconUrl,
  getChampionCatalog,
  getChampionCatalogMap,
  getChampionIdSet,
  getIconData,
};
