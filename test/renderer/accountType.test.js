'use strict';

// Account Type in the renderer: read from and written to `accountType`
// (the old `label` field is gone after the main-process migration).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

function findByClass(node, cls) {
  if (node.className === cls) return node;
  for (const c of node.children || []) {
    const hit = findByClass(c, cls);
    if (hit) return hit;
  }
  return null;
}

test('the card shows the Account Type from accountType', () => {
  const R = loadRenderer();
  R.run("regions = { oce: { label: 'OCE' } }; settings = { apiKeySet: true, apiKeyFormatOk: true, fivesQueueIds: [] }");
  const card = R.buildCard({ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce' });
  assert.match(findByClass(card, 'card-identity').innerHTML, /<span class="card-label">Main<\/span>/);
});

test('the edit modal shows accountType and saving sends accountType, not label', async () => {
  const updates = [];
  const R = loadRenderer({
    updateAccount: async (id, changes) => { updates.push({ id, changes }); return { ok: true, accounts: [] }; },
    getAccounts: async () => [],
  });
  R.run("settings = { defaultRegion: 'oce' }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', tags: [] }]");
  R.openAccountModal('a');
  assert.equal(R.byId('fieldAccountType').value, 'Main');

  R.byId('fieldAccountType').value = 'Smurf';
  R.saveAccountModal();
  await new Promise((r) => setImmediate(r));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].changes.accountType, 'Smurf');
  assert.ok(!('label' in updates[0].changes));
});

test('adding sends accountType', async () => {
  const added = [];
  const R = loadRenderer({
    addAccount: async (a) => { added.push(a); return { ok: true, accounts: [{ id: 'n', ...a }] }; },
  });
  R.run("settings = { defaultRegion: 'oce' }; accounts = []");
  R.openAccountModal();
  R.byId('fieldAccountType').value = 'Main';
  R.byId('fieldRiotId').value = 'New#1';
  R.saveAccountModal();
  await new Promise((r) => setImmediate(r));
  assert.equal(added[0].accountType, 'Main');
  assert.ok(!('label' in added[0]));
});

test('the Type filter, search and Account Type sort all use accountType', () => {
  const R = loadRenderer();
  const main = { id: 'm', accountType: 'Main', riotId: 'M#1' };
  const smurf = { id: 's', accountType: 'Smurf', riotId: 'S#1' };
  R.run("filterType = 'Main'");
  assert.equal(R.matchesFilters(main), true);
  assert.equal(R.matchesFilters(smurf), false);

  R.run("filterType = ''; searchText = 'smurf'");
  assert.equal(R.matchesFilters(smurf), true);
  assert.equal(R.matchesFilters(main), false);
  R.run("searchText = ''");

  R.run("sortBy = 'accountType-desc'");
  assert.deepEqual([smurf, main].sort(R.compareBySort).map((a) => a.id), ['s', 'm']);
  R.run("sortBy = 'accountType-asc'");
  assert.deepEqual([smurf, main].sort(R.compareBySort).map((a) => a.id), ['m', 's']);
  R.run("sortBy = ''");
});

test('signed-in status shows the matched account\'s Account Type', () => {
  const sent = [];
  const R = loadRenderer({ setTrayStatus: async (s) => { sent.push(s); return true; } });
  R.run(`accounts = [{ id: 'a', accountType: 'Main', riotId: 'A#1' }];
    activeAccountStatus = { signedIn: true, ign: 'A#1', matchedAccountType: 'Main', matchedAccountId: 'a' }; pushTrayStatus()`);
  assert.equal(sent.pop().signedIn, 'A#1 (Main)');
});

// The Type field as a browser has it: a <select> holding Smurf and Main.
// Like a real select, setting a value no option has leaves it empty.
function asTypeSelect(R) {
  const select = R.byId('fieldAccountType');
  for (const v of ['Smurf', 'Main']) {
    const opt = R.document.createElement('option');
    opt.value = v;
    opt.textContent = v;
    select.appendChild(opt);
  }
  let selected = null;
  Object.defineProperty(select, 'value', {
    get: () => (selected && selected.parent === select ? selected.value : ''),
    set: (v) => { selected = select.children.find((o) => o.tagName === 'OPTION' && o.value === v) || null; },
  });
  return select;
}
const optionValues = (select) => select.children.filter((o) => o.tagName === 'OPTION').map((o) => o.value);

function editUnlistedType() {
  const updates = [];
  const added = [];
  const R = loadRenderer({
    updateAccount: async (id, changes) => { updates.push(changes); return { ok: true, accounts: [] }; },
    addAccount: async (a) => { added.push(a); return { ok: true, accounts: [{ id: 'n', ...a }] }; },
    getAccounts: async () => [],
  });
  R.run(`settings = { defaultRegion: 'oce' }; accounts = [
    { id: 'a', accountType: 'Duo & Flex', riotId: 'A#1', region: 'oce', tags: [] },
    { id: 'b', accountType: 'Main', riotId: 'B#1', region: 'oce', tags: [] },
  ]`);
  const select = asTypeSelect(R);
  const save = async () => { R.saveAccountModal(); await new Promise((r) => setImmediate(r)); };
  return { R, select, updates, added, save };
}

test('editing an Account whose type the dropdown does not list shows that type, and saving keeps it', async () => {
  const { R, select, updates, save } = editUnlistedType();
  R.openAccountModal('a');
  assert.equal(select.value, 'Duo & Flex');

  await save();
  assert.equal(updates[0].accountType, 'Duo & Flex');
});

test('that Account can still be switched to Main', async () => {
  const { R, select, updates, save } = editUnlistedType();
  R.openAccountModal('a');
  select.value = 'Main';

  await save();
  assert.equal(updates[0].accountType, 'Main');
});

test('the unlisted type is not offered for the next Account or a new one', async () => {
  const { R, select, added, save } = editUnlistedType();
  R.openAccountModal('a');
  R.openAccountModal('b');
  assert.deepEqual(optionValues(select), ['Smurf', 'Main']);
  assert.equal(select.value, 'Main');

  R.openAccountModal('a');
  R.openAccountModal();
  assert.deepEqual(optionValues(select), ['Smurf', 'Main']);
  assert.equal(select.value, 'Smurf');
  R.byId('fieldRiotId').value = 'New#1';
  await save();
  assert.equal(added[0].accountType, 'Smurf');
});
