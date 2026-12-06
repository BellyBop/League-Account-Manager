'use strict';

// lib/riotApi.js with a fake global fetch — no network. Routes are matched by URL
// substring; every request is recorded for assertions.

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
  requests.push({ url, headers: opts.headers || {} });
  for (const [match, handler] of routes) {
    if (url.includes(match)) return typeof handler === 'function' ? handler(url) : handler;
  }
  throw new Error(`unrouted fetch: ${url}`);
};

const riot = require('../lib/riotApi');

const PUUID = 'puuid-abc';
const matchBody = (id, { queueId = 420, win = true, remake = false, puuid = PUUID, end = 1_700_000_000_000 } = {}) => ({
  info: {
    queueId, gameMode: 'CLASSIC', gameDuration: 1800, gameEndTimestamp: end,
    participants: [
      { puuid: 'someone-else', championName: 'Zed', win: !win, kills: 0, deaths: 0, assists: 0, gameEndedInEarlySurrender: remake },
      { puuid, championName: 'Ahri', win, kills: 5, deaths: 2, assists: 7, gameEndedInEarlySurrender: remake },
    ],
  },
});

function baseRoutes({ entries = [], matchIds = [], matches = {}, leagueStatus = 200 } = {}) {
  return [
    ['ddragon.leagueoflegends.com/api/versions.json', jsonRes(200, ['15.1.1'])],
    ['/riot/account/v1/accounts/by-riot-id/', jsonRes(200, { puuid: PUUID, gameName: 'Real Name', tagLine: 'OCE' })],
    ['/lol/summoner/v4/summoners/by-puuid/', jsonRes(200, { summonerLevel: 321, profileIconId: 7 })],
    ['/lol/league/v4/entries/by-puuid/', leagueStatus === 200 ? jsonRes(200, entries) : jsonRes(leagueStatus, 'err')],
    ['/ids?start=', jsonRes(200, matchIds)],
    ['/lol/match/v5/matches/', (url) => {
      const id = url.split('/').pop();
      const m = matches[id];
      return m instanceof Error ? jsonRes(429, 'slow down') : m ? jsonRes(200, m) : jsonRes(404, 'nf');
    }],
  ];
}

test.beforeEach(() => {
  requests.length = 0;
  routes = [];
});

test('REGIONS: every region has platform/match/account routing', () => {
  for (const [key, r] of Object.entries(riot.REGIONS)) {
    assert.ok(r.label && r.platform && r.match && r.account, key);
    assert.ok(['americas', 'europe', 'asia', 'sea'].includes(r.match), key);
  }
});

test('fetchAccountData', async (t) => {
  await t.test('builds the card data and sends the key only as a header', async () => {
    routes = baseRoutes({
      entries: [
        { queueType: 'RANKED_SOLO_5x5', tier: 'GOLD', rank: 'II', leaguePoints: 40, wins: 10, losses: 8 },
        { queueType: 'RANKED_FLEX_SR', tier: 'SILVER', rank: 'I', leaguePoints: 5, wins: 1, losses: 2 },
      ],
      matchIds: ['OC1_1'],
      matches: { OC1_1: matchBody('OC1_1') },
    });
    const data = await riot.fetchAccountData({ apiKey: 'RGAPI-test', riotId: 'Some Name#OCE', region: 'oce', matchCache: {} });
    assert.equal(data.puuid, PUUID);
    assert.equal(data.ign, 'Real Name#OCE');
    assert.equal(data.summonerLevel, 321);
    assert.deepEqual(data.solo, { tier: 'GOLD', rank: 'II', lp: 40, wins: 10, losses: 8 });
    assert.deepEqual(data.flex, { tier: 'SILVER', rank: 'I', lp: 5, wins: 1, losses: 2 });
    assert.equal(data.fives, null);
    assert.equal(data.games.length, 1);
    assert.equal(data.games[0].championName, 'Ahri', 'uses *this* player\'s participant');
    assert.match(data.games[0].championIcon, /15\.1\.1\/img\/champion\/Ahri\.png$/);
    for (const r of requests.filter((r) => r.url.includes('api.riotgames.com'))) {
      assert.equal(r.headers['X-Riot-Token'], 'RGAPI-test');
      assert.ok(!r.url.includes('RGAPI-test'), 'key never in the URL');
    }
    const acct = requests.find((r) => r.url.includes('by-riot-id'));
    assert.match(acct.url, /^https:\/\/americas\.api\.riotgames\.com\/riot\/account\/v1\/accounts\/by-riot-id\/Some%20Name\/OCE$/);
    assert.ok(requests.some((r) => r.url.startsWith('https://sea.api.riotgames.com/lol/match/v5/')), 'OCE match data is on SEA');
  });

  await t.test('picks the Ranked 5s entry and ignores TFT', async () => {
    routes = baseRoutes({
      entries: [
        { queueType: 'RANKED_TFT_DOUBLE_UP', tier: 'DIAMOND', rank: 'I', leaguePoints: 1, wins: 1, losses: 1 },
        { queueType: 'RANKED_PREMADE_5x5', tier: 'BRONZE', rank: 'III', leaguePoints: 60, wins: 3, losses: 1 },
      ],
    });
    const data = await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' });
    assert.deepEqual(data.fives, { tier: 'BRONZE', rank: 'III', lp: 60, wins: 3, losses: 1 });
  });

  await t.test('Arena and ambiguous entries never become the 5s badge; a tierless entry is unranked', async () => {
    routes = baseRoutes({ entries: [{ queueType: 'CHERRY', tier: 'GOLD', rank: 'I', leaguePoints: 0, wins: 1, losses: 0 }] });
    assert.equal((await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' })).fives, null);

    routes = baseRoutes({ entries: [
      { queueType: 'RANKED_NEW_A', tier: 'GOLD', rank: 'I', leaguePoints: 0, wins: 1, losses: 0 },
      { queueType: 'RANKED_NEW_B', tier: 'IRON', rank: 'I', leaguePoints: 0, wins: 1, losses: 0 },
    ] });
    assert.equal((await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' })).fives, null, 'two candidates: no guess');

    routes = baseRoutes({ entries: [{ queueType: 'RANKED_PREMADE_5x5', wins: 0, losses: 0 }] });
    assert.equal((await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' })).fives, null);
  });

  await t.test('knownPuuid skips the account-v1 lookup', async () => {
    routes = baseRoutes();
    const data = await riot.fetchAccountData({ apiKey: 'k', riotId: 'Typed#TAG', region: 'oce', knownPuuid: PUUID });
    assert.equal(requests.some((r) => r.url.includes('by-riot-id')), false);
    assert.equal(data.ign, 'Typed#TAG');
  });

  await t.test('a bad cached puuid is re-resolved once', async () => {
    routes = [
      ['/summoners/by-puuid/BADPUUID', jsonRes(400, 'Exception decrypting BADPUUID')],
      ...baseRoutes(),
    ];
    const data = await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce', knownPuuid: 'BADPUUID' });
    assert.equal(data.puuid, PUUID);
  });

  await t.test('input errors', async () => {
    await assert.rejects(riot.fetchAccountData({ apiKey: '', riotId: 'A#B', region: 'oce' }), /NO_KEY/);
    await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'mars' }), /Unknown region/);
    await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'NoTag', region: 'oce' }), /BAD_RIOT_ID/);
    await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'Name#', region: 'oce' }), /BAD_RIOT_ID/);
    assert.equal(requests.filter((r) => r.url.includes('api.riotgames.com')).length, 0);
  });

  await t.test('HTTP error mapping', async () => {
    for (const [status, msg] of [[401, /EXPIRED_KEY/], [403, /EXPIRED_KEY/], [404, /NOT_FOUND/], [429, /RATE_LIMITED/], [500, /Riot API 500: boom/]]) {
      routes = [['by-riot-id', jsonRes(status, 'boom')], ...baseRoutes()];
      await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), msg);
    }
  });

  await t.test('429 with a long (or no) Retry-After is surfaced immediately', async () => {
    for (const headers of [{ 'retry-after': '120' }, {}]) {
      requests.length = 0;
      routes = [['by-riot-id', jsonRes(429, '', headers)], ...baseRoutes()];
      await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), /RATE_LIMITED/);
      assert.equal(requests.filter((r) => r.url.includes('by-riot-id')).length, 1);
    }
  });

  await t.test('429 with a short Retry-After waits it out and retries', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0;
    routes = [
      ['by-riot-id', () => (++calls === 1
        ? jsonRes(429, '', { 'retry-after': '2' })
        : jsonRes(200, { puuid: PUUID, gameName: 'Real Name', tagLine: 'OCE' }))],
      ...baseRoutes(),
    ];
    const pending = riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' });
    for (let i = 0; i < 20 && calls < 2; i++) {
      await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(1000);
    }
    const data = await pending;
    assert.equal(calls, 2);
    assert.equal(data.puuid, PUUID);
  });

  await t.test('a hung request times out instead of stalling the refresh', async () => {
    routes = [['by-riot-id', () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; }], ...baseRoutes()];
    await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }), /TIMEOUT/);
    const req = requests.find((r) => r.url.includes('by-riot-id'));
    assert.ok(req, 'request was made');
  });

  await t.test('a league-v4 404 falls back cleanly to no entries', async () => {
    routes = baseRoutes({ leagueStatus: 404 });
    const data = await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' });
    assert.equal(data.solo, null);
  });

  await t.test(
    'a transient league-v4 failure is reported, not shown as Unranked',
    async () => {
      routes = baseRoutes({ leagueStatus: 429 });
      await assert.rejects(riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' }));
    }
  );
});

test('fetchMatchPage / match details', async (t) => {
  await t.test('requestedCount counts IDs returned, even when a detail fetch fails', async () => {
    routes = baseRoutes({
      matchIds: ['OC1_1', 'OC1_2', 'OC1_3'],
      matches: { OC1_1: matchBody('OC1_1'), OC1_2: new Error('429'), OC1_3: matchBody('OC1_3', { remake: true }) },
    });
    const page = await riot.fetchMatchPage({ apiKey: 'k', puuid: PUUID, region: 'oce', start: 5, count: 10, cache: {} });
    assert.equal(page.requestedCount, 3);
    assert.deepEqual(page.matches.map((m) => m.matchId), ['OC1_1', 'OC1_3']);
    assert.equal(page.matches[1].remake, true);
    const idsReq = requests.find((r) => r.url.includes('/ids?'));
    assert.match(idsReq.url, /start=5&count=10$/);
  });

  await t.test('cache is keyed by match AND puuid, and a hit skips the network', async () => {
    const cache = {};
    routes = baseRoutes({ matchIds: ['OC1_9'], matches: { OC1_9: matchBody('OC1_9') } });
    await riot.fetchMatchPage({ apiKey: 'k', puuid: PUUID, region: 'oce', start: 0, count: 1, cache });
    assert.deepEqual(Object.keys(cache), [`OC1_9:${PUUID}`]);
    requests.length = 0;
    await riot.fetchMatchPage({ apiKey: 'k', puuid: PUUID, region: 'oce', start: 0, count: 1, cache });
    assert.equal(requests.filter((r) => r.url.endsWith('/OC1_9')).length, 0);

    // The duo partner gets their own entry, not ours.
    routes = baseRoutes({ matchIds: ['OC1_9'], matches: { OC1_9: matchBody('OC1_9', { puuid: 'partner' }) } });
    const partner = await riot.fetchMatchPage({ apiKey: 'k', puuid: 'partner', region: 'oce', start: 0, count: 1, cache });
    assert.equal(partner.matches[0].puuid, 'partner');
    assert.equal(Object.keys(cache).length, 2);
  });

  await t.test('a match without this player is skipped, not attributed to someone else', async () => {
    routes = baseRoutes({ matchIds: ['OC1_5'], matches: { OC1_5: matchBody('OC1_5', { puuid: 'other' }) } });
    const page = await riot.fetchMatchPage({ apiKey: 'k', puuid: PUUID, region: 'oce', start: 0, count: 1 });
    assert.deepEqual(page.matches, []);
    assert.equal(page.requestedCount, 1);
  });

  await t.test('unknown region -> empty page, no request', async () => {
    const page = await riot.fetchMatchPage({ apiKey: 'k', puuid: PUUID, region: 'mars', start: 0, count: 5 });
    assert.deepEqual(page, { matches: [], requestedCount: 0 });
    assert.equal(requests.length, 0);
  });
});

test('validateApiKey', async (t) => {
  await t.test('no key -> NO_KEY without a request', async () => {
    assert.deepEqual(await riot.validateApiKey({ apiKey: '', region: 'oce' }), { ok: false, error: 'NO_KEY' });
    assert.equal(requests.length, 0);
  });

  await t.test('ok on 200, using the region\'s platform host', async () => {
    routes = [['/lol/status/v4/platform-data', jsonRes(200, {})]];
    assert.deepEqual(await riot.validateApiKey({ apiKey: 'k', region: 'euw' }), { ok: true });
    assert.match(requests[0].url, /^https:\/\/euw1\.api\.riotgames\.com/);
  });

  await t.test('unknown region falls back to NA', async () => {
    routes = [['/lol/status/v4/platform-data', jsonRes(200, {})]];
    await riot.validateApiKey({ apiKey: 'k', region: 'nowhere' });
    assert.match(requests[0].url, /^https:\/\/na1\./);
  });

  await t.test('retries EXPIRED_KEY 3 times (1.5s/3s/6s) then gives up', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    routes = [['/lol/status/v4/platform-data', jsonRes(401, '')]];
    let result;
    const p = riot.validateApiKey({ apiKey: 'k', region: 'oce' }).then((r) => { result = r; });
    for (const ms of [1500, 3000, 6000]) {
      await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(ms);
    }
    await p;
    assert.deepEqual(result, { ok: false, error: 'EXPIRED_KEY' });
    assert.equal(requests.length, 4);
  });

  await t.test('does not retry other errors', async () => {
    routes = [['/lol/status/v4/platform-data', jsonRes(429, '')]];
    assert.deepEqual(await riot.validateApiKey({ apiKey: 'k', region: 'oce' }), { ok: false, error: 'RATE_LIMITED' });
    assert.equal(requests.length, 1);
  });
});

test('computeMasteryWidget', async (t) => {
  await t.test('sums across accounts, top 5, uses the Data Dragon key for icons', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    routes = [
      ['ddragon.leagueoflegends.com/api/versions.json', jsonRes(200, ['15.1.1'])],
      ['/data/en_US/champion.json', jsonRes(200, { data: {
        MonkeyKing: { key: '62', id: 'MonkeyKing', name: 'Wukong' },
        Ahri: { key: '103', id: 'Ahri', name: 'Ahri' },
      } })],
      ['/by-puuid/p1', jsonRes(200, [{ championId: 62, championPoints: 100 }, { championId: 103, championPoints: 50 }])],
      ['/by-puuid/p2', jsonRes(404, '')],
      ['/by-puuid/p3', jsonRes(200, [{ championId: 103, championPoints: 70 }, { championId: 1, championPoints: 1 }])],
    ];
    const p = riot.computeMasteryWidget({
      apiKey: 'k',
      accounts: [{ id: 'a', puuid: 'p1', region: 'oce' }, { id: 'b', puuid: 'p2', region: 'oce' }, { id: 'c', puuid: 'p3', region: 'oce' }, { id: 'd', puuid: null, region: 'oce' }],
    });
    for (let i = 0; i < 5; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(600); }
    const w = await p;
    assert.deepEqual(w.accountIds, ['a', 'b', 'c']);
    assert.deepEqual(w.topChampions.map((c) => [c.championName, c.total]), [['Ahri', 120], ['Wukong', 100], ['Champion 1', 1]]);
    assert.match(w.topChampions[1].championIcon, /MonkeyKing\.png$/);
    assert.equal(w.topChampions[2].championIcon, null);
  });

  await t.test('a non-404 error fails the whole computation (so cached data is kept)', async () => {
    routes = [
      ['ddragon.leagueoflegends.com/api/versions.json', jsonRes(200, ['15.1.1'])],
      ['/data/en_US/champion.json', jsonRes(200, { data: {} })],
      ['/by-puuid/p1', jsonRes(429, '')],
    ];
    await assert.rejects(riot.computeMasteryWidget({ apiKey: 'k', accounts: [{ id: 'a', puuid: 'p1', region: 'oce' }] }), /RATE_LIMITED/);
  });
});
