'use strict';

// QA6: lib/riotApi.js live-game and game-details calls against a fetch fake that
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
stubModule(fromRoot('lib/leagueClientApi.js'), { getCurrentSummoner: async () => ({ signedIn: false }) });
stubModule(fromRoot('lib/eogDebug.js'), { saveEogDebugSnapshot: () => {}, appendPhaseTrace: () => {} });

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
