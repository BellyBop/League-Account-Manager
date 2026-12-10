'use strict';

const { lcuTry, pickNumber } = require('./connection');
const { fetchLoot } = require('./loot');

// Blue Essence / Riot Points / champions-owned for the signed-in account.
// None of this is exposed by Riot's public web API — the only source is the
// local League Client, so (like the active-account widget and per-game LP)
// it's only available for whoever's currently logged in on this PC. Cached
// briefly and keyed by puuid so switching accounts doesn't briefly show the
// previous account's numbers.
// Once we have a full capture there's nothing to chase — champions/skins/BE
// only move when you buy something — so re-read it only occasionally.
const INVENTORY_TTL_MS = 5 * 60 * 1000;
// While a capture is still incomplete (right after signing in, the LCU brings
// /lol-summoner up first and /lol-champions, /lol-inventory, /lol-champions
// skins several seconds to tens of seconds later) retry fast, then escalate the
// gap so a client that genuinely never exposes these settles down instead of
// re-issuing ~7 requests forever.
const INVENTORY_RETRY_BASE_MS = 8 * 1000;
const INVENTORY_RETRY_MAX_MS = 5 * 60 * 1000;
// Once the champion list is in, keep re-checking on this slower cadence until
// the wallet shows up too (it can lag the champion list by a poll or three
// after a sign-in), then give up after WALLET_CHASE_ATTEMPTS so a client that
// genuinely never exposes it settles down.
const INVENTORY_WALLET_CHASE_MS = 12 * 1000; // < the renderer's poll interval, so every poll retries
const WALLET_CHASE_ATTEMPTS = 12;
let inventoryCache = { puuid: null, at: 0, value: null, attempts: 0 };

function hasChampions(v) {
  return Boolean(v && Array.isArray(v.ownedChampionIds) && v.ownedChampionIds.length);
}
function hasWallet(v) {
  return Boolean(v && v.blueEssence != null);
}
// Fully done — stop re-reading until the long TTL. Either we got everything, or
// the champion list is in and we've given the wallet a fair number of tries.
function inventorySettled(v, attempts) {
  return hasChampions(v) && (hasWallet(v) || attempts >= WALLET_CHASE_ATTEMPTS);
}

// Keep the richer of an existing capture and a fresh (possibly still-warming)
// one for the same account — a poll that momentarily lost the champion list
// must not wipe a capture that already had it.
function mergeInventory(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const pick = (n, p) => (n != null ? n : p);
  // An empty fresh list never replaces a cached list (that poll lost it), but
  // it does replace a cached null: the list loaded and is genuinely empty
  // (an account with no skins).
  const pickList = (n, p) => (Array.isArray(n) && (n.length || !Array.isArray(p)) ? n : p);
  return {
    blueEssence: pick(next.blueEssence, prev.blueEssence),
    riotPoints: pick(next.riotPoints, prev.riotPoints),
    ownedChampionIds: pickList(next.ownedChampionIds, prev.ownedChampionIds),
    ownedSkins: pickList(next.ownedSkins, prev.ownedSkins),
    loot: pick(next.loot, prev.loot),
    fetchedAt: Date.now(),
  };
}

async function fetchInventory(lockfile, summonerId, walletOnly) {
  console.log(`[lcu] fetchInventory summonerId=${summonerId || '(missing)'}${walletOnly ? ' (wallet only)' : ''}`);
  let blueEssence = null;
  let riotPoints = null;

  // The currency-typed path is what current clients answer. It's explicitly
  // queried for exactly these two currencies, so if it returns at all, a
  // missing key means that balance is simply 0 (accounts that have never held
  // RP just omit "RP" rather than sending "RP":0) — don't keep hunting.
  const typed = await lcuTry(lockfile, '/lol-inventory/v1/wallet/lol_blue_essence,RP');
  if (typed && typeof typed === 'object') {
    const be = pickNumber(typed.lol_blue_essence, typed.ip);
    const rp = pickNumber(typed.RP, typed.rp);
    if (be != null || rp != null) {
      blueEssence = be != null ? be : 0;
      riotPoints = rp != null ? rp : 0;
    } else {
      console.log(`[lcu] wallet 200 but no BE/RP keys: ${JSON.stringify(typed).slice(0, 200)}`);
    }
  }

  // Fallbacks for older clients whose field names / namespaces differ
  // ({ ip, rp }, etc.) — only if the modern path gave us nothing.
  if (blueEssence == null || riotPoints == null) {
    for (const endpoint of ['/lol-store/v1/wallet', '/lol-inventory/v1/wallet', '/lol-rms/v1/wallet']) {
      const wallet = await lcuTry(lockfile, endpoint);
      if (wallet && typeof wallet === 'object') {
        const be = pickNumber(wallet.lol_blue_essence, wallet.ip, wallet.blueEssence);
        const rp = pickNumber(wallet.RP, wallet.rp, wallet.riotPoints);
        if (be != null) blueEssence = be;
        if (rp != null) riotPoints = rp;
      }
      if (blueEssence != null && riotPoints != null) break;
    }
  }

  // Loot rides in the same pass, so it follows the wallet's retry and TTL
  // rules; a failed read is null and never blocks or clears BE/RP.
  const loot = await fetchLoot(lockfile);

  // When we already have the champion/skin lists cached and are only chasing a
  // late-arriving wallet, skip re-pulling the big champion + 2500-entry skin
  // responses every poll.
  if (walletOnly) {
    console.log(`[lcu] fetchInventory result (wallet only): BE=${blueEssence} RP=${riotPoints}`);
    if (blueEssence == null && riotPoints == null && loot == null) return null;
    return { blueEssence, riotPoints, ownedChampionIds: null, ownedSkins: null, loot, fetchedAt: Date.now() };
  }

  // Pull the raw list of champion IDs this account owns. Which endpoint has it
  // (and whether entries carry an `ownership` flag or the list is pre-filtered
  // to owned) varies by client version, so handle both shapes. The caller
  // intersects these IDs against Data Dragon's real champion list to get the
  // owned/total counts — doing it here would repeat the "236/173" bug, since
  // this list can contain stale or non-playable IDs.
  let ownedChampionIds = null;
  let ownedSkins = null;
  const candidates = [];
  if (summonerId) candidates.push(`/lol-champions/v1/inventories/${summonerId}/champions-minimal`);
  candidates.push('/lol-champions/v1/owned-champions-minimal');

  for (const endpoint of candidates) {
    const list = await lcuTry(lockfile, endpoint);
    if (!Array.isArray(list) || !list.length) continue;
    const owned = list.filter(
      (c) => c && typeof c.id === 'number' && c.id > 0 && (!c.ownership || c.ownership.owned)
    );
    ownedChampionIds = owned.map((c) => c.id);

    // Some client versions embed a per-champion `skins` array on each entry —
    // grab owned non-base skins from there if present.
    const skins = collectOwnedSkins(list);
    if (skins.length) ownedSkins = skins;

    console.log(
      `[lcu] ${endpoint}: ${list.length} entries, ${ownedChampionIds.length} champs owned, ${skins.length} skins inline`
    );
    break;
  }

  // If skins didn't ride along on the champion list, ask for them directly.
  if (!ownedSkins && summonerId) {
    const skinList = await lcuTry(lockfile, `/lol-champions/v1/inventories/${summonerId}/skins-minimal`);
    if (Array.isArray(skinList)) {
      ownedSkins = skinList.filter(isOwnedNonBaseSkin).map(toOwnedSkin);
      console.log(`[lcu] skins-minimal: ${skinList.length} entries, ${ownedSkins.length} owned`);
    }
  }

  console.log(
    `[lcu] fetchInventory result: BE=${blueEssence} RP=${riotPoints} ` +
    `champs=${ownedChampionIds ? ownedChampionIds.length : 'null'} skins=${ownedSkins ? ownedSkins.length : 'null'}`
  );
  if (blueEssence == null && riotPoints == null && ownedChampionIds == null && ownedSkins == null && loot == null) return null;
  return { blueEssence, riotPoints, ownedChampionIds, ownedSkins, loot, fetchedAt: Date.now() };
}

// A real skin id is `championId * 1000 + skinNum` — champion ids top out well
// under 2000, so anything past ~2,000,000 is a non-champion entry the client
// lumps in here ("Classic <champ>" pseudo-skins, event tokens, etc.). skinNum 0
// (or `isBase`) is the base skin, not something you "own".
function isOwnedNonBaseSkin(s) {
  return (
    s &&
    typeof s.id === 'number' &&
    s.id > 0 &&
    s.id < 2000000 &&
    s.id % 1000 !== 0 &&
    !s.isBase &&
    s.ownership &&
    s.ownership.owned
  );
}

// skinNum (id % 1000) is enough to build the loading-art URL, but championId is
// carried through too so the renderer never has to guess it for oddly-numbered
// skin IDs.
function toOwnedSkin(s) {
  return {
    id: s.id,
    name: s.name || '',
    championId: typeof s.championId === 'number' ? s.championId : Math.floor(s.id / 1000),
  };
}

function collectOwnedSkins(championList) {
  const out = [];
  for (const c of championList) {
    if (!c || !Array.isArray(c.skins)) continue;
    for (const s of c.skins) {
      if (isOwnedNonBaseSkin(s)) out.push(toOwnedSkin(s));
    }
  }
  return out;
}

async function getAccountInventory(lockfile, summoner, force) {
  const now = Date.now();
  const puuid = summoner && summoner.puuid;
  const sameAcct = inventoryCache.puuid === puuid;
  const cached = sameAcct ? inventoryCache.value : null;
  const attempts = sameAcct ? inventoryCache.attempts : 0;

  const chasingWallet = hasChampions(cached) && !inventorySettled(cached, attempts);
  let ttl;
  if (inventorySettled(cached, attempts)) {
    ttl = INVENTORY_TTL_MS;
  } else if (chasingWallet) {
    ttl = INVENTORY_WALLET_CHASE_MS; // champs shown; still chasing the wallet
  } else {
    ttl = Math.min(INVENTORY_RETRY_BASE_MS * 2 ** attempts, INVENTORY_RETRY_MAX_MS);
  }
  if (!force && sameAcct && now - inventoryCache.at < ttl) {
    return inventoryCache.value;
  }

  const fresh = await fetchInventory(lockfile, summoner && summoner.summonerId, chasingWallet && !force);
  const value = mergeInventory(cached, fresh);
  // A forced check (↻ button / sign-in) resets the attempt counter so the
  // wallet gets a fresh run of tries. Only a truly complete capture resets it
  // back to 0 — a "gave up on the wallet" capture keeps its high count so it
  // stays on the long TTL instead of oscillating.
  const nextAttempts = force ? 1 : attempts + 1;
  inventoryCache = {
    puuid,
    at: now,
    value,
    attempts: hasChampions(value) && hasWallet(value) ? 0 : nextAttempts,
  };
  return value;
}

module.exports = { getAccountInventory };
