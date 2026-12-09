// ---------------------------------------------------------------------------
// The Account list: render() rebuilds every card in display order (filters,
// then the toolbar sort), with the empty / no-match states and the API key
// banner, and keeps the roster distribution widget in step.
//
// Interface: render(). The sort itself (compareBySort) stays inside.
// ---------------------------------------------------------------------------

import {
  el, accounts, cardsEl, escapeHtml, keyLooksMissing, sortBy, titleCase, entryActions,
} from './shared.js';
import { buildCard, captureNoteDrafts, restoreNoteDrafts } from './cards.js';
import { activeFilterCount, buildFilterTagRow, matchesFilters } from './filters.js';
import { renderStats, statsVisible } from './stats.js';

const emptyStateEl = el('emptyState');
const noMatchesEl = el('noMatches');
const keyWarningEl = el('keyWarning');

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
  entryActions.renderSignedInAccount();
  // The Stats tab reads the same Accounts and records: keep it current when
  // it's the view on screen (a refresh, an edit, a delete).
  if (statsVisible()) renderStats();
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
