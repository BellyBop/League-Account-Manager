'use strict';

// ---------------------------------------------------------------------------
// Renderer: builds the account cards and wires up the modals.
// All privileged work (file IO, Riot API) goes through window.api (preload).
//
// Deliberately kept as one plain script rather than split into ES modules:
// this is loaded via win.loadFile() (a file:// origin), where Chromium's
// module loader hits CORS restrictions that a bundler or custom protocol
// would be needed to work around — not worth the added build complexity for
// this app's size.
// ---------------------------------------------------------------------------

const el = (id) => document.getElementById(id);
const cardsEl = el('cards');
const emptyStateEl = el('emptyState');
const noMatchesEl = el('noMatches');
const keyWarningEl = el('keyWarning');

let accounts = [];
// The API key itself never reaches the renderer — only apiKeySet /
// apiKeyFormatOk / apiKeyHint (see sanitizeSettingsForRenderer in
// ipc/settingsIpc.js).
let settings = { apiKeySet: false, apiKeyFormatOk: false, apiKeyHint: '', defaultRegion: 'oce', launchOnStartup: false };
let regions = {};
let editingId = null; // null => adding a new account
let mastery = null;
let searchText = '';
let filterType = '';
// Per-queue tier range, e.g. { solo: { min: 'DIAMOND', max: '' }, ... } —
// '' means unbounded. See matchesFilters / buildFilterPanel.
let filterRanks = emptyRankFilters();
// Tag filter: accounts with any (or all, per filterTagMode) of these tags.
let filterTags = [];
let filterTagMode = 'any';
// Tags being edited in the account modal (see setupTagEditor).
let modalTags = [];
let sortBy = ''; // '' = manual/drag order; see compareBySort below
let draggedAccountId = null;
let activeAccountStatus = null;
let appVersion = '';

// Data Dragon champion list (numeric id -> { key, name }), for labelling an
// account's owned-champion / owned-skin ID lists. Pictures come from Community
// Dragon by numeric id and don't need this.
let championById = new Map();
let collectionState = null; // { kind, ign, items } for the owned-collection modal

const ACTIVE_ACCOUNT_POLL_MS = 15000;

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
async function init() {
  regions = await window.api.getRegions();
  settings = await window.api.getSettings();
  // If the account list can't be read at all (e.g. the file is locked by
  // another program and couldn't be set aside — see getAccounts in
  // lib/store.js), say so and keep the rest of the app working, rather than
  // leaving a blank window that ignores every click.
  try {
    accounts = await window.api.getAccounts();
  } catch (e) {
    accounts = [];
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
  settings = await window.api.saveSettings({ compactView: !settings.compactView });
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
    settings = await window.api.saveSettings({ zoomLevel: clamped });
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
// The queues the filter panel and rank sorts cover — keys match the rank
// fields on account.cache (see lib/riotApi.js's fetchAccountData).
const RANK_QUEUES = [
  { key: 'solo', label: 'Solo/Duo' },
  { key: 'flex', label: 'Flex' },
  { key: 'fives', label: '5s' },
];
// Lowest to highest, Unranked below Iron — a range filter is just two
// indexes into this.
const FILTER_TIERS = [
  'UNRANKED', 'IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD',
  'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER',
];
const FILTER_STORAGE_KEY = 'accountFilters';

function emptyRankFilters() {
  return { solo: { min: '', max: '' }, flex: { min: '', max: '' }, fives: { min: '', max: '' } };
}

function queueTier(account, key) {
  return (account.cache && account.cache[key] && account.cache[key].tier) || 'UNRANKED';
}

function matchesRankFilters(account) {
  for (const { key } of RANK_QUEUES) {
    const { min, max } = filterRanks[key];
    if (!min && !max) continue;
    const idx = FILTER_TIERS.indexOf(queueTier(account, key));
    if (min && idx < FILTER_TIERS.indexOf(min)) return false;
    if (max && idx > FILTER_TIERS.indexOf(max)) return false;
  }
  return true;
}

function matchesTagFilter(account) {
  if (!filterTags.length) return true;
  const have = new Set(accountTags(account).map((t) => t.toLowerCase()));
  const want = filterTags.map((t) => t.toLowerCase());
  return filterTagMode === 'all' ? want.every((t) => have.has(t)) : want.some((t) => have.has(t));
}

function activeFilterCount() {
  let n = filterType ? 1 : 0;
  if (filterTags.length) n += 1;
  for (const { key } of RANK_QUEUES) if (filterRanks[key].min || filterRanks[key].max) n += 1;
  return n;
}

function matchesFilters(account) {
  if (filterType && account.label !== filterType) return false;
  if (!matchesRankFilters(account)) return false;
  if (!matchesTagFilter(account)) return false;
  if (!searchText) return true;
  const region = (regions[account.region] && regions[account.region].label) || account.region || '';
  const haystack = [
    account.label,
    account.riotId,
    account.email,
    account.loginUsername,
    account.notes,
    region,
    ...accountTags(account),
  ].join(' ').toLowerCase();
  return haystack.includes(searchText);
}

// Filter choices are a per-viewer convenience, so they're remembered in
// localStorage — wrapped, since a missing/blocked store just means defaults.
function loadSavedFilters() {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTER_STORAGE_KEY) || 'null');
    if (!saved) return;
    filterType = typeof saved.type === 'string' ? saved.type : '';
    filterTags = normalizeTagList(saved.tags);
    filterTagMode = saved.tagMode === 'all' ? 'all' : 'any';
    for (const { key } of RANK_QUEUES) {
      const r = (saved.ranks && saved.ranks[key]) || {};
      filterRanks[key] = {
        min: FILTER_TIERS.includes(r.min) ? r.min : '',
        max: FILTER_TIERS.includes(r.max) ? r.max : '',
      };
    }
  } catch (e) {
    // Fall back to no filters.
  }
}

function saveFilters() {
  try {
    localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify({ type: filterType, ranks: filterRanks, tags: filterTags, tagMode: filterTagMode }));
  } catch (e) {
    // Not persisted this time — the filters still apply for this session.
  }
}

function tierSelect(value, anyLabel, onChange) {
  const select = document.createElement('select');
  select.className = 'filter-select';
  const any = new Option(anyLabel, '');
  select.appendChild(any);
  for (const tier of FILTER_TIERS) select.appendChild(new Option(titleCase(tier), tier));
  select.value = value;
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

// One row per ranked queue: "Solo/Duo  [Any ▾] to [Any ▾]". Rebuilt on reset
// so every select reflects the cleared state.
function buildFilterRankRows() {
  const rows = el('filterRankRows');
  rows.innerHTML = '';
  for (const { key, label } of RANK_QUEUES) {
    const row = document.createElement('div');
    row.className = 'filter-row';
    const name = document.createElement('span');
    name.className = 'filter-row-label';
    name.textContent = label;
    const update = (bound) => (value) => {
      filterRanks[key][bound] = value;
      saveFilters();
      render();
    };
    const min = tierSelect(filterRanks[key].min, 'Lowest', update('min'));
    const max = tierSelect(filterRanks[key].max, 'Highest', update('max'));
    min.setAttribute('aria-label', `${label} minimum rank`);
    max.setAttribute('aria-label', `${label} maximum rank`);
    const to = document.createElement('span');
    to.className = 'filter-to';
    to.textContent = 'to';
    row.append(name, min, to, max);
    rows.appendChild(row);
  }
}

// Every tag in use (first spelling wins, case-insensitively), most-used
// first, plus any tag still selected in the filter so it can be cleared even
// after the last account using it drops it.
function allTagsInUse() {
  const counts = new Map();
  for (const account of accounts) {
    for (const tag of accountTags(account)) {
      const key = tag.toLowerCase();
      const entry = counts.get(key) || { tag, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    }
  }
  for (const tag of filterTags) {
    if (!counts.has(tag.toLowerCase())) counts.set(tag.toLowerCase(), { tag, count: 0 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)).map((e) => e.tag);
}

function isTagFiltered(tag) {
  return filterTags.some((t) => t.toLowerCase() === tag.toLowerCase());
}

function toggleTagFilter(tag) {
  filterTags = isTagFiltered(tag)
    ? filterTags.filter((t) => t.toLowerCase() !== tag.toLowerCase())
    : [...filterTags, tag];
  saveFilters();
  render();
}

// Rebuilt on every render(), since tags come and go as accounts are edited.
function buildFilterTagRow() {
  const row = el('filterTagRow');
  row.innerHTML = '';
  const tags = allTagsInUse();
  if (!tags.length) {
    const empty = document.createElement('span');
    empty.className = 'filter-tag-empty';
    empty.textContent = 'No tags yet — add some when editing an account.';
    row.appendChild(empty);
  }
  for (const tag of tags) {
    row.appendChild(tagChip(tag, { pressed: isTagFiltered(tag), onClick: () => toggleTagFilter(tag) }));
  }
  for (const btn of [el('filterTagModeAny'), el('filterTagModeAll')]) {
    btn.setAttribute('aria-checked', String(btn.dataset.mode === filterTagMode));
    btn.tabIndex = btn.dataset.mode === filterTagMode ? 0 : -1;
  }
}

function setFilterPanelOpen(open) {
  el('filterPanel').classList.toggle('hidden', !open);
  el('filterBtn').setAttribute('aria-expanded', String(open));
  if (open) el('filterType').focus();
}

function setupFilterPanel() {
  loadSavedFilters();
  el('filterType').value = filterType;
  buildFilterRankRows();

  el('filterBtn').addEventListener('click', () => {
    setFilterPanelOpen(el('filterPanel').classList.contains('hidden'));
  });
  el('filterType').addEventListener('change', (e) => {
    filterType = e.target.value;
    saveFilters();
    render();
  });
  for (const btn of [el('filterTagModeAny'), el('filterTagModeAll')]) {
    btn.addEventListener('click', () => {
      filterTagMode = btn.dataset.mode;
      saveFilters();
      render();
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const other = btn.id === 'filterTagModeAny' ? el('filterTagModeAll') : el('filterTagModeAny');
      other.click();
      other.focus();
    });
  }
  el('filterResetBtn').addEventListener('click', () => {
    filterType = '';
    filterTags = [];
    filterTagMode = 'any';
    filterRanks = emptyRankFilters();
    el('filterType').value = '';
    buildFilterRankRows();
    saveFilters();
    render();
  });
  // Close on an outside click or Escape, like any other popover.
  document.addEventListener('mousedown', (e) => {
    if (!el('filterPanel').classList.contains('hidden') && !e.target.closest('.filter-wrap')) setFilterPanelOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el('filterPanel').classList.contains('hidden')) {
      setFilterPanelOpen(false);
      el('filterBtn').focus();
    }
  });
}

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
    case 'label-asc': return (a.label || '').localeCompare(b.label || '');
    case 'label-desc': return (b.label || '').localeCompare(a.label || '');
    default: return 0; // manual order — stable sort leaves drag-order untouched
  }
}

// A textarea counts as a draft only if the user actually typed in it (its
// value differs from what it was rendered with — dataset.base, set in
// buildNotes). If the saved notes changed elsewhere since then (Edit dialog,
// backup restore), the saved version wins: comparing against the reloaded
// notes instead would put the old text back and a later "Save notes" would
// overwrite the newer notes with it.
function captureNoteDrafts() {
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

function restoreNoteDrafts(drafts) {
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

function render() {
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

async function toggleFavorite(account) {
  account.favorite = !account.favorite;
  await window.api.updateAccount(account.id, { favorite: account.favorite });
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

function buildCard(account) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.id = account.id;
  wireCardDragAndDrop(card, account.id);

  const data = account.cache;

  // ---- Head: profile icon, label, IGN, actions ----
  const head = document.createElement('div');
  head.className = 'card-head';

  // Dragging only makes sense in manual order — with a rank/label sort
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
    ${account.label ? `<span class="card-label">${escapeHtml(account.label)}</span><br>` : ''}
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
  const editBtn = button('✎', 'btn btn-ghost btn-small', () => openAccountModal(account.id));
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
    const goalBlock = buildGoalBlock(account);
    if (goalBlock) card.appendChild(goalBlock);
    const lpBlock = buildLastLpBlock(account);
    if (lpBlock) card.appendChild(lpBlock);
    card.appendChild(buildGames(data, account));
  }

  const invBlock = buildInventoryBlock(account);
  if (invBlock) card.appendChild(invBlock);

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
// lib/leagueClientApi.js), so it reflects the last time this account was
// signed in on this PC.

function standingKey(s) {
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
// Net LP line is a running total of only the games this app was actually
// open to capture live (see lib/lpLog.js) — so it can undercount on a day the
// app wasn't running the whole time. Shown together since they're both
// "how'd today go," but kept visually distinct (LP as a smaller sub-line) so
// that difference in completeness doesn't get lost.
function todayBadge(account) {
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
    const wl = todayDataIsCurrent(account) ? todayWinLossFor(account.sessionLP, key) : { wins: 0, losses: 0 };
    const net = todayNetLpFor(account.netLpToday, key);
    // Accent follows the day's LP when any was tracked, else its W/L.
    const trend = net && net.gamesCounted ? net.total : wl ? wl.wins - wl.losses : 0;
    badge.classList.toggle('today-up', trend > 0);
    badge.classList.toggle('today-down', trend < 0);
    body.innerHTML = `
      ${formatWinLossToday(wl)}
      ${formatNetLpToday(net)}
    `;
    badge.title = `W/L is every ${tab.name} game played today. Net LP only counts games this app was open to see start-to-finish on this PC.`;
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

// Same fallback for netLpToday saved as a single Solo-only total.
function todayNetLpFor(netLpToday, key) {
  if (!netLpToday) return null;
  if (netLpToday[key]) return netLpToday[key];
  if (key === 'solo' && typeof netLpToday.total === 'number') return netLpToday;
  return null;
}

// Stored numbers end up inside innerHTML below, and a stored account can
// come from a backup file — so anything that isn't a real number becomes
// null/0 here rather than being interpolated as-is.
function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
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
  return `<span class="lp-sub ${cls}">${sign}${total} LP${notes.length ? ' · ' + notes.join(', ') : ''}</span>`;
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
// lib/leagueClientApi.js) — only populated while this PC was signed into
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

function sameInventory(a, b) {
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
  } else if (inv.blueEssence == null && activeAccountStatus && activeAccountStatus.matchedAccountId === account.id) {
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

async function loadChampionCatalog() {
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
function champSquareUrl(championId) {
  return `https://cdn.communitydragon.org/latest/champion/${championId}/square`;
}

function skinArtUrl(championId, skinNum) {
  return `https://cdn.communitydragon.org/latest/champion/${championId}/tile/skin/${skinNum}`;
}

function championName(id) {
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

async function openCollectionModal(account, kind) {
  if (!championById.size) await loadChampionCatalog(); // retry if the launch load failed
  const ign = (account.cache && account.cache.ign) || account.riotId || account.label || 'account';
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
function queueName(queueId) {
  if (settings && Array.isArray(settings.fivesQueueIds) && settings.fivesQueueIds.includes(queueId)) return 'Ranked 5s';
  return QUEUE_NAMES[queueId] || 'Other queue';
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
    account.notes = textarea.value;
    textarea.dataset.base = textarea.value; // now the saved version — see captureNoteDrafts
    await window.api.updateAccount(account.id, { notes: textarea.value });
    saved.classList.add('show');
    setTimeout(() => saved.classList.remove('show'), 1500);
  });
  row.append(saved, saveBtn);
  block.appendChild(row);
  return block;
}

// ---------------------------------------------------------------------------
// Data fetching
// ---------------------------------------------------------------------------
async function refreshOne(id) {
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

async function refreshAll() {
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

async function signInAccount(id, btn) {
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
async function copyAccountPassword(id, btn) {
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

function timeAgo(ts) {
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
      accounts = await window.api.getAccounts();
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
function rankLabel(r) {
  const tier = typeof r.tier === 'string' ? titleCase(r.tier) : 'Unknown';
  return APEX_TIERS.includes(r.tier) || typeof r.division !== 'string' ? tier : `${tier} ${r.division}`;
}

// Which ranked queue an LP change came from, for labelling it. Entries
// logged before Flex/5s were tracked have no `queue` — back then only
// Solo/Duo was ever captured, so that's what they are.
const LP_QUEUE_NAMES = { solo: 'Solo/Duo', flex: 'Flex', fives: '5s' };
function lpDeltaQueueName(delta) {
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
    signedIn = status.matchedLabel ? `${status.ign} (${status.matchedLabel})` : status.ign;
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

function trayTodayText(account) {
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
    const net = todayNetLpFor(account.netLpToday, key);
    if (net) {
      lp += finiteOrNull(net.total) || 0;
      lpGames += finiteOrNull(net.gamesCounted) || 0;
    }
  }
  const lpText = lpGames ? `${lp > 0 ? '+' : ''}${lp} LP` : '';
  if (!wins && !losses) return lpText || 'no ranked games yet';
  return `${wins}W ${losses}L${lpText ? ` · ${lpText}` : ''}`;
}

// --- Live game panel ----------------------------------------------------------
// Under the active-account widget, only for the account signed in on this
// PC: champ select (your team + enemy picks) or the game in progress (all
// ten players), with ranks. Shown only in those phases.
const LIVE_PHASES = new Set(['ChampSelect', 'GameStart', 'InProgress', 'Reconnect']);
const CHAMP_SELECT_POLL_MS = 5000;
let liveRequest = 0;
let liveTimer = null;
let liveClockTimer = null;
let liveRunning = false;
let liveRerun = false;

async function updateLivePanel() {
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

  nameEl.textContent = status.matchedLabel ? `${status.ign} — ${status.matchedLabel}` : `${status.ign} (not tracked)`;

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

function jumpToCard(accountId) {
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

  accounts = await window.api.getAccounts();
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
  accounts = await window.api.getAccounts();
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
function updateBackupPassphraseUI() {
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
function updateBackupStatusHints() {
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

async function setBackupPassphrase() {
  const value = await promptPassphrase({
    mode: 'set',
    title: settings.backupPassphraseSet ? 'Change backup passphrase' : 'Set a backup passphrase',
    hint: 'This encrypts passwords inside local and cloud backups alike. This PC keeps an encrypted copy so scheduled backups can use it, but it is never inside a backup file — keep it in your head (or a real password manager), since losing it means losing the passwords in every backup made with it, old and new.',
  });
  if (value === null) return;

  const result = await window.api.setBackupPassphrase(value);
  if (result.ok) {
    settings = { ...settings, backupPassphraseSet: true };
    updateBackupPassphraseUI();
  } else {
    alert(`Couldn't set passphrase: ${result.error}`);
  }
}

async function clearBackupPassphrase() {
  if (!(await confirmModal('Remove the saved backup passphrase? Local and cloud backups will both stop including passwords until you set a new one.'))) return;
  await window.api.clearBackupPassphrase();
  settings = { ...settings, backupPassphraseSet: false, localBackupIncludePasswords: false, cloudBackupIncludePasswords: false };
  el('fieldLocalIncludePasswords').checked = false;
  el('fieldCloudIncludePasswords').checked = false;
  updateBackupPassphraseUI();
}

function updateCloudBackupUI() {
  const folder = settings.cloudBackupFolder;
  el('cloudFolderHint').textContent = folder ? `Backing up to: ${folder}` : 'No folder chosen yet.';

  el('cloudLastBackupHint').textContent = settings.cloudBackupEnabled
    ? `Last cloud backup: ${timeAgo(settings.lastCloudBackupAt)}`
    : 'Cloud backup is off.';
}

async function chooseCloudFolder() {
  const result = await window.api.chooseCloudBackupFolder();
  if (result.ok) {
    settings = { ...settings, cloudBackupFolder: result.folder };
    updateCloudBackupUI();
  } else if (result.error !== 'CANCELED') {
    alert(`Couldn't set that folder: ${result.error}`);
  }
}

// Same shape as chooseCloudFolder — an empty localBackupFolder just means
// "the built-in auto-backups folder", so there's nothing to show/choose
// differently here besides which path that resolves to.
function updateLocalFolderUI() {
  el('localFolderHint').textContent = settings.localBackupFolder
    ? `Backing up to: ${settings.localBackupFolder}`
    : 'Backing up to the built-in folder.';
}

async function chooseLocalFolder() {
  const result = await window.api.chooseAutoBackupFolder();
  if (result.ok) {
    settings = { ...settings, localBackupFolder: result.folder };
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
  settings = { ...settings, lastCloudBackupAt: Date.now() };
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

  accounts = await window.api.getAccounts();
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

async function deleteAccount(id) {
  const index = accounts.findIndex((a) => a.id === id);
  if (index === -1) return;
  const account = accounts[index];

  // Only one undo slot — a prior pending delete just becomes permanent.
  if (pendingUndo) clearTimeout(pendingUndo.timeoutId);

  accounts = await window.api.deleteAccount(id);
  render();

  const timeoutId = setTimeout(() => {
    pendingUndo = null;
    el('undoToast').classList.add('hidden');
  }, UNDO_WINDOW_MS);
  pendingUndo = { account, index, timeoutId };

  const name = account.label || account.riotId || 'Account';
  el('undoToastText').textContent = `${name} deleted.`;
  el('undoToast').classList.remove('hidden');
}

async function undoDelete() {
  if (!pendingUndo) return;
  clearTimeout(pendingUndo.timeoutId);
  const { account, index } = pendingUndo;
  pendingUndo = null;
  el('undoToast').classList.add('hidden');

  accounts = await window.api.restoreAccount(account, index);
  render();
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------
function openAccountModal(id) {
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
    el('fieldLabel').value = a.label || 'Smurf';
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
    el('fieldLabel').value = 'Smurf';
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
  el('fieldLabel').focus();
}

const APEX_TIERS = ['MASTER', 'GRANDMASTER', 'CHALLENGER'];

function updateGoalDivisionField() {
  const tier = el('fieldGoalTier').value;
  el('fieldGoalDivision').disabled = !tier || APEX_TIERS.includes(tier);
}

// Mirrors lib/tags.js normalizeTags (the main process re-checks on save):
// trimmed, whitespace collapsed, max 24 chars, no case-insensitive dupes,
// at most 12.
const MAX_TAG_LENGTH = 24;
const MAX_TAGS = 12;

function normalizeTagList(input) {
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

function accountTags(account) {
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
function tagChip(tag, { pressed, onClick } = {}) {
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

// --- Playtime today -------------------------------------------------------

function localTodayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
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

// --- Appearance ---------------------------------------------------------------
// Must match ACCENT_COLORS / THEMES in ipc/settingsIpc.js and the
// :root[data-accent] / [data-theme] blocks in styles.css.
const ACCENTS = [
  { key: 'gold', label: 'Gold', color: '#c8aa6e' },
  { key: 'blue', label: 'Blue', color: '#4fb3e8' },
  { key: 'purple', label: 'Purple', color: '#b07ce8' },
  { key: 'green', label: 'Green', color: '#4cc38a' },
  { key: 'red', label: 'Red', color: '#e8707a' },
  { key: 'pink', label: 'Pink', color: '#e879b9' },
];
const THEME_KEYS = ['dark', 'midnight', 'slate'];

function applyAppearance() {
  const root = document.documentElement;
  const accent = ACCENTS.some((a) => a.key === settings.accentColor) ? settings.accentColor : 'gold';
  const theme = THEME_KEYS.includes(settings.theme) ? settings.theme : 'dark';
  root.dataset.accent = accent;
  root.dataset.theme = theme;
}

function syncAppearancePickers() {
  const current = settings.accentColor || 'gold';
  for (const sw of el('accentSwatches').children) {
    const on = sw.dataset.accent === current;
    sw.setAttribute('aria-checked', String(on));
    sw.tabIndex = on ? 0 : -1;
  }
  el('fieldTheme').value = THEME_KEYS.includes(settings.theme) ? settings.theme : 'dark';
}

// Appearance saves the moment it's picked (like Compact view), not on the
// Settings Save button, so it previews live.
async function setAppearance(changes) {
  settings = { ...settings, ...changes };
  applyAppearance();
  syncAppearancePickers();
  settings = await window.api.saveSettings(changes);
}

function setupAppearance() {
  const box = el('accentSwatches');
  for (const accent of ACCENTS) {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'swatch';
    sw.dataset.accent = accent.key;
    sw.style.setProperty('--swatch', accent.color);
    sw.setAttribute('role', 'radio');
    sw.setAttribute('aria-label', accent.label);
    sw.title = accent.label;
    sw.addEventListener('click', () => setAppearance({ accentColor: accent.key }));
    sw.addEventListener('keydown', (e) => {
      const keys = ACCENTS.map((a) => a.key);
      const i = keys.indexOf(accent.key);
      let next = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = keys[(i + 1) % keys.length];
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = keys[(i - 1 + keys.length) % keys.length];
      if (!next) return;
      e.preventDefault();
      setAppearance({ accentColor: next });
      const target = [...box.children].find((c) => c.dataset.accent === next);
      if (target) target.focus();
    });
    box.appendChild(sw);
  }
  el('fieldTheme').addEventListener('change', (e) => setAppearance({ theme: e.target.value }));
  syncAppearancePickers();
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

// --- Find a champion / skin across accounts -----------------------------------
const FIND_MAX_RESULTS = 50;

function accountDisplayName(account) {
  return (account.cache && account.cache.ign) || account.riotId || account.label || 'Account';
}

// Everything any account owns, keyed by champion/skin, with who owns it.
// Ownership only exists for accounts that have been signed in on this PC
// (it comes from the League Client), so that's tracked too.
// An account's champions/skins only count as known once they've actually
// loaded from the client — a wallet-only read stores empty lists, and
// treating those as "owns nothing" would make Find answer "not on <account>"
// for everything.
function inventoryKnown(inv) {
  if (!inv) return { champions: false, skins: false };
  const champIds = Array.isArray(inv.ownedChampionIds) ? inv.ownedChampionIds : [];
  const skins = Array.isArray(inv.ownedSkins) ? inv.ownedSkins : [];
  return {
    champions: inv.championsOwned != null || champIds.length > 0,
    skins: inv.skinsLoaded === true || skins.length > 0,
  };
}

function buildOwnershipIndex() {
  const items = new Map();
  const withData = [];
  const withChampions = [];
  const withSkins = [];
  // Owners per item are a Set: a repeated entry in one inventory must not
  // list the same account twice.
  const addOwner = (key, make, account) => {
    if (!items.has(key)) items.set(key, { ...make(), owners: new Set() });
    items.get(key).owners.add(account);
  };
  for (const account of accounts) {
    const inv = account.inventory;
    const known = inventoryKnown(inv);
    if (!known.champions && !known.skins) continue;
    withData.push(account);
    if (known.champions) withChampions.push(account);
    if (known.skins) withSkins.push(account);
    for (const id of known.champions ? inv.ownedChampionIds || [] : []) {
      addOwner(`c:${id}`, () => ({ kind: 'champion', name: championName(id) || `Champion ${id}`, sub: 'Champion', img: champSquareUrl(id) }), account);
    }
    for (const skin of known.skins ? inv.ownedSkins || [] : []) {
      if (!skin || skin.id == null) continue;
      addOwner(`s:${skin.id}`, () => {
        const championId = skin.championId != null ? skin.championId : Math.floor(skin.id / 1000);
        const champ = championName(championId);
        return {
          kind: 'skin',
          name: skin.name || (champ ? `${champ} skin` : `Skin ${skin.id}`),
          sub: champ ? `${champ} skin` : 'Skin',
          champ: champ || '',
          img: championId > 0 && championId < 3000 ? skinArtUrl(championId, skin.id % 1000) : null,
        };
      }, account);
    }
  }
  return {
    items: [...items.values()].map((it) => ({ ...it, owners: [...it.owners] })),
    withData,
    withChampions,
    withSkins,
  };
}

// Owner chip → that account's card. If the card is hidden by the search box
// or filters, say so and offer to clear them, rather than closing the dialog
// and silently doing nothing.
function goToAccountFromFind(account) {
  const selector = `[data-id="${CSS.escape(String(account.id))}"]`;
  if (cardsEl.querySelector(selector)) {
    el('findModal').classList.add('hidden');
    jumpToCard(account.id);
    return;
  }
  const hint = el('findCoverage');
  hint.textContent = `${accountDisplayName(account)} is hidden by your search or filters. `;
  const reveal = document.createElement('button');
  reveal.type = 'button';
  reveal.className = 'btn btn-ghost btn-small';
  reveal.textContent = 'Clear them and go there';
  reveal.addEventListener('click', () => {
    clearSearchAndFilters();
    el('findModal').classList.add('hidden');
    jumpToCard(account.id);
  });
  hint.appendChild(reveal);
  reveal.focus();
}

function clearSearchAndFilters() {
  searchText = '';
  el('searchInput').value = '';
  el('searchClearBtn').classList.add('hidden');
  filterType = '';
  filterTags = [];
  filterTagMode = 'any';
  filterRanks = emptyRankFilters();
  el('filterType').value = '';
  buildFilterRankRows();
  saveFilters();
  render();
}

let findIndex = null;

async function openFindModal() {
  if (!championById.size) await loadChampionCatalog();
  findIndex = buildOwnershipIndex();
  const total = accounts.length;
  const have = findIndex.withData.length;
  el('findCoverage').textContent = have === total
    ? `Searching all ${total} account${total === 1 ? '' : 's'}.`
    : `Searching ${have} of ${total} accounts — the others' champions and skins load once you sign into them on this PC.`;
  el('findInput').value = '';
  el('findModal').classList.remove('hidden');
  renderFindResults('');
  el('findInput').focus();
}

function findMatches(query) {
  const q = query.trim().toLowerCase();
  if (!q || !findIndex) return [];
  return findIndex.items
    .filter((it) => it.name.toLowerCase().includes(q) || (it.champ && it.champ.toLowerCase().includes(q)))
    .sort((a, b) =>
      (a.kind === b.kind ? 0 : a.kind === 'champion' ? -1 : 1)
      || (a.champ || a.name).localeCompare(b.champ || b.name)
      || a.name.localeCompare(b.name));
}

function renderFindResults(query) {
  const box = el('findResults');
  box.innerHTML = '';
  const note = (text) => {
    const div = document.createElement('div');
    div.className = 'find-empty';
    div.textContent = text;
    box.appendChild(div);
  };
  if (!findIndex || !findIndex.withData.length) {
    note('No collection data yet — sign into an account in the League Client on this PC and its champions and skins appear here.');
    return;
  }
  if (!query.trim()) {
    note('Type a champion or skin name.');
    return;
  }
  const matches = findMatches(query);
  if (!matches.length) {
    note('None of your accounts own anything matching that.');
    return;
  }
  for (const it of matches.slice(0, FIND_MAX_RESULTS)) {
    const row = document.createElement('div');
    row.className = `find-item${it.kind === 'skin' ? ' skin' : ''}`;
    if (it.img) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', () => { img.style.visibility = 'hidden'; });
      img.src = it.img;
      row.appendChild(img);
    }
    const info = document.createElement('div');
    info.className = 'find-info';
    const name = document.createElement('span');
    name.className = 'find-name';
    name.textContent = it.name;
    const sub = document.createElement('span');
    sub.className = 'find-sub';
    sub.textContent = it.sub;
    const owners = document.createElement('div');
    owners.className = 'find-owners';
    for (const account of it.owners) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'find-owner';
      chip.textContent = accountDisplayName(account);
      chip.title = 'Go to this account';
      chip.addEventListener('click', () => goToAccountFromFind(account));
      owners.appendChild(chip);
    }
    // Only accounts whose champions (or skins) are actually known can be
    // said not to own this.
    const knownForKind = it.kind === 'skin' ? findIndex.withSkins : findIndex.withChampions;
    const missing = knownForKind.filter((a) => !it.owners.includes(a));
    if (missing.length) {
      const m = document.createElement('span');
      m.className = 'find-missing';
      m.textContent = missing.length <= 3
        ? `not on ${missing.map(accountDisplayName).join(', ')}`
        : `not on ${missing.length} other accounts`;
      owners.appendChild(m);
    }
    info.append(name, sub, owners);
    row.appendChild(info);
    box.appendChild(row);
  }
  if (matches.length > FIND_MAX_RESULTS) note(`Showing the first ${FIND_MAX_RESULTS} of ${matches.length} — type more to narrow it down.`);
}

// --- Game details popup ----------------------------------------------------
// Opens immediately with a loading line, then fills in from riot:matchDetails
// (one match-v5 call, cached for the session in the main process). Every
// value from the API goes in through textContent / src, never innerHTML.
let gameModalRequest = 0;
// The open popup: which account/game, its scoreboard and (once a graph tab
// has been opened) its timeline, and which tab is showing.
let gameView = null; // { account, game, match, timeline, timelineError, view }

function formatClock(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatThousands(n) {
  const v = Number(n) || 0;
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
}

const POSITION_NAMES = { TOP: 'Top', JUNGLE: 'Jungle', MIDDLE: 'Mid', BOTTOM: 'Bot', UTILITY: 'Support' };

function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text;
  return n;
}

function icon(src, className, alt = '') {
  if (!src) return node('span', `empty${className ? ' ' + className : ''}`);
  const img = document.createElement('img');
  if (className) img.className = className;
  img.alt = alt;
  img.loading = 'lazy';
  img.addEventListener('error', () => { img.style.visibility = 'hidden'; });
  img.src = src;
  return img;
}

async function openGameModal(account, game) {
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
async function setGameView(view) {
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
    const result = await gameView.timelinePromise;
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

function signedK(v) {
  const n = Number(v) || 0;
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
    .map((p) => ({ minute: Number(p.minute) || 0, value: Number(p[metric]) || 0 }));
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

function renderGameDetails(match) {
  const body = el('gameModalBody');
  body.innerHTML = '';
  const players = Array.isArray(match.players) ? match.players : [];
  const maxDamage = Math.max(1, ...players.map((p) => Number(p.damage) || 0));
  const minutes = Math.max(1, (Number(match.durationSec) || 0) / 60);
  const me = players.find((p) => p.isMe);
  // The account's own team first.
  const teams = [...(Array.isArray(match.teams) ? match.teams : [])]
    .sort((a, b) => (me && a.teamId === me.teamId ? -1 : me && b.teamId === me.teamId ? 1 : a.teamId - b.teamId));

  for (const team of teams) {
    const section = node('section', 'game-team');
    const remake = players.some((p) => p.teamId === team.teamId && p.remake);
    const head = node('div', `game-team-head ${remake ? '' : team.win ? 'win' : 'loss'}`);
    head.appendChild(node('span', 'game-team-result', `${remake ? 'Remake' : team.win ? 'Victory' : 'Defeat'} · ${team.teamId === 100 ? 'Blue' : 'Red'} side`));
    head.appendChild(node('span', null, `${team.kills} kills`));
    head.appendChild(node('span', null, `${formatThousands(team.gold)} gold`));
    head.appendChild(node('span', null, `Towers ${team.towers}`));
    head.appendChild(node('span', null, `Dragons ${team.dragons}`));
    head.appendChild(node('span', null, `Barons ${team.barons}`));
    section.appendChild(head);

    const cols = node('div', 'game-cols');
    for (const label of ['', 'Player', 'KDA', 'CS', 'Damage', 'Gold', 'Vis', 'Items']) cols.appendChild(node('span', null, label));
    cols.setAttribute('aria-hidden', 'true');
    section.appendChild(cols);

    for (const p of players.filter((x) => x.teamId === team.teamId)) {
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

const MODAL_CLOSERS = {
  accountModal: () => closeAccountModal(),
  settingsModal: () => closeSettings(),
  collectionModal: () => closeCollectionModal(),
  gameModal: () => { gameModalRequest += 1; gameView = null; el('gameModal').classList.add('hidden'); },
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
function makeKeyboardClickable(node, label) {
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
  const label = el('fieldLabel').value.trim() || 'Smurf';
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

  const dup = findDuplicateAccount(riotId, editingId);
  if (dup) {
    const dupLabel = dup.label || 'an existing account';
    if (!confirm(`"${riotId}" is already tracked (labeled "${dupLabel}"). Add it again anyway?`)) return;
  }

  let targetId = editingId;
  if (editingId) {
    await window.api.updateAccount(editingId, { label, riotId, region, email, loginUsername, notes, tags });
  } else {
    accounts = await window.api.addAccount({ label, riotId, region, email, loginUsername, notes, tags });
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
  accounts = await window.api.getAccounts();

  closeAccountModal();
  render();
  refreshOne(targetId);
}

function openSettings() {
  // Write-only: the saved key is never shown, just recognisable by its end.
  el('fieldApiKey').value = '';
  el('fieldApiKey').placeholder = settings.apiKeySet
    ? `Key saved (ends …${settings.apiKeyHint}) — paste a new one to replace it`
    : 'RGAPI-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx';
  el('fieldDefaultRegion').value = settings.defaultRegion || 'oce';
  el('fieldLaunchOnStartup').checked = !!settings.launchOnStartup;
  el('fieldAutoUpdate').checked = settings.autoUpdateCheck !== false;
  el('fieldCloseToTray').checked = !!settings.closeToTray;
  syncAppearancePickers();
  el('fieldLocalIncludePasswords').checked = !!settings.localBackupIncludePasswords;
  el('fieldCloudBackupEnabled').checked = !!settings.cloudBackupEnabled;
  el('fieldCloudIncludePasswords').checked = !!settings.cloudBackupIncludePasswords;
  updateBackupPassphraseUI();
  updateLocalFolderUI();
  updateCloudBackupUI();
  el('settingsVersion').textContent = appVersion ? `Version ${appVersion} · ` : '';
  el('updateCheckResult').textContent = '';
  el('settingsModal').classList.remove('hidden');
  el('fieldApiKey').focus();
}

function closeSettings() {
  el('settingsModal').classList.add('hidden');
}

// Cloud backup's enable toggle and "include passwords" toggle persist the
// instant they're changed, same as the folder picker and passphrase buttons
// next to them — NOT deferred to the modal's Save button like apiKey/region
// below. They used to be deferred, which meant clicking "Back up now" (a
// separate, immediate action) right after ticking one of these but before
// hitting Save would silently run against whatever was still on disk — e.g.
// "include passwords" reads as off, no error, no warning, just a backup that
// quietly has no passwords in it. Immediate persistence makes every control
// in this section behave the same way: what you see checked is what's saved.
async function toggleCloudBackupEnabled(checked) {
  if (checked && !settings.cloudBackupFolder) {
    alert('Choose a cloud backup folder first.');
    el('fieldCloudBackupEnabled').checked = false;
    return;
  }
  settings = await window.api.saveSettings({ cloudBackupEnabled: checked });
  updateCloudBackupUI();
}

// Local and cloud "include passwords" toggles both gate on the same shared
// passphrase (see updateBackupPassphraseUI) — ticking either one prompts to
// set it if it isn't already, same immediate-persist reasoning as above.
async function toggleLocalIncludePasswords(checked) {
  if (checked && !settings.backupPassphraseSet) {
    await setBackupPassphrase();
    if (!settings.backupPassphraseSet) {
      el('fieldLocalIncludePasswords').checked = false;
      return;
    }
  }
  settings = await window.api.saveSettings({ localBackupIncludePasswords: checked });
  updateBackupStatusHints();
}

async function toggleCloudIncludePasswords(checked) {
  if (checked && !settings.backupPassphraseSet) {
    await setBackupPassphrase();
    if (!settings.backupPassphraseSet) {
      el('fieldCloudIncludePasswords').checked = false;
      return; // passphrase setup was cancelled/failed — leave the setting off
    }
  }
  settings = await window.api.saveSettings({ cloudBackupIncludePasswords: checked });
  updateCloudBackupUI();
  updateBackupStatusHints();
}

async function saveSettings() {
  const apiKey = el('fieldApiKey').value.trim();
  const defaultRegion = el('fieldDefaultRegion').value;
  const launchOnStartup = el('fieldLaunchOnStartup').checked;
  const autoUpdateCheck = el('fieldAutoUpdate').checked;
  // An empty field means "keep the saved key" (it's never pre-filled).
  const keyChanged = apiKey !== '';
  const closeToTray = el('fieldCloseToTray').checked;
  const changes = { defaultRegion, launchOnStartup, autoUpdateCheck, closeToTray };
  if (keyChanged) changes.apiKey = apiKey;

  settings = await window.api.saveSettings(changes);
  closeSettings();

  if (keyChanged && apiKey) {
    // A brand-new key: drop every stale "key expired" error left over from the
    // old one straight away so the banner and cards stop claiming the key is
    // dead the moment a fresh one goes in.
    keyKnownGood = false;
    for (const account of accounts) {
      if (account._error === 'EXPIRED_KEY' || account._error === 'NO_KEY') account._error = null;
    }
    render();

    // Best-effort fast path only: confirm a good key quickly so the banner
    // can drop before any per-account refresh even starts. A negative result
    // here is NOT proof the key is dead — confirmed live that Riot's edge can
    // flat-out 401 a freshly (re)issued key for a stretch and then accept the
    // exact same key moments later with nothing else changed — so this must
    // never short-circuit the real refresh below. refreshAll()'s actual
    // per-account fetches are the source of truth and will set keyKnownGood
    // themselves the moment one succeeds; this just tries to beat them to it.
    const check = await window.api.validateApiKey();
    if (check.ok) keyKnownGood = true;
  }

  render();
  refreshAll();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function button(text, className, onClick) {
  const b = document.createElement('button');
  b.className = className;
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function titleCase(s) {
  return s ? s.charAt(0) + s.slice(1).toLowerCase() : s;
}

function friendlyError(code) {
  switch (code) {
    case 'EXPIRED_KEY':
    case 'NO_KEY':
      return 'API key missing or expired — open Settings and paste a fresh key.';
    case 'NOT_FOUND':
      return 'Account not found. Check the Riot ID and region.';
    case 'BAD_RIOT_ID':
      return 'Riot ID must look like GameName#TAG.';
    case 'RATE_LIMITED':
      return 'Rate limited by Riot. Wait a moment and refresh again.';
    case 'TIMEOUT':
      return 'Riot took too long to respond. Refresh again in a moment.';
    default:
      // A malformed cached puuid causes this (Riot 400s "Exception decrypting
      // <puuid>" on every by-puuid call) — the app already re-resolves and
      // retries once automatically (see fetchAccountData in lib/riotApi.js), so this
      // only ever reaches the UI if that retry also failed.
      if (code && /exception decrypting/i.test(code)) {
        return 'Riot API hiccup resolving this account — wait a moment and refresh again.';
      }
      return code || 'Something went wrong.';
  }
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
    searchText = e.target.value.trim().toLowerCase();
    el('searchClearBtn').classList.toggle('hidden', !e.target.value);
    render();
  });
  el('searchClearBtn').addEventListener('click', () => {
    el('searchInput').value = '';
    searchText = '';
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
