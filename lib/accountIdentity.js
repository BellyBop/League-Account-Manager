'use strict';

// Account Identity: two Accounts are the same Account when their Identity
// Keys match (see GLOSSARY.md). The main process enforces this on add and
// update; ids stay random, so identity is a rule, not the storage key.

// The Riot ID as identity compares it: lower-cased, with the game name and
// tag line each trimmed, splitting on the last `#` the way the Riot lookup
// (lib/riotApi/accountData.js parseRiotId) does. A Riot ID without `#` is just trimmed.
function normaliseRiotId(riotId) {
  const text = String(riotId || '').trim().toLowerCase();
  const hash = text.lastIndexOf('#');
  if (hash === -1) return text;
  return `${text.slice(0, hash).trim()}#${text.slice(hash + 1).trim()}`;
}

function identityKey(account) {
  return `${normaliseRiotId(account.riotId)}|${account.region}`;
}

// 'DUPLICATE_ACCOUNT' when another stored Account (not `excludeId`) has the
// same Identity Key as `candidate`, otherwise null. An Account with no Riot
// ID has no real identity (older data can hold such Accounts), so it never
// counts as a duplicate; identityRefusal refuses it as EMPTY_RIOT_ID instead.
function duplicateRefusal(accounts, candidate, excludeId) {
  if (!normaliseRiotId(candidate.riotId)) return null;
  const key = identityKey(candidate);
  if (accounts.some((a) => a.id !== excludeId && identityKey(a) === key)) return 'DUPLICATE_ACCOUNT';
  return null;
}

// Why `candidate` (the Account as it would be stored) can't be saved
// alongside `accounts`, or null if it can. `excludeId` is the Account being
// edited, so it never conflicts with itself. Refusal codes:
//   EMPTY_RIOT_ID      the Riot ID is empty after trimming
//   DUPLICATE_ACCOUNT  another stored Account has the same Identity Key
function identityRefusal(accounts, candidate, excludeId) {
  if (!normaliseRiotId(candidate.riotId)) return 'EMPTY_RIOT_ID';
  return duplicateRefusal(accounts, candidate, excludeId);
}

// What findSignedInAccount looks for, from the League Client's data: its
// puuid, the Riot ID (null unless both game name and tag line are known) and
// its Region key (null when unknown).
function signedInLookup({ puuid, gameName, tagLine, region } = {}) {
  return {
    puuid: puuid || null,
    riotId: gameName && tagLine ? `${gameName}#${tagLine}` : null,
    region: region || null,
  };
}

// The Signed-in Account, as the League Client reports it, or null. A cached
// API puuid equal to the client's wins; otherwise the Account(s) whose Riot
// ID or last fetched name (cache.ign, its current Riot ID if it was renamed
// since it was added) matches. One matching Account is taken whatever its
// Region. Several (one Riot ID tracked on more than one Region) are narrowed
// to the client's Region; if that is unknown or still leaves no single
// Account, null, so no data is saved to the wrong Account.
function findSignedInAccount(accounts, { puuid, riotId, region } = {}) {
  if (puuid) {
    const byPuuid = accounts.find((a) => a.cache && a.cache.puuid === puuid);
    if (byPuuid) return byPuuid;
  }
  const wanted = normaliseRiotId(riotId);
  if (!wanted) return null;
  const candidates = accounts.filter((a) =>
    normaliseRiotId(a.riotId) === wanted || (a.cache && normaliseRiotId(a.cache.ign) === wanted));
  if (candidates.length <= 1) return candidates[0] || null;
  const inRegion = region ? candidates.filter((a) => a.region === region) : [];
  return inRegion.length === 1 ? inRegion[0] : null;
}

module.exports = { identityKey, identityRefusal, duplicateRefusal, signedInLookup, findSignedInAccount };
