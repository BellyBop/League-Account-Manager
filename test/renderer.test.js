'use strict';

// src/renderer.js is a plain browser script with top-level DOM access and an
// init() call at the bottom, so it can't be require()d. Instead it's run
// unmodified inside a vm context with a tiny fake DOM, and window.api calls
// never resolve (so init() parks harmlessly on its first await). Top-level
// function declarations then become callable from the context.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const { fromRoot } = require('./helpers/stubs');
const { rankValue } = require('../lib/rank');

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  toggle(c, force) { const on = force === undefined ? !this.set.has(c) : force; on ? this.set.add(c) : this.set.delete(c); return on; }
  contains(c) { return this.set.has(c); }
}

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = { setProperty(k, v) { this[k] = v; } };
    this.attributes = {};
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
  }
  set className(v) { this.classList = new FakeClassList(); String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c)); }
  get className() { return [...this.classList.set].join(' '); }
  appendChild(c) { this.children.push(c); return c; }
  append(...c) { this.children.push(...c); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k]; }
  addEventListener() {}
  removeEventListener() {}
  querySelector() { return new FakeElement(); }
  querySelectorAll() { return []; }
  focus() {}
  select() {}
  closest() { return null; }
  scrollIntoView() {}
}

function loadRenderer() {
  const byId = new Map();
  const document = {
    getElementById: (id) => { if (!byId.has(id)) byId.set(id, new FakeElement()); return byId.get(id); },
    createElement: (tag) => new FakeElement(tag),
    addEventListener: () => {},
    querySelectorAll: () => [],
    querySelector: () => null,
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    activeElement: null,
  };
  const never = () => new Promise(() => {});
  const api = new Proxy({}, { get: () => never });
  const storage = new Map();
  const ctx = {
    document,
    window: { api, focus: () => {} },
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0,
    alert: () => {}, confirm: () => true,
    console,
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(fromRoot('src/renderer.js'), 'utf8'), ctx, { filename: 'renderer.js' });
  // Lexical (let/const) globals are reachable from later scripts in the same context.
  ctx.run = (code) => vm.runInContext(code, ctx);
  return ctx;
}

const R = loadRenderer();
const acct = (cache, extra = {}) => ({ id: Math.random().toString(36), label: 'Main', cache, ...extra });
const rk = (tier, rank, lp) => ({ tier, rank, lp, wins: 1, losses: 1 });

test('escapeHtml escapes the characters that matter for element/attribute context', () => {
  assert.equal(R.escapeHtml('<img src=x onerror="a">&'), '&lt;img src=x onerror=&quot;a&quot;&gt;&amp;');
  assert.equal(R.escapeHtml(42), '42');
  assert.equal(R.escapeHtml("it's"), "it's", "single quote is not escaped — safe only while attributes stay double-quoted");
});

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

  await t.test('search matches label/IGN/notes case-insensitively (caller lower-cases the query)', () => {
    R.run("searchText = 'duo partner'");
    assert.equal(R.matchesFilters(acct(null, { notes: 'My DUO Partner' })), true);
    assert.equal(R.matchesFilters(acct(null, { notes: 'nothing' })), false);
  });
});

test('Today strip helpers', async (t) => {
  await t.test('legacy sessionLP / netLpToday shapes still show on the Solo tab only', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(R.todayWinLossFor({ soloWins: 3, soloLosses: 1 }, 'solo'))), { wins: 3, losses: 1 });
    assert.equal(R.todayWinLossFor({ soloWins: 3, soloLosses: 1 }, 'flex'), null);
    assert.deepEqual(R.todayWinLossFor({ flex: { wins: 1, losses: 0 } }, 'flex'), { wins: 1, losses: 0 });
    assert.equal(R.todayWinLossFor(null, 'solo'), null);
    const legacyNet = { total: 12, gamesCounted: 1 };
    assert.equal(R.todayNetLpFor(legacyNet, 'solo'), legacyNet);
    assert.equal(R.todayNetLpFor(legacyNet, 'fives'), null);
  });

  await t.test('formatNetLpToday', () => {
    assert.match(R.formatNetLpToday(null), /No LP tracked/);
    assert.match(R.formatNetLpToday({ total: 0, gamesCounted: 0, promotions: 0, demotions: 0, remakes: 0 }), /No LP tracked/);
    assert.match(R.formatNetLpToday({ total: 18, gamesCounted: 1, promotions: 1, demotions: 0, remakes: 0 }), /class="lp-sub gain">\+18 LP · 1 promo</);
    assert.match(R.formatNetLpToday({ total: -5, gamesCounted: 2, promotions: 0, demotions: 0, remakes: 0 }), /drop">-5 LP</);
    assert.match(R.formatNetLpToday({ total: 0, gamesCounted: 0, promotions: 0, demotions: 0, remakes: 2 }), /\+?0 LP · 2 remake/);
  });

  await t.test('formatWinLossToday', () => {
    assert.match(R.formatWinLossToday({ wins: 0, losses: 0 }), /No games today/);
    assert.match(R.formatWinLossToday({ wins: 2, losses: 1 }), /2W<\/span> <span class="l">1L/);
    assert.match(R.formatWinLossToday(null), /&nbsp;/);
  });

  await t.test('every LP change is labelled with its queue (legacy entries are Solo/Duo)', () => {
    assert.equal(R.lpDeltaQueueName({ queue: 'solo' }), 'Solo/Duo');
    assert.equal(R.lpDeltaQueueName({}), 'Solo/Duo');
    assert.equal(R.lpDeltaQueueName({ queue: 'flex' }), 'Flex');
    assert.equal(R.lpDeltaQueueName({ queue: 'fives' }), '5s');
    assert.equal(R.formatLpDeltaFlash({ queue: 'flex', lpChange: 18 }), 'Flex: +18 LP');
    assert.equal(R.formatLpDeltaFlash({ lpChange: -21 }), 'Solo/Duo: -21 LP');
    assert.equal(R.buildLastLpBlock({ lastLpDelta: { queue: 'fives', lpChange: 12, capturedAt: Date.now() } }).textContent.startsWith('Last 5s game: +12 LP'), true);
  });
});

test('queueName uses the learned 5s ids from settings', () => {
  R.run('settings = { fivesQueueIds: [4242] }');
  assert.equal(R.queueName(4242), 'Ranked 5s');
  assert.equal(R.queueName(420), 'Ranked Solo/Duo');
  assert.equal(R.queueName(9999), 'Other queue');
});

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
  await t.test('user-controlled label / notes / login are escaped in the card identity', () => {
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

test('custom tags', async (t) => {
  t.afterEach(() => R.run("filterTags = []; filterTagMode = 'any'; searchText = ''; accounts = []"));
  const tagged = (...tags) => ({ id: tags.join('-') || 'none', label: 'Smurf', tags });

  await t.test('normalizeTagList matches lib/tags.js normalizeTags', () => {
    const { normalizeTags } = require('../lib/tags');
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

test('new features (renderer)', async (t) => {
  t.afterEach(() => R.run("accounts = []; findIndex = null; championById = new Map(); settings = {}"));

  await t.test('formatDuration / playtimeTodayText', () => {
    assert.equal(R.formatDuration(45 * 60), '45m');
    assert.equal(R.formatDuration(60 * 60), '1h');
    assert.equal(R.formatDuration(80 * 60 + 20), '1h 20m');
    const today = R.localTodayKey();
    assert.equal(R.playtimeTodayText({ playtimeToday: { date: today, seconds: 4800 } }), '1h 20m today');
    assert.equal(R.playtimeTodayText({ playtimeToday: { date: '2000-01-01', seconds: 4800 } }), null, 'an earlier day is never shown as today');
    assert.equal(R.playtimeTodayText({ playtimeToday: { date: today, seconds: 30 } }), null);
    assert.equal(R.playtimeTodayText({ playtimeToday: { date: today, seconds: '<b>' } }), null);
    assert.equal(R.playtimeTodayText({}), null);
  });

  await t.test('find: ownership index across accounts, champions before skins, skin search by champion name', () => {
    R.run(`
      championById = new Map([[103, { name: 'Ahri' }], [64, { name: 'Lee Sin' }]]);
      accounts = [
        { id: 'a', label: 'Main', riotId: 'Main#1', inventory: { ownedChampionIds: [103, 64], ownedSkins: [{ id: 103015, championId: 103, name: 'Star Guardian Ahri' }] } },
        { id: 'b', label: 'Smurf', riotId: 'Smurf#2', inventory: { ownedChampionIds: [103], ownedSkins: [] } },
        { id: 'c', label: 'New', riotId: 'New#3' },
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

  await t.test('trayTodayText sums every ranked queue', () => {
    const account = {
      sessionLP: { solo: { wins: 2, losses: 1 }, flex: { wins: 1, losses: 1 }, fives: { wins: 0, losses: 0 } },
      netLpToday: {
        solo: { total: 20, gamesCounted: 3 }, flex: { total: -5, gamesCounted: 1 }, fives: { total: 0, gamesCounted: 0 },
      },
    };
    assert.equal(R.trayTodayText(account), '3W 2L · +15 LP');
    assert.equal(R.trayTodayText({ sessionLP: { solo: { wins: 1, losses: 0 } } }), '1W 0L');
    assert.equal(R.trayTodayText({}), 'no ranked games yet');
  });

  await t.test('applyAppearance sets known accent/theme on <html>, falls back otherwise', () => {
    const root = R.document.documentElement;
    R.run("settings = { accentColor: 'pink', theme: 'slate' }; applyAppearance()");
    assert.equal(root.dataset.accent, 'pink');
    assert.equal(root.dataset.theme, 'slate');
    R.run("settings = { accentColor: 'url(x)', theme: 42 }; applyAppearance()");
    assert.equal(root.dataset.accent, 'gold');
    assert.equal(root.dataset.theme, 'dark');
  });

  await t.test('renderer accent/theme lists match the main-process allow-list and the stylesheet', () => {
    const settingsSrc = fs.readFileSync(fromRoot('ipc/settingsIpc.js'), 'utf8');
    const css = fs.readFileSync(fromRoot('src/styles.css'), 'utf8');
    const accents = R.run('ACCENTS.map((a) => a.key)');
    const themes = [...R.run('THEME_KEYS')];
    assert.deepEqual([...accents], JSON.parse(settingsSrc.match(/ACCENT_COLORS = (\[[^\]]*\])/)[1].replace(/'/g, '"')));
    assert.deepEqual(themes, JSON.parse(settingsSrc.match(/THEMES = (\[[^\]]*\])/)[1].replace(/'/g, '"')));
    for (const a of accents.filter((k) => k !== 'gold')) assert.ok(css.includes(`:root[data-accent="${a}"]`), a);
    for (const th of themes.filter((k) => k !== 'dark')) assert.ok(css.includes(`:root[data-theme="${th}"]`), th);
  });
});
