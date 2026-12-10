'use strict';

// What one League Client reading does to the stored Accounts: which Account
// is the Signed-in Account (GLOSSARY.md), and what to save onto it (its
// inventory, Loot, Decay reading and a Captured Game) and onto whichever
// Account the honor/restriction standing belongs to.
//
// Interface:
//   reconcileSignedInReading(accounts, reading, { validChampionIds, now })
//     -> { matched, inventory, loot, decayState, standing, patches, changed }
//     pure: nothing is read or written
//   applySignedInPatches(patches) -> { [dayKey]: record } days a Captured
//     Game changed; one re-read-and-save of accounts.json
//
// The rules for "a list the client couldn't read yet is unknown, not empty"
// and "is this the same as what's stored" live only here; the renderer takes
// the `changed` flags rather than deciding for itself.

const { getAccounts, saveAccounts, getSettings } = require('./store');
const { sameLoot } = require('./loot');
const { decayToStore, decayState } = require('./decay');
const { signedInLookup, findSignedInAccount } = require('./accountIdentity');
const { recordCapturedGame } = require('./dailyRecords');
const { loadMatchCache } = require('./matchCache');

// Content-equality for a stored inventory (fetchedAt ignored).
function sameInventory(a, b) {
  if (!a || !b) return a === b;
  return (
    a.blueEssence === b.blueEssence &&
    a.riotPoints === b.riotPoints &&
    a.championsOwned === b.championsOwned &&
    a.championsTotal === b.championsTotal &&
    Boolean(a.skinsLoaded) === Boolean(b.skinsLoaded) &&
    (a.ownedSkins ? a.ownedSkins.length : 0) === (b.ownedSkins ? b.ownedSkins.length : 0)
  );
}

// Content-equality for a stored standing (fetchedAt ignored).
function sameStanding(a, b) {
  if (!a || !b) return a === b;
  return (
    a.honorLevel === b.honorLevel &&
    a.honorCheckpoint === b.honorCheckpoint &&
    a.rewardsLocked === b.rewardsLocked &&
    JSON.stringify(a.restrictions || []) === JSON.stringify(b.restrictions || [])
  );
}

// Honor level + active suspensions / chat restrictions (getAccountStanding in
// lib/leagueClient/standing.js), for whichever tracked Account has that
// puuid, so the warning still shows once the client is closed. Honor is only
// readable while League is open, so a Riot-Client-only read keeps the last
// known honor. `region` (the client's, or null) picks between Accounts
// tracking the same Riot ID on different Regions.
// -> { accountId, standing, changed } or null
function standingFor(accounts, standing, matched, region) {
  if (!standing || !standing.puuid) return null;
  // Same order as the Signed-in Account match: puuid, then the already
  // matched Account, then the Riot ID (the usual case: the client's raw puuid
  // differs from the API-key-scoped one Accounts cache).
  const target =
    findSignedInAccount(accounts, { puuid: standing.puuid }) ||
    (matched ? accounts.find((a) => a.id === matched.id) : null) ||
    findSignedInAccount(accounts, { riotId: standing.riotId, region });
  if (!target) return null;
  const previous = target.standing || {};
  const next = {
    honorLevel: standing.honorLevel != null ? standing.honorLevel : (previous.honorLevel ?? null),
    honorCheckpoint: standing.honorLevel != null ? standing.honorCheckpoint : (previous.honorCheckpoint ?? null),
    rewardsLocked: standing.honorLevel != null ? standing.rewardsLocked : (previous.rewardsLocked ?? null),
    // An unreadable restriction list is "unknown", not "clean": keep the last
    // known one rather than silently clearing a ban warning.
    restrictions: standing.restrictionsKnown ? standing.restrictions : (previous.restrictions || []),
    fetchedAt: standing.fetchedAt,
  };
  return { accountId: target.id, standing: next, changed: !sameStanding(previous, next) };
}

// Blue Essence / RP / champions and skins owned, as stored. The client
// reports a list it couldn't read yet as null (e.g. right after sign-in only
// the wallet has loaded): that's "unknown", so the stored list is kept
// instead of saving empty lists over a complete collection. `validChampionIds`
// (Data Dragon's roster, or null when unreachable) drops stale and repeated
// ids, so "owned" can't exceed the total.
function storedInventory(raw, previous, validChampionIds) {
  const hadChampList = Array.isArray(raw.ownedChampionIds);
  const hadSkinList = Array.isArray(raw.ownedSkins);
  const prevHadChamps = previous.championsOwned != null && Array.isArray(previous.ownedChampionIds);
  let ownedChampionIds = hadChampList ? raw.ownedChampionIds : [];
  const championsTotal = validChampionIds ? validChampionIds.size : null;
  if (validChampionIds) ownedChampionIds = [...new Set(ownedChampionIds.filter((id) => validChampionIds.has(id)))];
  // The same skin can come back more than once; keep one per id.
  const ownedSkins = hadSkinList
    ? [...new Map(raw.ownedSkins.filter((s) => s && s.id != null).map((s) => [s.id, s])).values()]
    : (Array.isArray(previous.ownedSkins) ? previous.ownedSkins : []);
  return {
    blueEssence: raw.blueEssence,
    riotPoints: raw.riotPoints,
    championsOwned: hadChampList ? ownedChampionIds.length : (prevHadChamps ? previous.championsOwned : null),
    // An old total is only reused alongside the old list it was computed for:
    // paired with a fresh, unfiltered list (Data Dragon down) it could show
    // more owned than total.
    championsTotal: championsTotal != null ? championsTotal : (!hadChampList && previous.championsTotal != null ? previous.championsTotal : null),
    ownedChampionIds: hadChampList ? ownedChampionIds : (prevHadChamps ? previous.ownedChampionIds : []),
    ownedSkins,
    // Lets Find tell "owns no skins" from "skins never loaded".
    skinsLoaded: hadSkinList || previous.skinsLoaded === true,
    fetchedAt: raw.fetchedAt,
  };
}

/**
 * @param {Array} accounts the stored Accounts
 * @param {object} reading getCurrentSummoner's result (lib/leagueClient)
 * @returns {{ matched, inventory, loot, decayState, standing, patches, changed }}
 *   matched: the Signed-in Account or null; inventory / loot / decayState:
 *   what its card shows; standing: { accountId, standing } or null; patches:
 *   { [accountId]: { inventory?, loot?, decay?, standing?, lpDelta? } }, only
 *   what changed; changed: { inventory, loot, standing } for the renderer
 */
function reconcileSignedInReading(accounts, reading, { validChampionIds = null, now = Date.now() } = {}) {
  const patches = {};
  const patch = (id, fields) => Object.assign(patches[id] || (patches[id] = {}), fields);
  const lookup = reading.signedIn ? signedInLookup(reading) : null;
  // Signed out of League there is no client Region, so with one Riot ID on
  // two Regions the standing is saved to neither.
  const matched = lookup ? findSignedInAccount(accounts, lookup) : null;
  const standing = standingFor(accounts, reading.standing, matched, lookup ? lookup.region : null);
  if (standing && standing.changed) patch(standing.accountId, { standing: standing.standing });

  const inventory = reading.signedIn && reading.inventory
    ? storedInventory(reading.inventory, (matched && matched.inventory) || {}, validChampionIds)
    : null;
  // Loot rides on the inventory read but is stored on its own. A read without
  // Loot (failed) keeps what was stored. Every new read is saved, even with
  // the same counts, so the card's age says how old it is; the client's
  // cached read (same fetchedAt) writes nothing.
  const freshLoot = (reading.signedIn && reading.inventory && reading.inventory.loot) || null;
  const lootChanged = Boolean(matched && freshLoot && !(sameLoot(matched.loot, freshLoot) && matched.loot.fetchedAt === freshLoot.fetchedAt));
  // Days Until Decay (see lib/decay.js): no reading keeps the stored one.
  const newDecay = matched && reading.decay ? decayToStore(matched, reading.decay) : null;
  const lpDelta = matched && reading.lpDelta ? reading.lpDelta : null;

  if (matched) {
    const inventoryChanged = Boolean(inventory && !sameInventory(matched.inventory, inventory));
    if (lootChanged) patch(matched.id, { loot: freshLoot });
    if (newDecay) patch(matched.id, { decay: newDecay });
    if (lpDelta) patch(matched.id, { lpDelta });
    // A write for anything else carries the latest inventory with it.
    if (inventory && (inventoryChanged || patches[matched.id])) patch(matched.id, { inventory });
  }

  const matchedPatch = (matched && patches[matched.id]) || {};
  return {
    matched,
    inventory,
    loot: freshLoot || (matched && matched.loot) || null,
    decayState: matched ? decayState({ ...matched, decay: newDecay || matched.decay }, now) : null,
    standing: standing ? { accountId: standing.accountId, standing: standing.standing } : null,
    patches,
    changed: { inventory: Boolean(matchedPatch.inventory), loot: lootChanged, standing: Boolean(standing && standing.changed) },
  };
}

// Saves the patches onto the Accounts as they are now: a card refresh may have
// rewritten accounts.json since the reading's copy was read, and a blind save
// of that copy would undo it. A Captured Game also goes into its Daily Record
// (recordCapturedGame); the days it changed are returned.
function applySignedInPatches(patches) {
  const ids = Object.keys(patches || {});
  if (!ids.length) return null;
  const fresh = getAccounts();
  let capturedDays = null;
  for (const id of ids) {
    const target = fresh.find((a) => a.id === id);
    if (!target) continue;
    const { lpDelta, ...fields } = patches[id];
    Object.assign(target, fields);
    if (lpDelta) {
      try {
        capturedDays = recordCapturedGame(target, lpDelta, loadMatchCache(), getSettings().fivesQueueIds || []);
      } catch (e) {
        // The LP Log entry is in; the next refresh folds it into the Daily
        // Record instead.
        console.warn('[dailyRecords] capture fold failed:', e && e.message);
      }
    }
  }
  saveAccounts(fresh);
  return capturedDays;
}

module.exports = { reconcileSignedInReading, applySignedInPatches, sameInventory, sameStanding };
