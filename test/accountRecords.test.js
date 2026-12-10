'use strict';

// The stored Account list through its own interface (lib/accountRecords.js):
// a temp-dir store, no IPC.

const test = require('node:test');
const assert = require('node:assert/strict');
const { installElectronStub } = require('./helpers/stubs');

installElectronStub();
const store = require('../lib/store');
const records = require('../lib/accountRecords');

test.beforeEach(() => store.saveAccounts([]));

test('add: untrusted fields are dropped, defaults filled, and the Identity Key refused twice', () => {
  const added = records.addAccount({ riotId: 'Faker#KR1', region: 'kr', cache: { evil: true }, encryptedPassword: 'x', notes: 'n' });
  assert.equal(added.ok, true);
  const [a] = added.accounts;
  assert.equal(a.cache, null);
  assert.equal('encryptedPassword' in a, false);
  assert.equal(a.accountType, 'Smurf');
  assert.deepEqual(records.addAccount({ riotId: ' faker # kr1 ', region: 'kr' }), { ok: false, error: 'DUPLICATE_ACCOUNT' });
  assert.equal(records.addAccount({ riotId: 'Faker#KR1', region: 'euw' }).ok, true, 'same Riot ID, other Region: another Account');
});

test('update: an edit onto another Account\'s Identity Key is refused; other edits save', () => {
  const [a] = records.addAccount({ riotId: 'A#1', region: 'oce' }).accounts;
  records.addAccount({ riotId: 'B#2', region: 'oce' });
  assert.deepEqual(records.updateAccount(a.id, { riotId: 'B#2' }), { ok: false, error: 'DUPLICATE_ACCOUNT' });
  assert.equal(records.updateAccount(a.id, { notes: 'hi', favorite: true }).ok, true);
  assert.equal(store.getAccounts().find((x) => x.id === a.id).notes, 'hi');
});

test('delete then Undo puts back the exact stored Account at its place', () => {
  records.addAccount({ riotId: 'A#1', region: 'oce' });
  const [, b] = records.addAccount({ riotId: 'B#2', region: 'oce' }).accounts;
  store.updateStoredAccount(b.id, (x) => { x.encryptedPassword = 'secret'; });
  assert.deepEqual(records.deleteAccount(b.id).map((x) => x.riotId), ['A#1']);
  const undone = records.undoDelete(b.id);
  assert.equal(undone.ok, true);
  assert.deepEqual(undone.accounts.map((x) => x.riotId), ['A#1', 'B#2']);
  assert.equal(store.getAccounts()[1].encryptedPassword, 'secret');
  assert.deepEqual(records.undoDelete(b.id), { ok: false, error: 'UNDO_EXPIRED' }, 'one Undo per delete');
});

test('Undo is refused once an Account with the same Identity Key was added since', () => {
  const [a] = records.addAccount({ riotId: 'A#1', region: 'oce' }).accounts;
  records.deleteAccount(a.id);
  records.addAccount({ riotId: 'A#1', region: 'oce' });
  assert.deepEqual(records.undoDelete(a.id), { ok: false, error: 'DUPLICATE_ACCOUNT' });
});

test('reorder: the given order, anything missing appended', () => {
  const ids = ['A#1', 'B#2', 'C#3'].map((riotId) => records.addAccount({ riotId, region: 'oce' })).pop().accounts.map((x) => x.id);
  assert.deepEqual(records.reorderAccounts([ids[2], ids[0]]).map((x) => x.riotId), ['C#3', 'A#1', 'B#2']);
});
