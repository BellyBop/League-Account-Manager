// ---------------------------------------------------------------------------
// Today strip: the per-queue "how'd today go" block on each Account card
// (W/L from match history, net LP from the Daily Records and the LP Log,
// playtime), and the same day-so-far summary as one line for the tray.
//
// Interface: todayBadge(account) -> element, trayTodayText(account) -> string.
// ---------------------------------------------------------------------------

import { finiteOrNull } from './shared.js';
import { dayNetLp } from './rankProgressionData.js';
import { localDayKey } from './dailyData.js';

// The ranked queues the "Today" badge has a tab for — keys match
// TODAY_QUEUE_KEYS in lib/rank.js.
const TODAY_TABS = [
  { key: 'solo', label: 'Solo', name: 'Ranked Solo/Duo' },
  { key: 'flex', label: 'Flex', name: 'Ranked Flex' },
  { key: 'fives', label: '5s', name: 'Ranked 5s' },
];

// Which tab each card has selected, by account id. Kept outside the card so
// it survives render() rebuilding every card from scratch.
const todayTabByAccount = new Map();

// Combines two different data sources into one "Today" block per ranked
// queue: the W/L count is rebuilt from real match history (see
// ensureTodayMatches) and is always a complete picture of the day, while the
// Net LP line is exact only for games this app captured live (see
// lib/lpLog.js); games it didn't see come from the Daily Records with their
// LP estimated (todayNetLp), and the line is marked ~ when it holds any.
// Shown together since they're both "how'd today go," but kept visually
// distinct (LP as a smaller sub-line).
export function todayBadge(account) {
  const badge = document.createElement('div');
  badge.className = 'today-strip';

  const label = document.createElement('span');
  label.className = 'today-label';
  label.textContent = 'Today';

  const tabs = document.createElement('div');
  tabs.className = 'today-tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Today, by queue');
  const body = document.createElement('div');
  body.className = 'today-body';
  body.id = `today-panel-${account.id}`;
  body.setAttribute('role', 'tabpanel');

  const select = (key, focus) => {
    todayTabByAccount.set(account.id, key);
    const tab = TODAY_TABS.find((t) => t.key === key);
    for (const btn of tabs.children) {
      const active = btn.dataset.key === key;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      // Roving tabindex: only the selected tab is a Tab stop; arrows move.
      btn.tabIndex = active ? 0 : -1;
      if (active) {
        body.setAttribute('aria-labelledby', btn.id);
        if (focus) btn.focus();
      }
    }
    // Numbers from an earlier day (the app ran past midnight with no
    // refresh since) read as an empty day, not as today's.
    // W/L only exists after a successful Riot refresh, so a stale one (no
    // refresh since midnight — e.g. an expired API key) reads as an empty
    // day. Net LP needs no API call: the main process rebuilds it for today
    // from the LP the League Client captured, so it's always shown.
    const net = todayNetLp(account, key);
    // ...unless games were captured today: then W/L is unknown (blank), not 0-0.
    const wl = todayDataIsCurrent(account) ? todayWinLossFor(account.sessionLP, key)
      : net && net.gamesCounted ? null : { wins: 0, losses: 0 };
    // Accent follows the day's LP when any was tracked, else its W/L.
    const trend = net && net.gamesCounted ? net.total : wl ? wl.wins - wl.losses : 0;
    badge.classList.toggle('today-up', trend > 0);
    badge.classList.toggle('today-down', trend < 0);
    body.innerHTML = `
      ${formatWinLossToday(wl)}
      ${formatNetLpToday(net)}
    `;
    badge.title = `W/L is every ${tab.name} game played today. Net LP counts every game too: for games this app didn't see, it's estimated (marked ~) from your rank before and after them.`;
  };

  for (const tab of TODAY_TABS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'today-tab';
    btn.setAttribute('role', 'tab');
    btn.id = `today-tab-${account.id}-${tab.key}`;
    btn.setAttribute('aria-controls', body.id);
    btn.dataset.key = tab.key;
    btn.textContent = tab.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      select(tab.key);
    });
    tabs.appendChild(btn);
  }

  tabs.addEventListener('keydown', (e) => {
    const keys = TODAY_TABS.map((t) => t.key);
    const current = keys.indexOf(todayTabByAccount.get(account.id) || 'solo');
    let next = null;
    if (e.key === 'ArrowRight') next = (current + 1) % keys.length;
    else if (e.key === 'ArrowLeft') next = (current - 1 + keys.length) % keys.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = keys.length - 1;
    if (next == null) return;
    e.preventDefault();
    e.stopPropagation();
    select(keys[next], true);
  });

  const head = document.createElement('div');
  head.className = 'today-head';
  head.append(label, tabs);
  const playtime = playtimeTodayText(account);
  if (playtime) {
    const pt = document.createElement('span');
    pt.className = 'today-playtime';
    pt.textContent = `⏱ ${playtime}`;
    pt.title = 'Time in games today, any queue — counted from match history on each refresh';
    head.appendChild(pt);
  }
  badge.append(head, body);
  select(todayTabByAccount.get(account.id) || 'solo');
  return badge;
}

// sessionLP saved before Flex/5s were tracked is { soloWins, soloLosses } —
// still readable as the Solo tab until the next refresh rewrites it.
function todayWinLossFor(sessionLP, key) {
  if (!sessionLP) return null;
  if (sessionLP[key]) return sessionLP[key];
  if (key === 'solo' && sessionLP.soloWins != null) return { wins: sessionLP.soloWins, losses: sessionLP.soloLosses };
  return null;
}

// Today's net LP for one ranked queue, from the Daily Records (dayNetLp), so
// games the app didn't see count too, their LP estimated. A Captured Game is
// in its record as soon as it's captured (recordCapturedGame in
// lib/dailyRecords.js); if that failed, the LP Log holds captures the
// records don't, and they're added. Without today's records (not loaded
// yet), the LP Log's running total alone.
function todayNetLp(account, key) {
  const captured = lpLogNetLp(account.netLpToday, key);
  const day = dayNetLp(account.id, key, localTodayKey());
  if (!day.games && !day.total) return captured;
  const cap = captured || { total: 0, gamesCounted: 0, promotions: 0, demotions: 0, remakes: 0 };
  const newer = Math.max(0, (finiteOrNull(cap.gamesCounted) || 0) - day.captured.games);
  const newerLp = newer ? (finiteOrNull(cap.total) || 0) - day.captured.lp : 0;
  return { ...cap, total: day.total + newerLp, gamesCounted: Math.max(day.games + newer, 1), estimated: day.estimated };
}

// Today's net LP for one ranked queue from the LP Log alone (netLpToday),
// reading a netLpToday saved as a single Solo-only total as Solo.
function lpLogNetLp(netLpToday, key) {
  if (!netLpToday) return null;
  if (netLpToday[key]) return netLpToday[key];
  if (key === 'solo' && typeof netLpToday.total === 'number') return netLpToday;
  return null;
}

function formatWinLossToday(wl) {
  const wins = wl ? finiteOrNull(wl.wins) : null;
  const losses = wl ? finiteOrNull(wl.losses) : null;
  if (wins == null || losses == null) {
    return '<span class="wl-big">&nbsp;</span>';
  }
  if (wins === 0 && losses === 0) {
    return '<span class="wl-big wl-empty">No games today</span>';
  }
  return `<span class="wl-big"><span class="w">${wins}W</span> <span class="l">${losses}L</span></span>`;
}

function formatNetLpToday(net) {
  const promotions = (net && finiteOrNull(net.promotions)) || 0;
  const demotions = (net && finiteOrNull(net.demotions)) || 0;
  const remakes = (net && finiteOrNull(net.remakes)) || 0;
  const gamesCounted = (net && finiteOrNull(net.gamesCounted)) || 0;
  const total = (net && finiteOrNull(net.total)) || 0;
  const notes = [];
  if (promotions) notes.push(`${promotions} promo`);
  if (demotions) notes.push(`${demotions} demo`);
  if (remakes) notes.push(`${remakes} remake`);

  if (!net || (gamesCounted === 0 && notes.length === 0)) {
    return '<span class="lp-sub lp-empty">No LP tracked</span>';
  }

  const sign = total > 0 ? '+' : '';
  const cls = total > 0 ? 'gain' : total < 0 ? 'drop' : '';
  const approx = net.estimated ? '~' : '';
  return `<span class="lp-sub ${cls}">${approx}${sign}${total} LP${notes.length ? ' · ' + notes.join(', ') : ''}</span>`;
}

// Whether the account's stored "today" numbers (W/L, net LP) are from
// today. sessionLP is dated since this version; older data falls back to
// the date of the day's match scan / playtime. Nothing dated at all is
// treated as current (legacy data, shown until the next refresh).
function todayDataIsCurrent(account) {
  const today = localTodayKey();
  const dates = [
    account.sessionLP && account.sessionLP.date,
    account.todayMatches && account.todayMatches.date,
    account.playtimeToday && account.playtimeToday.date,
  ].filter((d) => typeof d === 'string');
  return dates.length === 0 || dates[0] === today;
}

export function trayTodayText(account) {
  // Same rule as the Today strip: W/L only when it's from today; captured
  // net LP is always today's (see todayBadge).
  const wlCurrent = todayDataIsCurrent(account);
  let wins = 0;
  let losses = 0;
  let lp = 0;
  let lpGames = 0;
  for (const { key } of TODAY_TABS) {
    const wl = wlCurrent ? todayWinLossFor(account.sessionLP, key) : null;
    if (wl) {
      wins += finiteOrNull(wl.wins) || 0;
      losses += finiteOrNull(wl.losses) || 0;
    }
    const net = todayNetLp(account, key);
    if (net) {
      lp += finiteOrNull(net.total) || 0;
      lpGames += finiteOrNull(net.gamesCounted) || 0;
    }
  }
  const lpText = lpGames ? `${lp > 0 ? '+' : ''}${lp} LP` : '';
  if (!wins && !losses) return lpText || 'no ranked games yet';
  return `${wins}W ${losses}L${lpText ? ` · ${lpText}` : ''}`;
}

// --- Playtime today -------------------------------------------------------

function localTodayKey() {
  return localDayKey();
}

function formatDuration(seconds) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// "1h 20m today", or null when there's nothing (yet) for today — a value
// saved on an earlier day is never shown as today's.
function playtimeTodayText(account) {
  const p = account.playtimeToday;
  if (!p || p.date !== localTodayKey()) return null;
  const seconds = finiteOrNull(p.seconds);
  if (!seconds || seconds < 60) return null;
  return `${formatDuration(seconds)} today`;
}
