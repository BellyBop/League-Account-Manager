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
//
// This module is the only way out to the LCU: every other part of
// lib/leagueClient/ reads the League Client lockfile and makes its LCU requests
// through here. (standing.js also reads the Riot Client's own lockfile, via
// lib/riotClient.js, for honor data; that is a different local API.)

const fs = require('fs');
const path = require('path');
const { readInstallManifest, localApiRequest } = require('../riotClient');
const { REGIONS, isKnownRegion } = require('../regions');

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

module.exports = {
  readLockfile,
  lcuGet,
  lcuTry,
  pickNumber,
  closeLeagueClient,
  readClientRegion,
};
