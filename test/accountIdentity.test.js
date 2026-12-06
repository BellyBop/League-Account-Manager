'use strict';

// Account Identity (Riot ID + Region): the main-process rule, driven through
// the real IPC handlers against a temp userData dir. The main process is the
// authority; a refused change comes back as { ok: false, error } and leaves
// accounts.json untouched.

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

    assert.ok(Array.isArray(result));
    assert.deepEqual(readStored().map((a) => [a.riotId, a.region]), [['Faker#KR1', 'kr'], ['Faker#KR1', 'na']]);
  });

  test('a Riot ID that is empty after trimming is refused', () => {
    for (const riotId of ['', '   ', undefined]) {
      const result = invoke(ch.ACCOUNTS_ADD, { riotId, region: 'kr' });
      assert.deepEqual(result, { ok: false, error: 'EMPTY_RIOT_ID' }, `riotId ${JSON.stringify(riotId)}`);
    }
    assert.deepEqual(invoke(ch.ACCOUNTS_GET), []);
  });
});
