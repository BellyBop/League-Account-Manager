'use strict';

// The Rank history section on each card (src/renderer/rankHistory.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, settle } = require('../helpers/rendererVm');

const updates = [];
const R = loadRenderer({
  updateAccount: async (id, changes) => { updates.push({ id, changes: JSON.parse(JSON.stringify(changes)) }); return { ok: true, accounts: [] }; },
});

const today = R.localDayKey();
const day = (n) => R.addDays(today, -n);
const reading = (tier, division, lp) => ({ tier, division, lp });

function seed(records, account = {}) {
  const a = { id: 'a1', riotId: 'A#1', region: 'oce', cache: { solo: null }, ...account };
  R.run(`setAccounts([${JSON.stringify(a)}]); dailyRecords = ${JSON.stringify({ a1: records })}`);
  return R.run('accounts[0]');
}

const header = (section) => section.querySelector('.history-toggle');
const body = (section) => section.querySelector('.history-body');
const texts = (n) => n.descendants().map((c) => c.textContent).join(' | ');

test('collapsed by default; opening saves the choice on the Account', async () => {
  updates.length = 0;
  const a = seed({});
  const section = R.rankHistorySection(a);
  assert.equal(header(section).getAttribute('aria-expanded'), 'false');
  assert.equal(body(section), null, 'nothing drawn while collapsed');

  header(section).click();
  await settle();
  assert.deepEqual(updates, [{ id: 'a1', changes: { ui: { historyOpen: true } } }]);
  assert.equal(a.ui.historyOpen, true);
  assert.equal(header(section).getAttribute('aria-expanded'), 'true');
  assert.ok(body(section));

  header(section).click();
  await settle();
  assert.deepEqual(updates[1], { id: 'a1', changes: { ui: { historyOpen: false } } });
  assert.equal(body(section), null);
});

test('an Account saved open is drawn open (the state survives a restart)', () => {
  const a = seed({}, { ui: { historyOpen: true } });
  const section = R.rankHistorySection(a);
  assert.equal(header(section).getAttribute('aria-expanded'), 'true');
  assert.ok(body(section));
});

test('an Account with no records shows "No history yet"', () => {
  const a = seed({}, { ui: { historyOpen: true } });
  assert.match(texts(R.rankHistorySection(a)), /No history yet/);
});

test('last 30 days: games, W/L, LP gained and the tracked-since note', () => {
  const a = seed({
    [day(40)]: { queues: { solo: { games: 9, wins: 9, losses: 0, seconds: 1 } }, rank: { solo: reading('IRON', 'IV', 0), flex: null } },
    [day(3)]: { queues: { solo: { games: 4, wins: 3, losses: 1, seconds: 4000 }, q450: { games: 2, wins: 2, losses: 0, seconds: 2000 } }, rank: { solo: reading('GOLD', 'I', 80), flex: null } },
    [day(1)]: { queues: { solo: { games: 3, wins: 1, losses: 2, seconds: 3000 } }, rank: { solo: reading('PLATINUM', 'IV', 10), flex: reading('SILVER', 'II', 5) } },
  }, { ui: { historyOpen: true } });
  const section = R.rankHistorySection(a);
  const summary = section.querySelector('.history-summary').textContent;
  assert.match(summary, /7 games/, 'Solo/Duo only, last 30 days only');
  assert.match(summary, /4W 3L/);
  assert.match(summary, /\+30 LP/, 'Gold I 80 -> Platinum IV 10 across the promotion');
  assert.match(texts(section), /Rank tracked since/);
  assert.equal(section.querySelectorAll('path').filter((p) => p.getAttribute('class') === 'chart-line').length, 1);
});

test('Solo/Flex and LP gained/Rank toggles redraw the section', () => {
  const a = seed({
    [day(2)]: { queues: { flex: { games: 2, wins: 2, losses: 0, seconds: 10 } }, rank: { solo: null, flex: reading('SILVER', 'II', 5) } },
    [day(1)]: { queues: { flex: { games: 1, wins: 0, losses: 1, seconds: 10 } }, rank: { solo: null, flex: reading('SILVER', 'II', 25) } },
  }, { ui: { historyOpen: true } });
  const section = R.rankHistorySection(a);
  assert.match(texts(section), /No rank data/, 'Solo/Duo first: nothing for it');

  // Redrawn in place: the same section element, new contents.
  section.querySelectorAll('.seg-btn').find((b) => b.dataset.queue === 'flex').click();
  assert.match(section.querySelector('.history-summary').textContent, /3 games · 2W 1L · \+20 LP/);
  const axis = () => section.querySelectorAll('text').filter((t) => t.getAttribute('class') === 'chart-axis').map((t) => t.textContent);
  assert.ok(axis().some((t) => /^\+?\d+$/.test(t)), 'LP gained axis by default');

  section.querySelectorAll('.seg-btn').find((b) => b.dataset.metric === 'rank').click();
  const divisions = () => section.querySelectorAll('text').filter((t) => /rp-division-label/.test(t.getAttribute('class') || '')).map((t) => t.textContent);
  assert.ok(divisions().includes('S2'), 'the rank progression chart after the toggle');
  assert.match(texts(section.querySelector('.rp-game')), /Silver II 25 LP/, 'the latest point is picked');

  // The choice is kept for this card when it's rebuilt.
  const rebuilt = R.rankHistorySection(a);
  assert.ok(rebuilt.querySelector('.rank-progression'));
});

test('the card shows the section under the Today strip', () => {
  const a = seed({}, { cache: { solo: null, flex: null, games: [] } });
  const card = R.buildCard(a);
  const kids = card.children.map((c) => c.className);
  const todayAt = kids.indexOf('today-strip');
  assert.ok(todayAt >= 0);
  assert.equal(kids[todayAt + 1], 'rank-history');
});
