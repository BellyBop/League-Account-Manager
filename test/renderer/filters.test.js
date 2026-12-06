'use strict';

// Filters and sorting: rank range filters, saved filters, search, rank sort,
// custom tag filters and the filter panel.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');
const { rankValue } = require('../../lib/rank');

const R = loadRenderer();

const acct = (cache, extra = {}) => ({ id: Math.random().toString(36), accountType: 'Main', cache, ...extra });

const rk = (tier, rank, lp) => ({ tier, rank, lp, wins: 1, losses: 1 });

test('rankSortValue (renderer copy) agrees with lib/rank.js rankValue for every tier/division', () => {
  for (const tier of ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER']) {
    for (const div of ['IV', 'III', 'II', 'I']) {
      const r = rk(tier, div, 37);
      assert.equal(R.rankSortValue(acct({ solo: r })), rankValue(r), `${tier} ${div}`);
    }
  }
  assert.equal(R.rankSortValue(acct(null)), -1);
  assert.equal(R.rankSortValue(acct({ solo: rk('UNRANKED', 'I', 0) })), -1);
  assert.equal(R.rankSortValue(acct({ flex: rk('GOLD', 'I', 0) }), 'flex'), rankValue(rk('GOLD', 'I', 0)));
});

test('compareBySort: per-queue rank sorts put unranked last in High->Low', () => {
  const gold = acct({ fives: rk('GOLD', 'I', 0) });
  const iron = acct({ fives: rk('IRON', 'IV', 0) });
  const none = acct({ fives: null });
  R.run("sortBy = 'fives-desc'");
  assert.deepEqual([none, iron, gold].sort(R.compareBySort), [gold, iron, none]);
  R.run("sortBy = 'fives-asc'");
  assert.deepEqual([gold, none, iron].sort(R.compareBySort), [none, iron, gold]);
  R.run("sortBy = ''");
  assert.equal(R.compareBySort(gold, iron), 0);
});

test('rank range filters', async (t) => {
  t.afterEach(() => R.run('filterRanks = emptyRankFilters(); filterType = ""; searchText = ""'));

  await t.test('min/max bounds per queue, Unranked sits below Iron', () => {
    R.run("filterRanks.solo = { min: 'GOLD', max: 'DIAMOND' }");
    assert.equal(R.matchesRankFilters(acct({ solo: rk('PLATINUM', 'I', 0) })), true);
    assert.equal(R.matchesRankFilters(acct({ solo: rk('SILVER', 'I', 99) })), false);
    assert.equal(R.matchesRankFilters(acct({ solo: rk('MASTER', 'I', 0) })), false);
    assert.equal(R.matchesRankFilters(acct(null)), false, 'unranked is below the Gold minimum');
    R.run("filterRanks.solo = { min: '', max: 'IRON' }");
    assert.equal(R.matchesRankFilters(acct(null)), true, 'unranked passes a max-only filter');
  });

  await t.test('filters on different queues combine with AND', () => {
    R.run("filterRanks.solo = { min: 'GOLD', max: '' }; filterRanks.fives = { min: 'UNRANKED', max: 'UNRANKED' }");
    assert.equal(R.matchesRankFilters(acct({ solo: rk('GOLD', 'I', 0), fives: null })), true);
    assert.equal(R.matchesRankFilters(acct({ solo: rk('GOLD', 'I', 0), fives: rk('IRON', 'I', 0) })), false);
  });

  await t.test('activeFilterCount counts type + each constrained queue', () => {
    assert.equal(R.activeFilterCount(), 0);
    R.run("filterType = 'Main'; filterRanks.flex = { min: 'GOLD', max: '' }; filterRanks.fives = { min: '', max: 'GOLD' }");
    assert.equal(R.activeFilterCount(), 3);
  });

  await t.test('saved filters are validated on load (bad tiers dropped)', () => {
    R.localStorage.setItem('accountFilters', JSON.stringify({ type: 'Smurf', ranks: { solo: { min: 'GOLD', max: '<script>' }, flex: 'junk' } }));
    R.loadSavedFilters();
    assert.equal(R.run('filterType'), 'Smurf');
    assert.deepEqual(JSON.parse(JSON.stringify(R.run('filterRanks'))), {
      solo: { min: 'GOLD', max: '' }, flex: { min: '', max: '' }, fives: { min: '', max: '' },
    });
  });

  await t.test('corrupt saved filters fall back to none', () => {
    R.localStorage.setItem('accountFilters', '{not json');
    assert.doesNotThrow(() => R.loadSavedFilters());
  });

  await t.test('search matches Account Type/IGN/notes case-insensitively (caller lower-cases the query)', () => {
    R.run("searchText = 'duo partner'");
    assert.equal(R.matchesFilters(acct(null, { notes: 'My DUO Partner' })), true);
    assert.equal(R.matchesFilters(acct(null, { notes: 'nothing' })), false);
  });
});

test('custom tags', async (t) => {
  t.afterEach(() => R.run("filterTags = []; filterTagMode = 'any'; searchText = ''; accounts = []"));
  const tagged = (...tags) => ({ id: tags.join('-') || 'none', accountType: 'Smurf', tags });

  await t.test('normalizeTagList matches lib/tags.js normalizeTags', () => {
    const { normalizeTags } = require('../../lib/tags');
    const inputs = [
      ['  flex   only ', 'Flex Only', '', 7, 'duo'],
      Array.from({ length: 20 }, (_, i) => 'tag' + i),
      ['x'.repeat(40), 'Y'],
      'not an array',
    ];
    for (const input of inputs) assert.deepEqual([...R.normalizeTagList(input)], normalizeTags(input));
  });

  await t.test('no tag filter matches everything', () => {
    assert.equal(R.matchesTagFilter(tagged()), true);
    assert.equal(R.matchesTagFilter(tagged('duo')), true);
  });

  await t.test('"any" mode: at least one selected tag, case-insensitively', () => {
    R.run("filterTags = ['Duo', 'flex only']; filterTagMode = 'any'");
    assert.equal(R.matchesTagFilter(tagged('duo')), true);
    assert.equal(R.matchesTagFilter(tagged('FLEX ONLY', 'main')), true);
    assert.equal(R.matchesTagFilter(tagged('main')), false);
    assert.equal(R.matchesTagFilter(tagged()), false);
  });

  await t.test('"all" mode: every selected tag', () => {
    R.run("filterTags = ['duo', 'flex only']; filterTagMode = 'all'");
    assert.equal(R.matchesTagFilter(tagged('duo', 'flex only', 'x')), true);
    assert.equal(R.matchesTagFilter(tagged('duo')), false);
  });

  await t.test('tags are searchable and counted as one active filter', () => {
    R.run("searchText = 'only'");
    assert.equal(R.matchesFilters(tagged('flex only')), true);
    assert.equal(R.matchesFilters(tagged('duo')), false);
    R.run("searchText = ''; filterTags = ['a', 'b']; filterType = ''");
    assert.equal(R.activeFilterCount(), 1);
  });

  await t.test('saved tag filters are validated on load', () => {
    R.localStorage.setItem('accountFilters', JSON.stringify({ tags: ['duo', 5, '', 'DUO', '<b>'], tagMode: 'weird' }));
    R.loadSavedFilters();
    assert.deepEqual([...R.run('filterTags')], ['duo', '<b>']);
    assert.equal(R.run('filterTagMode'), 'any');
    R.localStorage.setItem('accountFilters', JSON.stringify({ tagMode: 'all' }));
    R.loadSavedFilters();
    assert.deepEqual([...R.run('filterTags')], []);
    assert.equal(R.run('filterTagMode'), 'all');
  });

  await t.test('allTagsInUse: most-used first, first spelling wins, keeps selected-but-unused tags', () => {
    R.run(`accounts = [{ tags: ['duo', 'main'] }, { tags: ['Duo'] }, { tags: ['alt'] }, {}]; filterTags = ['gone']`);
    assert.deepEqual([...R.allTagsInUse()], ['duo', 'alt', 'main', 'gone']);
  });

  await t.test('a tag chip shows tag text as text, never markup, with a stable hue', () => {
    const chip = R.tagChip('<img src=x onerror=alert(1)>', { pressed: true, onClick: () => {} });
    assert.equal(chip.innerHTML, '');
    assert.equal(chip.children[0].textContent, '<img src=x onerror=alert(1)>');
    assert.equal(chip.attributes['aria-pressed'], 'true');
    assert.equal(R.tagHue('Duo'), R.tagHue('duo'));
    assert.ok(R.tagHue('duo') >= 0 && R.tagHue('duo') < 360);
  });
});

test('tags: filter panel row, stale filter tags and the Any/All radiogroup', async (t) => {
  const R = loadRenderer();
  const any = R.byId('filterTagModeAny');
  const all = R.byId('filterTagModeAll');
  any.dataset.mode = 'any';
  all.dataset.mode = 'all';
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true }");
  t.afterEach(() => R.run("filterTags = []; filterTagMode = 'any'; accounts = []"));

  await t.test('a filter tag no account has any more still gets a chip so it can be cleared', () => {
    R.run(`accounts = [{ id: 'a', tags: ['duo'] }]; filterTags = ['Gone']; filterTagMode = 'all'`);
    assert.equal(R.matchesFilters(R.run('accounts')[0]), false, 'stale tag in "all" mode hides everything');
    R.buildFilterTagRow();
    const row = R.byId('filterTagRow');
    const labels = row.children.map((c) => c.children[0].textContent);
    assert.deepEqual(labels, ['duo', 'Gone']);
    const gone = row.children[1];
    assert.equal(gone.getAttribute('aria-pressed'), 'true');
    R.toggleTagFilter('gone'); // case-insensitive removal
    assert.deepEqual([...R.run('filterTags')], []);
  });

  await t.test('Any/All: exactly one radio checked and tabbable; arrows switch and move focus', () => {
    R.storage.clear();
    R.run("filterTagMode = 'any'");
    R.setupFilterPanel();
    R.buildFilterTagRow();
    assert.equal(any.getAttribute('aria-checked'), 'true');
    assert.equal(all.getAttribute('aria-checked'), 'false');
    assert.equal(any.tabIndex, 0);
    assert.equal(all.tabIndex, -1);
    const evt = any.dispatch('keydown', { key: 'ArrowRight' });
    assert.equal(evt.defaultPrevented, true);
    assert.equal(R.run('filterTagMode'), 'all');
    assert.equal(R.state.activeElement, all);
    assert.equal(all.getAttribute('aria-checked'), 'true', 'render() rebuilt the row');
    assert.equal(all.tabIndex, 0);
    all.dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(R.run('filterTagMode'), 'any');
    assert.equal(JSON.parse(R.storage.get('accountFilters')).tagMode, 'any', 'persisted');
  });

  await t.test('a card tag chip toggles the filter without bubbling to the card', () => {
    const acc = { id: 'a', accountType: 'Smurf', riotId: 'A#1', region: 'oce', tags: ['Duo'] };
    R.run('accounts = []');
    R.run('accounts').push(acc);
    const card = R.buildCard(acc);
    const identity = card.children[0].children.find((c) => c.classList.contains('card-identity'));
    const chip = identity.querySelector('.tag-chip');
    assert.equal(chip.title, 'Show only accounts tagged "Duo"');
    const evt = chip.click();
    assert.equal(evt.propagationStopped, true);
    assert.deepEqual([...R.run('filterTags')], ['Duo']);
    chip.click();
    assert.deepEqual([...R.run('filterTags')], []);
  });

  await t.test('saved filters: corrupt JSON, non-array tags and >12 tags are handled', () => {
    R.storage.set('accountFilters', '{not json');
    R.run("filterTags = ['keep']");
    assert.doesNotThrow(() => R.loadSavedFilters());
    R.storage.set('accountFilters', JSON.stringify({ tags: { 0: 'x' } }));
    R.loadSavedFilters();
    assert.deepEqual([...R.run('filterTags')], []);
    R.storage.set('accountFilters', JSON.stringify({ tags: Array.from({ length: 20 }, (_, i) => `t${i}`) }));
    R.loadSavedFilters();
    assert.equal(R.run('filterTags').length, 12);
  });
});
