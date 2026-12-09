// ---------------------------------------------------------------------------
// The "Rank history" section on each Account card, under the Today strip:
// collapsed by default, open state saved on the Account (ui.historyOpen).
// Open, it shows the last 30 days for Solo/Duo, Flex or 5s, as LP gained or
// Rank (the game-by-game rank progression chart, rankProgression.js), with
// games, W/L and LP gained for those days.
//
// Interface: rankHistorySection(account) -> element.
// ---------------------------------------------------------------------------

import { node } from './shared.js';
import {
  localDayKey, addDays, dayRange, recordsFor, rankSeries, queueTotals, rankTrackedSince,
} from './dailyData.js';
import { lineChart, rankPoints, lpGained, accountColor, shortDate } from './charts.js';
import { rankProgressionView } from './rankProgression.js';

const HISTORY_DAYS = 30;
const HISTORY_QUEUES = [{ key: 'solo', label: 'Solo/Duo' }, { key: 'flex', label: 'Flex' }, { key: 'fives', label: '5s' }];
const HISTORY_METRICS = [{ key: 'lp', label: 'LP gained' }, { key: 'rank', label: 'Rank' }];

// Each card's Queue and metric choice, by Account id. Kept outside the card
// so it survives render() rebuilding every card.
const historyChoice = new Map();

function choiceFor(accountId) {
  if (!historyChoice.has(accountId)) historyChoice.set(accountId, { queue: 'solo', metric: 'lp' });
  return historyChoice.get(accountId);
}

export function rankHistorySection(account) {
  const section = node('section', 'rank-history');
  drawSection(section, account);
  return section;
}

function drawSection(section, account) {
  section.innerHTML = '';
  const open = Boolean(account.ui && account.ui.historyOpen);
  const toggle = node('button', 'history-toggle', `${open ? '▾' : '▸'} Rank history`);
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(open));
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(section, account, !open);
  });
  section.appendChild(toggle);
  if (open) section.appendChild(historyBody(section, account));
}

function setOpen(section, account, open) {
  account.ui = { ...(account.ui || {}), historyOpen: open };
  drawSection(section, account);
  window.api.updateAccount(account.id, { ui: { historyOpen: open } });
}

function segmented(options, current, dataKey, onPick) {
  const seg = node('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  for (const opt of options) {
    const b = node('button', `seg-btn${opt.key === current ? ' active' : ''}`, opt.label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(opt.key === current));
    b.dataset[dataKey] = opt.key;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onPick(opt.key);
    });
    seg.appendChild(b);
  }
  return seg;
}

function historyBody(section, account) {
  const wrap = node('div', 'history-body');
  if (!Object.keys(recordsFor(account.id)).length) {
    wrap.appendChild(node('p', 'history-empty', 'No history yet. Each refresh saves the day; past games fill in over time.'));
    return wrap;
  }
  const choice = choiceFor(account.id);
  const controls = node('div', 'history-controls');
  controls.append(
    segmented(HISTORY_QUEUES, choice.queue, 'queue', (key) => { choice.queue = key; drawSection(section, account); }),
    segmented(HISTORY_METRICS, choice.metric, 'metric', (key) => { choice.metric = key; drawSection(section, account); }),
  );
  wrap.appendChild(controls);

  const today = localDayKey();
  const days = dayRange(addDays(today, -(HISTORY_DAYS - 1)), today);
  const points = rankSeries(account.id, choice.queue, days).map(rankPoints);
  const gained = lpGained(points);
  if (choice.metric === 'rank') {
    wrap.appendChild(rankProgressionView({ account, queue: choice.queue, days, layout: 'below', width: 420, height: 210 }));
  } else {
    wrap.appendChild(lineChart({
      days,
      series: [{ id: account.id, label: account.riotId || 'Account', color: accountColor(account.id), values: gained }],
      width: 420,
      height: 150,
    }));
  }

  const t = queueTotals(account.id, days, (key) => key === choice.queue);
  const net = gained.filter((v) => v != null).pop();
  const parts = [`${t.games} game${t.games === 1 ? '' : 's'}`, `${t.wins}W ${t.losses}L`];
  if (net != null) parts.push(`${net > 0 ? '+' : ''}${net} LP`);
  wrap.appendChild(node('div', 'history-summary', parts.join(' · ')));

  const since = rankTrackedSince([account.id], choice.queue);
  if (since) wrap.appendChild(node('div', 'history-note', `Rank tracked since ${shortDate(since)}. Last 30 days.`));
  return wrap;
}
