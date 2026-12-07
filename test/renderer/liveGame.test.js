'use strict';

// Live game panel: champ select / in game views, polling and timers, request
// tokens, screen-reader announcements and privacy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { loadRenderer, settle } = require('../helpers/rendererVm');
const { deferred, fromRoot } = require('../helpers/stubs');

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
const intervalsOf = (ms) => [...timers.intervals.values()].filter((t) => t.ms === ms).length;
const timeoutsOf = (ms) => [...timers.timeouts.values()].filter((t) => t.ms === ms).length;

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
  R.run("signedInAccountStatus = { signedIn: true, phase: 'Lobby' }");
  await R.updateLivePanel();
  assert.equal(calls, 0);
  assert.equal(R.byId('livePanel').classList.contains('hidden'), true);
  R.run("signedInAccountStatus = { signedIn: false, phase: 'InProgress' }");
  await R.updateLivePanel();
  assert.equal(calls, 0, 'nobody signed in');
  R.run("signedInAccountStatus = { signedIn: true, phase: 'InProgress' }");
  await R.updateLivePanel();
  await settle();
  assert.equal(calls, 1);
  assert.equal(R.byId('liveTitle').textContent, 'Game starting');
  R.run("signedInAccountStatus = { signedIn: true, phase: 'EndOfGame' }");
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
  R.run("signedInAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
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
  R.run("signedInAccountStatus = { signedIn: true, phase: 'Lobby' }");
  await R.updateLivePanel();
  assert.equal(timeoutsOf(5000), 0);
  assert.equal(calls, 4);
});

test('live panel: overlapping polls never run two live:game requests at once', async () => {
  const d = deferred();
  let inFlight = 0;
  let maxInFlight = 0;
  api.getLiveGame = async () => { inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight); const v = await d.promise; inFlight -= 1; return v; };
  R.run("signedInAccountStatus = { signedIn: true, phase: 'InProgress' }");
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
    R.run("signedInAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
    const p1 = R.updateLivePanel();
    R.run("signedInAccountStatus = { signedIn: true, phase: 'Lobby' }");
    await R.updateLivePanel(); // dodge
    R.run("signedInAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
    await R.updateLivePanel(); // requeued, popped instantly
    d.resolve(champSelect);
    await p1;
    await settle();
    assert.equal(R.byId('livePanel').classList.contains('hidden'), false);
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

test('N57 re-check: any number of calls during one in-flight request cause exactly one rerun; the rerun reads the current phase', async () => {
  const d = deferred();
  let calls = 0;
  api.getLiveGame = () => { calls += 1; return calls === 1 ? d.promise : Promise.resolve(champSelect); };
  R.run("signedInAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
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
  R.run("signedInAccountStatus = { signedIn: true, phase: 'EndOfGame' }");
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
    R.run("signedInAccountStatus = { signedIn: true, phase: 'ChampSelect' }");
    await R.updateLivePanel();
    assert.equal(said(), 'Live game: champ select');
    R.run("signedInAccountStatus = { signedIn: true, phase: 'Lobby' }"); // dodge, seen by the 15 s poll
    await R.updateLivePanel();
    assert.equal(said(), 'Live game ended', 'leaving is announced');
    R.run("signedInAccountStatus = { signedIn: true, phase: 'ChampSelect' }"); // re-queued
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

// --- a real buildLiveView rendered by the panel -------------------------------
// Builds the view with lib/liveGame.js against strict injected fakes (any
// non-API puuid is rejected the way Riot rejects it), then renders it.
{
  const { buildLiveView, resetLiveGameCache } = require('../../lib/liveGame');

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

  test('a Flex/5s game: a player shown with their Solo/Duo rank (fallback) is labelled as such, not as Flex',
    async () => {
      resetLiveGameCache();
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
}
