// Filters: the search box text, the filter panel (type, per-queue rank range,
// tags) and its localStorage persistence. render() asks matchesFilters /
// activeFilterCount / buildFilterTagRow; the rest stays in here.

import { el, accounts, regions, titleCase } from './shared.js';
import { render, normalizeTagList, accountTags, tagChip } from '../renderer.js';

let searchText = '';
let filterType = '';
// Per-queue tier range, e.g. { solo: { min: 'DIAMOND', max: '' }, ... } —
// '' means unbounded. See matchesFilters / buildFilterPanel.
let filterRanks = emptyRankFilters();
// Tag filter: accounts with any (or all, per filterTagMode) of these tags.
let filterTags = [];
let filterTagMode = 'any';

export function setSearchText(value) { searchText = value; }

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

export function activeFilterCount() {
  let n = filterType ? 1 : 0;
  if (filterTags.length) n += 1;
  for (const { key } of RANK_QUEUES) if (filterRanks[key].min || filterRanks[key].max) n += 1;
  return n;
}

export function matchesFilters(account) {
  if (filterType && account.accountType !== filterType) return false;
  if (!matchesRankFilters(account)) return false;
  if (!matchesTagFilter(account)) return false;
  if (!searchText) return true;
  const region = (regions[account.region] && regions[account.region].label) || account.region || '';
  const haystack = [
    account.accountType,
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
export function allTagsInUse() {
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

export function isTagFiltered(tag) {
  return filterTags.some((t) => t.toLowerCase() === tag.toLowerCase());
}

export function toggleTagFilter(tag) {
  filterTags = isTagFiltered(tag)
    ? filterTags.filter((t) => t.toLowerCase() !== tag.toLowerCase())
    : [...filterTags, tag];
  saveFilters();
  render();
}

// Rebuilt on every render(), since tags come and go as accounts are edited.
export function buildFilterTagRow() {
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

export function setupFilterPanel() {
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

export function clearSearchAndFilters() {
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

