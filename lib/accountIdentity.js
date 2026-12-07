'use strict';

// Account Identity: two Accounts are the same Account when their Identity
// Keys match (see GLOSSARY.md). The main process enforces this on add and
// update; ids stay random, so identity is a rule, not the storage key.

// The Riot ID as identity compares it: lower-cased, with the game name and
// tag line each trimmed, splitting on the last `#` the way the Riot lookup
// (lib/riotApi.js parseRiotId) does. A Riot ID without `#` is just trimmed.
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
// same Identity Key as `candidate`, otherwise null.
function duplicateRefusal(accounts, candidate, excludeId) {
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

module.exports = { identityKey, identityRefusal, duplicateRefusal };
