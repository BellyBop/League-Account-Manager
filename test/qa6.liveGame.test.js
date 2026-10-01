'use strict';

// QA6: lib/liveGame.js buildLiveView edge cases with strict injected fakes
// (any non-API puuid is rejected the way Riot rejects it).

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLiveView, resetLiveGameCache } = require('../lib/liveGame');
const { loadRenderer } = require('./helpers/rendererVm');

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

test('a Flex/5s game: a player shown with their Solo/Duo rank (fallback) is labelled as such, not as Flex',
  async () => {
    const game = { gameId: 9, gameQueueConfigId: 440, participants: [{ puuid: 'api-me', teamId: 100, championId: 103, riotId: 'Me#1' }] };
    const { deps: d } = deps({ game, ranks: { 'api-me': [entry('RANKED_SOLO_5x5', 'GOLD')] } });
    const view = await buildLiveView({ ctx: { phase: 'InProgress', puuid: 'c', queueId: 440 }, apiPuuid: 'api-me', apiKey: 'k', region: 'oce', deps: d });
    assert.equal(view.rankQueue, 'flex');
    assert.equal(view.teams[0].players[0].rank.queue, 'solo');
    const R = loadRenderer({}, { clearInterval: () => {} });
    R.renderLivePanel({ ok: true, ...view });
    const text = R.byId('liveBody').descendants().map((n) => n.textContent).join(' ');
    assert.match(text, /Solo/, `the fallback is labelled: ${text}`);
  });
