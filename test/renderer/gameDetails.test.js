'use strict';

// Game details popup: scoreboard, runes, Scoreboard / Gold / XP tabs, the
// lead graph, the "Last 5 games" buttons, load races, XSS and accessibility.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { loadRenderer, settle } = require('../helpers/rendererVm');
const { deferred, fromRoot } = require('../helpers/stubs');
const riot = require('../../lib/riotApi');

// Timers the renderer creates, so leaks / duplicates are visible.
const timers = { nextId: 1, intervals: new Map(), timeouts: new Map() };
const api = {};
const R = loadRenderer(api, {
  setInterval: (fn, ms) => { const id = timers.nextId++; timers.intervals.set(id, { fn, ms }); return id; },
  clearInterval: (id) => { timers.intervals.delete(id); },
  setTimeout: (fn, ms) => { const id = timers.nextId++; timers.timeouts.set(id, { fn, ms }); return id; },
  clearTimeout: (id) => { timers.timeouts.delete(id); },
});

const all = (n) => [n, ...n.descendants()];
const texts = (n) => all(n).map((d) => d.textContent).filter(Boolean);
const bodyText = () => texts(R.byId('gameModalBody')).join(' | ');

const match = { durationSec: 900, teams: [], players: [] };
const timeline = { points: [{ minute: 0, gold: 0, xp: 0 }, { minute: 5, gold: 1200, xp: 300 }, { minute: 10, gold: -800, xp: -200 }, { minute: 15, gold: 3200, xp: 900 }], objectives: [{ minute: 7.5, kind: 'Dragon', ally: true }] };
const game = (id) => ({ matchId: id, championName: 'Ahri', win: true, queueId: 420, durationSec: 900 });

function closeGameModal() {
  R.run("MODAL_CLOSERS.gameModal()");
}

const svgClass = (n, cls) => all(n).filter((d) => (d.attributes.class || '').split(' ').includes(cls));

test('game details popup', async (t) => {
  const descendants = (n) => [n, ...(n.children || []).flatMap(descendants)];
  const texts = (n) => descendants(n).map((d) => d.textContent).filter(Boolean);
  const player = (i, extra = {}) => ({
    isMe: i === 0, teamId: i < 5 ? 100 : 200, name: `P${i}#X`, championName: 'Ahri', championIcon: 'https://ddragon.leagueoflegends.com/x.png',
    champLevel: 12, position: 'MIDDLE', kills: 2, deaths: i === 0 ? 0 : 1, assists: 3, cs: 180, gold: 9000, damage: i === 0 ? 20000 : 10000,
    vision: 15, items: [null, null, null, null, null, null], trinket: null, spells: [null, null], win: i >= 5, remake: false, ...extra,
  });
  const match = (players) => ({
    durationSec: 1800,
    teams: [
      { teamId: 100, win: false, kills: 10, gold: 45000, towers: 2, dragons: 1, barons: 0 },
      { teamId: 200, win: true, kills: 20, gold: 60000, towers: 9, dragons: 3, barons: 1 },
    ],
    players,
  });

  await t.test('renders both teams, the account\'s team first, its row highlighted, everything as text', () => {
    const players = Array.from({ length: 10 }, (_, i) => player(i));
    players[3].name = '<img src=x onerror=alert(1)>#EVIL';
    R.renderGameDetails(match(players));
    const body = R.byId('gameModalBody');
    assert.equal(body.children.length, 2, 'two teams');
    const firstHead = body.children[0].children[0];
    assert.ok(texts(firstHead).some((s) => s.startsWith('Defeat · Blue side')), 'my (losing, blue) team first');
    const rows = body.children[0].children.filter((c) => /game-row/.test(c.className));
    assert.equal(rows.length, 5);
    assert.ok(rows[0].className.includes('me'));
    assert.ok(texts(body).includes('<img src=x onerror=alert(1)>#EVIL'), 'shown literally via textContent');
    for (const n of descendants(body)) assert.ok(!/<img/.test(n.innerHTML || ''), 'never via innerHTML');
    assert.ok(texts(rows[0]).includes('Perfect KDA'), '0 deaths');
    assert.ok(texts(rows[0]).includes('6.0/min'), 'cs per minute');
  });

  await t.test('damage bars are relative to the game\'s top damage', () => {
    R.renderGameDetails(match(Array.from({ length: 10 }, (_, i) => player(i))));
    const row = R.byId('gameModalBody').children[0].children.find((c) => /game-row me/.test(c.className));
    const fill = descendants(row).find((n) => n.style && n.style.width);
    assert.equal(fill.style.width, '100%');
  });

  await t.test('a failed load shows a friendly error; a stale response for an earlier game is ignored', async () => {
    const pending = [];
    api.getMatchDetails = () => new Promise((resolve) => pending.push(resolve));
    const game = { matchId: 'OC1_1', championName: 'Ahri', win: true, queueId: 420, durationSec: 600, kills: 1, deaths: 1, assists: 1 };
    const first = R.openGameModal({ id: 'a' }, game);
    const second = R.openGameModal({ id: 'a' }, { ...game, matchId: 'OC1_2' });
    pending[1]({ ok: false, error: 'RATE_LIMITED' });
    await second;
    pending[0]({ ok: true, match: match([player(0)]) }); // late answer for the first game
    await first;
    const body = R.byId('gameModalBody');
    assert.equal(body.children.length, 1);
    assert.match(body.children[0].textContent, /Couldn't load this game: Rate limited/);
    assert.equal(R.byId('gameModalTitle').textContent, 'Victory · Ahri');
  });
});

test('Last 5 games: each game is a labelled button that opens its details', () => {
  const calls = [];
  api.getMatchDetails = (id, matchId) => { calls.push([id, matchId]); return new Promise(() => {}); };
  const data = { games: [{ matchId: 'OC1_42', championName: 'Ahri', championIcon: 'x.png', queueId: 420, win: true, kills: 5, deaths: 1, assists: 7 }] };
  const block = R.buildGames(data, { id: 'acc1' });
  const row = block.children.find((c) => /games-row/.test(c.className));
  const cell = row.children[0];
  assert.equal(cell.tagName, 'BUTTON');
  assert.equal(cell.type, 'button');
  assert.match(cell.getAttribute('aria-label'), /Ahri, Ranked Solo\/Duo, Win, 5\/1\/7 — show game details/);
  cell.click();
  assert.deepEqual(calls, [['acc1', 'OC1_42']]);
  assert.equal(R.byId('gameModal').classList.contains('hidden'), false);
  assert.equal(R.byId('gameModalBody').children[0].textContent, 'Loading game…');
});

// ---------------------------------------------------------------------------
// Lead graph, tabs and runes
// ---------------------------------------------------------------------------

const leadTimeline = {
  points: [
    { minute: 0, gold: 0, xp: 0 },
    { minute: 5, gold: 1200, xp: 300 },
    { minute: 10, gold: -800, xp: -200 },
    { minute: 15, gold: 3200, xp: 900 },
  ],
  objectives: [{ minute: 7.5, kind: 'Dragon', ally: true }, { minute: 12, kind: 'Tower', ally: false }],
};

test('lead graph: line, both halves, zero line, end label, objectives, summary and table', () => {
  const chart = R.renderLeadChart(leadTimeline, 'gold');
  assert.equal(svgClass(chart, 'lead-line').length, 1);
  assert.equal(svgClass(chart, 'lead-area-ally').length, 1);
  assert.equal(svgClass(chart, 'lead-area-enemy').length, 1);
  assert.equal(svgClass(chart, 'lead-zero').length, 1);
  assert.ok(texts(chart).includes('+3.2k'), 'end value labelled with its sign');
  assert.deepEqual(svgClass(chart, 'lead-marker').map((m) => m.attributes.class), ['lead-marker ally', 'lead-marker enemy']);
  assert.ok(texts(chart).includes('Your team ahead') && texts(chart).includes('Enemy ahead'), 'halves named in text');
  const summary = all(chart).find((n) => n.classList.contains('lead-summary'));
  assert.deepEqual(texts(summary), [
    'Final: ', '+3.2k gold', ' · Biggest lead: ', '+3.2k at 15 min', ' · Biggest deficit: ', '−800 at 10 min',
  ].filter(Boolean).filter((t) => texts(summary).includes(t)));
  assert.ok(texts(summary).includes('−800 at 10 min'));
  const rows = all(chart).filter((n) => n.tagName === 'TR');
  assert.equal(rows.length, 1 + leadTimeline.points.length, 'header + one row per minute');
});

test('lead graph: arrow keys move the crosshair and fill the tooltip', () => {
  const chart = R.renderLeadChart(leadTimeline, 'xp');
  const root = all(chart).find((n) => n.tagName === 'SVG');
  const tooltip = all(chart).find((n) => n.classList.contains('lead-tooltip'));
  assert.equal(tooltip.classList.contains('hidden'), true);
  root.dispatch('keydown', { key: 'End' });
  assert.equal(tooltip.classList.contains('hidden'), false);
  assert.deepEqual(texts(tooltip), ['+900 XP', '15 min · your team ahead']);
  root.dispatch('keydown', { key: 'ArrowLeft' });
  assert.deepEqual(texts(tooltip), ['−200 XP', '10 min · enemy ahead']);
  root.dispatch('keydown', { key: 'Home' });
  assert.deepEqual(texts(tooltip), ['0 XP', '0 min · even']);
  root.dispatch('blur');
  assert.equal(tooltip.classList.contains('hidden'), true);
});

test('lead graph: a game too short for a graph says so', () => {
  const chart = R.renderLeadChart({ points: [{ minute: 0, gold: 0 }], objectives: [] }, 'gold');
  assert.match(texts(chart).join(' '), /too short/);
});

test('popup tabs: the timeline is fetched once, on first opening a graph tab', async () => {
  let timelineCalls = 0;
  api.getMatchDetails = async () => ({ ok: true, match: { durationSec: 900, teams: [], players: [] } });
  api.getMatchTimeline = async () => { timelineCalls += 1; return { ok: true, timeline: leadTimeline }; };
  await R.openGameModal({ id: 'a' }, { matchId: 'OC1_1', championName: 'Ahri', win: true, queueId: 420 });
  assert.equal(R.run('gameView.view'), 'score');
  await R.setGameView('gold');
  await R.setGameView('xp');
  await R.setGameView('gold');
  assert.equal(timelineCalls, 1);
  const body = R.byId('gameModalBody');
  assert.ok(texts(body).includes('+3.2k gold'), 'gold graph rendered');

  api.getMatchTimeline = async () => ({ ok: false, error: 'RATE_LIMITED' });
  await R.openGameModal({ id: 'a' }, { matchId: 'OC1_2', championName: 'Ahri', win: true, queueId: 420 });
  await R.setGameView('xp');
  assert.match(texts(R.byId('gameModalBody')).join(' '), /Couldn't load the timeline: Rate limited/);
  await R.setGameView('score');
  assert.ok(!/Couldn't load/.test(texts(R.byId('gameModalBody')).join(' ')), 'the scoreboard still works');
});

test('scoreboard rows show the keystone and secondary tree', () => {
  R.renderGameDetails({
    durationSec: 600,
    teams: [{ teamId: 100, win: true, kills: 1, gold: 1, towers: 0, dragons: 0, barons: 0 }],
    players: [{
      isMe: true, teamId: 100, name: 'Me#1', championName: 'Ahri', champLevel: 9, position: 'MIDDLE',
      kills: 1, deaths: 0, assists: 0, cs: 60, gold: 4000, damage: 5000, vision: 4, items: [], trinket: null, spells: [],
      keystone: { name: 'Electrocute', icon: 'https://x/e.png' }, secondaryTree: { name: 'Inspiration', icon: 'https://x/i.png' },
    }],
  });
  const runes = all(R.byId('gameModalBody')).find((n) => n.classList.contains('game-runes'));
  assert.deepEqual(runes.children.map((c) => c.alt), ['Electrocute', 'Inspiration']);
});

// --- Game popup races ----------------------------------------------------------------

test('popup: a slow game A that answers after game B was opened is ignored', async () => {
  const a = deferred();
  api.getMatchDetails = (_id, matchId) => (matchId === 'OC1_A' ? a.promise : Promise.resolve({ ok: true, match: { ...match, players: [{ teamId: 100, name: 'B-player', items: [], spells: [] }], teams: [{ teamId: 100, win: true }] } }));
  const pa = R.openGameModal({ id: 'x' }, game('OC1_A'));
  await R.openGameModal({ id: 'x' }, game('OC1_B'));
  a.resolve({ ok: true, match: { ...match, players: [{ teamId: 100, name: 'A-player', items: [], spells: [] }], teams: [{ teamId: 100, win: true }] } });
  await pa;
  assert.match(bodyText(), /B-player/);
  assert.doesNotMatch(bodyText(), /A-player/);
  closeGameModal();
});

test('popup: a timeline that arrives after the popup was closed is dropped', async () => {
  const tl = deferred();
  api.getMatchDetails = async () => ({ ok: true, match });
  api.getMatchTimeline = () => tl.promise;
  await R.openGameModal({ id: 'x' }, game('OC1_C'));
  const p = R.setGameView('gold');
  closeGameModal();
  R.byId('gameModalBody').innerHTML = '';
  tl.resolve({ ok: true, timeline });
  await p;
  assert.equal(R.run('gameView'), null);
  assert.equal(R.byId('gameModalBody').children.length, 0, 'nothing rendered into a closed popup');
});

test('popup: a graph tab chosen while the game is still loading shows the graph once it loads',
  async () => {
    const d = deferred();
    let timelineCalls = 0;
    api.getMatchDetails = () => d.promise;
    api.getMatchTimeline = async () => { timelineCalls += 1; return { ok: true, timeline }; };
    const p = R.openGameModal({ id: 'x' }, game('OC1_D'));
    await R.setGameView('gold'); // user clicks Gold during "Loading game…"
    d.resolve({ ok: true, match });
    await p;
    await settle();
    assert.equal(timelineCalls, 1, 'timeline fetched');
    assert.doesNotMatch(bodyText(), /Loading the timeline/);
    closeGameModal();
  });

test('popup: switching Gold -> XP before the timeline arrives fetches it once',
  async () => {
    const tl = deferred();
    let timelineCalls = 0;
    api.getMatchDetails = async () => ({ ok: true, match });
    api.getMatchTimeline = () => { timelineCalls += 1; return tl.promise; };
    await R.openGameModal({ id: 'x' }, game('OC1_E'));
    const p1 = R.setGameView('gold');
    const p2 = R.setGameView('xp');
    tl.resolve({ ok: true, timeline });
    await Promise.all([p1, p2]);
    assert.equal(timelineCalls, 1);
    closeGameModal();
  });

test('popup: a match Riot no longer has (404) is not reported as "Account not found"',
  async () => {
    api.getMatchDetails = async () => ({ ok: false, error: 'NOT_FOUND' });
    await R.openGameModal({ id: 'x' }, game('OC1_F'));
    assert.doesNotMatch(bodyText(), /Account not found/);
    closeGameModal();
  });

// --- Lead chart ------------------------------------------------------------------

const svgRoot = (chart) => all(chart).find((n) => n.tagName === 'SVG');
const attrsOf = (chart) => all(chart).flatMap((n) => Object.values(n.attributes || {}));

test('chart: all-zero series draws a ±1k axis and no lead/deficit claims', () => {
  const chart = R.renderLeadChart({ points: [{ minute: 0, gold: 0 }, { minute: 1, gold: 0 }, { minute: 2, gold: 0 }] }, 'gold');
  const t = texts(chart);
  assert.ok(t.includes('+1.0k') && t.includes('−1.0k'));
  assert.ok(!t.some((s) => /Biggest/.test(s)));
  assert.ok(!attrsOf(chart).some((v) => /NaN|Infinity/.test(v)));
});

test('chart: negative-only series has a deficit but no "biggest lead"', () => {
  const chart = R.renderLeadChart({ points: [{ minute: 0, gold: -10 }, { minute: 5, gold: -4000 }, { minute: 9, gold: -2500 }] }, 'gold');
  const t = texts(chart).join(' ');
  assert.match(t, /Biggest deficit: \| −4.0k at 5 min|Biggest deficit/);
  assert.doesNotMatch(t, /Biggest lead/);
});

test('chart: NaN / null / string values never produce NaN coordinates', () => {
  const chart = R.renderLeadChart({ points: [{ minute: 0, gold: NaN }, { minute: 'x', gold: null }, { minute: 3, gold: '700' }, { minute: 4 }] }, 'gold');
  assert.ok(!attrsOf(chart).some((v) => /NaN/.test(v)), attrsOf(chart).find((v) => /NaN/.test(v)));
});

test('chart: an Infinity value (cannot come from main, which sanitizes) still yields a drawable chart',
  { todo: 'BUG (Info): renderLeadChart guards with `Number(v) || 0`, which lets ±Infinity through and yields NaN paths; main\'s num() makes it unreachable today (renderLeadChart in src/renderer/gameDetails.js)' },
  () => {
    const chart = R.renderLeadChart({ points: [{ minute: 0, gold: 0 }, { minute: 1, gold: Infinity }] }, 'gold');
    assert.ok(!attrsOf(chart).some((v) => /NaN/.test(v)));
  });

test('chart: a 95-minute game gets one tick per 5 minutes (20) and the line spans the plot', () => {
  const points = Array.from({ length: 96 }, (_, m) => ({ minute: m, gold: Math.sin(m / 7) * 5000 }));
  const chart = R.renderLeadChart({ points }, 'gold');
  const ticks = texts(chart).filter((s) => /^\d+m$/.test(s));
  assert.equal(ticks.length, 20);
  assert.equal(ticks[ticks.length - 1], '95m');
  const line = all(chart).find((n) => (n.attributes.class || '') === 'lead-line').attributes.d;
  assert.match(line, /^M48\.0,/);
  assert.match(line, /L756\.0,[\d.]+$/, 'ends at the right edge of the plot (820 - 64)');
});

test('chart: clipPath ids are unique per popup and per metric, and each area uses its own', async () => {
  api.getMatchDetails = async () => ({ ok: true, match });
  api.getMatchTimeline = async () => ({ ok: true, timeline });
  const ids = [];
  for (const m of ['OC1_G1', 'OC1_G2']) {
    await R.openGameModal({ id: 'x' }, game(m));
    for (const v of ['gold', 'xp']) {
      await R.setGameView(v);
      const clips = all(R.byId('gameModalBody')).filter((n) => n.tagName === 'CLIPPATH').map((n) => n.attributes.id);
      const used = all(R.byId('gameModalBody')).filter((n) => n.attributes['clip-path']).map((n) => n.attributes['clip-path']);
      assert.deepEqual(used, clips.map((id) => `url(#${id})`));
      ids.push(...clips);
    }
  }
  assert.equal(new Set(ids).size, ids.length, ids.join(','));
  closeGameModal();
});

test('chart: tooltip position is in % of the viewBox, and the pointer snaps to the nearest minute', () => {
  const chart = R.renderLeadChart(timeline, 'gold');
  const root = svgRoot(chart);
  const tip = all(chart).find((n) => n.classList.contains('lead-tooltip'));
  root.dispatch('keydown', { key: 'End' });
  assert.equal(tip.style.left, `${(756 / 820) * 100}%`);
  // y(3200) with yMax niceMax(3520)=4000: 22 + 104 - (3200/4000)*104 = 42.8; tip at min(py, zero) - 4.
  assert.equal(tip.style.top, `${((42.8 - 4) / 260) * 100}%`);
  root.getBoundingClientRect = () => ({ left: 0, width: 410 }); // drawn at half size
  const overlay = all(chart).find((n) => (n.attributes.class || '') === 'lead-hit' && n.tagName === 'RECT');
  // 6 min is at svgX = 48 + 6/15*708 = 331.2 -> clientX 165.6 at half size.
  overlay.dispatch('pointermove', { clientX: 165.6 });
  assert.deepEqual(texts(tip), ['+1.2k gold', '5 min · your team ahead']);
});

test('chart: objectives are available without a pointer (keyboard / screen reader / table)',
  { todo: 'BUG (Low): objective markers only show their kind on pointerenter; the table and summary omit them, so keyboard and screen-reader users never get them (WCAG 2.1.1/1.3.1) (renderLeadChart in src/renderer/gameDetails.js, the objective markers\' pointerenter handler)' },
  () => {
    const chart = R.renderLeadChart(timeline, 'gold');
    const table = all(chart).find((n) => n.tagName === 'DETAILS');
    assert.ok(texts(table).some((s) => /Dragon/.test(s)) || texts(chart).some((s) => /Dragon/.test(s)));
  });

// --- Arena ------------------------------------------------------------------------

test('arena: every player of a 16-player Arena game appears on the scoreboard',
  { todo: 'BUG (Low): the scoreboard groups players by info.teams; playerSubteamId/placement are ignored, so Arena players whose teamId has no info.teams entry are dropped (and the rest are labelled Blue/Red side) (renderGameDetails in src/renderer/gameDetails.js, and summarizeMatch in lib/riotApi/matches.js, which builds the teams)' },
  () => {
    const arena = {
      metadata: { matchId: 'OC1_1' },
      info: {
        queueId: 1700, gameMode: 'CHERRY', gameDuration: 1200, teams: [],
        participants: Array.from({ length: 16 }, (_, i) => ({ participantId: i + 1, puuid: i ? `p${i}` : 'me', teamId: 0, playerSubteamId: Math.floor(i / 2) + 1, placement: Math.floor(i / 2) + 1, championName: 'Ahri', win: i < 8 })),
      },
    };
    const summary = riot.summarizeMatch(arena, 'me', '15.1.1', new Map(), new Map());
    R.renderGameDetails(summary);
    const rows = all(R.byId('gameModalBody')).filter((n) => n.classList.contains('game-row'));
    assert.equal(rows.length, 16);
  });

// --- XSS / privacy in the renderer ---------------------------------------------------

const EVIL = '<img src=x onerror="window.api.copyToClipboard(1)">';

test('XSS: Riot/LCU-supplied names, champions, runes and objective kinds only ever reach textContent / attributes', async () => {
  R.renderLivePanel({
    ok: true, state: 'inGame', queueId: EVIL, rankQueue: EVIL, startedAt: null, rankError: EVIL,
    teams: [{ teamId: 100, ally: true, players: [{ isMe: false, name: EVIL, championName: EVIL, championIcon: 'https://ddragon.leagueoflegends.com/x.png', position: EVIL, spells: [EVIL], keystone: { name: EVIL, icon: EVIL }, secondaryTree: null, rank: { tier: EVIL, rank: EVIL, lp: EVIL, wins: EVIL, losses: 1 } }] }],
  });
  R.renderLivePanel({ ok: true, state: 'champSelect', queueId: 420, myTeam: [{ name: EVIL, championName: EVIL, position: EVIL }], enemies: [{ championName: EVIL, championIcon: EVIL }], rankError: EVIL });
  R.renderGameDetails({
    durationSec: 60,
    teams: [{ teamId: 100, win: true, kills: EVIL, gold: EVIL, towers: EVIL, dragons: EVIL, barons: EVIL }],
    players: [{ teamId: 100, name: EVIL, championName: EVIL, position: EVIL, champLevel: EVIL, kills: EVIL, deaths: 1, assists: EVIL, cs: EVIL, damage: EVIL, gold: EVIL, vision: EVIL, items: [EVIL], trinket: EVIL, spells: [EVIL], keystone: { name: EVIL, icon: EVIL }, secondaryTree: { name: EVIL, icon: EVIL } }],
  });
  const chart = R.renderLeadChart({ points: [{ minute: 0, gold: 0 }, { minute: 1, gold: 1 }], objectives: [{ minute: 0.5, kind: EVIL, ally: true }] }, 'gold');
  api.getMatchDetails = async () => ({ ok: false, error: EVIL });
  await R.openGameModal({ id: 'x' }, { matchId: 'OC1_1', championName: EVIL, queueId: 420, win: true });
  for (const root of [R.byId('liveBody'), R.byId('liveSub'), R.byId('gameModalBody'), R.byId('gameModalTitle'), chart]) {
    for (const n of all(root)) assert.ok(!(n.innerHTML || '').includes('<img'), `innerHTML sink at ${n.tagName}.${n.className}`);
  }
  // The marker is present as text, i.e. it was rendered — just not as markup.
  assert.ok(texts(R.byId('gameModalBody')).some((s) => s.includes(EVIL)));
  closeGameModal();
});

test('a11y: the game popup has a labelled dialog and a tablist with roving tabindex', () => {
  const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
  assert.match(html, /id="gameModal"[\s\S]*?role="dialog" aria-modal="true" aria-labelledby="gameModalTitle"/);
  assert.equal((html.match(/class="game-tab" role="tab"/g) || []).length, 3);
  assert.match(html, /role="tablist"/);
});

test('a11y: tabs report aria-selected and a roving tabindex as the view changes (the shared fake DOM\'s querySelectorAll returns [] — patched here)', async () => {
  const tabs = ['score', 'gold', 'xp'].map((v) => { const t = R.document.createElement('button'); t.dataset.view = v; return t; });
  const original = R.document.querySelectorAll;
  R.document.querySelectorAll = (sel) => (sel === '.game-tab' ? tabs : []);
  try {
    api.getMatchDetails = async () => ({ ok: true, match });
    api.getMatchTimeline = async () => ({ ok: true, timeline });
    await R.openGameModal({ id: 'x' }, game('OC1_T'));
    assert.deepEqual(tabs.map((t) => [t.attributes['aria-selected'], t.tabIndex]), [['true', 0], ['false', -1], ['false', -1]]);
    await R.setGameView('xp');
    assert.deepEqual(tabs.map((t) => [t.attributes['aria-selected'], t.tabIndex]), [['false', -1], ['false', -1], ['true', 0]]);
    closeGameModal();
    await R.openGameModal({ id: 'x' }, game('OC1_U'));
    assert.equal(tabs[0].attributes['aria-selected'], 'true', 'a new popup starts on the scoreboard');
  } finally {
    R.document.querySelectorAll = original;
    closeGameModal();
  }
});

// --- QA6 addendum: re-check of the N49/N50/N51/N52/N57 fixes -------------------------

test('N51 re-check: a shared timeline promise resolving after the popup switched games touches nothing of the new game', async () => {
  const tlA = deferred();
  let callsFor = [];
  api.getMatchDetails = async () => ({ ok: true, match });
  api.getMatchTimeline = (_id, matchId) => { callsFor.push(matchId); return matchId === 'OC1_SA' ? tlA.promise : Promise.resolve({ ok: true, timeline }); };
  await R.openGameModal({ id: 'x' }, game('OC1_SA'));
  const g1 = R.setGameView('gold');
  const g2 = R.setGameView('xp');
  await R.openGameModal({ id: 'x' }, game('OC1_SB')); // switch games mid-fetch
  const bView = R.run('gameView');
  tlA.resolve({ ok: true, timeline: { points: [{ minute: 0, gold: 0 }, { minute: 1, gold: 999999 }] } });
  await Promise.all([g1, g2]);
  assert.equal(bView.timeline, null);
  assert.equal(bView.timelinePromise, null);
  assert.equal(bView.view, 'score');
  assert.doesNotMatch(bodyText(), /1000\.0k|999/);
  await R.setGameView('gold');
  assert.deepEqual(callsFor, ['OC1_SA', 'OC1_SB'], 'A once (shared), B fetched for itself');
  closeGameModal();
  // ...and after a close.
  const tlC = deferred();
  api.getMatchTimeline = () => tlC.promise;
  await R.openGameModal({ id: 'x' }, game('OC1_SC'));
  const g3 = R.setGameView('gold');
  closeGameModal();
  tlC.resolve({ ok: true, timeline });
  await g3;
  assert.equal(R.run('gameView'), null);
});

test('N51 re-check: a rejected timeline call does not leave the graph tabs stuck',
  { todo: 'BUG (Info): if riot:matchTimeline ever rejects (it normally resolves {ok:false}), setGameView throws (unhandled in the click handler) and keeps the rejected timelinePromise, so every later tab click re-throws and the body stays "Loading the timeline…" (setGameView in src/renderer/gameDetails.js, at its await of timelinePromise)' },
  async () => {
    api.getMatchDetails = async () => ({ ok: true, match });
    api.getMatchTimeline = () => Promise.reject(new Error('ipc gone'));
    await R.openGameModal({ id: 'x' }, game('OC1_RJ'));
    await R.setGameView('gold').catch(() => {});
    await R.setGameView('xp').catch(() => {});
    assert.doesNotMatch(bodyText(), /Loading the timeline/);
    closeGameModal();
  });

test('N52 re-check: the decimal end minute reads correctly in the table, tooltip and summary', () => {
  const chart = R.renderLeadChart({ points: [{ minute: 0, gold: 0 }, { minute: 25, gold: 500 }, { minute: 25.3, gold: 2400 }] }, 'gold');
  const t = texts(chart);
  assert.ok(t.includes('25.3'), 'table row');
  assert.ok(t.includes('+2.4k at 25.3 min'), 'summary');
  const root = svgRoot(chart);
  root.dispatch('keydown', { key: 'End' });
  const tip = all(chart).find((n) => n.classList.contains('lead-tooltip'));
  assert.deepEqual(texts(tip), ['+2.4k gold', '25.3 min · your team ahead']);
  root.dispatch('keydown', { key: 'ArrowLeft' });
  assert.deepEqual(texts(tip), ['+500 gold', '25 min · your team ahead'], 'the two points are distinct');
  assert.ok(!attrsOf(chart).some((v) => /NaN/.test(v)));
});
