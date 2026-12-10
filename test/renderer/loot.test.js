'use strict';

// Loot on cards (GLOSSARY.md): the row beside BE/RP, and the Settings
// checklist (settings.lootVisible) that decides which items it shows.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const loot = (extra = {}) => ({
  orangeEssence: 1250, mythicEssence: 10, keys: 0, keyFragments: 2, chests: 1,
  eventTokens: 640, eventTokenName: 'Spirit <b>Blossom</b>', championShards: 4, skinShards: 5,
  fetchedAt: Date.now() - 3 * 3600 * 1000, ...extra,
});
test('the renderer lists the same Loot items as the main process, in the same order', () => {
  const { LOOT_COUNT_KEYS } = require('../../lib/loot');
  const R = loadRenderer();
  assert.deepEqual([...R.run('LOOT_ITEMS.map((i) => i.key)')], LOOT_COUNT_KEYS);
});

test('the Loot row on a card', async (t) => {
  const R = loadRenderer();

  await t.test('shows only the ticked items, in checklist order, 0 included', () => {
    R.run("settings = { lootVisible: ['keys', 'orangeEssence', 'skinShards'] }");
    const block = R.buildLootBlock({ id: 'a', loot: loot() });
    assert.equal(block.children.length, 3);
    const html = block.children.map((c) => c.innerHTML).join('|');
    assert.match(html, /OE<\/span>1,250\|.*Keys<\/span>0\|.*Skin shards<\/span>5/);
    assert.match(block.title, /updated 3h ago/);
  });

  await t.test('hides when the Account has no Loot, or nothing ticked has a count', () => {
    R.run("settings = { lootVisible: ['keys'] }");
    assert.equal(R.buildLootBlock({ id: 'a' }), null, 'never read on this PC: no row, not zeros');
    assert.equal(R.buildLootBlock({ id: 'a', loot: loot({ keys: null }) }), null);
    R.run('settings = { lootVisible: [] }');
    assert.equal(R.buildLootBlock({ id: 'a', loot: loot() }), null);
  });

  await t.test('the event token chip carries its escaped name; no event token, no chip', () => {
    R.run("settings = { lootVisible: ['eventTokens'] }");
    const [chip] = R.buildLootBlock({ id: 'a', loot: loot() }).children;
    assert.match(chip.innerHTML, /Tokens<\/span>640/);
    assert.equal(chip.title, 'Spirit <b>Blossom</b>', 'title is text, not HTML');
    assert.equal(R.buildLootBlock({ id: 'a', loot: loot({ eventTokens: null, eventTokenName: null }) }), null);
  });

  await t.test('a card for an Account with Loot carries the row', () => {
    R.run("settings = { apiKeySet: true, apiKeyFormatOk: true, lootVisible: ['chests'] }");
    const card = R.buildCard({ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', notes: '', tags: [], lpLog: [], cache: null, loot: loot() });
    assert.equal(card.querySelectorAll('.loot-row').length, 1);
  });
});

test('fresh Loot from the signed-in poll lands on the matched card without a reload', async () => {
  let status = null;
  const R = loadRenderer(
    { getActiveAccountStatus: async () => status, setTrayStatus: async () => true },
    { setInterval: () => 0, clearInterval: () => {} }, // the live game panel's timer
  );
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true, lootVisible: ['keys'] }");
  R.run("accounts = [{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', notes: '', tags: [], lpLog: [], cache: null }]");
  status = { signedIn: true, ign: 'A#1', matchedAccountId: 'a', inventory: null, loot: loot({ keys: 4 }), lootChanged: true };
  await R.run('refreshSignedInAccount(false)');
  assert.equal(R.run('accounts[0].loot.keys'), 4);
  const row = R.run('cardsEl').querySelectorAll('.loot-row')[0];
  assert.match(row.children[0].innerHTML, /Keys<\/span>4/);

  // A later read with the same counts still moves the age on.
  status = { ...status, loot: loot({ keys: 4, fetchedAt: Date.now() }) };
  await R.run('refreshSignedInAccount(false)');
  assert.match(R.run('cardsEl').querySelectorAll('.loot-row')[0].title, /updated 0m ago/);
});

test('the Loot checklist in Settings', async (t) => {
  const saves = [];
  const R = loadRenderer({ saveSettings: async (changes) => { saves.push(changes); return { ...R.run('settings'), ...changes }; } });
  const account = { id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', notes: '', tags: [], lpLog: [], cache: null, loot: loot() };
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true, lootVisible: ['keys', 'chests'] }");
  R.run('accounts = [' + JSON.stringify(account) + ']');
  R.run('setupLootChecklist()');
  const boxes = () => R.byId('lootChecklist').children.map((label) => label.children[0]);
  const box = (key) => boxes().find((b) => b.dataset.lootKey === key);

  await t.test('one checkbox per Loot item, ticked from settings.lootVisible', () => {
    assert.equal(boxes().length, 8);
    assert.deepEqual(boxes().filter((b) => b.checked).map((b) => b.dataset.lootKey), ['keys', 'chests']);
  });

  await t.test('ticking an item saves lootVisible at once and every card shows it', async () => {
    box('orangeEssence').checked = true;
    box('orangeEssence').dispatch('change');
    assert.deepEqual([...R.run('settings.lootVisible')], ['orangeEssence', 'keys', 'chests'], 'applied before the save returns');
    assert.deepEqual(JSON.parse(JSON.stringify(saves.at(-1))), { lootVisible: ['orangeEssence', 'keys', 'chests'] });
    const row = R.run('cardsEl').querySelectorAll('.loot-row')[0];
    assert.match(row.children[0].innerHTML, /OE<\/span>1,250/);
  });

  await t.test('opening Settings re-syncs the boxes to the saved list', () => {
    R.run("settings = { ...settings, lootVisible: ['skinShards'] }; openSettings()");
    assert.deepEqual(boxes().filter((b) => b.checked).map((b) => b.dataset.lootKey), ['skinShards']);
  });
});
