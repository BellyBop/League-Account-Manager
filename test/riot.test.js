'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('Riot API', () => {
  freshWorld();

  // lib/riotApi with a fake global fetch — no network. Routes are matched by URL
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

    await t.test('keeps Riot\'s inactive flag on the Solo/Duo rank only (Decay fallback)', async () => {
      routes = baseRoutes({
        entries: [
          { queueType: 'RANKED_SOLO_5x5', tier: 'DIAMOND', rank: 'IV', leaguePoints: 0, wins: 10, losses: 8, inactive: true },
          { queueType: 'RANKED_FLEX_SR', tier: 'DIAMOND', rank: 'IV', leaguePoints: 0, wins: 1, losses: 2, inactive: true },
        ],
      });
      const data = await riot.fetchAccountData({ apiKey: 'k', riotId: 'A#B', region: 'oce' });
      assert.deepEqual(data.solo, { tier: 'DIAMOND', rank: 'IV', lp: 0, wins: 10, losses: 8, inactive: true });
      assert.deepEqual(data.flex, { tier: 'DIAMOND', rank: 'IV', lp: 0, wins: 1, losses: 2 });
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

    await t.test('an optional time window (epoch seconds) is passed on; none means no filter', async () => {
      routes = baseRoutes({ matchIds: [] });
      await riot.fetchMatchPage({ apiKey: 'k', puuid: PUUID, region: 'oce', start: 20, count: 10, cache: {}, startTime: 1700000000, endTime: 1700086400 });
      await riot.fetchMatchPage({ apiKey: 'k', puuid: PUUID, region: 'oce', start: 0, count: 10, cache: {}, endTime: 1700086400 });
      const ids = requests.filter((r) => r.url.includes('/ids?')).map((r) => r.url.slice(r.url.indexOf('?')));
      assert.deepEqual(ids.slice(-2), ['?start=20&count=10&startTime=1700000000&endTime=1700086400', '?start=0&count=10&endTime=1700086400']);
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

  // lib/riotApi reads the global fetch at call time, and every section of
  // this file installs its own fake, so put this one back before each test.
  const sectionFetch = global.fetch;
  test.beforeEach(() => { global.fetch = sectionFetch; });
});

describe('Riot API: request hygiene and league-v4 fallback', () => {
  freshWorld();

  // Second QA pass: lib/riotApi request hygiene (M5 timeouts / 429 retries) and the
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
      // through a fresh copy of lib/riotApi (the cache lives in dataDragon.js).
      delete require.cache[require.resolve('../lib/riotApi/dataDragon')];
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

  // lib/riotApi reads the global fetch at call time, and every section of
  // this file installs its own fake, so put this one back before each test.
  const sectionFetch = global.fetch;
  test.beforeEach(() => { global.fetch = sectionFetch; });
});

describe('Riot API: live-game / game-details calls and match ID validation', () => {
  freshWorld();

  // QA6: lib/riotApi live-game and game-details calls against a fetch fake that
  // behaves like Riot's API (rejects non-API puuids with "Exception
  // decrypting", 404s a player not in game, wants X-Riot-Token), plus the
  // riot:matchDetails / riot:matchTimeline handlers' input validation.
  // No network.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

  const { invoke, userDataDir } = installElectronStub();
  stubModule(fromRoot('lib/leagueClient/index.js'), { getCurrentSummoner: async () => ({ signedIn: false }) });

  const requests = []; // { url, key, signal }
  const jsonRes = (status, body, headers = {}) => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k] ?? null },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const accounts = { 'belly腹#999': 'api-belly' };
  const inGame = new Set(['api-belly']);
  let matchFetches = 0;
  let timelineFetches = 0;

  function matchFor(id) {
    return {
      metadata: { matchId: id },
      info: {
        queueId: 420, gameDuration: 1520, // 25:20 — the last frame lands at minute 25.33
        participants: Array.from({ length: 10 }, (_, i) => ({
          participantId: i + 1, puuid: i === 0 ? 'api-belly' : `api-p${i}`, teamId: i < 5 ? 100 : 200, championName: 'Ahri',
        })),
        teams: [{ teamId: 100, win: true }, { teamId: 200, win: false }],
      },
    };
  }
  function timelineFor() {
    const frames = [];
    for (let m = 0; m <= 25; m++) frames.push({ timestamp: m * 60000 + 13, participantFrames: frameAt(m * 100), events: [] });
    frames.push({ timestamp: 1520000, participantFrames: frameAt(9999), events: [] }); // game end, 25:20
    return { info: { frames } };
  }
  function frameAt(allyGold) {
    const pf = {};
    for (let i = 1; i <= 10; i++) pf[i] = { participantId: i, totalGold: i <= 5 ? allyGold / 5 : 0, xp: 0 };
    return pf;
  }

  global.fetch = async (url, opts = {}) => {
    const key = opts.headers && opts.headers['X-Riot-Token'];
    requests.push({ url, key, signal: opts.signal });
    if (url.includes('/api/versions.json')) return jsonRes(200, ['15.1.1']);
    if (url.includes('/summoner.json')) return jsonRes(200, { data: {} });
    if (url.includes('/runesReforged.json')) return jsonRes(200, []);
    if (url.includes('ddragon')) return jsonRes(404, 'no');
    if (!key) return jsonRes(401, 'Unauthorized');
    const decrypt = (puuid) => (/^api-/.test(puuid) ? null : jsonRes(400, { status: { message: `Bad Request - Exception decrypting ${puuid}`, status_code: 400 } }));
    let m;
    if ((m = /\/riot\/account\/v1\/accounts\/by-riot-id\/([^/]+)\/([^/]+)$/.exec(url))) {
      const id = `${decodeURIComponent(m[1])}#${decodeURIComponent(m[2])}`.toLowerCase();
      return accounts[id] ? jsonRes(200, { puuid: accounts[id], gameName: 'x', tagLine: 'y' }) : jsonRes(404, 'not found');
    }
    if ((m = /\/lol\/league\/v4\/entries\/by-puuid\/(.+)$/.exec(url))) {
      const puuid = decodeURIComponent(m[1]);
      return decrypt(puuid) || jsonRes(200, [{ queueType: 'RANKED_SOLO_5x5', tier: 'GOLD', rank: 'I', leaguePoints: 1, wins: 1, losses: 1 }]);
    }
    if ((m = /\/lol\/spectator\/v5\/active-games\/by-summoner\/(.+)$/.exec(url))) {
      const puuid = decodeURIComponent(m[1]);
      return decrypt(puuid) || (inGame.has(puuid) ? jsonRes(200, { gameId: 1, participants: [] }) : jsonRes(404, 'not in game'));
    }
    if ((m = /\/lol\/match\/v5\/matches\/([^/]+)\/timeline$/.exec(url))) { timelineFetches += 1; return jsonRes(200, timelineFor()); }
    if ((m = /\/lol\/match\/v5\/matches\/([^/]+)$/.exec(url))) { matchFetches += 1; return jsonRes(200, matchFor(decodeURIComponent(m[1]))); }
    throw new Error(`unrouted ${url}`);
  };

  const riot = require('../lib/riotApi');
  const store = require('../lib/store');
  const ch = require('../ipcChannels');
  require('../ipc/riotDataIpc').registerRiotDataIpc();

  test.beforeEach(() => {
    requests.length = 0;
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
    store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-qa6' });
    store.saveAccounts([{ id: 'acc', riotId: 'Belly腹#999', region: 'oce', cache: { puuid: 'api-belly' } }]);
  });

  const riotRequests = () => requests.filter((r) => r.url.includes('api.riotgames.com'));

  // --- Live game calls -------------------------------------------------------------

  test('fetchPuuidByRiotId: non-ASCII Riot ID is URL-encoded, the key goes in a header (never the URL), cached case-insensitively', async () => {
    const a = await riot.fetchPuuidByRiotId({ apiKey: 'RGAPI-qa6', region: 'oce', gameName: 'Belly腹', tagLine: '999' });
    assert.equal(a, 'api-belly');
    const [req] = riotRequests();
    assert.ok(req.url.startsWith('https://americas.api.riotgames.com/riot/account/v1/accounts/by-riot-id/Belly%E8%85%B9/999'), req.url);
    assert.equal(req.key, 'RGAPI-qa6');
    assert.ok(!req.url.includes('RGAPI'), 'key never in the URL');
    assert.ok(req.signal, 'Riot calls have a timeout signal');
    const b = await riot.fetchPuuidByRiotId({ apiKey: 'RGAPI-qa6', region: 'oce', gameName: 'BELLY腹', tagLine: '999' });
    assert.equal(b, 'api-belly');
    assert.equal(riotRequests().length, 1, 'second lookup served from cache');
  });

  test('fetchPuuidByRiotId: an unknown Riot ID throws NOT_FOUND and is not cached; a missing tag never calls Riot', async () => {
    await assert.rejects(riot.fetchPuuidByRiotId({ apiKey: 'k', region: 'oce', gameName: 'Nobody', tagLine: 'X' }), /NOT_FOUND/);
    await assert.rejects(riot.fetchPuuidByRiotId({ apiKey: 'k', region: 'oce', gameName: 'Nobody', tagLine: 'X' }), /NOT_FOUND/);
    assert.equal(riotRequests().length, 2);
    assert.equal(await riot.fetchPuuidByRiotId({ apiKey: 'k', region: 'oce', gameName: 'Nobody', tagLine: '' }), null);
    assert.equal(await riot.fetchPuuidByRiotId({ apiKey: 'k', region: 'nowhere', gameName: 'A', tagLine: 'B' }), null);
    assert.equal(riotRequests().length, 2);
  });

  test('fetchRankEntries / fetchActiveGame reject a League Client puuid the way Riot does (the 1.5.0 bug class)', async () => {
    await assert.rejects(riot.fetchRankEntries({ apiKey: 'k', region: 'oce', puuid: 'client-xyz' }), /Exception decrypting client-xyz/);
    await assert.rejects(riot.fetchActiveGame({ apiKey: 'k', region: 'oce', puuid: 'client-xyz' }), /Exception decrypting client-xyz/);
    // ...and a failure is not cached as "unranked".
    await assert.rejects(riot.fetchRankEntries({ apiKey: 'k', region: 'oce', puuid: 'client-xyz' }), /Exception decrypting/);
  });

  test('fetchActiveGame: 404 (not in game) -> null; in game -> the game; no key -> NO_KEY', async () => {
    assert.equal(await riot.fetchActiveGame({ apiKey: 'k', region: 'oce', puuid: 'api-idle' }), null);
    assert.equal((await riot.fetchActiveGame({ apiKey: 'k', region: 'oce', puuid: 'api-belly' })).gameId, 1);
    assert.ok(riotRequests().every((r) => r.url.startsWith('https://oc1.api.riotgames.com/lol/spectator/v5/')));
    await assert.rejects(riot.fetchActiveGame({ apiKey: '', region: 'oce', puuid: 'api-belly' }), /NO_KEY/);
  });

  test('fetchRankEntries: cached for 10 minutes per region+puuid, then fetched again', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
    await riot.fetchRankEntries({ apiKey: 'k', region: 'oce', puuid: 'api-r1' });
    await riot.fetchRankEntries({ apiKey: 'k', region: 'oce', puuid: 'api-r1' });
    assert.equal(riotRequests().length, 1);
    await riot.fetchRankEntries({ apiKey: 'k', region: 'na', puuid: 'api-r1' });
    assert.equal(riotRequests().length, 2, 'per region');
    t.mock.timers.tick(10 * 60 * 1000 + 1);
    await riot.fetchRankEntries({ apiKey: 'k', region: 'oce', puuid: 'api-r1' });
    assert.equal(riotRequests().length, 3, 'expired after 10 minutes');
  });

  // --- Game details: caches -----------------------------------------------------------

  test('fetchMatchSummary: the session cache is bounded (30) and LRU', async () => {
    const before = matchFetches;
    for (let i = 1; i <= 30; i++) await riot.fetchMatchSummary({ apiKey: 'k', region: 'oce', matchId: `OC1_${i}`, puuid: 'api-belly' });
    assert.equal(matchFetches - before, 30);
    await riot.fetchMatchSummary({ apiKey: 'k', region: 'oce', matchId: 'OC1_1', puuid: 'api-belly' }); // hit: now most recent
    await riot.fetchMatchSummary({ apiKey: 'k', region: 'oce', matchId: 'OC1_31', puuid: 'api-belly' }); // evicts OC1_2
    assert.equal(matchFetches - before, 31);
    await riot.fetchMatchSummary({ apiKey: 'k', region: 'oce', matchId: 'OC1_1', puuid: 'api-belly' });
    assert.equal(matchFetches - before, 31, 'OC1_1 survived (LRU refresh)');
    await riot.fetchMatchSummary({ apiKey: 'k', region: 'oce', matchId: 'OC1_2', puuid: 'api-belly' });
    assert.equal(matchFetches - before, 32, 'OC1_2 was evicted');
  });

  test('fetchMatchTimeline: one timeline call per match, cached', async () => {
    const before = timelineFetches;
    const a = await riot.fetchMatchTimeline({ apiKey: 'k', region: 'oce', matchId: 'OC1_900', puuid: 'api-belly' });
    await riot.fetchMatchTimeline({ apiKey: 'k', region: 'oce', matchId: 'OC1_900', puuid: 'api-belly' });
    assert.equal(timelineFetches - before, 1);
    assert.ok(a.points.length > 20);
  });

  // --- summarizeTimeline ---------------------------------------------------------------

  test('summarizeTimeline: the final (game-end) frame gets its own minute, not a duplicate of the last full minute',
    async () => {
      const t = await riot.fetchMatchTimeline({ apiKey: 'k', region: 'oce', matchId: 'OC1_901', puuid: 'api-belly' });
      const minutes = t.points.map((p) => p.minute);
      assert.equal(new Set(minutes).size, minutes.length, `duplicate minutes: ${minutes.slice(-3).join(', ')}`);
    });

  test('summarizeTimeline: NaN / Infinity / strings in frames come out as finite numbers (the renderer relies on it)', () => {
    const summary = { players: [{ participantId: 1, teamId: 100, isMe: true }, { participantId: 2, teamId: 200 }] };
    const out = riot.summarizeTimeline({
      info: {
        frames: [
          { timestamp: 0, participantFrames: { 1: { participantId: 1, totalGold: Infinity, xp: NaN }, 2: { participantId: 2, totalGold: '500', xp: null } } },
          { timestamp: 'x', participantFrames: null, events: [{ type: 'ELITE_MONSTER_KILL', monsterType: 'DRAGON', killerTeamId: 100, timestamp: Infinity }] },
        ],
      },
    }, summary);
    for (const p of out.points) for (const v of [p.minute, p.gold, p.xp]) assert.ok(Number.isFinite(v), JSON.stringify(out.points));
    for (const o of out.objectives) assert.ok(Number.isFinite(o.minute));
  });

  test('summarizeTimeline: an ARAM/remake-sized timeline and a missing/garbage timeline do not throw', () => {
    const summary = { players: [] };
    assert.deepEqual(riot.summarizeTimeline(null, summary), { points: [], objectives: [] });
    assert.deepEqual(riot.summarizeTimeline({ info: { frames: 'nope' } }, summary), { points: [], objectives: [] });
    const out = riot.summarizeTimeline({ info: { frames: [{ timestamp: 0 }, { timestamp: 185000, events: [{ type: 'BUILDING_KILL', buildingType: 'TOWER_BUILDING', teamId: 200, timestamp: 180000 }] }] } }, { players: [] });
    assert.equal(out.points.length, 2);
    assert.deepEqual(out.objectives, [{ minute: 3, kind: 'Tower', ally: true }], 'no "me": ally side defaults to blue (100)');
  });

  // --- riot:matchDetails / riot:matchTimeline input validation ----------------------------

  const PLATFORMS = ['OC1', 'NA1', 'EUW1', 'EUN1', 'KR', 'JP1', 'BR1', 'LA1', 'LA2', 'TR1', 'RU', 'PH2', 'SG2', 'TH2', 'TW2', 'VN2', 'ME1'];

  test('riot:matchDetails accepts a match ID from every platform Riot uses', async () => {
    for (const p of PLATFORMS) {
      const res = await invoke(ch.RIOT_MATCH_DETAILS, { id: 'acc', matchId: `${p}_1234567890` });
      assert.equal(res.ok, true, `${p}: ${res.error}`);
    }
  });

  test('riot:matchDetails / riot:matchTimeline reject malformed match IDs before any network call', async () => {
    const bad = ['', 'oc1_1', 'OC1-1', 'OC1_', '_1', 'OC1_1\n', 'OC1_1/../../x', 'OC1_1?x=1', 'OC1_123456789012345678901', 'TOOLONG1_1',
      '__proto__', 'constructor', 'OC1_1 ', ' OC1_1', 'OC1_１', 'A'.repeat(1_000_000), 42, null, undefined, {}, ['OC1_1'], { toString: () => 'OC1_1' }];
    for (const channel of [ch.RIOT_MATCH_DETAILS, ch.RIOT_MATCH_TIMELINE]) {
      for (const matchId of bad) {
        const started = Date.now();
        const res = await invoke(channel, { id: 'acc', matchId });
        assert.deepEqual(res, { ok: false, error: 'BAD_MATCH_ID' }, `${channel} ${String(matchId).slice(0, 30)}`);
        assert.ok(Date.now() - started < 200, 'no regex blow-up');
      }
    }
    assert.equal(riotRequests().length, 0);
  });

  test('riot:matchDetails: unknown / prototype-key account IDs are NOT_FOUND; renderer-supplied region and puuid are ignored', async () => {
    for (const id of ['nope', '__proto__', 'constructor', 'toString', null, 7, {}]) {
      assert.deepEqual(await invoke(ch.RIOT_MATCH_DETAILS, { id, matchId: 'OC1_5' }), { ok: false, error: 'NOT_FOUND' });
    }
    const res = await invoke(ch.RIOT_MATCH_DETAILS, { id: 'acc', matchId: 'KR_77', region: 'kr', puuid: 'client-evil', apiKey: 'RGAPI-evil' });
    assert.equal(res.ok, true);
    const calls = riotRequests();
    assert.ok(calls.every((r) => r.url.startsWith('https://sea.api.riotgames.com/')), 'routed by the stored account region (oce -> sea)');
    assert.ok(calls.every((r) => r.key === 'RGAPI-qa6'), 'stored key, never one from the renderer');
    assert.ok(res.match.players.some((p) => p.isMe), 'marked by the stored puuid');
  });

  test('riot:matchDetails: no key -> NO_KEY error object (not a throw)', async () => {
    store.saveSettings({ ...store.getSettings(), apiKey: '' });
    const res = await invoke(ch.RIOT_MATCH_DETAILS, { id: 'acc', matchId: 'OC1_424242' });
    assert.deepEqual(res, { ok: false, error: 'NO_KEY' });
  });

  test('riot:matchDetails with a null / non-object payload returns an error instead of throwing',
    { todo: 'BUG (Info): withMatchAccount destructures its argument; null rejects the invoke (unreachable through preload, which always sends an object), ipc/riotDataIpc.js:16' },
    async () => {
      for (const payload of [null, 'OC1_1', 5]) {
        const res = await invoke(ch.RIOT_MATCH_DETAILS, payload);
        assert.equal(res.ok, false);
      }
    });

  // lib/riotApi reads the global fetch at call time, and every section of
  // this file installs its own fake, so put this one back before each test.
  const sectionFetch = global.fetch;
  test.beforeEach(() => { global.fetch = sectionFetch; });
});
