'use strict';

// The shared chart module (src/renderer/charts.js): pure helpers first, then
// render smoke tests in the fake DOM.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const R = loadRenderer();
const plain = (v) => JSON.parse(JSON.stringify(v));

test('rank points and LP gained', async (t) => {
  await t.test('rank points follow lib/rank.js rankValue (tier*400 + division*100 + LP; apex has no division)', () => {
    assert.equal(R.rankPoints({ tier: 'GOLD', division: 'II', lp: 57 }), 3 * 400 + 2 * 100 + 57);
    assert.equal(R.rankPoints({ tier: 'MASTER', division: null, lp: 120 }), 7 * 400 + 120);
    assert.equal(R.rankPoints({ tier: 'WOOD', division: 'I', lp: 1 }), null);
    assert.equal(R.rankPoints(null), null);
  });

  await t.test('LP gained is correct across a promotion and a demotion', () => {
    const readings = [
      { tier: 'GOLD', division: 'I', lp: 80 }, // start
      { tier: 'PLATINUM', division: 'IV', lp: 15 }, // promoted: +35
      { tier: 'GOLD', division: 'I', lp: 75 }, // demoted: -40 from there
    ];
    assert.deepEqual(plain(R.lpGained(readings.map(R.rankPoints))), [0, 35, -5]);
  });

  await t.test('LP gained counts from the first day with a reading', () => {
    assert.deepEqual(plain(R.lpGained([null, 1250, 1270, null, 1230])), [null, 0, 20, null, -20]);
    assert.deepEqual(plain(R.lpGained([null, null])), [null, null]);
  });

  await t.test('days with no rank are bridged by a straight line, never drawn as zero', () => {
    assert.deepEqual(plain(R.bridgeGaps([null, 10, null, null, 40, null])), [null, 10, 20, 30, 40, null]);
    assert.deepEqual(plain(R.bridgeGaps([5])), [5]);
  });

  await t.test('the span with data covers only the days some series has a reading', () => {
    assert.deepEqual(plain(R.dataSpan([[null, null, 3, null], [null, 1, null, null]])), { from: 1, to: 2 });
    assert.equal(R.dataSpan([[null], [null]]), null);
  });
});

test('Account colours', async (t) => {
  await t.test('colour follows the Account, not its position among the shown ones', () => {
    // Ticking b off in the Stats panel leaves c's colour alone.
    R.run("setAccounts([{ id: 'a', colorSlot: 0 }, { id: 'b', colorSlot: 1 }, { id: 'c', colorSlot: 2 }])");
    assert.equal(R.accountColor('c'), '#00a888');
    assert.equal(R.accountColor('a'), '#338ced');
    R.run('setAccounts([])');
  });

  await t.test('colour follows the stored slot, so reordering or deleting Accounts changes no one else', () => {
    R.run("setAccounts([{ id: 'c', colorSlot: 2 }, { id: 'a', colorSlot: 0 }])");
    assert.equal(R.accountColor('c'), '#00a888');
    assert.equal(R.accountColor('a'), '#338ced');
    R.run('setAccounts([])');
  });

  await t.test('eight validated slots, then a unique generated colour for every further Account', () => {
    R.run('setAccounts(Array.from({ length: 40 }, (_, i) => ({ id: `x${i}`, colorSlot: i })))');
    const colours = Array.from({ length: 40 }, (_, i) => R.accountColor(`x${i}`));
    assert.deepEqual(colours.slice(0, 8), ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263']);
    assert.equal(new Set(colours).size, colours.length, 'no two Accounts share a colour');
    colours.forEach((c) => assert.match(c, /^#[0-9a-f]{6}$/));
    assert.equal(R.accountColor('nobody'), '#8a94a6', 'an unknown Account is grey');
    assert.ok(!colours.includes('#8a94a6'));
    R.run('setAccounts([])');
  });
});

test('rendering (fake DOM)', async (t) => {
  const days = ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'];
  const series = (n) => Array.from({ length: n }, (_, i) => ({
    id: `s${i}`, label: `Acct${i}#X`, color: '#338ced', values: [null, 10 * i, null, 5 * i],
  }));

  await t.test('line chart: one path per series, bridged over the gap, direct labels up to 4', () => {
    const svg = R.lineChart({ days, series: series(3), metric: 'lp' });
    assert.equal(svg.tagName, 'SVG');
    const paths = svg.querySelectorAll('path').filter((p) => p.getAttribute('class') === 'chart-line');
    assert.equal(paths.length, 3);
    // Covers days 2..4 only: three points, the middle one bridged.
    assert.equal((paths[1].getAttribute('d').match(/[ML]/g) || []).length, 3);
    const labels = svg.querySelectorAll('text').filter((n) => n.getAttribute('class') === 'chart-end-label');
    assert.deepEqual(labels.map((n) => n.textContent).sort(), ['Acct0', 'Acct1', 'Acct2']);
  });

  await t.test('line chart: more than 4 series get a legend instead of end labels', () => {
    const wrap = R.chartWithLegend(R.lineChart({ days, series: series(5), metric: 'lp' }), series(5));
    const svg = wrap.children.find((c) => c.tagName === 'SVG');
    assert.equal(svg.querySelectorAll('text').filter((n) => n.getAttribute('class') === 'chart-end-label').length, 0);
    assert.equal(wrap.querySelectorAll('.chart-legend-item').length, 5);
  });

  await t.test('line chart with no readings says so instead of drawing', () => {
    const svg = R.lineChart({ days, series: [{ id: 'a', label: 'A', color: '#fff', values: [null, null, null, null] }], metric: 'rank' });
    assert.equal(svg.querySelectorAll('path').length, 0);
    assert.match(svg.querySelectorAll('text').map((n) => n.textContent).join(' '), /No rank data/);
  });

  await t.test('net LP bars: a bar per day with games, win ink up and loss ink down', () => {
    const svg = R.netBars({ days, values: [0, 25, -40, 10] });
    const bars = svg.querySelectorAll('rect').filter((r) => (r.getAttribute('class') || '').startsWith('chart-bar'));
    assert.deepEqual(bars.map((b) => b.getAttribute('class')), ['chart-bar chart-bar-up', 'chart-bar chart-bar-down', 'chart-bar chart-bar-up']);
  });

  await t.test('sparkline and mini bars', () => {
    assert.equal(R.sparkline([1, null, 3], '#e76624').querySelectorAll('path').length, 1);
    assert.equal(R.sparkline([null, null], '#e76624').querySelectorAll('path').length, 0);
    assert.equal(R.miniBars([0, 60, 0, 30], '#e76624').querySelectorAll('rect').length, 2);
  });
});
