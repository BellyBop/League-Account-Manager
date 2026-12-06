// ---------------------------------------------------------------------------
// Live game panel.
// Interface: updateLivePanel(), called on every Signed-in Account poll; it reads
// activeAccountStatus and shows, refreshes or hides the panel itself.
// ---------------------------------------------------------------------------

import {
  el, titleCase, friendlyError, node, icon, formatClock, APEX_TIERS, queueName,
} from './shared.js';
import { POSITION_NAMES } from './gameDetails.js';
import { activeAccountStatus } from '../renderer.js';

// Under the Signed-in Account widget, only for the Account signed in on this
// PC: champ select (your team + enemy picks) or the game in progress (all
// ten players), with ranks. Shown only in those phases.
const LIVE_PHASES = new Set(['ChampSelect', 'GameStart', 'InProgress', 'Reconnect']);
const CHAMP_SELECT_POLL_MS = 5000;
let liveRequest = 0;
let liveTimer = null;
let liveClockTimer = null;
let liveRunning = false;
let liveRerun = false;

export async function updateLivePanel() {
  const status = activeAccountStatus;
  const inLivePhase = status && status.signedIn && LIVE_PHASES.has(status.phase);
  clearTimeout(liveTimer);
  if (!inLivePhase) {
    liveRequest += 1;
    // Game over / dodge / sign-out seen by the poll: say so once, and reset
    // so the next champ select or game is announced again.
    if (lastLiveAnnouncement && lastLiveAnnouncement !== 'Live game ended') announceLive('Live game ended');
    hideLivePanel();
    return;
  }
  if (liveRunning) {
    // One at a time — but don't drop this call: run once more afterwards
    // (e.g. a dodge and re-queue while the old request was still out).
    liveRerun = true;
    return;
  }
  liveRunning = true;
  liveRerun = false;
  const request = ++liveRequest;
  let view;
  try {
    view = await window.api.getLiveGame();
  } catch (e) {
    view = { ok: false, state: 'error', error: e.message };
  } finally {
    liveRunning = false;
  }
  if (liveRerun) {
    liveRerun = false;
    return updateLivePanel();
  }
  if (request !== liveRequest) return; // left the game meanwhile
  renderLivePanel(view);
  // Picks change quickly in champ select — check more often than the 15s poll.
  if (view && view.state === 'champSelect') liveTimer = setTimeout(updateLivePanel, CHAMP_SELECT_POLL_MS);
}

function hideLivePanel() {
  el('livePanel').classList.add('hidden');
  clearInterval(liveClockTimer);
  liveClockTimer = null;
}

// `shownQueue` is the queue the panel's header says ranks are for; a player
// with no rank there falls back to Solo/Duo, which is then labelled.
function liveRankBlock(rank, shownQueue) {
  const box = node('div', 'live-rank');
  if (rank === undefined) {
    box.classList.add('unknown');
    box.appendChild(node('span', 'tier', '—'));
    return box;
  }
  if (!rank) {
    box.classList.add('unranked');
    box.appendChild(node('span', 'tier', 'Unranked'));
    return box;
  }
  const division = APEX_TIERS.includes(rank.tier) || !rank.rank ? '' : ` ${rank.rank}`;
  box.appendChild(node('span', 'tier', `${titleCase(rank.tier)}${division} · ${Number(rank.lp) || 0} LP`));
  const wins = Number(rank.wins) || 0;
  const losses = Number(rank.losses) || 0;
  const total = wins + losses;
  const fallback = rank.queue && shownQueue && rank.queue !== shownQueue ? ` · ${RANK_QUEUE_NAMES[rank.queue] || 'Solo/Duo'}` : '';
  if (total) box.appendChild(node('span', 'wr', `${Math.round((wins / total) * 100)}% · ${total} games${fallback}`));
  else if (fallback) box.appendChild(node('span', 'wr', fallback.replace(/^ · /, '')));
  return box;
}

function liveRow(p, { showSpells, rankQueue }) {
  const row = node('div', `live-row${p.isMe ? ' me' : ''}`);
  row.appendChild(icon(p.championIcon, 'champ', p.championName || ''));
  const spells = node('div', 'live-stack');
  const runes = node('div', 'live-stack');
  if (showSpells) {
    for (const sp of p.spells || []) spells.appendChild(icon(sp));
    for (const r of [p.keystone, p.secondaryTree]) {
      const img = icon(r && r.icon, null, r ? r.name : '');
      if (r) img.title = r.name;
      runes.appendChild(img);
    }
  }
  row.append(spells, runes);
  const name = node('div', 'live-name');
  name.appendChild(node('span', 'who', p.hidden ? 'Hidden (ranked champ select)' : (p.name || 'Player')));
  // In champ select (no spells shown yet) an empty pick reads "Picking…".
  const champ = p.championName || (showSpells ? '' : 'Picking…');
  name.appendChild(node('span', 'what', [champ, POSITION_NAMES[(p.position || '').toUpperCase()]].filter(Boolean).join(' · ')));
  row.appendChild(name);
  row.appendChild(p.hidden ? node('div', 'live-rank unknown') : liveRankBlock(p.rank, rankQueue));
  return row;
}

const RANK_QUEUE_NAMES = { solo: 'Solo/Duo', flex: 'Flex', fives: '5s' };

// What the screen-reader status line last said, so it only speaks when the
// live state actually changes (not on every poll or clock tick).
let lastLiveAnnouncement = '';
function announceLive(text) {
  if (text === lastLiveAnnouncement) return;
  lastLiveAnnouncement = text;
  el('liveAnnounce').textContent = text;
}

const LIVE_ANNOUNCEMENTS = {
  champSelect: 'Live game: champ select',
  starting: 'Live game: game starting',
  inGame: 'Live game: in game — players loaded',
  unsupported: 'Live game: not available for this mode',
  error: "Live game: couldn't load",
};

function renderLivePanel(view) {
  const panel = el('livePanel');
  const announceState = view && view.ok === false ? 'error' : view && view.state;
  if (announceState && announceState !== 'none') announceLive(LIVE_ANNOUNCEMENTS[announceState] || '');
  else if (lastLiveAnnouncement) announceLive('Live game ended');
  const title = el('liveTitle');
  const sub = el('liveSub');
  const body = el('liveBody');
  body.innerHTML = '';
  clearInterval(liveClockTimer);
  liveClockTimer = null;
  if (!view || view.state === 'none') {
    hideLivePanel();
    return;
  }
  panel.classList.remove('hidden');
  const note = (text) => body.appendChild(node('div', 'live-note', text));
  const queue = view.queueId != null ? queueName(view.queueId) : '';
  const ranksNote = view.rankQueue ? `Ranks: ${RANK_QUEUE_NAMES[view.rankQueue] || 'Solo/Duo'}` : '';

  if (view.state === 'error' || view.ok === false) {
    title.textContent = 'Live game';
    sub.textContent = '';
    note(`Couldn't load the live game: ${friendlyError(view.error)}`);
    return;
  }
  if (view.state === 'starting') {
    title.textContent = 'Game starting';
    sub.textContent = '';
    note('Players appear here once Riot\'s live game data is ready — usually within a minute.');
    return;
  }
  if (view.state === 'unsupported') {
    title.textContent = 'In game';
    sub.textContent = queue;
    note(view.queueId != null && view.queueId <= 0
      ? 'Riot has no live player details for this custom game or the Practice Tool.'
      : 'Live player details aren\'t available for Teamfight Tactics.');
    return;
  }
  if (view.state === 'champSelect') {
    title.textContent = 'Champ select';
    sub.textContent = [queue, ranksNote].filter(Boolean).join(' · ');
    const team = node('div', 'live-team');
    team.appendChild(node('span', 'live-team-title', 'Your team'));
    for (const p of view.myTeam || []) team.appendChild(liveRow(p, { showSpells: false, rankQueue: view.rankQueue }));
    body.appendChild(team);
    const enemy = node('div', 'live-team');
    enemy.appendChild(node('span', 'live-team-title', 'Enemy picks'));
    const picks = node('div', 'live-enemy-picks');
    for (const c of view.enemies || []) {
      const img = icon(c.championIcon, null, c.championName);
      img.title = c.championName;
      picks.appendChild(img);
    }
    if (!(view.enemies || []).length) enemy.appendChild(node('span', 'live-note', 'No enemy picks shown yet.'));
    enemy.appendChild(picks);
    body.appendChild(enemy);
    if ((view.myTeam || []).some((p) => p.hidden)) note('Riot hides teammates\' names in ranked champ select — everyone\'s rank shows once the game starts.');
    if (view.rankError) note(`Ranks unavailable: ${friendlyError(view.rankError)}`);
    return;
  }
  // In game.
  title.textContent = 'In game';
  const updateClock = () => {
    const elapsed = view.startedAt ? formatClock((Date.now() - view.startedAt) / 1000) : null;
    sub.textContent = [queue, elapsed, ranksNote].filter(Boolean).join(' · ');
  };
  updateClock();
  if (view.startedAt) liveClockTimer = setInterval(updateClock, 1000);
  for (const team of view.teams || []) {
    const col = node('div', 'live-team');
    col.appendChild(node('span', 'live-team-title', team.ally ? 'Your team' : 'Enemy team'));
    for (const p of team.players || []) col.appendChild(liveRow(p, { showSpells: true, rankQueue: view.rankQueue }));
    body.appendChild(col);
  }
  if (view.rankError) note(`Some ranks couldn't load: ${friendlyError(view.rankError)}`);
}
