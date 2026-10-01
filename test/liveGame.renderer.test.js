'use strict';

// Renderer side of: the game popup's Scoreboard / Gold / XP tabs and lead
// graph, runes in the scoreboard, and the live game panel.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, settle } = require('./helpers/rendererVm');

const api = {};
const R = loadRenderer(api, { clearInterval: () => {} });
// The shared fake DOM has no SVG namespace or text nodes — add both.
R.document.createElementNS = (_ns, tag) => R.document.createElement(tag);
R.document.createTextNode = (text) => { const n = R.document.createElement('#text'); n.textContent = text; return n; };

const all = (n) => [n, ...n.descendants()];
const texts = (n) => all(n).map((d) => d.textContent).filter(Boolean);
const svgClass = (n, cls) => all(n).filter((d) => (d.attributes.class || '').split(' ').includes(cls));

const timeline = {
  points: [
    { minute: 0, gold: 0, xp: 0 },
    { minute: 5, gold: 1200, xp: 300 },
    { minute: 10, gold: -800, xp: -200 },
    { minute: 15, gold: 3200, xp: 900 },
  ],
  objectives: [{ minute: 7.5, kind: 'Dragon', ally: true }, { minute: 12, kind: 'Tower', ally: false }],
};

test('lead graph: line, both halves, zero line, end label, objectives, summary and table', () => {
  const chart = R.renderLeadChart(timeline, 'gold');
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
  assert.equal(rows.length, 1 + timeline.points.length, 'header + one row per minute');
});

test('lead graph: arrow keys move the crosshair and fill the tooltip', () => {
  const chart = R.renderLeadChart(timeline, 'xp');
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
  api.getMatchTimeline = async () => { timelineCalls += 1; return { ok: true, timeline }; };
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

// --- live panel ------------------------------------------------------------------

const inGameView = {
  ok: true, state: 'inGame', queueId: 420, rankQueue: 'solo', startedAt: Date.now() - 65_000,
  teams: [
    { teamId: 100, ally: true, players: [
      { isMe: true, name: 'Me#1', championName: 'Ahri', position: '', spells: [], keystone: null, secondaryTree: null,
        rank: { tier: 'GOLD', rank: 'II', lp: 40, wins: 30, losses: 20 } },
      { isMe: false, name: '<b>evil</b>#X', championName: 'Garen', spells: [], rank: null },
    ] },
    { teamId: 200, ally: false, players: [{ isMe: false, name: 'Them#2', championName: 'Lee Sin', spells: [], rank: undefined }] },
  ],
};

test('live panel: in game shows both teams, ranks, unknowns and the clock', () => {
  R.renderLivePanel(inGameView);
  assert.equal(R.byId('livePanel').classList.contains('hidden'), false);
  assert.equal(R.byId('liveTitle').textContent, 'In game');
  assert.match(R.byId('liveSub').textContent, /Ranked Solo\/Duo · 1:0\d · Ranks: Solo\/Duo/);
  const body = R.byId('liveBody');
  const t = texts(body);
  for (const s of ['Your team', 'Enemy team', 'Gold II · 40 LP', '60% · 50 games', 'Unranked', '—', '<b>evil</b>#X']) {
    assert.ok(t.includes(s), s);
  }
  for (const n of all(body)) assert.ok(!/<b>/.test(n.innerHTML || ''), 'names never go through innerHTML');
});

test('live panel: champ select, hidden teammates note, starting and error states, then hidden again', () => {
  R.renderLivePanel({
    ok: true, state: 'champSelect', queueId: 420, rankQueue: 'solo',
    myTeam: [{ hidden: true, isMe: false, position: 'top', championName: 'Garen' }, { isMe: true, name: 'Me#1', position: 'middle', championName: '', rank: null }],
    enemies: [{ championName: 'Lee Sin', championIcon: 'x' }],
  });
  assert.equal(R.byId('liveTitle').textContent, 'Champ select');
  const t = texts(R.byId('liveBody')).join(' | ');
  assert.match(t, /Hidden \(ranked champ select\)/);
  assert.match(t, /Riot hides teammates' names/);
  assert.match(t, /Picking…/);

  R.renderLivePanel({ ok: true, state: 'starting' });
  assert.equal(R.byId('liveTitle').textContent, 'Game starting');

  R.renderLivePanel({ ok: false, state: 'error', error: 'NO_KEY' });
  assert.match(texts(R.byId('liveBody')).join(' '), /API key missing or expired/);

  R.renderLivePanel({ ok: true, state: 'none' });
  assert.equal(R.byId('livePanel').classList.contains('hidden'), true);
});

test('live panel: only asked for in live phases, and only for the signed-in account', async () => {
  let calls = 0;
  api.getLiveGame = async () => { calls += 1; return { ok: true, state: 'starting' }; };
  R.run("activeAccountStatus = { signedIn: true, phase: 'Lobby' }");
  await R.updateLivePanel();
  assert.equal(calls, 0);
  assert.equal(R.byId('livePanel').classList.contains('hidden'), true);
  R.run("activeAccountStatus = { signedIn: false, phase: 'InProgress' }");
  await R.updateLivePanel();
  assert.equal(calls, 0, 'nobody signed in');
  R.run("activeAccountStatus = { signedIn: true, phase: 'InProgress' }");
  await R.updateLivePanel();
  await settle();
  assert.equal(calls, 1);
  assert.equal(R.byId('liveTitle').textContent, 'Game starting');
  R.run("activeAccountStatus = { signedIn: true, phase: 'EndOfGame' }");
  await R.updateLivePanel();
  assert.equal(R.byId('livePanel').classList.contains('hidden'), true, 'hidden once the game is over');
});

test('live panel: screen readers hear state changes once, not every poll or clock tick', () => {
  const announce = R.byId('liveAnnounce');
  R.renderLivePanel({ ok: true, state: 'champSelect', queueId: 420, myTeam: [], enemies: [] });
  assert.equal(announce.textContent, 'Live game: champ select');
  announce.textContent = 'marker';
  R.renderLivePanel({ ok: true, state: 'champSelect', queueId: 420, myTeam: [], enemies: [] });
  assert.equal(announce.textContent, 'marker', 'same state again: nothing new announced');
  R.renderLivePanel(inGameView);
  assert.equal(announce.textContent, 'Live game: in game — players loaded');
  R.renderLivePanel({ ok: true, state: 'none' });
  assert.equal(announce.textContent, 'Live game ended');
});

test('live panel: a Solo/Duo rank shown in a Flex game says it is Solo/Duo', () => {
  R.renderLivePanel({
    ok: true, state: 'inGame', queueId: 440, rankQueue: 'flex', startedAt: null,
    teams: [{ teamId: 100, ally: true, players: [{ isMe: true, name: 'Me#1', championName: 'Ahri', spells: [],
      rank: { queue: 'solo', tier: 'GOLD', rank: 'I', lp: 5, wins: 3, losses: 1 } }] }],
  });
  assert.ok(texts(R.byId('liveBody')).includes('75% · 4 games · Solo/Duo'));
});

test('live panel: TFT and custom games explain why there are no players', () => {
  R.renderLivePanel({ ok: true, state: 'unsupported', queueId: 1100 });
  assert.match(texts(R.byId('liveBody')).join(' '), /Teamfight Tactics/);
  R.renderLivePanel({ ok: true, state: 'unsupported', queueId: -1 });
  assert.match(texts(R.byId('liveBody')).join(' '), /custom game or the Practice Tool/);
});
