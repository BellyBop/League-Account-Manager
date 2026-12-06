// ---------------------------------------------------------------------------
// Renderer entry: builds the account cards and wires up the modals.
// All privileged work (file IO, Riot API) goes through window.api (preload).
// Loaded as <script type="module">; feature modules live in ./renderer/ and
// shared state/helpers in ./renderer/shared.js.
// ---------------------------------------------------------------------------

import {
  el, accounts, settings, regions, setAccounts, setSettings, setRegions,
  button, escapeHtml, titleCase, finiteOrNull, friendlyError,
} from './renderer/shared.js';
import {
  buildCard, captureNoteDrafts, restoreNoteDrafts, standingKey, sameInventory,
} from './renderer/cards.js';
import { trayTodayText } from './renderer/today.js';
import {
  setSearchText, activeFilterCount, matchesFilters, allTagsInUse,
  buildFilterTagRow, setupFilterPanel,
} from './renderer/filters.js';
import { openFindModal, renderFindResults } from './renderer/find.js';
import {
  applyAppearance, setupAppearance, openSettings, closeSettings, toggleCloudBackupEnabled,
  toggleLocalIncludePasswords, toggleCloudIncludePasswords, saveSettings,
} from './renderer/settings.js';
import { setGameView, closeGameModal } from './renderer/gameDetails.js';
import { updateLivePanel } from './renderer/liveGame.js';

export const cardsEl = el('cards');
const emptyStateEl = el('emptyState');
const noMatchesEl = el('noMatches');
const keyWarningEl = el('keyWarning');

let editingId = null; // null => adding a new account
let mastery = null;
// Tags being edited in the account modal (see setupTagEditor).
let modalTags = [];
export let sortBy = ''; // '' = manual/drag order; see compareBySort below
export let activeAccountStatus = null;
export let appVersion = '';

// Data Dragon champion list (numeric id -> { key, name }), for labelling an
// account's owned-champion / owned-skin ID lists. Pictures come from Community
// Dragon by numeric id and don't need this.
export let championById = new Map();
let collectionState = null; // { kind, ign, items } for the owned-collection modal

const ACTIVE_ACCOUNT_POLL_MS = 15000;

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
async function init() {
  setRegions(await window.api.getRegions());
  setSettings(await window.api.getSettings());
  // If the account list can't be read at all (e.g. the file is locked by
  // another program and couldn't be set aside — see getAccounts in
  // lib/store.js), say so and keep the rest of the app working, rather than
  // leaving a blank window that ignores every click.
  try {
    setAccounts(await window.api.getAccounts());
  } catch (e) {
    setAccounts([]);
    el('loadError').classList.remove('hidden');
  }
  mastery = await window.api.getMastery();
  appVersion = await window.api.getAppVersion();
  await loadChampionCatalog();

  populateRegionSelect(el('fieldRegion'));
  populateRegionSelect(el('fieldDefaultRegion'));

  wireEvents();
  applyAppearance();
  applyDensity();
  applyZoomLevel(settings.zoomLevel || 0);
  render();
  renderMastery();

  // A key already sitting in settings from a previous launch never goes
  // through saveSettings()'s validate-and-clear-the-banner step — without
  // this, the banner would wait on a full account refresh (slow, and can
  // fail for reasons unrelated to the key) before confirming a key that's
  // actually fine. One cheap call up front settles it immediately. Not
  // awaited so it doesn't delay showing cached cards.
  if (!keyFormatInvalid()) {
    window.api.validateApiKey().then((check) => {
      if (check.ok) {
        keyKnownGood = true;
        render();
      }
    });
  }

  refreshAll(); // pull fresh data on launch (uses cache instantly, then updates)

  // Local-only and cheap (no Riot API involved), so this can poll far more
  // often than the account cards do — it's just asking the League Client
  // running on this PC who's currently signed in.
  refreshActiveAccount();
  setInterval(() => refreshActiveAccount(), ACTIVE_ACCOUNT_POLL_MS);
  scheduleMidnightRefresh();

  // Auto-update: the main process pushes status as it checks / downloads a new
  // release; show a banner once one's ready to install.
  window.api.onUpdateStatus(applyUpdateStatus);
  applyUpdateStatus(await window.api.getUpdateStatus());
}

function applyUpdateStatus(state) {
  const banner = el('updateBanner');
  const text = el('updateBannerText');
  const restartBtn = el('updateRestartBtn');
  if (!state || state.status === 'idle' || state.status === 'checking' || state.status === 'error') {
    banner.classList.add('hidden');
    return;
  }
  if (state.status === 'downloading') {
    banner.classList.remove('hidden');
    restartBtn.classList.add('hidden');
    text.textContent = `Downloading update${state.version ? ` ${state.version}` : ''}…${state.percent ? ` ${state.percent}%` : ''}`;
    return;
  }
  if (state.status === 'ready') {
    banner.classList.remove('hidden');
    restartBtn.classList.remove('hidden');
    text.textContent = `Update ${state.version || ''} ready — restart to apply.`;
  }
}

function applyDensity() {
  document.body.classList.toggle('compact', !!settings.compactView);
  const btn = el('densityToggleBtn');
  btn.textContent = settings.compactView ? '▭ Wide view' : '▦ Compact view';
  btn.title = settings.compactView ? 'Switch to the wide layout' : 'Switch to a denser layout';
}

async function toggleDensity() {
  setSettings(await window.api.saveSettings({ compactView: !settings.compactView }));
  applyDensity();
}

// ---------------------------------------------------------------------------
// Zoom (Ctrl +/-/0, Ctrl+scroll) — matches the browser convention users
// already know. webFrame's zoom is per-renderer-frame and applies instantly;
// the level is persisted to settings so it's remembered next launch, but that
// write is debounced since a scroll-to-zoom gesture can fire many wheel
// events in a row and there's no need to hit disk for every single one.
// ---------------------------------------------------------------------------
const ZOOM_STEP = 0.5;
const ZOOM_MIN = -6;
const ZOOM_MAX = 8;
const ZOOM_SAVE_DEBOUNCE_MS = 500;
let zoomSaveTimer = null;

function applyZoomLevel(level) {
  const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, level));
  window.api.setZoomLevel(clamped);

  clearTimeout(zoomSaveTimer);
  zoomSaveTimer = setTimeout(async () => {
    setSettings(await window.api.saveSettings({ zoomLevel: clamped }));
  }, ZOOM_SAVE_DEBOUNCE_MS);

  return clamped;
}

function adjustZoom(delta) {
  applyZoomLevel(window.api.getZoomLevel() + delta);
}

function populateRegionSelect(select) {
  select.innerHTML = '';
  for (const [key, r] of Object.entries(regions)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = r.label;
    select.appendChild(opt);
  }
}

// Format-only check: can we tell client-side, without ever calling Riot,
// that this key is unusable? Used to decide whether a refresh should even
// attempt a network call.
function keyFormatInvalid() {
  return !settings.apiKeySet || !settings.apiKeyFormatOk;
}

// Set true the moment any Riot call succeeds (a per-account refresh, or the
// validate probe after pasting a key) and false when one comes back 401/403.
// A Riot dev-key 401/403 is always key-wide, so one success is enough to treat
// the key as live and drop the banner, even while stale per-account "expired"
// errors from the previous key linger (they'd otherwise keep the banner up
// forever). It can go stale if the key expires mid-session with no refresh
// after — same as before this flag existed; the next manual refresh corrects it.
let keyKnownGood = false;
export function setKeyKnownGood(value) { keyKnownGood = value; }

// Broader check driving the top banner: also treats the key as invalid once
// any account's refresh has actually hit a 401/403, since a dev key still
// starts with "RGAPI-" right up until (and after) it expires ~24h in — the
// string shape alone can't tell a live key from a dead one. Must NOT be used
// to gate whether refreshOne attempts a fetch: that stale _error can only be
// cleared by a fetch actually succeeding, so gating on it here would deadlock
// every account against ever retrying once one of them has expired once.
function keyLooksMissing() {
  if (keyFormatInvalid()) return true;
  if (keyKnownGood) return false;
  return accounts.some((a) => a._error === 'EXPIRED_KEY');
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
// Same tier/division ladder as lib/rank.js's rankValue (duplicated here
// rather than IPC'd over — it's small, pure, and only ever needed
// client-side for sorting the already-loaded card list).
const RANK_SORT_TIER_ORDER = [
  'IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD',
  'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER',
];
const RANK_SORT_DIVISION_ORDER = { IV: 0, III: 1, II: 2, I: 3 };

// Unranked (or a still-loading account with no cache yet) sorts as lower
// than Iron IV, so "Rank: High to Low" doesn't scatter them through the
// middle of the list.
function rankSortValue(account, key = 'solo') {
  const rank = account.cache && account.cache[key];
  if (!rank) return -1;
  const tierIdx = RANK_SORT_TIER_ORDER.indexOf(rank.tier);
  if (tierIdx === -1) return -1;
  if (tierIdx >= RANK_SORT_TIER_ORDER.indexOf('MASTER')) return tierIdx * 400 + rank.lp;
  return tierIdx * 400 + (RANK_SORT_DIVISION_ORDER[rank.rank] || 0) * 100 + rank.lp;
}

function compareBySort(a, b) {
  switch (sortBy) {
    case 'rank-desc': return rankSortValue(b) - rankSortValue(a);
    case 'rank-asc': return rankSortValue(a) - rankSortValue(b);
    case 'flex-desc': return rankSortValue(b, 'flex') - rankSortValue(a, 'flex');
    case 'flex-asc': return rankSortValue(a, 'flex') - rankSortValue(b, 'flex');
    case 'fives-desc': return rankSortValue(b, 'fives') - rankSortValue(a, 'fives');
    case 'fives-asc': return rankSortValue(a, 'fives') - rankSortValue(b, 'fives');
    case 'accountType-asc': return (a.accountType || '').localeCompare(b.accountType || '');
    case 'accountType-desc': return (b.accountType || '').localeCompare(a.accountType || '');
    default: return 0; // manual order — stable sort leaves drag-order untouched
  }
}

export function render() {
  const missing = keyLooksMissing();
  keyWarningEl.classList.toggle('hidden', !missing);

  // Favorites always float to the top regardless of sort mode; within each
  // of those two groups, the chosen sort applies (or, in manual mode, the
  // stable sort just preserves existing drag order).
  const visible = accounts.filter(matchesFilters)
    .sort((a, b) => {
      const favDiff = (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0);
      return favDiff !== 0 ? favDiff : compareBySort(a, b);
    });

  // Every card is rebuilt below, so capture any note being typed (and where
  // the cursor was) first, and put it back afterwards — a refresh finishing
  // mid-sentence mustn't throw the text away.
  const drafts = captureNoteDrafts();
  cardsEl.innerHTML = '';
  emptyStateEl.classList.toggle('hidden', accounts.length !== 0);
  noMatchesEl.classList.toggle('hidden', accounts.length === 0 || visible.length !== 0);

  for (const account of visible) {
    cardsEl.appendChild(buildCard(account));
  }
  restoreNoteDrafts(drafts);

  const filterCount = activeFilterCount();
  el('filterCount').textContent = filterCount;
  el('filterCount').classList.toggle('hidden', filterCount === 0);
  el('filterBtn').classList.toggle('filtering', filterCount > 0);
  el('filterMatchCount').textContent = `Showing ${visible.length} of ${accounts.length}`;
  buildFilterTagRow();

  renderRosterDistribution();
  renderActiveAccount();
}

// Highest tier first, Unranked last — always reflects every tracked account,
// regardless of the current search/filter (an overview, not a filtered view).
const TIER_DISPLAY_ORDER = [
  'CHALLENGER', 'GRANDMASTER', 'MASTER', 'DIAMOND', 'EMERALD',
  'PLATINUM', 'GOLD', 'SILVER', 'BRONZE', 'IRON', 'UNRANKED',
];

function renderRosterDistribution() {
  const widget = el('rosterWidget');
  if (accounts.length === 0) {
    widget.classList.add('hidden');
    return;
  }
  widget.classList.remove('hidden');

  el('rosterTotal').textContent = `${accounts.length} account${accounts.length === 1 ? '' : 's'}`;

  const counts = {};
  for (const account of accounts) {
    const tier = (account.cache && account.cache.solo && account.cache.solo.tier) || 'UNRANKED';
    counts[tier] = (counts[tier] || 0) + 1;
  }

  const chipsEl = el('rosterChips');
  chipsEl.innerHTML = '';
  for (const tier of TIER_DISPLAY_ORDER) {
    if (!counts[tier]) continue;
    const chip = document.createElement('span');
    chip.className = `roster-chip tier-${tier}`;
    chip.innerHTML = `<span class="tier">${counts[tier]}</span> ${escapeHtml(titleCase(tier))}`;
    chipsEl.appendChild(chip);
  }
}

export async function loadChampionCatalog() {
  try {
    const cat = await window.api.getChampionCatalog();
    if (cat && Array.isArray(cat.champions) && cat.champions.length) {
      championById = new Map(cat.champions.map((c) => [c.id, c]));
    }
  } catch (e) {
    // Offline / Data Dragon down — the modal still shows pictures (Community
    // Dragon, by id) and skin names (from the client), just not champion names.
  }
}

// Images come from Community Dragon, which is keyed by numeric champion ID —
// no dependency on the Data Dragon catalog loading or its per-champion "key"
// string, so pictures still work even when champion *names* don't.
export function champSquareUrl(championId) {
  return `https://cdn.communitydragon.org/latest/champion/${championId}/square`;
}

export function skinArtUrl(championId, skinNum) {
  return `https://cdn.communitydragon.org/latest/champion/${championId}/tile/skin/${skinNum}`;
}

export function championName(id) {
  const c = championById.get(id);
  return c ? c.name : null;
}

function collectionItemsFor(account, kind) {
  const inv = account.inventory || {};
  if (kind === 'champions') {
    return (inv.ownedChampionIds || []).map((id) => ({
      name: championName(id) || `Champion ${id}`,
      sub: '',
      img: champSquareUrl(id),
    }));
  }
  return (inv.ownedSkins || [])
    .map((s) => {
      const championId = s.championId != null ? s.championId : Math.floor(s.id / 1000);
      const skinNum = s.id % 1000;
      const champ = championName(championId);
      return {
        name: s.name || (champ ? `${champ} skin` : `Skin ${s.id}`),
        sub: champ || '',
        img: championId > 0 && championId < 3000 ? skinArtUrl(championId, skinNum) : null,
      };
    });
}

export async function openCollectionModal(account, kind) {
  if (!championById.size) await loadChampionCatalog(); // retry if the launch load failed
  const ign = (account.cache && account.cache.ign) || account.riotId || account.accountType || 'account';
  const items = collectionItemsFor(account, kind)
    .sort((a, b) => (a.sub || a.name).localeCompare(b.sub || b.name) || a.name.localeCompare(b.name));

  collectionState = { kind, ign, items };
  el('collectionModalTitle').textContent =
    `Showing owned ${kind === 'champions' ? 'champs' : 'skins'} for: ${ign}`;
  el('collectionSearch').value = '';
  el('collectionSearch').placeholder = kind === 'champions' ? 'Search champions…' : 'Search skins…';
  // Reveal the modal BEFORE building the grid so lazy-loaded images have a real
  // viewport to intersect — images rendered into a display:none container never
  // start loading, which is why the grid was showing as text only.
  el('collectionModal').classList.remove('hidden');
  renderCollectionGrid('');
  el('collectionSearch').focus();
}

function renderCollectionGrid(query) {
  if (!collectionState) return;
  const grid = el('collectionGrid');
  grid.innerHTML = '';
  const q = query.trim().toLowerCase();
  const filtered = collectionState.items.filter(
    (it) => !q || it.name.toLowerCase().includes(q) || (it.sub && it.sub.toLowerCase().includes(q))
  );

  el('collectionCount').textContent =
    `${filtered.length}${q ? ` of ${collectionState.items.length}` : ''}`;

  if (!filtered.length) {
    grid.innerHTML = '<div class="collection-empty">No matches.</div>';
    return;
  }

  for (const it of filtered) {
    const cell = document.createElement('div');
    cell.className = `collection-item${collectionState.kind === 'skins' ? ' skin' : ''}`;
    if (it.img) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      // Hide the cell's image slot if the art 404s (a brand-new skin CDragon
      // hasn't picked up, or an odd non-champion entry) rather than leaving a
      // broken-image box.
      img.addEventListener('error', () => { img.remove(); cell.classList.add('no-art'); });
      img.src = it.img;
      cell.appendChild(img);
    } else {
      cell.classList.add('no-art');
    }
    const name = document.createElement('span');
    name.className = 'collection-name';
    name.textContent = it.name;
    cell.appendChild(name);
    if (it.sub && collectionState.kind === 'skins' && it.sub !== it.name) {
      const sub = document.createElement('span');
      sub.className = 'collection-sub';
      sub.textContent = it.sub;
      cell.appendChild(sub);
    }
    grid.appendChild(cell);
  }
}

function closeCollectionModal() {
  el('collectionModal').classList.add('hidden');
  collectionState = null;
}

// Riot queue IDs -> human-readable names. This list isn't fetched by queue at
// all (it's just the 5 most recent matches, any queue), so games here can
// easily include ARAM/Normals that don't count toward any "Today" tab.
const QUEUE_NAMES = {
  420: 'Ranked Solo/Duo',
  440: 'Ranked Flex',
  400: 'Normal Draft',
  430: 'Normal Blind',
  450: 'ARAM',
  700: 'Clash',
  900: 'URF',
  1700: 'Arena',
};

// Ranked 5s has no published queue ID — the main process learns it from a
// captured 5s game and saves it in settings (see lib/todayMatches.js).
export function queueName(queueId) {
  if (settings && Array.isArray(settings.fivesQueueIds) && settings.fivesQueueIds.includes(queueId)) return 'Ranked 5s';
  return QUEUE_NAMES[queueId] || 'Other queue';
}

// ---------------------------------------------------------------------------
// Data fetching
// ---------------------------------------------------------------------------
export async function refreshOne(id) {
  const account = accounts.find((a) => a.id === id);
  if (!account) return;
  if (keyFormatInvalid()) {
    account._error = 'EXPIRED_KEY';
    render();
    return;
  }
  account._loading = true;
  account._error = null;
  render();

  const result = await window.api.fetchAccountData(id);
  account._loading = false;
  if (result.ok) {
    account.cache = result.data;
    account.sessionLP = result.sessionLP;
    account.goalProgress = result.goalProgress;
    account.netLpToday = result.netLpToday;
    account.playtimeToday = result.playtimeToday;
    // The main process may have just learned a Ranked 5s queue ID — pick it
    // up now rather than at the next launch (labels/dimming in Last 5 games).
    if (Array.isArray(result.fivesQueueIds)) settings.fivesQueueIds = result.fivesQueueIds;
    account._error = null;
    // A success is proof the key is live — this alone drops the banner (see
    // keyLooksMissing), so stale per-account "expired" errors elsewhere no
    // longer need clearing.
    keyKnownGood = true;
  } else {
    account._error = result.error;
    if (result.error === 'EXPIRED_KEY' || result.error === 'NO_KEY') keyKnownGood = false;
  }
  render();

  // The ↻ button should also pull this account's BE / champs / skins if it's
  // the one signed in on this PC — that data comes from the League Client, not
  // the Riot API, so the normal fetch above never touches it. Not awaited: it
  // can chain several slow LCU probes and refreshOne has nothing to do with
  // the result (the inventory-mirror in refreshActiveAccount re-renders).
  if (activeAccountStatus && activeAccountStatus.matchedAccountId === id) {
    refreshActiveAccount(true);
  }
}

// Guards against two refreshAll() runs overlapping (e.g. the on-launch
// refresh still working through accounts when the user hits "Refresh all" or
// Ctrl+R) — without this, both loops fetch the same accounts concurrently,
// which doubles up on the rate limit and races on saving accounts.json,
// where whichever IPC call finishes last silently wins over the other.
let refreshAllInProgress = false;
// Set when refreshAll() is asked to run while one's already going. Rather than
// silently dropping that request (which is how pasting a fresh key mid-refresh
// used to leave every already-processed card stuck on its stale EXPIRED_KEY
// error until the user manually hit "Refresh all" again), the in-flight loop
// picks this up and does one more full pass — this time with the new key.
let refreshAllQueued = false;

export async function refreshAll() {
  if (refreshAllInProgress) {
    refreshAllQueued = true;
    return;
  }
  refreshAllInProgress = true;
  try {
    do {
      refreshAllQueued = false;
      render(); // show cached data immediately
      for (const account of accounts) {
        // Sequential to stay comfortably under the dev-key rate limit.
        await refreshOne(account.id);
      }
      // One check for the whole batch (not per-account) — picks up any account
      // that's newly known to the widget without hammering the rate limit.
      mastery = await window.api.syncMastery();
      renderMastery();
    } while (refreshAllQueued);
  } finally {
    refreshAllInProgress = false;
  }
}

export async function signInAccount(id, btn) {
  const account = accounts.find((a) => a.id === id);
  if (!account) return;
  if (!account.loginUsername) {
    alert('Add a Riot Account ID (login username) under ✎ Edit first — that\'s what gets copied for sign-in.');
    return;
  }

  await window.api.copyToClipboard(account.loginUsername);
  const result = await window.api.launchRiotClient();

  if (btn) {
    const original = btn.textContent;
    btn.textContent = result.ok ? '✓' : '⚠';
    setTimeout(() => { btn.textContent = original; }, 1500);
  }

  if (!result.ok) {
    alert(
      result.error === 'CLIENT_NOT_FOUND'
        ? 'Username copied to clipboard, but the Riot Client wasn\'t found automatically. Open it yourself and paste your username.'
        : `Username copied to clipboard, but launching the Riot Client failed: ${result.error}`
    );
  }
}

// Decryption and the clipboard write both happen in the main process (see
// accounts:copyPassword) — the plaintext password is never sent down to
// this renderer at all, it just lands directly on the OS clipboard for a
// manual paste into the Riot Client's password field.
export async function copyAccountPassword(id, btn) {
  const result = await window.api.copyAccountPassword(id);

  if (btn) {
    const original = btn.textContent;
    btn.textContent = result.ok ? '✓' : '⚠';
    setTimeout(() => { btn.textContent = original; }, 1500);
  }

  if (!result.ok && result.error !== 'NO_PASSWORD') {
    alert(`Couldn't copy the saved password: ${result.error}`);
  }
}

function renderMastery() {
  const widget = el('masteryWidget');
  // Keep the widget (and its ↻ button) visible whenever there's an account to
  // compute it for — hiding it entirely whenever data's missing would strand
  // anyone whose last refresh attempt failed, with no way to retry.
  if (accounts.length === 0) {
    widget.classList.add('hidden');
    return;
  }
  widget.classList.remove('hidden');

  const chipsEl = el('masteryChips');
  chipsEl.innerHTML = '';

  const hasData = mastery && mastery.topChampions && mastery.topChampions.length > 0;
  if (hasData) {
    for (const champ of mastery.topChampions) {
      const chip = document.createElement('span');
      chip.className = 'mastery-chip';
      // Mastery data computed before this feature existed won't have
      // championIcon yet (it'll show up once the weekly/manual refresh
      // recomputes it) — falls back to the text-only chip rather than an
      // empty gap where the picture would be.
      if (champ.championIcon) {
        const img = document.createElement('img');
        img.className = 'mastery-chip-icon';
        img.src = champ.championIcon;
        img.alt = '';
        // A renamed/retired champion key 404ing shouldn't leave a broken-image
        // glyph sitting in the chip — just drop back to text-only for that one.
        img.addEventListener('error', () => img.remove(), { once: true });
        chip.appendChild(img);
      }
      const label = document.createElement('span');
      label.textContent = `${champ.championName}: ${champ.total.toLocaleString()}`;
      chip.appendChild(label);
      chipsEl.appendChild(chip);
    }
    el('masteryUpdated').textContent = `Updated ${timeAgo(mastery.fetchedAt)}`;
  } else {
    const chip = document.createElement('span');
    chip.className = 'mastery-chip';
    chip.textContent = 'Not calculated yet — click ↻';
    chipsEl.appendChild(chip);
    el('masteryUpdated').textContent = '';
  }
}

export function timeAgo(ts) {
  if (!ts) return 'never';
  const diff = Date.now() - ts;
  const days = Math.floor(diff / (24 * 60 * 60 * 1000));
  if (days >= 1) return `${days}d ago`;
  const hours = Math.floor(diff / (60 * 60 * 1000));
  if (hours >= 1) return `${hours}h ago`;
  const mins = Math.floor(diff / (60 * 1000));
  return `${Math.max(mins, 0)}m ago`;
}

// Who's currently signed in to the Riot/League Client on this PC — local
// machine state Riot's web API can't see, so this only works while that
// client is actually running here (see lib/leagueClientApi.js).
let activeRefreshRunning = false;
let activeRefreshForcePending = false;

async function refreshActiveAccount(forceInventory) {
  // The 15s interval, the post-game scheduler, and the ↻ button can all call
  // this at once; a forced call can chain ~7 LCU probes (3s timeout each) on a
  // client that never exposes inventory, so overlapping runs would pile up and
  // race each other's gameflow-phase read. One at a time; a force that arrives
  // mid-run is re-run once the current one finishes.
  if (activeRefreshRunning) {
    if (forceInventory) activeRefreshForcePending = true;
    return;
  }
  activeRefreshRunning = true;
  try {
    await runActiveAccountRefresh(forceInventory);
  } finally {
    activeRefreshRunning = false;
  }
  if (activeRefreshForcePending) {
    activeRefreshForcePending = false;
    refreshActiveAccount(true);
  }
}

async function runActiveAccountRefresh(forceInventory) {
  try {
    activeAccountStatus = await window.api.getActiveAccountStatus(
      forceInventory ? { forceInventory: true } : undefined
    );
  } catch (e) {
    activeAccountStatus = { signedIn: false };
  }
  renderActiveAccount();
  updateLivePanel(); // not awaited — the poll carries on

  // BE / RP / champions-owned for the signed-in account — the main process has
  // already persisted this onto the matched card; mirror it onto our in-memory
  // copy so it shows right away without a full account reload.
  if (activeAccountStatus.inventory && activeAccountStatus.matchedAccountId) {
    const matched = accounts.find((a) => a.id === activeAccountStatus.matchedAccountId);
    if (matched && !sameInventory(matched.inventory, activeAccountStatus.inventory)) {
      matched.inventory = activeAccountStatus.inventory;
      // Skip the re-render if someone's mid-edit in a notes box (a full render
      // rebuilds every card and would drop their unsaved text) — the new
      // numbers land on the next render regardless.
      if (!(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) render();
    }
  }

  // Honor + suspension / chat-restriction state — same mirroring as inventory.
  if (activeAccountStatus.standing && activeAccountStatus.standingAccountId) {
    const target = accounts.find((a) => a.id === activeAccountStatus.standingAccountId);
    if (target && JSON.stringify(standingKey(target.standing)) !== JSON.stringify(standingKey(activeAccountStatus.standing))) {
      target.standing = activeAccountStatus.standing;
      if (!(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) render();
    }
  }

  // Only the account that was actually just playing — never every card, and
  // never some other tracked account that happens to share the PC.
  if (activeAccountStatus.gameJustEnded && activeAccountStatus.matchedAccountId) {
    schedulePostGameRefresh(activeAccountStatus.matchedAccountId);
  }

  // Real per-game LP change for a ranked (Solo/Duo, Flex or 5s) game that just ended (see
  // computeRankedLpDelta in lib/leagueClientApi.js) — the main process has
  // already persisted it onto the matched account, so pull a fresh copy of
  // the accounts list to pick that up and show it on the card, in addition
  // to the transient flash below.
  if (activeAccountStatus.lpDelta) {
    flashActiveAccountNote(formatLpDeltaFlash(activeAccountStatus.lpDelta));
    if (activeAccountStatus.matchedAccountId) {
      setAccounts(await window.api.getAccounts());
      render();
    }
  }
}

function formatLpDeltaFlash(delta) {
  const queue = `${lpDeltaQueueName(delta)}: `;
  if (delta.remake) return `${queue}Remake — no LP change`;
  if (delta.promoted && delta.post) return `${queue}Promoted! ${rankLabel(delta.post)}`;
  if (delta.demoted && delta.post) return `${queue}Demoted to ${rankLabel(delta.post)}`;
  const lpChange = finiteOrNull(delta.lpChange);
  if (lpChange == null) return `${queue}Game recorded`;
  const sign = lpChange > 0 ? '+' : '';
  return `${queue}${sign}${lpChange} LP`;
}

// "Gold II", "Master" — from an LCU ranked snapshot ({ tier, division }).
export function rankLabel(r) {
  const tier = typeof r.tier === 'string' ? titleCase(r.tier) : 'Unknown';
  return APEX_TIERS.includes(r.tier) || typeof r.division !== 'string' ? tier : `${tier} ${r.division}`;
}

// Which ranked queue an LP change came from, for labelling it. Entries
// logged before Flex/5s were tracked have no `queue` — back then only
// Solo/Duo was ever captured, so that's what they are.
const LP_QUEUE_NAMES = { solo: 'Solo/Duo', flex: 'Flex', fives: '5s' };
export function lpDeltaQueueName(delta) {
  return LP_QUEUE_NAMES[(delta && delta.queue) || 'solo'] || 'Ranked';
}

function flashActiveAccountNote(text) {
  const nameEl = el('activeAccountName');
  const original = nameEl.textContent;
  nameEl.textContent = `${text}`;
  setTimeout(() => { nameEl.textContent = original; }, 8000);
}

// Riot's match API needs a little time to process a game that just ended —
// refreshing the instant the client reports "game over" often still misses
// it, so this waits before pulling the card's data.
const POST_GAME_REFRESH_DELAY_MS = 15000;
let scheduledPostGameRefreshFor = null;

function schedulePostGameRefresh(accountId) {
  if (scheduledPostGameRefreshFor === accountId) return; // already queued for this game
  scheduledPostGameRefreshFor = accountId;
  setTimeout(() => {
    scheduledPostGameRefreshFor = null;
    refreshOne(accountId);
  }, POST_GAME_REFRESH_DELAY_MS);
}

// What the tray icon shows: the signed-in account and its day so far (all
// ranked queues together). Only sent when it actually changes.
let lastTrayStatus = '';
function pushTrayStatus() {
  const status = activeAccountStatus;
  let signedIn = null;
  let today = null;
  if (status && status.signedIn) {
    signedIn = status.matchedAccountType ? `${status.ign} (${status.matchedAccountType})` : status.ign;
    const account = status.matchedAccountId && accounts.find((a) => a.id === status.matchedAccountId);
    if (account) today = trayTodayText(account);
  }
  const payload = JSON.stringify({ signedIn, today });
  if (payload === lastTrayStatus || !window.api.setTrayStatus) return;
  lastTrayStatus = payload;
  window.api.setTrayStatus({ signedIn, today });
}

// The app can run for days (tray mode), so at local midnight the cards are
// redrawn — yesterday's W/L, LP and playtime drop off straight away (see
// todayDataIsCurrent) — and every account is refreshed for the new day.
function scheduleMidnightRefresh() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  setTimeout(() => {
    // Seconds into a new day nothing can have been captured yet, so each
    // card's net LP starts from zero (the next LP capture or refresh brings
    // the main process's recomputed value). W/L is hidden by its date.
    for (const account of accounts) account.netLpToday = null;
    render();
    if (!keyFormatInvalid()) refreshAll();
    scheduleMidnightRefresh();
  }, next - now);
}

function renderActiveAccount() {
  pushTrayStatus();
  const widget = el('activeAccountWidget');
  if (accounts.length === 0) {
    widget.classList.add('hidden');
    return;
  }
  widget.classList.remove('hidden');

  const icon = el('activeAccountIcon');
  const nameEl = el('activeAccountName');
  const status = activeAccountStatus;

  if (!status || !status.signedIn) {
    widget.classList.add('offline');
    widget.classList.remove('clickable');
    icon.classList.add('hidden');
    nameEl.textContent = 'Not signed in on this PC';
    widget.onclick = null;
    widget.removeAttribute('role');
    widget.removeAttribute('tabindex');
    widget.removeAttribute('aria-label');
    el('activeAccountSignOutBtn').classList.add('hidden');
    return;
  }

  widget.classList.remove('offline');
  icon.classList.toggle('hidden', !status.profileIcon);
  if (status.profileIcon) icon.src = status.profileIcon;
  el('activeAccountSignOutBtn').classList.remove('hidden');

  nameEl.textContent = status.matchedAccountType ? `${status.ign} — ${status.matchedAccountType}` : `${status.ign} (not tracked)`;

  if (status.matchedAccountId) {
    widget.classList.add('clickable');
    widget.onclick = () => jumpToCard(status.matchedAccountId);
    widget.setAttribute('role', 'button');
    widget.tabIndex = 0;
    widget.setAttribute('aria-label', `Signed in: ${nameEl.textContent}. Jump to its card`);
  } else {
    widget.classList.remove('clickable');
    widget.onclick = null;
    widget.removeAttribute('role');
    widget.removeAttribute('tabindex');
    widget.removeAttribute('aria-label');
  }
}

export function jumpToCard(accountId) {
  const card = cardsEl.querySelector(`[data-id="${CSS.escape(String(accountId))}"]`);
  if (!card) return;
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (card.getAttribute('tabindex') == null) card.setAttribute('tabindex', '-1');
  card.focus({ preventScroll: true });
  card.classList.add('jump-highlight');
  setTimeout(() => card.classList.remove('jump-highlight'), 1500);
}

// Ends the current sign-in session via the Riot Client's own local API (see
// riotclient:signOut / endRiotClientSession in lib/riotClient.js) — a real
// logout, not a process close standing in for one. Verified live: the
// running client reacts on its own and drops straight to its login screen,
// no relaunch needed.
async function signOutActiveAccount(e) {
  e.stopPropagation(); // the widget itself is also a click target (jumps to card)

  const ign = activeAccountStatus && activeAccountStatus.ign;
  const confirmed = confirm(
    `Sign out${ign ? ` of ${ign}` : ''}? If you're currently in champion select or a match, ` +
    'this will disconnect you and may count as leaving.'
  );
  if (!confirmed) return;

  const btn = el('activeAccountSignOutBtn');
  btn.disabled = true;
  const original = btn.textContent;
  // Worst case (League still closing + a few sign-out retries) can run a
  // good few seconds — spell it out rather than leaving a bare "…" up long
  // enough to look stuck.
  btn.textContent = 'Signing out…';

  const result = await window.api.signOutRiotClient();
  if (!result.ok) alert(`Couldn't sign out: ${result.error}`);

  // Give the client a moment to actually react to the session ending
  // before polling status — the normal 15s interval would eventually catch
  // it too, but this feels instant instead of leaving a stale "signed in"
  // state up for a while.
  setTimeout(async () => {
    await refreshActiveAccount();
    btn.disabled = false;
    btn.textContent = original;
  }, 2000);
}

async function refreshMastery() {
  const btn = el('masteryRefreshBtn');
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = '…';
  mastery = await window.api.refreshMastery();
  renderMastery();
  btn.textContent = original;
  btn.disabled = false;
}

// Always states the password situation explicitly, in every branch — the bug
// this is guarding against is someone assuming passwords are in a backup
// (because the feature exists and looks configured) when they actually
// aren't, with nothing ever having said so out loud.
async function exportBackup() {
  const result = await window.api.exportBackup();
  if (!result.ok) {
    if (result.error !== 'CANCELED') alert(`Backup failed: ${result.error}`);
    return;
  }
  if (result.passphraseUnavailable) {
    alert(`Backup saved to ${result.filePath}.\n\nPasswords NOT included — this device has no backup passphrase cached. Set one in Settings to include passwords again.`);
  } else if (result.passwordsIncluded) {
    alert(`Backup saved to ${result.filePath}.\n\nPasswords included.`);
  } else {
    alert(`Backup saved to ${result.filePath}.\n\nPasswords NOT included — turn on "include saved passwords" under Local backups in Settings if you want them backed up too.`);
  }
}

async function importBackup() {
  if (!(await confirmModal('Restoring will replace all current accounts with the ones in the backup file (Undo last restore in Settings can put this back afterward). Continue?'))) return;

  // Asked up front, before the file is even picked — same reasoning as
  // cloudRestore(): whether THIS device has a passphrase saved doesn't tell
  // us whether the FILE has passwords in it.
  const passphrase = await promptPassphrase({
    mode: 'restore',
    title: 'Restore from backup',
    hint: "If the backup includes encrypted passwords and you'd like them restored too, enter the backup passphrase. Leave this blank to restore everything else and skip passwords.",
  });
  if (passphrase === null) return;

  const result = await window.api.importBackup(passphrase || null);
  if (!result.ok) {
    const messages = {
      BAD_PASSPHRASE: 'Wrong passphrase — nothing was restored, try again.',
      SNAPSHOT_FAILED: "Restore cancelled: couldn't safely save a copy of your current accounts first, so nothing was touched. Try again, or check disk space/permissions.",
    };
    if (result.error !== 'CANCELED') alert(messages[result.error] || `Restore failed: ${result.error}`);
    return;
  }

  setAccounts(await window.api.getAccounts());
  closeSettings();
  render();
  refreshAll();

  let message = `Restored ${result.count} account(s).`;
  if (result.passwordsAvailable && !result.passwordsRestored) {
    message += ' Passwords were in this backup but were not restored (skipped, or wrong passphrase).';
  } else if (result.passwordsRestored) {
    message += ' Passwords were restored too.';
  }
  alert(message);
}

// Reverts to the exact snapshot taken automatically right before the most
// recent restore (local or cloud — see snapshotBeforeRestore in
// lib/backup.js). Single-level, same as the delete-account undo toast: doing
// this doesn't itself create a further undo point.
async function handleUndoLastRestore() {
  if (!(await confirmModal('Undo the most recent restore and put your accounts back to exactly how they were right before it?'))) return;
  const result = await window.api.undoLastRestore();
  if (!result.ok) {
    alert(result.error === 'NO_SNAPSHOT' ? "There's no restore to undo yet." : `Undo failed: ${result.error}`);
    return;
  }
  setAccounts(await window.api.getAccounts());
  render();
  refreshAll();
  alert('Restored to how things were right before your last restore.');
}

// ---------------------------------------------------------------------------
// Cloud backup — see lib/cloudBackup.js for the main-process side. The
// passphrase modal (#passphraseModal) is shared between "set a new
// passphrase" (needs a confirm field, rejects anything short) and "type the
// passphrase to restore" (single field, blank is a valid "skip passwords"
// answer — only the Cancel button aborts outright).
// ---------------------------------------------------------------------------
// In-page replacement for window.confirm() — see the HTML comment on
// #confirmModal for why this exists instead of just using the native one.
function confirmModal(message, { title = 'Are you sure?', confirmLabel = 'Continue' } = {}) {
  return new Promise((resolve) => {
    const overlay = el('confirmModal');
    el('confirmModalTitle').textContent = title;
    el('confirmModalMessage').textContent = message;
    el('confirmModalOkBtn').textContent = confirmLabel;
    overlay.classList.remove('hidden');

    function cleanup() {
      overlay.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onOverlayClick);
      document.removeEventListener('keydown', onKeydown, true);
    }
    function onOk() { cleanup(); resolve(true); }
    function onCancel() { cleanup(); resolve(false); }
    // Dismissing any other way (clicking the backdrop, pressing Escape) has
    // to resolve the promise too — the generic "hide every .modal-overlay on
    // Escape/backdrop-click" handler in wireEvents() only hides the element,
    // it doesn't know a promise is waiting on this one, so without this the
    // caller's `await confirmModal(...)` would just hang forever and the
    // button that triggered it would look permanently broken.
    function onOverlayClick(e) { if (e.target === overlay) onCancel(); }
    function onKeydown(e) { if (e.key === 'Escape') onCancel(); }
    const okBtn = el('confirmModalOkBtn');
    const cancelBtn = el('confirmModalCancelBtn');
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onOverlayClick);
    // Capture phase, ahead of the generic handler, purely so cleanup() can
    // remove this one specifically without disturbing that one.
    document.addEventListener('keydown', onKeydown, true);
  });
}

function promptPassphrase({ mode, title, hint }) {
  return new Promise((resolve) => {
    const overlay = el('passphraseModal');
    el('passphraseModalTitle').textContent = title;
    el('passphraseModalHint').textContent = hint || '';
    el('passphraseModalError').textContent = '';
    el('fieldPassphrase').value = '';
    el('fieldPassphraseConfirm').value = '';
    el('passphraseConfirmRow').classList.toggle('hidden', mode !== 'set');
    el('passphraseOkBtn').textContent = mode === 'set' ? 'Save passphrase' : 'Continue';
    overlay.classList.remove('hidden');
    // Deferred rather than called immediately — belt-and-suspenders against
    // the same class of Windows/Electron focus quirk that #confirmModal's
    // comment explains (a modal opened the instant a previous one closes can
    // visually look focused while not actually accepting keystrokes for a
    // beat). Every caller of this modal now opens it from a plain in-page
    // action rather than a native dialog, so this is a safety margin, not a
    // fix for an active bug — but it costs nothing to keep.
    setTimeout(() => {
      window.focus();
      el('fieldPassphrase').focus();
    }, 50);

    function cleanup() {
      overlay.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onOverlayClick);
      document.removeEventListener('keydown', onKeydown, true);
    }
    function onCancel() {
      cleanup();
      resolve(null);
    }
    function onOk() {
      const value = el('fieldPassphrase').value;
      if (mode === 'set') {
        if (value.length < 8) {
          el('passphraseModalError').textContent = 'Use at least 8 characters.';
          return;
        }
        if (value !== el('fieldPassphraseConfirm').value) {
          el('passphraseModalError').textContent = "Passphrases don't match.";
          return;
        }
      }
      cleanup();
      resolve(value);
    }
    // Same reasoning as #confirmModal's onOverlayClick/onKeydown — without
    // these, dismissing via backdrop-click or Escape leaves this promise
    // (and whatever restore/passphrase-setting flow is awaiting it) hung.
    function onOverlayClick(e) { if (e.target === overlay) onCancel(); }
    function onKeydown(e) { if (e.key === 'Escape') onCancel(); }
    overlay.addEventListener('click', onOverlayClick);
    document.addEventListener('keydown', onKeydown, true);
    const okBtn = el('passphraseOkBtn');
    const cancelBtn = el('passphraseCancelBtn');
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
  });
}

// Shared by local and cloud backups (lib/backup.js) — the button/hint live
// once, in the Data section, rather than duplicated under each backup type.
export function updateBackupPassphraseUI() {
  const hasPassphrase = !!settings.backupPassphraseSet;
  el('setBackupPassphraseBtn').textContent = hasPassphrase ? '🔑 Change passphrase' : '🔑 Set passphrase';
  el('clearBackupPassphraseBtn').classList.toggle('hidden', !hasPassphrase);
  updateBackupStatusHints();
}

// A plain, impossible-to-miss statement of whether passwords are actually
// going into each kind of backup right now — not something you have to run
// a backup and read a popup to find out. Deliberately styled the same
// (hint-warn) whether "off" is an intentional choice or a passphrase that
// hasn't been set yet: either way, the honest answer right now is "no
// passwords in these backups", and that should never be ambiguous.
export function updateBackupStatusHints() {
  const hasPassphrase = !!settings.backupPassphraseSet;

  // The ✓/⚠ icon and its color come from CSS (.hint-ok/.hint-warn ::before),
  // not baked into this text, so it renders as a proper icon+banner rather
  // than an emoji character sitting inline in gray hint text.
  const local = el('localBackupStatusHint');
  const localOn = settings.localBackupIncludePasswords && hasPassphrase;
  local.textContent = localOn ? 'Local backups currently include passwords.' : 'Local backups do NOT currently include passwords.';
  local.classList.toggle('hint-ok', localOn);
  local.classList.toggle('hint-warn', !localOn);

  const cloud = el('cloudBackupStatusHint');
  const cloudOn = settings.cloudBackupIncludePasswords && hasPassphrase;
  cloud.textContent = cloudOn ? 'Cloud backups currently include passwords.' : 'Cloud backups do NOT currently include passwords.';
  cloud.classList.toggle('hint-ok', cloudOn);
  cloud.classList.toggle('hint-warn', !cloudOn);
}

export async function setBackupPassphrase() {
  const value = await promptPassphrase({
    mode: 'set',
    title: settings.backupPassphraseSet ? 'Change backup passphrase' : 'Set a backup passphrase',
    hint: 'This encrypts passwords inside local and cloud backups alike. This PC keeps an encrypted copy so scheduled backups can use it, but it is never inside a backup file — keep it in your head (or a real password manager), since losing it means losing the passwords in every backup made with it, old and new.',
  });
  if (value === null) return;

  const result = await window.api.setBackupPassphrase(value);
  if (result.ok) {
    setSettings({ ...settings, backupPassphraseSet: true });
    updateBackupPassphraseUI();
  } else {
    alert(`Couldn't set passphrase: ${result.error}`);
  }
}

async function clearBackupPassphrase() {
  if (!(await confirmModal('Remove the saved backup passphrase? Local and cloud backups will both stop including passwords until you set a new one.'))) return;
  await window.api.clearBackupPassphrase();
  setSettings({ ...settings, backupPassphraseSet: false, localBackupIncludePasswords: false, cloudBackupIncludePasswords: false });
  el('fieldLocalIncludePasswords').checked = false;
  el('fieldCloudIncludePasswords').checked = false;
  updateBackupPassphraseUI();
}

export function updateCloudBackupUI() {
  const folder = settings.cloudBackupFolder;
  el('cloudFolderHint').textContent = folder ? `Backing up to: ${folder}` : 'No folder chosen yet.';

  el('cloudLastBackupHint').textContent = settings.cloudBackupEnabled
    ? `Last cloud backup: ${timeAgo(settings.lastCloudBackupAt)}`
    : 'Cloud backup is off.';
}

async function chooseCloudFolder() {
  const result = await window.api.chooseCloudBackupFolder();
  if (result.ok) {
    setSettings({ ...settings, cloudBackupFolder: result.folder });
    updateCloudBackupUI();
  } else if (result.error !== 'CANCELED') {
    alert(`Couldn't set that folder: ${result.error}`);
  }
}

// Same shape as chooseCloudFolder — an empty localBackupFolder just means
// "the built-in auto-backups folder", so there's nothing to show/choose
// differently here besides which path that resolves to.
export function updateLocalFolderUI() {
  el('localFolderHint').textContent = settings.localBackupFolder
    ? `Backing up to: ${settings.localBackupFolder}`
    : 'Backing up to the built-in folder.';
}

async function chooseLocalFolder() {
  const result = await window.api.chooseAutoBackupFolder();
  if (result.ok) {
    setSettings({ ...settings, localBackupFolder: result.folder });
    updateLocalFolderUI();
  } else if (result.error !== 'CANCELED') {
    alert(`Couldn't set that folder: ${result.error}`);
  }
}

async function cloudBackupNow() {
  const result = await window.api.runCloudBackupNow();
  if (!result.ok) {
    const messages = { NO_FOLDER: 'Choose a backup folder first.', FOLDER_UNAVAILABLE: "That folder isn't reachable right now (unplugged drive, sync client not running?)." };
    alert(messages[result.error] || `Backup failed: ${result.error}`);
    return;
  }
  setSettings({ ...settings, lastCloudBackupAt: Date.now() });
  updateCloudBackupUI();
  if (result.passphraseUnavailable) {
    alert('Backed up, but passwords NOT included — this device has no backup passphrase cached. Set one in Settings to include passwords again.');
  } else if (result.passwordsIncluded) {
    alert(`Backed up to ${result.filePath}.\n\nPasswords included.`);
  } else {
    alert(`Backed up to ${result.filePath}.\n\nPasswords NOT included — turn on "include saved passwords" under Cloud backup in Settings if you want them backed up too.`);
  }
}

async function cloudRestore() {
  if (!(await confirmModal('Restoring will replace all current accounts with the ones in the chosen backup (Undo last restore in Settings can put this back afterward). Continue?'))) return;

  // Asked up front, before the file is even picked, rather than gated on
  // whether THIS device currently has a passphrase saved — the whole point
  // of restoring is often a fresh machine that has never had one.
  const passphrase = await promptPassphrase({
    mode: 'restore',
    title: 'Restore from cloud backup',
    hint: "If the backup includes encrypted passwords and you'd like them restored too, enter the passphrase it was made with. Leave this blank to restore everything else and skip passwords.",
  });
  if (passphrase === null) return;

  const result = await window.api.restoreCloudBackup(passphrase || null);
  if (!result.ok) {
    const messages = {
      BAD_FILE: "That doesn't look like a cloud backup file.",
      BAD_PASSPHRASE: 'Wrong passphrase — nothing was restored, try again.',
      SNAPSHOT_FAILED: "Restore cancelled: couldn't safely save a copy of your current accounts first, so nothing was touched. Try again, or check disk space/permissions.",
    };
    if (result.error !== 'CANCELED') alert(messages[result.error] || `Restore failed: ${result.error}`);
    return;
  }

  setAccounts(await window.api.getAccounts());
  closeSettings();
  render();
  refreshAll();

  let message = `Restored ${result.count} account(s).`;
  if (result.passwordsAvailable && !result.passwordsRestored) {
    message += ' Passwords were in this backup but were not restored (skipped, or wrong passphrase).';
  } else if (result.passwordsRestored) {
    message += ' Passwords were restored too.';
  }
  alert(message);
}

const UNDO_WINDOW_MS = 8000;
let pendingUndo = null; // { account, index, timeoutId }

export async function deleteAccount(id) {
  const index = accounts.findIndex((a) => a.id === id);
  if (index === -1) return;
  const account = accounts[index];

  // Only one undo slot — a prior pending delete just becomes permanent.
  if (pendingUndo) clearTimeout(pendingUndo.timeoutId);

  setAccounts(await window.api.deleteAccount(id));
  render();

  const timeoutId = setTimeout(() => {
    pendingUndo = null;
    el('undoToast').classList.add('hidden');
  }, UNDO_WINDOW_MS);
  pendingUndo = { account, index, timeoutId };

  const name = account.accountType || account.riotId || 'Account';
  el('undoToastText').textContent = `${name} deleted.`;
  el('undoToast').classList.remove('hidden');
}

async function undoDelete() {
  if (!pendingUndo) return;
  clearTimeout(pendingUndo.timeoutId);
  const { account, index } = pendingUndo;
  pendingUndo = null;
  el('undoToast').classList.add('hidden');

  setAccounts(await window.api.restoreAccount(account, index));
  render();
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------
export function openAccountModal(id) {
  editingId = id || null;
  const isEdit = Boolean(id);
  el('accountModalTitle').textContent = isEdit ? 'Edit account' : 'Add account';

  // The password field always opens blank, whether adding or editing — a
  // saved password is never decrypted just to redisplay it. Leaving it
  // blank on save means "keep whatever's already saved"; the "remove saved
  // password" checkbox is the only way to clear one, and only makes sense
  // (and only shows) when editing an account that actually has one.
  el('fieldPassword').value = '';
  el('fieldRemovePassword').checked = false;

  if (isEdit) {
    const a = accounts.find((x) => x.id === id);
    el('fieldAccountType').value = a.accountType || 'Smurf';
    el('fieldRiotId').value = a.riotId || '';
    el('fieldRegion').value = a.region || settings.defaultRegion;
    el('fieldEmail').value = a.email || '';
    el('fieldLoginUsername').value = a.loginUsername || '';
    el('fieldGoalTier').value = (a.goal && a.goal.tier) || '';
    el('fieldGoalDivision').value = (a.goal && a.goal.rank) || 'IV';
    el('fieldNotes').value = a.notes || '';
    setModalTags(accountTags(a));
    el('fieldRemovePasswordRow').classList.toggle('hidden', !a.hasPassword);
  } else {
    el('fieldAccountType').value = 'Smurf';
    el('fieldRiotId').value = '';
    el('fieldRegion').value = settings.defaultRegion || 'oce';
    el('fieldEmail').value = '';
    el('fieldLoginUsername').value = '';
    el('fieldGoalTier').value = '';
    el('fieldGoalDivision').value = 'IV';
    el('fieldNotes').value = '';
    setModalTags([]);
    el('fieldRemovePasswordRow').classList.add('hidden');
  }
  updateGoalDivisionField();
  el('accountModal').classList.remove('hidden');
  el('fieldAccountType').focus();
}

export const APEX_TIERS = ['MASTER', 'GRANDMASTER', 'CHALLENGER'];

function updateGoalDivisionField() {
  const tier = el('fieldGoalTier').value;
  el('fieldGoalDivision').disabled = !tier || APEX_TIERS.includes(tier);
}

// Mirrors lib/tags.js normalizeTags (the main process re-checks on save):
// trimmed, whitespace collapsed, max 24 chars, no case-insensitive dupes,
// at most 12.
const MAX_TAG_LENGTH = 24;
const MAX_TAGS = 12;

export function normalizeTagList(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const tag = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TAG_LENGTH).trim();
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function accountTags(account) {
  return Array.isArray(account.tags) ? account.tags.filter((t) => typeof t === 'string') : [];
}

// A stable hue per tag (case-insensitive), so the same tag always looks the
// same on every card and in the filter panel.
function tagHue(tag) {
  let h = 0;
  for (const ch of tag.toLowerCase()) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

// A tag pill. With onClick it's a toggle button (aria-pressed); without, a
// plain label. textContent only — tags are user text.
export function tagChip(tag, { pressed, onClick } = {}) {
  const chip = document.createElement(onClick ? 'button' : 'span');
  chip.className = 'tag-chip';
  chip.style.setProperty('--tag-hue', String(tagHue(tag)));
  const text = document.createElement('span');
  text.className = 'tag-chip-text';
  text.textContent = tag;
  chip.appendChild(text);
  if (onClick) {
    chip.type = 'button';
    chip.setAttribute('aria-pressed', String(Boolean(pressed)));
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
  }
  return chip;
}

function renderModalTags() {
  const editor = el('fieldTags');
  const input = el('fieldTagInput');
  for (const chip of [...editor.querySelectorAll('.tag-chip')]) chip.remove();
  modalTags.forEach((tag, i) => {
    const chip = tagChip(tag);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'tag-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove tag ${tag}`);
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      modalTags.splice(i, 1);
      renderModalTags();
      input.focus();
    });
    chip.appendChild(remove);
    editor.insertBefore(chip, input);
  });
  input.placeholder = modalTags.length ? '' : 'Add a tag…';
  input.disabled = modalTags.length >= MAX_TAGS;
  if (input.disabled) input.placeholder = `Up to ${MAX_TAGS} tags`;
}

// Adds whatever's typed (split on commas) to the modal's tag list.
function commitTagInput() {
  const input = el('fieldTagInput');
  const typed = input.value.split(',');
  input.value = '';
  const next = normalizeTagList([...modalTags, ...typed]);
  if (next.length !== modalTags.length) {
    modalTags = next;
    renderModalTags();
  }
}

function setModalTags(tags) {
  modalTags = normalizeTagList(tags);
  el('fieldTagInput').value = '';
  // Suggest tags already used on other accounts.
  const list = el('tagSuggestions');
  list.innerHTML = '';
  for (const tag of allTagsInUse()) list.appendChild(new Option(tag));
  renderModalTags();
}

function setupTagEditor() {
  const editor = el('fieldTags');
  const input = el('fieldTagInput');
  editor.addEventListener('click', (e) => { if (e.target === editor) input.focus(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      // Enter adds a tag instead of submitting/closing anything.
      if (input.value.trim()) {
        e.preventDefault();
        commitTagInput();
      } else if (e.key === ',') {
        e.preventDefault();
      }
    } else if (e.key === 'Backspace' && !input.value && modalTags.length) {
      modalTags.pop();
      renderModalTags();
    }
  });
  // Pasting "a, b, c" or picking a suggestion that contains a comma.
  input.addEventListener('input', () => { if (input.value.includes(',')) commitTagInput(); });
  // Anything typed but not yet committed still counts when focus leaves.
  input.addEventListener('blur', () => { if (input.value.trim()) commitTagInput(); });
}

// --- CSV export -----------------------------------------------------------------

async function exportCsv() {
  const result = await window.api.exportAccountsCsv();
  if (result.ok) {
    alert(`Exported ${result.count} account${result.count === 1 ? '' : 's'} to:\n${result.filePath}`);
  } else if (result.error !== 'CANCELED') {
    alert(`Couldn't export the CSV: ${result.error}`);
  }
}

const MODAL_CLOSERS = {
  accountModal: () => closeAccountModal(),
  settingsModal: () => closeSettings(),
  collectionModal: () => closeCollectionModal(),
  gameModal: () => closeGameModal(),
};

function closeOverlay(overlay) {
  const close = MODAL_CLOSERS[overlay.id];
  if (close) close();
  else overlay.classList.add('hidden');
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function visibleFocusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent !== null || n === document.activeElement);
}

// Standard modal-dialog focus behaviour, for every .modal-overlay at once:
// opening one moves focus into it, Tab/Shift+Tab stay inside it, and closing
// it puts focus back where it was. Watches the 'hidden' class rather than
// hooking every open/close function, so new modals get it for free.
function setupModalFocus() {
  const returnFocus = new Map();
  const observer = new MutationObserver((mutations) => {
    for (const { target } of mutations) {
      const open = !target.classList.contains('hidden');
      if (open && !returnFocus.has(target)) {
        returnFocus.set(target, document.activeElement);
        // After the opener has finished filling the form in.
        setTimeout(() => {
          if (target.contains(document.activeElement)) return;
          const first = visibleFocusables(target)[0];
          if (first) first.focus();
        }, 0);
      } else if (!open && returnFocus.has(target)) {
        const previous = returnFocus.get(target);
        returnFocus.delete(target);
        if (previous && document.contains(previous) && typeof previous.focus === 'function') previous.focus();
      }
    }
  });
  for (const overlay of document.querySelectorAll('.modal-overlay')) {
    observer.observe(overlay, { attributes: true, attributeFilter: ['class'] });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const open = [...document.querySelectorAll('.modal-overlay:not(.hidden)')].pop();
    if (!open) return;
    const items = visibleFocusables(open);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !open.contains(document.activeElement))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !open.contains(document.activeElement))) {
      e.preventDefault();
      first.focus();
    }
  });
}

// Lets a non-button element that already has a click handler be used from
// the keyboard too (focusable, Enter/Space activate), and names it.
export function makeKeyboardClickable(node, label) {
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  if (label) node.setAttribute('aria-label', label);
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      node.click();
    }
  });
}

function closeAccountModal() {
  el('accountModal').classList.add('hidden');
  el('fieldPassword').value = '';
  editingId = null;
}

function findDuplicateAccount(riotId, excludeId) {
  const normalized = riotId.trim().toLowerCase();
  return accounts.find((a) => a.id !== excludeId && (a.riotId || '').trim().toLowerCase() === normalized);
}

async function saveAccountModal() {
  const accountType = el('fieldAccountType').value.trim() || 'Smurf';
  const riotId = el('fieldRiotId').value.trim();
  const region = el('fieldRegion').value;
  const email = el('fieldEmail').value.trim();
  const loginUsername = el('fieldLoginUsername').value.trim();
  const password = el('fieldPassword').value;
  const removePassword = el('fieldRemovePassword').checked;
  const goalTier = el('fieldGoalTier').value;
  const goalDivision = el('fieldGoalDivision').value;
  const notes = el('fieldNotes').value;
  commitTagInput(); // a tag typed but not yet entered still counts
  const tags = [...modalTags];

  if (!riotId.includes('#')) {
    alert('Riot ID must be in the form GameName#TAG (e.g. Faker#KR1).');
    return;
  }

  // Edits still get the old client-side prompt until the main process
  // enforces Account Identity on update too. Adds are decided by the main
  // process, which refuses with a reason instead.
  const dup = editingId && findDuplicateAccount(riotId, editingId);
  if (dup) {
    const dupType = dup.accountType || 'an existing account';
    if (!confirm(`"${riotId}" is already tracked (Account Type "${dupType}"). Add it again anyway?`)) return;
  }

  let targetId = editingId;
  if (editingId) {
    await window.api.updateAccount(editingId, { accountType, riotId, region, email, loginUsername, notes, tags });
  } else {
    const result = await window.api.addAccount({ accountType, riotId, region, email, loginUsername, notes, tags });
    if (!Array.isArray(result)) {
      alert(friendlyError(result && result.error));
      return;
    }
    setAccounts(result);
    targetId = accounts[accounts.length - 1].id;
  }

  // A typed password always wins over the checkbox — blank means "leave
  // whatever's saved alone", so setAccountPassword only needs to run when
  // there's actually a change to make.
  if (password || removePassword) {
    const pwResult = await window.api.setAccountPassword(targetId, password);
    if (!pwResult.ok) {
      alert(`Everything else saved, but the password didn't: ${pwResult.error}`);
    }
  }

  if (goalTier) {
    await window.api.setAccountGoal(targetId, goalTier, goalDivision);
  } else {
    await window.api.clearAccountGoal(targetId);
  }
  setAccounts(await window.api.getAccounts());

  closeAccountModal();
  render();
  refreshOne(targetId);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
// Generic "ⓘ" reveal — toggles the hidden hint text named in
// data-info-target, rather than the Settings screen showing every
// explanation up front whether or not anyone wants to read it right now.
function wireInfoButtons() {
  document.querySelectorAll('.info-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const target = document.getElementById(btn.dataset.infoTarget);
      if (target) target.classList.toggle('hidden');
    });
  });
}

function wireEvents() {
  wireInfoButtons();
  el('addBtn').addEventListener('click', () => openAccountModal(null));
  el('addFirstBtn').addEventListener('click', () => openAccountModal(null));
  el('refreshAllBtn').addEventListener('click', refreshAll);
  el('settingsBtn').addEventListener('click', openSettings);
  el('activeAccountSignOutBtn').addEventListener('click', signOutActiveAccount);
  el('densityToggleBtn').addEventListener('click', toggleDensity);

  el('accountCancelBtn').addEventListener('click', closeAccountModal);
  el('accountSaveBtn').addEventListener('click', saveAccountModal);
  el('fieldGoalTier').addEventListener('change', updateGoalDivisionField);
  el('settingsCancelBtn').addEventListener('click', closeSettings);
  el('settingsSaveBtn').addEventListener('click', saveSettings);

  el('openSettingsFromWarning').addEventListener('click', (e) => { e.preventDefault(); openSettings(); });
  el('devPortalLink').addEventListener('click', (e) => {
    e.preventDefault();
    window.api.openExternal('https://developer.riotgames.com/');
  });

  el('checkUpdateLink').addEventListener('click', async (e) => {
    e.preventDefault();
    el('updateCheckResult').textContent = ' checking…';
    const state = await window.api.checkForUpdate();
    // The real outcome arrives via the pushed update:status event; this is just
    // immediate acknowledgement plus the "you're on the latest" / dev-build case.
    if (state.status === 'idle') el('updateCheckResult').textContent = " you're up to date";
    else if (state.status === 'error') el('updateCheckResult').textContent = ' check failed';
    else el('updateCheckResult').textContent = '';
  });

  el('searchInput').addEventListener('input', (e) => {
    setSearchText(e.target.value.trim().toLowerCase());
    el('searchClearBtn').classList.toggle('hidden', !e.target.value);
    render();
  });
  el('searchClearBtn').addEventListener('click', () => {
    el('searchInput').value = '';
    setSearchText('');
    el('searchClearBtn').classList.add('hidden');
    el('searchInput').focus();
    render();
  });
  setupFilterPanel();
  setupTagEditor();
  setupAppearance();
  el('exportCsvBtn').addEventListener('click', exportCsv);
  el('findBtn').addEventListener('click', openFindModal);
  el('gameModalCloseBtn').addEventListener('click', () => closeOverlay(el('gameModal')));
  // Scoreboard / Gold / XP tabs: click, or arrow keys between them.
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
  el('findCloseBtn').addEventListener('click', () => el('findModal').classList.add('hidden'));
  el('findInput').addEventListener('input', (e) => renderFindResults(e.target.value));
  if (window.api.onTrayRefreshAll) window.api.onTrayRefreshAll(() => refreshAll());
  // Enter/Space on the active-account widget, when it links to a card.
  el('activeAccountWidget').addEventListener('keydown', (e) => {
    const widget = e.currentTarget;
    if (widget.onclick && e.target === widget && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      widget.onclick();
    }
  });
  el('sortBy').addEventListener('change', (e) => {
    sortBy = e.target.value;
    render();
  });

  el('masteryRefreshBtn').addEventListener('click', refreshMastery);
  el('exportBackupBtn').addEventListener('click', exportBackup);
  el('importBackupBtn').addEventListener('click', importBackup);
  el('openAutoBackupBtn').addEventListener('click', async () => {
    const result = await window.api.openAutoBackupFolder();
    if (!result.ok) alert("That folder isn't reachable right now (unplugged drive, permissions?).");
  });
  el('chooseAutoFolderBtn').addEventListener('click', chooseLocalFolder);
  el('undoLastRestoreBtn').addEventListener('click', handleUndoLastRestore);
  el('fieldLocalIncludePasswords').addEventListener('change', (e) => toggleLocalIncludePasswords(e.target.checked));
  el('setBackupPassphraseBtn').addEventListener('click', setBackupPassphrase);
  el('clearBackupPassphraseBtn').addEventListener('click', clearBackupPassphrase);
  el('fieldCloudBackupEnabled').addEventListener('change', (e) => toggleCloudBackupEnabled(e.target.checked));
  el('fieldCloudIncludePasswords').addEventListener('change', (e) => toggleCloudIncludePasswords(e.target.checked));
  el('chooseCloudFolderBtn').addEventListener('click', chooseCloudFolder);
  el('openCloudFolderBtn').addEventListener('click', async () => {
    const result = await window.api.openCloudBackupFolder();
    if (result.ok) return;
    alert(result.error === 'NO_FOLDER'
      ? 'Choose a cloud backup folder first.'
      : "That folder isn't reachable right now (unplugged drive, permissions?).");
  });
  el('cloudBackupNowBtn').addEventListener('click', cloudBackupNow);
  el('cloudRestoreBtn').addEventListener('click', cloudRestore);
  el('undoToastBtn').addEventListener('click', undoDelete);

  el('collectionCloseBtn').addEventListener('click', closeCollectionModal);
  el('collectionSearch').addEventListener('input', (e) => renderCollectionGrid(e.target.value));

  el('updateRestartBtn').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = 'Restarting…';
    await window.api.installUpdate();
  });

  // Close modals on overlay click / Escape — through each modal's own close
  // function where it has one, so e.g. a typed password is cleared and the
  // edit target reset, not just hidden.
  for (const overlay of document.querySelectorAll('.modal-overlay')) {
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeOverlay(overlay); });
  }
  setupModalFocus();
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-overlay:not(.hidden)').forEach(closeOverlay);
      return;
    }

    if (!(e.ctrlKey || e.metaKey)) return;

    // Zoom: fine while a modal's open (unlike the shortcuts below) since it
    // can't collide with typing in a form field.
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      adjustZoom(ZOOM_STEP);
      return;
    }
    if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      adjustZoom(-ZOOM_STEP);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      applyZoomLevel(0);
      return;
    }

    // Don't hijack these while a modal's open — the user's likely mid-form.
    if (document.querySelector('.modal-overlay:not(.hidden)')) return;

    const key = e.key.toLowerCase();
    if (key === 'f') {
      e.preventDefault();
      el('searchInput').focus();
      el('searchInput').select();
    } else if (key === 'n') {
      e.preventDefault();
      openAccountModal(null);
    } else if (key === 'r') {
      e.preventDefault();
      refreshAll();
    }
  });

  // Ctrl+scroll to zoom — same convention as browsers. { passive: false } is
  // required so preventDefault() can actually stop the page from scrolling
  // while zooming.
  document.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP);
  }, { passive: false });
}

init();
