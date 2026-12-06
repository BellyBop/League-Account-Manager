'use strict';

// Account Identity (Riot ID + Region): the main-process rule, driven through
// the real IPC handlers against a temp userData dir. The main process is the
// authority; a refused change comes back as { ok: false, error } and leaves
// accounts.json untouched; an accepted one comes back as { ok: true, accounts }.

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('Account Identity (main process)', () => {
  freshWorld();

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub } = require('./helpers/stubs');

  const { invoke, userDataDir } = installElectronStub();
  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  require('../ipc/accountsIpc').registerAccountsIpc();

  test.beforeEach(() => {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  });

  const readStored = () => JSON.parse(fs.readFileSync(store.accountsPath(), 'utf8'));
  const seed = (accounts) => fs.writeFileSync(store.accountsPath(), JSON.stringify(accounts));

  test('adding an Account with the same Riot ID and Region as a stored one is refused', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' }]);
    const before = fs.readFileSync(store.accountsPath(), 'utf8');

    const result = invoke(ch.ACCOUNTS_ADD, { riotId: 'Faker#KR1', region: 'kr' });

    assert.equal(result.ok, false);
    assert.equal(result.error, 'DUPLICATE_ACCOUNT');
    assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
  });

  test('the duplicate check ignores case and surrounding spaces in the Riot ID', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' }]);

    const result = invoke(ch.ACCOUNTS_ADD, { riotId: '  fAKER#kr1 ', region: 'kr' });

    assert.deepEqual(result, { ok: false, error: 'DUPLICATE_ACCOUNT' });
    assert.equal(readStored().length, 1);
  });

  test('the same Riot ID on another Region is a different Account and is added', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' }]);

    const result = invoke(ch.ACCOUNTS_ADD, { riotId: 'Faker#KR1', region: 'na' });

    assert.equal(result.ok, true);
    assert.deepEqual(result.accounts.map((a) => [a.riotId, a.region]), [['Faker#KR1', 'kr'], ['Faker#KR1', 'na']]);
    assert.deepEqual(readStored().map((a) => [a.riotId, a.region]), [['Faker#KR1', 'kr'], ['Faker#KR1', 'na']]);
  });

  test('a Riot ID that is empty after trimming is refused', () => {
    for (const riotId of ['', '   ', undefined]) {
      const result = invoke(ch.ACCOUNTS_ADD, { riotId, region: 'kr' });
      assert.deepEqual(result, { ok: false, error: 'EMPTY_RIOT_ID' }, `riotId ${JSON.stringify(riotId)}`);
    }
    assert.deepEqual(invoke(ch.ACCOUNTS_GET), []);
  });

  test('editing an Account so it matches another stored Account is refused', () => {
    seed([
      { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' },
      { id: 'b', accountType: 'Smurf', riotId: 'Other#KR1', region: 'kr' },
    ]);
    const before = fs.readFileSync(store.accountsPath(), 'utf8');

    const result = invoke(ch.ACCOUNTS_UPDATE, { id: 'b', changes: { riotId: ' faker#kr1 ' } });

    assert.deepEqual(result, { ok: false, error: 'DUPLICATE_ACCOUNT' });
    assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
  });

  test('editing an Account to an empty Riot ID is refused', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' }]);
    const before = fs.readFileSync(store.accountsPath(), 'utf8');

    const result = invoke(ch.ACCOUNTS_UPDATE, { id: 'a', changes: { riotId: '   ' } });

    assert.deepEqual(result, { ok: false, error: 'EMPTY_RIOT_ID' });
    assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
  });

  test('an Account already stored as a duplicate can still have its other fields edited', () => {
    seed([
      { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' },
      { id: 'b', accountType: 'Smurf', riotId: 'faker#kr1', region: 'kr' },
    ]);

    const result = invoke(ch.ACCOUNTS_UPDATE, { id: 'b', changes: { accountType: 'Alt', notes: 'hi', riotId: 'faker#kr1', region: 'kr' } });

    assert.equal(result.ok, true);
    assert.deepEqual(readStored().map((a) => [a.id, a.accountType, a.riotId]), [['a', 'Main', 'Faker#KR1'], ['b', 'Alt', 'faker#kr1']]);
    assert.equal(readStored()[1].notes, 'hi');
  });

  test('an Account stored with an empty Riot ID can still have its other fields edited', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: '', region: 'kr' }]);

    const result = invoke(ch.ACCOUNTS_UPDATE, { id: 'a', changes: { notes: 'remember to fix', favorite: true } });

    assert.equal(result.ok, true);
    assert.equal(readStored()[0].notes, 'remember to fix');
    assert.equal(readStored()[0].favorite, true);
  });

  test('an Account stored with an empty Riot ID is still refused an empty Riot ID edit', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: '', region: 'kr' }]);
    const before = fs.readFileSync(store.accountsPath(), 'utf8');

    const result = invoke(ch.ACCOUNTS_UPDATE, { id: 'a', changes: { riotId: ' ', notes: 'x' } });

    assert.deepEqual(result, { ok: false, error: 'EMPTY_RIOT_ID' });
    assert.equal(fs.readFileSync(store.accountsPath(), 'utf8'), before);
  });

  test('undoing a delete restores the Account even when it duplicates another', () => {
    seed([
      { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' },
      { id: 'b', accountType: 'Smurf', riotId: 'faker#kr1', region: 'kr' },
    ]);
    invoke(ch.ACCOUNTS_DELETE, 'b');

    const result = invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'b' } });

    assert.ok(Array.isArray(result));
    assert.deepEqual(readStored().map((a) => a.id), ['a', 'b']);
  });
});
