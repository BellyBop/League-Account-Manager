// Loot on cards (see GLOSSARY.md): the crafting items read from the League
// Client while an Account is signed in, kept as account.loot and shown in a row
// beside BE/RP. settings.lootVisible picks which items show, for every card.
//
// Interface: buildLootBlock(account) for the card, sameLoot(a, b) for the
// signed-in mirror; setupLootChecklist() once
// at start-up and syncLootChecklist() when Settings opens.

import { el, settings, setSettings, escapeHtml, timeAgo } from './shared.js';
import { render } from './accountList.js';

// Checklist and row order. Keys must match LOOT_COUNT_KEYS in lib/loot.js.
const LOOT_ITEMS = [
  { key: 'orangeEssence', tag: 'OE', label: 'Orange Essence' },
  { key: 'mythicEssence', tag: 'ME', label: 'Mythic Essence' },
  { key: 'keys', tag: 'Keys', label: 'Keys' },
  { key: 'keyFragments', tag: 'Key frags', label: 'Key fragments' },
  { key: 'chests', tag: 'Chests', label: 'Chests' },
  { key: 'eventTokens', tag: 'Tokens', label: 'Event tokens' },
  { key: 'championShards', tag: 'Champ shards', label: 'Champion shards (count)' },
  { key: 'skinShards', tag: 'Skin shards', label: 'Skin shards (count)' },
];

// Same counts and token name (fetchedAt ignored), like sameInventory.
export function sameLoot(a, b) {
  if (!a || !b) return a === b;
  return a.eventTokenName === b.eventTokenName && LOOT_ITEMS.every((item) => a[item.key] === b[item.key]);
}

function lootVisibleKeys() {
  return Array.isArray(settings.lootVisible) ? settings.lootVisible : [];
}

function lootChip(tag, value, title) {
  const span = document.createElement('span');
  span.className = 'inv-item';
  span.innerHTML = `<span class="inv-tag">${escapeHtml(tag)}</span>${escapeHtml(value.toLocaleString())}`;
  if (title) span.title = title;
  return span;
}

// The ticked Loot items with a known count, or null when there is nothing to
// show (no Loot ever read, nothing ticked). Like the inventory row, the values
// are the last ones read and the tooltip says how long ago that was.
export function buildLootBlock(account) {
  const loot = account.loot;
  if (!loot) return null;
  const visible = lootVisibleKeys();
  const block = document.createElement('div');
  block.className = 'inventory-row loot-row';
  for (const item of LOOT_ITEMS) {
    if (!visible.includes(item.key) || typeof loot[item.key] !== 'number') continue;
    const isToken = item.key === 'eventTokens' && loot.eventTokenName;
    block.appendChild(lootChip(item.tag, loot[item.key], isToken ? loot.eventTokenName : item.label));
  }
  if (!block.children.length) return null;
  block.title = `Loot, read from the League Client while signed in to this account · updated ${timeAgo(loot.fetchedAt)}`;
  return block;
}

// --- Settings checklist ----------------------------------------------------------
// Saves the moment a box changes (like Appearance), and re-renders so every card
// follows straight away.
export function setupLootChecklist() {
  const box = el('lootChecklist');
  for (const item of LOOT_ITEMS) {
    const label = document.createElement('label');
    label.className = 'checkbox-row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.lootKey = item.key;
    input.addEventListener('change', saveLootChecklist);
    label.appendChild(input);
    label.appendChild(document.createTextNode(item.label));
    box.appendChild(label);
  }
  syncLootChecklist();
}

export function syncLootChecklist() {
  const visible = lootVisibleKeys();
  for (const label of el('lootChecklist').children) {
    const input = label.children[0];
    input.checked = visible.includes(input.dataset.lootKey);
  }
}

async function saveLootChecklist() {
  const lootVisible = [...el('lootChecklist').children]
    .map((label) => label.children[0])
    .filter((input) => input.checked)
    .map((input) => input.dataset.lootKey);
  setSettings({ ...settings, lootVisible });
  render();
  setSettings(await window.api.saveSettings({ lootVisible }));
}
