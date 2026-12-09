'use strict';

// Decay and Days Until Decay (see GLOSSARY.md). A Diamond+ Account's Solo/Duo
// reading is taken from the League Client while it is signed in (see
// lib/leagueClient/decay.js) and stored as account.decay:
//   { daysUntilDecay, readAt, lastSoloGameAt }
// lastSoloGameAt is the end time of the newest Solo/Duo game known when the
// reading was taken (null when none was known). This module turns that into
// what a card shows, counted down by local day after the Account signs out.
//
// decayState() is sent to the renderer with each Account (account.decayState,
// see ipc/accountsIpc.js); src/renderer/decay.js only shows it.

const { RANKED_SOLO_QUEUE_ID, isDiamondOrHigher } = require('./rank');

const DAY_MS = 24 * 60 * 60 * 1000;

function localMidnight(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// Whole local days from `fromMs` to `toMs` (DST-safe: a 23h or 25h day is one).
function localDaysBetween(fromMs, toMs) {
  return Math.round((localMidnight(toMs) - localMidnight(fromMs)) / DAY_MS);
}

// The reading minus the local days since it was taken: below 0 once the
// countdown has run past its last day.
function rawDaysLeft(reading, now) {
  return reading.daysUntilDecay - localDaysBetween(reading.readAt, now);
}

// Days Until Decay as of `now`, never below 0.
function daysLeft(reading, now) {
  return Math.max(0, rawDaysLeft(reading, now));
}

// End time of the newest Solo/Duo game the Account's stored match history
// knows about (the card's last games plus today's scanned ones), or null.
// Remakes don't count: they don't reset Decay.
function newestSoloGameEnd(account) {
  const games = [
    ...((account && account.cache && Array.isArray(account.cache.games)) ? account.cache.games : []),
    ...((account && account.todayMatches && Array.isArray(account.todayMatches.matches)) ? account.todayMatches.matches : []),
  ];
  let newest = null;
  for (const g of games) {
    if (!g || g.queueId !== RANKED_SOLO_QUEUE_ID || g.remake || !Number.isFinite(g.gameEndTimestamp)) continue;
    if (newest == null || g.gameEndTimestamp > newest) newest = g.gameEndTimestamp;
  }
  return newest;
}

// A Solo/Duo game ending after lastSoloGameAt (the newest one known when the
// reading was taken) adds days, so the stored number is too low. With no game
// known at the time, any Solo/Duo game makes it stale. A signed-in poll takes
// a new reading with the newer game, which clears it.
function isStale(account, reading) {
  const newest = newestSoloGameEnd(account);
  if (newest == null) return false;
  return reading.lastSoloGameAt == null || newest > reading.lastSoloGameAt;
}

/**
 * What a card shows about Decay as of `now`, from the Account's Solo/Duo rank
 * (account.cache.solo, from the Riot API) and its reading (account.decay).
 * @returns {null|{kind:'countdown',daysLeft:number}|{kind:'stale',reason?:'expired'}|{kind:'decaying'}}
 *   null below Diamond, or with no reading and Riot's `inactive` flag off.
 *   `stale` with reason 'expired': the countdown ran out and Riot doesn't say
 *   inactive; plain `stale`: a Solo/Duo game was played since the reading.
 */
function decayState(account, now) {
  const solo = account && account.cache && account.cache.solo;
  if (!solo || !isDiamondOrHigher(solo.tier)) return null;
  const reading = account.decay;
  // No reading: Riot's `inactive` flag is the fallback.
  if (!reading) return solo.inactive === true ? { kind: 'decaying' } : null;
  if (isStale(account, reading)) return { kind: 'stale' };
  // Past its last day the countdown says nothing more: Riot's flag decides
  // again, and without it the card asks for a new reading rather than
  // saying "Decay starts today" for ever.
  const left = rawDaysLeft(reading, now);
  if (left < 0) return solo.inactive === true ? { kind: 'decaying' } : { kind: 'stale', reason: 'expired' };
  return { kind: 'countdown', daysLeft: left };
}

/**
 * The reading to store on `account` for a fresh League Client `reading`
 * ({daysUntilDecay, readAt}), or null when the stored one already says the
 * same: same count, read the same local day, after the same newest Solo/Duo
 * game. That keeps the 15s poll from rewriting accounts.json, while a new day
 * still moves readAt on (the countdown is counted from it).
 */
function decayToStore(account, reading) {
  const next = {
    daysUntilDecay: reading.daysUntilDecay,
    readAt: reading.readAt,
    lastSoloGameAt: newestSoloGameEnd(account),
  };
  const prev = account.decay;
  const same = Boolean(prev) &&
    prev.daysUntilDecay === next.daysUntilDecay &&
    prev.lastSoloGameAt === next.lastSoloGameAt &&
    localDaysBetween(prev.readAt, next.readAt) === 0;
  return same ? null : next;
}

// Rebuilds a reading from untrusted input (a backup file): finite numbers
// only, with Days Until Decay 0 or more. Without a usable count and read time
// the Account gets no reading (undefined); an unusable last game is null.
function sanitizeDecay(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (!Number.isFinite(raw.daysUntilDecay) || raw.daysUntilDecay < 0 || !Number.isFinite(raw.readAt)) return undefined;
  return {
    daysUntilDecay: raw.daysUntilDecay,
    readAt: raw.readAt,
    lastSoloGameAt: Number.isFinite(raw.lastSoloGameAt) ? raw.lastSoloGameAt : null,
  };
}

const NOTIFY_DAYS = 3;

/**
 * The Accounts to notify about now: a countdown at NOTIFY_DAYS or fewer, not
 * yet notified this local day. `notifiedOn` (Map of account id -> local day
 * start) is updated for each one returned, so a caller that keeps it gets at
 * most one notification per Account per local day.
 * @returns {{account: object, daysLeft: number}[]}
 */
function takeDecayNotifications(accounts, now, notifiedOn) {
  const today = localMidnight(now);
  const due = [];
  for (const account of accounts || []) {
    const state = decayState(account, now);
    if (!state || state.kind !== 'countdown' || state.daysLeft > NOTIFY_DAYS) continue;
    if (notifiedOn.get(account.id) === today) continue;
    notifiedOn.set(account.id, today);
    due.push({ account, daysLeft: state.daysLeft });
  }
  return due;
}

module.exports = {
  daysLeft,
  decayState,
  decayToStore,
  sanitizeDecay,
  takeDecayNotifications,
};
