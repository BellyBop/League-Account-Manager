'use strict';

// QA6, renderer side of the 1.5.0 features: game popup races, the lead
// chart's edge cases, the live panel's timers / request tokens, XSS, and
// accessibility. Runs src/renderer.js unmodified in the shared fake DOM.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { loadRenderer, settle } = require('./helpers/rendererVm');
const { deferred, fromRoot } = require('./helpers/stubs');
const riot = require('../lib/riotApi');

// Timers the renderer creates, so leaks / duplicates are visible.
const timers = { nextId: 1, intervals: new Map(), timeouts: new Map() };
const api = {};
const R = loadRenderer(api, {
  setInterval: (fn, ms) => { const id = timers.nextId++; timers.intervals.set(id, { fn, ms }); return id; },
  clearInterval: (id) => { timers.intervals.delete(id); },
  setTimeout: (fn, ms) => { const id = timers.nextId++; timers.timeouts.set(id, { fn, ms }); return id; },
  clearTimeout: (id) => { timers.timeouts.delete(id); },
});
R.document.createElementNS = (_ns, tag) => R.document.createElement(tag);
R.document.createTextNode = (text) => { const n = R.document.createElement('#text'); n.textContent = text; return n; };

const all = (n) => [n, ...n.descendants()];
const texts = (n) => all(n).map((d) => d.textContent).filter(Boolean);
const bodyText = () => texts(R.byId('gameModalBody')).join(' | ');
const intervalsOf = (ms) => [...timers.intervals.values()].filter((t) => t.ms === ms).length;
const timeoutsOf = (ms) => [...timers.timeouts.values()].filter((t) => t.ms === ms).length;

const match = { durationSec: 900, teams: [], players: [] };
const timeline = { points: [{ minute: 0, gold: 0, xp: 0 }, { minute: 5, gold: 1200, xp: 300 }, { minute: 10, gold: -800, xp: -200 }, { minute: 15, gold: 3200, xp: 900 }], objectives: [{ minute: 7.5, kind: 'Dragon', ally: true }] };
const game = (id) => ({ matchId: id, championName: 'Ahri', win: true, queueId: 420, durationSec: 900 });

function closeGameModal() {
  R.run("MODAL_CLOSERS.gameModal()");
}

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
  { todo: 'BUG (Info): renderLeadChart guards with `Number(v) || 0`, which lets ±Infinity through and yields NaN paths; main\'s num() makes it unreachable today, src/renderer.js:3087-3088' },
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
  { todo: 'BUG (Low): objective markers only show their kind on pointerenter; the table and summary omit them, so keyboard and screen-reader users never get them (WCAG 2.1.1/1.3.1), src/renderer.js:3161-3167' },
  () => {
    const chart = R.renderLeadChart(timeline, 'gold');
    const table = all(chart).find((n) => n.tagName === 'DETAILS');
    assert.ok(texts(table).some((s) => /Dragon/.test(s)) || texts(chart).some((s) => /Dragon/.test(s)));
  });

// --- Arena ------------------------------------------------------------------------

test('arena: every player of a 16-player Arena game appears on the scoreboard',
  { todo: 'BUG (Low): the scoreboard groups players by info.teams; playerSubteamId/placement are ignored, so Arena players whose teamId has no info.teams entry are dropped (and the rest are labelled Blue/Red side), src/renderer.js:3276 + lib/riotApi.js:355' },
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

// --- Live panel: timers and request tokens --------------------------------------------

const inGame = { ok: true, state: 'inGame', queueId: 420, rankQueue: 'solo', startedAt: Date.now() - 60_000, teams: [] };
const champSelect = { ok: true, state: 'champSelect', queueId: 420, rankQueue: 'solo', myTeam: [], enemies: [] };

test('live panel: one 1 s clock at a time, and none once hidden', () => {
  timers.intervals.clear();
  R.renderLivePanel(inGame);
  R.renderLivePanel(inGame);
  R.renderLivePanel(inGame);
  assert.equal(intervalsOf(1000), 1);
  R.renderLivePanel({ ok: true, state: 'starting' });
  assert.equal(intervalsOf(1000), 0);
  R.renderLivePanel(inGame);
  R.hideLivePanel();
  assert.equal(intervalsOf(1000), 0);
  R.renderLivePanel({ ...inGame, startedAt: null });
  assert.equal(intervalsOf(1000), 0, 'no clock without a start time');
});

test('live panel: champ select keeps exactly one 5 s re-poll pending; it stops when champ select ends', async () => {
  timers.timeouts.clear();
  let calls = 0;
  let view = champSelect;
  api.getLiveGame = async () => { calls += 1; return view; };
  R.run("activeAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
  await R.updateLivePanel();
  await R.updateLivePanel(); // the 15 s poll lands too
  assert.equal(timeoutsOf(5000), 1);
  // The 5 s timer fires after a dodge: main says "none".
  view = { ok: true, state: 'none' };
  const [[id, t]] = [...timers.timeouts.entries()].filter(([, x]) => x.ms === 5000);
  timers.timeouts.delete(id);
  await t.fn();
  assert.equal(timeoutsOf(5000), 0);
  assert.equal(R.byId('livePanel').classList.contains('hidden'), true);
  // Leaving the phase on the 15 s poll also cancels a pending re-poll.
  view = champSelect;
  await R.updateLivePanel();
  assert.equal(timeoutsOf(5000), 1);
  R.run("activeAccountStatus = { signedIn: true, phase: 'Lobby' }");
  await R.updateLivePanel();
  assert.equal(timeoutsOf(5000), 0);
  assert.equal(calls, 4);
});

test('live panel: overlapping polls never run two live:game requests at once', async () => {
  const d = deferred();
  let inFlight = 0;
  let maxInFlight = 0;
  api.getLiveGame = async () => { inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight); const v = await d.promise; inFlight -= 1; return v; };
  R.run("activeAccountStatus = { signedIn: true, phase: 'InProgress' }");
  const p1 = R.updateLivePanel();
  const p2 = R.updateLivePanel();
  const p3 = R.updateLivePanel();
  d.resolve(inGame);
  await Promise.all([p1, p2, p3]);
  assert.equal(maxInFlight, 1);
});

test('live panel: re-entering a live phase while a stale request is still in flight shows the panel without waiting for the next poll',
  async () => {
    const d = deferred();
    let calls = 0;
    api.getLiveGame = () => { calls += 1; return calls === 1 ? d.promise : Promise.resolve(champSelect); };
    R.run("activeAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
    const p1 = R.updateLivePanel();
    R.run("activeAccountStatus = { signedIn: true, phase: 'Lobby' }");
    await R.updateLivePanel(); // dodge
    R.run("activeAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
    await R.updateLivePanel(); // requeued, popped instantly
    d.resolve(champSelect);
    await p1;
    await settle();
    assert.equal(R.byId('livePanel').classList.contains('hidden'), false);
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

test('privacy: the renderer never shows a name for a hidden champ-select player, even if one were sent', () => {
  R.renderLivePanel({ ok: true, state: 'champSelect', queueId: 420, myTeam: [{ hidden: true, name: 'Leaked#NAME', rank: { tier: 'GOLD', rank: 'I', lp: 1 }, position: 'top' }], enemies: [] });
  const t = texts(R.byId('liveBody')).join(' ');
  assert.doesNotMatch(t, /Leaked|GOLD|Gold/);
  assert.match(t, /Hidden \(ranked champ select\)/);
});

// --- Accessibility ----------------------------------------------------------------

test('a11y: the live panel\'s 1-second clock is not inside an aria-live region (it would be announced every second)',
  () => {
    const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
    const section = /<section id="livePanel"[^>]*>/.exec(html)[0];
    const liveSub = /<span id="liveSub"[^>]*>/.exec(html)[0];
    const panelIsLive = /aria-live="(polite|assertive)"/.test(section);
    const subOptsOut = /aria-live="off"/.test(liveSub);
    assert.ok(!panelIsLive || subOptsOut, 'the ticking clock sits inside a polite live region');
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

test('N57 re-check: any number of calls during one in-flight request cause exactly one rerun; the rerun reads the current phase', async () => {
  const d = deferred();
  let calls = 0;
  api.getLiveGame = () => { calls += 1; return calls === 1 ? d.promise : Promise.resolve(champSelect); };
  R.run("activeAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
  const p = R.updateLivePanel();
  for (let i = 0; i < 5; i++) await R.updateLivePanel();
  d.resolve(champSelect);
  await p;
  await settle();
  assert.equal(calls, 2, 'one request + one rerun');
  assert.equal(R.run('liveRunning'), false);
  assert.equal(R.run('liveRerun'), false);

  // Rerun after the phase ended: no request, panel hidden.
  const d2 = deferred();
  calls = 0;
  api.getLiveGame = () => { calls += 1; return d2.promise; };
  const p2 = R.updateLivePanel();
  await R.updateLivePanel(); // sets liveRerun
  R.run("activeAccountStatus = { signedIn: true, phase: 'EndOfGame' }");
  d2.resolve(inGame);
  await p2;
  await settle();
  assert.equal(calls, 1, 'the rerun saw EndOfGame and did not ask main');
  assert.equal(R.byId('livePanel').classList.contains('hidden'), true);
});

const said = () => R.byId('liveAnnounce').textContent;

test('N49 re-check: the status line speaks on state changes only, never on re-renders or clock ticks', () => {
  R.byId('liveAnnounce').textContent = '';
  R.run("lastLiveAnnouncement = ''");
  R.renderLivePanel(champSelect);
  assert.equal(said(), 'Live game: champ select');
  R.byId('liveAnnounce').textContent = 'sentinel';
  R.renderLivePanel(champSelect);
  R.renderLivePanel(champSelect);
  assert.equal(said(), 'sentinel', 'a re-render with the same state is silent');
  R.renderLivePanel(inGame);
  assert.equal(said(), 'Live game: in game — players loaded');
  R.byId('liveAnnounce').textContent = 'sentinel';
  for (const [, t] of timers.intervals) if (t.ms === 1000) t.fn();
  assert.equal(said(), 'sentinel', 'the clock tick is silent');
  R.renderLivePanel({ ok: true, state: 'none' });
  assert.equal(said(), 'Live game ended');
});

test('N49 re-check: leaving the game through the 15 s poll (the normal path) announces the end, and the next game is announced again',
  async () => {
    api.getLiveGame = async () => champSelect;
    R.run("lastLiveAnnouncement = ''");
    R.run("activeAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
    await R.updateLivePanel();
    assert.equal(said(), 'Live game: champ select');
    R.run("activeAccountStatus = { signedIn: true, phase: 'Lobby' }"); // dodge, seen by the 15 s poll
    await R.updateLivePanel();
    assert.equal(said(), 'Live game ended', 'leaving is announced');
    R.run("activeAccountStatus = { signedIn: true, phase: 'ChampSelect' }"); // re-queued
    await R.updateLivePanel();
    assert.equal(said(), 'Live game: champ select', 'the new champ select is announced');
  });

test('N49 re-check: index.html — no aria-live on the panel or the popup body; both status lines exist', () => {
  const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
  assert.doesNotMatch(/<section id="livePanel"[^>]*>/.exec(html)[0], /aria-live/);
  assert.doesNotMatch(/<div id="gameModalBody"[^>]*>/.exec(html)[0], /aria-live/);
  assert.match(html, /id="liveAnnounce" class="visually-hidden" role="status"/);
  assert.match(html, /id="gameAnnounce" class="visually-hidden" role="status"/);
});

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
  { todo: 'BUG (Info): if riot:matchTimeline ever rejects (it normally resolves {ok:false}), setGameView throws (unhandled in the click handler) and keeps the rejected timelinePromise, so every later tab click re-throws and the body stays "Loading the timeline…", src/renderer.js:3092-3097 (await at :3095)' },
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
