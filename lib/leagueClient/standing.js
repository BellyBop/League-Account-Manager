'use strict';

const { readRiotClientLockfile } = require('../riotClient');
const { lcuTry, pickNumber } = require('./connection');

// --- Account standing: honor level + suspensions / chat restrictions -------
// Neither is in Riot's public web API. Honor comes from the LCU's honor
// profile (confirmed live: /lol-honor-v2/v1/profile ->
// {honorLevel, checkpoint, rewardsLocked}). Penalties come from the signed-in
// RSO userinfo's `ban.restrictions` list (confirmed live: an unpenalised
// account reads `"ban":{"restrictions":[]}`). The LCU serves that userinfo as
// a JWT ({userInfo:"<jwt>"}); the Riot Client's own local API serves it as
// plain JSON — and the Riot Client is the one that still works for a
// suspended account that League itself won't let in, so it's the fallback.
const STANDING_TTL_MS = 60 * 1000;
let standingCache = { key: null, at: 0, value: null };

function decodeJwtPayload(token) {
  const parts = String(token).split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch (e) {
    return null;
  }
}

// Accepts any of the shapes userinfo comes back in: plain object, a JWT
// string, or {userInfo: <jwt or JSON string>}.
function parseUserInfo(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return parseUserInfo(JSON.parse(raw));
    } catch (e) {
      return decodeJwtPayload(raw);
    }
  }
  if (typeof raw === 'object') {
    if (raw.userInfo) return parseUserInfo(raw.userInfo);
    return raw;
  }
  return null;
}

function firstNumber(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

function classifyRestriction(type) {
  const t = String(type || '').toUpperCase();
  if (t.includes('PERMA')) return 'permaban';
  if (/CHAT|TEXT|VOICE|COMM/.test(t)) return 'chat';
  if (/QUEUE|LOCKOUT|RANKED|LEAVER|MATCHMAKING|LOW_PRIORITY/.test(t)) return 'queue';
  if (/BAN|SUSPEN|TIME/.test(t)) return 'suspension';
  return 'other';
}

// Penalties scoped to a different Riot game (Valorant, LoR, ...) aren't this
// account's League standing. Unscoped / riot-wide / lol ones are.
function restrictionAppliesToLeague(scope) {
  if (!scope) return true;
  return /lol|league|tft|riot/i.test(String(scope));
}

function normalizeRestrictions(userInfo, now = Date.now()) {
  const list = userInfo && userInfo.ban && Array.isArray(userInfo.ban.restrictions) ? userInfo.ban.restrictions : [];
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    if (!restrictionAppliesToLeague(r.scope)) continue;
    // Riot's internal bookkeeping entries (seen live alongside a real ban:
    // REPUTATION_LIMIT, REPUTATION_LOCK_DARK_LAUNCH) — not penalties the
    // client ever shows the player, so not worth a warning.
    if (/^REPUTATION_/i.test(String(r.type || ''))) continue;
    const dat = (r.dat && typeof r.dat === 'object') ? r.dat : {};
    let expiresAt = firstNumber(dat, ['expirationMillis', 'expirationTime', 'expiresAt', 'expiry'])
      ?? firstNumber(r, ['expirationMillis', 'expiresAt', 'exp']);
    // `exp`-style fields are sometimes epoch seconds rather than ms.
    if (expiresAt != null && expiresAt > 0 && expiresAt < 1e12) expiresAt *= 1000;
    if (expiresAt != null && expiresAt <= 0) expiresAt = null;
    if (expiresAt != null && expiresAt <= now) continue; // already over
    const gameData = (dat.gameData && typeof dat.gameData === 'object') ? dat.gameData : {};
    const gamesRemaining = firstNumber(dat, ['gamesRemaining', 'remainingGames', 'restrictedGamesRemaining'])
      ?? firstNumber(gameData, ['gamesRemaining', 'remainingGames', 'restrictedChatGamesRemaining', 'punishedGamesRemaining']);
    const kind = classifyRestriction(r.type);
    out.push({
      kind,
      type: typeof r.type === 'string' ? r.type : '',
      reason: typeof r.reason === 'string' ? r.reason : '',
      expiresAt,
      gamesRemaining,
    });
  }
  return out;
}

async function fetchUserInfo(lockfile) {
  if (lockfile) {
    const lcu = await lcuTry(lockfile, '/lol-rso-auth/v1/authorization/userinfo');
    const parsed = parseUserInfo(lcu);
    if (parsed && parsed.ban) return parsed;
  }
  const rc = readRiotClientLockfile();
  if (rc) {
    const viaRc = await lcuTry(rc, '/rso-auth/v1/authorization/userinfo');
    const parsed = parseUserInfo(viaRc);
    if (parsed && parsed.ban) return parsed;
  }
  return null;
}

/**
 * Honor + active penalties for whoever's signed in. `lockfile` is the LCU's
 * (null when League isn't open — then only the Riot Client is asked, and
 * there's no honor). `expectedPuuid`, when given, guards against the Riot
 * Client and League briefly disagreeing on who's signed in mid-switch.
 * @returns {Promise<null|{puuid, honorLevel, honorCheckpoint, rewardsLocked, restrictions, restrictionsKnown, fetchedAt}>}
 */
async function getAccountStanding(lockfile, expectedPuuid, force) {
  const key = `${lockfile ? 'lcu' : 'rc'}:${expectedPuuid || ''}`;
  const now = Date.now();
  if (!force && standingCache.key === key && now - standingCache.at < STANDING_TTL_MS) return standingCache.value;

  let honorLevel = null;
  let honorCheckpoint = null;
  let rewardsLocked = null;
  if (lockfile) {
    const honor = await lcuTry(lockfile, '/lol-honor-v2/v1/profile');
    if (honor && typeof honor === 'object') {
      honorLevel = pickNumber(honor.honorLevel);
      honorCheckpoint = pickNumber(honor.checkpoint);
      rewardsLocked = typeof honor.rewardsLocked === 'boolean' ? honor.rewardsLocked : null;
    }
  }

  const userInfo = await fetchUserInfo(lockfile);
  let puuid = (userInfo && typeof userInfo.sub === 'string') ? userInfo.sub : null;
  let restrictions = null;
  if (userInfo && (!expectedPuuid || !puuid || puuid === expectedPuuid)) {
    restrictions = normalizeRestrictions(userInfo, now);
  }
  if (!puuid) puuid = expectedPuuid || null;

  // The puuid here is the client's raw one, which never equals the
  // per-API-key puuid a card caches from Riot's web API — so cards are matched
  // by Riot ID. On League's ban screen there's no summoner to take it from, so
  // get it from the userinfo's `acct` (or the Riot Client's active alias).
  let riotId = null;
  const acct = userInfo && userInfo.acct;
  if (acct && acct.game_name && acct.tag_line) riotId = `${acct.game_name}#${acct.tag_line}`;
  if (!riotId) {
    const rc = readRiotClientLockfile();
    const alias = rc ? await lcuTry(rc, '/player-account/aliases/v1/active') : null;
    if (alias && alias.game_name && alias.tag_line) riotId = `${alias.game_name}#${alias.tag_line}`;
  }

  const value = (honorLevel == null && restrictions == null) || !puuid
    ? null
    : {
        puuid,
        riotId,
        honorLevel,
        honorCheckpoint,
        rewardsLocked,
        restrictions: restrictions || [],
        restrictionsKnown: restrictions != null,
        fetchedAt: now,
      };
  standingCache = { key, at: now, value };
  return value;
}

module.exports = { getAccountStanding, normalizeRestrictions, parseUserInfo };
