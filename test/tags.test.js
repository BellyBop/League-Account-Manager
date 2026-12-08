'use strict';

// Custom account tags: lib/tags.js normalisation, and that every way tags can
// reach accounts.json (accounts:add, accounts:update, backup restore) goes
// through it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

const { userDataDir, invoke } = installElectronStub();
stubModule(fromRoot('lib/riotClient.js'), { readInstallManifest: () => null, localApiRequest: async () => { throw new Error('offline'); } });
stubModule(fromRoot('lib/leagueClient/index.js'), { getCurrentSummoner: async () => ({ signedIn: false }), signOut: async () => ({ ok: true }) });

const { normalizeTags, MAX_TAG_LENGTH, MAX_TAGS } = require('../lib/tags');
const store = require('../lib/store');
const ch = require('../ipcChannels');
const { normalizeRestoredAccounts } = require('../lib/backup');
require('../ipc/accountsIpc').registerAccountsIpc();

test.beforeEach(() => {
  for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
});

test('normalizeTags', async (t) => {
  await t.test('trims, collapses whitespace, drops empties and non-strings', () => {
    assert.deepEqual(normalizeTags(['  flex   only ', '', '   ', 42, null, { a: 1 }, 'duo']), ['flex only', 'duo']);
  });

  await t.test('dedupes case-insensitively, keeping the first spelling', () => {
    assert.deepEqual(normalizeTags(['Fresh 30', 'fresh 30', 'FRESH 30', 'main']), ['Fresh 30', 'main']);
  });

  await t.test('caps tag length and count', () => {
    const long = 'x'.repeat(100);
    assert.equal(normalizeTags([long])[0].length, MAX_TAG_LENGTH);
    const many = Array.from({ length: 30 }, (_, i) => `t${i}`);
    assert.equal(normalizeTags(many).length, MAX_TAGS);
  });

  await t.test('a non-array is an empty list', () => {
    for (const bad of [undefined, null, 'tag', 5, { 0: 'a' }]) assert.deepEqual(normalizeTags(bad), []);
  });
});

test('accounts:add / accounts:update store normalised tags', () => {
  const [added] = invoke(ch.ACCOUNTS_ADD, { riotId: 'A#1', tags: [' flex only ', 'Flex Only', 'duo'] }).accounts;
  assert.deepEqual(added.tags, ['flex only', 'duo']);

  invoke(ch.ACCOUNTS_UPDATE, { id: added.id, changes: { tags: ['fresh 30', 7, ''] } });
  assert.deepEqual(store.getAccounts()[0].tags, ['fresh 30']);

  // Leaving tags out of an update leaves them alone; a non-array is ignored.
  invoke(ch.ACCOUNTS_UPDATE, { id: added.id, changes: { notes: 'x' } });
  invoke(ch.ACCOUNTS_UPDATE, { id: added.id, changes: { tags: 'not-a-list' } });
  assert.deepEqual(store.getAccounts()[0].tags, ['fresh 30']);

  invoke(ch.ACCOUNTS_UPDATE, { id: added.id, changes: { tags: [] } });
  assert.deepEqual(store.getAccounts()[0].tags, []);
});

test('accounts:add with no tags gives an empty list', () => {
  const [added] = invoke(ch.ACCOUNTS_ADD, { riotId: 'A#1' }).accounts;
  assert.deepEqual(added.tags, []);
});

test('a restored backup keeps tags, normalised (untrusted input)', () => {
  const [a, b] = normalizeRestoredAccounts([
    { riotId: 'A#1', tags: ['duo', 'DUO', '<img src=x>', 3] },
    { riotId: 'B#2', tags: 'oops' },
  ]);
  assert.deepEqual(a.tags, ['duo', '<img src=x>']); // escaping is the renderer's job (textContent)
  assert.deepEqual(b.tags, []);
});
