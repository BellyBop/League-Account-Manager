'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('live game IPC', () => {
  freshWorld();

  // live:game handler: which puuid it sends to the Riot API. The League
  // Client's puuid is never accepted by the Riot API ("Exception decrypting"),
  // so the signed-in player must be matched to a card by Riot ID and use that
  // card's API puuid — or be resolved by Riot ID when untracked.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

  const { invoke, userDataDir } = installElectronStub();

  let ctx = null;
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getLiveGameContext: async () => ctx,
    getCurrentSummoner: async () => ({ signedIn: false }),
  });
  const sent = { active: [], resolved: [] };
  stubModule(fromRoot('lib/riotApi/index.js'), {
    fetchActiveGame: async ({ puuid, region }) => {
      sent.active.push([puuid, region]);
      if (!String(puuid).startsWith('api-')) throw new Error(`Exception decrypting ${puuid}`);
      return null; // "starting" — enough to prove the right puuid went out
    },
    fetchRankEntries: async () => [],
    fetchPuuidByRiotId: async ({ gameName, tagLine, region }) => {
      sent.resolved.push([`${gameName}#${tagLine}`, region]);
      return `api-resolved-${gameName}`;
    },
    getChampionCatalogMap: async () => ({ version: 'v', byId: new Map() }),
    getIconData: async () => ({}),
  });

  const store = require('../lib/store');
  const ch = require('../ipcChannels');
  const { resetLiveGameCache } = require('../lib/liveGame');
  require('../ipc/liveGameIpc').registerLiveGameIpc();

  test.beforeEach(() => {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
    sent.active.length = 0;
    sent.resolved.length = 0;
    resetLiveGameCache();
    store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-test', defaultRegion: 'na' });
  });

  test('a tracked account uses its card\'s API puuid and region, matched by Riot ID', async () => {
    store.saveAccounts([{ id: 'a', riotId: 'Belly腹#999', region: 'oce', cache: { puuid: 'api-belly', ign: 'Belly腹#999' } }]);
    ctx = { phase: 'InProgress', puuid: 'client-belly', gameName: 'Belly腹', tagLine: '999' };
    const res = await invoke(ch.LIVE_GAME);
    assert.equal(res.state, 'starting');
    assert.deepEqual(sent.active, [['api-belly', 'oce']]);
    assert.deepEqual(sent.resolved, [], 'no lookup needed');
  });

  test('same Riot ID on two Regions: the Account for the client\'s Region is used', async () => {
    store.saveAccounts([
      { id: 'euw', riotId: 'Main#EUW', region: 'euw', cache: { puuid: 'api-euw' } },
      { id: 'na', riotId: 'Main#EUW', region: 'na', cache: { puuid: 'api-na' } },
    ]);
    ctx = { phase: 'InProgress', puuid: 'client-main', gameName: 'Main', tagLine: 'EUW', region: 'na' };
    await invoke(ch.LIVE_GAME);
    assert.deepEqual(sent.active, [['api-na', 'na']]);
  });

  test('same Riot ID on two Regions and the client\'s Region unknown: neither Account\'s puuid is used', async () => {
    store.saveAccounts([
      { id: 'euw', riotId: 'Main#EUW', region: 'euw', cache: { puuid: 'api-euw' } },
      { id: 'na', riotId: 'Main#EUW', region: 'oce', cache: { puuid: 'api-oce' } },
    ]);
    ctx = { phase: 'InProgress', puuid: 'client-main', gameName: 'Main', tagLine: 'EUW', region: null };
    await invoke(ch.LIVE_GAME);
    assert.deepEqual(sent.resolved, [['Main#EUW', 'na']], 'looked up afresh in the default region');
    assert.deepEqual(sent.active, [['api-resolved-Main', 'na']]);
  });

  test('an Account renamed since it was added is found by its last fetched name', async () => {
    store.saveAccounts([{ id: 'a', riotId: 'Old#1', region: 'euw', cache: { puuid: 'api-renamed', ign: 'New#1' } }]);
    ctx = { phase: 'InProgress', puuid: 'client-new', gameName: 'New', tagLine: '1' };
    await invoke(ch.LIVE_GAME);
    assert.deepEqual(sent.resolved, [], 'tracked: no lookup');
    assert.deepEqual(sent.active, [['api-renamed', 'euw']]);
  });

  test("an untracked account is resolved by Riot ID in the client's Region", async () => {
    store.saveAccounts([]);
    ctx = { phase: 'InProgress', puuid: 'client-x', gameName: 'Someone', tagLine: 'EUW', region: 'euw' };
    await invoke(ch.LIVE_GAME);
    assert.deepEqual(sent.resolved, [['Someone#EUW', 'euw']]);
    assert.deepEqual(sent.active, [['api-resolved-Someone', 'euw']]);
  });

  test("an untracked account with the client's Region unknown is resolved in the default region", async () => {
    store.saveAccounts([]);
    ctx = { phase: 'InProgress', puuid: 'client-x', gameName: 'Someone', tagLine: 'EUW' };
    const res = await invoke(ch.LIVE_GAME);
    assert.equal(res.state, 'starting');
    assert.deepEqual(sent.resolved, [['Someone#EUW', 'na']]);
    assert.deepEqual(sent.active, [['api-resolved-Someone', 'na']]);
  });

  test('the client puuid is never sent to the Riot API', async () => {
    store.saveAccounts([{ id: 'a', riotId: 'Other#1', region: 'oce', cache: { puuid: 'client-belly' } }]);
    ctx = { phase: 'InProgress', puuid: 'client-belly', gameName: 'Belly', tagLine: '999' };
    await invoke(ch.LIVE_GAME);
    for (const [puuid] of sent.active) assert.ok(puuid.startsWith('api-'), puuid);
  });

  test('outside champ select / a game: nothing is looked up', async () => {
    ctx = { phase: 'Lobby', puuid: 'client-x', gameName: 'A', tagLine: 'B' };
    const res = await invoke(ch.LIVE_GAME);
    assert.equal(res.state, 'none');
    assert.equal(sent.active.length + sent.resolved.length, 0);
  });
});

describe('live game IPC: end to end with a fake League Client and Riot API', () => {
  freshWorld();

  // QA6: the live game panel end to end in the main process, with only the
  // edges faked:
  //   fake League Client (lib/riotClient.js stub)  ->  REAL lib/leagueClient/
  //   getLiveGameContext  ->  REAL ipc/liveGameIpc.js  ->  REAL lib/liveGame.js
  //   ->  strict Riot fake (lib/riotApi stub).
  //
  // The Riot fake behaves like the real API: it rejects any puuid that isn't an
  // API puuid ("api-...") with "Exception decrypting", the way Riot rejected
  // the League Client's puuid in the bug fixed before this release. The fake
  // League Client puts a "SECRET" marker in every field of every player the
  // client hides in ranked champ select, so any de-anonymization shows up as a
  // marker in the output or in a Riot call.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot, makeTempDir } = require('./helpers/stubs');

  const { invoke, userDataDir } = installElectronStub();

  // --- fake League Client --------------------------------------------------------
  const leagueDir = makeTempDir('lam-qa6-lcu-');
  fs.writeFileSync(path.join(leagueDir, 'lockfile'), 'LeagueClient:1234:50000:pw:https');

  const lcu = {
    phase: 'None',
    queueId: 420,
    gameId: null, // /lol-gameflow/v1/session gameData.gameId (null = absent)
    me: { puuid: 'client-me', gameName: 'Belly腹', tagLine: '999', summonerLevel: 30, profileIconId: 1 },
    champSelect: null,
    regionLocale: { region: 'OC1', locale: 'en_AU', webRegion: 'oce' },
    // Client puuid -> what /lol-summoner/v2/summoners/puuid/ returns.
    summoners: {},
    calls: [],
    methods: [],
  };

  function respond(status, body) {
    return Promise.resolve({ status, body: status >= 200 && status < 300 ? JSON.stringify(body) : String(body) });
  }

  stubModule(fromRoot('lib/riotClient.js'), {
    readInstallManifest: () => ({ associated_client: { [leagueDir]: 'x' } }),
    localApiRequest: (lockfile, method, endpoint) => {
      lcu.calls.push(endpoint);
      lcu.methods.push(method);
      if (endpoint === '/lol-gameflow/v1/gameflow-phase') return respond(200, lcu.phase);
      if (endpoint === '/lol-summoner/v1/current-summoner') return respond(200, lcu.me);
      if (endpoint === '/lol-gameflow/v1/session') return respond(200, { gameData: { queue: { id: lcu.queueId }, ...(lcu.gameId ? { gameId: lcu.gameId } : {}) } });
      if (endpoint === '/lol-champ-select/v1/session') return lcu.champSelect ? respond(200, lcu.champSelect) : respond(404, 'none');
      if (endpoint === '/riotclient/region-locale') return respond(200, lcu.regionLocale);
      if (endpoint.startsWith('/lol-summoner/v2/summoners/puuid/')) {
        const who = lcu.summoners[decodeURIComponent(endpoint.split('/').pop())];
        return who ? respond(200, who) : respond(404, 'no');
      }
      if (endpoint === '/lol-ranked/v1/current-ranked-stats') return respond(200, { queueMap: {} });
      if (endpoint === '/lol-end-of-game/v1/eog-stats-block') return respond(200, { gameId: 1 });
      return respond(404, 'not found');
    },
    findRiotClientPath: () => null,
    endRiotClientSession: async () => ({ ok: true }),
  });

  // --- strict Riot fake -----------------------------------------------------------
  const riotCalls = [];
  const spectator = { byPuuid: {} }; // api puuid -> game (absent = 404 -> null)
  const rankFailures = new Map(); // api puuid -> remaining failures (RATE_LIMITED)
  let keyDead = false;
  const ACCOUNTS = { 'belly腹#999': 'api-me', 'duo#oce': 'api-duo', 'someone#euw': 'api-someone' };

  function requireApiPuuid(puuid) {
    if (!/^api-/.test(String(puuid)) && !/^p\d$/.test(String(puuid))) {
      throw new Error(`Riot API 400: {"status":{"message":"Bad Request - Exception decrypting ${puuid}"}}`);
    }
  }
  const champions = {
    version: '15.1.1',
    byId: new Map([
      [103, { key: 'Ahri', name: 'Ahri' }], [86, { key: 'Garen', name: 'Garen' }], [64, { key: 'LeeSin', name: 'Lee Sin' }],
      [22, { key: 'Ashe', name: 'Ashe' }], [157, { key: 'Yasuo', name: 'Yasuo' }], [238, { key: 'Zed', name: 'Zed' }],
    ]),
  };
  stubModule(fromRoot('lib/riotApi/index.js'), {
    fetchActiveGame: async (args) => {
      riotCalls.push(['active', args]);
      if (spectator.gate) await spectator.gate;
      if (!args.apiKey) throw new Error('NO_KEY');
      if (keyDead) throw new Error('EXPIRED_KEY');
      requireApiPuuid(args.puuid);
      return spectator.byPuuid[`${args.region}:${args.puuid}`] || null;
    },
    fetchRankEntries: async (args) => {
      riotCalls.push(['rank', args]);
      requireApiPuuid(args.puuid);
      if (keyDead) throw new Error('EXPIRED_KEY');
      const left = rankFailures.get(args.puuid) || 0;
      if (left > 0) { rankFailures.set(args.puuid, left - 1); throw new Error('RATE_LIMITED'); }
      return [{ queueType: 'RANKED_SOLO_5x5', tier: 'GOLD', rank: 'II', leaguePoints: 10, wins: 5, losses: 5 }];
    },
    fetchPuuidByRiotId: async (args) => {
      riotCalls.push(['account', args]);
      if (!args.gameName || !args.tagLine) return null;
      const id = ACCOUNTS[`${args.gameName}#${args.tagLine}`.toLowerCase()];
      if (!id) throw new Error('NOT_FOUND');
      return id;
    },
    getChampionCatalogMap: async () => champions,
    getDDragonVersion: async () => '15.1.1',
    getChampionIdSet: async () => new Set([103]),
    profileIconUrl: (v, id) => `https://ddragon.leagueoflegends.com/cdn/${v}/img/profileicon/${id}.png`,
    getIconData: async () => ({ version: '15.1.1', spellKeys: new Map(), runes: new Map() }),
  });

  const store = require('../lib/store');
  const ch = require('../ipcChannels');
  const { resetLiveGameCache } = require('../lib/liveGame');
  const { getCurrentSummoner, getLiveGameContext } = require('../lib/leagueClient');
  require('../ipc/liveGameIpc').registerLiveGameIpc();
  require('../ipc/leagueClientIpc').registerLeagueClientIpc();

  function spectatorGame(gameId, queueId = 420, mePuuid = 'api-me') {
    return {
      gameId, gameQueueConfigId: queueId, gameStartTime: 1_700_000_000_000,
      participants: Array.from({ length: 10 }, (_, i) => ({
        puuid: i === 0 ? mePuuid : `p${i}`, teamId: i < 5 ? 100 : 200, championId: 103,
        riotId: i === 0 ? 'Belly腹#999' : `Game${gameId}Player${i}#OCE`, spell1Id: 4, spell2Id: 14,
        perks: { perkIds: [8112], perkSubStyle: 8300 },
      })),
    };
  }

  // Ranked champ select as the League Client reports it. Everything about the
  // hidden players and the enemies is marked SECRET.
  function rankedChampSelect() {
    return {
      localPlayerCellId: 0,
      myTeam: [
        { cellId: 0, puuid: 'client-me', nameVisibilityType: 'VISIBLE', championId: 103, championPickIntent: 0, assignedPosition: 'middle', summonerId: 1 },
        // Hidden, but the client still sent a puuid (and stray name fields).
        { cellId: 1, puuid: 'client-SECRET-hidden-a', nameVisibilityType: 'HIDDEN', gameName: 'SECRET_A', tagLine: 'SECRET', obfuscatedPuuid: 'SECRET-obf-a', obfuscatedSummonerId: 7, championId: 0, championPickIntent: 86, assignedPosition: 'top' },
        // Hidden the usual way: empty puuid.
        { cellId: 2, puuid: '', nameVisibilityType: 'HIDDEN', gameName: '', tagLine: '', obfuscatedPuuid: 'SECRET-obf-b', summonerId: 0, championId: 64, assignedPosition: 'jungle' },
        // Your visible duo partner.
        { cellId: 3, puuid: 'client-duo', nameVisibilityType: 'VISIBLE', championId: 0, championPickIntent: 22, assignedPosition: 'bottom' },
        // Hidden, no visibility field at all, but no puuid either.
        { cellId: 4, puuid: '', championId: 0, assignedPosition: 'utility', gameName: 'SECRET_C' },
      ],
      theirTeam: [
        { cellId: 5, puuid: 'SECRET-enemy-1', gameName: 'SECRET_ENEMY', tagLine: 'SECRET', championId: 0, championPickIntent: 157 },
        { cellId: 6, puuid: '', championId: 238, championPickIntent: 0 },
        { cellId: 7, puuid: '', championId: 0, championPickIntent: 0 },
      ],
    };
  }

  const quiet = (fn) => async (...a) => {
    const log = console.log;
    console.log = () => {};
    try { return await fn(...a); } finally { console.log = log; }
  };

  test.beforeEach(() => {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
    resetLiveGameCache();
    riotCalls.length = 0;
    lcu.calls.length = 0;
    lcu.methods.length = 0;
    lcu.phase = 'None';
    lcu.queueId = 420;
    lcu.gameId = null;
    lcu.me = { puuid: 'client-me', gameName: 'Belly腹', tagLine: '999', summonerLevel: 30, profileIconId: 1 };
    lcu.champSelect = null;
    lcu.summoners = {
      'client-me': { gameName: 'Belly腹', tagLine: '999' },
      'client-duo': { gameName: 'Duo', tagLine: 'OCE' },
      // If anything ever asks the client about a hidden player, it gets a name.
      'client-SECRET-hidden-a': { gameName: 'SECRET_LOOKUP', tagLine: 'SECRET' },
    };
    spectator.byPuuid = {};
    spectator.gate = null;
    rankFailures.clear();
    keyDead = false;
    store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-test', defaultRegion: 'oce' });
    store.saveAccounts([{ id: 'me', riotId: '  BELLY腹#999 ', region: 'oce', cache: { puuid: 'api-me', ign: 'Belly腹#999' } }]);
  });

  // --- Policy: ranked champ select never de-anonymizes ----------------------------

  test('privacy (Critical if broken): hidden teammates and enemies never reach the client lookups, the Riot API or the output', async () => {
    lcu.phase = 'ChampSelect';
    lcu.champSelect = rankedChampSelect();
    const view = await invoke(ch.LIVE_GAME);
    assert.equal(view.ok, true);
    assert.equal(view.state, 'champSelect');

    // 1) The League Client was only asked to name visible players.
    const lookups = lcu.calls.filter((c) => c.startsWith('/lol-summoner/v2/summoners/puuid/')).map((c) => decodeURIComponent(c.split('/').pop()));
    assert.deepEqual(lookups.sort(), ['client-duo', 'client-me']);
    assert.ok(lcu.methods.every((m) => m === 'GET'), 'live reads are read-only');

    // 2) The Riot API only heard about you (by your API puuid) and the visible duo (by Riot ID).
    const riotArgs = JSON.stringify(riotCalls);
    assert.ok(!/SECRET/.test(riotArgs), `no hidden/enemy data sent to Riot: ${riotArgs}`);
    assert.ok(!/client-/.test(riotArgs), 'no League Client puuid sent to Riot');
    assert.deepEqual(riotCalls.filter(([k]) => k === 'account').map(([, a]) => `${a.gameName}#${a.tagLine}`), ['Duo#OCE']);
    assert.deepEqual(riotCalls.filter(([k]) => k === 'rank').map(([, a]) => a.puuid).sort(), ['api-duo', 'api-me']);

    // 3) Nothing identifying in what the renderer gets.
    const out = JSON.stringify(view);
    assert.ok(!/SECRET/.test(out), `no hidden/enemy identity in the view: ${out}`);
    assert.ok(!/client-/.test(out), 'no client puuid in the view');
    const hidden = view.myTeam.filter((p) => p.hidden);
    assert.equal(hidden.length, 3);
    for (const p of hidden) {
      assert.equal(p.name, null);
      assert.equal(p.rank, undefined);
    }
    assert.equal(view.myTeam.find((p) => p.isMe).rank.tier, 'GOLD');
    assert.equal(view.myTeam.find((p) => p.name === 'Duo#OCE').rank.tier, 'GOLD');

    // 4) Enemies: locked-in champions only — never a pick intent, a name or a rank.
    assert.deepEqual(view.enemies.map((e) => e.championName), ['Zed']);
    for (const e of view.enemies) assert.deepEqual(Object.keys(e).sort(), ['championIcon', 'championName']);
    assert.ok(!/Yasuo/.test(out), "an enemy's hover (pick intent) is never shown");
  });

  test('privacy: getLiveGameContext passes on only the fields it needs, nulling a hidden player\'s puuid', async () => {
    lcu.phase = 'ChampSelect';
    lcu.champSelect = rankedChampSelect();
    const ctx = await getLiveGameContext();
    assert.deepEqual(Object.keys(ctx.champSelect).sort(), ['enemyChampionIds', 'myTeam']);
    for (const p of ctx.champSelect.myTeam) assert.deepEqual(Object.keys(p).sort(), ['championId', 'isMe', 'name', 'position', 'puuid']);
    assert.deepEqual(ctx.champSelect.myTeam.map((p) => p.puuid), ['client-me', null, null, 'client-duo', null]);
    assert.deepEqual(ctx.champSelect.enemyChampionIds, [0, 238, 0]);
    assert.ok(!/SECRET/.test(JSON.stringify(ctx)));
  });

  test('privacy: a hidden teammate with no key / dead key is still never named, and enemies stay anonymous', async () => {
    store.saveSettings({ ...store.getSettings(), apiKey: '' });
    lcu.phase = 'ChampSelect';
    lcu.champSelect = rankedChampSelect();
    const view = await invoke(ch.LIVE_GAME);
    assert.ok(!/SECRET/.test(JSON.stringify(view)));
    assert.equal(riotCalls.length, 0, 'no key: no Riot calls at all');
  });

  // --- Every gameflow phase --------------------------------------------------------

  test('every gameflow phase: panel state, and no Riot/champ-select reads outside live phases', async () => {
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    lcu.champSelect = rankedChampSelect();
    const expected = {
      None: 'none', Lobby: 'none', Matchmaking: 'none', ReadyCheck: 'none', ChampSelect: 'champSelect',
      GameStart: 'inGame', InProgress: 'inGame', Reconnect: 'inGame',
      WaitingForStats: 'none', PreEndOfGame: 'none', EndOfGame: 'none',
    };
    for (const [phase, state] of Object.entries(expected)) {
      lcu.phase = phase;
      riotCalls.length = 0;
      lcu.calls.length = 0;
      const view = await invoke(ch.LIVE_GAME);
      assert.equal(view.state, state, phase);
      if (state === 'none') {
        assert.equal(riotCalls.length, 0, `${phase}: no Riot calls`);
        assert.ok(!lcu.calls.includes('/lol-champ-select/v1/session'), `${phase}: champ select not read`);
        assert.ok(!lcu.calls.includes('/lol-gameflow/v1/session'), `${phase}: session not read`);
      }
    }
  });

  test('the live read never consumes the game-end transition that LP capture depends on', quiet(async () => {
    lcu.phase = 'InProgress';
    await getCurrentSummoner();
    lcu.phase = 'EndOfGame';
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    await invoke(ch.LIVE_GAME); // the live panel's own poll runs first
    const next = await getCurrentSummoner();
    assert.equal(next.gameJustEnded, true, 'getCurrentSummoner still sees InProgress -> EndOfGame');
  }));

  // --- Cache across games / accounts ----------------------------------------------

  test('two games in a row with champ select in between: the second game is shown, not the first', async () => {
    lcu.phase = 'InProgress';
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 1);
    lcu.phase = 'ChampSelect';
    lcu.champSelect = rankedChampSelect();
    await invoke(ch.LIVE_GAME);
    lcu.phase = 'InProgress';
    spectator.byPuuid['oce:api-me'] = spectatorGame(2);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 2);
  });

  test('switching accounts mid-session: the new account\'s game, not the cached one', async () => {
    store.saveAccounts([
      { id: 'me', riotId: 'Belly腹#999', region: 'oce', cache: { puuid: 'api-me' } },
      { id: 'alt', riotId: 'Duo#OCE', region: 'oce', cache: { puuid: 'api-duo' } },
    ]);
    lcu.phase = 'InProgress';
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    spectator.byPuuid['oce:api-duo'] = spectatorGame(7, 420, 'api-duo');
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 1);
    lcu.me = { puuid: 'client-duo', gameName: 'Duo', tagLine: 'OCE' };
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 7);
  });

  // The renderer only calls live:game in live phases (updateLivePanel hides the
  // panel without asking main in WaitingForStats/EndOfGame/Lobby/...), so the
  // main-process in-game cache is only ever cleared by a champ select that the
  // 15 s poll happened to observe. TFT (no champ select), or a Practice Tool /
  // custom champ select shorter than one poll, goes straight back to
  // InProgress — and the previous game's cached view (keyed by puuid only, not
  // gameId) is served for up to 90 minutes.
  test('a game with no observed champ select (TFT, quick Practice Tool) after a LoL game shows the new game, not the old roster',
    async () => {
      lcu.phase = 'InProgress';
      spectator.byPuuid['oce:api-me'] = spectatorGame(1);
      assert.equal((await invoke(ch.LIVE_GAME)).gameId, 1);
      // Game 1 ends. The renderer hides the panel in WaitingForStats/EndOfGame/
      // Lobby/Matchmaking/ReadyCheck without calling live:game. A TFT game then
      // starts (no ChampSelect phase); LoL's spectator API has no such game.
      delete spectator.byPuuid['oce:api-me'];
      lcu.queueId = 1100;
      lcu.phase = 'InProgress';
      const view = await invoke(ch.LIVE_GAME);
      assert.notEqual(view.gameId, 1, 'the previous game\'s players must not be shown as the current game');
      // TFT is never in League's live game data: say so (N60), don't wait on it.
      assert.equal(view.state, 'unsupported');
    });

  test('a transient rate limit during the ten rank lookups is retried on a later poll, not pinned for the whole game',
    async () => {
      lcu.phase = 'InProgress';
      spectator.byPuuid['oce:api-me'] = spectatorGame(1);
      rankFailures.set('p3', 1);
      const first = await invoke(ch.LIVE_GAME);
      const p3 = first.teams.flatMap((t) => t.players).find((p) => p.name === 'Game1Player3#OCE');
      assert.equal(p3.rank, undefined, 'unknown on the rate-limited poll (expected)');
      const second = await invoke(ch.LIVE_GAME);
      const again = second.teams.flatMap((t) => t.players).find((p) => p.name === 'Game1Player3#OCE');
      assert.equal(again.rank && again.rank.tier, 'GOLD', 'retried once the limit cleared');
    });

  test('a dead key in game is an error, and is not cached (the next poll tries again)', async () => {
    lcu.phase = 'InProgress';
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    keyDead = true;
    assert.equal((await invoke(ch.LIVE_GAME)).error, 'EXPIRED_KEY');
    keyDead = false;
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 1);
  });

  // --- Matching the signed-in player / regions ---------------------------------------

  test('Riot ID matching is case-insensitive, trims the stored ID, and handles non-ASCII names', async () => {
    lcu.phase = 'InProgress';
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    const view = await invoke(ch.LIVE_GAME);
    assert.equal(view.gameId, 1);
    assert.equal(riotCalls.filter(([k]) => k === 'account').length, 0, 'card matched: no account-v1 lookup');
    assert.ok(riotCalls.every(([, a]) => a.region === 'oce'));
  });

  test('one Riot ID tracked on two Regions: the panel uses the Account for the League Client\'s Region', async () => {
    store.saveAccounts([
      { id: 'oce', riotId: 'Belly腹#999', region: 'oce', cache: { puuid: 'api-me' } },
      { id: 'euw', riotId: 'Belly腹#999', region: 'euw', cache: { puuid: 'api-me-euw' } },
    ]);
    lcu.regionLocale = { region: 'EUW', locale: 'en_GB', webRegion: 'euw' };
    lcu.phase = 'InProgress';
    spectator.byPuuid['euw:api-me-euw'] = spectatorGame(4, 420, 'api-me-euw');
    try {
      const view = await invoke(ch.LIVE_GAME);
      assert.equal(view.gameId, 4);
      assert.ok(riotCalls.every(([, a]) => a.region === 'euw'));
    } finally {
      lcu.regionLocale = { region: 'OC1', locale: 'en_AU', webRegion: 'oce' };
    }
  });

  test('an untracked account in another region is looked up on its own platform (the client knows it)', async () => {
    store.saveAccounts([]);
    lcu.me = { puuid: 'client-someone', gameName: 'Someone', tagLine: 'EUW' };
    lcu.regionLocale = { region: 'EUW', locale: 'en_GB', webRegion: 'euw' };
    lcu.phase = 'InProgress';
    spectator.byPuuid['euw:api-someone'] = spectatorGame(3, 420, 'api-someone');
    try {
      const view = await invoke(ch.LIVE_GAME);
      assert.equal(view.gameId, 3);
      assert.ok(riotCalls.every(([, a]) => a.region === 'euw'));
    } finally {
      lcu.regionLocale = { region: 'OC1', locale: 'en_AU', webRegion: 'oce' };
    }
  });

  // --- QA6 addendum: re-check of the N48 fix (gameId / queue / status reset) ---------

  const statusPoll = quiet(() => invoke(ch.LEAGUE_CLIENT_STATUS));

  test('N48 re-check: ranked -> ranked with no champ select seen, client gives game ids: the second game is fetched', async () => {
    lcu.phase = 'InProgress';
    lcu.gameId = 1;
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 1);
    lcu.gameId = 2;
    spectator.byPuuid['oce:api-me'] = spectatorGame(2);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 2);
  });

  test('N48 re-check: no session gameId (older client), but leagueClient:status saw the game end -> cache reset', async () => {
    lcu.phase = 'InProgress';
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 1);
    lcu.phase = 'EndOfGame';
    await statusPoll();
    lcu.phase = 'InProgress';
    spectator.byPuuid['oce:api-me'] = spectatorGame(2);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 2);
  });

  test('N48 re-check: a status poll during the game does not drop the cache; a cached game costs no Riot calls', async () => {
    lcu.phase = 'InProgress';
    lcu.gameId = 1;
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    await invoke(ch.LIVE_GAME);
    await statusPoll();
    riotCalls.length = 0;
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 1);
    assert.equal(riotCalls.length, 0);
  });

  test('N48 re-check: a live:game still in flight when the status poll resets does not leak game 1 into game 2 (game ids known)', async () => {
    lcu.phase = 'InProgress';
    lcu.gameId = 1;
    let release;
    const gate = new Promise((r) => { release = r; });
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    const slow = riot_gate(gate);
    const pending = invoke(ch.LIVE_GAME); // game 1 lookup, held at the spectator call
    lcu.phase = 'EndOfGame';
    await statusPoll(); // resets while game 1's lookup is still out
    release();
    assert.equal((await pending).gameId, 1); // ...and it writes game 1 into the cache afterwards
    slow.restore();
    lcu.phase = 'InProgress';
    lcu.gameId = 2;
    spectator.byPuuid['oce:api-me'] = spectatorGame(2);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 2, 'game id mismatch -> refetched');
  });

  test('N48 residual (Info): same race with NO session gameId and no later non-live status poll serves game 1 again', async () => {
    // Documents the remaining window; it needs an older client without
    // gameData.gameId AND a lookup that outlives every post-game status poll.
    lcu.phase = 'InProgress';
    let release;
    const gate = new Promise((r) => { release = r; });
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    const slow = riot_gate(gate);
    const pending = invoke(ch.LIVE_GAME);
    lcu.phase = 'EndOfGame';
    await statusPoll();
    release();
    await pending;
    slow.restore();
    lcu.phase = 'InProgress';
    spectator.byPuuid['oce:api-me'] = spectatorGame(2);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 1, 'stale, as documented (one more non-live status poll clears it)');
  });

  test('N48/N60 re-check: TFT never calls Riot; Practice Tool not in spectator -> unsupported; in spectator -> shown', async () => {
    lcu.phase = 'InProgress';
    for (const q of [1090, 1100, 1130, 1160, 1210]) {
      lcu.queueId = q;
      riotCalls.length = 0;
      const v = await invoke(ch.LIVE_GAME);
      assert.equal(v.state, 'unsupported', String(q));
      assert.equal(riotCalls.length, 0, `${q}: no Riot calls`);
    }
    lcu.queueId = 0;
    assert.equal((await invoke(ch.LIVE_GAME)).state, 'unsupported');
    lcu.queueId = -1;
    spectator.byPuuid['oce:api-me'] = spectatorGame(5, 0);
    assert.equal((await invoke(ch.LIVE_GAME)).gameId, 5);
    lcu.queueId = 420;
    delete spectator.byPuuid['oce:api-me'];
    resetLiveGameCache();
    assert.equal((await invoke(ch.LIVE_GAME)).state, 'starting', 'ranked spectator lag is still "starting"');
  });

  test('N54 re-check: a gap is retried next poll, only the gap is re-asked (fake has no rank cache, so all 10 re-run), then the view is pinned', async () => {
    lcu.phase = 'InProgress';
    lcu.gameId = 1;
    spectator.byPuuid['oce:api-me'] = spectatorGame(1);
    rankFailures.set('p3', 1);
    await invoke(ch.LIVE_GAME);
    const second = await invoke(ch.LIVE_GAME);
    assert.equal(second.teams.flatMap((t) => t.players).find((p) => p.name === 'Game1Player3#OCE').rank.tier, 'GOLD');
    riotCalls.length = 0;
    await invoke(ch.LIVE_GAME);
    assert.equal(riotCalls.length, 0, 'complete view pinned');
  });

  // Holds fetchActiveGame open until `gate` resolves (for race tests).
  // (The IPC module destructured lib/riotApi at require time, so the gate lives in the stub.)
  function riot_gate(gate) {
    spectator.gate = gate;
    return { restore: () => { spectator.gate = null; } };
  }
});
