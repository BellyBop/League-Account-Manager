// ---------------------------------------------------------------------------
// Charts shared by the cards' Rank history section and the Stats tab, drawn
// as inline SVG (the CSP allows no chart library). Plus the pure helpers
// behind them: rank points, LP gained, bridging days with no rank reading,
// and the Account colours.
//
// Interface: lineChart, chartWithLegend, netBars, sparkline, miniBars;
// rankPoints, lpGained, bridgeGaps, dataSpan, accountColor, rankText, shortDate, CHART_TIERS, CHART_APEX_FROM; svgEl, svgText, svgRoot,
// tickIndexes, tickAnchor, svgPointerX, nearestIndexAt, showChartTip,
// hideChartTip for other charts.
// ---------------------------------------------------------------------------

import { accounts, titleCase } from './shared.js';
import { dayDate } from './dailyData.js';

const CHART_SVG_NS = 'http://www.w3.org/2000/svg';

// --- Pure helpers -----------------------------------------------------------

// Same ladder as lib/rank.js rankValue, on a stored rank reading
// ({ tier, division, lp }, see lib/dailyRecords.js).
export const CHART_TIERS = [
  'IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD',
  'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER',
];
const CHART_DIVISIONS = ['IV', 'III', 'II', 'I'];
export const CHART_APEX_FROM = CHART_TIERS.indexOf('MASTER');

export function rankPoints(reading) {
  if (!reading || typeof reading.lp !== 'number' || !Number.isFinite(reading.lp)) return null;
  const tier = CHART_TIERS.indexOf(reading.tier);
  if (tier === -1) return null;
  if (tier >= CHART_APEX_FROM) return tier * 400 + reading.lp;
  const division = CHART_DIVISIONS.indexOf(reading.division);
  if (division === -1) return null;
  return tier * 400 + division * 100 + reading.lp;
}

// "Gold II 57 LP" / "Master 120 LP" from rank points.
export function rankText(points) {
  if (points == null) return '—';
  const tier = Math.min(CHART_TIERS.length - 1, Math.floor(points / 400));
  if (tier >= CHART_APEX_FROM) return `${titleCase(CHART_TIERS[tier])} ${points - tier * 400} LP`;
  const division = Math.floor((points % 400) / 100);
  return `${titleCase(CHART_TIERS[tier])} ${CHART_DIVISIONS[division]} ${points % 100} LP`;
}

// LP gained: each value minus the first value with data (nulls stay null).
// Rank points are one continuous scale, so promotions and demotions need no
// special case.
export function lpGained(values) {
  const first = values.find((v) => v != null);
  return values.map((v) => (v == null || first == null ? null : v - first));
}

// Fills the nulls between two known values with a straight line. Leading and
// trailing nulls stay: the chart covers only the dates with data.
export function bridgeGaps(values) {
  const out = values.slice();
  let last = -1;
  for (let i = 0; i < out.length; i++) {
    if (out[i] == null) continue;
    if (last !== -1 && i - last > 1) {
      for (let k = last + 1; k < i; k++) out[k] = out[last] + ((out[i] - out[last]) * (k - last)) / (i - last);
    }
    last = i;
  }
  return out;
}

// { from, to } indexes of the first and last day any series has a value, or
// null when none has.
export function dataSpan(seriesValues) {
  let from = Infinity;
  let to = -Infinity;
  for (const values of seriesValues) {
    values.forEach((v, i) => {
      if (v == null) return;
      from = Math.min(from, i);
      to = Math.max(to, i);
    });
  }
  return from === Infinity ? null : { from, to };
}

// The validated categorical palette for the dark chart surface (dataviz
// reference, checked against --bg-panel #121826 with its validator), in
// fixed order. Past eight, each slot gets a generated hue (see
// generatedColor) so no two Accounts share a colour. Grey is kept for an
// Account that is not in the list at all.
const ACCOUNT_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const ACCOUNT_COLOR_UNKNOWN = '#8a94a6';

// Slot n past the palette: step the hue by the golden angle (~137.5°), which
// never lands on the same hue twice and keeps neighbours far apart, and cycle
// the lightness so near hues still differ. Saturation and lightness stay in
// the band that reads on the dark panel.
function generatedColor(n) {
  const hue = (20 + n * 137.508) % 360;
  const light = [0.66, 0.56, 0.74][n % 3];
  return hslToHex(hue, 0.68, light);
}

function hslToHex(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return '#' + [0, 8, 4].map((n) => Math.round(f(n) * 255).toString(16).padStart(2, '0')).join('');
}

// An Account's colour comes from its stored colour slot (lib/accountColors.js
// assigns them; the check below is its isSlot, which the renderer can't
// require), never from where it sorts, where it sits in the list or which
// others are shown. The main process gives every Account a slot before the
// list reaches the window; the list position is only a stopgap.
export function accountColor(accountId) {
  const account = accounts.find((a) => a.id === accountId);
  if (!account) return ACCOUNT_COLOR_UNKNOWN;
  const slot = Number.isInteger(account.colorSlot) && account.colorSlot >= 0 ? account.colorSlot : accounts.indexOf(account);
  return slot < ACCOUNT_COLORS.length ? ACCOUNT_COLORS[slot] : generatedColor(slot - ACCOUNT_COLORS.length);
}

// "5 Mar" from a day key.
export function shortDate(dayKey) {
  return dayDate(dayKey).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

// --- SVG building -----------------------------------------------------------

export function svgEl(tag, attrs = {}, parent) {
  const e = document.createElementNS(CHART_SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (parent) parent.appendChild(e);
  return e;
}

export function svgText(parent, attrs, text) {
  const t = svgEl('text', attrs, parent);
  t.textContent = text;
  return t;
}

export function svgRoot(w, h, label) {
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, width: '100%', class: 'chart', role: 'img' });
  if (label) svg.setAttribute('aria-label', label);
  return svg;
}

// --- Axes and pointing --------------------------------------------------------

// Which of `n` points get a label along the bottom: up to five, first and
// last included.
export function tickIndexes(n) {
  if (n <= 1) return [0];
  const count = Math.min(5, n);
  return [...new Set(Array.from({ length: count }, (_, k) => Math.round((k * (n - 1)) / (count - 1))))];
}

// A bottom label's text-anchor: the first and last hug the plot's edges.
export const tickAnchor = (i, n) => (n === 1 ? 'middle' : i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle');

// The pointer's x in the chart's own units (its viewBox is `width` wide).
export function svgPointerX(svg, evt, width) {
  const box = svg.getBoundingClientRect();
  return ((evt.clientX - box.left) / box.width) * width;
}

// The index of the nearest of `n` points spread evenly across the plot.
export function nearestIndexAt(svg, evt, { width, pad, plotW, n }) {
  const px = svgPointerX(svg, evt, width);
  return n === 1 ? 0 : Math.max(0, Math.min(n - 1, Math.round(((px - pad.l) / plotW) * (n - 1))));
}

// One tooltip for every chart, positioned next to the pointer.
let chartTipEl = null;
function chartTip() {
  if (!chartTipEl) {
    chartTipEl = document.createElement('div');
    chartTipEl.className = 'chart-tip hidden';
    document.body.appendChild(chartTipEl);
  }
  return chartTipEl;
}

// rows: [{ color?, label, value, cls? }]. Text only (labels are Riot IDs).
export function showChartTip(evt, title, rows) {
  const tip = chartTip();
  tip.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'chart-tip-title';
  head.textContent = title;
  tip.appendChild(head);
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'chart-tip-row';
    const name = document.createElement('span');
    if (r.color) {
      const sw = document.createElement('i');
      sw.className = 'chart-swatch';
      sw.style.background = r.color;
      name.appendChild(sw);
    }
    name.appendChild(document.createTextNode(r.label));
    const value = document.createElement('span');
    if (r.cls) value.className = r.cls;
    value.textContent = r.value;
    row.append(name, value);
    tip.appendChild(row);
  }
  tip.classList.remove('hidden');
  const x = Math.min(evt.clientX + 14, (window.innerWidth || 1e4) - (tip.offsetWidth || 160) - 8);
  tip.style.left = `${x}px`;
  tip.style.top = `${evt.clientY + 14}px`;
}

export function hideChartTip() {
  if (chartTipEl) chartTipEl.classList.add('hidden');
}

const signed = (n) => `${n > 0 ? '+' : ''}${Math.round(n)}`;
const shortName = (label) => String(label).split('#')[0];

/**
 * LP gained over time, one line per series, on one axis. (Rank is drawn
 * game by game instead: rankProgression.js.)
 * @param {object} opts
 *   days    day keys, oldest first
 *   series  [{ id, label, color, values }]: LP gained per day (null = no reading)
 * Covers only the days some series has a reading; gaps inside are bridged.
 * Up to 4 series get direct end labels; chartWithLegend adds the legend.
 */
export function lineChart({ days, series, width = 900, height = 280 }) {
  const svg = svgRoot(width, height, 'LP gained over time');
  const span = dataSpan(series.map((s) => s.values));
  if (!span) {
    svgText(svg, { x: width / 2, y: height / 2, 'text-anchor': 'middle', class: 'chart-empty' }, 'No rank data for these days yet');
    return svg;
  }
  const shown = days.slice(span.from, span.to + 1);
  const data = series.map((s) => ({ ...s, ys: bridgeGaps(s.values.slice(span.from, span.to + 1)) }));
  const n = shown.length;
  const labelled = data.length <= 4;
  const pad = { l: 48, r: labelled ? 96 : 16, t: 12, b: 24 };
  const all = data.flatMap((d) => d.ys.filter((v) => v != null));
  const lo = Math.min(0, ...all);
  let hi = Math.max(0, ...all);
  if (hi === lo) hi = lo + 10;
  const plotW = width - pad.l - pad.r;
  const plotH = height - pad.t - pad.b;
  const X = (i) => pad.l + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * plotH;

  // Recessive grid: five steps, the zero line marked.
  const ticks = [];
  for (let i = 0; i <= 4; i++) ticks.push(Math.round(lo + ((hi - lo) * i) / 4));
  for (const v of ticks) {
    svgEl('line', { x1: pad.l, x2: width - pad.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'chart-grid chart-zero' : 'chart-grid' }, svg);
    svgText(svg, { x: pad.l - 8, y: Y(v) + 4, 'text-anchor': 'end', class: 'chart-axis' }, signed(v));
  }
  const dateTicks = n === 1 ? [0] : [...new Set([0, Math.floor((n - 1) / 2), n - 1])];
  for (const i of dateTicks) {
    const anchor = n === 1 ? 'middle' : i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle';
    svgText(svg, { x: X(i), y: height - 6, 'text-anchor': anchor, class: 'chart-axis' }, shortDate(shown[i]));
  }

  const ends = [];
  for (const d of data) {
    const points = d.ys.map((v, i) => (v == null ? null : `${X(i).toFixed(1)},${Y(v).toFixed(1)}`));
    let path = '';
    let pen = false;
    for (const p of points) {
      if (p == null) { pen = false; continue; }
      path += `${pen ? 'L' : 'M'}${p}`;
      pen = true;
    }
    if (path) svgEl('path', { d: path, class: 'chart-line', stroke: d.color }, svg);
    const lastIndex = d.ys.map((v, i) => (v == null ? -1 : i)).reduce((a, b) => Math.max(a, b), -1);
    if (lastIndex >= 0) ends.push({ d, x: X(lastIndex), y: Y(d.ys[lastIndex]) });
  }
  if (labelled) {
    // Nudge end labels apart so they don't collide.
    const placed = ends.map((e) => ({ ...e, ly: e.y })).sort((a, b) => a.ly - b.ly);
    for (let i = 1; i < placed.length; i++) if (placed[i].ly - placed[i - 1].ly < 13) placed[i].ly = placed[i - 1].ly + 13;
    for (const e of placed) {
      svgEl('circle', { cx: e.x, cy: e.y, r: 4, fill: e.d.color, class: 'chart-dot' }, svg);
      svgText(svg, { x: e.x + 8, y: e.ly + 4, class: 'chart-end-label' }, shortName(e.d.label));
    }
  }

  // Crosshair + tooltip.
  const cross = svgEl('line', { y1: pad.t, y2: height - pad.b, class: 'chart-cross', visibility: 'hidden' }, svg);
  const dots = data.map((d) => svgEl('circle', { r: 4, fill: d.color, class: 'chart-dot', visibility: 'hidden' }, svg));
  const hit = svgEl('rect', { x: pad.l, y: pad.t, width: plotW, height: plotH, class: 'chart-hit' }, svg);
  const format = (v) => `${signed(v)} LP`;
  hit.addEventListener('mousemove', (evt) => {
    if (!svg.getBoundingClientRect) return;
    const i = nearestIndexAt(svg, evt, { width, pad, plotW, n });
    cross.setAttribute('x1', X(i));
    cross.setAttribute('x2', X(i));
    cross.setAttribute('visibility', 'visible');
    data.forEach((d, k) => {
      const v = d.ys[i];
      dots[k].setAttribute('visibility', v == null ? 'hidden' : 'visible');
      if (v != null) { dots[k].setAttribute('cx', X(i)); dots[k].setAttribute('cy', Y(v)); }
    });
    const rows = data.filter((d) => d.ys[i] != null)
      .sort((a, b) => b.ys[i] - a.ys[i])
      .map((d) => ({ color: d.color, label: shortName(d.label), value: d.values[span.from + i] == null ? `${format(d.ys[i])} (est.)` : format(d.ys[i]) }));
    showChartTip(evt, shortDate(shown[i]), rows);
  });
  hit.addEventListener('mouseleave', () => {
    hideChartTip();
    cross.setAttribute('visibility', 'hidden');
    dots.forEach((dot) => dot.setAttribute('visibility', 'hidden'));
  });
  return svg;
}

// A chart with its legend under it: always for 2+ series (identity is never
// colour alone), none for one.
export function chartWithLegend(chart, series) {
  const wrap = document.createElement('div');
  wrap.className = 'chart-wrap';
  wrap.appendChild(chart);
  if (series.length >= 2) {
    const legend = document.createElement('div');
    legend.className = 'chart-legend';
    for (const s of series) {
      const item = document.createElement('span');
      item.className = 'chart-legend-item';
      const sw = document.createElement('i');
      sw.className = 'chart-swatch';
      sw.style.background = s.color;
      item.appendChild(sw);
      item.appendChild(document.createTextNode(s.label));
      legend.appendChild(item);
    }
    wrap.appendChild(legend);
  }
  return wrap;
}

// 10, 20, 25, 50, 100, 200, 250, … : the smallest of those at or above v.
function niceCeil(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

// Fewest days the bars zoom in to, so a single day isn't one huge bar.
const NET_BARS_MIN_DAYS = 7;

/**
 * Net LP per day: diverging bars around zero, win ink up, loss ink down.
 * Zoomed to the days from the first to the last with LP (at least a week),
 * so a long Period isn't mostly empty, and each side of zero is scaled to
 * its own biggest day, so one big day doesn't flatten the rest. The whole
 * plot is one hover target: the day nearest the pointer is highlighted and
 * its tooltip shown.
 * @param {object} opts { days, values, details?(i) -> tooltip rows } (i indexes `days`)
 */
export function netBars({ days, values, details, width = 640, height = 180 }) {
  const svg = svgRoot(width, height, 'Net LP per day');
  let from = values.findIndex((v) => v);
  if (from === -1) {
    svgText(svg, { x: width / 2, y: height / 2, 'text-anchor': 'middle', class: 'chart-empty' }, 'No LP gained or lost in this Period');
    return svg;
  }
  let to = values.length - 1;
  while (!values[to]) to -= 1;
  while (to - from + 1 < NET_BARS_MIN_DAYS && (from > 0 || to < values.length - 1)) {
    if (to < values.length - 1) to += 1;
    if (to - from + 1 < NET_BARS_MIN_DAYS && from > 0) from -= 1;
  }
  const n = to - from + 1;
  const shown = values.slice(from, to + 1);

  const maxUp = Math.max(0, ...shown);
  const maxDown = Math.max(0, ...shown.map((v) => -(v || 0)));
  const top = niceCeil(Math.max(10, maxUp || maxDown / 4));
  const bottom = niceCeil(Math.max(10, maxDown || maxUp / 4));
  const pad = { l: 48, r: 8, t: 10, b: 24 };
  const plotW = width - pad.l - pad.r;
  const plotH = height - pad.t - pad.b;
  const Y = (v) => pad.t + ((top - v) / (top + bottom)) * plotH;
  const bw = plotW / n;

  for (const v of [top, top / 2, 0, -bottom / 2, -bottom]) {
    svgEl('line', { x1: pad.l, x2: width - pad.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'chart-grid chart-zero' : 'chart-grid' }, svg);
    svgText(svg, { x: pad.l - 6, y: Y(v) + 4, 'text-anchor': 'end', class: 'chart-axis' }, signed(v));
  }
  const band = svgEl('rect', { y: pad.t, width: bw, height: plotH, class: 'chart-hover-band', visibility: 'hidden' }, svg);
  const barW = Math.max(2, Math.min(28, bw * 0.7));
  shown.forEach((v, k) => {
    if (!v) return;
    svgEl('rect', {
      x: pad.l + k * bw + (bw - barW) / 2, y: Math.min(Y(v), Y(0)), width: barW, height: Math.max(1, Math.abs(Y(v) - Y(0))),
      rx: Math.min(3, barW / 3), class: `chart-bar ${v > 0 ? 'chart-bar-up' : 'chart-bar-down'}`,
    }, svg);
  });

  // Up to five dates along the bottom, first and last included.
  for (const k of tickIndexes(n)) {
    const anchor = tickAnchor(k, n);
    const x = anchor === 'start' ? pad.l : anchor === 'end' ? width - pad.r : pad.l + (k + 0.5) * bw;
    svgText(svg, { x, y: height - 6, 'text-anchor': anchor, class: 'chart-axis' }, shortDate(days[from + k]));
  }

  const hit = svgEl('rect', { x: pad.l, y: pad.t, width: plotW, height: plotH, class: 'chart-hit' }, svg);
  hit.addEventListener('mousemove', (evt) => {
    if (!svg.getBoundingClientRect) return;
    const k = Math.max(0, Math.min(n - 1, Math.floor((svgPointerX(svg, evt, width) - pad.l) / bw)));
    const i = from + k;
    const v = values[i];
    band.setAttribute('x', pad.l + k * bw);
    band.setAttribute('visibility', 'visible');
    const rows = [{ label: 'Net LP', value: signed(v || 0), cls: v > 0 ? 'pos' : v < 0 ? 'neg' : '' }];
    showChartTip(evt, shortDate(days[i]), details ? rows.concat(details(i)) : rows);
  });
  hit.addEventListener('mouseleave', () => {
    hideChartTip();
    band.setAttribute('visibility', 'hidden');
  });
  return svg;
}

// A small trend line (gaps bridged), no axes.
export function sparkline(values, color, width = 80, height = 24) {
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width, height, class: 'chart-spark', 'aria-hidden': 'true' });
  const span = dataSpan([values]);
  if (!span) return svg;
  const ys = bridgeGaps(values).slice(span.from, span.to + 1);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const n = ys.length;
  const d = ys.map((v, i) => `${i ? 'L' : 'M'}${(n === 1 ? width / 2 : (i / (n - 1)) * width).toFixed(1)},${(height - 2 - ((v - lo) / (hi - lo || 1)) * (height - 4)).toFixed(1)}`).join('');
  svgEl('path', { d: n === 1 ? `${d}h1` : d, class: 'chart-line chart-line-thin', stroke: color }, svg);
  return svg;
}

// Per-day bars (e.g. playtime), no axes; zero days draw nothing.
export function miniBars(values, color, width = 80, height = 24) {
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width, height, class: 'chart-spark', 'aria-hidden': 'true' });
  const max = Math.max(1, ...values);
  const bw = width / Math.max(1, values.length);
  values.forEach((v, i) => {
    if (!v) return;
    const h = Math.max(1, (v / max) * height);
    svgEl('rect', { x: i * bw, y: height - h, width: Math.max(1, bw - 1), height: h, rx: 1, fill: color }, svg);
  });
  return svg;
}
