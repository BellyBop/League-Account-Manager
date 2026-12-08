'use strict';

const { lcuTry } = require('./connection');
const { EVENT_TOKEN_NAME_MAX } = require('../loot');

// Loot (see GLOSSARY.md): the crafting items in the signed-in Account's Hextech
// inventory, read from /lol-loot/v1/player-loot. BE and RP are in that list too
// (CURRENCY_champion, CURRENCY_RP) but are not Loot; inventory.js reads them
// from the wallet.
//
// Checked against a live client (2026-12): every entry carries lootId, type,
// displayCategories, count, localizedName and itemDesc; chests are type CHEST;
// champion and skin shards (permanent and rental) have displayCategories
// CHAMPION and SKIN; and items the Account has none of are left out of the list
// entirely. So on a successful read a missing item counts as 0. The essence and
// key ids below and the event-token pattern were not in that sample: they are
// the expected ids, and the [lcu] line logged on each read shows the real ones.
const BY_LOOT_ID = {
  CURRENCY_cosmetic: 'orangeEssence',
  CURRENCY_mythic: 'mythicEssence',
  MATERIAL_key: 'keys',
  MATERIAL_key_fragment: 'keyFragments',
};
// Event tokens are materials with a numeric id (MATERIAL_<n>), renamed every
// event, so the display name is stored with the count.
const EVENT_TOKEN_ID = /^MATERIAL_\d+$/;

function mapPlayerLoot(list) {
  const loot = {
    orangeEssence: 0,
    mythicEssence: 0,
    keys: 0,
    keyFragments: 0,
    chests: 0,
    eventTokens: null,
    eventTokenName: null,
    championShards: 0,
    skinShards: 0,
  };
  for (const entry of list) {
    if (!entry || typeof entry.count !== 'number' || !Number.isFinite(entry.count)) continue;
    const id = String(entry.lootId || '');
    if (BY_LOOT_ID[id]) loot[BY_LOOT_ID[id]] += entry.count;
    else if (entry.type === 'CHEST') loot.chests += entry.count;
    else if (entry.displayCategories === 'CHAMPION') loot.championShards += entry.count;
    else if (entry.displayCategories === 'SKIN') loot.skinShards += entry.count;
    else if (entry.type === 'MATERIAL' && EVENT_TOKEN_ID.test(id) && entry.count > (loot.eventTokens || 0)) {
      loot.eventTokens = entry.count;
      loot.eventTokenName = String(entry.localizedName || entry.itemDesc || id).slice(0, EVENT_TOKEN_NAME_MAX);
    }
  }
  return loot;
}

// The Loot object for the signed-in Account, or null when the read failed (a
// null never clears stored Loot or BE/RP).
async function fetchLoot(lockfile) {
  const list = await lcuTry(lockfile, '/lol-loot/v1/player-loot');
  if (!Array.isArray(list)) return null;
  const loot = { ...mapPlayerLoot(list), fetchedAt: Date.now() };
  console.log(`[lcu] player-loot: ${list.length} items, ids=${list.map((e) => e && e.lootId).join(',').slice(0, 300)}`);
  return loot;
}

module.exports = { fetchLoot };
