// ---------------------------------------------------------------------------
// The Stats tab: the Accounts | Stats switch in the top bar, and the Stats
// view, a sticky side panel of filters (Period, Queue, Accounts, plus the
// history fill's progress) beside content decided by the selected Queue:
// Solo/Duo or Flex show rank and LP; any other Queue, or All Queues, shows
// games, W/L and playtime. Built from Daily Records (see dailyData.js).
//
// Interface: setupStatsView(), showView(name), renderStats(),
// renderFillProgress(), statsVisible(); statsState holds the selection.
// ---------------------------------------------------------------------------

import { el, accounts, settings, node } from './shared.js';
import {
  loadDailyRecords, fillProgress, setFillProgress, queueNames, localDayKey, dayDate, rankSeries, queueTotals, rankTrackedSince,
  historyStartsOn,
} from './dailyData.js';
import {
  lineChart, chartWithLegend, netBars, sparkline, miniBars, rankPoints, lpGained, accountColor, rankText, shortDate,
} from './charts.js';
import { periodDays, onlyMainIds, statsQueues, queueMatcher, dailyNetLp } from './statsData.js';
import { rankProgressionView, rankProgressionLines } from './rankProgression.js';

const PERIODS = [
  { key: '7d', label: '7 days' },
  { key: '30d', label: '30 days' },
  { key: 'season', label: 'Season' },
  { key: 'all', label: 'Lifetime' },
];
const LP_QUEUES = ['solo', 'flex', 'fives'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const RECORD_RELOAD_MS = 30 * 1000;

// selected: a Set of Account ids, or null for every Account (so a newly
// added Account is included without asking).
export const statsState = { period: '30d', queue: 'solo', selected: null, metric: 'lp' };

// --- View switch -------------------------------------------------------------

export function statsVisible() {
  return !el('statsView').classList.contains('hidden');
}

export function showView(name) {
  const stats = name === 'stats';
  el('statsView').classList.toggle('hidden', !stats);
  el('accountsView').classList.toggle('hidden', stats);
  el('viewStatsBtn').setAttribute('aria-selected', String(stats));
  el('viewAccountsBtn').setAttribute('aria-selected', String(!stats));
  el('viewStatsBtn').classList.toggle('active', stats);
  el('viewAccountsBtn').classList.toggle('active', !stats);
  if (settings.view !== name) {
    settings.view = name;
    window.api.saveSettings({ view: name });
  }
  if (stats) {
    renderStats();
    reloadRecords();
  }
}

export function setupStatsView() {
  statsState.period = PERIODS.some((p) => p.key === settings.statsPeriod) ? settings.statsPeriod : '30d';
  statsState.queue = typeof settings.statsQueue === 'string' && settings.statsQueue ? settings.statsQueue : 'solo';
  statsState.selected = Array.isArray(settings.statsAccounts) ? new Set(settings.statsAccounts) : null;
  el('viewAccountsBtn').addEventListener('click', () => showView('accounts'));
  el('viewStatsBtn').addEventListener('click', () => showView('stats'));
  if (window.api.onFillProgress) {
    window.api.onFillProgress((p) => {
      setFillProgress(p);
      renderFillProgress();
      reloadRecordsSoon();
    });
  }
  window.api.getFillProgress().then((p) => { setFillProgress(p); renderFillProgress(); }, () => {});
  showView(settings.view === 'stats' ? 'stats' : 'accounts');
}

// While the fill is adding days, reload records now and then (not on every
// page) so an open Stats tab fills in.
let reloadTimer = null;
function reloadRecordsSoon() {
  if (reloadTimer || !statsVisible()) return;
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    reloadRecords();
  }, RECORD_RELOAD_MS);
}

function reloadRecords() {
  loadDailyRecords().then(() => { if (statsVisible()) renderStats(); }, () => {});
}

function saveStatsSelection() {
  window.api.saveSettings({
    statsPeriod: statsState.period,
    statsQueue: statsState.queue,
    statsAccounts: statsState.selected ? [...statsState.selected] : null,
  });
}

// --- Numbers ---------------------------------------------------------------

export function statsDuration(seconds) {
  const minutes = Math.round((seconds || 0) / 60);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const signedLp = (n) => `${n > 0 ? '+' : ''}${Math.round(n)}`;
const winRate = (w, l) => (w + l ? `${Math.round((w / (w + l)) * 100)}%` : '—');
const isSelected = (id) => !statsState.selected || statsState.selected.has(id);
const selectedAccounts = () => accounts.filter((a) => isSelected(a.id));

// Everything the panels need about one Account for the current selection.
function accountFigures(account, days) {
  const matches = queueMatcher(statsState.queue);
  const fives = settings.fivesQueueIds || [];
  const totals = queueTotals(account.id, days, matches, fives);
  const secondsPerDay = days.map((d) => queueTotals(account.id, [d], matches, fives).seconds);
  const figures = { account, totals, secondsPerDay, color: accountColor(account.id) };
  if (LP_QUEUES.includes(statsState.queue)) {
    const points = rankSeries(account.id, statsState.queue, days).map(rankPoints);
    const known = points.filter((p) => p != null);
    figures.points = points;
    figures.gained = lpGained(points);
    figures.lp = known.length ? known[known.length - 1] - known[0] : null;
    figures.now = known.length ? known[known.length - 1] : null;
    figures.peak = known.length ? Math.max(...known) : null;
    figures.daily = dailyNetLp(points);
  }
  return figures;
}

// --- Rendering ---------------------------------------------------------------

export function renderStats() {
  const today = localDayKey();
  const chosen = selectedAccounts();
  const ids = (chosen.length ? chosen : accounts).map((a) => a.id);
  const days = periodDays(statsState.period, today, ids);
  // Both panels are rebuilt from scratch: keep the side panel scrolled where
  // it was and the page where it was, so a click doesn't jump the view.
  const railTop = el('statsRail').scrollTop || 0;
  const pageY = window.scrollY || 0;
  renderRail(days);
  renderMain(days, chosen);
  el('statsRail').scrollTop = railTop;
  if (window.scrollY !== pageY && typeof window.scrollTo === 'function') window.scrollTo(window.scrollX || 0, pageY);
  renderFillProgress();
}

function sectionLabel(text) {
  return node('div', 'stats-label', text);
}

function toggleButton(className, label, pressed, onClick) {
  const b = node('button', className, label);
  b.type = 'button';
  b.setAttribute('aria-pressed', String(pressed));
  if (pressed) b.classList.add('active');
  b.addEventListener('click', onClick);
  return b;
}

function segmentedControl(options, current, dataKey, onPick, label) {
  const seg = node('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  if (label) seg.setAttribute('aria-label', label);
  for (const opt of options) {
    const b = node('button', `seg-btn${opt.key === current ? ' active' : ''}`, opt.label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(opt.key === current));
    b.dataset[dataKey] = opt.key;
    b.addEventListener('click', () => onPick(opt.key));
    seg.appendChild(b);
  }
  return seg;
}

function renderRail(days) {
  const rail = el('statsRail');
  rail.innerHTML = '';
  const progress = node('p', 'stats-progress');
  progress.id = 'statsProgress';
  rail.appendChild(progress);

  rail.appendChild(sectionLabel('Period'));
  rail.appendChild(segmentedControl(PERIODS, statsState.period, 'period', (key) => {
    statsState.period = key;
    saveStatsSelection();
    renderStats();
  }, 'Period'));

  rail.appendChild(sectionLabel('Queue'));
  // Every Queue any Account played this Period, in that order, with the
  // picked Accounts' totals (0 where they didn't play it). A list that only
  // held the picked Accounts' Queues grew and shrank with each pick, moving
  // everything below it, the Accounts list included, under the pointer.
  const pickedQueues = new Map(statsQueues(selectedAccounts().map((a) => a.id), days).map((q) => [q.id, q]));
  const queues = statsQueues(accounts.map((a) => a.id), days)
    .map((q) => pickedQueues.get(q.id) || { ...q, games: 0, wins: 0, losses: 0, seconds: 0 });
  const allTotals = queues.reduce((s, q) => ({ games: s.games + q.games, seconds: s.seconds + q.seconds }), { games: 0, seconds: 0 });
  const list = node('div', 'qlist');
  const choices = [{ id: 'all', name: 'All Queues', ranked: false, ...allTotals }, ...queues];
  if (!choices.some((q) => q.id === statsState.queue)) {
    // A saved Queue with nothing in this Period still shows, so it can be left.
    choices.push({ id: statsState.queue, name: statsState.queue.replace(/^name:/, ''), ranked: false, games: 0, seconds: 0 });
  }
  for (const q of choices) {
    const card = toggleButton('qcard', '', q.id === statsState.queue, () => {
      statsState.queue = q.id;
      saveStatsSelection();
      renderStats();
    });
    card.dataset.queue = q.id;
    const name = node('div', 'qcard-name', q.name);
    if (q.ranked) name.appendChild(node('span', 'qcard-tag', 'Ranked'));
    card.append(name, node('div', 'qcard-meta', `${statsDuration(q.seconds)} · ${q.games} games`));
    list.appendChild(card);
  }
  rail.appendChild(list);

  const head = node('div', 'stats-accounts-head');
  const label = sectionLabel('Accounts');
  const picked = selectedAccounts().length;
  label.appendChild(node('span', 'stats-accounts-count', picked === accounts.length ? `${picked}` : `${picked}/${accounts.length}`));
  head.appendChild(label);
  const quick = node('div', 'seg');
  quick.append(
    toggleButton('seg-btn stats-all', 'All', !statsState.selected, () => {
      statsState.selected = null;
      saveStatsSelection();
      renderStats();
    }),
    toggleButton('seg-btn stats-none', 'None', picked === 0, () => {
      statsState.selected = new Set();
      saveStatsSelection();
      renderStats();
    }),
    toggleButton('seg-btn stats-only-main', 'Only main', isOnlyMain(), () => {
      statsState.selected = new Set(onlyMainIds(accounts));
      saveStatsSelection();
      renderStats();
    }),
  );
  head.appendChild(quick);
  rail.appendChild(head);

  const cards = node('div', 'alist');
  for (const account of accounts) {
    // The card toggles the Account; "Only" beside it picks just this one.
    // A sibling, not inside the card: a button can't hold a button.
    const row = node('div', 'acard-row');
    row.appendChild(accountCard(account, days));
    const only = node('button', 'acard-only', 'Only');
    only.type = 'button';
    only.dataset.account = account.id;
    only.title = `Show only ${account.riotId || 'this Account'}`;
    only.setAttribute('aria-label', only.title);
    only.addEventListener('click', () => {
      statsState.selected = accounts.length === 1 ? null : new Set([account.id]);
      saveStatsSelection();
      renderStats();
    });
    row.appendChild(only);
    cards.appendChild(row);
  }
  rail.appendChild(cards);
}

// Exactly the Main Accounts are picked (and not every Account, which is All).
function isOnlyMain() {
  if (!statsState.selected) return false;
  const mains = onlyMainIds(accounts);
  return mains.length > 0 && mains.length === statsState.selected.size && mains.every((id) => statsState.selected.has(id));
}

function accountCard(account, days) {
  const on = isSelected(account.id);
  const f = accountFigures(account, days);
  const card = toggleButton(`acard ${on ? 'on' : 'off'}`, '', on, () => {
    const next = new Set(statsState.selected || accounts.map((a) => a.id));
    if (next.has(account.id)) next.delete(account.id);
    else next.add(account.id);
    statsState.selected = next.size === accounts.length ? null : next;
    saveStatsSelection();
    renderStats();
  });
  card.dataset.account = account.id;
  card.style.setProperty('--c', f.color);
  card.appendChild(node('span', 'acard-tick', on ? '✓' : ''));
  const info = node('div', 'acard-info');
  info.appendChild(node('div', 'acard-name', account.riotId || 'Account'));
  const sub = node('div', 'acard-sub');
  if (f.points) {
    sub.appendChild(document.createTextNode(`${rankText(f.now)} · `));
    sub.appendChild(node('span', f.lp > 0 ? 'pos' : f.lp < 0 ? 'neg' : '', f.lp == null ? '—' : `${signedLp(f.lp)} LP`));
  } else {
    const t = f.totals;
    sub.textContent = `${t.games} games · ${t.wins}W ${t.losses}L · ${statsDuration(t.seconds)}`;
  }
  info.appendChild(sub);
  card.appendChild(info);
  card.appendChild(f.points ? sparkline(f.points, f.color, 60, 24) : miniBars(f.secondsPerDay, f.color, 60, 24));
  return card;
}

export function renderFillProgress() {
  const line = el('statsProgress');
  // Progress can arrive before the side panel is first drawn; the panel
  // shows the latest progress when it is.
  if (!line) return;
  const p = fillProgress;
  if (!p || !p.accountsTotal) {
    line.textContent = '';
    return;
  }
  if (p.paused && p.pauseReason === 'noKey') line.textContent = 'Paused: add a Riot API key in Settings to fill history';
  else if (p.paused) line.textContent = `Paused: API key expired · ${p.gamesScanned} games so far`;
  else if (p.accountsDone >= p.accountsTotal) line.textContent = `History complete · ${p.gamesScanned} games`;
  else line.textContent = `Filling history: ${p.accountsDone} of ${p.accountsTotal} Accounts · ${p.gamesScanned} games`;
  line.title = 'Past games, wins, losses and playtime are filled in from match history in the background. Rank history starts from when this was installed.';
}

function panel(className, title, sub) {
  const p = node('section', `stats-panel ${className}`);
  const h = node('h3', 'stats-panel-title', title);
  if (sub) h.appendChild(node('span', 'stats-panel-sub', sub));
  p.appendChild(h);
  return p;
}

function tiles(list) {
  const wrap = node('div', 'stats-tiles');
  for (const t of list) {
    const tile = node('div', 'stats-tile');
    tile.append(node('div', 'stats-tile-k', t.k), node('div', `stats-tile-v ${t.cls || ''}`, t.v), node('div', 'stats-tile-d', t.d));
    wrap.appendChild(tile);
  }
  return wrap;
}

function renderMain(days, chosen) {
  const main = el('statsMain');
  // With no Account picked the panels give way to one line; holding the
  // height they had keeps the page from shrinking (and scrolling) under the
  // pointer. Picking an Account again lets it size to its content.
  const prevHeight = main.offsetHeight || 0;
  main.style.minHeight = !chosen.length && accounts.length && prevHeight ? `${prevHeight}px` : '';
  main.innerHTML = '';
  if (!accounts.length) {
    main.appendChild(node('p', 'stats-empty', 'Add an Account to see stats.'));
    return;
  }
  if (!chosen.length) {
    main.appendChild(node('p', 'stats-empty', 'Pick at least one Account in the side panel.'));
    return;
  }
  const figures = chosen.map((a) => accountFigures(a, days));
  if (LP_QUEUES.includes(statsState.queue)) renderRanked(main, days, figures);
  else renderUnranked(main, days, figures);
  const note = historyNote(chosen, days);
  if (note) main.insertBefore(note, main.children[1] || null); // under the tiles
}

const longDate = (dayKey) => dayDate(dayKey).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

// Riot keeps only so much match history (about two years, sometimes less),
// so games older than an Account's oldest one can't be filled. Said only when
// the Period reaches back past that day, so a short Period isn't cluttered.
function historyNote(chosen, days) {
  const starts = chosen
    .map((a) => ({ name: (a.riotId || 'Account').split('#')[0], day: historyStartsOn(a.id) }))
    .filter((s) => s.day && days.length && days[0] < s.day)
    .sort((a, b) => (a.day < b.day ? -1 : 1));
  if (!starts.length) return null;
  const first = starts[0].day;
  const last = starts[starts.length - 1].day;
  let text;
  if (starts.length === 1) text = `Riot's match history for ${starts[0].name} starts ${longDate(first)}.`;
  else if (first === last) text = `Riot's match history for these Accounts starts ${longDate(first)}.`;
  else text = `Riot's match history for these Accounts starts between ${longDate(first)} and ${longDate(last)}.`;
  const p = node('p', 'stats-note stats-history-note', `${text} Older games can't be counted.`);
  p.title = starts.map((s) => `${s.name}: from ${longDate(s.day)}`).join('\n');
  return p;
}

function sumTotals(figures) {
  return figures.reduce((s, f) => ({
    games: s.games + f.totals.games, wins: s.wins + f.totals.wins, losses: s.losses + f.totals.losses, seconds: s.seconds + f.totals.seconds,
  }), { games: 0, wins: 0, losses: 0, seconds: 0 });
}

// --- Solo/Duo and Flex ---------------------------------------------------------

function renderRanked(main, days, figures) {
  const sum = sumTotals(figures);
  const net = figures.reduce((s, f) => s + (f.lp || 0), 0);
  const perDay = days.map((_, i) => figures.reduce((s, f) => s + f.daily[i], 0));
  let best = -1;
  perDay.forEach((v, i) => { if (v > 0 && (best === -1 || v > perDay[best])) best = i; });
  const queueName = queueNames[statsState.queue] || statsState.queue;
  main.appendChild(tiles([
    { k: 'Net LP', v: signedLp(net), d: `${figures.length} Account${figures.length === 1 ? '' : 's'} combined`, cls: net > 0 ? 'pos' : net < 0 ? 'neg' : '' },
    { k: 'Games', v: String(sum.games), d: `${sum.wins}W ${sum.losses}L` },
    { k: 'Win rate', v: winRate(sum.wins, sum.losses), d: queueName },
    { k: 'Playtime', v: statsDuration(sum.seconds), d: queueName },
    { k: 'Best day', v: best === -1 ? '—' : `${signedLp(perDay[best])} LP`, d: best === -1 ? 'no LP gained yet' : shortDate(days[best]), cls: best === -1 ? '' : 'pos' },
  ]));

  const since = rankTrackedSince(figures.map((f) => f.account.id), statsState.queue);
  const chartPanel = panel('stats-lp-chart', 'LP over time', since ? `Rank tracked since ${shortDate(since)}` : 'No rank readings yet');
  chartPanel.appendChild(segmentedControl([{ key: 'lp', label: 'LP gained' }, { key: 'rank', label: 'Rank' }], statsState.metric, 'metric', (key) => {
    statsState.metric = key;
    renderStats();
  }, 'Chart'));
  // Rank is drawn game by game: one Account with its game panel beside it,
  // several on one chart, a line each. LP gained stays one point per day.
  const series = figures.map((f) => ({
    id: f.account.id, account: f.account, label: f.account.riotId || 'Account', color: f.color, values: f.gained,
  }));
  if (statsState.metric === 'rank' && figures.length === 1) {
    chartPanel.appendChild(rankProgressionView({ account: figures[0].account, queue: statsState.queue, days, layout: 'side', width: 640, height: 300 }));
  } else if (statsState.metric === 'rank') {
    chartPanel.appendChild(chartWithLegend(rankProgressionLines({ series, queue: statsState.queue, days, width: 900, height: 300 }), series));
  } else {
    chartPanel.appendChild(chartWithLegend(lineChart({ days, series }), series));
  }
  main.appendChild(chartPanel);

  const grid = node('div', 'stats-grid2');
  const barsPanel = panel('stats-net-bars', 'Net LP per day', 'selected Accounts combined');
  barsPanel.appendChild(netBars({
    days,
    values: perDay,
    details: (i) => figures.filter((f) => f.daily[i]).map((f) => ({ color: f.color, label: (f.account.riotId || '').split('#')[0], value: signedLp(f.daily[i]) })),
  }));
  grid.appendChild(barsPanel);
  grid.appendChild(weekdayPanel(days, figures));
  main.appendChild(grid);

  main.appendChild(rankedTable(figures, sum, net));
}

function weekdayPanel(days, figures) {
  const p = panel('stats-weekday', 'Win rate by weekday', 'games in brackets');
  const wins = Array(7).fill(0);
  const games = Array(7).fill(0);
  const matches = queueMatcher(statsState.queue);
  days.forEach((d) => {
    const k = dayDate(d).getDay();
    for (const f of figures) {
      const t = queueTotals(f.account.id, [d], matches, settings.fivesQueueIds || []);
      wins[k] += t.wins;
      games[k] += t.wins + t.losses;
    }
  });
  WEEKDAYS.forEach((name, k) => {
    const pct = games[k] ? Math.round((wins[k] / games[k]) * 100) : 0;
    const row = node('div', 'weekday-row');
    const track = node('div', 'bar-track');
    const fill = node('div', 'bar-fill');
    fill.style.width = `${pct}%`;
    track.appendChild(fill);
    row.append(node('span', 'weekday-name', name), track, node('span', 'weekday-value', games[k] ? `${pct}% (${games[k]})` : '— (0)'));
    p.appendChild(row);
  });
  return p;
}

function cell(text, className) {
  return node('td', className || '', text);
}

function accountCell(f) {
  const td = node('td', 'stats-account-cell');
  const sw = node('i', 'chart-swatch');
  sw.style.background = f.color;
  td.append(sw, document.createTextNode(` ${f.account.riotId || 'Account'}`));
  return td;
}

function table(headers) {
  const t = node('table', 'stats-table');
  const head = node('thead');
  const tr = node('tr');
  for (const [label, numeric] of headers) tr.appendChild(node('th', numeric ? 'n' : '', label));
  head.appendChild(tr);
  t.appendChild(head);
  const body = node('tbody');
  t.appendChild(body);
  return { t, body };
}

function rankedTable(figures, sum, net) {
  const p = panel('stats-accounts', 'Per Account', 'sorted by LP gained');
  const { t, body } = table([['Account'], ['Trend'], ['Now'], ['LP gained', true], ['Games', true], ['W / L', true], ['Win rate', true], ['Playtime', true], ['Peak']]);
  for (const f of [...figures].sort((a, b) => (b.lp || 0) - (a.lp || 0))) {
    const tr = node('tr', 'stats-row');
    tr.dataset.account = f.account.id;
    const trend = node('td');
    trend.appendChild(sparkline(f.points, f.color));
    tr.append(
      accountCell(f), trend, cell(rankText(f.now)),
      cell(f.lp == null ? '—' : signedLp(f.lp), `n ${f.lp > 0 ? 'pos' : f.lp < 0 ? 'neg' : ''}`),
      cell(String(f.totals.games), 'n'), cell(`${f.totals.wins} / ${f.totals.losses}`, 'n'),
      cell(winRate(f.totals.wins, f.totals.losses), 'n'), cell(statsDuration(f.totals.seconds), 'n'), cell(rankText(f.peak)),
    );
    body.appendChild(tr);
  }
  const total = node('tr', 'stats-total-row');
  total.append(
    cell('All Accounts'), cell(''), cell(''), cell(signedLp(net), `n ${net > 0 ? 'pos' : net < 0 ? 'neg' : ''}`),
    cell(String(sum.games), 'n'), cell(`${sum.wins} / ${sum.losses}`, 'n'), cell(winRate(sum.wins, sum.losses), 'n'),
    cell(statsDuration(sum.seconds), 'n'), cell(''),
  );
  body.appendChild(total);
  p.appendChild(t);
  return p;
}

// --- Other Queues and All Queues ------------------------------------------------

function renderUnranked(main, days, figures) {
  const sum = sumTotals(figures);
  const queues = statsQueues(figures.map((f) => f.account.id), days);
  const current = queues.find((q) => q.id === statsState.queue);
  const label = statsState.queue === 'all' ? 'every Queue' : (current ? current.name : statsState.queue.replace(/^name:/, ''));
  main.appendChild(tiles([
    { k: 'Games', v: String(sum.games), d: `${sum.wins}W ${sum.losses}L` },
    { k: 'Win rate', v: winRate(sum.wins, sum.losses), d: 'selected Accounts' },
    { k: 'Playtime', v: statsDuration(sum.seconds), d: label },
  ]));
  main.appendChild(node('p', 'stats-note', 'No rank or LP charts here: pick Solo/Duo or Flex to see them.'));
  main.appendChild(playtimePanel(queues, current && statsState.queue !== 'all' ? current.name : null));

  const p = panel('stats-accounts', 'Per Account', 'sorted by playtime');
  const { t, body } = table([['Account'], ['Games', true], ['W / L', true], ['Playtime', true]]);
  for (const f of [...figures].sort((a, b) => b.totals.seconds - a.totals.seconds)) {
    const tr = node('tr', 'stats-row');
    tr.dataset.account = f.account.id;
    tr.append(accountCell(f), cell(String(f.totals.games), 'n'), cell(`${f.totals.wins} / ${f.totals.losses}`, 'n'), cell(statsDuration(f.totals.seconds), 'n'));
    body.appendChild(tr);
  }
  const total = node('tr', 'stats-total-row');
  total.append(cell('All Accounts'), cell(String(sum.games), 'n'), cell(`${sum.wins} / ${sum.losses}`, 'n'), cell(statsDuration(sum.seconds), 'n'));
  body.appendChild(total);
  p.appendChild(t);
  main.appendChild(p);
}

// One row per Queue played (selected Accounts, this Period): an hours bar,
// then games, W/L and win rate, and an All Queues total. With one Queue
// picked its row is highlighted: that row is what the per-Account table sums.
function playtimePanel(queues, pickedName) {
  const sub = `every Queue, selected Accounts, this Period${pickedName ? ` · ${pickedName} highlighted` : ''}`;
  const p = panel('stats-playtime', 'Playtime by Queue', sub);
  const played = queues.filter((q) => q.games > 0).sort((a, b) => b.seconds - a.seconds);
  const max = Math.max(1, ...played.map((q) => q.seconds));
  const { t, body } = table([['Queue'], ['Time played'], ['Hours', true], ['Games', true], ['W / L', true], ['Win rate', true]]);
  for (const q of played) {
    const tr = node('tr', `stats-playtime-row${q.id === statsState.queue ? ' current' : ''}`);
    tr.dataset.queue = q.id;
    const barCell = node('td', 'stats-bar-cell');
    const track = node('div', 'bar-track');
    const fill = node('div', 'bar-fill');
    fill.style.width = `${(q.seconds / max) * 100}%`;
    track.appendChild(fill);
    barCell.appendChild(track);
    tr.append(cell(q.name), barCell, cell(statsDuration(q.seconds), 'n'), cell(String(q.games), 'n'), cell(`${q.wins} / ${q.losses}`, 'n'), cell(winRate(q.wins, q.losses), 'n'));
    body.appendChild(tr);
  }
  const all = played.reduce((s, q) => ({ games: s.games + q.games, wins: s.wins + q.wins, losses: s.losses + q.losses, seconds: s.seconds + q.seconds }), { games: 0, wins: 0, losses: 0, seconds: 0 });
  const total = node('tr', 'stats-playtime-total');
  total.append(cell('All Queues'), cell(''), cell(statsDuration(all.seconds), 'n'), cell(String(all.games), 'n'), cell(`${all.wins} / ${all.losses}`, 'n'), cell(winRate(all.wins, all.losses), 'n'));
  body.appendChild(total);
  p.appendChild(t);
  return p;
}
