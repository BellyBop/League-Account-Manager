'use strict';

// Fifth QA pass (renderer): the N31 day-gating and midnight timer, N34's
// clear-search-and-filters path out of Find, and N30's per-kind "not on"
// hint. src/renderer.js runs unmodified in a vm (test/helpers/rendererVm.js,
// a copy of qa4's fake DOM).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, rowParts, findRows } = require('./helpers/rendererVm');

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const yesterdayKey = () => { const d = new Date(); d.setDate(d.getDate() - 1); return dayKey(d); };
const stripBody = (R, account) => R.todayBadge(account).children.find((c) => c.classList.contains('today-body')) ||
  R.todayBadge(account).children[1];

// ---------------------------------------------------------------------------
// N31: dated sessionLP
// ---------------------------------------------------------------------------
test('N31: todayDataIsCurrent and the extra `date` key on sessionLP', async (t) => {
  const R = loadRenderer();
  const today = R.localTodayKey();

  await t.test('renderer localTodayKey matches main todayKey (lib/rank.js) for the same clock', () => {
    const { todayKey } = require('../lib/rank');
    assert.equal(today, todayKey());
  });

  await t.test('dated today -> current; dated yesterday -> not; nothing dated -> current (legacy)', () => {
    assert.equal(R.todayDataIsCurrent({ sessionLP: { date: today } }), true);
    assert.equal(R.todayDataIsCurrent({ sessionLP: { date: yesterdayKey() } }), false);
    assert.equal(R.todayDataIsCurrent({ sessionLP: { solo: { wins: 1, losses: 0 } } }), true);
    assert.equal(R.todayDataIsCurrent({}), true);
    assert.equal(R.todayDataIsCurrent({ sessionLP: null }), true, 'restored backup: sessionLP null');
  });

  await t.test('sessionLP.date wins over the fallbacks; undated sessionLP falls back to todayMatches, then playtime', () => {
    assert.equal(R.todayDataIsCurrent({ sessionLP: { date: today }, todayMatches: { date: '2000-01-01' } }), true);
    assert.equal(R.todayDataIsCurrent({ sessionLP: {}, todayMatches: { date: '2000-01-01' }, playtimeToday: { date: today } }), false);
    assert.equal(R.todayDataIsCurrent({ playtimeToday: { date: today } }), true);
    assert.equal(R.todayDataIsCurrent({ sessionLP: { date: 12345 } }), true, 'a non-string date is ignored, not compared');
  });

  await t.test('the `date` key is never read as a queue by the W/L readers', () => {
    const sessionLP = { date: today, solo: { wins: 2, losses: 1 }, flex: { wins: 0, losses: 1 }, fives: { wins: 0, losses: 0 } };
    assert.deepEqual({ ...R.todayWinLossFor(sessionLP, 'solo') }, { wins: 2, losses: 1 });
    assert.equal(R.todayWinLossFor({ date: today }, 'solo'), null);
    assert.equal(R.trayTodayText({ sessionLP, netLpToday: { solo: { total: 15, gamesCounted: 1 } } }), '2W 2L · +15 LP');
  });

  await t.test('the Today strip shows today-dated numbers and hides yesterday-dated ones', () => {
    const live = stripBody(R, { id: 'x1', sessionLP: { date: today, solo: { wins: 3, losses: 1 } } });
    assert.match(live.innerHTML, /3W/);
    const stale = stripBody(R, { id: 'x2', sessionLP: { date: yesterdayKey(), solo: { wins: 3, losses: 1 } } });
    assert.match(stale.innerHTML, /No games today/);
  });

  await t.test(
    "LP captured live today (from the League Client) still shows when the last successful Riot refresh was yesterday (expired key)",
    () => {
      const account = {
        id: 'k1',
        _error: 'EXPIRED_KEY',
        sessionLP: { date: yesterdayKey(), solo: { wins: 5, losses: 3 } }, // last good refresh: yesterday
        netLpToday: { solo: { total: 21, gamesCounted: 1, promotions: 0, demotions: 0, remakes: 0 } }, // captured today
      };
      assert.match(stripBody(R, account).innerHTML, /\+21 LP/);
      assert.match(R.trayTodayText(account), /\+21 LP/);
    }
  );
});

// ---------------------------------------------------------------------------
// N31: midnight timer
// ---------------------------------------------------------------------------
test('N31: scheduleMidnightRefresh', async (t) => {
  const timers = [];
  const R = loadRenderer({}, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });

  await t.test('arms one timer for 5 s past the next local midnight', () => {
    const now = new Date();
    R.scheduleMidnightRefresh();
    assert.equal(timers.length, 1);
    const expected = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5) - now;
    assert.ok(Math.abs(timers[0].ms - expected) < 2000, `${timers[0].ms} vs ${expected}`);
    assert.ok(timers[0].ms > 0 && timers[0].ms <= 24 * 3600 * 1000 + 5000 + 3600 * 1000);
  });

  await t.test('firing with a valid-looking key re-renders, starts refreshAll and re-arms exactly one timer', () => {
    R.run("settings = { apiKeySet: true, apiKeyFormatOk: true }; accounts = []");
    const before = timers.length;
    timers[before - 1].fn();
    assert.equal(R.run('refreshAllInProgress'), true, 'refreshAll started (syncMastery never settles here)');
    const rearmed = timers.slice(before).filter((x) => x.ms > 60 * 1000);
    assert.equal(rearmed.length, 1);
  });

  await t.test('firing while a refreshAll is still running queues one more pass instead of starting a second', () => {
    const before = timers.length;
    timers[before - 1].fn();
    assert.equal(R.run('refreshAllQueued'), true);
    assert.equal(timers.slice(before).filter((x) => x.ms > 60 * 1000).length, 1);
  });

  await t.test('with no API key it only re-renders (no refreshAll) and still re-arms', () => {
    const R2 = loadRenderer({}, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
    R2.run("settings = { apiKeySet: false, apiKeyFormatOk: false }; accounts = []");
    const before = timers.length;
    R2.scheduleMidnightRefresh();
    timers[timers.length - 1].fn();
    assert.equal(R2.run('refreshAllInProgress'), false);
    assert.equal(timers.length - before, 2, 'the first arm plus one re-arm');
  });
});

// ---------------------------------------------------------------------------
// N34: Find -> hidden card -> "Clear them and go there"
// ---------------------------------------------------------------------------
test('N34: an owner chip for a filtered-out account', async (t) => {
  const R = loadRenderer();
  R.byId('filterTagModeAny').dataset.mode = 'any';
  R.byId('filterTagModeAll').dataset.mode = 'all';
  const setup = () => {
    R.run(`
      settings = { apiKeySet: true, apiKeyFormatOk: true };
      championById = new Map([[1, { name: 'Annie' }]]);
      accounts = [
        { id: 'm', label: 'Main', riotId: 'Main#1', tags: ['duo'], inventory: { championsOwned: 1, ownedChampionIds: [1], ownedSkins: [] } },
        { id: 's', label: 'Smurf', riotId: 'Smurf#2', tags: [], inventory: { championsOwned: 1, ownedChampionIds: [1], ownedSkins: [] } },
      ];
      searchText = 'main';
      filterType = 'Main';
      filterTags = ['duo'];
      filterTagMode = 'all';
      filterRanks = emptyRankFilters();
      filterRanks.solo.min = 'GOLD';
      render();
      findIndex = buildOwnershipIndex();
    `);
    R.byId('searchInput').value = 'main';
    R.byId('searchClearBtn').classList.remove('hidden');
    R.byId('filterType').value = 'Main';
    R.byId('findModal').classList.remove('hidden');
    R.renderFindResults('annie');
  };
  const chipFor = (name) => rowParts(findRows(R)[0]).chips.find((c) => c.textContent === name);

  await t.test('the modal stays open and says why, with a focused "Clear them and go there" button', () => {
    setup();
    assert.equal(R.run('cardsEl').querySelectorAll('[data-id="s"]').length, 0, 'precondition: Smurf is filtered out');
    chipFor('Smurf#2').click();
    assert.equal(R.byId('findModal').classList.contains('hidden'), false);
    const hint = R.byId('findCoverage');
    assert.equal(hint.textContent, 'Smurf#2 is hidden by your search or filters. ');
    const btn = hint.children[0];
    assert.equal(btn.textContent, 'Clear them and go there');
    assert.equal(R.state.activeElement, btn);
  });

  await t.test('clicking it resets search, type, tags, Any/All and rank filters, persists, closes Find and focuses the card', () => {
    const btn = R.byId('findCoverage').children[0];
    btn.click();
    assert.equal(R.run('searchText'), '');
    assert.equal(R.byId('searchInput').value, '');
    assert.equal(R.byId('searchClearBtn').classList.contains('hidden'), true);
    assert.equal(R.run('filterType'), '');
    assert.equal(R.byId('filterType').value, '');
    assert.deepEqual([...R.run('filterTags')], []);
    assert.equal(R.run('filterTagMode'), 'any');
    assert.equal(R.run('activeFilterCount()'), 0);
    assert.equal(R.byId('filterCount').classList.contains('hidden'), true, 'filter badge hidden');
    assert.equal(R.byId('filterTagModeAny').getAttribute('aria-checked'), 'true');
    assert.equal(R.byId('filterTagModeAll').getAttribute('aria-checked'), 'false');
    const rankSelects = R.byId('filterRankRows').children.flatMap((row) => row.children).filter((n) => n.tagName === 'SELECT');
    assert.equal(rankSelects.length, 6);
    assert.ok(rankSelects.every((s) => s.value === ''), 'rank rows rebuilt with the cleared state');
    const saved = JSON.parse([...R.storage.values()].find((v) => v.includes('tagMode')));
    assert.deepEqual(saved, { type: '', ranks: { solo: { min: '', max: '' }, flex: { min: '', max: '' }, fives: { min: '', max: '' } }, tags: [], tagMode: 'any' });
    assert.equal(R.byId('findModal').classList.contains('hidden'), true);
    const card = R.run('cardsEl').querySelectorAll('[data-id="s"]')[0];
    assert.ok(card, 'the card is rendered now');
    assert.equal(R.state.activeElement, card, 'focus moved to the card');
    assert.equal(card.getAttribute('tabindex'), '-1');
    assert.ok(card.classList.contains('jump-highlight'));
  });

  await t.test('if the account was deleted in the meantime nothing throws and Find closes', () => {
    setup();
    chipFor('Smurf#2').click();
    const btn = R.byId('findCoverage').children[0];
    R.run("accounts = accounts.filter((a) => a.id !== 's')");
    assert.doesNotThrow(() => btn.click());
    assert.equal(R.byId('findModal').classList.contains('hidden'), true);
    assert.equal(R.run('searchText'), '', 'filters were still cleared');
  });

  await t.test('a chip for a visible card still closes Find and jumps straight there', () => {
    setup();
    R.run('filterRanks = emptyRankFilters(); render(); findIndex = buildOwnershipIndex()'); // Main has no rank data
    R.renderFindResults('annie');
    assert.equal(R.run('cardsEl').querySelectorAll('[data-id="m"]').length, 1, 'precondition: Main is visible');
    chipFor('Main#1').click();
    assert.equal(R.byId('findModal').classList.contains('hidden'), true);
    assert.equal(R.run('searchText'), 'main', 'search left alone when the card is visible');
  });
});

// ---------------------------------------------------------------------------
// N30: per-kind "known" accounts
// ---------------------------------------------------------------------------
test('N30: "not on" uses the list for the item kind', async (t) => {
  const R = loadRenderer();

  await t.test('champions loaded but skins never loaded: named under champions, not under skins', () => {
    R.run(`
      championById = new Map([[103, { name: 'Ahri' }]]);
      accounts = [
        { id: 'a', riotId: 'A#1', inventory: { championsOwned: 1, ownedChampionIds: [103], ownedSkins: [{ id: 103001, championId: 103, name: 'Ahri Skin' }], skinsLoaded: true } },
        { id: 'b', riotId: 'B#1', inventory: { championsOwned: 0, ownedChampionIds: [], ownedSkins: [], skinsLoaded: false } },
      ];
      findIndex = buildOwnershipIndex();
    `);
    R.renderFindResults('ahri');
    const [champ, skin] = findRows(R).map(rowParts);
    assert.equal(champ.missing, 'not on B#1');
    assert.equal(skin.missing, undefined);
  });

  await t.test('skinsLoaded with an empty list counts as "owns no skins"', () => {
    R.run(`accounts[1].inventory.skinsLoaded = true; findIndex = buildOwnershipIndex()`);
    R.renderFindResults('ahri skin');
    assert.equal(rowParts(findRows(R)[0]).missing, 'not on B#1');
  });

  await t.test('legacy inventory (no skinsLoaded) with skins counts; with none it does not', () => {
    assert.deepEqual({ ...R.inventoryKnown({ ownedChampionIds: [1], ownedSkins: [{ id: 1001 }] }) }, { champions: true, skins: true });
    assert.deepEqual({ ...R.inventoryKnown({ championsOwned: null, ownedChampionIds: [], ownedSkins: [] }) }, { champions: false, skins: false });
    assert.deepEqual({ ...R.inventoryKnown(null) }, { champions: false, skins: false });
  });
});

// ---------------------------------------------------------------------------
// Re-check after the N42 / N43 fixes (QA_REPORT_5 addendum)
// ---------------------------------------------------------------------------
test('N42 re-check: net LP shown independently of the W/L date', async (t) => {
  const R = loadRenderer();
  const today = R.localTodayKey();
  const lp = (total, gamesCounted = 1) => ({ solo: { total, gamesCounted, promotions: 0, demotions: 0, remakes: 0 } });

  await t.test('trayTodayText: every combination of current/stale W/L and captured LP', () => {
    const stale = { date: yesterdayKey(), solo: { wins: 5, losses: 3 } };
    const cur = { date: today, solo: { wins: 2, losses: 1 } };
    assert.equal(R.trayTodayText({ sessionLP: stale, netLpToday: lp(21) }), '+21 LP');
    assert.equal(R.trayTodayText({ sessionLP: stale, netLpToday: lp(-5) }), '-5 LP');
    assert.equal(R.trayTodayText({ sessionLP: stale }), 'no ranked games yet');
    assert.equal(R.trayTodayText({ sessionLP: stale, netLpToday: lp(0, 0) }), 'no ranked games yet');
    assert.equal(R.trayTodayText({ sessionLP: cur, netLpToday: lp(21) }), '2W 1L · +21 LP');
    assert.equal(R.trayTodayText({ sessionLP: cur }), '2W 1L');
    assert.equal(R.trayTodayText({ sessionLP: { date: today, solo: { wins: 0, losses: 0 } }, netLpToday: lp(21) }), '+21 LP');
    assert.equal(R.trayTodayText({ netLpToday: lp(21) }), '+21 LP', 'never had a key: LP alone');
    assert.equal(R.trayTodayText({ sessionLP: cur, netLpToday: null }), '2W 1L', 'after the midnight reset');
  });

  await t.test('Today strip: stale W/L hidden, captured LP shown, accent follows the LP', () => {
    const badge = R.todayBadge({ id: 's1', sessionLP: { date: yesterdayKey(), solo: { wins: 5, losses: 3 } }, netLpToday: lp(-12) });
    const body = badge.children[1];
    assert.match(body.innerHTML, /-12 LP/);
    assert.doesNotMatch(body.innerHTML, /5W/);
    assert.ok(badge.classList.contains('today-down'));
  });

  await t.test(
    'Today strip: with stale W/L but captured LP it does not claim "No games today"',
    { todo: 'BUG (Low, N46): todayBadge substitutes { wins: 0, losses: 0 } for a stale W/L (renderer.js:919), so an expired-key user who just captured +21 LP sees "No games today" next to "+21 LP". Pass null (formatWinLossToday renders a blank) when the W/L is stale' },
    () => {
      const body = R.todayBadge({ id: 's2', sessionLP: { date: yesterdayKey(), solo: { wins: 5, losses: 3 } }, netLpToday: lp(21) }).children[1];
      assert.match(body.innerHTML, /\+21 LP/);
      assert.doesNotMatch(body.innerHTML, /No games today/);
    }
  );
});

test('N42 re-check: the midnight net-LP reset', async (t) => {
  const timers = [];
  const fetched = [];
  const R = loadRenderer({
    fetchAccountData: async (id) => { fetched.push(id); return { ok: true, data: { ign: 'A#1' }, sessionLP: { date: 'x' }, goalProgress: null, playtimeToday: null, netLpToday: { solo: { total: 7, gamesCounted: 1 } }, fivesQueueIds: [] }; },
  }, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  const lpOf = (id) => R.run(`JSON.stringify(accounts.find((a) => a.id === '${id}').netLpToday)`);

  await t.test("yesterday's in-memory net LP is cleared at the timer on every account (no key)", () => {
    R.run(`settings = { apiKeySet: false, apiKeyFormatOk: false };
      accounts = [{ id: 'a', label: 'A', riotId: 'A#1', netLpToday: { solo: { total: 40, gamesCounted: 3 } } },
                  { id: 'b', label: 'B', riotId: 'B#1', netLpToday: { flex: { total: -8, gamesCounted: 1 } } }]`);
    R.scheduleMidnightRefresh();
    timers[timers.length - 1].fn();
    assert.equal(lpOf('a'), 'null');
    assert.equal(lpOf('b'), 'null');
    assert.equal(R.trayTodayText(R.run('accounts[0]')), 'no ranked games yet');
  });

  await t.test("with a key, the midnight refreshAll puts main's recomputed value back", async () => {
    R.run(`settings = { apiKeySet: true, apiKeyFormatOk: true, fivesQueueIds: [] };
      accounts = [{ id: 'a', label: 'A', riotId: 'A#1', region: 'oce', netLpToday: { solo: { total: 40, gamesCounted: 3 } } }]`);
    R.scheduleMidnightRefresh();
    timers[timers.length - 1].fn();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(fetched, ['a']);
    assert.equal(lpOf('a'), JSON.stringify({ solo: { total: 7, gamesCounted: 1 } }));
  });

  await t.test(
    'a game captured shortly before a late-firing midnight timer keeps its LP on screen (no key)',
    { todo: 'BUG (Low, N47): scheduleMidnightRefresh (renderer.js:1765) nulls netLpToday unconditionally instead of reloading it. A capture between 00:00:00 and the timer (5 s normally; longer if the timer fires late after sleep/hibernate, unverified on Windows) has already reloaded accounts with today\'s LP, and the reset wipes it; with an expired key nothing restores it until the next capture. Reload via window.api.getAccounts() instead of nulling' },
    () => {
      R.run(`settings = { apiKeySet: false, apiKeyFormatOk: false };
        // as left by refreshActiveAccount's getAccounts() after a capture at 00:00:03
        accounts = [{ id: 'a', label: 'A', riotId: 'A#1', netLpToday: { solo: { total: 21, gamesCounted: 1 } } }]`);
      R.scheduleMidnightRefresh();
      timers[timers.length - 1].fn();
      assert.equal(R.trayTodayText(R.run('accounts[0]')), '+21 LP');
    }
  );
});
