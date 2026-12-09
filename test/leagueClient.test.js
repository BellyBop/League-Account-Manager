'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('League Client API', () => {
  freshWorld();

  // computeRankedLpDelta isn't exported (see QA_REPORT.md, "testability"), so
  // these tests drive it the only way the app does: through successive
  // getCurrentSummoner() polls against a fake LCU. Nothing here opens a socket.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { stubModule, fromRoot, makeTempDir, flush } = require('./helpers/stubs');

  const leagueDir = makeTempDir('lam-lcu-');
  fs.writeFileSync(path.join(leagueDir, 'lockfile'), 'LeagueClient:1234:50000:secretpw:https');

  // --- fake LCU ---------------------------------------------------------------
  const lcu = {
    running: true,
    phase: 'None',
    rankedQueue: [],     // successive current-ranked-stats responses (last one repeats)
    rankedFails: false,
    eog: null,
    summoner: { puuid: 'puuid-1', gameName: 'Tester', tagLine: 'OCE', summonerLevel: 30, profileIconId: 1 },
    regionLocale: null, // /riotclient/region-locale body; null -> 404
    calls: [],
  };

  function respond(status, body) {
    // 2xx bodies are JSON (the LCU returns a quoted string for the phase); errors are plain text.
    return Promise.resolve({ status, body: status >= 200 && status < 300 ? JSON.stringify(body) : String(body) });
  }

  stubModule(fromRoot('lib/riotClient.js'), {
    readInstallManifest: () => (lcu.running ? { associated_client: { [leagueDir]: 'x' } } : null),
    localApiRequest: (lockfile, method, endpoint) => {
      assert.equal(lockfile.password, 'secretpw');
      lcu.calls.push(endpoint);
      switch (endpoint) {
        case '/lol-gameflow/v1/gameflow-phase':
          return respond(200, lcu.phase);
        case '/lol-ranked/v1/current-ranked-stats': {
          if (lcu.rankedFails) return respond(503, 'nope');
          const next = lcu.rankedQueue.length > 1 ? lcu.rankedQueue.shift() : lcu.rankedQueue[0];
          return respond(200, { queueMap: next || {} });
        }
        case '/lol-end-of-game/v1/eog-stats-block':
          return lcu.eog ? respond(200, lcu.eog) : respond(404, 'none');
        case '/lol-summoner/v1/current-summoner':
          return respond(200, lcu.summoner);
        case '/riotclient/region-locale':
          return lcu.regionLocale ? respond(200, lcu.regionLocale) : respond(404, 'not found');
        default:
          return respond(404, 'not found'); // inventory endpoints etc.
      }
    },
    findRiotClientPath: () => null,
    readRiotClientLockfile: () => null,
    endRiotClientSession: async () => ({ ok: true }),
  });

  const { getCurrentSummoner, normalizeRestrictions, parseUserInfo } = require('../lib/leagueClient');

  // --- helpers ------------------------------------------------------------------
  const entry = (tier, division, leaguePoints, wins, losses) => ({ tier, division, leaguePoints, wins, losses });

  async function resetClient() {
    lcu.running = false;
    await getCurrentSummoner(false); // no lockfile -> module state resets
    lcu.running = true;
    lcu.phase = 'None';
    lcu.rankedQueue = [];
    lcu.rankedFails = false;
    lcu.eog = null;
    lcu.regionLocale = null;
    lcu.calls = [];
  }

  // Runs `fn` while repeatedly advancing mocked setTimeout, so the 3s retry
  // sleeps inside computeRankedLpDelta complete instantly.
  async function withFastTimers(t, fn) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let done = false;
    const p = fn().finally(() => { done = true; });
    for (let i = 0; i < 50 && !done; i++) {
      await flush();
      t.mock.timers.tick(3000);
    }
    return p;
  }

  // Plays one full game: lobby -> in progress (pre snapshot) -> post game.
  async function playGame(t, { pre, post, eog }) {
    lcu.phase = 'ChampSelect';
    await getCurrentSummoner(false);
    lcu.phase = 'InProgress';
    lcu.rankedQueue = [pre];
    await getCurrentSummoner(false);
    lcu.phase = 'PreEndOfGame';
    lcu.rankedQueue = Array.isArray(post) ? [...post] : [post];
    lcu.eog = eog;
    return withFastTimers(t, () => getCurrentSummoner(false));
  }

  const soloEog = { ranked: true, queueType: 'RANKED_SOLO_5x5', gameId: 711746041 };

  test.beforeEach(async (t) => {
    t.mock.method(console, 'log', () => {});
    await resetClient();
  });

  test('a normal Solo win reports the raw LP gain', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'II', 62, 11, 10) },
      eog: soloEog,
    });
    assert.equal(res.gameJustEnded, true);
    assert.equal(res.signedIn, true);
    assert.deepEqual(
      { queue: res.lpDelta.queue, lpChange: res.lpDelta.lpChange, remake: res.lpDelta.remake, promoted: res.lpDelta.promoted, gameId: res.lpDelta.gameId },
      { queue: 'solo', lpChange: 22, remake: false, promoted: false, gameId: 711746041 }
    );
  });

  test('a Flex game diffs only the Flex entry from an all-queue snapshot', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10), RANKED_FLEX_SR: entry('SILVER', 'I', 50, 3, 3) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10), RANKED_FLEX_SR: entry('SILVER', 'I', 33, 3, 4) },
      eog: { ranked: true, queueType: 'RANKED_FLEX_SR', gameId: 5 },
    });
    assert.equal(res.lpDelta.queue, 'flex');
    assert.equal(res.lpDelta.lpChange, -17);
  });

  test('a Ranked 5s game (unknown queueType) is tracked as fives with its gameId', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10), RANKED_PREMADE_5x5: entry('IRON', 'I', 10, 1, 0) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10), RANKED_PREMADE_5x5: entry('IRON', 'I', 35, 2, 0) },
      eog: { ranked: true, queueType: 'RANKED_PREMADE_5x5', gameId: 99 },
    });
    assert.equal(res.lpDelta.queue, 'fives');
    assert.equal(res.lpDelta.queueType, 'RANKED_PREMADE_5x5');
    assert.equal(res.lpDelta.gameId, 99);
    assert.equal(res.lpDelta.lpChange, 25);
  });

  test('a TFT queueType is never recorded', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_TFT: entry('GOLD', 'II', 40, 10, 10) },
      post: { RANKED_TFT: entry('GOLD', 'II', 60, 11, 10) },
      eog: { ranked: true, queueType: 'RANKED_TFT', gameId: 1 },
    });
    assert.equal(res.lpDelta, null);
  });

  test('a non-ranked game reports no delta', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) },
      eog: { ranked: false, queueType: 'NORMAL', gameId: 1 },
    });
    assert.equal(res.gameJustEnded, true);
    assert.equal(res.lpDelta, null);
  });

  test('promotion: lpChange is null, promoted flag set, pre/post kept for the rankValue fallback', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'I', 90, 10, 10) },
      post: { RANKED_SOLO_5x5: entry('PLATINUM', 'IV', 8, 11, 10) },
      eog: soloEog,
    });
    assert.equal(res.lpDelta.lpChange, null);
    assert.equal(res.lpDelta.promoted, true);
    assert.equal(res.lpDelta.demoted, false);
    assert.equal(res.lpDelta.post.tier, 'PLATINUM');
  });

  test('demotion is flagged', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('PLATINUM', 'IV', 0, 10, 10) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'I', 75, 10, 11) },
      eog: soloEog,
    });
    assert.equal(res.lpDelta.demoted, true);
    assert.equal(res.lpDelta.lpChange, null);
  });

  test('remake: record never moves after the retries -> remake:true', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) },
      eog: soloEog,
    });
    assert.equal(res.lpDelta.remake, true);
    assert.equal(res.lpDelta.lpChange, null);
    const rankedReads = lcu.calls.filter((c) => c === '/lol-ranked/v1/current-ranked-stats').length;
    assert.equal(rankedReads, 1 /* Decay, read on sign-in */ + 1 /* pre */ + 4 /* post + 3 retries */);
  });

  test('record updated before LP: keeps retrying until the LP lands', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) },
      post: [
        { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 11) }, // loss counted, LP not yet
        { RANKED_SOLO_5x5: entry('GOLD', 'II', 21, 10, 11) },
      ],
      eog: soloEog,
    });
    assert.equal(res.lpDelta.lpChange, -19);
    assert.equal(res.lpDelta.remake, false);
  });

  test('a genuine 0 LP result (e.g. loss at 0 LP with demotion protection) is reported as 0 after retries', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'IV', 0, 10, 10) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'IV', 0, 10, 11) },
      eog: soloEog,
    });
    assert.equal(res.lpDelta.lpChange, 0);
    assert.equal(res.lpDelta.remake, false);
  });

  test('no pre-game snapshot (app opened mid-game) -> no delta', async (t) => {
    lcu.phase = 'InProgress';
    lcu.rankedFails = true; // snapshot fails
    await getCurrentSummoner(false);
    lcu.rankedFails = false;
    lcu.phase = 'EndOfGame';
    lcu.eog = soloEog;
    lcu.rankedQueue = [{ RANKED_SOLO_5x5: entry('GOLD', 'II', 62, 11, 10) }];
    const res = await withFastTimers(t, () => getCurrentSummoner(false));
    assert.equal(res.gameJustEnded, true);
    assert.equal(res.lpDelta, null);
  });

  test('the pre-game snapshot is one-shot: a second game end without a new start reports nothing', async (t) => {
    const first = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'II', 60, 11, 10) },
      eog: soloEog,
    });
    assert.equal(first.lpDelta.lpChange, 20);
    lcu.phase = 'Lobby';
    const next = await getCurrentSummoner(false);
    assert.equal(next.gameJustEnded, false);
    assert.equal(next.lpDelta, null);
  });

  test('eog stats never become available -> no delta (and the game is lost)', async (t) => {
    const res = await playGame(t, {
      pre: { RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) },
      post: { RANKED_SOLO_5x5: entry('GOLD', 'II', 60, 11, 10) },
      eog: null,
    });
    assert.equal(res.gameJustEnded, true);
    assert.equal(res.lpDelta, null);
  });

  test('a transient null phase at game end does not hide the transition', async (t) => {
    lcu.phase = 'InProgress';
    lcu.rankedQueue = [{ RANKED_SOLO_5x5: entry('GOLD', 'II', 40, 10, 10) }];
    await getCurrentSummoner(false);
    lcu.phase = 42; // not a string -> treated as unknown (null)
    const blip = await getCurrentSummoner(false);
    assert.equal(blip.gameJustEnded, false);
    lcu.phase = 'Lobby';
    const after = await getCurrentSummoner(false);
    assert.equal(after.gameJustEnded, true, 'the blip keeps the last real phase, so the game end is still seen');
  });

  test('client not running -> signedIn false and no delta', async () => {
    lcu.running = false;
    const res = await getCurrentSummoner(false);
    assert.deepEqual(res, { signedIn: false, gameJustEnded: false, lpDelta: null, standing: null });
  });

  test('normalizeRestrictions: classifies, converts second-based expiry, drops expired and other-game penalties', () => {
    const now = 1_800_000_000_000;
    const out = normalizeRestrictions({ ban: { restrictions: [
      { type: 'TEXT_CHAT_RESTRICTION', scope: 'lol', reason: 'X', dat: { expirationMillis: now + 1000 } },
      { type: 'TIME_BAN', scope: 'lol', dat: { expirationMillis: now - 1 } },
      { type: 'PERMANENT_BAN', scope: 'valorant' },
      { type: 'TIME_BAN', scope: 'riot', exp: Math.floor(now / 1000) + 60 },
      { type: 'PERMANENT_BAN' },
      { type: 'QUEUE_LOCKOUT', dat: { gameData: { gamesRemaining: 3 } } },
    ] } }, now);
    assert.deepEqual(out.map((r) => r.kind), ['chat', 'suspension', 'permaban', 'queue']);
    assert.equal(out[0].expiresAt, now + 1000);
    assert.equal(out[1].expiresAt, (Math.floor(now / 1000) + 60) * 1000);
    assert.equal(out[2].expiresAt, null);
    assert.equal(out[3].gamesRemaining, 3);
    assert.deepEqual(normalizeRestrictions({ ban: { restrictions: [] } }, now), []);
    assert.deepEqual(normalizeRestrictions({}, now), []);
  });

  test('parseUserInfo: reads the LCU JWT wrapper and the Riot Client plain JSON alike', () => {
    const payload = { sub: 'p', ban: { restrictions: [] } };
    const jwt = 'h.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.s';
    assert.deepEqual(parseUserInfo(JSON.stringify({ userInfo: jwt })), payload);
    assert.deepEqual(parseUserInfo(JSON.stringify(payload)), payload);
    assert.deepEqual(parseUserInfo({ userInfo: JSON.stringify(payload) }), payload);
    assert.equal(parseUserInfo('garbage'), null);
  });

  test('normalizeRestrictions: a real captured suspension (internal REPUTATION_* entries hidden)', () => {
    const now = 1795940000000;
    const gd = { productName: 'lol', gameLocation: 'OC1', triggerGameId: '1', additionalGameIds: [] };
    const r = (type, exp) => ({ type, reason: 'INAPPROPRIATE_TEXT', scope: 'lol', dat: { expirationMillis: exp, gameLocation: 'OC1', gameData: gd } });
    const out = normalizeRestrictions({ ban: { restrictions: [
      r('REPUTATION_LIMIT', 0),
      r('TEXT_CHAT_RESTRICTION', 1796292269160),
      r('TIME_BAN', 1795946669193),
      r('REPUTATION_LOCK_DARK_LAUNCH', 1796292269258),
      r('VOICE_CHAT_MUTED', 1796292269291),
    ] } }, now);
    assert.deepEqual(out.map((x) => [x.kind, x.type, x.expiresAt]), [
      ['chat', 'TEXT_CHAT_RESTRICTION', 1796292269160],
      ['suspension', 'TIME_BAN', 1795946669193],
      ['chat', 'VOICE_CHAT_MUTED', 1796292269291],
    ]);
  });

  test('League open on its ban screen (not logged in) -> standing still read from the Riot Client', async () => {
    lcu.running = true;
    const saved = lcu.summoner;
    lcu.summoner = null; // current-summoner answers with no puuid
    try {
      const res = await getCurrentSummoner(false);
      assert.equal(res.signedIn, false);
      assert.ok('standing' in res);
      assert.ok(!lcu.calls.includes('/lol-honor-v2/v1/profile'), 'League honor is not trusted while logged out');
    } finally {
      lcu.summoner = saved;
    }
  });

  test('the signed-in summoner carries the Region of the League Client', async () => {
    const cases = [
      [{ region: 'OC1', locale: 'en_AU', webRegion: 'oce' }, 'oce'],
      [{ region: 'EUW', locale: 'en_GB', webRegion: 'euw' }, 'euw'],
      [{ region: 'NA', locale: 'en_US' }, 'na'],
      [{ region: 'LA1', locale: 'es_MX' }, 'lan'],
      [{ region: 'PBE', locale: 'en_US', webRegion: 'pbe' }, null],
      [null, null],
    ];
    for (const [regionLocale, expected] of cases) {
      await resetClient();
      lcu.regionLocale = regionLocale;
      const res = await getCurrentSummoner(false);
      assert.equal(res.signedIn, true);
      assert.equal(res.region, expected, JSON.stringify(regionLocale));
    }
  });

  // Decay (GLOSSARY.md). The warnings object's shape is from a live 2026-12
  // client on a Diamond III Account:
  // "warnings":{"daysUntilDecay":12,"demotionWarning":0,"displayDecayWarning":false,"timeUntilInactivityStatusChanges":-1}
  const warned = (tier, daysUntilDecay) => ({
    ...entry(tier, 'III', 7, 215, 195),
    queueType: 'RANKED_SOLO_5x5',
    warnings: { daysUntilDecay, demotionWarning: 0, displayDecayWarning: false, timeUntilInactivityStatusChanges: -1 },
  });

  test('Days Until Decay is read for a Diamond+ Solo/Duo entry', async () => {
    await resetClient();
    lcu.rankedQueue = [{ RANKED_SOLO_5x5: warned('DIAMOND', 12), RANKED_FLEX_SR: warned('MASTER', 3) }];
    const res = await getCurrentSummoner(false);
    assert.equal(res.decay.daysUntilDecay, 12, 'Solo/Duo only, never Flex');
    assert.equal(typeof res.decay.readAt, 'number');
  });

  test('no Decay reading below Diamond, without a warnings object, or when the read fails', async () => {
    for (const queueMap of [
      { RANKED_SOLO_5x5: warned('EMERALD', 12) },
      { RANKED_SOLO_5x5: entry('DIAMOND', 'IV', 0, 1, 1) },
      { RANKED_SOLO_5x5: { ...warned('DIAMOND', 12), warnings: { daysUntilDecay: -1 } } },
      { RANKED_FLEX_SR: warned('DIAMOND', 12) },
    ]) {
      await resetClient();
      lcu.rankedQueue = [queueMap];
      assert.equal((await getCurrentSummoner(false)).decay, null, JSON.stringify(queueMap));
    }
    await resetClient();
    lcu.rankedFails = true;
    assert.equal((await getCurrentSummoner(false)).decay, null);
  });

  test('Days Until Decay is re-read on sign-in and on a forced refresh, not every poll', async () => {
    await resetClient();
    lcu.rankedQueue = [{ RANKED_SOLO_5x5: warned('DIAMOND', 12) }];
    await getCurrentSummoner(false);
    lcu.rankedQueue = [{ RANKED_SOLO_5x5: warned('DIAMOND', 13) }];
    lcu.calls = [];
    const again = await getCurrentSummoner(false);
    assert.equal(again.decay.daysUntilDecay, 12, 'the poll right after keeps the cached reading');
    assert.ok(!lcu.calls.includes('/lol-ranked/v1/current-ranked-stats'));
    assert.equal((await getCurrentSummoner(true)).decay.daysUntilDecay, 13, 'a forced refresh reads again');
  });
});

describe('League Client API: empty inventory lists', () => {
  freshWorld();

  // Fifth QA pass: lib/leagueClient/inventory.js inventory reads that feed N30's
  // skinsLoaded flag, against a fake LCU (no sockets). A list the client
  // genuinely returns empty must come through as [] ("loaded, none"), not
  // null ("unknown").

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { stubModule, fromRoot, makeTempDir } = require('./helpers/stubs');

  const leagueDir = makeTempDir('lam-lcu5-');
  fs.writeFileSync(path.join(leagueDir, 'lockfile'), 'LeagueClient:1234:50000:pw:https');

  const lcu = { running: true, champions: null, skins: null, puuid: 'p1' };
  const respond = (status, body) => Promise.resolve({ status, body: status >= 200 && status < 300 ? JSON.stringify(body) : String(body) });

  stubModule(fromRoot('lib/riotClient.js'), {
    readInstallManifest: () => (lcu.running ? { associated_client: { [leagueDir]: 'x' } } : null),
    localApiRequest: (_lockfile, _method, endpoint) => {
      if (endpoint === '/lol-gameflow/v1/gameflow-phase') return respond(200, 'None');
      if (endpoint === '/lol-summoner/v1/current-summoner') return respond(200, { puuid: lcu.puuid, summonerId: 77, gameName: 'A', tagLine: '1' });
      if (endpoint === '/lol-inventory/v1/wallet/lol_blue_essence,RP') return respond(200, { lol_blue_essence: 100, RP: 0 });
      if (endpoint.endsWith('/champions-minimal')) return lcu.champions ? respond(200, lcu.champions) : respond(404, 'warming');
      if (endpoint.endsWith('/skins-minimal')) return lcu.skins ? respond(200, lcu.skins) : respond(404, 'warming');
      return respond(404, 'not found');
    },
    findRiotClientPath: () => null,
    endRiotClientSession: async () => ({ ok: true }),
  });

  const { getCurrentSummoner } = require('../lib/leagueClient');

  const champList = [{ id: 1, ownership: { owned: true } }, { id: 2, ownership: { owned: true } }];
  const baseSkinsOnly = [{ id: 1000, isBase: true, ownership: { owned: true } }, { id: 2000, isBase: true, ownership: { owned: true } }];

  test.beforeEach(async (t) => {
    t.mock.method(console, 'log', () => {});
    lcu.running = false;
    await getCurrentSummoner(false); // resets module state
    lcu.running = true;
    lcu.champions = null;
    lcu.skins = null;
  });

  test('an account with 0 skins read in one go reports ownedSkins: []', async () => {
    lcu.champions = champList;
    lcu.skins = baseSkinsOnly;
    const res = await getCurrentSummoner(true);
    assert.deepEqual(res.inventory.ownedChampionIds, [1, 2]);
    assert.deepEqual(res.inventory.ownedSkins, []);
  });

  test(
    'an account with 0 skins whose first read was wallet-only still reports ownedSkins: [] once the lists load',
    { todo: 'BUG (Low, N45): mergeInventory pickList (lib/leagueClient/inventory.js:48, 53) treats an empty fresh list as "nothing new" and keeps the cached null, so after a warming-up first read a 0-skin account reports ownedSkins: null for the rest of the session; leagueClientIpc then never sets skinsLoaded and Find calls its skins unknown (safe direction)' },
    async () => {
      lcu.puuid = 'p2'; // the inventory cache is per puuid and outlives a client restart
      const first = await getCurrentSummoner(true); // champions/skins still warming: wallet only
      assert.equal(first.inventory.ownedSkins, null);
      lcu.champions = champList;
      lcu.skins = baseSkinsOnly;
      const res = await getCurrentSummoner(true);
      assert.deepEqual(res.inventory.ownedChampionIds, [1, 2]);
      assert.deepEqual(res.inventory.ownedSkins, []);
    }
  );
});

describe('League Client API: Loot', () => {
  freshWorld();

  // Loot (GLOSSARY.md) read from /lol-loot/v1/player-loot in the same pass as
  // the wallet. Fixture entries use the field shape of a live 2026-12 client
  // sample (lootId, type, displayCategories, count, localizedName, itemDesc);
  // that sample confirmed chests, champion/skin shards and the CURRENCY_*
  // pattern, and showed the client omits zero-count items. The essence, key
  // and event-token ids are the expected ones, not yet seen live.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { stubModule, fromRoot, makeTempDir } = require('./helpers/stubs');

  const leagueDir = makeTempDir('lam-loot-');
  fs.writeFileSync(path.join(leagueDir, 'lockfile'), 'LeagueClient:1234:50000:pw:https');

  const lcu = { running: true, puuid: 'p1', loot: null, lootStatus: 200, wallet: { lol_blue_essence: 4396, RP: 28 } };
  const respond = (status, body) => Promise.resolve({ status, body: status >= 200 && status < 300 ? JSON.stringify(body) : String(body) });

  stubModule(fromRoot('lib/riotClient.js'), {
    readInstallManifest: () => (lcu.running ? { associated_client: { [leagueDir]: 'x' } } : null),
    localApiRequest: (_lockfile, _method, endpoint) => {
      if (endpoint === '/lol-gameflow/v1/gameflow-phase') return respond(200, 'None');
      if (endpoint === '/lol-summoner/v1/current-summoner') return respond(200, { puuid: lcu.puuid, summonerId: 77, gameName: 'A', tagLine: '1' });
      if (endpoint === '/lol-inventory/v1/wallet/lol_blue_essence,RP') return respond(200, lcu.wallet);
      if (endpoint.endsWith('/champions-minimal')) return respond(200, [{ id: 1, ownership: { owned: true } }]);
      if (endpoint.endsWith('/skins-minimal')) return respond(200, []);
      if (endpoint === '/lol-loot/v1/player-loot') return lcu.lootStatus === 200 ? respond(200, lcu.loot) : respond(lcu.lootStatus, 'loot down');
      return respond(404, 'not found');
    },
    findRiotClientPath: () => null,
    endRiotClientSession: async () => ({ ok: true }),
  });

  const { getCurrentSummoner } = require('../lib/leagueClient');

  const item = (lootId, type, displayCategories, count, localizedName = '', itemDesc = '') =>
    ({ lootId, lootName: lootId, type, displayCategories, count, localizedName, itemDesc, isRental: type.endsWith('_RENTAL') });
  const fullLoot = [
    item('CHAMPION_RENTAL_18', 'CHAMPION_RENTAL', 'CHAMPION', 1, '', 'Tristana'),
    item('CHAMPION_RENTAL_40', 'CHAMPION_RENTAL', 'CHAMPION', 2, '', 'Janna'),
    item('CHAMPION_523', 'CHAMPION', 'CHAMPION', 1, '', 'Aphelios'),
    item('CHAMPION_SKIN_RENTAL_950011', 'SKIN_RENTAL', 'SKIN', 1, '', 'PROJECT: Naafiri'),
    item('CHAMPION_SKIN_72005', 'SKIN', 'SKIN', 1, '', 'Cosmic Sting Skarner'),
    item('STATSTONE_66600525', 'STATSTONE', 'ETERNALS', 1, "Kog'Maw - Series 2"),
    item('WARD_SKIN_RENTAL_122', 'WARDSKIN_RENTAL', 'WARDSKIN', 1, '', 'Trained Dragon Ward'),
    item('CHEST_champion_mastery', 'CHEST', 'CHEST', 1),
    item('CHEST_generic', 'CHEST', 'CHEST', 2),
    item('CURRENCY_champion', 'CURRENCY', '', 4396),
    item('CURRENCY_RP', 'CURRENCY', '', 28, 'RP'),
    item('CURRENCY_cosmetic', 'CURRENCY', '', 1250),
    item('CURRENCY_mythic', 'CURRENCY', '', 10),
    item('MATERIAL_key', 'MATERIAL', '', 3),
    item('MATERIAL_key_fragment', 'MATERIAL', '', 2),
    item('MATERIAL_486', 'MATERIAL', '', 640, 'Spirit Blossom Tokens'),
  ];

  test.beforeEach(async (t) => {
    t.mock.method(console, 'log', () => {});
    lcu.running = false;
    await getCurrentSummoner(false); // resets module state
    lcu.running = true;
    lcu.puuid = `p${Math.random()}`; // the inventory cache is per puuid and outlives a client restart
    lcu.loot = fullLoot;
    lcu.lootStatus = 200;
  });

  test('player loot is mapped to the fixed Loot item set', async () => {
    const res = await getCurrentSummoner(true);
    const { fetchedAt, ...loot } = res.inventory.loot;
    assert.equal(typeof fetchedAt, 'number');
    assert.deepEqual(loot, {
      orangeEssence: 1250,
      mythicEssence: 10,
      keys: 3,
      keyFragments: 2,
      chests: 3,
      eventTokens: 640,
      eventTokenName: 'Spirit Blossom Tokens',
      championShards: 4,
      skinShards: 2,
    });
  });

  test('items the client leaves out count as 0, and no event token is null', async () => {
    lcu.loot = fullLoot.filter((l) => l.type === 'CURRENCY' && l.lootId !== 'CURRENCY_cosmetic');
    const { fetchedAt, ...loot } = (await getCurrentSummoner(true)).inventory.loot;
    assert.deepEqual(loot, {
      orangeEssence: 0, mythicEssence: 10, keys: 0, keyFragments: 0, chests: 0,
      eventTokens: null, eventTokenName: null, championShards: 0, skinShards: 0,
    });
  });

  test('a failed Loot read leaves BE/RP intact and reports no Loot', async () => {
    lcu.lootStatus = 503;
    const { inventory } = await getCurrentSummoner(true);
    assert.equal(inventory.blueEssence, 4396);
    assert.equal(inventory.riotPoints, 28);
    assert.equal(inventory.loot, null);
  });

  test('a failed Loot read after a good one keeps the last Loot', async () => {
    await getCurrentSummoner(true);
    lcu.lootStatus = 503;
    const { inventory } = await getCurrentSummoner(true);
    assert.equal(inventory.loot.keys, 3);
  });
});
