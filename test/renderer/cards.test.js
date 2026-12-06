'use strict';

// Account cards: identity line, rank badges, goal block, notes and their
// drafts across re-renders, card links and timestamps.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const R = loadRenderer();

test('opggUrl encodes the Riot ID', () => {
  assert.equal(
    R.opggUrl({ region: 'oce', riotId: 'Some Name#OC E' }, null),
    'https://www.op.gg/summoners/oce/Some%20Name-OC%20E'
  );
  assert.equal(R.opggUrl({ region: 'oce', riotId: 'no-tag' }, null), null);
});

test('timeAgo', () => {
  // The vm context has its own Date, so use offsets from the real clock.
  const now = Date.now();
  assert.equal(R.timeAgo(null), 'never');
  assert.equal(R.timeAgo(now - 5 * 60000 - 1000), '5m ago');
  assert.equal(R.timeAgo(now - 3 * 3600000 - 1000), '3h ago');
  assert.equal(R.timeAgo(now - 2 * 86400000 - 1000), '2d ago');
  assert.equal(R.timeAgo(now + 60000), '0m ago', 'a future timestamp (clock skew) clamps to 0m');
});

test('HTML injection surfaces', async (t) => {
  await t.test('user-controlled Account Type / notes / login are escaped in the card identity', () => {
    const html = R.metaLine({ loginUsername: '<b>x</b>', email: '"><img>' });
    assert.ok(!html.includes('<b>') && !html.includes('<img>'));
    assert.ok(!R.ignHtml({ riotId: '<i>a</i>#<u>b</u>' }, null).includes('<i>'));
  });

  await t.test(
    'region text in the card sub-line is escaped',
    () => {
      R.run('regions = {}');
      const html = R.subLine({ region: '<img src=x>' }, null);
      assert.ok(!html.includes('<img'), html);
    }
  );

  await t.test(
    'Riot-supplied rank fields are escaped in rank badges',
    () => {
      const badge = R.rankBadge('Solo/Duo', { tier: 'GOLD<script>', rank: 'I', lp: 1, wins: 1, losses: 1 });
      assert.ok(!badge.innerHTML.includes('<script>'));
    }
  );
});

// --- rank badge / goal / last-LP rendering ---------------------------------
test('rankBadge: apex tiers hide the division, numbers are coerced, null is Unranked', () => {
  const master = R.rankBadge('Solo/Duo', { tier: 'MASTER', rank: 'I', lp: 120, wins: 10, losses: 5 });
  assert.match(master.innerHTML, /Master · 120 LP/);
  const gold = R.rankBadge('Flex', { tier: 'GOLD', rank: 'II', lp: '<b>', wins: 'x', losses: 3 });
  assert.match(gold.innerHTML, /Gold II · 0 LP/);
  assert.match(gold.innerHTML, /0W 3L · 0% WR/);
  const none = R.rankBadge('5s', null);
  assert.ok(!/undefined/.test(none.innerHTML));
});

test(
  'buildGoalBlock escapes a non-numeric goalProgress.lpToGo (e.g. from an imported backup)',
  () => {
    const block = R.buildGoalBlock({ goal: { tier: 'GOLD', rank: 'I' }, goalProgress: { lpToGo: '<a href="https://evil">click</a>', reached: false } });
    assert.ok(!block.innerHTML.includes('<a href'), block.innerHTML);
  }
);

// ---------------------------------------------------------------------------
// N2 / N7 — cards for a freshly restored account (derived state dropped)
// ---------------------------------------------------------------------------
test('N2/N7: a restored account (sessionLP/goalProgress/todayMatches null) renders without errors', () => {
  const R = loadRenderer();
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true }");
  const restored = {
    id: 'r1', accountType: 'Smurf', riotId: 'R#1', region: 'oce', notes: '', tags: ['<b>x</b>'],
    sessionLP: null, todayMatches: null, goal: { tier: 'GOLD', rank: 'I', setAt: 1 }, goalProgress: null,
    lpLog: [], lastLpDelta: { queue: 'solo', promoted: false, demoted: false, remake: false, lpChange: null, pre: null, post: null, capturedAt: 0, gameId: null },
    cache: null,
  };
  assert.doesNotThrow(() => R.buildCard(restored));
  // Once a refresh fills the cache but before goal progress lands:
  const withCache = { ...restored, cache: { solo: { tier: 'GOLD', rank: 'II', lp: 10, wins: 1, losses: 1 }, games: [] } };
  assert.doesNotThrow(() => R.buildCard(withCache));
  assert.match(R.buildGoalBlock(withCache).innerHTML, /Goal: Gold I/);
  // A sanitised lastLpDelta with no usable change shows nothing rather than "NaN LP".
  assert.equal(R.buildLastLpBlock(withCache), null);
  // Today strip with null sessionLP/netLpToday.
  assert.match(R.formatWinLossToday(R.todayWinLossFor(null, 'solo')), /&nbsp;/);
  assert.match(R.formatNetLpToday(R.todayNetLpFor(undefined, 'solo')), /No LP tracked/);
});

test('N14: refreshOne picks up fivesQueueIds and playtimeToday from the result', async () => {
  const R = loadRenderer({
    fetchAccountData: async () => ({ ok: true, data: { ign: 'A#1' }, sessionLP: null, goalProgress: null, netLpToday: null,
      playtimeToday: { date: '2026-01-01', seconds: 60 }, fivesQueueIds: [3140] }),
  });
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true, fivesQueueIds: [] }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce' }]");
  await R.refreshOne('a');
  assert.deepEqual([...R.run('settings.fivesQueueIds')], [3140]);
  assert.deepEqual({ ...R.run('accounts[0].playtimeToday') }, { date: '2026-01-01', seconds: 60 });
});

// ---------------------------------------------------------------------------
// Notes and note drafts across render()
// ---------------------------------------------------------------------------

// --- note drafts across render() ------------------------------------------
// Simulates what render() does around rebuilding the cards: capture from the
// old textareas, then restore into freshly built ones.
// `base` is the notes text the textarea was rendered with (buildNotes sets
// dataset.base); a value different from it means the user typed.
function cardWithNotes(id, value, base = value) {
  const card = new R.FakeElement();
  card.dataset.id = id;
  const ta = new R.FakeElement('textarea');
  ta.value = value;
  ta.dataset.base = base;
  ta.selectionStart = ta.selectionEnd = value.length;
  ta.closest = () => card;
  card.querySelector = () => ta;
  return { card, ta };
}
function rerender(oldCards, newNotesById) {
  const cardsEl = R.run('cardsEl');
  cardsEl.querySelectorAll = () => oldCards.map((c) => c.ta);
  const drafts = R.captureNoteDrafts();
  const rebuilt = Object.fromEntries(Object.entries(newNotesById).map(([id, notes]) => [id, cardWithNotes(id, notes)]));
  cardsEl.querySelector = (sel) => {
    const m = /data-id="(.*)"/.exec(sel);
    return m && rebuilt[m[1]] ? rebuilt[m[1]].card : null;
  };
  R.restoreNoteDrafts(drafts);
  cardsEl.querySelectorAll = () => [];
  cardsEl.querySelector = () => null;
  return rebuilt;
}

test('note drafts (M8)', async (t) => {
  await t.test('a focused, unsaved note keeps its text and cursor through a re-render', () => {
    R.run("accounts = [{ id: 'a', notes: 'saved' }]");
    const old = cardWithNotes('a', 'saved + typing', 'saved');
    old.ta.selectionStart = 3; old.ta.selectionEnd = 5;
    R.state.activeElement = old.ta;
    const rebuilt = rerender([old], { a: 'saved' });
    assert.equal(rebuilt.a.ta.value, 'saved + typing');
    assert.equal(R.state.activeElement, rebuilt.a.ta, 'focus moved to the rebuilt textarea');
    assert.deepEqual([rebuilt.a.ta.selectionStart, rebuilt.a.ta.selectionEnd], [3, 5]);
    R.state.activeElement = null;
  });

  await t.test('an unfocused unsaved note is kept too', () => {
    R.run("accounts = [{ id: 'a', notes: 'saved' }]");
    const rebuilt = rerender([cardWithNotes('a', 'draft', 'saved')], { a: 'saved' });
    assert.equal(rebuilt.a.ta.value, 'draft');
  });

  await t.test('a note matching the saved value is not treated as a draft', () => {
    R.run("accounts = [{ id: 'a', notes: 'saved' }]");
    const drafts = (() => {
      R.run('cardsEl').querySelectorAll = () => [cardWithNotes('a', 'saved').ta];
      const d = R.captureNoteDrafts();
      R.run('cardsEl').querySelectorAll = () => [];
      return d;
    })();
    assert.equal(drafts.length, 0);
  });

  await t.test('a draft for a card that is gone (deleted / filtered out) is dropped quietly', () => {
    R.run("accounts = [{ id: 'a', notes: '' }]");
    assert.doesNotThrow(() => rerender([cardWithNotes('a', 'draft')], {}));
  });

  await t.test(
    'notes changed elsewhere (Edit modal, backup restore) are not overwritten by the stale card text',
    () => {
      // Card was rendered with notes 'old'; the Edit modal then saved 'new'
      // and reloaded accounts before calling render().
      R.run("accounts = [{ id: 'a', notes: 'new' }]");
      const rebuilt = rerender([cardWithNotes('a', 'old')], { a: 'new' });
      assert.equal(rebuilt.a.ta.value, 'new');
    }
  );

  await t.test('when notes change elsewhere while focused, the saved notes win but focus stays', () => {
    R.run("accounts = [{ id: 'a', notes: 'new' }]");
    const old = cardWithNotes('a', 'old + typing', 'old');
    R.state.activeElement = old.ta;
    const rebuilt = rerender([old], { a: 'new' });
    assert.equal(rebuilt.a.ta.value, 'new');
    assert.equal(R.state.activeElement, rebuilt.a.ta);
    R.state.activeElement = null;
  });
});

// ---------------------------------------------------------------------------
// N1 — note drafts, driven through the real buildNotes()
// ---------------------------------------------------------------------------
test('N1: note drafts with the real buildNotes()', async (t) => {
  const R = loadRenderer();
  const cardsEl = R.run('cardsEl');
  // Puts a card built by the real buildNotes into #cards, like render() does.
  const mount = (account) => {
    const card = new R.FakeElement('article');
    card.dataset.id = account.id;
    const block = R.buildNotes(account);
    card.appendChild(block);
    cardsEl.appendChild(card);
    return { card, ta: block.children.find((c) => c.tagName === 'TEXTAREA'), saveBtn: block.children[1].children[1] };
  };
  const redraw = () => {
    const drafts = R.captureNoteDrafts();
    cardsEl.children = [];
    const rebuilt = R.run('accounts').map(mount);
    R.restoreNoteDrafts(drafts);
    return rebuilt;
  };
  t.afterEach(() => { cardsEl.children = []; R.state.activeElement = null; });

  await t.test('buildNotes records the text it rendered as dataset.base', () => {
    const { ta } = mount({ id: 'a', notes: 'hello' });
    assert.equal(ta.dataset.base, 'hello');
    assert.equal(mount({ id: 'b' }).ta.dataset.base, '');
  });

  await t.test('an Edit-modal save that changed the notes wins over the unchanged card text', () => {
    R.run("accounts = [{ id: 'a', notes: 'A' }]");
    mount(R.run('accounts')[0]);
    R.run("accounts = [{ id: 'a', notes: 'B' }]"); // modal saved B, list reloaded
    const [card] = redraw();
    assert.equal(card.ta.value, 'B');
  });

  await t.test('a typed draft survives a refresh render when nothing changed elsewhere', () => {
    R.run("accounts = [{ id: 'a', notes: 'A' }]");
    const { ta } = mount(R.run('accounts')[0]);
    ta.value = 'A + more';
    const [card] = redraw();
    assert.equal(card.ta.value, 'A + more');
    // and survives a second render too (base is still the saved text)
    cardsEl.children = [card.card];
    const [again] = redraw();
    assert.equal(again.ta.value, 'A + more');
  });

  await t.test(
    'text typed after clicking the card\'s own "Save notes" survives the next render',
    () => {
      R.run("accounts = [{ id: 'a', notes: 'A' }]");
      const { ta, saveBtn } = mount(R.run('accounts')[0]);
      ta.value = 'C';
      saveBtn.click(); // account.notes = 'C' (synchronously, before the IPC await)
      ta.value = 'C, then more typing';
      ta.focus();
      const [card] = redraw();
      assert.equal(card.ta.value, 'C, then more typing');
    }
  );

  await t.test('a draft on a card that a filter hides is lost (pre-existing, documented)', () => {
    R.run("accounts = [{ id: 'a', notes: 'A' }]");
    const { ta } = mount(R.run('accounts')[0]);
    ta.value = 'draft';
    const drafts = R.captureNoteDrafts();
    cardsEl.children = []; // filtered out: no card rebuilt
    R.restoreNoteDrafts(drafts);
    cardsEl.children = [];
    const [card] = R.run('accounts').map(mount); // filter cleared later
    assert.equal(card.ta.value, 'A', 'the draft is gone once its card was not rendered');
  });
});

// ---------------------------------------------------------------------------
// Card edits the main process refuses (accounts:update -> { ok: false, error })
// ---------------------------------------------------------------------------
test('a refused favorite toggle keeps the star as stored and says why', async () => {
  const updates = [];
  const R = loadRenderer({
    updateAccount: async (id, changes) => { updates.push([id, changes]); return { ok: false, error: 'EMPTY_RIOT_ID' }; },
  });
  R.run("regions = { kr: { label: 'KR' } }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'kr', favorite: false, tags: [] }]");

  await R.toggleFavorite(R.run('accounts')[0]);

  assert.equal(JSON.stringify(updates), JSON.stringify([['a', { favorite: true }]]));
  assert.equal(R.run('accounts')[0].favorite, false);
  assert.deepEqual([...R.alerts], ['Enter a Riot ID.']);
});

test('an accepted favorite toggle keeps the new star and shows nothing', async () => {
  const R = loadRenderer({ updateAccount: async () => ({ ok: true, accounts: [] }) });
  R.run("regions = { kr: { label: 'KR' } }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'kr', favorite: false, tags: [] }]");

  await R.toggleFavorite(R.run('accounts')[0]);

  assert.equal(R.run('accounts')[0].favorite, true);
  assert.deepEqual([...R.alerts], []);
});

test('a refused notes save keeps the typed text as an unsaved draft and says why', async () => {
  const R = loadRenderer({ updateAccount: async () => ({ ok: false, error: 'EMPTY_RIOT_ID' }) });
  R.run("accounts = [{ id: 'a', notes: 'old' }]");
  const account = R.run('accounts')[0];
  const block = R.buildNotes(account);
  const ta = block.children.find((c) => c.tagName === 'TEXTAREA');
  const [saved, saveBtn] = block.children[1].children;

  ta.value = 'new';
  saveBtn.click();
  await new Promise((r) => setImmediate(r));

  assert.equal(account.notes, 'old');
  assert.equal(ta.value, 'new');
  assert.equal(ta.dataset.base, 'old', 'still a draft, so the next render keeps it');
  assert.equal(saved.classList.contains('show'), false, 'no "Saved" tick');
  assert.deepEqual([...R.alerts], ['Enter a Riot ID.']);
});

test('an accepted notes save shows the "Saved" tick', async () => {
  const R = loadRenderer({ updateAccount: async () => ({ ok: true, accounts: [] }) });
  R.run("accounts = [{ id: 'a', notes: 'old' }]");
  const account = R.run('accounts')[0];
  const block = R.buildNotes(account);
  const ta = block.children.find((c) => c.tagName === 'TEXTAREA');
  const [saved, saveBtn] = block.children[1].children;

  ta.value = 'new';
  saveBtn.click();
  await new Promise((r) => setImmediate(r));

  assert.equal(account.notes, 'new');
  assert.equal(ta.dataset.base, 'new');
  assert.equal(saved.classList.contains('show'), true);
  assert.deepEqual([...R.alerts], []);
});
