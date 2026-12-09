'use strict';

// Game details popup, main-process side: lib/riotApi/matches.js summarizeMatch /
// fetchMatchSummary and the riot:matchDetails handler. Fake fetch, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

const { invoke, userDataDir } = installElectronStub();
stubModule(fromRoot('lib/leagueClient/index.js'), { getCurrentSummoner: async () => ({ signedIn: false }) });

const requests = [];
let matchStatus = 200;
const jsonRes = (status, body) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: () => null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const ME = 'puuid-me';
function participant(i, extra = {}) {
  return {
    puuid: i === 0 ? ME : `p${i}`, teamId: i < 5 ? 100 : 200, win: i < 5,
    riotIdGameName: i === 0 ? 'Belly' : `Player${i}`, riotIdTagline: 'OCE',
    championName: i === 0 ? 'Ahri' : 'Garen', champLevel: 15, teamPosition: i === 0 ? 'MIDDLE' : 'TOP',
    kills: i === 0 ? 8 : 1, deaths: i === 0 ? 0 : 2, assists: 3,
    totalMinionsKilled: 200, neutralMinionsKilled: 10, goldEarned: 12000,
    totalDamageDealtToChampions: i === 0 ? 30000 : 10000, visionScore: 20,
    item0: 3089, item1: 0, item2: 0, item3: 0, item4: 0, item5: 0, item6: 3364,
    summoner1Id: 4, summoner2Id: 14,
    ...extra,
  };
}
const MATCH = {
  metadata: { matchId: 'OC1_123' },
  info: {
    queueId: 420, gameMode: 'CLASSIC', gameDuration: 1800, gameEndTimestamp: 1_700_000_000_000,
    participants: Array.from({ length: 10 }, (_, i) => participant(i)),
    teams: [
      { teamId: 100, win: true, objectives: { tower: { kills: 9 }, dragon: { kills: 3 }, baron: { kills: 1 }, riftHerald: { kills: 1 } } },
      { teamId: 200, win: false, objectives: { tower: { kills: 2 }, dragon: { kills: 1 }, baron: { kills: 0 } } },
    ],
  },
};

global.fetch = async (url) => {
  requests.push(url);
  if (url.includes('/api/versions.json')) return jsonRes(200, ['15.1.1']);
  if (url.includes('/summoner.json')) return jsonRes(200, { data: { SummonerFlash: { id: 'SummonerFlash', key: '4' }, SummonerDot: { id: 'SummonerDot', key: '14' } } });
  if (url.includes('/lol/match/v5/matches/')) return jsonRes(matchStatus, matchStatus === 200 ? MATCH : 'nope');
  throw new Error(`unrouted ${url}`);
};

const riot = require('../lib/riotApi');
const store = require('../lib/store');
const ch = require('../ipcChannels');
require('../ipc/riotDataIpc').registerRiotDataIpc();

test.beforeEach(() => {
  requests.length = 0;
  matchStatus = 200;
  for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
});

test('summarizeMatch: ten players, the account marked, totals and objectives per team', () => {
  const spellKeys = new Map([[4, 'SummonerFlash'], [14, 'SummonerDot']]);
  const m = riot.summarizeMatch(MATCH, ME, '15.1.1', spellKeys);
  assert.equal(m.players.length, 10);
  const me = m.players.find((p) => p.isMe);
  assert.equal(me.name, 'Belly#OCE');
  assert.equal(me.cs, 210);
  assert.equal(me.damage, 30000);
  assert.equal(me.items[0], 'https://ddragon.leagueoflegends.com/cdn/15.1.1/img/item/3089.png');
  assert.equal(me.items[1], null, 'empty slot');
  assert.equal(me.trinket, 'https://ddragon.leagueoflegends.com/cdn/15.1.1/img/item/3364.png');
  assert.deepEqual(me.spells, [
    'https://ddragon.leagueoflegends.com/cdn/15.1.1/img/spell/SummonerFlash.png',
    'https://ddragon.leagueoflegends.com/cdn/15.1.1/img/spell/SummonerDot.png',
  ]);
  assert.equal(m.players.filter((p) => p.isMe).length, 1);
  const blue = m.teams.find((t) => t.teamId === 100);
  assert.deepEqual({ kills: blue.kills, towers: blue.towers, dragons: blue.dragons, barons: blue.barons, win: blue.win }, { kills: 12, towers: 9, dragons: 3, barons: 1, win: true });
  assert.equal(m.durationSec, 1800);
});

test("summarizeMatch names the lane opponent's champion: the other team's player in the same position", () => {
  assert.equal(riot.summarizeMatch(MATCH, ME, 'v', null).opponentChampion, null, 'nobody else plays MIDDLE');
  const participants = MATCH.info.participants.map((p, i) => (i === 5 ? { ...p, teamPosition: 'MIDDLE', championName: 'Syndra' } : p));
  assert.equal(riot.summarizeMatch({ ...MATCH, info: { ...MATCH.info, participants } }, ME, 'v', null).opponentChampion, 'Syndra');
});

test('summarizeMatch tolerates missing/garbage fields', () => {
  const m = riot.summarizeMatch({ info: { participants: [{ puuid: ME, kills: 'x', item0: 'y' }], teams: [{ teamId: 100 }] } }, ME, 'v', null);
  assert.equal(m.players[0].kills, 0);
  assert.equal(m.players[0].items[0], null);
  assert.deepEqual(m.players[0].spells, [null, null]);
  assert.equal(m.teams[0].towers, 0);
  assert.equal(m.players[0].name, 'Player');
});

test('fetchMatchSummary caches per match+account, and needs a key', async () => {
  const first = await riot.fetchMatchSummary({ apiKey: 'k', region: 'oce', matchId: 'OC1_123', puuid: ME });
  const matchCalls = () => requests.filter((u) => u.includes('/lol/match/v5/matches/')).length;
  assert.equal(matchCalls(), 1);
  assert.ok(requests.some((u) => u.includes('sea.api.riotgames.com/lol/match/v5/matches/OC1_123')), 'OCE uses the SEA match host');
  const again = await riot.fetchMatchSummary({ apiKey: 'k', region: 'oce', matchId: 'OC1_123', puuid: ME });
  assert.equal(matchCalls(), 1, 'second open is served from the cache');
  assert.equal(again, first);
  await assert.rejects(riot.fetchMatchSummary({ apiKey: '', region: 'oce', matchId: 'OC1_9', puuid: ME }), /NO_KEY/);
  await assert.rejects(riot.fetchMatchSummary({ apiKey: 'k', region: 'mars', matchId: 'OC1_9', puuid: ME }), /Unknown region/);
});

test('riot:matchDetails validates the match id and uses the stored account', async () => {
  store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-test' });
  store.saveAccounts([{ id: 'a', region: 'oce', cache: { puuid: ME } }, { id: 'nocache', region: 'oce' }]);
  for (const bad of [null, 42, '', '../../x', 'OC1_123/../../y', 'oc1_123', 'OC1_12a']) {
    assert.deepEqual(await invoke(ch.RIOT_MATCH_DETAILS, { id: 'a', matchId: bad }), { ok: false, error: 'BAD_MATCH_ID' }, String(bad));
  }
  assert.deepEqual(await invoke(ch.RIOT_MATCH_DETAILS, { id: 'missing', matchId: 'OC1_5' }), { ok: false, error: 'NOT_FOUND' });
  assert.deepEqual(await invoke(ch.RIOT_MATCH_DETAILS, { id: 'nocache', matchId: 'OC1_5' }), { ok: false, error: 'NOT_FOUND' });
  assert.deepEqual(await invoke(ch.RIOT_MATCH_DETAILS), { ok: false, error: 'BAD_MATCH_ID' });

  const ok = await invoke(ch.RIOT_MATCH_DETAILS, { id: 'a', matchId: 'OC1_777' });
  assert.equal(ok.ok, true);
  assert.equal(ok.match.players.length, 10);

  matchStatus = 404;
  assert.deepEqual(await invoke(ch.RIOT_MATCH_DETAILS, { id: 'a', matchId: 'OC1_778' }), { ok: false, error: 'NOT_FOUND' });
});
