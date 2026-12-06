'use strict';

// Second QA pass: lib/riotApi.js request hygiene (M5 timeouts / 429 retries) and the
// H3 league-v4 fallback rules. Fake global fetch, no network.

const test = require('node:test');
const assert = require('node:assert/strict');

const requests = [];
let routes = [];

function jsonRes(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

global.fetch = async (url, opts = {}) => {
  requests.push({ url, opts });
  for (const [m, handler] of routes) {
    if (url.includes(m)) return typeof handler === 'function' ? handler(url, opts) : handler;
  }
  throw new Error(`unrouted fetch: ${url}`);
};

const riot = require('../lib/riotApi');
const PUUID = 'puuid-qa2';

function baseRoutes({ entries = [], league = null, summoner = { summonerLevel: 1, profileIconId: 1 } } = {}) {
  return [
    ['ddragon.leagueoflegends.com/api/versions.json', jsonRes(200, ['15.1.1'])],
    ['/riot/account/v1/accounts/by-riot-id/', jsonRes(200, { puuid: PUUID, gameName: 'N', tagLine: 'T' })],
    ['/lol/summoner/v4/summoners/by-puuid/', jsonRes(200, summoner)],
    ['/lol/league/v4/entries/by-puuid/', league || jsonRes(200, entries)],
    ['/ids?start=', jsonRes(200, [])],
  ];
}

// Drives mock setTimeout forward until `done()` or the step budget runs out.
async function pump(t, done, stepMs = 1000, steps = 60) {
  for (let i = 0; i < steps && !done(); i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(stepMs);
  }
}

test.beforeEach(() => {
  requests.length = 0;
  routes = [];
});

test('every Riot API request carries an abort signal (timeout)', async () => {
  routes = baseRoutes();
  await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' });
  const apiCalls = requests.filter((r) => r.url.includes('api.riotgames.com'));
  assert.ok(apiCalls.length >= 4);
  for (const r of apiCalls) assert.ok(r.opts.signal, `no signal on ${r.url}`);
});

test(
  'Data Dragon requests also have a timeout (a hung CDN call would stall every refresh)',
  { todo: 'BUG (Low): getDDragonVersion/getChampionCatalog call fetch() with no AbortSignal; fetchAccountData and leagueClient:status await getDDragonVersion, so a hung CDN request stalls refreshAll for undici’s ~300 s default (M5 only covered riotGet)' },
  async () => {
    routes = baseRoutes();
    // Bust the module's one-day version cache by asking for the catalog
    // through a fresh copy of lib/riotApi.js.
    delete require.cache[require.resolve('../lib/riotApi')];
    const fresh = require('../lib/riotApi');
    routes.push(['/data/en_US/champion.json', jsonRes(200, { data: {} })]);
    await fresh.getChampionCatalog();
    const dd = requests.filter((r) => r.url.includes('ddragon.leagueoflegends.com'));
    assert.ok(dd.length >= 1);
    for (const r of dd) assert.ok(r.opts && r.opts.signal, `no signal on ${r.url}`);
  }
);

test('429: at most 2 retries even when Retry-After stays short, then RATE_LIMITED', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  routes = [['by-riot-id', jsonRes(429, '', { 'retry-after': '1' })], ...baseRoutes()];
  let settled = false;
  const p = riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }).finally(() => { settled = true; });
  p.catch(() => {});
  await pump(t, () => settled);
  await assert.rejects(p, /RATE_LIMITED/);
  assert.equal(requests.filter((r) => r.url.includes('by-riot-id')).length, 3, '1 try + 2 retries');
});

test('429 with Retry-After of exactly 10 s is retried; 11 s is not', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  routes = [
    ['by-riot-id', () => (++calls === 1 ? jsonRes(429, '', { 'retry-after': '10' }) : jsonRes(200, { puuid: PUUID, gameName: 'N', tagLine: 'T' }))],
    ...baseRoutes(),
  ];
  let settled = false;
  const p = riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }).finally(() => { settled = true; });
  await pump(t, () => settled);
  assert.equal((await p).puuid, PUUID);

  requests.length = 0;
  routes = [['by-riot-id', jsonRes(429, '', { 'retry-after': '11' })], ...baseRoutes()];
  await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), /RATE_LIMITED/);
  assert.equal(requests.filter((r) => r.url.includes('by-riot-id')).length, 1);
});

test('429 with a non-numeric (HTTP-date) Retry-After is not retried', async () => {
  routes = [['by-riot-id', jsonRes(429, '', { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' })], ...baseRoutes()];
  await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), /RATE_LIMITED/);
  assert.equal(requests.filter((r) => r.url.includes('by-riot-id')).length, 1);
});

test('an AbortError is also reported as TIMEOUT with code TIMEOUT', async () => {
  routes = [['by-riot-id', () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }], ...baseRoutes()];
  await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), (e) => e.message === 'TIMEOUT' && e.code === 'TIMEOUT');
});

test('a plain network error (not a timeout) propagates unchanged', async () => {
  routes = [['by-riot-id', () => { throw new TypeError('fetch failed'); }], ...baseRoutes()];
  await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), /fetch failed/);
});

test('H3: league-v4 5xx and timeouts are rethrown, never cached as Unranked', async () => {
  for (const league of [jsonRes(500, 'oops'), jsonRes(503, 'down')]) {
    routes = baseRoutes({ league });
    await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), /Riot API 5\d\d/);
  }
  routes = baseRoutes({ league: () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; } });
  await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), /TIMEOUT/);
});

test('H3: a by-puuid 404 uses the by-summoner fallback when the summoner still has an id', async () => {
  routes = [
    ['/entries/by-summoner/sid-1', jsonRes(200, [{ queueType: 'RANKED_SOLO_5x5', tier: 'GOLD', rank: 'II', leaguePoints: 40, wins: 3, losses: 2 }])],
    ...baseRoutes({ league: jsonRes(404, 'nf'), summoner: { id: 'sid-1', summonerLevel: 1, profileIconId: 1 } }),
  ];
  const data = await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' });
  assert.equal(data.solo.tier, 'GOLD');
});

test('H3: the by-summoner fallback failing with a non-404 is rethrown', async () => {
  routes = [
    ['/entries/by-summoner/sid-1', jsonRes(500, 'x')],
    ...baseRoutes({ league: jsonRes(404, 'nf'), summoner: { id: 'sid-1', summonerLevel: 1, profileIconId: 1 } }),
  ];
  await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), /Riot API 500/);
});

test('a non-array league-v4 body is treated as no entries rather than crashing', async () => {
  routes = baseRoutes({ entries: { status: 'weird' } });
  const data = await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' });
  assert.equal(data.solo, null);
  assert.equal(data.fives, null);
});

test('lower-case Solo/Flex queue types are not mistaken for the 5s badge', async () => {
  routes = baseRoutes({ entries: [
    { queueType: 'ranked_solo_5x5', tier: 'GOLD', rank: 'I', leaguePoints: 1, wins: 1, losses: 1 },
  ] });
  const data = await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' });
  assert.equal(data.fives, null);
});

test('validateApiKey: a 429 with a short Retry-After is retried inside a single attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  routes = [['/lol/status/v4/platform-data', () => (++calls === 1 ? jsonRes(429, '', { 'retry-after': '1' }) : jsonRes(200, {}))]];
  let settled = false;
  const p = riot.validateApiKey({ apiKey: 'k', region: 'oce' }).finally(() => { settled = true; });
  await pump(t, () => settled);
  assert.deepEqual(await p, { ok: true });
  assert.equal(calls, 2);
});
