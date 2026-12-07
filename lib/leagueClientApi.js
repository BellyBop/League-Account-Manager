'use strict';

// Talks to the local League Client (the "LCU" API) to find out which account
// is currently signed in on this PC. This is local-machine state that Riot's
// public web API has no way to expose — unlike everything else in this app,
// it only works while the Riot/League Client is actually running here, and
// it needs no API key at all (it's a purely local connection).
//
// While running, League writes a "lockfile" into its install directory
// containing the local API's port and a one-time password, regenerated each
// launch: `LeagueClient:<pid>:<port>:<password>:<protocol>`.

const fs = require('fs');
const path = require('path');
const { readInstallManifest, localApiRequest, readRiotClientLockfile } = require('./riotClient');
const { rankValue, queueKeyForQueueType } = require('./rank');
const { REGIONS, isKnownRegion } = require('./regions');

function findLockfilePath() {
  const manifest = readInstallManifest();
  const leagueDir = manifest && manifest.associated_client && Object.keys(manifest.associated_client)[0];
  return leagueDir ? path.join(leagueDir, 'lockfile') : null;
}

function readLockfile() {
  const lockfilePath = findLockfilePath();
  if (!lockfilePath) return null;
  try {
    const contents = fs.readFileSync(lockfilePath, 'utf8');
    const [, , port, password, protocol] = contents.trim().split(':');
    if (!port || !password) return null;
    return { port, password, protocol: protocol || 'https' };
  } catch (e) {
    return null; // no lockfile — the client isn't running
  }
}

async function lcuGet(lockfile, endpoint) {
  const { status, body } = await localApiRequest(lockfile, 'GET', endpoint);
  if (status < 200 || status >= 300) throw new Error(`LCU ${status}`);
  return JSON.parse(body);
}

function pickNumber(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
  }
  return null;
}

// Same as lcuGet but never throws and logs the raw status + a snippet of the
// body — the wallet/champions LCU endpoints have moved around between client
// versions, so when one doesn't return what we expect the `[lcu]` lines in the
// terminal (npm start) are what tell us which path this client actually uses.
async function lcuTry(lockfile, endpoint) {
  try {
    const { status, body } = await localApiRequest(lockfile, 'GET', endpoint);
    if (status < 200 || status >= 300) {
      console.log(`[lcu] GET ${endpoint} -> ${status} ${String(body).slice(0, 200)}`);
      return null;
    }
    return JSON.parse(body);
  } catch (e) {
    console.log(`[lcu] GET ${endpoint} -> error ${e.message}`);
    return null;
  }
}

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
  const pickList = (n, p) => (Array.isArray(n) && n.length ? n : p);
  return {
    blueEssence: pick(next.blueEssence, prev.blueEssence),
    riotPoints: pick(next.riotPoints, prev.riotPoints),
    ownedChampionIds: pickList(next.ownedChampionIds, prev.ownedChampionIds),
    ownedSkins: pickList(next.ownedSkins, prev.ownedSkins),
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

  // When we already have the champion/skin lists cached and are only chasing a
  // late-arriving wallet, skip re-pulling the big champion + 2500-entry skin
  // responses every poll.
  if (walletOnly) {
    console.log(`[lcu] fetchInventory result (wallet only): BE=${blueEssence} RP=${riotPoints}`);
    if (blueEssence == null && riotPoints == null) return null;
    return { blueEssence, riotPoints, ownedChampionIds: null, ownedSkins: null, fetchedAt: Date.now() };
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
  if (blueEssence == null && riotPoints == null && ownedChampionIds == null && ownedSkins == null) return null;
  return { blueEssence, riotPoints, ownedChampionIds, ownedSkins, fetchedAt: Date.now() };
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

const LEAGUE_CLOSE_POLL_MS = 500;
const LEAGUE_CLOSE_TIMEOUT_MS = 6000;

// Closes League gracefully via its own official shutdown endpoint
// (process-control/v1/process/quit) rather than killing the process, then
// waits for its lockfile to actually disappear — the quit call returns as
// soon as it's accepted, not once League has finished tearing down. Used by
// riotclient:signOut: Riot Client's own local API refuses to end a session
// while League (or another Riot game) is still running (confirmed live:
// error "sign_out_failed_other_games_running"), so this has to happen and
// fully finish first.
async function closeLeagueClient() {
  const lockfile = readLockfile();
  if (!lockfile) return { ok: true }; // not running — nothing to close

  let quit;
  try {
    quit = await localApiRequest(lockfile, 'POST', '/process-control/v1/process/quit');
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
  if (quit.status !== 204) return { ok: false, error: `Unexpected response (${quit.status})` };

  const start = Date.now();
  while (readLockfile() && Date.now() - start < LEAGUE_CLOSE_TIMEOUT_MS) {
    await new Promise((resolve) => setTimeout(resolve, LEAGUE_CLOSE_POLL_MS));
  }
  return readLockfile() ? { ok: false, error: 'League Client did not finish closing in time' } : { ok: true };
}

// Tracks gameflow-phase across polls so callers can detect two things:
// "a game just started" (the moment to snapshot pre-game ranked stats —
// see preGameRankedSnapshot below) and "a game that was in progress just
// ended" (used both to trigger one automatic refresh of the active
// account's card, and to trigger the post-game stats capture below).
// Deliberately NOT keyed on a literal "EndOfGame" phase string — a real
// captured phase trace showed this client version going straight from
// InProgress to "PreEndOfGame" to "Lobby" at a 15s poll interval, without
// ever landing exactly on "EndOfGame". Watching for that name specifically
// meant the capture silently never fired. Leaving InProgress is the one
// transition confirmed reliable at this poll granularity. Resets when the
// client isn't running, so stale state from a closed client can't fire a
// false positive against a later session.
let lastGameflowPhase = null;

async function pollGameflowTransition(lockfile) {
  let phase = null;
  try {
    const result = await lcuGet(lockfile, '/lol-gameflow/v1/gameflow-phase');
    if (typeof result === 'string') phase = result;
  } catch (e) {
    // Non-fatal — just means we can't tell right now.
  }
  const previous = lastGameflowPhase;
  // A failed read (null) mid-game isn't evidence the game ended — keep the
  // last real phase, or an InProgress → (blip) → Lobby sequence would lose
  // both the game-end transition and its LP capture. A closed client resets
  // this separately (see getCurrentSummoner).
  if (phase != null) lastGameflowPhase = phase;
  return {
    phase,
    gameJustStarted: previous !== 'InProgress' && phase === 'InProgress',
    gameJustEnded: previous === 'InProgress' && phase !== 'InProgress' && phase != null,
  };
}

// The post-game stats block isn't available the instant a game ends — it
// turns out NOT to carry a ranked LP field at all (confirmed by inspecting
// a real captured block: it has combat stats, XP/IP rewards, and skin
// unlocks, but nothing resembling LP or a ranked-tier change). Real
// per-game LP instead comes from diffing current-ranked-stats before/after
// the game — see computeRankedLpDelta. This is kept for the debug snapshot
// only. Retries with a real gap, since this is captured right as the game
// leaves InProgress (see the note above pollGameflowTransition) — earlier
// than the data is guaranteed to be ready.
async function getEndOfGameStats(lockfile) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
    try {
      return await lcuGet(lockfile, '/lol-end-of-game/v1/eog-stats-block');
    } catch (e) {
      // Not populated yet (or this game had no ranked stats) — retry.
    }
  }
  return null;
}

// Every ranked queue's entry from the LCU's own ranked-stats endpoint, keyed
// by queueType — this is what actually updates the instant a ranked game
// finishes (it's what draws the client's own "Victory! +18 LP" screen),
// unlike eog-stats-block. Snapshotting all of them (not just Solo) means the
// pre-game baseline is there whichever queue the game turns out to be.
async function getRankedEntries(lockfile) {
  try {
    const stats = await lcuGet(lockfile, '/lol-ranked/v1/current-ranked-stats');
    const queueMap = (stats && stats.queueMap) || {};
    const entries = {};
    for (const [queueType, entry] of Object.entries(queueMap)) {
      if (!entry) continue;
      entries[queueType] = {
        tier: entry.tier,
        division: entry.division,
        leaguePoints: entry.leaguePoints,
        wins: entry.wins,
        losses: entry.losses,
      };
    }
    return entries;
  } catch (e) {
    return null;
  }
}

async function getRankedEntry(lockfile, queueType) {
  const entries = await getRankedEntries(lockfile);
  return (entries && entries[queueType]) || null;
}

// Captured the moment a game starts (see pollGameflowTransition's
// gameJustStarted), consumed the moment that same game ends. One-shot by
// design: if the app wasn't running when the game started, there's no
// baseline to diff against, so no delta gets reported for it — rather than
// comparing against some older, unrelated snapshot.
let preGameRankedSnapshot = null;

// Diffs ranked-stats before vs. after a completed ranked game (Solo/Duo,
// Flex or 5s — see queueKeyForQueueType) to get a real per-game LP change —
// Riot's public API has no such field, and (as of this client version)
// neither does eog-stats-block, so this is the only source that actually
// has it locally.
async function computeRankedLpDelta(lockfile, eogStats) {
  const snapshot = preGameRankedSnapshot;
  preGameRankedSnapshot = null;
  if (!snapshot) return null;
  if (!eogStats || !eogStats.ranked) return null;
  const queueType = eogStats.queueType;
  const queue = queueKeyForQueueType(queueType);
  if (!queue) return null;
  const pre = snapshot[queueType];
  if (!pre) return null;
  // Kept so the 5s tab can learn that queue's match-v5 queueId from this
  // game once it shows up in match history (see lib/todayMatches.js).
  const gameId = eogStats.gameId || null;

  // current-ranked-stats can lag the post-game screen by several seconds —
  // if the win/loss count hasn't moved yet, it's probably just not updated,
  // so retry with a real gap before concluding it genuinely didn't count
  // (a remake). The win/loss counter and the LP field don't always land in
  // the same read, either: a loss can show up before its LP hit does, which
  // reads as a real, non-remake game with tier/division/LP all identical to
  // pre — a combination that doesn't happen for a genuine result. Keep
  // retrying through that too, or it gets reported as a false "0 LP".
  let post = await getRankedEntry(lockfile, queueType);
  for (let attempt = 0; attempt < 3; attempt++) {
    const recordMoved = post && post.wins + post.losses > pre.wins + pre.losses;
    const lpLooksStale =
      recordMoved &&
      post.tier === pre.tier &&
      post.division === pre.division &&
      post.leaguePoints === pre.leaguePoints;
    if (recordMoved && !lpLooksStale) break;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    post = await getRankedEntry(lockfile, queueType);
  }
  if (!post) return null;

  if (post.wins + post.losses <= pre.wins + pre.losses) {
    // Ranked in queue-select, but didn't actually count — a remake.
    return { queue, queueType, gameId, remake: true, promoted: false, demoted: false, lpChange: null, pre, post };
  }

  const sameRank = pre.tier === post.tier && pre.division === post.division;
  const preValue = rankValue({ tier: pre.tier, rank: pre.division, lp: pre.leaguePoints });
  const postValue = rankValue({ tier: post.tier, rank: post.division, lp: post.leaguePoints });
  const rankImproved = !sameRank && preValue != null && postValue != null && postValue > preValue;
  const rankWorsened = !sameRank && preValue != null && postValue != null && postValue < preValue;

  return {
    queue,
    queueType,
    gameId,
    remake: false,
    promoted: rankImproved,
    demoted: rankWorsened,
    // A raw LP subtraction only means anything within the same tier/division
    // — crossing a promotion/demotion boundary resets the LP counter, so a
    // number there would be misleading rather than just imprecise.
    lpChange: sameRank ? post.leaguePoints - pre.leaguePoints : null,
    pre,
    post,
  };
}

// --- Client Region -------------------------------------------------------------
// The Region the League Client is signed in to, as one of our Region keys, or
// null when it can't be read or isn't one we know (e.g. PBE). Used to pick
// between Accounts that track the same Riot ID on different Regions.
// /riotclient/region-locale answers e.g. { region: 'OC1', webRegion: 'oce' }
// or { region: 'EUW', webRegion: 'euw' }: webRegion is tried as a Region key,
// then region as a key or a platform id (OC1 -> oce, LA1 -> lan).
function regionFromRegionLocale(body) {
  if (!body || typeof body !== 'object') return null;
  const web = typeof body.webRegion === 'string' ? body.webRegion.toLowerCase() : '';
  if (isKnownRegion(web)) return web;
  const code = typeof body.region === 'string' ? body.region.toLowerCase() : '';
  if (isKnownRegion(code)) return code;
  return Object.keys(REGIONS).find((key) => REGIONS[key].platform === code) || null;
}

async function readClientRegion(lockfile) {
  try {
    return regionFromRegionLocale(await lcuGet(lockfile, '/riotclient/region-locale'));
  } catch (e) {
    return null;
  }
}

/**
 * @returns {Promise<object>} { signedIn: false } if the client isn't running
 *   or nobody's logged in yet, else { signedIn: true, puuid, gameName,
 *   tagLine, region, summonerLevel, profileIconId } (region: the client's
 *   Region key, or null when unknown). Always includes `gameJustEnded`
 *   (true for exactly one poll right after an in-progress game ends),
 *   `eogStats` (the raw post-game stats block, debug-only — see
 *   getEndOfGameStats), and `lpDelta` (the real ranked LP change for that
 *   game, only on the poll where a game just ended and a pre-game snapshot
 *   existed to diff against — null otherwise).
 */
// Tracks which account the last poll saw signed in, so the poll right after an
// account switch can force a fresh inventory read instead of waiting out the
// retry gap.
let lastSignedInPuuid = null;

async function getCurrentSummoner(forceInventory) {
  const lockfile = readLockfile();
  if (!lockfile) {
    lastGameflowPhase = null;
    preGameRankedSnapshot = null;
    lastSignedInPuuid = null;
    // League isn't open — but a suspended account can still be signed in to
    // the Riot Client (League won't let it in), and that's exactly when the
    // ban is worth knowing about.
    const standing = await getAccountStanding(null, null, false).catch(() => null);
    return { signedIn: false, gameJustEnded: false, eogStats: null, lpDelta: null, standing };
  }

  const { gameJustStarted, gameJustEnded } = await pollGameflowTransition(lockfile);

  if (gameJustStarted) {
    preGameRankedSnapshot = await getRankedEntries(lockfile);
  }

  const eogStats = gameJustEnded ? await getEndOfGameStats(lockfile) : null;
  const lpDelta = gameJustEnded ? await computeRankedLpDelta(lockfile, eogStats) : null;

  // League is open but nobody's logged in to it — notably a suspended account,
  // which sits on League's ban screen (confirmed live: current-summoner 404s
  // "You are not logged in" while the Riot Client still serves the account's
  // userinfo with its restrictions). Read standing from the Riot Client only:
  // League's honor profile answers 0 in this state, which isn't real.
  const notSignedIn = async () => ({
    signedIn: false,
    gameJustEnded,
    eogStats,
    lpDelta,
    standing: await getAccountStanding(null, null, false).catch(() => null),
  });

  try {
    const summoner = await lcuGet(lockfile, '/lol-summoner/v1/current-summoner');
    if (!summoner || !summoner.puuid) return await notSignedIn();
    const justSignedIn = lastSignedInPuuid !== summoner.puuid;
    lastSignedInPuuid = summoner.puuid;
    const inventory = await getAccountInventory(lockfile, summoner, forceInventory || justSignedIn).catch(() => null);
    const standing = await getAccountStanding(lockfile, summoner.puuid, forceInventory || justSignedIn).catch(() => null);
    return {
      signedIn: true,
      puuid: summoner.puuid,
      region: await readClientRegion(lockfile),
      gameName: summoner.gameName || summoner.displayName || '',
      tagLine: summoner.tagLine || '',
      summonerLevel: summoner.summonerLevel,
      profileIconId: summoner.profileIconId,
      inventory,
      standing,
      // Last real gameflow phase (Lobby, ChampSelect, InProgress, ...) — the
      // renderer uses it to know when to show the live game panel.
      phase: lastGameflowPhase,
      gameJustEnded,
      eogStats,
      lpDelta,
    };
  } catch (e) {
    // Client running but not signed in yet (still at the login screen), or
    // this LCU endpoint's shape changed — either way, just report "unknown."
    return notSignedIn();
  }
}

// --- Live game context (read-only) -----------------------------------------
// Used by the live game panel. Deliberately separate from getCurrentSummoner:
// that one advances the gameflow-transition state that LP capture depends
// on, so it must only run from the regular poll — this only reads.
const LIVE_PHASES = new Set(['ChampSelect', 'GameStart', 'InProgress', 'Reconnect']);

async function getLiveGameContext() {
  const lockfile = readLockfile();
  if (!lockfile) return { phase: null, puuid: null, champSelect: null };
  let phase = null;
  let puuid = null;
  let gameName = '';
  let tagLine = '';
  try {
    const result = await lcuGet(lockfile, '/lol-gameflow/v1/gameflow-phase');
    if (typeof result === 'string') phase = result;
    const summoner = await lcuGet(lockfile, '/lol-summoner/v1/current-summoner');
    puuid = summoner && summoner.puuid ? summoner.puuid : null;
    gameName = (summoner && summoner.gameName) || '';
    tagLine = (summoner && summoner.tagLine) || '';
  } catch (e) {
    return { phase, puuid, gameName, tagLine, region: null, champSelect: null };
  }
  const region = await readClientRegion(lockfile);
  let queueId = null;
  let gameId = null;
  if (LIVE_PHASES.has(phase)) {
    try {
      const session = await lcuGet(lockfile, '/lol-gameflow/v1/session');
      const gameData = (session && session.gameData) || {};
      const id = gameData.queue && gameData.queue.id;
      if (typeof id === 'number') queueId = id;
      // Lets the live panel tell this game from the previous one.
      if (typeof gameData.gameId === 'number' && gameData.gameId > 0) gameId = gameData.gameId;
    } catch (e) {
      // queue unknown — ranks fall back to Solo/Duo
    }
  }
  let champSelect = null;
  if (phase === 'ChampSelect') {
    try {
      const session = await lcuGet(lockfile, '/lol-champ-select/v1/session');
      const ally = Array.isArray(session.myTeam) ? session.myTeam : [];
      champSelect = {
        myTeam: await Promise.all(ally.map(async (p) => {
          // Ranked champ select hides teammates' names (and puuids) until the
          // game starts — only show who they are when the client does.
          const hidden = p.nameVisibilityType === 'HIDDEN' || !p.puuid;
          let name = null;
          if (!hidden) {
            try {
              const who = await lcuGet(lockfile, `/lol-summoner/v2/summoners/puuid/${encodeURIComponent(p.puuid)}`);
              if (who && who.gameName) name = `${who.gameName}#${who.tagLine || ''}`;
            } catch (e) {
              // name stays unknown
            }
          }
          // Note: this is the League Client's puuid. It only says "this
          // player is visible"; Riot API lookups go by the Riot ID (name).
          return {
            puuid: hidden ? null : p.puuid,
            name,
            championId: Number(p.championId) || Number(p.championPickIntent) || 0,
            position: typeof p.assignedPosition === 'string' ? p.assignedPosition : '',
            isMe: p.cellId === session.localPlayerCellId,
          };
        })),
        enemyChampionIds: (Array.isArray(session.theirTeam) ? session.theirTeam : []).map((p) => Number(p.championId) || 0),
      };
    } catch (e) {
      champSelect = null;
    }
  }
  return { phase, puuid, gameName, tagLine, region, queueId, gameId, champSelect };
}

module.exports = {
  getCurrentSummoner,
  closeLeagueClient,
  getLiveGameContext,
  LIVE_PHASES,
  normalizeRestrictions,
  parseUserInfo,
};
