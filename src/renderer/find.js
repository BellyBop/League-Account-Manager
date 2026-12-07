// Find a champion / skin across accounts: the Find modal, built from each
// account's League Client inventory.

import { el, accounts, champSquareUrl, skinArtUrl } from './shared.js';
import { jumpToCard } from './cards.js';
import { championById, championName, loadChampionCatalog } from './collection.js';
import { clearSearchAndFilters } from './filters.js';

// --- Find a champion / skin across accounts -----------------------------------
const FIND_MAX_RESULTS = 50;

function accountDisplayName(account) {
  return (account.cache && account.cache.ign) || account.riotId || account.accountType || 'Account';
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
  if (el('cards').querySelector(selector)) {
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

let findIndex = null;

export async function openFindModal() {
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

export function renderFindResults(query) {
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
