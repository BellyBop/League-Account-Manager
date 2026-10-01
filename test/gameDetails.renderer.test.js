'use strict';

// Game details popup, renderer side: renderGameDetails / openGameModal and
// the "Last 5 games" buttons. Uses the shared fake-DOM harness.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/rendererVm');

const api = {};
const R = loadRenderer(api);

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
