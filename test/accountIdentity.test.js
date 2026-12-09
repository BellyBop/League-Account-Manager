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

  test('the duplicate check ignores spaces on either side of the #', () => {
    for (const riotId of ['Faker #KR1', 'Faker# KR1', ' Faker  #  KR1 ']) {
      seed([{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' }]);

      const result = invoke(ch.ACCOUNTS_ADD, { riotId, region: 'kr' });

      assert.deepEqual(result, { ok: false, error: 'DUPLICATE_ACCOUNT' }, `riotId ${JSON.stringify(riotId)}`);
      assert.equal(readStored().length, 1);
    }
  });

  test('a spaced Riot ID is refused against a stored spaced form of the same Riot ID', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: 'Faker #KR1', region: 'kr' }]);

    assert.deepEqual(invoke(ch.ACCOUNTS_ADD, { riotId: 'Faker#KR1', region: 'kr' }), { ok: false, error: 'DUPLICATE_ACCOUNT' });
  });

  test('the same Riot ID spaced differently on another Region is still a different Account', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' }]);

    const result = invoke(ch.ACCOUNTS_ADD, { riotId: 'Faker #KR1', region: 'na' });

    assert.equal(result.ok, true);
    assert.equal(readStored().length, 2);
  });

  test('editing an Account to the spaced form of another stored Riot ID is refused', () => {
    seed([
      { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' },
      { id: 'b', accountType: 'Smurf', riotId: 'Other#KR1', region: 'kr' },
    ]);

    assert.deepEqual(invoke(ch.ACCOUNTS_UPDATE, { id: 'b', changes: { riotId: 'Faker# KR1' } }), { ok: false, error: 'DUPLICATE_ACCOUNT' });
  });

  test('a Riot ID without # still gets a key: same name is a duplicate, other names are not', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: 'Faker', region: 'kr' }]);

    assert.deepEqual(invoke(ch.ACCOUNTS_ADD, { riotId: ' faker ', region: 'kr' }), { ok: false, error: 'DUPLICATE_ACCOUNT' });
    assert.equal(invoke(ch.ACCOUNTS_ADD, { riotId: 'Fake r', region: 'kr' }).ok, true);
    assert.equal(invoke(ch.ACCOUNTS_ADD, { riotId: 'Faker#KR1', region: 'kr' }).ok, true);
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

  test('undoing the delete of an Account with no Riot ID is allowed beside another with none in its Region', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: '', region: 'kr' }]);
    invoke(ch.ACCOUNTS_DELETE, 'a');
    // Arrives after the delete, as a backup restore could bring it.
    seed([{ id: 'b', accountType: 'Smurf', riotId: ' ', region: 'kr' }]);

    const result = invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'a' } });

    assert.equal(result.ok, true);
    assert.deepEqual(readStored().map((a) => a.id), ['a', 'b']);
  });

  test('moving an Account with no Riot ID to a Region where another has none is saved', () => {
    seed([
      { id: 'a', accountType: 'Main', riotId: '', region: 'kr' },
      { id: 'b', accountType: 'Smurf', riotId: '  ', region: 'na' },
    ]);

    const result = invoke(ch.ACCOUNTS_UPDATE, { id: 'b', changes: { region: 'kr' } });

    assert.equal(result.ok, true);
    assert.deepEqual(readStored().map((a) => a.region), ['kr', 'kr']);
  });

  test('adding an Account with no Riot ID is refused as empty even beside another with none', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: '', region: 'kr' }]);

    assert.deepEqual(invoke(ch.ACCOUNTS_ADD, { riotId: '', region: 'kr' }), { ok: false, error: 'EMPTY_RIOT_ID' });
  });

  test('undoing a delete is refused when the same Riot ID and Region was added meanwhile', () => {
    seed([
      { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' },
      { id: 'b', accountType: 'Smurf', riotId: 'Other#KR1', region: 'kr' },
    ]);
    invoke(ch.ACCOUNTS_DELETE, 'a');
    invoke(ch.ACCOUNTS_ADD, { riotId: 'faker #kr1', region: 'kr' });

    const result = invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'a' } });

    assert.deepEqual(result, { ok: false, error: 'DUPLICATE_ACCOUNT' });
    assert.deepEqual(readStored().map((a) => a.riotId), ['Other#KR1', 'faker #kr1']);
  });

  test('a refused undo forgets the deleted Account, so a later undo cannot bring it back', () => {
    seed([{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' }]);
    invoke(ch.ACCOUNTS_DELETE, 'a');
    const readded = invoke(ch.ACCOUNTS_ADD, { riotId: 'Faker#KR1', region: 'kr' }).accounts[0];
    invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'a' } });
    invoke(ch.ACCOUNTS_DELETE, readded.id);

    const result = invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'a' } });

    assert.deepEqual(result, { ok: false, error: 'UNDO_EXPIRED' });
    assert.deepEqual(readStored(), []);
  });

  test('undoing a delete is allowed when the clashing Account was already stored at the delete', () => {
    const lpLog = [{ date: '2026-12-01', queue: 'solo', delta: 18 }];
    seed([
      { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', lpLog, encryptedPassword: 'blob' },
      { id: 'b', accountType: 'Smurf', riotId: 'faker #kr1', region: 'kr' },
    ]);
    invoke(ch.ACCOUNTS_DELETE, 'a');

    const result = invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'a' } });

    assert.equal(result.ok, true);
    assert.deepEqual(readStored().map((a) => a.id), ['a', 'b']);
    assert.deepEqual(readStored()[0], { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', lpLog, encryptedPassword: 'blob', colorSlot: 0 });
  });

  test('undoing a delete is refused when an Account stored at the delete was replaced by a new one with the same key', () => {
    seed([
      { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr' },
      { id: 'b', accountType: 'Smurf', riotId: 'Faker#KR1', region: 'kr' },
    ]);
    invoke(ch.ACCOUNTS_DELETE, 'a');
    invoke(ch.ACCOUNTS_DELETE, 'b');
    invoke(ch.ACCOUNTS_ADD, { riotId: 'Faker#KR1', region: 'kr' });

    assert.deepEqual(invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'a' } }), { ok: false, error: 'DUPLICATE_ACCOUNT' });
    assert.equal(readStored().length, 1);
  });

  test('undoing a delete with no clash puts back the same Account at its old position', () => {
    const lpLog = [{ date: '2026-12-01', queue: 'solo', delta: 18 }];
    seed([
      { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', lpLog, cache: { rank: 'GOLD' } },
      { id: 'b', accountType: 'Smurf', riotId: 'Other#KR1', region: 'kr' },
    ]);
    invoke(ch.ACCOUNTS_DELETE, 'a');
    invoke(ch.ACCOUNTS_ADD, { riotId: 'Faker#KR1', region: 'na' });

    const result = invoke(ch.ACCOUNTS_RESTORE, { account: { id: 'a' } });

    assert.equal(result.ok, true);
    assert.deepEqual(result.accounts.map((a) => a.id).slice(0, 2), ['a', 'b']);
    assert.deepEqual(readStored()[0], { id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', lpLog, cache: { rank: 'GOLD' }, colorSlot: 2 });
  });
});

describe('signedInLookup', () => {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { signedInLookup } = require('../lib/accountIdentity');

  test('builds puuid, Riot ID and Region from the League Client data', () => {
    assert.deepEqual(
      signedInLookup({ puuid: 'p', gameName: 'Faker', tagLine: 'KR1', region: 'kr', summonerLevel: 30 }),
      { puuid: 'p', riotId: 'Faker#KR1', region: 'kr' });
  });

  test('no Riot ID when the game name or tag line is missing', () => {
    assert.equal(signedInLookup({ puuid: 'p', gameName: 'Faker', tagLine: '', region: 'kr' }).riotId, null);
    assert.equal(signedInLookup({ puuid: 'p', tagLine: 'KR1', region: 'kr' }).riotId, null);
  });

  test('no Region (or puuid) when the client does not know it', () => {
    assert.deepEqual(signedInLookup({ gameName: 'Faker', tagLine: 'KR1' }), { puuid: null, riotId: 'Faker#KR1', region: null });
    assert.deepEqual(signedInLookup(), { puuid: null, riotId: null, region: null });
  });
});
