'use strict';

// Account Identity in the renderer: the main process decides whether an add
// is allowed; the renderer shows its refusal reason and keeps the modal open.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

function addRefused(error) {
  const confirms = [];
  const R = loadRenderer({
    addAccount: async () => ({ ok: false, error }),
  }, { confirm: (msg) => { confirms.push(msg); return true; } });
  R.run("settings = { defaultRegion: 'kr' }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', tags: [] }]");
  R.run("regions = { kr: { label: 'KR' } }");
  R.populateRegionSelect(R.byId('fieldRegion'));
  R.openAccountModal();
  R.byId('fieldRiotId').value = 'Faker#KR1';
  R.byId('fieldRegion').value = 'kr';
  R.saveAccountModal();
  return { R, confirms };
}

test('a duplicate add refused by the main process shows the reason and keeps the modal open', async () => {
  const { R, confirms } = addRefused('DUPLICATE_ACCOUNT');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(confirms, [], 'the renderer no longer asks; the main process decides');
  assert.equal(R.alerts.length, 1);
  assert.match(R.alerts[0], /already tracked/i);
  assert.equal(R.byId('accountModal').classList.contains('hidden'), false);
  assert.equal(R.run("accounts.map((a) => a.id).join()"), 'a');
});

test('an edit refused by the main process shows the reason and keeps the modal open', async () => {
  const confirms = [];
  const updates = [];
  const R = loadRenderer({
    updateAccount: async (id, changes) => { updates.push([id, changes]); return { ok: false, error: 'DUPLICATE_ACCOUNT' }; },
  }, { confirm: (msg) => { confirms.push(msg); return true; } });
  R.run(`settings = { defaultRegion: 'kr' }; accounts = [
    { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', tags: [] },
    { id: 'b', accountType: 'Smurf', riotId: 'Other#KR1', region: 'kr', tags: [] },
  ]`);
  R.openAccountModal('b');
  R.byId('fieldRiotId').value = 'Faker#KR1';
  R.saveAccountModal();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(confirms, [], 'the renderer no longer asks; the main process decides');
  assert.equal(updates.length, 1);
  assert.equal(R.alerts.length, 1);
  assert.match(R.alerts[0], /already tracked/i);
  assert.equal(R.byId('accountModal').classList.contains('hidden'), false);
  assert.equal(R.run("accounts.find((a) => a.id === 'b').riotId"), 'Other#KR1');
});

function editRejected(message) {
  const R = loadRenderer({ updateAccount: async () => { throw new Error(message); } });
  R.run("settings = { defaultRegion: 'kr' }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', tags: [] }]");
  R.openAccountModal('a');
  R.saveAccountModal();
  return R;
}

test('an edit refused because accounts.json is unreadable says nothing was changed', async () => {
  const R = editRejected("Error invoking remote method 'accounts:update': Error: ACCOUNTS_UNREADABLE");
  await new Promise((r) => setImmediate(r));
  assert.equal(R.alerts.length, 1);
  assert.match(R.alerts[0], /Nothing was changed/);
});

test('an edit that fails for another reason does not claim nothing was changed', async () => {
  const R = editRejected("Error invoking remote method 'accounts:update': TypeError: x is undefined");
  await new Promise((r) => setImmediate(r));
  assert.equal(R.alerts.length, 1);
  assert.doesNotMatch(R.alerts[0], /Nothing was changed/);
  assert.equal(R.byId('accountModal').classList.contains('hidden'), false);
});

function deleteThenUndo(restoreResult) {
  const R = loadRenderer({
    deleteAccount: async () => [],
    restoreAccount: async () => restoreResult,
  });
  R.run("settings = { defaultRegion: 'kr' }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', tags: [] }]");
  return R;
}

test('an Undo refused by the main process shows the reason and keeps the Account deleted', async () => {
  const R = deleteThenUndo({ ok: false, error: 'DUPLICATE_ACCOUNT' });
  await R.deleteAccount('a');
  await R.undoDelete();

  assert.equal(R.alerts.length, 1);
  assert.match(R.alerts[0], /already tracked/i);
  assert.equal(R.run('accounts.length'), 0);
  assert.equal(R.byId('undoToast').classList.contains('hidden'), true);
});

test('an Undo refused because it came too late shows a readable reason', async () => {
  const R = deleteThenUndo({ ok: false, error: 'UNDO_EXPIRED' });
  await R.deleteAccount('a');
  await R.undoDelete();

  assert.equal(R.alerts.length, 1);
  assert.match(R.alerts[0], /too late/i);
  assert.doesNotMatch(R.alerts[0], /UNDO_EXPIRED/);
  assert.equal(R.run('accounts.length'), 0);
});

test('an accepted Undo puts the restored Accounts on screen', async () => {
  const R = deleteThenUndo({ ok: true, accounts: [{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', tags: [] }] });
  await R.deleteAccount('a');
  await R.undoDelete();

  assert.deepEqual(R.alerts, []);
  assert.equal(R.run("accounts.map((a) => a.id).join()"), 'a');
});
