// ---------------------------------------------------------------------------
// Game details popup: the scoreboard and Gold / XP lead graphs for one past
// game, opened from a card's recent-games strip.
// Interface: openGameModal(account, game), setGameView(view) for the tabs,
// closeGameModal(), setupGameTabs() once at start-up. Also exports
// POSITION_NAMES for the live game panel.
// ---------------------------------------------------------------------------

import { el, friendlyError, queueName, timeAgo, node, icon, formatClock } from './shared.js';

// Opens immediately with a loading line, then fills in from riot:matchDetails
// (one match-v5 call, cached for the session in the main process). Every
// value from the API goes in through textContent / src, never innerHTML.
let gameModalRequest = 0;
// The open popup: which account/game, its scoreboard and (once a graph tab
// has been opened) its timeline, and which tab is showing.
let gameView = null; // { account, game, match, timeline, timelineError, view }

function formatThousands(n) {
  const v = Number(n) || 0;
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
}

export const POSITION_NAMES = { TOP: 'Top', JUNGLE: 'Jungle', MIDDLE: 'Mid', BOTTOM: 'Bot', UTILITY: 'Support' };

export async function openGameModal(account, game) {
  const request = ++gameModalRequest;
  gameView = { account, game, match: null, timeline: null, timelineError: null, timelinePromise: null, view: 'score' };
  el('gameAnnounce').textContent = 'Loading game details';
  syncGameTabs();
  const resultLabel = game.remake ? 'Remake' : game.win ? 'Victory' : 'Defeat';
  el('gameModalTitle').textContent = `${resultLabel} · ${game.championName}`;
  el('gameModalSub').textContent = [
    queueName(game.queueId),
    game.durationSec ? formatClock(game.durationSec) : null,
    game.gameEndTimestamp ? timeAgo(game.gameEndTimestamp) : null,
  ].filter(Boolean).join(' · ');
  const body = el('gameModalBody');
  body.innerHTML = '';
  body.appendChild(node('div', 'game-loading', 'Loading game…'));
  el('gameModal').classList.remove('hidden');

  const result = await window.api.getMatchDetails(account.id, game.matchId);
  if (request !== gameModalRequest) return; // another game was opened meanwhile
  body.innerHTML = '';
  if (!result || !result.ok) {
    const message = `Couldn't load this game: ${gameErrorText(result && result.error)}`;
    body.appendChild(node('div', 'game-error', message));
    el('gameAnnounce').textContent = message;
    return;
  }
  gameView.match = result.match;
  el('gameAnnounce').textContent = 'Game details loaded';
  // A graph tab picked while the game was still loading (N50).
  if (gameView.view !== 'score') {
    await setGameView(gameView.view);
    return;
  }
  renderGameView();
}

// Errors for one game's details: a 404 here means Riot no longer has that
// match, not that the account is missing.
function gameErrorText(code) {
  if (code === 'NOT_FOUND') return 'Riot no longer has this game.';
  return friendlyError(code);
}

function syncGameTabs() {
  const current = gameView ? gameView.view : 'score';
  for (const tab of document.querySelectorAll('.game-tab')) {
    const on = tab.dataset.view === current;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  }
}

// Switches the popup between Scoreboard / Gold / XP. The timeline (for the
// graphs) is fetched the first time a graph tab is opened, then reused.
export async function setGameView(view) {
  if (!gameView) return;
  gameView.view = view;
  syncGameTabs();
  // Still loading the game itself: openGameModal picks the tab up once the
  // game arrives.
  if (!gameView.match) return;
  if (view !== 'score' && !gameView.timeline && !gameView.timelineError) {
    const request = gameModalRequest;
    const body = el('gameModalBody');
    body.innerHTML = '';
    body.appendChild(node('div', 'game-loading', 'Loading the timeline…'));
    // One fetch per game, however many tab switches happen meanwhile (N51).
    if (!gameView.timelinePromise) {
      gameView.timelinePromise = window.api.getMatchTimeline(gameView.account.id, gameView.game.matchId);
    }
    let result;
    try {
      result = await gameView.timelinePromise;
    } catch (e) {
      result = { ok: false }; // normally resolves { ok: false }; treat a rejection the same
    }
    if (request !== gameModalRequest || !gameView) return;
    gameView.timelinePromise = null;
    if (result && result.ok) gameView.timeline = result.timeline;
    else gameView.timelineError = gameErrorText(result && result.error);
  }
  renderGameView();
}

function renderGameView() {
  if (!gameView) return;
  const body = el('gameModalBody');
  if (!gameView.match) return; // still loading / failed — openGameModal shows that
  if (gameView.view === 'score') {
    renderGameDetails(gameView.match);
    return;
  }
  body.innerHTML = '';
  if (gameView.timelineError) {
    body.appendChild(node('div', 'game-error', `Couldn't load the timeline: ${gameView.timelineError}`));
    return;
  }
  if (!gameView.timeline) {
    body.appendChild(node('div', 'game-loading', 'Loading the timeline…'));
    return;
  }
  body.appendChild(renderLeadChart(gameView.timeline, gameView.view === 'xp' ? 'xp' : 'gold'));
}

// --- Lead graph -----------------------------------------------------------------
// One series — your team minus the enemy team, per minute — around a zero
// line: above = ahead (blue), below = behind (red). The direction is also
// carried by position and by signed labels, so colour is never the only cue.
// Objectives sit on the top edge (yours) and bottom edge (theirs). Hover or
// arrow keys move a crosshair with a tooltip; a table view sits underneath.
const SVG_NS = 'http://www.w3.org/2000/svg';

function svg(tag, attrs = {}, text) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text != null) n.textContent = text;
  return n;
}

// A finite number, or 0 (NaN, null, strings and ±Infinity all draw as 0).
function chartNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function signedK(v) {
  const n = chartNumber(v);
  const abs = Math.abs(n);
  const text = abs >= 1000 ? `${(abs / 1000).toFixed(1)}k` : String(Math.round(abs));
  return n > 0 ? `+${text}` : n < 0 ? `−${text}` : '0';
}

function niceMax(v) {
  if (v <= 0) return 1000;
  const step = v <= 2000 ? 500 : v <= 6000 ? 1000 : v <= 15000 ? 2500 : 5000;
  return Math.ceil(v / step) * step;
}

function renderLeadChart(timeline, metric) {
  const wrap = node('div', 'lead-chart');
  const points = (Array.isArray(timeline.points) ? timeline.points : [])
    .map((p) => ({ minute: chartNumber(p.minute), value: chartNumber(p[metric]) }));
  const label = metric === 'xp' ? 'XP' : 'gold';
  if (points.length < 2) {
    wrap.appendChild(node('div', 'game-loading', 'This game is too short for a graph.'));
    return wrap;
  }

  const W = 820;
  const H = 260;
  const M = { top: 22, right: 64, bottom: 30, left: 48 };
  const iw = W - M.left - M.right;
  const ih = H - M.top - M.bottom;
  const maxMinute = points[points.length - 1].minute || 1;
  const yMax = niceMax(Math.max(...points.map((p) => Math.abs(p.value))) * 1.1);
  const x = (m) => M.left + (m / maxMinute) * iw;
  const y = (v) => M.top + ih / 2 - (v / yMax) * (ih / 2);
  const zeroY = y(0);

  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', tabindex: 0 });
  root.setAttribute('aria-label', `${label === 'gold' ? 'Gold' : 'XP'} difference over time, your team minus the enemy team. Use the arrow keys to step through minutes.`);

  // Grid: hairlines at ±half and ±max, a slightly stronger zero line.
  for (const v of [yMax, yMax / 2, -yMax / 2, -yMax]) {
    root.appendChild(svg('line', { class: 'lead-grid', x1: M.left, x2: M.left + iw, y1: y(v), y2: y(v) }));
    root.appendChild(svg('text', { class: 'lead-axis', x: M.left - 8, y: y(v) + 4, 'text-anchor': 'end' }, signedK(v)));
  }
  root.appendChild(svg('line', { class: 'lead-zero', x1: M.left, x2: M.left + iw, y1: zeroY, y2: zeroY }));
  root.appendChild(svg('text', { class: 'lead-axis', x: M.left - 8, y: zeroY + 4, 'text-anchor': 'end' }, '0'));
  // Minute ticks every 5.
  for (let m = 0; m <= maxMinute; m += 5) {
    root.appendChild(svg('text', { class: 'lead-axis', x: x(m), y: H - 8, 'text-anchor': 'middle' }, `${m}m`));
  }

  // Areas, clipped to above / below zero.
  const clipId = `lead-clip-${metric}-${gameModalRequest}`;
  const defs = svg('defs');
  const clipAbove = svg('clipPath', { id: `${clipId}-a` });
  clipAbove.appendChild(svg('rect', { x: M.left, y: M.top, width: iw, height: zeroY - M.top }));
  const clipBelow = svg('clipPath', { id: `${clipId}-b` });
  clipBelow.appendChild(svg('rect', { x: M.left, y: zeroY, width: iw, height: M.top + ih - zeroY }));
  defs.append(clipAbove, clipBelow);
  root.appendChild(defs);
  const linePath = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.minute).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L${x(maxMinute).toFixed(1)},${zeroY} L${x(points[0].minute).toFixed(1)},${zeroY} Z`;
  root.appendChild(svg('path', { class: 'lead-area-ally', d: areaPath, 'clip-path': `url(#${clipId}-a)` }));
  root.appendChild(svg('path', { class: 'lead-area-enemy', d: areaPath, 'clip-path': `url(#${clipId}-b)` }));
  root.appendChild(svg('path', { class: 'lead-line', d: linePath }));

  // Key (top-left / bottom-left), so the halves are named in text.
  const keyAlly = svg('g');
  keyAlly.appendChild(svg('rect', { class: 'lead-key-swatch-ally', x: M.left + 6, y: M.top + 4, width: 10, height: 10, rx: 2 }));
  keyAlly.appendChild(svg('text', { class: 'lead-key', x: M.left + 22, y: M.top + 13 }, 'Your team ahead'));
  const keyEnemy = svg('g');
  keyEnemy.appendChild(svg('rect', { class: 'lead-key-swatch-enemy', x: M.left + 6, y: M.top + ih - 14, width: 10, height: 10, rx: 2 }));
  keyEnemy.appendChild(svg('text', { class: 'lead-key', x: M.left + 22, y: M.top + ih - 5 }, 'Enemy ahead'));
  root.append(keyAlly, keyEnemy);

  // End value, at the line's end.
  const last = points[points.length - 1];
  root.appendChild(svg('text', { class: 'lead-end', x: x(last.minute) + 8, y: y(last.value) + 4 }, signedK(last.value)));

  // Objective markers: yours on the top edge, theirs on the bottom edge.
  const objectives = Array.isArray(timeline.objectives) ? timeline.objectives : [];
  const tooltip = node('div', 'lead-tooltip hidden');
  const showTip = (px, py, title, line) => {
    tooltip.innerHTML = '';
    tooltip.appendChild(node('strong', null, title));
    tooltip.appendChild(node('span', null, line));
    tooltip.style.left = `${(px / W) * 100}%`;
    tooltip.style.top = `${(py / H) * 100}%`;
    tooltip.classList.remove('hidden');
  };
  const hideTip = () => tooltip.classList.add('hidden');
  for (const o of objectives) {
    const ox = x(Math.min(Number(o.minute) || 0, maxMinute));
    const oy = o.ally ? M.top - 8 : M.top + ih + 8;
    root.appendChild(svg('circle', { class: `lead-marker ${o.ally ? 'ally' : 'enemy'}`, cx: ox, cy: oy, r: 4 }));
    const hit = svg('circle', { class: 'lead-hit', cx: ox, cy: oy, r: 12 });
    const text = `${formatClock((Number(o.minute) || 0) * 60)} · ${o.ally ? 'your team' : 'enemy team'}`;
    hit.addEventListener('pointerenter', () => showTip(ox, oy - 6, o.kind, text));
    hit.addEventListener('pointerleave', hideTip);
    root.appendChild(hit);
  }

  // Crosshair + tooltip, snapping to the nearest minute.
  const cross = svg('line', { class: 'lead-cross hidden', y1: M.top, y2: M.top + ih });
  const dot = svg('circle', { class: 'lead-dot hidden', r: 4 });
  root.append(cross, dot);
  let active = -1;
  const showIndex = (i) => {
    active = Math.max(0, Math.min(points.length - 1, i));
    const p = points[active];
    const px = x(p.minute);
    const py = y(p.value);
    cross.setAttribute('x1', px);
    cross.setAttribute('x2', px);
    dot.setAttribute('cx', px);
    dot.setAttribute('cy', py);
    cross.classList.remove('hidden');
    dot.classList.remove('hidden');
    const side = p.value > 0 ? 'your team ahead' : p.value < 0 ? 'enemy ahead' : 'even';
    showTip(px, Math.min(py, zeroY) - 4, `${signedK(p.value)} ${label}`, `${p.minute} min · ${side}`);
  };
  const clear = () => {
    cross.classList.add('hidden');
    dot.classList.add('hidden');
    hideTip();
  };
  const overlay = svg('rect', { class: 'lead-hit', x: M.left, y: M.top, width: iw, height: ih });
  overlay.addEventListener('pointermove', (e) => {
    const box = root.getBoundingClientRect();
    const svgX = ((e.clientX - box.left) / box.width) * W;
    const minute = ((svgX - M.left) / iw) * maxMinute;
    let best = 0;
    for (let i = 1; i < points.length; i++) {
      if (Math.abs(points[i].minute - minute) < Math.abs(points[best].minute - minute)) best = i;
    }
    showIndex(best);
  });
  overlay.addEventListener('pointerleave', clear);
  // Keep the overlay under the objective hit targets so those stay hoverable.
  root.insertBefore(overlay, root.querySelector('.lead-hit'));
  root.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      showIndex(active < 0 ? points.length - 1 : active + (e.key === 'ArrowRight' ? 1 : -1));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      showIndex(e.key === 'Home' ? 0 : points.length - 1);
    }
  });
  root.addEventListener('blur', clear);

  // The tooltip is positioned in % of the plot, so it lives in a box that
  // holds only the SVG.
  const plot = node('div', 'lead-plot');
  plot.append(root, tooltip);
  wrap.appendChild(plot);

  // Plain-text summary + a table view, so nothing depends on hovering.
  const best = points.reduce((a, b) => (b.value > a.value ? b : a));
  const worst = points.reduce((a, b) => (b.value < a.value ? b : a));
  const summary = node('p', 'lead-summary');
  const part = (lead, text) => {
    summary.appendChild(document.createTextNode(lead));
    summary.appendChild(node('strong', null, text));
  };
  part('Final: ', `${signedK(last.value)} ${label}`);
  if (best.value > 0) part(' · Biggest lead: ', `${signedK(best.value)} at ${best.minute} min`);
  if (worst.value < 0) part(' · Biggest deficit: ', `${signedK(worst.value)} at ${worst.minute} min`);
  wrap.appendChild(summary);

  const details = node('details', 'lead-table');
  details.appendChild(node('summary', null, 'Show as a table'));
  const table = node('table');
  const head = node('tr');
  head.append(node('th', null, 'Minute'), node('th', null, `${label === 'gold' ? 'Gold' : 'XP'} difference`));
  table.appendChild(head);
  for (const p of points) {
    const tr = node('tr');
    tr.append(node('td', null, String(p.minute)), node('td', null, signedK(p.value)));
    table.appendChild(tr);
  }
  details.appendChild(table);
  // The markers only name their objective on hover, so list them here too.
  if (objectives.length) {
    const objTable = node('table', 'lead-objectives');
    const objHead = node('tr');
    objHead.append(node('th', null, 'Time'), node('th', null, 'Objective'), node('th', null, 'Taken by'));
    objTable.appendChild(objHead);
    for (const o of objectives) {
      const tr = node('tr');
      tr.append(
        node('td', null, formatClock(chartNumber(o.minute) * 60)),
        node('td', null, String(o.kind || '')),
        node('td', null, o.ally ? 'Your team' : 'Enemy team')
      );
      objTable.appendChild(tr);
    }
    details.appendChild(objTable);
  }
  wrap.appendChild(details);
  return wrap;
}

// Keystone over the secondary tree, each named in its tooltip / alt text.
function runeStack(keystone, secondaryTree) {
  const box = node('div', 'game-runes');
  const one = (r, cls) => {
    const img = icon(r && r.icon, cls, r ? r.name : '');
    if (r) img.title = r.name;
    return img;
  };
  box.append(one(keystone, 'keystone'), one(secondaryTree, 'secondary'));
  return box;
}

const ordinal = (n) => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th';
  return `${n}${s}`;
};

function renderGameDetails(match) {
  const body = el('gameModalBody');
  body.innerHTML = '';
  const players = Array.isArray(match.players) ? match.players : [];
  const maxDamage = Math.max(1, ...players.map((p) => Number(p.damage) || 0));
  const minutes = Math.max(1, (Number(match.durationSec) || 0) / 60);
  const me = players.find((p) => p.isMe);
  // The account's own team first.
  // Arena teams are subteams (pairs), ranked by placement; see summarizeMatch.
  const isArenaTeam = (t) => t.subteamId != null;
  const inTeam = (p, team) => (isArenaTeam(team) ? p.subteamId === team.subteamId : p.teamId === team.teamId);
  const order = (t) => (isArenaTeam(t) ? t.placement || 99 : t.teamId);
  const teams = [...(Array.isArray(match.teams) ? match.teams : [])]
    .sort((a, b) => (me && inTeam(me, a) ? -1 : me && inTeam(me, b) ? 1 : order(a) - order(b)));

  for (const team of teams) {
    const section = node('section', 'game-team');
    const remake = players.some((p) => inTeam(p, team) && p.remake);
    const head = node('div', `game-team-head ${remake ? '' : team.win ? 'win' : 'loss'}`);
    const sideOrPlacement = isArenaTeam(team) ? (team.placement ? `${ordinal(team.placement)} place` : 'Arena') : `${team.teamId === 100 ? 'Blue' : 'Red'} side`;
    head.appendChild(node('span', 'game-team-result', `${remake ? 'Remake' : team.win ? 'Victory' : 'Defeat'} · ${sideOrPlacement}`));
    head.appendChild(node('span', null, `${team.kills} kills`));
    head.appendChild(node('span', null, `${formatThousands(team.gold)} gold`));
    if (!isArenaTeam(team)) {
      head.appendChild(node('span', null, `Towers ${team.towers}`));
      head.appendChild(node('span', null, `Dragons ${team.dragons}`));
      head.appendChild(node('span', null, `Barons ${team.barons}`));
    }
    section.appendChild(head);

    const cols = node('div', 'game-cols');
    for (const label of ['', 'Player', 'KDA', 'CS', 'Damage', 'Gold', 'Vis', 'Items']) cols.appendChild(node('span', null, label));
    cols.setAttribute('aria-hidden', 'true');
    section.appendChild(cols);

    for (const p of players.filter((x) => inTeam(x, team))) {
      const row = node('div', `game-row${p.isMe ? ' me' : ''}`);

      const champ = node('div', 'game-champ');
      champ.appendChild(icon(p.championIcon, 'champ', p.championName));
      champ.appendChild(node('span', 'lvl', String(p.champLevel)));
      const spells = node('div', 'game-spells');
      for (const sp of p.spells || []) spells.appendChild(icon(sp));
      champ.appendChild(spells);
      champ.appendChild(runeStack(p.keystone, p.secondaryTree));
      row.appendChild(champ);

      const name = node('div', 'game-name');
      name.appendChild(node('span', 'who', p.name));
      name.appendChild(node('span', 'role', [p.championName, POSITION_NAMES[p.position]].filter(Boolean).join(' · ')));
      row.appendChild(name);

      const kda = node('div', 'game-kda', `${p.kills}/${p.deaths}/${p.assists}`);
      const ratio = p.deaths ? ((p.kills + p.assists) / p.deaths).toFixed(2) : 'Perfect';
      kda.appendChild(node('span', 'ratio', `${ratio} KDA`));
      row.appendChild(kda);

      const cs = node('div', null, String(p.cs));
      cs.appendChild(node('span', 'game-sub', `${(p.cs / minutes).toFixed(1)}/min`));
      row.appendChild(cs);

      const dmg = node('div', 'game-dmg');
      dmg.appendChild(node('span', null, formatThousands(p.damage)));
      const bar = node('div', 'bar');
      const fill = node('span');
      fill.style.width = `${Math.round((p.damage / maxDamage) * 100)}%`;
      bar.appendChild(fill);
      dmg.appendChild(bar);
      row.appendChild(dmg);

      row.appendChild(node('div', null, formatThousands(p.gold)));
      row.appendChild(node('div', null, String(p.vision)));

      const items = node('div', 'game-items');
      for (const it of p.items || []) items.appendChild(icon(it));
      items.appendChild(icon(p.trinket, 'trinket'));
      row.appendChild(items);

      section.appendChild(row);
    }
    body.appendChild(section);
  }
}

// Drops any in-flight load (its result is ignored) and hides the popup.
export function closeGameModal() {
  gameModalRequest += 1;
  gameView = null;
  el('gameModal').classList.add('hidden');
}

// Scoreboard / Gold / XP tabs: click, or arrow keys between them.
export function setupGameTabs() {
  const gameTabs = [...document.querySelectorAll('.game-tab')];
  for (const tab of gameTabs) {
    tab.addEventListener('click', () => setGameView(tab.dataset.view));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const i = gameTabs.indexOf(tab);
      const next = gameTabs[(i + (e.key === 'ArrowRight' ? 1 : gameTabs.length - 1)) % gameTabs.length];
      next.focus();
      setGameView(next.dataset.view);
    });
  }
}
