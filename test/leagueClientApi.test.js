'use strict';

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
      default:
        return respond(404, 'not found'); // inventory endpoints etc.
    }
  },
  findRiotClientPath: () => null,
  endRiotClientSession: async () => ({ ok: true }),
});
stubModule(fromRoot('lib/eogDebug.js'), { appendPhaseTrace: () => {}, saveEogDebugSnapshot: () => {} });

const { getCurrentSummoner } = require('../lib/leagueClientApi');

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
  assert.equal(rankedReads, 1 /* pre */ + 4 /* post + 3 retries */);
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
  assert.deepEqual(res, { signedIn: false, gameJustEnded: false, eogStats: null, lpDelta: null });
});
