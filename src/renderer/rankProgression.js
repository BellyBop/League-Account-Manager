// ---------------------------------------------------------------------------
// The rank progression chart: one Account's rank in one ranked Queue, game
// by game (rankProgressionPoints in rankProgressionData.js), on tier bands with a
// division scale, the line drawn in each tier's colour with a dot per game,
// and patch changes marked. Pointing at a game (or moving with the arrow
// keys) shows its Game Panel: result, champion and lane opponent, LP change,
// rank, KDA, CS, kill participation and vision. The chart itself reads only
// Daily Records (ADR 0001); the panel alone fetches a game saved before those
// figures were kept, from match history, once that game has been picked for
// a moment (the last game is picked when the chart opens).
//
// Missed Games are drawn too, dashed: ranked games in match history that
// the LP Log missed. Riot gives their result but no LP, so their rank is
// estimated between the known ranks around them (rankProgressionData.js),
// and the panel says so.
//
// Several Accounts share one chart, a line each, also game by game
// (rankProgressionLines).
//
// Interface: rankProgressionView({ account, queue, days, layout, width, height })
//   -> element. layout 'side' puts the panel beside the chart (Stats tab),
//   'below' under it (cards).
//   rankProgressionLines({ series: [{ account, label, color }], queue, days, width, height })
//   -> svg element.
// ---------------------------------------------------------------------------

import { node, isFiniteNumber } from './shared.js';
import { rankProgressionPoints } from './rankProgressionData.js';
import {
  svgEl, svgText, svgRoot, rankPoints, rankText, shortDate, showChartTip, hideChartTip, CHART_TIERS, CHART_APEX_FROM,
  tickIndexes, tickAnchor, nearestIndexAt,
} from './charts.js';

// Each tier's short name and its colour on the dark panel (an SVG fill can't
// use the .tier-XXX text colours in styles.css, so they're repeated here), in
// the charts' ladder order.
const TIER_LOOK = {
  IRON: ['I', '#b7ada4'], BRONZE: ['B', '#cd7f43'], SILVER: ['S', '#c3d0d8'],
  GOLD: ['G', '#f2cf6b'], PLATINUM: ['P', '#6fd3cf'], EMERALD: ['E', '#52d68c'],
  DIAMOND: ['D', '#8fb0ff'], MASTER: ['M', '#d07cf0'], GRANDMASTER: ['GM', '#f06b6b'],
  CHALLENGER: ['C', '#7ce4ff'],
};
const PROGRESSION_TIERS = CHART_TIERS.map((tier) => [tier, ...TIER_LOOK[tier]]);
const DIVISION_DIGITS = ['4', '3', '2', '1'];
// A match is fetched only once the pointer has rested on its game this long.
const GAME_FETCH_DELAY_MS = 350;

const tierIndexAt = (points) => Math.max(0, Math.min(PROGRESSION_TIERS.length - 1, Math.floor(points / 400)));
const tierColorAt = (points) => PROGRESSION_TIERS[tierIndexAt(points)][2];

// "G2" for the division line at `points` (a multiple of 100). An apex tier is
// named once, at its floor.
function divisionLabel(points) {
  const t = tierIndexAt(points);
  const short = PROGRESSION_TIERS[t][1];
  if (t >= CHART_APEX_FROM) return points % 400 === 0 ? short : '';
  return `${short}${DIVISION_DIGITS[Math.floor((points % 400) / 100)]}`;
}

// The point's game, captured or estimated: { lpChange, matchId, figures }, or
// null for a day's Saved Rank.
const entryOf = (p) => p.game || p.estimate || null;

// The game's patch, from its saved figures only: the chart draws nothing the
// Daily Records don't hold.
const pointPatch = (p) => {
  const e = entryOf(p);
  return (e && e.figures && e.figures.patch) || null;
};

// A game's dot: filled for a Captured Game, hollow for one the app didn't see.
function gameDot(svg, cx, cy, color, captured) {
  svgEl('circle', { cx, cy, r: captured ? 2.5 : 2, fill: captured ? color : 'none', stroke: color, class: 'rp-dot' }, svg);
}

const gamesAgoLabel = (i, n) => {
  const ago = n - 1 - i;
  if (ago === 0) return 'Last game';
  return i === 0 ? `${ago} games ago` : String(ago);
};

// The plot's geometry for `n` games over rank points `values`, with the
// rank scale drawn: tier bands, then a dashed line and label per division.
// At least three divisions tall, so a quiet stretch isn't a flat line.
function rankScale(svg, values, n, width, height) {
  const pad = { l: 34, r: 12, t: 10, b: 44 };
  let lo = Math.floor(Math.min(...values) / 100) * 100;
  let hi = Math.ceil((Math.max(...values) + 1) / 100) * 100;
  while (hi - lo < 300) {
    if (lo > 0) lo -= 100;
    if (hi - lo < 300) hi += 100;
  }
  const plotW = width - pad.l - pad.r;
  const plotH = height - pad.t - pad.b;
  const bottom = pad.t + plotH;
  const X = (i) => pad.l + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * plotH;

  for (let t = tierIndexAt(lo); t * 400 < hi && t < PROGRESSION_TIERS.length; t++) {
    const top = Math.min(hi, (t + 1) * 400);
    const floor = Math.max(lo, t * 400);
    svgEl('rect', { x: pad.l, y: Y(top), width: plotW, height: Math.max(0, Y(floor) - Y(top)), fill: PROGRESSION_TIERS[t][2], class: 'rp-band' }, svg);
  }
  for (let v = lo; v <= hi; v += 100) {
    const color = tierColorAt(v);
    svgEl('line', { x1: pad.l, x2: width - pad.r, y1: Y(v), y2: Y(v), stroke: color, class: 'rp-division' }, svg);
    const label = divisionLabel(v);
    if (label) {
      svgEl('circle', { cx: 3, cy: Y(v), r: 2, fill: color }, svg);
      svgText(svg, { x: 9, y: Y(v) + 4, fill: color, class: 'rp-axis rp-division-label' }, label);
    }
  }
  return { pad, plotW, plotH, bottom, X, Y };
}

/**
 * @param {Array<{ day, value, game }>} points value = rank points
 * @param {object} opts { width, height, picked, onPick(i) }
 */
function progressionSvg(points, { width, height, picked, onPick }) {
  const svg = svgRoot(width, height, 'Rank progression, game by game');
  const n = points.length;
  if (!n) {
    svgText(svg, { x: width / 2, y: height / 2, 'text-anchor': 'middle', class: 'chart-empty' }, 'No rank data for these days yet');
    return svg;
  }
  const values = points.map((p) => p.value);
  const { pad, plotW, plotH, bottom, X, Y } = rankScale(svg, values, n, width, height);

  // Patch changes: a dashed line where a game is on a newer patch than the
  // last game with a known patch, labelled on the bottom axis.
  let lastPatch = null;
  points.forEach((p, i) => {
    const patch = pointPatch(p);
    if (!patch) return;
    if (lastPatch && patch !== lastPatch) {
      svgEl('line', { x1: X(i), x2: X(i), y1: pad.t, y2: bottom, class: 'rp-patch' }, svg);
      const w = 8 + patch.length * 7;
      svgEl('rect', { x: X(i) - w / 2, y: bottom - 9, width: w, height: 18, rx: 3, class: 'rp-patch-tag' }, svg);
      svgText(svg, { x: X(i), y: bottom + 4, 'text-anchor': 'middle', class: 'rp-patch-text' }, patch);
    }
    lastPatch = patch;
  });

  // The line, one segment per game in the colour of the tier it ends in, and
  // a dot per game. A game the app didn't see (estimated, or a day's saved
  // rank) gets a dashed segment and a hollow dot.
  for (let i = 1; i < n; i++) {
    svgEl('line', {
      x1: X(i - 1), y1: Y(values[i - 1]), x2: X(i), y2: Y(values[i]),
      stroke: tierColorAt(values[i]), class: `rp-line${points[i].game ? '' : ' rp-line-gap'}`,
    }, svg);
  }
  points.forEach((p, i) => gameDot(svg, X(i), Y(values[i]), tierColorAt(values[i]), Boolean(p.game)));

  // Bottom axis: games ago, and the date under it.
  for (const i of tickIndexes(n)) {
    svgEl('circle', { cx: X(i), cy: bottom, r: 2, class: 'rp-tick' }, svg);
    svgText(svg, { x: X(i), y: bottom + 22, 'text-anchor': tickAnchor(i, n), class: 'rp-axis rp-ago' }, gamesAgoLabel(i, n));
    svgText(svg, { x: X(i), y: bottom + 37, 'text-anchor': tickAnchor(i, n), class: 'rp-axis rp-date' }, shortDate(points[i].day));
  }

  // The picked game: a guide, a ringed dot, and its own axis label on top.
  const guide = svgEl('line', { y1: pad.t, y2: bottom, class: 'rp-guide' }, svg);
  const dot = svgEl('circle', { r: 4.5, class: 'rp-pick' }, svg);
  const tagBg = svgEl('rect', { y: bottom + 10, height: 32, rx: 4, class: 'rp-pick-tag' }, svg);
  const tagAgo = svgText(svg, { y: bottom + 22, 'text-anchor': 'middle', class: 'rp-axis rp-ago rp-hot' }, '');
  const tagDate = svgText(svg, { y: bottom + 37, 'text-anchor': 'middle', class: 'rp-axis rp-date rp-hot' }, '');
  function mark(i) {
    const x = X(i);
    guide.setAttribute('x1', x);
    guide.setAttribute('x2', x);
    dot.setAttribute('cx', x);
    dot.setAttribute('cy', Y(values[i]));
    const ago = gamesAgoLabel(i, n);
    const date = shortDate(points[i].day);
    const w = 16 + Math.max(ago.length, date.length) * 6.5;
    const cx = Math.max(pad.l + w / 2, Math.min(width - pad.r - w / 2, x));
    tagBg.setAttribute('x', cx - w / 2);
    tagBg.setAttribute('width', w);
    tagAgo.setAttribute('x', cx);
    tagDate.setAttribute('x', cx);
    tagAgo.textContent = ago;
    tagDate.textContent = date;
  }
  mark(picked);

  const pick = (i) => {
    if (i === picked) return;
    picked = i;
    mark(i);
    onPick(i);
  };
  const hit = svgEl('rect', { x: pad.l, y: pad.t, width: plotW, height: plotH + pad.b, class: 'chart-hit' }, svg);
  hit.addEventListener('mousemove', (evt) => {
    if (!svg.getBoundingClientRect) return;
    pick(nearestIndexAt(svg, evt, { width, pad, plotW, n }));
  });
  svg.setAttribute('tabindex', '0');
  svg.addEventListener('keydown', (evt) => {
    if (evt.key === 'ArrowLeft' && picked > 0) { evt.preventDefault(); pick(picked - 1); }
    if (evt.key === 'ArrowRight' && picked < n - 1) { evt.preventDefault(); pick(picked + 1); }
  });
  return svg;
}

// --- The Game Panel ----------------------------------------------------------

// Data Dragon's version, for champion pictures: asked for once; every panel
// drawn before it arrives is drawn again then.
let championIconVersion = null;
let championIconWaiters = null;
function whenChampionIcons(redraw) {
  if (championIconVersion) return;
  if (championIconWaiters) { championIconWaiters.push(redraw); return; }
  championIconWaiters = [redraw];
  Promise.resolve(window.api.getChampionCatalog && window.api.getChampionCatalog()).then((cat) => {
    if (!cat || typeof cat.version !== 'string') return;
    championIconVersion = cat.version;
    for (const fn of championIconWaiters) fn();
    championIconWaiters = null;
  }, () => { championIconWaiters = null; });
}

function championPicture(name) {
  const wrap = node('div', 'rp-champ');
  if (championIconVersion && /^[A-Za-z0-9]+$/.test(name)) {
    const img = document.createElement('img');
    img.className = 'rp-champ-icon';
    img.alt = '';
    img.src = `https://ddragon.leagueoflegends.com/cdn/${championIconVersion}/img/champion/${name}.png`;
    wrap.appendChild(img);
  } else {
    wrap.appendChild(node('div', 'rp-champ-icon rp-champ-blank'));
  }
  wrap.appendChild(node('div', 'rp-champ-name', name));
  return wrap;
}

// The panel's figures from a full match (riot:matchDetails, see
// summarizeMatch in lib/riotApi/matches.js), or null.
function figuresFromMatch(match) {
  const players = match && Array.isArray(match.players) ? match.players : [];
  const me = players.find((p) => p.isMe);
  if (!me) return null;
  const team = (match.teams || []).find((t) => t.teamId === me.teamId);
  return {
    champion: me.championName, opponent: match.opponentChampion || null, win: Boolean(me.win),
    kills: me.kills, deaths: me.deaths, assists: me.assists, cs: me.cs, vision: me.vision,
    teamKills: team ? team.kills : null, durationSec: match.durationSec, patch: match.patch || null,
  };
}

const signedLpText = (v) => `${v > 0 ? '+' : ''}${Math.round(v)}`;

function statRow(label, value, cls) {
  const row = node('div', `rp-stat${cls ? ` ${cls}-tile` : ''}`);
  row.append(node('span', 'rp-stat-k', label), node('span', `rp-stat-v${cls ? ` ${cls}` : ''}`, value));
  return row;
}

/**
 * @param {object} p        the picked point
 * @param {object} prev     the point before it, or null
 * @param {object} figures  the game's figures, or null
 * @param {string} state    'loading', 'failed' or ''
 */
function gamePanel(p, prev, figures, state) {
  const panel = node('div', 'rp-game');
  const g = entryOf(p);
  const est = Boolean(p.estimate);
  const lpChange = g && isFiniteNumber(g.lpChange) ? g.lpChange : prev ? p.value - prev.value : null;
  const win = figures ? figures.win : est ? p.estimate.win : isFiniteNumber(lpChange) && lpChange !== 0 ? lpChange > 0 : null;

  if (g && win != null) panel.classList.add(win ? 'rp-game-win' : 'rp-game-loss');
  const head = node('div', 'rp-game-head');
  const label = !g ? 'Known rank' : win == null ? 'Game' : win ? 'Victory' : 'Defeat';
  head.append(node('span', `rp-result${!g ? '' : win ? ' rp-win' : win === false ? ' rp-loss' : ''}`, label), node('span', 'rp-game-date', shortDate(p.day)));
  panel.appendChild(head);

  // Champions and the LP change side by side.
  const hero = node('div', 'rp-hero');
  panel.appendChild(hero);
  if (figures && figures.champion) {
    const champs = node('div', 'rp-champs');
    champs.appendChild(championPicture(figures.champion));
    if (figures.opponent) {
      champs.appendChild(node('div', 'rp-vs', 'vs'));
      champs.appendChild(championPicture(figures.opponent));
    }
    hero.appendChild(champs);
  }

  if (isFiniteNumber(lpChange)) {
    const big = node('div', `rp-lp ${lpChange > 0 ? 'pos' : lpChange < 0 ? 'neg' : ''}`, signedLpText(lpChange));
    big.appendChild(node('span', 'rp-lp-unit', est ? ' LP est.' : ' LP'));
    hero.appendChild(big);
  }

  const stats = node('div', 'rp-stats');
  stats.appendChild(statRow('Rank', `${est ? '~' : ''}${rankText(p.value)}`, 'rp-rank'));
  if (figures) {
    const { kills: k, deaths: d, assists: a, cs, vision, teamKills, durationSec } = figures;
    if (isFiniteNumber(k) && isFiniteNumber(d) && isFiniteNumber(a)) stats.appendChild(statRow('KDA', `${k} / ${d} / ${a} (${d ? ((k + a) / d).toFixed(1) : 'Perfect'})`));
    if (isFiniteNumber(cs)) stats.appendChild(statRow('CS', isFiniteNumber(durationSec) && durationSec > 0 ? `${cs} (${(cs / (durationSec / 60)).toFixed(1)})` : String(cs)));
    if (isFiniteNumber(k) && isFiniteNumber(a) && isFiniteNumber(teamKills) && teamKills > 0) stats.appendChild(statRow('KP', `${(((k + a) / teamKills) * 100).toFixed(1)}%`));
    if (isFiniteNumber(vision)) stats.appendChild(statRow('Vision', String(vision)));
    if (isFiniteNumber(durationSec) && durationSec > 0) stats.appendChild(statRow('Length', `${Math.floor(durationSec / 60)}m ${String(Math.round(durationSec % 60)).padStart(2, '0')}s`));
    if (figures.patch) stats.appendChild(statRow('Patch', figures.patch));
  }
  panel.appendChild(stats);

  const note = (text) => panel.appendChild(node('p', 'rp-note', text));
  if (!g) {
    note("A rank the app read between games: it shows games the app didn't see while it was closed.");
    return panel;
  }
  if (est) note("LP estimated: the app didn't see this game, and Riot's match history doesn't say how much LP it moved.");
  if (state === 'loading') note('Loading game details…');
  else if (state === 'failed') note("Couldn't load this game's details.");
  else if (!figures) note('No game details saved for this game.');
  return panel;
}

// --- The view -----------------------------------------------------------------

// What fetching each game's figures got, by match id, shared by every chart:
// { state: 'loading' | 'failed' | 'ready', figures }.
const fetchedGames = new Map();
const FETCH_LOADING = Object.freeze({ state: 'loading', figures: null });
const FETCH_FAILED = Object.freeze({ state: 'failed', figures: null });
const NO_FETCH = Object.freeze({ state: '', figures: null });

export function rankProgressionView({ account, queue, days, layout = 'below', width = 640, height = 260 }) {
  const wrap = node('div', `rank-progression rp-${layout}`);
  const points = rankProgressionPoints(account.id, queue, days);
  let picked = points.length - 1;
  let fetchTimer = null;
  const panelSlot = node('div', 'rp-panel');

  const figuresFor = (p) => {
    const e = entryOf(p);
    if (!e) return NO_FETCH;
    if (e.figures) return { state: '', figures: e.figures };
    const got = e.matchId ? fetchedGames.get(e.matchId) : null;
    return got && got.state !== 'ready' ? got : { state: '', figures: got ? got.figures : null };
  };

  function drawPanel() {
    if (picked < 0) return;
    const p = points[picked];
    const { figures, state } = figuresFor(p);
    panelSlot.innerHTML = '';
    panelSlot.appendChild(gamePanel(p, picked > 0 ? points[picked - 1] : null, figures, state));
  }

  function fetchPicked() {
    const p = points[picked];
    const e = p ? entryOf(p) : null;
    const matchId = e && !e.figures ? e.matchId : null;
    if (!matchId || fetchedGames.has(matchId)) return;
    fetchedGames.set(matchId, FETCH_LOADING);
    drawPanel();
    Promise.resolve(window.api.getMatchDetails(account.id, matchId)).then((res) => {
      const figures = res && res.ok ? figuresFromMatch(res.match) : null;
      fetchedGames.set(matchId, figures ? { state: 'ready', figures } : FETCH_FAILED);
    }, () => fetchedGames.set(matchId, FETCH_FAILED)).then(() => {
      if (points[picked] === p) drawPanel();
    });
  }

  function onPick(i) {
    picked = i;
    drawPanel();
    if (fetchTimer) clearTimeout(fetchTimer);
    fetchTimer = setTimeout(fetchPicked, GAME_FETCH_DELAY_MS);
  }

  wrap.appendChild(progressionSvg(points, { width, height, picked: Math.max(0, picked), onPick }));
  if (points.length) {
    wrap.appendChild(panelSlot);
    drawPanel();
    whenChampionIcons(drawPanel);
    fetchTimer = setTimeout(fetchPicked, GAME_FETCH_DELAY_MS);
  }
  return wrap;
}

// --- Several Accounts ---------------------------------------------------------

/**
 * Several Accounts' rank in one ranked Queue, game by game: a line per
 * Account in its colour, a dot per game, filled for a Captured Game and
 * hollow, with a dashed line to it, for one the app didn't see (estimated,
 * or a day's Saved Rank). Every Account's points share one game
 * axis, in the order they happened (rankProgression's `t`), so a game sits
 * between the games played before and after it on any Account. Pointing at
 * the chart names the game under the pointer.
 * @param {object} opts { series: [{ account, label, color }], queue, days, width, height }
 */
export function rankProgressionLines({ series, queue, days, width = 640, height = 300 }) {
  const svg = svgRoot(width, height, 'Rank progression, game by game, per Account');
  const lines = series
    .map((s) => ({
      ...s,
      points: rankProgressionPoints(s.account.id, queue, days),
    }))
    .filter((l) => l.points.length);
  // One game axis: every point of every Account, oldest first.
  const order = lines
    .flatMap((l, k) => l.points.map((p) => ({ p, k })))
    .sort((a, b) => a.p.t - b.p.t || a.k - b.k);
  const n = order.length;
  if (!n) {
    svgText(svg, { x: width / 2, y: height / 2, 'text-anchor': 'middle', class: 'chart-empty' }, 'No rank data for these days yet');
    return svg;
  }
  order.forEach((o, i) => { o.p.i = i; });
  const { pad, plotW, plotH, bottom, X, Y } = rankScale(svg, order.map((o) => o.p.value), n, width, height);

  for (const l of lines) {
    for (let j = 1; j < l.points.length; j++) {
      const a = l.points[j - 1];
      const b = l.points[j];
      svgEl('line', {
        x1: X(a.i), y1: Y(a.value), x2: X(b.i), y2: Y(b.value),
        stroke: l.color, class: `rp-line${b.game ? '' : ' rp-line-gap'}`,
      }, svg);
    }
    for (const p of l.points) gameDot(svg, X(p.i), Y(p.value), l.color, Boolean(p.game));
  }

  // Bottom axis: the date of up to five games, first and last included.
  for (const i of tickIndexes(n)) {
    svgEl('circle', { cx: X(i), cy: bottom, r: 2, class: 'rp-tick' }, svg);
    svgText(svg, { x: X(i), y: bottom + 22, 'text-anchor': tickAnchor(i, n), class: 'rp-axis rp-date' }, shortDate(order[i].p.day));
  }

  // The game under the pointer: a guide, a ringed dot, and a tooltip.
  const guide = svgEl('line', { y1: pad.t, y2: bottom, class: 'rp-guide', visibility: 'hidden' }, svg);
  const dot = svgEl('circle', { r: 4.5, class: 'rp-pick', visibility: 'hidden' }, svg);
  const hit = svgEl('rect', { x: pad.l, y: pad.t, width: plotW, height: plotH + pad.b, class: 'chart-hit' }, svg);
  hit.addEventListener('mousemove', (evt) => {
    if (!svg.getBoundingClientRect) return;
    const { p, k } = order[nearestIndexAt(svg, evt, { width, pad, plotW, n })];
    const l = lines[k];
    for (const [e, attrs] of [[guide, { x1: X(p.i), x2: X(p.i) }], [dot, { cx: X(p.i), cy: Y(p.value) }]]) {
      for (const [a, v] of Object.entries(attrs)) e.setAttribute(a, v);
      e.setAttribute('visibility', 'visible');
    }
    const e = entryOf(p);
    const est = p.estimate ? ' est.' : '';
    const lp = e && isFiniteNumber(e.lpChange) ? ` (${signedLpText(e.lpChange)} LP${est})` : '';
    const result = p.estimate ? [{ label: p.estimate.win ? 'Victory, LP estimated' : 'Defeat, LP estimated', value: '' }] : [];
    showChartTip(evt, shortDate(p.day), [
      { color: l.color, label: String(l.label).split('#')[0], value: `${est ? '~' : ''}${rankText(p.value)}${lp}` },
      ...result,
      ...(e ? [] : [{ label: "Known rank: games the app didn't see", value: '' }]),
    ]);
  });
  hit.addEventListener('mouseleave', () => {
    hideChartTip();
    guide.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
  });
  return svg;
}
