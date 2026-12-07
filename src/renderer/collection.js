// ---------------------------------------------------------------------------
// Champion catalog and the owned-collection modal (an Account's owned
// champions or skins, with a search box), opened from a card's inventory.
//
// Interface: loadChampionCatalog(), championName(id), championById (the
// catalog map), openCollectionModal(account, kind), renderCollectionGrid(query)
// for its search box, closeCollectionModal().
// ---------------------------------------------------------------------------

import { el, champSquareUrl, skinArtUrl } from './shared.js';

// Data Dragon champion list (numeric id -> { key, name }), for labelling an
// account's owned-champion / owned-skin ID lists. Pictures come from Community
// Dragon by numeric id and don't need this.
export let championById = new Map();
let collectionState = null; // { kind, ign, items } for the owned-collection modal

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

export function renderCollectionGrid(query) {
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

export function closeCollectionModal() {
  el('collectionModal').classList.add('hidden');
  collectionState = null;
}
