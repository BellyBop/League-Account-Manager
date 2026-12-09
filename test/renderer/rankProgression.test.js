'use strict';

// The rank progression chart (src/renderer/rankProgression.js) and the
// points it's drawn from (rankProgression in src/renderer/dailyData.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, settle } = require('../helpers/rendererVm');

const detailCalls = [];
let detailReply = null;
// Timers run when the test says so, so the wait before a fetch can be stepped.
const timers = [];
const R = loadRenderer({
  getMatchDetails: async (id, matchId) => { detailCalls.push({ id, matchId }); return detailReply; },
  getChampionCatalog: async () => ({ version: '16.23.1', champions: [] }),
}, {
  setTimeout: (fn) => { timers.push(fn); return timers.length; },
  clearTimeout: () => {},
});
const runTimers = () => { while (timers.length) timers.shift()(); };

const today = R.localDayKey();
const day = (n) => R.addDays(today, -n);
const days = (n) => R.dayRange(day(n - 1), today);
const texts = (n) => n.descendants().map((c) => c.textContent).join(' | ');
const classOf = (e) => e.getAttribute('class') || '';

const figures = (over = {}) => ({
  champion: 'Jinx', opponent: 'Lucian', win: true, kills: 11, deaths: 4, assists: 7,
  cs: 245, vision: 15, teamKills: 32, durationSec: 1361, patch: '16.23', ...over,
});
const gameRank = (at, tier, division, lp, over = {}) => ({
  queue: 'solo', at, tier, division, lp, lpChange: null, matchId: null, figures: null, ...over,
});

function seed(records) {
  R.run(`setAccounts([{ id: 'a1', riotId: 'A#1', region: 'oce', cache: null }]); dailyRecords = ${JSON.stringify({ a1: records })}`);
  return R.run('accounts[0]');
}

function view(records, opts = {}) {
  const account = seed(records);
  timers.length = 0;
  return R.rankProgressionView({ account, queue: 'solo', days: days(5), ...opts });
}

// Points the pointer at game i of n (the chart's plot spans x 34..width-12).
function pointAt(el, i, n, width = 640) {
  const svg = el.querySelector('svg');
  svg.getBoundingClientRect = () => ({ left: 0, width });
  const x = 34 + (i / (n - 1)) * (width - 34 - 12);
  svg.querySelectorAll('rect').find((r) => classOf(r) === 'chart-hit').dispatch('mousemove', { clientX: x });
}

test('points: every captured game, plus a saved rank where it differs', () => {
  seed({
    [day(2)]: {
      queues: {},
      rank: { solo: { tier: 'GOLD', division: 'III', lp: 46 }, flex: null },
      gameRanks: [
        gameRank(2000, 'GOLD', 'III', 46),
        gameRank(1000, 'GOLD', 'III', 19),
        { ...gameRank(1500, 'GOLD', 'I', 1), queue: 'flex' },
      ],
    },
    [day(1)]: { queues: {}, rank: { solo: { tier: 'GOLD', division: 'II', lp: 10 }, flex: null } },
  });
  const pts = R.rankProgression('a1', 'solo', days(5));
  assert.deepEqual(JSON.parse(JSON.stringify(pts.map((p) => [p.reading.division, p.reading.lp, Boolean(p.game)]))), [
    ['III', 19, true],
    ['III', 46, true], // the day's saved rank is the same: no extra point
    ['II', 10, false], // games the app didn't see
  ]);
});

const shape = (pts) => JSON.parse(JSON.stringify(pts.map((p) => [p.reading.lp, Boolean(p.game)])));
const g4 = (lp) => ({ tier: 'GOLD', division: 'IV', lp });

test('a rank saved before later games of the day is not drawn after them', () => {
  // Refresh at 14:00 (Gold IV 95), then a captured loss at 16:00 (-25).
  seed({
    [day(1)]: {
      queues: {}, rank: { solo: g4(95) }, rankAt: 1400,
      gameRanks: [gameRank(1300, 'GOLD', 'IV', 95), gameRank(1600, 'GOLD', 'IV', 70, { lpChange: -25 })],
    },
  });
  assert.deepEqual(shape(R.rankProgression('a1', 'solo', days(5))), [[95, true], [70, true]], 'no step back up to the 14:00 rank');
});

test('without the refresh time, a saved rank equal to a reading the chart has is not drawn again', () => {
  // A day saved before rankAt was kept: the saved rank is the rank before the last game.
  seed({
    [day(2)]: { queues: {}, rank: { solo: g4(80) } },
    [day(1)]: {
      queues: {}, rank: { solo: g4(80) },
      gameRanks: [gameRank(1600, 'GOLD', 'IV', 55, { lpChange: -25 })],
    },
  });
  assert.deepEqual(shape(R.rankProgression('a1', 'solo', days(5))), [[80, false], [55, true]], "the day's saved rank is the rank before its game");
});

test("a saved rank the games don't explain goes where its refresh's time puts it", () => {
  seed({
    [day(1)]: {
      queues: {}, rank: { solo: g4(60) }, rankAt: 1500,
      gameRanks: [gameRank(1000, 'GOLD', 'IV', 20), gameRank(2000, 'GOLD', 'IV', 80)],
    },
    [day(0)]: {
      queues: {}, rank: { solo: g4(99) }, rankAt: 3000,
      gameRanks: [gameRank(2500, 'GOLD', 'IV', 90)],
    },
  });
  assert.deepEqual(shape(R.rankProgression('a1', 'solo', days(5))), [
    [20, true],
    [60, false], // unseen games between 10:00 and the 15:00 refresh
    [80, true],
    [90, true],
    [99, false], // unseen games after the last captured one
  ]);
});

// --- Games the LP log missed, from match history, with an estimated rank ---

const H = 3600 * 1000;
const missedGame = (at, win, over = {}) => ({ queue: 'solo', at, matchId: `OC1_${Math.round(at / 1000)}`, win, figures: null, ...over });
const estimated = () => R.estimateMissedGames(R.rankProgression('a1', 'solo', days(5)).map((p) => ({ ...p, value: R.rankPoints(p.reading) })));
// [LP within Gold IV, 'game' | 'est' | 'saved'] per point.
const kinds = (pts) => JSON.parse(JSON.stringify(pts.map((p) => [p.value - 1200, p.game ? 'game' : p.estimate ? 'est' : 'saved'])));

test('estimateSteps: each win and loss moves the same LP, and the last game lands on the known rank', () => {
  const steps = (...a) => JSON.parse(JSON.stringify(R.estimateSteps(...a)));
  assert.deepEqual(steps(20, 45, [true, true, false]), [45, 70, 45], '+25 over 2W 1L: 25 a game');
  assert.deepEqual(steps(50, 10, [false, false]), [30, 10], '-40 over 2 losses');
  assert.deepEqual(steps(0, 30, [false, false]), [15, 30], "two losses can't gain LP: spread evenly");
  assert.deepEqual(steps(0, 40, [true, false]), [20, 40], 'as many wins as losses: spread evenly');
  assert.deepEqual(steps(0, 200, [true]), [200], 'past a believable LP a game: spread evenly');
});

test("missed games replace a day's saved rank: one estimated point each, the last on the saved rank", () => {
  seed({
    [day(1)]: {
      queues: {}, rank: { solo: g4(45) }, rankAt: 9 * H,
      gameRanks: [gameRank(1 * H, 'GOLD', 'IV', 20)],
      rankedGames: [missedGame(0.99 * H, true), missedGame(3 * H, true), missedGame(5 * H, true), missedGame(7 * H, false)],
    },
  });
  assert.deepEqual(kinds(estimated()), [[20, 'game'], [45, 'est'], [70, 'est'], [45, 'est']], 'the game at 990 is the captured one');
});

test("missed games before a captured game end on that game's rank before it", () => {
  seed({
    [day(1)]: {
      queues: {}, rank: { solo: null },
      gameRanks: [gameRank(1 * H, 'GOLD', 'IV', 20, { matchId: 'OC1_1' }), gameRank(9 * H, 'GOLD', 'IV', 66, { matchId: 'OC1_9', lpChange: 21 })],
      rankedGames: [missedGame(1 * H, true, { matchId: 'OC1_1' }), missedGame(5 * H, true), missedGame(9 * H, true, { matchId: 'OC1_9' })],
    },
  });
  assert.deepEqual(kinds(estimated()), [[20, 'game'], [45, 'est'], [66, 'game']]);
});

test("missed games that net no LP still end on the day's saved rank, though it repeats a rank the chart has", () => {
  seed({
    [day(1)]: {
      queues: {}, rank: { solo: g4(20) }, rankAt: 9 * H,
      gameRanks: [gameRank(1 * H, 'GOLD', 'IV', 20)],
      rankedGames: [missedGame(3 * H, true), missedGame(5 * H, false)],
    },
  });
  assert.deepEqual(kinds(estimated()), [[20, 'game'], [20, 'est'], [20, 'est']]);
  assert.equal(R.dayNetLp('a1', 'solo', day(1)).games, 3, 'the Today strip counts them too');
});

test('missed games before the first point or after the last stay out: nothing says where they started or ended', () => {
  seed({
    [day(1)]: {
      queues: {}, rank: { solo: null },
      gameRanks: [gameRank(5 * H, 'GOLD', 'IV', 20)],
      rankedGames: [missedGame(1 * H, true), missedGame(9 * H, false)],
    },
  });
  assert.deepEqual(kinds(estimated()), [[20, 'game']]);
});

test('an estimated game: dashed, and its panel shows the real match with the LP marked as estimated', () => {
  const el = view({
    [day(1)]: {
      queues: {}, rank: { solo: g4(45) }, rankAt: 9 * H,
      gameRanks: [gameRank(1 * H, 'GOLD', 'IV', 20)],
      rankedGames: [missedGame(5 * H, true, { figures: figures({ champion: 'Ahri', opponent: 'Zed' }) })],
    },
  });
  const lines = el.querySelectorAll('line').filter((l) => /rp-line/.test(classOf(l)));
  assert.equal(lines.length, 1);
  assert.match(classOf(lines[0]), /rp-line-gap/);
  const panel = texts(el.querySelector('.rp-panel'));
  assert.match(panel, /Victory/);
  assert.match(panel, /Ahri/);
  assert.match(panel, /\+25/);
  assert.match(panel, /LP est\./);
  assert.match(panel, /~Gold IV 45 LP/);
  assert.match(panel, /LP estimated/);
  assert.doesNotMatch(panel, /Known rank/);
});

test('the chart: division labels, a line per game in its tier colour, dashed to a saved rank', () => {
  const el = view({
    [day(2)]: { queues: {}, rank: { solo: null }, gameRanks: [gameRank(1000, 'SILVER', 'I', 80), gameRank(2000, 'GOLD', 'IV', 5)] },
    [day(1)]: { queues: {}, rank: { solo: { tier: 'GOLD', division: 'IV', lp: 40 } } },
  });
  const labels = el.querySelectorAll('text').filter((t) => /rp-division-label/.test(classOf(t))).map((t) => t.textContent);
  assert.ok(labels.includes('S1') && labels.includes('G4'), labels.join(','));
  const lines = el.querySelectorAll('line').filter((l) => /rp-line/.test(classOf(l)));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].getAttribute('stroke'), '#f2cf6b', 'promoted into Gold: Gold colour');
  assert.match(classOf(lines[1]), /rp-line-gap/, "to the day's saved rank: dashed");
  const dots = el.querySelectorAll('circle').filter((c) => classOf(c) === 'rp-dot');
  assert.deepEqual(dots.map((d) => d.getAttribute('fill') === 'none'), [false, false, true], 'a dot per game, hollow for the saved rank');
  const axis = texts(el);
  assert.match(axis, /2 games ago/);
  assert.match(axis, /Last game/);
});

test('a patch change is marked', () => {
  const el = view({
    [day(1)]: {
      queues: {}, rank: { solo: null },
      gameRanks: [
        gameRank(1000, 'GOLD', 'IV', 5, { figures: figures({ patch: '16.22' }) }),
        gameRank(2000, 'GOLD', 'IV', 25, { figures: figures({ patch: '16.23' }) }),
      ],
    },
  });
  assert.equal(el.querySelectorAll('line').filter((l) => classOf(l) === 'rp-patch').length, 1);
  assert.ok(el.querySelectorAll('text').some((t) => classOf(t) === 'rp-patch-text' && t.textContent === '16.23'));
});

test('the game panel: the latest game first, another on hover', async () => {
  const el = view({
    [day(1)]: {
      queues: {}, rank: { solo: null },
      gameRanks: [
        gameRank(1000, 'GOLD', 'III', 19, { lpChange: -18, figures: figures({ win: false, champion: 'Ezreal', opponent: null }) }),
        gameRank(2000, 'GOLD', 'III', 46, { lpChange: 27, figures: figures() }),
      ],
    },
  });
  await settle();
  let panel = texts(el.querySelector('.rp-panel'));
  assert.match(panel, /Victory/);
  assert.match(panel, /Jinx/);
  assert.match(panel, /Lucian/);
  assert.match(panel, /\+27/);
  assert.match(panel, /Gold III 46 LP/);
  assert.match(panel, /11 \/ 4 \/ 7 \(4\.5\)/);
  assert.match(panel, /245 \(10\.8\)/, 'CS and CS per minute');
  assert.match(panel, /56\.3%/, 'kill participation');
  assert.ok(el.querySelector('.rp-champ-icon').src.includes('/16.23.1/img/champion/Jinx.png'));

  pointAt(el, 0, 2);
  panel = texts(el.querySelector('.rp-panel'));
  assert.match(panel, /Defeat/);
  assert.match(panel, /-18/);
  assert.match(panel, /Ezreal/);
  assert.doesNotMatch(panel, /Lucian/);
});

test('a game without saved figures is fetched once the pointer rests on it', async () => {
  detailCalls.length = 0;
  detailReply = {
    ok: true,
    match: {
      durationSec: 1800, patch: '16.21', opponentChampion: 'Syndra',
      teams: [{ teamId: 100, kills: 20 }, { teamId: 200, kills: 12 }],
      players: [
        { isMe: true, teamId: 100, position: 'MIDDLE', championName: 'Ahri', win: true, kills: 6, deaths: 2, assists: 8, cs: 210, vision: 18 },
        { isMe: false, teamId: 200, position: 'MIDDLE', championName: 'Syndra' },
      ],
    },
  };
  const el = view({
    [day(1)]: { queues: {}, rank: { solo: null }, gameRanks: [gameRank(1000, 'GOLD', 'II', 50, { lpChange: 22, matchId: 'OC1_123' })] },
  });
  assert.equal(detailCalls.length, 0, 'nothing fetched before the wait');
  runTimers();
  assert.match(texts(el.querySelector('.rp-panel')), /Loading game details/);
  await settle();
  assert.deepEqual(detailCalls, [{ id: 'a1', matchId: 'OC1_123' }]);
  const panel = texts(el.querySelector('.rp-panel'));
  assert.match(panel, /Ahri/);
  assert.match(panel, /Syndra/);
  assert.match(panel, /70\.0%/);

  // Fetched once: another chart of the same game doesn't ask again.
  view({ [day(1)]: { queues: {}, rank: { solo: null }, gameRanks: [gameRank(1000, 'GOLD', 'II', 50, { matchId: 'OC1_123' })] } });
  runTimers();
  await settle();
  assert.equal(detailCalls.length, 1);
});

test("a fetched game's patch adds no patch line: the chart reads only Daily Records", async () => {
  detailReply = {
    ok: true,
    match: { durationSec: 1800, patch: '16.24', teams: [], players: [{ isMe: true, teamId: 100, championName: 'Ahri', win: true }] },
  };
  const el = view({
    [day(1)]: {
      queues: {}, rank: { solo: null },
      gameRanks: [
        gameRank(1000, 'GOLD', 'IV', 5, { figures: figures({ patch: '16.23' }) }),
        gameRank(2000, 'GOLD', 'IV', 25, { matchId: 'OC1_456' }),
      ],
    },
  });
  runTimers();
  await settle();
  assert.match(texts(el.querySelector('.rp-panel')), /Ahri/, 'the panel shows the fetched game');
  assert.equal(el.querySelectorAll('line').filter((l) => classOf(l) === 'rp-patch').length, 0);
});

test("a day's rank (here a Saved Rank) says the games weren't seen", () => {
  const el = view({ [day(1)]: { queues: {}, rank: { solo: { tier: 'PLATINUM', division: 'IV', lp: 0 } } } });
  const panel = texts(el.querySelector('.rp-panel'));
  assert.match(panel, /Known rank/);
  assert.match(panel, /didn't see/);
});

test('several Accounts: one game axis, each game placed in the order it was played', () => {
  R.run(`setAccounts([{ id: 'a1', riotId: 'A#1' }, { id: 'a2', riotId: 'B#2' }]); dailyRecords = ${JSON.stringify({
    a1: { [day(1)]: { queues: {}, rank: { solo: null }, gameRanks: [gameRank(1000, 'GOLD', 'IV', 10), gameRank(3000, 'GOLD', 'IV', 30)] } },
    a2: { [day(1)]: { queues: {}, rank: { solo: null }, gameRanks: [gameRank(2000, 'SILVER', 'I', 50)] } },
  })}`);
  const svg = R.rankProgressionLines({
    series: R.run('accounts').map((account, k) => ({ account, label: account.riotId, color: k ? '#111111' : '#222222' })),
    queue: 'solo', days: days(5),
  });
  const dots = svg.querySelectorAll('circle').filter((c) => /rp-dot/.test(classOf(c)));
  const x = (color) => dots.filter((d) => d.getAttribute('stroke') === color).map((d) => Number(d.getAttribute('cx')));
  const [a1First, a1Second] = x('#222222');
  const [a2Only] = x('#111111');
  assert.ok(a1First < a2Only && a2Only < a1Second, "B's game sits between A's two");
  assert.equal(svg.querySelectorAll('line').filter((l) => /rp-line/.test(classOf(l))).length, 1, "a line joins A's games only");
});

test('no points: the empty message and no panel', () => {
  const el = view({});
  assert.match(texts(el), /No rank data/);
  assert.equal(el.querySelector('.rp-panel'), null);
});
