'use strict';

// The Stats tab (src/renderer/stats.js): Accounts | Stats switch, side panel
// (Period, Queue, Accounts, fill progress), ranked and unranked content, and
// the Top mastery strip's move from Accounts to Stats.

process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { loadRenderer } = require('../helpers/rendererVm');
const { fromRoot } = require('../helpers/stubs');

const saved = [];
const R = loadRenderer({
  saveSettings: async (s) => { saved.push(JSON.parse(JSON.stringify(s))); return s; },
});

const today = R.localDayKey();
const day = (n) => R.addDays(today, -n);
const reading = (tier, division, lp) => ({ tier, division, lp });
const tally = (games, wins, seconds) => ({ games, wins, losses: games - wins, seconds });

function seed() {
  const accounts = [
    { id: 'a1', riotId: 'Main#OCE', accountType: 'Main', region: 'oce' },
    { id: 'a2', riotId: 'Smurf#1', accountType: 'Smurf', region: 'oce' },
  ];
  const records = {
    a1: {
      [day(2)]: { queues: { solo: tally(3, 2, 5400), q450: tally(2, 1, 2400) }, rank: { solo: reading('GOLD', 'I', 80), flex: null } },
      [day(1)]: { queues: { solo: tally(2, 2, 3600) }, rank: { solo: reading('PLATINUM', 'IV', 30), flex: null } },
    },
    a2: {
      [day(1)]: { queues: { q450: tally(4, 3, 4800), q1700: tally(1, 0, 900) }, rank: { solo: reading('SILVER', 'II', 10), flex: null } },
      [day(0)]: { queues: { solo: tally(1, 0, 1800) }, rank: { solo: reading('SILVER', 'II', 0), flex: null } },
    },
  };
  R.run(`
    setAccounts(${JSON.stringify(accounts)});
    dailyRecords = ${JSON.stringify(records)};
    queueNames = ${JSON.stringify({ solo: 'Solo/Duo', flex: 'Flex', fives: 'Ranked 5s', q450: 'ARAM', q1700: 'Arena' })};
    settings = { fivesQueueIds: [] };
    statsState.period = '30d'; statsState.queue = 'solo'; statsState.selected = null; statsState.metric = 'lp';
    setFillProgress(null);
    historyComplete = new Set();
  `);
  saved.length = 0;
  R.renderStats();
}

const rail = () => R.byId('statsRail');
const main = () => R.byId('statsMain');
const all = (root, cls) => root.querySelectorAll(`.${cls}`);
const one = (root, cls) => all(root, cls)[0];
const text = (n) => (n ? [n.textContent, ...n.descendants().map((c) => c.textContent)].join(' ') : '');
const pick = (cls, key, value) => all(rail(), cls).find((b) => b.dataset[key] === value);

test('the Accounts | Stats switch shows one view at a time and is remembered', () => {
  seed();
  R.setupStatsView(); // wires the tabs; no saved view means Accounts
  assert.equal(R.byId('statsView').classList.contains('hidden'), true);
  saved.length = 0;
  R.showView('stats');
  assert.equal(R.byId('statsView').classList.contains('hidden'), false);
  assert.equal(R.byId('accountsView').classList.contains('hidden'), true);
  assert.equal(R.byId('viewStatsBtn').getAttribute('aria-selected'), 'true');
  assert.equal(R.byId('viewAccountsBtn').getAttribute('aria-selected'), 'false');
  assert.deepEqual(saved.pop(), { view: 'stats' });

  R.byId('viewAccountsBtn').click();
  assert.equal(R.byId('statsView').classList.contains('hidden'), true);
  assert.equal(R.byId('accountsView').classList.contains('hidden'), false);
  assert.deepEqual(saved.pop(), { view: 'accounts' });
});

test('the saved view is restored at start-up', () => {
  R.run("settings = { view: 'stats', statsPeriod: '7d', statsQueue: 'name:ARAM', statsAccounts: ['a2'] }");
  R.setupStatsView();
  assert.equal(R.byId('statsView').classList.contains('hidden'), false);
  assert.equal(R.run('statsState.period'), '7d');
  assert.equal(R.run('statsState.queue'), 'name:ARAM');
  assert.deepEqual([...R.run('statsState.selected')], ['a2']);
  R.showView('accounts');
});

test('Queue cards: All Queues first, then each Queue with hours and games', () => {
  seed();
  const cards = all(rail(), 'qcard');
  assert.deepEqual(cards.map((c) => c.dataset.queue), ['all', 'solo', 'flex', 'name:ARAM', 'name:Arena']);
  assert.match(text(cards[0]), /13 games/);
  assert.match(text(cards[3]), /2h 0m · 6 games/);
  assert.equal(cards[1].getAttribute('aria-pressed'), 'true');
});

test('Account cards show rank, LP change and a trend line for a ranked Queue', () => {
  seed();
  const card = pick('acard', 'account', 'a1');
  assert.match(text(card), /Platinum IV 30 LP/);
  assert.match(text(card), /\+50/);
  assert.ok(card.querySelectorAll('path').length, 'a sparkline');
});

test('...and games, W/L, playtime and per-day bars otherwise', () => {
  seed();
  pick('qcard', 'queue', 'name:ARAM').click();
  const card = pick('acard', 'account', 'a2');
  assert.match(text(card), /4 games · 3W 1L · 1h 20m/);
  assert.equal(card.querySelectorAll('path').length, 0);
  assert.ok(card.querySelectorAll('rect').length, 'mini bars');
  assert.deepEqual(saved.pop(), { statsPeriod: '30d', statsQueue: 'name:ARAM', statsAccounts: null });
});

test('"Only main" selects Main Accounts; All selects every Account', () => {
  seed();
  all(rail(), 'stats-only-main')[0].click();
  assert.deepEqual([...R.run('statsState.selected')], ['a1']);
  assert.equal(pick('acard', 'account', 'a2').getAttribute('aria-pressed'), 'false');
  assert.deepEqual(saved.pop().statsAccounts, ['a1']);
  all(rail(), 'stats-all')[0].click();
  assert.equal(R.run('statsState.selected'), null);
  assert.deepEqual(saved.pop().statsAccounts, null);
});

test('Account toggles change the table', () => {
  seed();
  const rows = () => all(main(), 'stats-row').map((r) => r.dataset.account);
  assert.deepEqual(rows().sort(), ['a1', 'a2']);
  pick('acard', 'account', 'a2').click();
  assert.deepEqual(rows(), ['a1']);
  pick('acard', 'account', 'a2').click();
  assert.deepEqual(rows().sort(), ['a1', 'a2']);
});

test('a ranked Queue shows the LP panels; the chart notes when rank tracking began', () => {
  seed();
  for (const cls of ['stats-lp-chart', 'stats-net-bars', 'stats-weekday']) assert.ok(one(main(), cls), cls);
  assert.equal(one(main(), 'stats-playtime'), undefined);
  assert.match(text(one(main(), 'stats-lp-chart')), /Rank tracked since/);
  const tiles = all(main(), 'stats-tile').map((t) => text(t));
  assert.equal(tiles.length, 5);
  assert.match(tiles[0], /Net LP.*\+40/, 'a1 +50 (promotion), a2 -10');
  assert.match(tiles[1], /6 games|Games.*6/);
  assert.match(tiles[4], /Best day/);
});

test('Ranked 5s has LP, so it gets the LP panels', () => {
  seed();
  R.run("statsState.queue = 'fives'");
  R.renderStats();
  for (const cls of ['stats-lp-chart', 'stats-net-bars', 'stats-weekday']) assert.ok(one(main(), cls), cls);
  assert.equal(one(main(), 'stats-playtime'), undefined);
});

test('the LP gained / Rank toggle switches the chart\'s axis', () => {
  seed();
  const texts = (cls) => one(main(), 'stats-lp-chart').querySelectorAll('text').filter((t) => (t.getAttribute('class') || '').includes(cls)).map((t) => t.textContent);
  assert.ok(!texts('chart-axis').some((t) => /Gold|Silver|Platinum/.test(t)));
  assert.deepEqual(texts('rp-division-label'), [], 'LP gained: no division scale');
  all(main(), 'seg-btn').find((b) => b.dataset.metric === 'rank').click();
  assert.ok(texts('rp-division-label').some((t) => /^[GSP][1-4]$/.test(t)), 'Rank: the division scale (G1, S2, …)');
});

test('Rank is game by game: one Account with its game panel, several a line each with a dot per game', () => {
  seed();
  R.run(`dailyRecords.a1[${JSON.stringify(day(1))}].gameRanks = [
    { queue: 'solo', at: 1000, tier: 'PLATINUM', division: 'IV', lp: 10, lpChange: 22, matchId: null, figures: null },
    { queue: 'solo', at: 2000, tier: 'PLATINUM', division: 'IV', lp: 30, lpChange: 20, matchId: null, figures: null },
  ]`);
  R.run("statsState.metric = 'rank'");
  R.renderStats();
  const chart = () => one(main(), 'stats-lp-chart');
  assert.equal(one(chart(), 'rank-progression'), undefined, 'two Accounts: no game panel');
  const svg = chart().querySelector('svg');
  assert.equal(svg.getAttribute('aria-label'), 'Rank progression, game by game, per Account');
  const dots = svg.querySelectorAll('circle').filter((c) => /rp-dot/.test(c.getAttribute('class') || ''));
  // a1: day 2's saved rank, then its two games (day 1's saved rank equals the last);
  // a2: its two days' saved ranks.
  assert.equal(dots.length, 5);
  assert.equal(dots.filter((d) => d.getAttribute('fill') !== 'none').length, 2, 'a filled dot per captured game');
  assert.equal(all(chart(), 'chart-legend-item').length, 2, 'a legend names each line');
  assert.doesNotMatch(text(chart()), /Pick one Account/);

  R.run("statsState.selected = new Set(['a1'])");
  R.renderStats();
  assert.ok(one(chart(), 'rank-progression'), 'one Account: its game-by-game chart and panel');

  R.run("statsState.selected = null; statsState.metric = 'lp'");
  R.renderStats();
  assert.equal(chart().querySelector('svg').getAttribute('aria-label'), 'LP gained over time', 'LP gained stays daily');
});

test('an unranked Queue or All Queues hides the LP panels and shows Playtime by Queue', () => {
  for (const queue of ['name:ARAM', 'all']) {
    seed();
    R.run(`statsState.queue = '${queue}'`);
    R.renderStats();
    for (const cls of ['stats-lp-chart', 'stats-net-bars', 'stats-weekday']) assert.equal(one(main(), cls), undefined, `${queue}: ${cls}`);
    assert.ok(one(main(), 'stats-playtime'), queue);
    assert.equal(all(main(), 'stats-tile').length, 3);
  }
});

test('Playtime by Queue totals match the per-Account table', () => {
  seed();
  R.run("statsState.queue = 'all'");
  R.renderStats();
  const total = one(main(), 'stats-playtime-total');
  const tableTotal = one(main(), 'stats-total-row');
  assert.match(text(total), /13/);
  assert.match(text(tableTotal), /13/);
  assert.match(text(total), /5h 15m/);
  assert.match(text(tableTotal), /5h 15m/);
});

test('with one Queue picked, its highlighted Playtime by Queue row matches the per-Account total', () => {
  seed();
  R.run("statsState.queue = 'name:ARAM'");
  R.renderStats();
  const current = all(main(), 'stats-playtime-row').find((r) => r.className.includes('current'));
  const tableTotal = one(main(), 'stats-total-row');
  assert.ok(current, 'the picked Queue is highlighted');
  assert.match(text(current), /ARAM.*2h.*6/);
  assert.match(text(tableTotal), /6.*2h/);
  assert.match(text(one(main(), 'stats-playtime')), /ARAM highlighted/);
});

test('"Only main" shows as pressed while exactly the Main Accounts are picked', () => {
  seed();
  const onlyMain = () => one(rail(), 'stats-only-main');
  assert.equal(onlyMain().getAttribute('aria-pressed'), 'false');
  onlyMain().click();
  assert.equal(onlyMain().getAttribute('aria-pressed'), 'true');
  assert.equal(one(rail(), 'stats-all').getAttribute('aria-pressed'), 'false');
  pick('acard', 'account', 'a2').click();
  assert.equal(onlyMain().getAttribute('aria-pressed'), 'false');
});

test('the progress line shows filling, paused and done', () => {
  seed();
  const line = () => R.byId('statsProgress').textContent;
  R.run('setFillProgress({ accountsDone: 1, accountsTotal: 2, gamesScanned: 140, paused: false })');
  R.renderFillProgress();
  assert.match(line(), /Filling history: 1 of 2 Accounts · 140 games/);
  R.run("setFillProgress({ accountsDone: 1, accountsTotal: 2, gamesScanned: 140, paused: true, pauseReason: 'expiredKey' })");
  R.renderFillProgress();
  assert.match(line(), /Paused: API key expired/);
  R.run("setFillProgress({ accountsDone: 0, accountsTotal: 2, gamesScanned: 0, paused: true, pauseReason: 'noKey' })");
  R.renderFillProgress();
  assert.match(line(), /Paused: add a Riot API key in Settings/);
  R.run('setFillProgress({ accountsDone: 2, accountsTotal: 2, gamesScanned: 300, paused: false })');
  R.renderFillProgress();
  assert.match(line(), /History complete · 300 games/);
});

test('fill progress that arrives before the Stats panel is drawn is ignored, not thrown', () => {
  const real = R.document.getElementById;
  R.document.getElementById = (id) => (id === 'statsProgress' ? null : real(id));
  try {
    R.run('setFillProgress({ accountsDone: 0, accountsTotal: 2, gamesScanned: 0, paused: false })');
    assert.doesNotThrow(() => R.renderFillProgress());
  } finally {
    R.document.getElementById = real;
  }
});

test('no Accounts selected asks for one instead of drawing empty panels', () => {
  seed();
  R.run('statsState.selected = new Set()');
  R.renderStats();
  assert.match(text(main()), /Pick at least one Account/);
});

test('the Top mastery strip is on Stats, the Roster stays on Accounts', () => {
  const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
  const section = (id) => {
    const start = html.indexOf(`<div id="${id}"`);
    const end = html.indexOf(`<!-- /${id} -->`);
    assert.ok(start >= 0 && end > start, `${id} is delimited`);
    return html.slice(start, end);
  };
  assert.match(section('statsView'), /id="masteryWidget"/);
  assert.doesNotMatch(section('accountsView'), /id="masteryWidget"/);
  assert.match(section('accountsView'), /id="rosterWidget"/);
  assert.doesNotMatch(section('statsView'), /id="rosterWidget"/);
  assert.equal((html.match(/id="masteryWidget"/g) || []).length, 1);
});

test('a finished history fill notes where Riot\'s match history starts, when the Period reaches past it', () => {
  seed();
  const note = () => one(main(), 'stats-history-note');
  assert.equal(note(), undefined, 'no note while the fill is still going');
  R.run("historyComplete = new Set(['a1'])");
  R.renderStats();
  assert.match(text(note()), /Riot's match history for Main starts .*\. Older games can't be counted\./);
  assert.match(note().title, /Main: from/);
  R.run("historyComplete = new Set(['a1', 'a2'])");
  R.renderStats();
  assert.match(text(note()), /for these Accounts starts between .* and .*\./);
  R.run("statsState.period = '7d'; dailyRecords.a1 = { [addDays(localDayKey(), -20)]: { queues: { solo: { games: 1, wins: 1, losses: 0, seconds: 1 } }, rank: {} } }");
  R.renderStats();
  assert.match(text(note()), /for Smurf starts/, 'a1 starts before the 7-day Period, so only a2 is noted');
});

test('Only picks just that Account; None clears; the header counts what is picked', () => {
  seed();
  const count = () => text(one(rail(), 'stats-accounts-count'));
  assert.equal(count(), '2');
  pick('acard-only', 'account', 'a2').click();
  assert.deepEqual([...R.run('statsState.selected')], ['a2']);
  assert.deepEqual(saved.pop().statsAccounts, ['a2']);
  assert.equal(count(), '1/2');
  assert.deepEqual(all(main(), 'stats-row').map((r) => r.dataset.account), ['a2']);
  all(rail(), 'stats-none')[0].click();
  assert.equal(R.run('statsState.selected').size, 0);
  assert.equal(all(rail(), 'stats-none')[0].getAttribute('aria-pressed'), 'true');
  assert.equal(count(), '0/2');
  assert.match(text(main()), /Pick at least one Account/);
});

test('None holds the panels\' height so the page doesn\'t jump; picking again releases it', () => {
  seed();
  main().offsetHeight = 900;
  all(rail(), 'stats-none')[0].click();
  assert.equal(main().style.minHeight, '900px');
  R.renderStats();
  assert.equal(main().style.minHeight, '900px', 'stays while nothing is picked');
  all(rail(), 'stats-all')[0].click();
  assert.equal(main().style.minHeight, '');
});

test('the Queue list keeps its cards whatever is picked, so the Accounts list below it doesn\'t move', () => {
  seed();
  const queues = () => all(rail(), 'qcard').map((c) => c.dataset.queue);
  const before = queues();
  pick('acard-only', 'account', 'a1').click();
  assert.deepEqual(queues(), before, 'a1 never played Arena, but Arena stays listed');
  assert.match(text(pick('qcard', 'queue', 'name:Arena')), /0h 0m · 0 games/);
  all(rail(), 'stats-none')[0].click();
  assert.deepEqual(queues(), before);
  all(rail(), 'stats-all')[0].click();
  assert.deepEqual(queues(), before);
});
