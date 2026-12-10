'use strict';

// Ranks a solo/flex entry onto a single comparable number so goal progress
// can diff two snapshots even across division/tier changes. Not exact promo
// math — good enough for a progress bar.
const TIER_ORDER = [
  'IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD',
  'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER',
];
const DIVISION_ORDER = { IV: 0, III: 1, II: 2, I: 3 };
const RANKED_SOLO_QUEUE_ID = 420;
const RANKED_FLEX_QUEUE_ID = 440;

// The ranked queues the per-card "Today" tabs track. Ranked 5s (the 2026
// weekend premade queue) has no queue ID in Riot's published queues.json, so
// it isn't hardcoded: its LCU queueType is whatever ranked queue isn't Solo,
// Flex or TFT (see queueKeyForQueueType), and its match-v5 queueId is learned
// from the first captured 5s game (see lib/todayMatches.js).
const TODAY_QUEUE_KEYS = ['solo', 'flex', 'fives'];

// Ranked queue types that are definitely NOT Ranked 5s: TFT (all of its
// ladders), Twisted Treeline / 3v3, Arena ("CHERRY"), and the LCU's "NONE"
// placeholder. Anything else the client or league-v4 reports as ranked, that
// isn't Solo or Flex, is taken to be 5s.
const NOT_FIVES_QUEUE_TYPE = /TFT|TT$|3x3|CHERRY|ARENA|^NONE$/i;

function queueKeyForQueueType(queueType) {
  if (typeof queueType !== 'string' || !queueType) return null;
  const upper = queueType.toUpperCase();
  if (upper === 'RANKED_SOLO_5X5') return 'solo';
  if (upper === 'RANKED_FLEX_SR') return 'flex';
  if (NOT_FIVES_QUEUE_TYPE.test(queueType)) return null;
  return 'fives';
}

// match-v5 queue IDs Riot publishes for other modes (queues.json: normals,
// ARAM, Quickplay/Swiftplay, Clash, URF and other rotating modes, co-op vs
// AI, Arena, TFT, customs). None of them can be Ranked 5s, so the learning
// step in lib/todayMatches.js refuses them even if a capture is mislabelled.
const NOT_FIVES_QUEUE_IDS = new Set([
  0, 400, 420, 430, 440, 450, 480, 490, 700, 720, 830, 840, 850, 870, 880, 890,
  900, 1010, 1020, 1090, 1100, 1130, 1160, 1300, 1400, 1700, 1710, 1810, 1820,
  1830, 1840, 1900, 2000, 2010, 2020,
]);

function canBeFivesQueueId(queueId) {
  return Number.isInteger(queueId) && queueId > 0 && !NOT_FIVES_QUEUE_IDS.has(queueId);
}

function queueKeyForQueueId(queueId, fivesQueueIds) {
  if (queueId === RANKED_SOLO_QUEUE_ID) return 'solo';
  if (queueId === RANKED_FLEX_QUEUE_ID) return 'flex';
  if (Array.isArray(fivesQueueIds) && fivesQueueIds.includes(queueId) && canBeFivesQueueId(queueId)) return 'fives';
  return null;
}

// The renderer's copy is rankPoints in src/renderer/charts.js; the two must
// agree (test/rankScale.parity.test.js). A reading below Master with no known
// division, or no numeric LP, has no place on the scale.
function rankValue(rank) {
  if (!rank || typeof rank.lp !== 'number' || !Number.isFinite(rank.lp)) return null;
  const tierIdx = TIER_ORDER.indexOf(rank.tier);
  if (tierIdx === -1) return null;
  if (tierIdx >= TIER_ORDER.indexOf('MASTER')) return tierIdx * 400 + rank.lp;
  if (!isKnownDivision(rank.rank)) return null;
  return tierIdx * 400 + DIVISION_ORDER[rank.rank] * 100 + rank.lp;
}

// Day keys are local dates ("2026-03-05"). The renderer's copies are
// localDayKey and dayDate in src/renderer/dailyData.js (kept in step by
// test/rankScale.parity.test.js).
function dayKeyOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Local midnight at the start of a day key, in ms.
function midnightOf(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

function todayKey() {
  return dayKeyOf(Date.now());
}

function isFromToday(timestampMs, todayDateString) {
  return Boolean(timestampMs) && new Date(timestampMs).toDateString() === todayDateString;
}

function isKnownTier(tier) {
  return TIER_ORDER.includes(tier);
}

// Diamond or higher: the tiers that Decay applies to (see GLOSSARY.md).
function isDiamondOrHigher(tier) {
  return TIER_ORDER.indexOf(tier) >= TIER_ORDER.indexOf('DIAMOND');
}

function isKnownDivision(division) {
  return Object.prototype.hasOwnProperty.call(DIVISION_ORDER, division);
}

module.exports = {
  TIER_ORDER,
  isKnownTier,
  isDiamondOrHigher,
  isKnownDivision,
  RANKED_SOLO_QUEUE_ID,
  RANKED_FLEX_QUEUE_ID,
  TODAY_QUEUE_KEYS,
  queueKeyForQueueType,
  queueKeyForQueueId,
  canBeFivesQueueId,
  rankValue,
  dayKeyOf,
  midnightOf,
  todayKey,
  isFromToday,
};
