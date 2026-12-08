'use strict';

// Decay and Days Until Decay (see GLOSSARY.md). A Diamond+ Account's Solo/Duo
// reading is taken from the League Client while it is signed in (see
// lib/leagueClient/decay.js) and stored as account.decay:
//   { daysUntilDecay, readAt, lastSoloGameAt }
// lastSoloGameAt is the end time of the newest Solo/Duo game known when the
// reading was taken (null when none was known). This module turns that into
// what a card shows, counted down by local day after the Account signs out.
//
// src/renderer/decay.js mirrors decayState() for the cards; keep them in step
// (test/renderer/decay.test.js checks they agree).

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

// Days Until Decay as of `now`: the reading minus the local days since it was
// taken, never below 0.
function daysLeft(reading, now) {
  return Math.max(0, reading.daysUntilDecay - localDaysBetween(reading.readAt, now));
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

// A Solo/Duo game played after the reading adds days, so the stored number is
// too low. A game that ended before readAt was already counted by the League
// Client (it updates the moment a game ends), even if match history only
// caught up with it after the reading was taken.
function isStale(account, reading) {
  const newest = newestSoloGameEnd(account);
  return newest != null && newest > Math.max(reading.readAt, reading.lastSoloGameAt || 0);
}

/**
 * What a card shows about Decay as of `now`, from the Account's Solo/Duo rank
 * (account.cache.solo, from the Riot API) and its reading (account.decay).
 * @returns {null|{kind:'countdown',daysLeft:number}|{kind:'stale'}|{kind:'decaying'}}
 *   null below Diamond, or with no reading and Riot's `inactive` flag off.
 */
function decayState(account, now) {
  const solo = account && account.cache && account.cache.solo;
  if (!solo || !isDiamondOrHigher(solo.tier)) return null;
  // Riot saying the Account is already inactive outranks any countdown: the
  // card must never say "fine" when it isn't.
  if (solo.inactive === true) return { kind: 'decaying' };
  const reading = account.decay;
  if (!reading) return null;
  if (isStale(account, reading)) return { kind: 'stale' };
  return { kind: 'countdown', daysLeft: daysLeft(reading, now) };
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
