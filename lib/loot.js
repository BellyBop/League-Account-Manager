'use strict';

// Loot (see GLOSSARY.md) as stored on an Account: `account.loot`, beside the
// inventory, read from the League Client while that Account is signed in (see
// lib/leagueClient/loot.js). Unlike the inventory it travels in backups, so a
// new PC shows what was last seen.
//
// Shape: every key in LOOT_COUNT_KEYS is a count, plus eventTokenName (the
// current event token's display name, or null) and fetchedAt. A count of 0 is
// "none"; eventTokens is null when the Account has no event token. An Account
// that has never had Loot read has no `loot` at all ("unknown").
const LOOT_COUNT_KEYS = [
  'orangeEssence',
  'mythicEssence',
  'keys',
  'keyFragments',
  'chests',
  'eventTokens',
  'championShards',
  'skinShards',
];

// Content-equality for stored Loot (ignores fetchedAt).
function sameLoot(a, b) {
  if (!a || !b) return a === b;
  return a.eventTokenName === b.eventTokenName && LOOT_COUNT_KEYS.every((k) => a[k] === b[k]);
}

const EVENT_TOKEN_NAME_MAX = 60;

// Rebuilds Loot from untrusted input (a backup file) field by field: counts
// must be whole numbers of 0 or more, anything else is null ("unknown"). A
// missing or non-object value is undefined, so the Account gets no Loot.
function sanitizeLoot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const loot = {};
  for (const key of LOOT_COUNT_KEYS) {
    loot[key] = Number.isInteger(raw[key]) && raw[key] >= 0 ? raw[key] : null;
  }
  // The name only means something with a count beside it.
  loot.eventTokenName = loot.eventTokens != null && typeof raw.eventTokenName === 'string'
    ? raw.eventTokenName.slice(0, EVENT_TOKEN_NAME_MAX)
    : null;
  loot.fetchedAt = Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : null;
  return loot;
}

// settings.lootVisible: which Loot items show on cards, for every Account.
// Everything but the shard counts, so the first view is useful without clutter.
const DEFAULT_LOOT_VISIBLE = Object.freeze(LOOT_COUNT_KEYS.filter((k) => k !== 'championShards' && k !== 'skinShards'));

// A lootVisible list from the renderer, kept to known keys, once each; anything
// that isn't a list is "nothing ticked".
function cleanLootVisible(list) {
  if (!Array.isArray(list)) return [];
  return LOOT_COUNT_KEYS.filter((k) => list.includes(k));
}

module.exports = { LOOT_COUNT_KEYS, EVENT_TOKEN_NAME_MAX, DEFAULT_LOOT_VISIBLE, sameLoot, sanitizeLoot, cleanLootVisible };
