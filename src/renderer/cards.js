// ---------------------------------------------------------------------------
// Account cards: builds one card per Account (head and actions, Decay
// warning, rank row, Today strip, Rank history, goal, last LP change,
// inventory, Loot, recent games, notes) plus drag-to-reorder and the notes
// drafts that survive a re-render.
//
// Interface: buildCard(account) -> element; captureNoteDrafts() /
// restoreNoteDrafts(drafts) around a rebuild of the card list.
// standingKey and sameInventory are exported for the Signed-in Account refresh;
// jumpToCard(accountId) scrolls to and focuses an Account's card.
// ---------------------------------------------------------------------------

import {
  accounts, regions, button, escapeHtml, titleCase, friendlyError, finiteOrNull, queueName,
  timeAgo, rankLabel, lpDeltaQueueName, APEX_TIERS, accountTags, tagChip, makeKeyboardClickable,
  cardsEl, sortBy, signedInAccountStatus, entryActions,
} from './shared.js';
import { copyAccountPassword, deleteAccount, refreshOne, signInAccount } from './accountActions.js';
import { render } from './accountList.js';
import { openCollectionModal } from './collection.js';
import { buildLootBlock } from './loot.js';
import { buildDecayWarning } from './decay.js';
import { isTagFiltered, toggleTagFilter } from './filters.js';
import { openGameModal } from './gameDetails.js';
import { todayBadge } from './today.js';
import { rankHistorySection } from './rankHistory.js';
import { showView, statsVisible } from './stats.js';

// Id of the card being dragged (see wireCardDragAndDrop), null otherwise.
let draggedAccountId = null;

// A textarea counts as a draft only if the user actually typed in it (its
// value differs from what it was rendered with — dataset.base, set in
// buildNotes). If the saved notes changed elsewhere since then (Edit dialog,
// backup restore), the saved version wins: comparing against the reloaded
// notes instead would put the old text back and a later "Save notes" would
// overwrite the newer notes with it.
export function captureNoteDrafts() {
  const drafts = [];
  for (const textarea of cardsEl.querySelectorAll('.notes-block textarea')) {
    const card = textarea.closest('[data-id]');
    if (!card) continue;
    const account = accounts.find((a) => a.id === card.dataset.id);
    const base = textarea.dataset.base || '';
    const changedElsewhere = !account || (account.notes || '') !== base;
    const typed = textarea.value !== base;
    const focused = document.activeElement === textarea;
    const keepValue = typed && !changedElsewhere;
    if (keepValue || focused) {
      drafts.push({
        id: card.dataset.id,
        value: keepValue ? textarea.value : null,
        focused,
        start: textarea.selectionStart,
        end: textarea.selectionEnd,
      });
    }
  }
  return drafts;
}

export function restoreNoteDrafts(drafts) {
  for (const d of drafts) {
    const card = cardsEl.querySelector(`[data-id="${CSS.escape(d.id)}"]`);
    const textarea = card && card.querySelector('.notes-block textarea');
    if (!textarea) continue;
    if (d.value !== null) textarea.value = d.value;
    if (d.focused) {
      textarea.focus();
      try { textarea.setSelectionRange(d.start, d.end); } catch (e) { /* not a text field */ }
    }
  }
}

// Drop target is the whole card (not just the handle) so you can drop
// anywhere on the card you're dragging onto.
function wireCardDragAndDrop(card, accountId) {
  card.addEventListener('dragover', (e) => {
    if (!draggedAccountId || draggedAccountId === accountId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    card.classList.add('drag-over');
  });
  card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
  card.addEventListener('drop', (e) => {
    e.preventDefault();
    card.classList.remove('drag-over');
    if (!draggedAccountId || draggedAccountId === accountId) return;
    reorderAccounts(draggedAccountId, accountId);
  });
}

// The star flips at once; if the main process refuses the edit it flips
// back, so the card always matches what was stored.
async function toggleFavorite(account) {
  account.favorite = !account.favorite;
  const result = await window.api.updateAccount(account.id, { favorite: account.favorite });
  if (!result || !result.ok) {
    account.favorite = !account.favorite;
    alert(friendlyError(result && result.error));
  }
  render();
}

async function reorderAccounts(draggedId, targetId) {
  const fromIdx = accounts.findIndex((a) => a.id === draggedId);
  if (fromIdx === -1) return;
  const [moved] = accounts.splice(fromIdx, 1);

  const toIdx = accounts.findIndex((a) => a.id === targetId);
  accounts.splice(toIdx === -1 ? fromIdx : toIdx, 0, moved);
  render();

  await window.api.reorderAccounts(accounts.map((a) => a.id));
}

export function buildCard(account) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.id = account.id;
  wireCardDragAndDrop(card, account.id);

  const data = account.cache;

  // ---- Head: profile icon, Account Type, IGN, actions ----
  const head = document.createElement('div');
  head.className = 'card-head';

  // Dragging only makes sense in manual order — with a rank/Account Type sort
  // active, render() would just re-sort the drop right back where it was,
  // which looks like the drag silently failed rather than explaining why.
  const manualOrder = sortBy === '';
  const dragHandle = document.createElement('span');
  dragHandle.className = manualOrder ? 'drag-handle' : 'drag-handle drag-handle-disabled';
  dragHandle.textContent = '⠿';
  dragHandle.title = manualOrder ? 'Drag to reorder' : 'Switch to "Manual order" to drag-reorder';
  dragHandle.draggable = manualOrder;
  dragHandle.addEventListener('dragstart', (e) => {
    draggedAccountId = account.id;
    card.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', account.id);
  });
  dragHandle.addEventListener('dragend', () => {
    card.classList.remove('dragging');
    draggedAccountId = null;
  });
  head.appendChild(dragHandle);

  const favBtn = document.createElement('button');
  favBtn.className = 'fav-btn';
  favBtn.textContent = account.favorite ? '⭐' : '☆';
  favBtn.title = account.favorite ? 'Unfavorite' : 'Favorite (pins to the top)';
  favBtn.setAttribute('aria-label', favBtn.title);
  favBtn.setAttribute('aria-pressed', String(Boolean(account.favorite)));
  favBtn.addEventListener('click', () => toggleFavorite(account));
  head.appendChild(favBtn);

  if (account.favorite) card.classList.add('favorite');

  const icon = document.createElement('img');
  icon.className = 'profile-icon';
  icon.alt = '';
  if (data && data.profileIcon) icon.src = data.profileIcon;
  head.appendChild(icon);

  const identity = document.createElement('div');
  identity.className = 'card-identity';
  identity.innerHTML = `
    ${account.accountType ? `<span class="card-label">${escapeHtml(account.accountType)}</span><br>` : ''}
    <div class="card-ign" title="Click to copy Riot ID">${ignHtml(account, data)}</div>
    <div class="card-sub">${subLine(account, data)}</div>
    ${metaLine(account)}
  `;
  const tags = accountTags(account);
  if (tags.length) {
    // Clicking a tag filters the list to it (click again to clear).
    const tagRow = document.createElement('div');
    tagRow.className = 'card-tags';
    for (const tag of tags) {
      const chip = tagChip(tag, { pressed: isTagFiltered(tag), onClick: () => toggleTagFilter(tag) });
      chip.title = isTagFiltered(tag) ? `Stop filtering by "${tag}"` : `Show only accounts tagged "${tag}"`;
      tagRow.appendChild(chip);
    }
    identity.appendChild(tagRow);
  }
  const ignEl = identity.querySelector('.card-ign');
  ignEl.addEventListener('click', () => copyRiotId(account, data, ignEl));
  makeKeyboardClickable(ignEl, 'Copy Riot ID');
  head.appendChild(identity);

  const headActions = document.createElement('div');
  headActions.className = 'card-head-actions';
  const opggBtn = button('📊', 'btn btn-ghost btn-small', () => openOpgg(account, data));
  opggBtn.title = 'Open on op.gg';
  const signInBtn = button('🔑', 'btn btn-ghost btn-small', (e) => signInAccount(account.id, e.currentTarget));
  signInBtn.title = 'Copy login username & launch Riot Client';
  const refreshBtn = button('↻', 'btn btn-ghost btn-small', () => refreshOne(account.id));
  refreshBtn.title = 'Refresh this account';
  const editBtn = button('✎', 'btn btn-ghost btn-small', () => entryActions.openAccountModal(account.id));
  editBtn.title = 'Edit';
  const delBtn = button('🗑', 'btn btn-danger btn-small', () => deleteAccount(account.id));
  delBtn.title = 'Delete';
  // The visible labels are emoji/symbols — give each a real accessible name.
  for (const b of [opggBtn, signInBtn, refreshBtn, editBtn, delBtn]) b.setAttribute('aria-label', b.title);
  headActions.append(opggBtn, signInBtn);
  // Only shown once a password's actually saved for this account — nothing
  // to copy otherwise. Paste username (🔑 above), tab to the password
  // field, click this.
  if (account.hasPassword) {
    const pwBtn = button('🔒', 'btn btn-ghost btn-small', (e) => copyAccountPassword(account.id, e.currentTarget));
    pwBtn.title = 'Copy saved password';
    pwBtn.setAttribute('aria-label', pwBtn.title);
    headActions.appendChild(pwBtn);
  }
  headActions.append(refreshBtn, editBtn, delBtn);
  head.appendChild(headActions);

  card.appendChild(head);

  // ---- Suspension / chat restriction warning ----
  const standingWarning = buildStandingWarning(account);
  if (standingWarning) {
    card.appendChild(standingWarning);
    if (activeRestrictions(account).some((r) => r.kind === 'permaban' || r.kind === 'suspension')) {
      card.classList.add('card-suspended');
    }
  }

  // ---- Decay warning (Diamond+ Solo/Duo) ----
  const decayWarning = buildDecayWarning(account);
  if (decayWarning) card.appendChild(decayWarning);

  // ---- Body: either error, loading, or the data ----
  // A missing/expired key already gets one unmissable banner at the top of
  // the app (#keyWarning) — repeating the same sentence on every single
  // card just to say the same thing N times adds noise, not information.
  // Every other error is still genuinely per-account, so those stay.
  const isKeyError = account._error === 'EXPIRED_KEY' || account._error === 'NO_KEY';
  if (account._error && !isKeyError) {
    const errEl = document.createElement('div');
    errEl.className = 'card-error';
    errEl.textContent = friendlyError(account._error);
    card.appendChild(errEl);
  } else if (account._loading && !data) {
    const l = document.createElement('div');
    l.className = 'card-loading';
    l.textContent = 'Loading…';
    card.appendChild(l);
  }

  if (data) {
    card.appendChild(buildRankRow(data));
    card.appendChild(todayBadge(account));
    card.appendChild(rankHistorySection(account));
    const goalBlock = buildGoalBlock(account);
    if (goalBlock) card.appendChild(goalBlock);
    const lpBlock = buildLastLpBlock(account);
    if (lpBlock) card.appendChild(lpBlock);
    card.appendChild(buildGames(data, account));
  }

  const invBlock = buildInventoryBlock(account);
  if (invBlock) card.appendChild(invBlock);
  const lootBlock = buildLootBlock(account);
  if (lootBlock) card.appendChild(lootBlock);

  // ---- Notes (always available) ----
  card.appendChild(buildNotes(account));

  return card;
}

function ignHtml(account, data) {
  if (data && data.ign) {
    return `${escapeHtml(data.gameName)}<span class="tag">#${escapeHtml(data.tagLine)}</span>`;
  }
  // Before first successful fetch, show what the user typed.
  const parts = (account.riotId || '').split('#');
  if (parts.length === 2) {
    return `${escapeHtml(parts[0])}<span class="tag">#${escapeHtml(parts[1])}</span>`;
  }
  return escapeHtml(account.riotId || 'Unknown');
}

// Prefers the normalized name/tag from the last successful fetch; falls back
// to whatever was typed in if the account hasn't been refreshed yet.
function resolveRiotId(account, data) {
  let gameName = data && data.gameName;
  let tagLine = data && data.tagLine;
  if (!gameName || !tagLine) {
    const parts = (account.riotId || '').split('#');
    if (parts.length === 2) [gameName, tagLine] = parts;
  }
  if (!gameName || !tagLine) return null;
  return { gameName, tagLine };
}

// op.gg's region slugs match our own region keys (oce, na, euw, kr, ...).
function opggUrl(account, data) {
  const riotId = resolveRiotId(account, data);
  if (!riotId || !account.region) return null;
  return `https://www.op.gg/summoners/${account.region}/${encodeURIComponent(riotId.gameName)}-${encodeURIComponent(riotId.tagLine)}`;
}

function openOpgg(account, data) {
  const url = opggUrl(account, data);
  if (!url) {
    alert('Add a valid Riot ID (GameName#TAG) first.');
    return;
  }
  window.api.openExternal(url);
}

async function copyRiotId(account, data, el) {
  const riotId = resolveRiotId(account, data);
  if (!riotId) {
    alert('Add a valid Riot ID (GameName#TAG) first.');
    return;
  }
  await window.api.copyToClipboard(`${riotId.gameName}#${riotId.tagLine}`);
  if (el) {
    el.classList.add('copied');
    setTimeout(() => el.classList.remove('copied'), 800);
  }
}

// Returns HTML (it's interpolated into the card's innerHTML), so the stored
// region — which an imported backup could have set to anything — is escaped.
function subLine(account, data) {
  const region = escapeHtml((regions[account.region] && regions[account.region].label) || account.region || '');
  const honor = honorChipHtml(account);
  if (data && data.summonerLevel) {
    return `Level ${escapeHtml(String(data.summonerLevel))} · ${region}${honor}`;
  }
  return `${region}${honor}`;
}

// ---- Account standing (honor + penalties) ----
// Only knowable from the local client (see getAccountStanding in
// lib/leagueClient/standing.js), so it reflects the last time this account was
// signed in on this PC.

export function standingKey(s) {
  if (!s) return null;
  return [s.honorLevel, s.honorCheckpoint, s.rewardsLocked, s.restrictions || []];
}

function honorChipHtml(account) {
  const s = account.standing;
  const level = s && Number.isFinite(s.honorLevel) ? s.honorLevel : null;
  if (level == null) return '';
  const bits = [`Honor level ${level}`];
  if (Number.isFinite(s.honorCheckpoint) && s.honorCheckpoint >= 0) bits.push(`checkpoint ${s.honorCheckpoint}`);
  if (s.rewardsLocked) bits.push('rewards locked');
  if (s.fetchedAt) bits.push(`as of ${new Date(s.fetchedAt).toLocaleString()}`);
  const cls = `honor-chip honor-${Math.max(0, Math.min(5, Math.round(level)))}${s.rewardsLocked ? ' honor-locked' : ''}`;
  // The " · " sits inside the no-wrap span, so if the line wraps the separator
  // moves down with the chip instead of dangling at the end of the line above.
  return `<span class="${cls}" title="${escapeHtml(bits.join(' · '))}"> · 🎖 Honor ${escapeHtml(String(level))}${s.rewardsLocked ? ' 🔒' : ''}</span>`;
}

// Stored restrictions minus any whose end time has already passed — the
// warning disappears on its own when a ban runs out, even with the client closed.
function activeRestrictions(account) {
  const list = account.standing && Array.isArray(account.standing.restrictions) ? account.standing.restrictions : [];
  const now = Date.now();
  return list.filter((r) => r && !(Number.isFinite(r.expiresAt) && r.expiresAt <= now));
}

function formatTimeLeft(ms) {
  const mins = Math.max(1, Math.round(ms / 60000));
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return m ? `${hours}h ${m}m` : `${hours}h`;
  return `${m}m`;
}

function restrictionText(r) {
  const type = String(r.type || '').toUpperCase();
  const label = (r.kind === 'chat' && /VOICE/.test(type) ? 'Voice chat muted' : null) || {
    permaban: 'Permanently banned',
    suspension: 'Suspended',
    chat: 'Chat restricted',
    queue: 'Queue restricted',
  }[r.kind] || `Restricted (${r.type || 'unknown'})`;
  if (r.kind === 'permaban') return label;
  const parts = [];
  if (Number.isFinite(r.expiresAt)) {
    const until = new Date(r.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    parts.push(`until ${until} (${formatTimeLeft(r.expiresAt - Date.now())} left)`);
  }
  if (Number.isFinite(r.gamesRemaining) && r.gamesRemaining > 0) {
    parts.push(`${r.gamesRemaining} game${r.gamesRemaining === 1 ? '' : 's'} left`);
  }
  return parts.length ? `${label} ${parts.join(' · ')}` : label;
}

function buildStandingWarning(account) {
  const list = activeRestrictions(account);
  if (!list.length) return null;
  const order = { permaban: 0, suspension: 1, queue: 2, chat: 3, other: 4 };
  list.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
  const severe = list[0].kind === 'permaban' || list[0].kind === 'suspension';
  const block = document.createElement('div');
  block.className = `standing-warning ${severe ? 'standing-severe' : 'standing-mild'}`;
  block.setAttribute('role', 'status');
  for (const r of list) {
    const line = document.createElement('div');
    line.className = 'standing-line';
    const icon = r.kind === 'chat' ? (/VOICE/i.test(r.type || '') ? '🔇' : '💬') :(r.kind === 'permaban' || r.kind === 'suspension') ? '⛔' : '⚠️';
    line.textContent = `${icon} ${restrictionText(r)}`;
    const tip = [r.type, r.reason].filter(Boolean).join(' — ');
    if (tip) line.title = tip;
    block.appendChild(line);
  }
  const s = account.standing;
  if (s && s.fetchedAt) block.title = `Last checked ${new Date(s.fetchedAt).toLocaleString()} (when this account was signed in on this PC)`;
  return block;
}

function metaLine(account) {
  const parts = [];
  if (account.loginUsername) parts.push(`Login: ${escapeHtml(account.loginUsername)}`);
  if (account.email) parts.push(`Email: ${escapeHtml(account.email)}`);
  if (!parts.length) return '';
  return `<div class="card-meta">${parts.join(' · ')}</div>`;
}

function buildRankRow(data) {
  const row = document.createElement('div');
  row.className = 'rank-row';
  row.appendChild(rankBadge('Solo/Duo', data.solo));
  row.appendChild(rankBadge('Flex', data.flex));
  row.appendChild(rankBadge('5s', data.fives));
  return row;
}

function buildGoalBlock(account) {
  if (!account.goal) return null;
  const progress = account.goalProgress || { lpToGo: null, reached: false };
  const label = `${titleCase(account.goal.tier)}${account.goal.rank ? ' ' + account.goal.rank : ''}`;

  let status;
  if (progress.reached) {
    status = 'Reached!';
  } else if (finiteOrNull(progress.lpToGo) != null) {
    status = `${progress.lpToGo.toLocaleString()} LP to go`;
  } else {
    status = 'Unranked';
  }

  const block = document.createElement('div');
  block.className = `goal-block${progress.reached ? ' reached' : ''}`;
  block.title = 'How much LP stands between your current rank and this goal (~100 LP per division) — recalculated fresh from your current rank every refresh, not from wherever you were when you set it.';
  block.innerHTML = `
    <div class="goal-label">
      <span class="goal-name">🎯 Goal: ${escapeHtml(label)}</span>
      <span class="goal-status">${status}</span>
    </div>
  `;
  return block;
}

// Real per-game LP change for this account's most recent ranked (Solo/Duo,
// Flex or 5s) game, sourced from the LCU (see computeRankedLpDelta in
// lib/leagueClient/gameflow.js) — only populated while this PC was signed into
// this account for that game's EndOfGame transition, so most cards won't
// have one.
function buildLastLpBlock(account) {
  const delta = account.lastLpDelta;
  if (!delta) return null;

  const block = document.createElement('div');
  const prefix = `Last ${lpDeltaQueueName(delta)} game:`;
  let text;
  let cls = 'last-lp';
  // A malformed record (old or restored) must never throw — that would take
  // down render() and with it every card. Anything unreadable is skipped.
  const lpChange = finiteOrNull(delta.lpChange);
  if (delta.remake) {
    text = `${prefix} remake, no LP change`;
  } else if (delta.promoted && delta.post) {
    text = `${prefix} Promoted to ${rankLabel(delta.post)}!`;
    cls += ' win';
  } else if (delta.demoted && delta.post) {
    text = `${prefix} Demoted to ${rankLabel(delta.post)}`;
    cls += ' loss';
  } else if (lpChange != null) {
    const sign = lpChange > 0 ? '+' : '';
    text = `${prefix} ${sign}${lpChange} LP`;
    cls += lpChange > 0 ? ' win' : lpChange < 0 ? ' loss' : '';
  } else {
    return null;
  }
  block.className = cls;
  block.textContent = `${text} · ${timeAgo(delta.capturedAt)}`;
  return block;
}

function inventoryCount(inv) {
  return {
    be: inv && inv.blueEssence,
    rp: inv && inv.riotPoints,
    champs: inv && inv.championsOwned,
    champsTotal: inv && inv.championsTotal,
    skins: inv && inv.ownedSkins ? inv.ownedSkins.length : 0,
  };
}

export function sameInventory(a, b) {
  if (!a || !b) return a === b;
  return JSON.stringify(inventoryCount(a)) === JSON.stringify(inventoryCount(b));
}

function invItem(tag, value, tagClass) {
  const span = document.createElement('span');
  span.className = 'inv-item';
  span.innerHTML = `<span class="inv-tag${tagClass ? ' ' + tagClass : ''}">${tag}</span>${escapeHtml(String(value))}`;
  return span;
}

// Blue Essence, Riot Points, champions owned, and skins owned. Riot's public
// API exposes none of this — it can only be read from the League Client, and
// only for whichever account is signed in on this PC. It's captured while that
// account is active and persisted onto the card, so the last-known values keep
// showing after the client closes (the tooltip says how long ago). The Champs
// and Skins chips open a searchable picture grid of what the account owns.
function buildInventoryBlock(account) {
  const inv = account.inventory;

  const block = document.createElement('div');
  block.className = 'inventory-row';

  if (inv) {
    if (inv.blueEssence != null) block.appendChild(invItem('BE', inv.blueEssence.toLocaleString(), 'be'));
    if (inv.riotPoints != null) block.appendChild(invItem('RP', inv.riotPoints.toLocaleString(), 'rp'));

    if (inv.championsOwned != null) {
      const total = inv.championsTotal ? `/${inv.championsTotal}` : '';
      const item = invItem('Champs', `${inv.championsOwned}${total}`);
      if (inv.ownedChampionIds && inv.ownedChampionIds.length) {
        item.classList.add('inv-clickable');
        item.title = 'Show owned champions';
        item.addEventListener('click', () => openCollectionModal(account, 'champions'));
        makeKeyboardClickable(item, item.title);
      }
      block.appendChild(item);
    }

    if (inv.ownedSkins && inv.ownedSkins.length) {
      const item = invItem('Skins', inv.ownedSkins.length);
      item.classList.add('inv-clickable');
      item.title = 'Show owned skins';
      item.addEventListener('click', () => openCollectionModal(account, 'skins'));
      makeKeyboardClickable(item, item.title);
      block.appendChild(item);
    }
  }

  // Nothing captured yet (or only a partial capture) — tell the user this one
  // still needs a one-time sign-in on this PC. Champs is the gate: it's the
  // slowest LCU endpoint to warm up and the one people care about here.
  const hasChamps = inv && inv.championsOwned != null && inv.ownedChampionIds && inv.ownedChampionIds.length;
  if (!hasChamps) {
    const hint = document.createElement('span');
    hint.className = 'inv-item inv-uncaptured';
    hint.textContent = '◌ Sign in on this PC to capture champs / skins / BE';
    block.appendChild(hint);
  } else if (inv.blueEssence == null && signedInAccountStatus && signedInAccountStatus.matchedAccountId === account.id) {
    // Champs are in but the wallet hasn't come up yet — it lags the champion
    // list by a poll or three after signing in. Don't move on to the next
    // account just yet.
    const hint = document.createElement('span');
    hint.className = 'inv-item inv-uncaptured';
    hint.textContent = '◌ reading BE / RP…';
    block.appendChild(hint);
  }

  block.title = inv
    ? `Read from the League Client while signed in to this account · updated ${timeAgo(inv.fetchedAt)}`
    : 'Sign into this account in the League Client on this PC and it fills in automatically';
  return block;
}

// Master and above have no divisions (Riot still reports them as "I") —
// APEX_TIERS is declared with the goal-form helpers further down.
function rankBadge(queueLabel, rank) {
  const badge = document.createElement('div');
  const tier = rank ? rank.tier : 'UNRANKED';
  badge.className = `rank-badge tier-${tier}`;
  if (rank) {
    // Riot-supplied values — escaped like everything else that goes into
    // innerHTML, even though they're normally just tier names and numbers.
    const wins = Number(rank.wins) || 0;
    const losses = Number(rank.losses) || 0;
    const total = wins + losses;
    const wr = total ? Math.round((wins / total) * 100) : 0;
    const division = APEX_TIERS.includes(rank.tier) || !rank.rank ? '' : ' ' + rank.rank;
    badge.innerHTML = `
      <span class="queue">${escapeHtml(queueLabel)}</span>
      <span class="tier">${escapeHtml(titleCase(rank.tier) + division)} · ${Number(rank.lp) || 0} LP</span>
      <span class="wl">${wins}W ${losses}L · ${wr}% WR</span>
    `;
  } else {
    badge.innerHTML = `
      <span class="queue">${queueLabel}</span>
      <span class="tier">Unranked</span>
      <span class="wl">&nbsp;</span>
    `;
  }
  return badge;
}

function buildGames(data, account) {
  const block = document.createElement('div');
  block.className = 'games-block';
  block.innerHTML = `
    <div class="section-title">Last 5 games</div>
  `;

  if (!data.games || data.games.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'games-empty';
    empty.textContent = 'No recent games found.';
    block.appendChild(empty);
    return block;
  }

  const row = document.createElement('div');
  row.className = 'games-row';
  for (const g of data.games) {
    const isSolo = g.queueId === 420;
    // Solo/Duo, Flex and learned 5s games all count toward a Today tab —
    // only games from other queues are dimmed.
    const tracked = isSolo || g.queueId === 440 || queueName(g.queueId) === 'Ranked 5s';
    const queueLabel = queueName(g.queueId);
    const resultLabel = g.remake ? 'Remake' : g.win ? 'Win' : 'Loss';

    // A button: click (or Enter/Space) opens the full game details.
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = g.remake ? 'game remake' : `game ${g.win ? 'win' : 'loss'}${tracked ? '' : ' other-queue'}`;
    cell.setAttribute('aria-label', `${g.championName}, ${queueLabel}, ${resultLabel}, ${g.kills}/${g.deaths}/${g.assists} — show game details`);
    cell.addEventListener('click', () => openGameModal(account, g));
    cell.title = `${g.championName} · ${queueLabel} · ${resultLabel}${g.remake ? ' (excluded from ranked W/L)' : ''} · ${g.kills}/${g.deaths}/${g.assists}`;

    const img = document.createElement('img');
    img.src = g.championIcon;
    img.alt = g.championName;
    cell.appendChild(img);

    if (g.remake) {
      const badge = document.createElement('div');
      badge.className = 'queue-badge';
      badge.textContent = 'RMK';
      cell.appendChild(badge);
    } else if (!isSolo) {
      const badge = document.createElement('div');
      badge.className = 'queue-badge';
      badge.textContent = queueLabel === 'Other queue' ? '?' : queueLabel.replace('Ranked ', '').slice(0, 4);
      cell.appendChild(badge);
    }
    const kda = document.createElement('div');
    kda.className = 'kda';
    kda.textContent = `${g.kills}/${g.deaths}/${g.assists}`;
    cell.appendChild(kda);
    row.appendChild(cell);
  }
  block.appendChild(row);
  return block;
}

function buildNotes(account) {
  const block = document.createElement('div');
  block.className = 'notes-block';
  block.innerHTML = `<div class="section-title">Notes</div>`;

  const textarea = document.createElement('textarea');
  textarea.value = account.notes || '';
  textarea.dataset.base = textarea.value; // what "unchanged" means — see captureNoteDrafts
  textarea.placeholder = 'Add notes about this account…';
  block.appendChild(textarea);

  const row = document.createElement('div');
  row.className = 'notes-row';
  const saved = document.createElement('span');
  saved.className = 'notes-saved';
  saved.textContent = '✓ Saved';
  const saveBtn = button('Save notes', 'btn btn-ghost btn-small', async () => {
    const previous = { notes: account.notes, base: textarea.dataset.base };
    const notes = textarea.value;
    account.notes = notes;
    textarea.dataset.base = notes; // now the saved version — see captureNoteDrafts
    const result = await window.api.updateAccount(account.id, { notes });
    if (!result || !result.ok) {
      // Not stored: put the saved version back so the typed text stays a
      // draft (see captureNoteDrafts), and say why instead of "✓ Saved".
      account.notes = previous.notes;
      textarea.dataset.base = previous.base;
      alert(friendlyError(result && result.error));
      return;
    }
    saved.classList.add('show');
    setTimeout(() => saved.classList.remove('show'), 1500);
  });
  row.append(saved, saveBtn);
  block.appendChild(row);
  return block;
}

export function jumpToCard(accountId) {
  const card = cardsEl.querySelector(`[data-id="${CSS.escape(String(accountId))}"]`);
  if (!card) return;
  if (statsVisible()) showView('accounts'); // the card lives on the Accounts view
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (card.getAttribute('tabindex') == null) card.setAttribute('tabindex', '-1');
  card.focus({ preventScroll: true });
  card.classList.add('jump-highlight');
  setTimeout(() => card.classList.remove('jump-highlight'), 1500);
}
