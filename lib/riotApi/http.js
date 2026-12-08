'use strict';

// The one way out to the Riot API: riotGet (timeouts, short 429 retries) and
// parseRiotResponse (Riot's status codes as readable errors). Every other
// module in lib/riotApi/ reaches the API through riotGet. Also the key
// check, since it is nothing more than one riotGet with retries.

const { REGIONS } = require('../regions');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A key Riot just (re)issued can get a flat 401/403 for a stretch before their
// edge fully recognizes it — confirmed live: the exact same key, same call,
// went EXPIRED_KEY then 200 moments later with nothing else changed. This is
// the one place that's worth paying a few extra seconds for: telling someone
// their brand-new key is dead when it actually works is worse than this
// one-shot check taking a bit longer. NOT_FOUND/RATE_LIMITED etc. aren't
// retried — only EXPIRED_KEY, and only here (a routine per-account refresh
// still fails fast on a real 401, which is exactly what you want once a key
// has actually expired).
const KEY_VALIDATE_RETRY_DELAYS_MS = [1500, 3000, 6000];

/**
 * One cheap authenticated call to confirm a key is actually live right now.
 * lol-status-v4 platform-data is reachable by every dev key and needs no
 * summoner lookup, so it's the lightest possible "does this key work?" probe —
 * used the instant a new key is pasted so the UI can recover (or reject it)
 * immediately instead of waiting out a full per-account refresh cycle.
 * @param {object} opts { apiKey, region }
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function validateApiKey({ apiKey, region }) {
  if (!apiKey) return { ok: false, error: 'NO_KEY' };
  const routing = REGIONS[region] || REGIONS.na;
  const url = `https://${routing.platform}.api.riotgames.com/lol/status/v4/platform-data`;

  for (let attempt = 0; ; attempt++) {
    try {
      await riotGet(url, apiKey);
      return { ok: true };
    } catch (e) {
      const message = e.message || String(e);
      if (message !== 'EXPIRED_KEY' || attempt >= KEY_VALIDATE_RETRY_DELAYS_MS.length) {
        return { ok: false, error: message };
      }
      await delay(KEY_VALIDATE_RETRY_DELAYS_MS[attempt]);
    }
  }
}

// No single Riot call should ever hold up a refresh indefinitely — without a
// timeout, one hung request keeps refreshAll "in progress" for as long as
// the OS's own TCP timeouts take.
const REQUEST_TIMEOUT_MS = 10000;
// When Riot rate-limits us (429) it says how long to wait in Retry-After.
// Short waits are worth sitting out (it's usually the 1-second burst limit
// during Refresh All); long ones (the 2-minute window on a dev key) aren't —
// those surface as RATE_LIMITED and the account keeps its cached data.
const MAX_RETRY_AFTER_MS = 10000;
const MAX_RATE_LIMIT_RETRIES = 2;

// A small wrapper that surfaces Riot's error codes in a human-friendly way.
async function riotGet(url, apiKey) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: { 'X-Riot-Token': apiKey }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        const err = new Error('TIMEOUT');
        err.code = 'TIMEOUT';
        throw err;
      }
      throw e;
    }
    if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const retryAfterMs = Number(res.headers && res.headers.get && res.headers.get('Retry-After')) * 1000;
      if (retryAfterMs > 0 && retryAfterMs <= MAX_RETRY_AFTER_MS) {
        await delay(retryAfterMs);
        continue;
      }
    }
    return parseRiotResponse(res);
  }
}

async function parseRiotResponse(res) {
  if (res.status === 401 || res.status === 403) {
    const err = new Error('EXPIRED_KEY');
    err.code = res.status;
    throw err;
  }
  if (res.status === 404) {
    const err = new Error('NOT_FOUND');
    err.code = 404;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error('RATE_LIMITED');
    err.code = 429;
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Riot API ${res.status}: ${text}`);
  }
  return res.json();
}

module.exports = { riotGet, validateApiKey, delay, REQUEST_TIMEOUT_MS };
