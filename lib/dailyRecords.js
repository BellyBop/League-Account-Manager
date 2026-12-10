'use strict';

// Daily Records (see GLOSSARY.md and docs/adr/0001-stats-from-daily-records.md):
// one saved summary per Account per local day,
//   { queues: { [queueKey]: { games, wins, losses, seconds } },
//     rank: { solo, flex, fives },    each { tier, division, lp } or null
//     rankAt?: ms,                     when the refresh that saved `rank` ran
//     gameRanks?: [{ queue, at, tier, division, lp, lpChange, matchId, figures }],
//     rankedGames?: [{ queue, at, matchId, win, figures }] }
// `gameRanks` is the rank after each ranked game the app captured that day
// (from the LP Log), oldest first, for the per-game rank progression chart.
// `rankedGames` is every ranked game Riot's match history has for the day
// (from the Match Cache; remakes left out), oldest first, `at` its end: the
// chart estimates the rank after the games the LP Log missed from these.
// `lpChange` and `matchId` may be null; `figures` is the Game Panel's figures
// from the Match Cache, null until the match was cached (gameFigures).
// `rankAt` places the Saved Rank among the day's games: a game captured after
// the refresh is newer than the Saved Rank. Absent on days saved before it
// was kept.
// kept in dailyRecords.json in userData, apart from accounts.json so the
// account list stays small:
//   { v, records: { [accountId]: { [dayKey]: record } }, fill: { [accountId]: cursor } }
// `fill` belongs to the history fill (lib/historyFill.js). Nothing outside
// this module knows the file's layout.

const fs = require('fs');
const path = require('path');
const { dataDir, readJson, writeJson } = require('./store');
const { queueKeyForQueueId, isKnownTier, isKnownDivision, TIER_ORDER, TODAY_QUEUE_KEYS, dayKeyOf } = require('./rank');
const { MAX_LOG_ENTRIES, lpChangeFor, recordLpDelta } = require('./lpLog');
const { REGIONS } = require('./regions');

const FILE_VERSION = 1;
const recordsPath = () => path.join(dataDir(), 'dailyRecords.json');

// --- Queue keys ----------------------------------------------------------
// Ranked Queues keep the keys the rest of the app uses (solo, flex, fives);
// every other Queue is `q<queueId>`, so the id survives even when no display
// name is known for it yet (the renderer groups those under "Other"). A
// queue id that isn't a usable number at all is 'other'.
function queueKeyForGame(queueId, fivesQueueIds) {
  const ranked = queueKeyForQueueId(queueId, fivesQueueIds);
  if (ranked) return ranked;
  return Number.isInteger(queueId) && queueId >= 0 ? `q${queueId}` : 'other';
}

const QUEUE_KEY_RE = /^(solo|flex|fives|other|q\d{1,6})$/;
function isQueueKey(key) {
  return typeof key === 'string' && QUEUE_KEY_RE.test(key);
}

const emptyTally = () => ({ games: 0, wins: 0, losses: 0, seconds: 0 });

// Adds one game to a day's `queues`. Remakes count in games and time (that
// time was still spent) but not in W/L, matching Riot's ranked W/L.
function foldGame(queues, game, fivesQueueIds) {
  const key = queueKeyForGame(game.queueId, fivesQueueIds);
  const tally = queues[key] || (queues[key] = emptyTally());
  tally.games += 1;
  const sec = game.durationSec;
  if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) tally.seconds += Math.round(sec);
  if (!game.remake) {
    if (game.win) tally.wins += 1;
    else tally.losses += 1;
  }
  return queues;
}

// --- Rank readings -------------------------------------------------------
const APEX_FROM = TIER_ORDER.indexOf('MASTER');

// { tier, division, lp } from a league entry as fetchAccountData returns it
// ({ tier, rank, lp }), or null for no usable reading. Unranked is null,
// never 0: a 0 would draw as a real (Iron IV 0 LP) point on a rank chart.
function rankReading(entry) {
  if (!entry || !isKnownTier(entry.tier)) return null;
  const lp = entry.lp;
  if (typeof lp !== 'number' || !Number.isFinite(lp) || lp < 0) return null;
  const apex = TIER_ORDER.indexOf(entry.tier) >= APEX_FROM;
  if (!apex && !isKnownDivision(entry.rank)) return null;
  return { tier: entry.tier, division: apex ? null : entry.rank, lp: Math.round(lp) };
}

/**
 * A day's record from that day's games and the refresh's league entries.
 * @param {object} opts { games: [{ queueId, win, remake, durationSec }], solo, flex, fives, fivesQueueIds?, at? }
 *   at: when the league entries were read (ms), saved as `rankAt`
 */
function buildDayRecord({ games, solo, flex, fives, fivesQueueIds, at }) {
  const queues = {};
  for (const g of games || []) foldGame(queues, g, fivesQueueIds);
  const record = { queues, rank: { solo: rankReading(solo), flex: rankReading(flex), fives: rankReading(fives) } };
  if (isTime(at)) record.rankAt = at;
  return record;
}

const isTime = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

// --- Rank readings from the LP Log ------------------------------------------
// A day keeps its last refresh's rank, so the games of the first day a rank
// was saved are already inside that first reading and never show as LP
// gained. The LP Log (lib/lpLog.js) keeps each Captured Game's rank before
// and after it: the last game of a day gives that day's closing reading, and
// the first game's "before" gives the day before's. Only games the app
// caught live are in the log, and it keeps only its newest entries, so what
// it gives is saved into the records, where it stays.

function dayBefore(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return dayKeyOf(new Date(y, m - 1, d - 1).getTime());
}

// A logged rank snapshot ({ tier, division, leaguePoints }) as a reading.
const snapshotReading = (s) => (s && typeof s === 'object' ? rankReading({ tier: s.tier, rank: s.division, lp: s.leaguePoints }) : null);

const lpChangeOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

// The LP Log's captured ranked games, oldest first:
//   [{ queue, day, at, before, after, remake, gameId, lpChange }]
// before/after are readings or null; gameId and lpChange may be null.
function capturedGames(lpLog) {
  const out = [];
  for (const e of Array.isArray(lpLog) ? lpLog : []) {
    if (!isPlainObject(e) || !isTime(e.capturedAt)) continue;
    // Entries from before Flex/5s were captured have no queue: Solo/Duo.
    const queue = e.queue || 'solo';
    if (!TODAY_QUEUE_KEYS.includes(queue)) continue;
    out.push({
      queue, day: dayKeyOf(e.capturedAt), at: e.capturedAt,
      before: snapshotReading(e.pre), after: snapshotReading(e.post), remake: e.remake === true,
      gameId: Number.isInteger(e.gameId) && e.gameId > 0 ? e.gameId : null,
      // The change the LP Log's net total counts (across a promotion too, from
      // the ranks before and after), in whole LP as a backup keeps it
      // (sanitizeGameRank). The Today strip relies on the two agreeing.
      lpChange: lpChangeOrNull(lpChangeFor(e)),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

// --- Game figures ------------------------------------------------------------
// The Game Panel's figures for one game:
//   { champion, opponent, win, kills, deaths, assists, cs, vision, teamKills, durationSec, patch }
// checked field by field, or null without a usable champion. One check for
// both sources: the Match Cache and a backup file.
const CHAMPION_RE = /^[A-Za-z0-9]{1,40}$/;
const PATCH_RE = /^\d{1,3}\.\d{1,3}$/;
const MAX_STAT = 100000;
const statOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_STAT ? Math.round(v) : null);

function cleanFigures(s) {
  if (!isPlainObject(s) || typeof s.champion !== 'string' || !CHAMPION_RE.test(s.champion)) return null;
  return {
    champion: s.champion,
    opponent: typeof s.opponent === 'string' && CHAMPION_RE.test(s.opponent) ? s.opponent : null,
    win: s.win === true,
    kills: statOrNull(s.kills), deaths: statOrNull(s.deaths), assists: statOrNull(s.assists),
    cs: statOrNull(s.cs), vision: statOrNull(s.vision), teamKills: statOrNull(s.teamKills),
    durationSec: statOrNull(s.durationSec),
    patch: typeof s.patch === 'string' && PATCH_RE.test(s.patch) ? s.patch : null,
  };
}

// A Match Cache entry's figures (lib/riotApi/matches.js getMatchDetails), or
// null when it isn't cached. An entry cached before those figures were kept
// has no `cs`: null too, so the Game Panel fetches the match instead.
function gameFigures(m) {
  if (!isPlainObject(m) || !('cs' in m)) return null;
  return cleanFigures({ ...m, champion: m.championName, opponent: m.opponentChampion });
}

/**
 * Each Captured Game's rank after it, by day, oldest first. A remake isn't a
 * played game and moves no LP: left out.
 * @param {object} [match] { region, puuid, matchCache } to name each game's
 *   match and copy its figures from the Match Cache
 * @returns {{ [dayKey]: [{ queue, at, tier, division, lp, lpChange, matchId, figures }] }}
 */
function gameRanksFromLpLog(lpLog, { region, puuid, matchCache } = {}) {
  // A match id starts with the Region's Riot routing id, e.g. OC1_123.
  const matchIdPrefix = REGIONS[region] ? REGIONS[region].platform.toUpperCase() : null;
  const out = {};
  for (const g of capturedGames(lpLog)) {
    if (g.remake || !g.after) continue;
    const matchId = matchIdPrefix && g.gameId ? `${matchIdPrefix}_${g.gameId}` : null;
    const cached = matchId && puuid && isPlainObject(matchCache) ? matchCache[`${matchId}:${puuid}`] : null;
    (out[g.day] || (out[g.day] = [])).push({ queue: g.queue, at: g.at, ...g.after, lpChange: g.lpChange, matchId, figures: gameFigures(cached) });
  }
  return out;
}

// Two entries are the same game: a Captured Game by Queue and capture time,
// a ranked game from match history by its match.
const sameGameRank = (a, b) => a.queue === b.queue && a.at === b.at;
const sameRankedGame = (a, b) => a.matchId === b.matchId;

// `ours` with every game of `theirs` it doesn't have (`sameGame` says which
// are the same), oldest first; a game both have takes theirs' match figures
// when ours has none yet. `added` counts what changed.
function unionGames(ours, theirs, sameGame) {
  const out = Array.isArray(ours) ? ours.slice() : [];
  let added = 0;
  for (const g of theirs || []) {
    const i = out.findIndex((o) => sameGame(o, g));
    if (i === -1) { out.push(g); added += 1; } else if (!out[i].figures && g.figures) { out[i] = { ...out[i], figures: g.figures }; added += 1; }
  }
  return { list: out.sort((a, b) => a.at - b.at), added };
}

/**
 * One Account's ranked games in the Match Cache, by day, oldest first.
 * Remakes move no LP: left out.
 * @param {object} matchCache lib/matchCache's, keyed `${matchId}:${puuid}`
 * @returns {{ [dayKey]: [{ queue, at, matchId, win, figures }] }}
 */
function rankedGamesFromMatchCache(matchCache, puuid, fivesQueueIds = []) {
  const out = {};
  if (!puuid || !isPlainObject(matchCache)) return out;
  const suffix = `:${puuid}`;
  for (const [key, m] of Object.entries(matchCache)) {
    if (!key.endsWith(suffix) || !isPlainObject(m) || m.remake || !isTime(m.gameEndTimestamp)) continue;
    const queue = queueKeyForQueueId(m.queueId, fivesQueueIds);
    const matchId = key.slice(0, -suffix.length);
    if (!queue || !MATCH_ID_RE.test(matchId)) continue;
    const day = dayKeyOf(m.gameEndTimestamp);
    (out[day] || (out[day] = [])).push({ queue, at: m.gameEndTimestamp, matchId, win: m.win === true, figures: gameFigures(m) });
  }
  for (const list of Object.values(out)) list.sort((a, b) => a.at - b.at);
  return out;
}

/**
 * Rank readings the LP Log gives, by day and ranked Queue.
 * @param {Array} lpLog an Account's lpLog
 * @returns {{ [dayKey]: { solo?, flex?, fives? } }}
 */
function ranksFromLpLog(lpLog) {
  const entries = capturedGames(lpLog);
  // A full log has dropped older entries: its oldest day may have lost its
  // first games, so that day's earliest kept "before" is a mid-day rank.
  const trimmedDay = entries.length && (Array.isArray(lpLog) ? lpLog.length : 0) >= MAX_LOG_ENTRIES ? entries[0].day : null;
  const closes = {}; // queue -> day -> reading after the day's last game
  const opens = {}; // queue -> day -> reading before the day's first game, or null
  for (const { queue, day, before, after } of entries) {
    if (after) (closes[queue] || (closes[queue] = {}))[day] = after;
    // Only the day's first game says where the day began: when it has no
    // usable "before" (a placement game), a later game's would be mid-day.
    const queueOpens = opens[queue] || (opens[queue] = {});
    if (!(day in queueOpens)) queueOpens[day] = day === trimmedDay ? null : before;
  }
  const out = {};
  const put = (day, queue, reading) => { (out[day] || (out[day] = {}))[queue] = reading; };
  for (const queue of TODAY_QUEUE_KEYS) {
    const queueCloses = closes[queue] || {};
    for (const [day, reading] of Object.entries(queueCloses)) put(day, queue, reading);
    for (const [day, reading] of Object.entries(opens[queue] || {})) {
      const prev = dayBefore(day);
      if (reading && !queueCloses[prev]) put(prev, queue, reading);
    }
  }
  return out;
}

// --- The file --------------------------------------------------------------
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function emptyDoc() {
  return { v: FILE_VERSION, records: {}, fill: {} };
}

// The whole file, or an empty one when it is missing or unreadable.
function readDailyRecords() {
  const doc = readJson(recordsPath(), null);
  if (!isPlainObject(doc)) return emptyDoc();
  return {
    v: FILE_VERSION,
    records: isPlainObject(doc.records) ? doc.records : {},
    fill: isPlainObject(doc.fill) ? doc.fill : {},
  };
}

// Read-modify-write in one synchronous step, so the refresh and the history
// fill can't undo each other's changes (same rule as updateStoredAccount in
// lib/store.js). `mutate` changes the doc in place; its return value is
// passed back.
function updateDailyRecords(mutate) {
  const doc = readDailyRecords();
  const result = mutate(doc);
  writeJson(recordsPath(), doc);
  return result;
}

// Overwrites one Account's record for one day: the last refresh of a day is
// what's kept for it. The day's `gameRanks` and `rankedGames` (from the LP
// log and the Match Cache, which a refresh doesn't write) are kept. Returns
// the record as saved.
function writeDayRecord(accountId, dayKey, record) {
  return updateDailyRecords((doc) => {
    const days = isPlainObject(doc.records[accountId]) ? doc.records[accountId] : (doc.records[accountId] = {});
    const prev = isPlainObject(days[dayKey]) ? days[dayKey] : {};
    const next = { ...record };
    for (const key of ['gameRanks', 'rankedGames']) {
      if (!next[key] && Array.isArray(prev[key]) && prev[key].length) next[key] = prev[key];
    }
    days[dayKey] = next;
    return next;
  });
}

/**
 * Saves what each Account's LP Log and the Match Cache give into its Daily
 * Records: rank readings (ranksFromLpLog) for days and Queues that have
 * none, since a reading saved by a refresh is never replaced; each captured
 * game's rank (gameRanksFromLpLog); and each ranked game in match history
 * (rankedGamesFromMatchCache), so the chart can estimate the games the LP
 * log missed. Both lists only grow. Nothing is written when nothing changes.
 * @param {Array<{ id, lpLog, region, cache }>} accounts
 * @param {object} [matchCache] lib/matchCache's
 * @param {number[]} [fivesQueueIds] learned Ranked 5s queue ids
 * @returns {{ [accountId]: { [dayKey]: record } }} the days that changed
 */
function fillFromLpLogAndMatchCache(accounts, matchCache = {}, fivesQueueIds = []) {
  const found = [];
  for (const a of accounts || []) {
    if (!a || typeof a.id !== 'string' || !a.id) continue;
    const ranks = ranksFromLpLog(a.lpLog);
    const puuid = a.cache && typeof a.cache.puuid === 'string' ? a.cache.puuid : null;
    const games = gameRanksFromLpLog(a.lpLog, { region: a.region, puuid, matchCache });
    const ranked = rankedGamesFromMatchCache(matchCache, puuid, fivesQueueIds);
    if (Object.keys(ranks).length || Object.keys(games).length || Object.keys(ranked).length) found.push([a.id, ranks, games, ranked]);
  }
  if (!found.length) return {};
  const fill = (doc) => {
    const changed = {};
    for (const [id, ranks, games, ranked] of found) {
      const days = isPlainObject(doc.records[id]) ? doc.records[id] : null;
      for (const day of new Set([...Object.keys(ranks), ...Object.keys(games), ...Object.keys(ranked)])) {
        const rec = days && isPlainObject(days[day]) ? days[day] : null;
        const rank = rec && isPlainObject(rec.rank) ? rec.rank : {};
        const readings = ranks[day] || {};
        const missing = Object.keys(readings).filter((q) => !rank[q]);
        const savedGameRanks = rec && Array.isArray(rec.gameRanks) ? rec.gameRanks : [];
        const { list: gameRanks, added } = unionGames(savedGameRanks, games[day], sameGameRank);
        const savedRanked = rec && Array.isArray(rec.rankedGames) ? rec.rankedGames : [];
        const { list: rankedGames, added: addedRanked } = unionGames(savedRanked, ranked[day], sameRankedGame);
        if (!missing.length && !added && !addedRanked) continue;
        // Everything the day already holds (rankAt and the rest) is kept.
        const next = {
          ...(rec || {}),
          queues: rec && isPlainObject(rec.queues) ? rec.queues : {},
          rank: { solo: rank.solo || null, flex: rank.flex || null, fives: rank.fives || null },
        };
        if (gameRanks.length) next.gameRanks = gameRanks;
        if (rankedGames.length) next.rankedGames = rankedGames;
        for (const q of missing) next.rank[q] = readings[q];
        if (!isPlainObject(doc.records[id])) doc.records[id] = {};
        doc.records[id][day] = next;
        (changed[id] || (changed[id] = {}))[day] = next;
      }
    }
    return changed;
  };
  // Look before writing: on most refreshes there's nothing new.
  if (!Object.keys(fill(readDailyRecords())).length) return {};
  return updateDailyRecords(fill);
}

/**
 * A ranked game the app just saw end (a Captured Game): appended to the
 * Account's LP Log, and folded into that day's Daily Record at once (its
 * rank after the game, and the day's rank where none was saved), so the Rank
 * chart and the Today strip have it before the next refresh. The caller
 * saves the Account.
 * @param {object} account the stored Account, changed in place
 * @param {object} delta computeRankedLpDelta's result (lib/leagueClient/gameflow.js)
 * @returns {{ [dayKey]: record }} the days whose records changed
 */
function recordCapturedGame(account, delta, matchCache = {}, fivesQueueIds = []) {
  recordLpDelta(account, delta);
  return fillFromLpLogAndMatchCache([account], matchCache, fivesQueueIds)[account.id] || {};
}

// Drops the records and fill cursor of every Account not in `existingIds`.
// Run on start-up, when the delete-undo window (in memory only, see
// ipc/accountsIpc.js) can no longer bring a deleted Account back. An empty
// list is ignored: it can mean accounts.json was unreadable, and rank
// history can't be fetched again.
function pruneDeletedAccounts(existingIds) {
  const keep = new Set(existingIds || []);
  if (keep.size === 0 || !fs.existsSync(recordsPath())) return;
  updateDailyRecords((doc) => {
    for (const id of Object.keys(doc.records)) if (!keep.has(id)) delete doc.records[id];
    for (const id of Object.keys(doc.fill)) if (!keep.has(id)) delete doc.fill[id];
  });
}

// --- Backups ---------------------------------------------------------------
// A backup file is untrusted input (see normalizeRestoredAccounts in
// lib/backup.js): every field is rebuilt here, and anything malformed is
// dropped rather than repaired.
const DAY_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MAX_ID_LENGTH = 64;
const MAX_QUEUES_PER_DAY = 40;
const MAX_GAMES_PER_DAY = 500;
const MAX_SECONDS_PER_DAY = 2 * 24 * 60 * 60; // a day's games can end past midnight
const MAX_LP = 10000;

const isCount = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;

function sanitizeTally(t) {
  if (!isPlainObject(t)) return null;
  const { games, wins, losses, seconds } = t;
  if (!isCount(games, MAX_GAMES_PER_DAY) || !isCount(wins, games) || !isCount(losses, games - wins)) return null;
  if (!isCount(seconds, MAX_SECONDS_PER_DAY)) return null;
  return { games, wins, losses, seconds };
}

// A stored rank reading ({ tier, division, lp }) checked field by field.
function sanitizeRankReading(r) {
  if (!isPlainObject(r) || !isKnownTier(r.tier) || !isCount(r.lp, MAX_LP)) return null;
  const apex = TIER_ORDER.indexOf(r.tier) >= APEX_FROM;
  if (!apex && !isKnownDivision(r.division)) return null;
  return { tier: r.tier, division: apex ? null : r.division, lp: r.lp };
}

const MATCH_ID_RE = /^[A-Z0-9]{2,6}_\d{1,20}$/;

// One stored gameRanks entry checked field by field, or null.
function sanitizeGameRank(g) {
  if (!isPlainObject(g) || !TODAY_QUEUE_KEYS.includes(g.queue)) return null;
  if (!isTime(g.at)) return null;
  const reading = sanitizeRankReading(g);
  if (!reading) return null;
  const lpChange = Number.isInteger(g.lpChange) && Math.abs(g.lpChange) <= MAX_LP ? g.lpChange : null;
  const matchId = typeof g.matchId === 'string' && MATCH_ID_RE.test(g.matchId) ? g.matchId : null;
  return { queue: g.queue, at: g.at, ...reading, lpChange, matchId, figures: cleanFigures(g.figures) };
}

// One stored rankedGames entry checked field by field, or null.
function sanitizeRankedGame(g) {
  if (!isPlainObject(g) || !TODAY_QUEUE_KEYS.includes(g.queue) || !isTime(g.at)) return null;
  if (typeof g.matchId !== 'string' || !MATCH_ID_RE.test(g.matchId)) return null;
  return { queue: g.queue, at: g.at, matchId: g.matchId, win: g.win === true, figures: cleanFigures(g.figures) };
}

// A day's record, or null when nothing in it is usable.
function sanitizeDayRecord(rec) {
  if (!isPlainObject(rec)) return null;
  const queues = {};
  if (isPlainObject(rec.queues)) {
    for (const [key, tally] of Object.entries(rec.queues).slice(0, MAX_QUEUES_PER_DAY)) {
      const clean = isQueueKey(key) ? sanitizeTally(tally) : null;
      if (clean) queues[key] = clean;
    }
  }
  const rank = isPlainObject(rec.rank) ? rec.rank : {};
  const out = { queues, rank: { solo: sanitizeRankReading(rank.solo), flex: sanitizeRankReading(rank.flex), fives: sanitizeRankReading(rank.fives) } };
  if (isTime(rec.rankAt)) out.rankAt = rec.rankAt;
  const gameRanks = (Array.isArray(rec.gameRanks) ? rec.gameRanks.slice(0, MAX_GAMES_PER_DAY) : []).map(sanitizeGameRank).filter(Boolean);
  if (gameRanks.length) out.gameRanks = unionGames([], gameRanks, sameGameRank).list;
  const rankedGames = (Array.isArray(rec.rankedGames) ? rec.rankedGames.slice(0, MAX_GAMES_PER_DAY) : []).map(sanitizeRankedGame).filter(Boolean);
  if (rankedGames.length) out.rankedGames = unionGames([], rankedGames, sameRankedGame).list;
  const empty = !Object.keys(queues).length && !out.rank.solo && !out.rank.flex && !out.rank.fives && !gameRanks.length && !rankedGames.length;
  return empty ? null : out;
}

// { [accountId]: { [dayKey]: record } } with every bad key or value dropped.
function sanitizeRecords(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [id, days] of Object.entries(raw)) {
    if (!id || id.length > MAX_ID_LENGTH || !isPlainObject(days)) continue;
    const clean = {};
    for (const [day, rec] of Object.entries(days)) {
      if (!DAY_KEY_RE.test(day)) continue;
      const r = sanitizeDayRecord(rec);
      if (r) clean[day] = r;
    }
    if (Object.keys(clean).length) out[id] = clean;
  }
  return out;
}

// Games in a day's queues.
function gamesIn(queues) {
  if (!isPlainObject(queues)) return 0;
  return Object.values(queues).reduce((sum, q) => sum + (isPlainObject(q) && Number.isFinite(q.games) ? q.games : 0), 0);
}

// One day, ours and the backup's: whichever side has more games (ours on a
// tie), since a partial day (a capped refresh) is never more right than a
// fuller one; and per ranked Queue our rank unless ours is null. Rank history
// can't be fetched again, so a backup never replaces a reading with null.
function mergeDay(local, incoming) {
  if (!isPlainObject(local)) return incoming;
  const localQueues = isPlainObject(local.queues) ? local.queues : {};
  const localRank = isPlainObject(local.rank) ? local.rank : {};
  const merged = {
    queues: gamesIn(incoming.queues) > gamesIn(localQueues) ? incoming.queues : localQueues,
    rank: {
      solo: localRank.solo || incoming.rank.solo,
      flex: localRank.flex || incoming.rank.flex,
      fives: localRank.fives || incoming.rank.fives || null,
    },
  };
  // The time goes with the side whose rank is kept: ours when we have any.
  const rankAt = localRank.solo || localRank.flex || localRank.fives ? local.rankAt : incoming.rankAt;
  if (isTime(rankAt)) merged.rankAt = rankAt;
  // Captured games, like rank, can't be fetched again: keep both sides'.
  const gameRanks = unionGames(Array.isArray(local.gameRanks) ? local.gameRanks : [], incoming.gameRanks, sameGameRank).list;
  if (gameRanks.length) merged.gameRanks = gameRanks;
  const rankedGames = unionGames(Array.isArray(local.rankedGames) ? local.rankedGames : [], incoming.rankedGames, sameRankedGame).list;
  if (rankedGames.length) merged.rankedGames = rankedGames;
  return merged;
}

function mergeDays(target, days) {
  for (const [day, rec] of Object.entries(days)) target[day] = mergeDay(target[day], rec);
}

/**
 * Merges restored records into dailyRecords.json and restarts the fill.
 * @param {object} incoming  raw records from a backup file, keyed by the
 *   backup's Account ids
 * @param {Map<string,string>} backupIdToRestoredId  where each backup id's
 *   Account ended up after the restore (absent: drop its records)
 * @param {Map<string,string>} localIdToRestoredId  this PC's Accounts that
 *   are the same Account as a restored one under another id: their records
 *   are copied over (kept under the old id too, for an Undo of the restore)
 */
function restoreDailyRecords(incoming, backupIdToRestoredId, localIdToRestoredId) {
  const clean = sanitizeRecords(incoming);
  updateDailyRecords((doc) => {
    for (const [localId, restoredId] of localIdToRestoredId) {
      const days = doc.records[localId];
      if (localId === restoredId || !isPlainObject(days)) continue;
      const target = isPlainObject(doc.records[restoredId]) ? doc.records[restoredId] : (doc.records[restoredId] = {});
      mergeDays(target, days);
    }
    for (const [backupId, days] of Object.entries(clean)) {
      const restoredId = backupIdToRestoredId.get(backupId);
      if (!restoredId) continue;
      const target = isPlainObject(doc.records[restoredId]) ? doc.records[restoredId] : (doc.records[restoredId] = {});
      mergeDays(target, days);
    }
    // Cursors aren't backed up: the fill starts again, and a day it already
    // has is rebuilt from match history where Riot still has it.
    doc.fill = {};
  });
}

module.exports = {
  sanitizeRecords,
  restoreDailyRecords,
  FILE_VERSION,
  recordsPath,
  isPlainObject,
  readDailyRecords,
  updateDailyRecords,
  writeDayRecord,
  recordCapturedGame,
  fillFromLpLogAndMatchCache,
  rankedGamesFromMatchCache,
  ranksFromLpLog,
  gameRanksFromLpLog,
  pruneDeletedAccounts,
  queueKeyForGame,
  isQueueKey,
  foldGame,
  rankReading,
  buildDayRecord,
};
