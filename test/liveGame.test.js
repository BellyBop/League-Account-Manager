'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('live game', () => {
  freshWorld();

  // Live game lookup (lib/liveGame.js) with injected fakes, plus the parts of
  // lib/riotApi.js it and the graph tabs rely on: summarizeTimeline and runes in
  // summarizeMatch. No network.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { buildLiveView, rankFromEntries, resetLiveGameCache } = require('../lib/liveGame');
  const riot = require('../lib/riotApi');

  const champions = {
    version: '15.1.1',
    byId: new Map([[103, { key: 'Ahri', name: 'Ahri' }], [86, { key: 'Garen', name: 'Garen' }], [64, { key: 'LeeSin', name: 'Lee Sin' }]]),
  };
  const icons = {
    version: '15.1.1',
    spellKeys: new Map([[4, 'SummonerFlash'], [14, 'SummonerDot']]),
    runes: new Map([[8112, { name: 'Electrocute', icon: 'https://x/e.png' }], [8100, { name: 'Domination', icon: 'https://x/d.png' }], [8300, { name: 'Inspiration', icon: 'https://x/i.png' }]]),
  };
  const entry = (queueType, tier, rank, lp, wins, losses) => ({ queueType, tier, rank, leaguePoints: lp, wins, losses });

  // Real life: the League Client's puuid ("client-...") is never the one the
  // Riot API accepts ("api-..." here, or the spectator's own p0..p9). The fakes
  // enforce that, so code that hands a client puuid to the API fails here just
  // as it did against Riot ("Exception decrypting").
  function makeDeps({ game = null, ranks = {}, failFor = new Set(), keyDead = false, riotIds = {} } = {}) {
    const calls = { active: 0, ranks: [], resolved: [] };
    const assertApi = (puuid) => {
      if (!String(puuid).startsWith('api-') && !/^p\d$/.test(String(puuid))) throw new Error(`Exception decrypting ${puuid}`);
    };
    return {
      calls,
      deps: {
        fetchActiveGame: async ({ puuid }) => { assertApi(puuid); calls.active += 1; return game; },
        resolvePuuid: async ({ gameName, tagLine }) => {
          calls.resolved.push(`${gameName}#${tagLine}`);
          return riotIds[`${gameName}#${tagLine}`] || null;
        },
        fetchRankEntries: async ({ puuid }) => {
          assertApi(puuid);
          calls.ranks.push(puuid);
          if (keyDead) throw new Error('EXPIRED_KEY');
          if (failFor.has(puuid)) throw new Error('Riot API 500');
          return ranks[puuid] || [];
        },
        getChampions: async () => champions,
        getIcons: async () => icons,
      },
    };
  }

  function spectatorGame(queueId = 420) {
    return {
      gameId: 999,
      gameQueueConfigId: queueId,
      gameStartTime: 1_700_000_000_000,
      participants: Array.from({ length: 10 }, (_, i) => ({
        puuid: `p${i}`, teamId: i < 5 ? 100 : 200, championId: i === 0 ? 103 : 86,
        riotId: `Player${i}#OCE`, spell1Id: 4, spell2Id: 14,
        perks: { perkIds: [8112], perkStyle: 8100, perkSubStyle: 8300 },
      })),
    };
  }

  test.beforeEach(() => resetLiveGameCache());

  test('not in champ select or a game -> none', async () => {
    const { deps } = makeDeps();
    for (const ctx of [null, { phase: 'Lobby', puuid: 'me' }, { phase: 'InProgress', puuid: null }, { phase: 'EndOfGame', puuid: 'me' }]) {
      assert.deepEqual(await buildLiveView({ ctx, apiKey: 'k', region: 'oce', deps }), { state: 'none' });
    }
  });

  test('champ select: own team sorted by role, hidden teammates stay hidden, ranks for visible players, enemy picks', async () => {
    const { deps, calls } = makeDeps({
      ranks: {
        'api-me': [entry('RANKED_SOLO_5x5', 'GOLD', 'II', 40, 30, 20)],
        'api-mate': [entry('RANKED_SOLO_5x5', 'IRON', 'I', 1, 1, 1)],
      },
      riotIds: { 'Mate#2': 'api-mate' },
    });
    const view = await buildLiveView({
      ctx: {
        phase: 'ChampSelect', puuid: 'client-me', queueId: 420,
        champSelect: {
          myTeam: [
            { puuid: null, name: null, championId: 86, position: 'bottom', isMe: false },
            { puuid: 'client-me', name: 'Me#1', championId: 103, position: 'middle', isMe: true },
            { puuid: null, name: null, championId: 0, position: 'top', isMe: false },
            { puuid: 'client-mate', name: 'Mate#2', championId: 64, position: 'jungle', isMe: false },
          ],
          enemyChampionIds: [64, 0],
        },
      },
      apiPuuid: 'api-me', apiKey: 'k', region: 'oce', deps,
    });
    assert.equal(view.state, 'champSelect');
    assert.deepEqual(view.myTeam.map((p) => p.position), ['top', 'jungle', 'middle', 'bottom']);
    const me = view.myTeam.find((p) => p.isMe);
    assert.equal(me.championName, 'Ahri');
    assert.equal(me.championIcon, 'https://ddragon.leagueoflegends.com/cdn/15.1.1/img/champion/Ahri.png');
    assert.deepEqual(me.rank, { queue: 'solo', tier: 'GOLD', rank: 'II', lp: 40, wins: 30, losses: 20 });
    assert.equal(view.myTeam.filter((p) => p.hidden).length, 2);
    assert.deepEqual(calls.ranks, ['api-me', 'api-mate'], 'you by your API puuid, a visible teammate via Riot ID; hidden ones never');
    assert.deepEqual(calls.resolved, ['Mate#2'], 'only the visible teammate is resolved by Riot ID');
    assert.equal(view.myTeam.find((p) => p.name === 'Mate#2').rank.tier, 'IRON');
    assert.deepEqual(view.enemies.map((e) => e.championName), ['Lee Sin'], 'unpicked (0) enemy slots are skipped');
  });

  test('champ select without an API key still shows picks; ranks are just unknown', async () => {
    const { deps, calls } = makeDeps();
    const view = await buildLiveView({
      ctx: { phase: 'ChampSelect', puuid: 'client-me', champSelect: { myTeam: [{ puuid: 'client-me', championId: 103, position: '', isMe: true }], enemyChampionIds: [] } },
      apiPuuid: 'api-me', apiKey: '', region: 'oce', deps,
    });
    assert.equal(view.state, 'champSelect');
    assert.equal(view.myTeam[0].rank, undefined);
    assert.equal(calls.ranks.length, 0);
  });

  test('in game: ten players, your team first, spells/runes/ranks, looked up once per game', async () => {
    const ranks = { p0: [entry('RANKED_SOLO_5x5', 'EMERALD', 'II', 26, 191, 183), entry('RANKED_FLEX_SR', 'EMERALD', 'I', 13, 98, 70)] };
    const { deps, calls } = makeDeps({ game: spectatorGame(420), ranks, failFor: new Set(['p7']) });
    const ctx = { phase: 'InProgress', puuid: 'client-xyz', queueId: 420 };
    const view = await buildLiveView({ ctx, apiPuuid: 'p5', apiKey: 'k', region: 'oce', deps });
    assert.equal(view.state, 'inGame');
    assert.equal(view.teams.length, 2);
    assert.equal(view.teams[0].teamId, 200, 'the account (p5) is on team 200, so it comes first');
    assert.equal(view.teams[0].ally, true);
    const p0 = view.teams[1].players.find((p) => p.name === 'Player0#OCE');
    assert.equal(p0.championName, 'Ahri');
    assert.deepEqual(p0.spells, ['https://ddragon.leagueoflegends.com/cdn/15.1.1/img/spell/SummonerFlash.png', 'https://ddragon.leagueoflegends.com/cdn/15.1.1/img/spell/SummonerDot.png']);
    assert.equal(p0.keystone.name, 'Electrocute');
    assert.equal(p0.secondaryTree.name, 'Inspiration');
    assert.equal(p0.rank.tier, 'EMERALD');
    assert.equal(p0.rank.rank, 'II', 'Solo queue game -> Solo/Duo rank');
    const p1 = view.teams[1].players.find((p) => p.name === 'Player1#OCE');
    assert.equal(p1.rank, null, 'no entries -> unranked');
    const p7 = view.teams[0].players.find((p) => p.name === 'Player7#OCE');
    assert.equal(p7.rank, undefined, 'a failed lookup is unknown, not unranked');
    assert.equal(view.startedAt, 1_700_000_000_000);

    // p7's lookup failed, so the view isn't pinned: the next poll tries again.
    await buildLiveView({ ctx, apiPuuid: 'p5', apiKey: 'k', region: 'oce', deps });
    assert.equal(calls.active, 2, 'a view with a missing rank is retried');
  });

  test('in game: once every rank has loaded, the game is not looked up again — until a different game', async () => {
    const { deps, calls } = makeDeps({ game: spectatorGame(420) });
    const ctx = { phase: 'InProgress', puuid: 'client-xyz', queueId: 420, gameId: 999 };
    await buildLiveView({ ctx, apiPuuid: 'p5', apiKey: 'k', region: 'oce', deps });
    await buildLiveView({ ctx, apiPuuid: 'p5', apiKey: 'k', region: 'oce', deps });
    assert.equal(calls.active, 1, 'the spectator lookup is not repeated every poll');
    await buildLiveView({ ctx: { ...ctx, gameId: 1000 }, apiPuuid: 'p5', apiKey: 'k', region: 'oce', deps });
    assert.equal(calls.active, 2, 'a new game id means a fresh lookup');
    await buildLiveView({ ctx: { ...ctx, gameId: 1000, queueId: 440 }, apiPuuid: 'p5', apiKey: 'k', region: 'oce', deps });
    assert.equal(calls.active, 3, 'so does a different queue');
  });

  test('in game: TFT says unsupported without calling Riot; a custom game with no live data says so too', async () => {
    const { deps, calls } = makeDeps({ game: null });
    assert.deepEqual(await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'c', queueId: 1100 }, apiPuuid: 'api-me', apiKey: 'k', region: 'oce', deps }), { state: 'unsupported', queueId: 1100 });
    assert.equal(calls.active, 0);
    assert.deepEqual(await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'c', queueId: -1 }, apiPuuid: 'api-me', apiKey: 'k', region: 'oce', deps }), { state: 'unsupported', queueId: -1 });
    assert.equal(calls.active, 1, 'a custom game is tried first');
  });

  test('in a Flex game the Flex rank is shown', async () => {
    const ranks = { p0: [entry('RANKED_SOLO_5x5', 'EMERALD', 'II', 26, 1, 1), entry('RANKED_FLEX_SR', 'GOLD', 'I', 13, 1, 1)] };
    const { deps } = makeDeps({ game: spectatorGame(440), ranks });
    const view = await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'client-0', queueId: 440 }, apiPuuid: 'p0', apiKey: 'k', region: 'oce', deps });
    assert.equal(view.rankQueue, 'flex');
    assert.equal(view.teams[0].players.find((p) => p.isMe).rank.tier, 'GOLD');
  });

  test('in game: starting (spectator not ready), no key, dead key, spectator error', async () => {
    let { deps } = makeDeps({ game: null });
    assert.deepEqual(await buildLiveView({ ctx: { phase: 'GameStart', puuid: 'client-me' }, apiPuuid: 'api-me', apiKey: 'k', region: 'oce', deps }), { state: 'starting' });
    assert.deepEqual(await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'client-me' }, apiPuuid: 'api-me', apiKey: '', region: 'oce', deps }), { state: 'error', error: 'NO_KEY' });
    assert.deepEqual(
      await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'client-me' }, apiPuuid: null, apiKey: 'k', region: 'oce', deps }),
      { state: 'error', error: 'NOT_FOUND' },
      'without an API puuid it stops, rather than sending the client puuid to Riot'
    );

    ({ deps } = makeDeps({ game: spectatorGame(), keyDead: true }));
    const dead = await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'client-0' }, apiPuuid: 'p0', apiKey: 'k', region: 'oce', deps });
    assert.equal(dead.state, 'inGame', 'the roster still shows');
    assert.equal(dead.rankError, 'EXPIRED_KEY');
    const again = makeDeps({ game: spectatorGame() });
    await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'client-0' }, apiPuuid: 'p0', apiKey: 'k', region: 'oce', deps: again.deps });
    assert.equal(again.calls.active, 1, 'a view with failed ranks was not cached');

    resetLiveGameCache();
    const broken = makeDeps();
    broken.deps.fetchActiveGame = async () => { throw new Error('RATE_LIMITED'); };
    assert.deepEqual(await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'client-0' }, apiPuuid: 'p0', apiKey: 'k', region: 'oce', deps: broken.deps }), { state: 'error', error: 'RATE_LIMITED' });
  });

  test('rankFromEntries picks the queue, falls back to Solo/Duo, ignores tierless entries', () => {
    const list = [entry('RANKED_SOLO_5x5', 'GOLD', 'I', 1, 1, 1), entry('RANKED_FLEX_SR', 'SILVER', 'I', 1, 1, 1)];
    assert.equal(rankFromEntries(list, 'flex').tier, 'SILVER');
    assert.equal(rankFromEntries(list, 'fives').tier, 'GOLD', 'no 5s entry -> Solo/Duo');
    assert.equal(rankFromEntries([{ queueType: 'RANKED_SOLO_5x5' }], 'solo'), null);
    assert.equal(rankFromEntries(null, 'solo'), null);
  });

  test('summarizeTimeline: per-minute gold/XP lead for the account\'s team, and objectives by side', () => {
    const summary = { players: [
      { participantId: 1, teamId: 100, isMe: true },
      { participantId: 2, teamId: 100 },
      { participantId: 6, teamId: 200 },
    ] };
    const frame = (minute, gold, xp, events = []) => ({
      timestamp: minute * 60000,
      participantFrames: {
        1: { participantId: 1, totalGold: gold[0], xp: xp[0] },
        2: { participantId: 2, totalGold: gold[1], xp: xp[1] },
        6: { participantId: 6, totalGold: gold[2], xp: xp[2] },
      },
      events,
    });
    const t = riot.summarizeTimeline({ info: { frames: [
      frame(0, [500, 500, 500], [0, 0, 0]),
      frame(1, [800, 700, 1200], [300, 200, 400], [
        { type: 'ELITE_MONSTER_KILL', monsterType: 'DRAGON', killerTeamId: 100, timestamp: 75000 },
        { type: 'ELITE_MONSTER_KILL', monsterType: 'BARON_NASHOR', killerTeamId: 200, timestamp: 80000 },
        { type: 'BUILDING_KILL', buildingType: 'TOWER_BUILDING', teamId: 200, timestamp: 90000 },
        { type: 'BUILDING_KILL', buildingType: 'INHIBITOR_BUILDING', teamId: 100, timestamp: 95000 },
        { type: 'CHAMPION_KILL', timestamp: 70000 },
      ]),
    ] } }, summary);
    assert.deepEqual(t.points, [{ minute: 0, gold: 500, xp: 0 }, { minute: 1, gold: 300, xp: 100 }]);
    assert.deepEqual(t.objectives.map((o) => [o.kind, o.ally]), [['Dragon', true], ['Baron', false], ['Tower', true], ['Inhibitor', false]]);
    assert.deepEqual(riot.summarizeTimeline(null, { players: [] }), { points: [], objectives: [] });
  });

  test('summarizeMatch includes each player\'s keystone and secondary tree', () => {
    const runes = new Map([[8112, { name: 'Electrocute', icon: 'e.png' }], [8300, { name: 'Inspiration', icon: 'i.png' }]]);
    const m = riot.summarizeMatch({ info: { participants: [{
      puuid: 'me', participantId: 1,
      perks: { styles: [
        { description: 'primaryStyle', style: 8100, selections: [{ perk: 8112 }] },
        { description: 'subStyle', style: 8300, selections: [] },
      ] },
    }, { puuid: 'x', participantId: 2 }], teams: [] } }, 'me', 'v', null, runes);
    assert.deepEqual(m.players[0].keystone, { id: 8112, name: 'Electrocute', icon: 'e.png' });
    assert.deepEqual(m.players[0].secondaryTree, { id: 8300, name: 'Inspiration', icon: 'i.png' });
    assert.equal(m.players[0].participantId, 1);
    assert.equal(m.players[1].keystone, null, 'no perks -> null, not a crash');
  });
});

describe('live game: buildLiveView edge cases', () => {
  freshWorld();

  // QA6: lib/liveGame.js buildLiveView edge cases with strict injected fakes
  // (any non-API puuid is rejected the way Riot rejects it).

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { buildLiveView, resetLiveGameCache } = require('../lib/liveGame');

  const champions = { version: 'v', byId: new Map([[103, { key: 'Ahri', name: 'Ahri' }]]) };
  function deps({ game, ranks = {}, resolve = {} } = {}) {
    const calls = { rank: [], resolve: [], active: 0 };
    const strict = (p) => { if (!/^(api-|p\d+$)/.test(String(p))) throw new Error(`Exception decrypting ${p}`); };
    return {
      calls,
      deps: {
        fetchActiveGame: async ({ puuid }) => { strict(puuid); calls.active += 1; return typeof game === 'function' ? game() : game; },
        fetchRankEntries: async ({ puuid }) => { strict(puuid); calls.rank.push(puuid); return ranks[puuid] || []; },
        resolvePuuid: async ({ gameName, tagLine }) => { calls.resolve.push(`${gameName}#${tagLine}`); return resolve[`${gameName}#${tagLine}`] || null; },
        getChampions: async () => champions,
        getIcons: async () => ({}),
      },
    };
  }
  const entry = (queueType, tier) => ({ queueType, tier, rank: 'I', leaguePoints: 1, wins: 1, losses: 1 });

  test.beforeEach(() => resetLiveGameCache());

  test('bots (no puuid) are named "Bot" and never looked up; a co-op game still shows', async () => {
    const game = {
      gameId: 5, gameQueueConfigId: 870, gameStartTime: 0,
      participants: [
        { puuid: 'api-me', teamId: 100, championId: 103, riotId: 'Me#1' },
        { puuid: null, bot: true, teamId: 200, championId: 103 },
        { puuid: '', bot: true, teamId: 200, championId: 103, riotId: '' },
      ],
    };
    const { deps: d, calls } = deps({ game });
    const view = await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'client-me', queueId: 870 }, apiPuuid: 'api-me', apiKey: 'k', region: 'oce', deps: d });
    assert.equal(view.state, 'inGame');
    assert.deepEqual(calls.rank, ['api-me']);
    assert.deepEqual(view.teams[1].players.map((p) => p.name), ['Bot', 'Bot']);
    assert.equal(view.startedAt, null, 'gameStartTime 0 -> no clock');
    assert.equal(view.rankQueue, 'solo', 'non-ranked queue shows Solo/Duo ranks');
  });

  test('a learned Ranked 5s queue id shows 5s ranks; ARAM / Arena / custom fall back to Solo/Duo', async () => {
    const mk = (queueId) => ({ gameId: queueId, gameQueueConfigId: queueId, participants: [{ puuid: 'api-me', teamId: 100, championId: 103 }] });
    const ranks = { 'api-me': [entry('RANKED_SOLO_5x5', 'GOLD'), entry('RANKED_TEAM_5x5', 'DIAMOND')] };
    for (const [queueId, expectQueue, expectTier] of [[6000, 'fives', 'DIAMOND'], [450, 'solo', 'GOLD'], [1700, 'solo', 'GOLD'], [0, 'solo', 'GOLD'], [-1, 'solo', 'GOLD']]) {
      resetLiveGameCache();
      const { deps: d } = deps({ game: mk(queueId), ranks });
      const view = await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'c', queueId }, apiPuuid: 'api-me', apiKey: 'k', region: 'oce', fivesQueueIds: [6000], deps: d });
      assert.equal(view.rankQueue, expectQueue, String(queueId));
      assert.equal(view.teams[0].players[0].rank.tier, expectTier, String(queueId));
    }
  });

  test('champ select: non-ASCII and spaced Riot IDs are split on the last "#" and resolved as-is', async () => {
    const { deps: d, calls } = deps({ resolve: { 'Belly 腹#999': 'api-b' }, ranks: { 'api-b': [entry('RANKED_SOLO_5x5', 'GOLD')] } });
    const view = await buildLiveView({
      ctx: { phase: 'ChampSelect', puuid: 'client-me', queueId: 420, champSelect: { myTeam: [{ puuid: 'client-b', name: 'Belly 腹#999', championId: 0, position: '', isMe: false }], enemyChampionIds: [] } },
      apiPuuid: null, apiKey: 'k', region: 'oce', deps: d,
    });
    assert.deepEqual(calls.resolve, ['Belly 腹#999']);
    assert.equal(view.myTeam[0].rank.tier, 'GOLD');
  });

  test('champ select: an expired key while resolving stops further lookups and reports it; picks still show', async () => {
    const d = deps().deps;
    let resolves = 0;
    d.resolvePuuid = async () => { resolves += 1; throw new Error('EXPIRED_KEY'); };
    const view = await buildLiveView({
      ctx: { phase: 'ChampSelect', puuid: 'c', queueId: 420, champSelect: { myTeam: [
        { puuid: 'c1', name: 'A#1', championId: 103, position: '', isMe: false },
        { puuid: 'c2', name: 'B#2', championId: 0, position: '', isMe: false },
      ], enemyChampionIds: [103] } },
      apiPuuid: null, apiKey: 'k', region: 'oce', deps: d,
    });
    assert.equal(resolves, 1);
    assert.equal(view.rankError, 'EXPIRED_KEY');
    assert.equal(view.myTeam[0].championName, 'Ahri');
    assert.equal(view.enemies[0].championName, 'Ahri');
  });
});
