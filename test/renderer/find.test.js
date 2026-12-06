'use strict';

// Find: champion / skin ownership search across accounts, its results list,
// "not on" hints, and jumping to (possibly filtered-out) cards.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const R = loadRenderer();

// Walks a find-results row: [img?, info[name, sub, owners[chips..., missing?]]].
function rowParts(row) {
  const info = row.children.find((c) => c.classList.contains('find-info'));
  const [name, sub, owners] = info.children;
  const chips = owners.children.filter((c) => c.classList.contains('find-owner'));
  const missing = owners.children.find((c) => c.classList.contains('find-missing'));
  return { name: name.textContent, sub: sub.textContent, chips, owners: chips.map((c) => c.textContent), missing: missing && missing.textContent };
}
const findRows = (R) => R.byId('findResults').children.filter((c) => c.classList.contains('find-item'));
const findNotes = (R) => R.byId('findResults').children.filter((c) => c.classList.contains('find-empty')).map((c) => c.textContent);

test('new features (renderer): Find', async (t) => {
  t.afterEach(() => R.run("accounts = []; findIndex = null; championById = new Map(); settings = {}"));

  await t.test('find: ownership index across accounts, champions before skins, skin search by champion name', () => {
    R.run(`
      championById = new Map([[103, { name: 'Ahri' }], [64, { name: 'Lee Sin' }]]);
      accounts = [
        { id: 'a', accountType: 'Main', riotId: 'Main#1', inventory: { ownedChampionIds: [103, 64], ownedSkins: [{ id: 103015, championId: 103, name: 'Star Guardian Ahri' }] } },
        { id: 'b', accountType: 'Smurf', riotId: 'Smurf#2', inventory: { ownedChampionIds: [103], ownedSkins: [] } },
        { id: 'c', accountType: 'New', riotId: 'New#3' },
      ];
      findIndex = buildOwnershipIndex();
    `);
    assert.deepEqual([...R.run('findIndex.withData.map((a) => a.id)')], ['a', 'b'], 'accounts with no collection data are left out');
    const ahri = R.findMatches('ahri');
    assert.deepEqual([...ahri].map((it) => [it.kind, it.name]), [['champion', 'Ahri'], ['skin', 'Star Guardian Ahri']]);
    assert.deepEqual([...ahri[0].owners].map((a) => a.id), ['a', 'b']);
    assert.deepEqual([...ahri[1].owners].map((a) => a.id), ['a']);
    assert.equal(ahri[1].img, 'https://cdn.communitydragon.org/latest/champion/103/tile/skin/15');
    assert.deepEqual([...R.findMatches('guardian')].map((it) => it.name), ['Star Guardian Ahri']);
    assert.deepEqual([...R.findMatches('   ')], []);
    assert.deepEqual([...R.findMatches('zed')], []);
  });
});

// ---------------------------------------------------------------------------
// Find a champion / skin across accounts
// ---------------------------------------------------------------------------
test('find: champion / skin search across accounts', async (t) => {
  const R = loadRenderer();
  t.afterEach(() => R.run('accounts = []; findIndex = null; championById = new Map()'));

  await t.test('names, subtitles and owner chips are plain text (never markup)', () => {
    R.run(`
      championById = new Map([[103, { name: 'Ahri' }]]);
      accounts = [{ id: 'a', accountType: '<b>Main</b>', riotId: '<img src=x onerror=alert(1)>#1',
        inventory: { ownedChampionIds: [103], ownedSkins: [{ id: 103001, championId: 103, name: '<script>x</script> Ahri' }] } }];
      findIndex = buildOwnershipIndex();
      renderFindResults('ahri');
    `);
    const rows = findRows(R);
    assert.equal(rows.length, 2);
    const skin = rowParts(rows[1]);
    assert.equal(skin.name, '<script>x</script> Ahri');
    assert.deepEqual(skin.owners, ['<img src=x onerror=alert(1)>#1']);
    for (const n of [R.byId('findResults'), ...R.byId('findResults').descendants()]) assert.equal(n.innerHTML, '', 'no innerHTML anywhere');
  });

  await t.test('owner chips prefer the live IGN, then Riot ID, then Account Type', () => {
    assert.equal(R.accountDisplayName({ cache: { ign: 'New#1' }, riotId: 'Old#1', accountType: 'L' }), 'New#1');
    assert.equal(R.accountDisplayName({ riotId: 'Old#1', accountType: 'L' }), 'Old#1');
    assert.equal(R.accountDisplayName({ accountType: 'L' }), 'L');
    assert.equal(R.accountDisplayName({}), 'Account');
  });

  await t.test('"not on" hint: names up to 3 accounts, then a count', () => {
    R.run(`
      championById = new Map([[1, { name: 'Annie' }], [2, { name: 'Olaf' }]]);
      accounts = ['a','b','c','d','e'].map((id, i) => ({ id, riotId: id.toUpperCase() + '#1',
        // championsOwned marks a collection that really loaded (an empty,
        // never-loaded one isn't counted — see inventoryKnown, N30).
        inventory: { championsOwned: i === 0 ? 2 : i < 2 ? 1 : 0, ownedChampionIds: i === 0 ? [1, 2] : i < 2 ? [2] : [], ownedSkins: [] } }));
      findIndex = buildOwnershipIndex();
    `);
    R.renderFindResults('annie');
    assert.equal(rowParts(findRows(R)[0]).missing, 'not on 4 other accounts');
    R.run('accounts = accounts.slice(0, 3); findIndex = buildOwnershipIndex()');
    R.renderFindResults('olaf');
    assert.equal(rowParts(findRows(R)[0]).missing, 'not on C#1');
    R.renderFindResults('annie');
    assert.equal(rowParts(findRows(R)[0]).missing, 'not on B#1, C#1');
  });

  await t.test('at most 50 rows, with a "showing the first 50 of N" note', () => {
    R.run(`
      championById = new Map([[1, { name: 'Annie' }]]);
      accounts = [{ id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [1],
        ownedSkins: Array.from({ length: 80 }, (_, i) => ({ id: 1001 + i, championId: 1, name: 'Annie skin ' + i })) } }];
      findIndex = buildOwnershipIndex();
    `);
    R.renderFindResults('annie');
    assert.equal(findRows(R).length, 50);
    assert.deepEqual(findNotes(R), ['Showing the first 50 of 81 — type more to narrow it down.']);
    assert.equal(rowParts(findRows(R)[0]).sub, 'Champion', 'champions sort before skins');
  });

  await t.test('empty states: no data, empty query, no match', () => {
    R.run("accounts = [{ id: 'a', riotId: 'A#1' }]; findIndex = buildOwnershipIndex()");
    R.renderFindResults('ahri');
    assert.match(findNotes(R)[0], /No collection data yet/);
    R.run("accounts = [{ id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [1], ownedSkins: [] } }]; findIndex = buildOwnershipIndex()");
    R.renderFindResults('  ');
    assert.deepEqual(findNotes(R), ['Type a champion or skin name.']);
    R.renderFindResults('zzz');
    assert.deepEqual(findNotes(R), ['None of your accounts own anything matching that.']);
  });

  await t.test('without the champion catalog: champions fall back to "Champion <id>", skins keep their client name', () => {
    R.run(`
      championById = new Map();
      accounts = [{ id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [103], ownedSkins: [{ id: 103015, name: 'Star Guardian Ahri' }, { id: 5 }] } }];
      findIndex = buildOwnershipIndex();
    `);
    const names = R.run('findIndex.items.map((i) => i.name)');
    assert.deepEqual([...names], ['Champion 103', 'Star Guardian Ahri', 'Skin 5']);
    assert.equal(R.findMatches('ahri').length, 1, 'only the skin: the champion name is unknown offline');
    assert.equal(R.run('findIndex.items[2]').img, null, 'a skin id below 1000 maps to champion 0: no picture URL');
    assert.equal(R.run('findIndex.items[1]').img, 'https://cdn.communitydragon.org/latest/champion/103/tile/skin/15', 'championId derived from the skin id');
  });

  await t.test('openFindModal loads the catalog when missing and reports coverage', async () => {
    let catalogCalls = 0;
    const R2 = loadRenderer({ getChampionCatalog: async () => { catalogCalls += 1; return { champions: [{ id: 103, name: 'Ahri' }] }; } });
    R2.run(`accounts = [
      { id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [103], ownedSkins: [] } },
      { id: 'b', riotId: 'B#1' },
    ]`);
    R2.byId('findModal').classList.add('hidden');
    await R2.openFindModal();
    assert.equal(catalogCalls, 1);
    assert.equal(R2.byId('findModal').classList.contains('hidden'), false);
    assert.match(R2.byId('findCoverage').textContent, /^Searching 1 of 2 accounts/);
    assert.equal(R2.state.activeElement, R2.byId('findInput'));
    assert.equal(R2.findMatches('ahri')[0].name, 'Ahri');
    await R2.openFindModal();
    assert.equal(catalogCalls, 1, 'not refetched once loaded');
  });

  await t.test('an owner chip closes the modal and jumps to the card (id escaped with CSS.escape)', () => {
    const cardsEl = R.run('cardsEl');
    const card = new R.FakeElement('article');
    card.dataset.id = 'we"ird';
    let scrolled = 0;
    card.scrollIntoView = () => { scrolled += 1; };
    cardsEl.appendChild(card);
    R.run(`accounts = [{ id: 'we"ird', riotId: 'A#1', inventory: { ownedChampionIds: [1], ownedSkins: [] } }];
      championById = new Map([[1, { name: 'Annie' }]]); findIndex = buildOwnershipIndex()`);
    R.byId('findModal').classList.remove('hidden');
    R.renderFindResults('annie');
    rowParts(findRows(R)[0]).chips[0].click();
    assert.equal(R.byId('findModal').classList.contains('hidden'), true);
    assert.equal(scrolled, 1);
    assert.ok(card.classList.contains('jump-highlight'));
    cardsEl.children = [];
  });

  await t.test(
    'an owner chip for an account hidden by the search/filters still gets the user there (or says why)',
    () => {
      R.run(`accounts = [{ id: 'hidden1', riotId: 'A#1', inventory: { ownedChampionIds: [1], ownedSkins: [] } }];
        championById = new Map([[1, { name: 'Annie' }]]); findIndex = buildOwnershipIndex()`);
      R.byId('findModal').classList.remove('hidden');
      R.renderFindResults('annie');
      rowParts(findRows(R)[0]).chips[0].click(); // no card with that id is rendered
      const modalStillOpen = !R.byId('findModal').classList.contains('hidden');
      const cardNowRendered = R.run('cardsEl').querySelectorAll('[data-id="hidden1"]').length > 0;
      assert.ok(modalStillOpen || cardNowRendered);
    }
  );

  await t.test(
    'a skin listed twice in one inventory gives that account one owner chip',
    () => {
      R.run(`championById = new Map([[103, { name: 'Ahri' }]]);
        accounts = [{ id: 'a', riotId: 'A#1', inventory: { ownedChampionIds: [103, 103], ownedSkins: [{ id: 103015, championId: 103, name: 'SG Ahri' }, { id: 103015, championId: 103, name: 'SG Ahri' }] } }];
        findIndex = buildOwnershipIndex()`);
      for (const it of R.findMatches('ahri')) assert.equal(it.owners.length, 1, it.name);
    }
  );

  await t.test(
    'an account whose collection never loaded (wallet-only inventory) is not reported as "not owning" things',
    () => {
      R.run(`championById = new Map([[103, { name: 'Ahri' }]]);
        accounts = [
          { id: 'a', riotId: 'A#1', inventory: { championsOwned: 1, ownedChampionIds: [103], ownedSkins: [] } },
          { id: 'w', riotId: 'Wallet#1', inventory: { blueEssence: 500, championsOwned: null, ownedChampionIds: [], ownedSkins: [] } },
        ];
        findIndex = buildOwnershipIndex()`);
      assert.deepEqual([...R.run('findIndex.withData.map((a) => a.id)')], ['a']);
    }
  );

  await t.test('performance: 30 accounts x 170 champions x 400 skins, 12 keystrokes', () => {
    R.run(`
      championById = new Map(Array.from({ length: 170 }, (_, i) => [i + 1, { name: 'Champ' + (i + 1) }]));
      accounts = Array.from({ length: 30 }, (_, a) => ({ id: 'acc' + a, riotId: 'P' + a + '#1', inventory: {
        ownedChampionIds: Array.from({ length: 170 }, (_, i) => i + 1),
        ownedSkins: Array.from({ length: 400 }, (_, i) => ({ id: ((i % 170) + 1) * 1000 + 1 + Math.floor(i / 170) + (a % 3), name: 'Skin ' + i })),
      } }));
    `);
    const t0 = process.hrtime.bigint();
    R.run('findIndex = buildOwnershipIndex()');
    const typed = 'champ12 skin';
    for (let i = 1; i <= typed.length; i++) R.renderFindResults(typed.slice(0, i));
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `took ${ms.toFixed(0)} ms`);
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
        { id: 'm', accountType: 'Main', riotId: 'Main#1', tags: ['duo'], inventory: { championsOwned: 1, ownedChampionIds: [1], ownedSkins: [] } },
        { id: 's', accountType: 'Smurf', riotId: 'Smurf#2', tags: [], inventory: { championsOwned: 1, ownedChampionIds: [1], ownedSkins: [] } },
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
