'use strict';

// Decay on cards (GLOSSARY.md): the warning a Diamond+ card shows from the
// Decay state the main process sends with each Account (account.decayState,
// worked out by lib/decay.js; its rules are tested in test/decay.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const account = (decayState = null) => ({
  id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', notes: '', tags: [], lpLog: [],
  cache: { puuid: 'p1', ign: 'A#1', solo: { tier: 'DIAMOND', rank: 'II', lp: 40, wins: 1, losses: 1 }, flex: null, games: [], fetchedAt: Date.now() },
  decayState,
});
const countdown = (daysLeft) => ({ kind: 'countdown', daysLeft });

// The six states the spec names. None, below Diamond and "no reading, not
// inactive" all arrive from the main process as null.
test('the Decay warning on a card', async (t) => {
  const R = loadRenderer();
  const warning = (state) => R.buildDecayWarning(account(state));

  await t.test('no state (no reading, below Diamond, or never refreshed): nothing', () => {
    assert.equal(warning(null), null);
    assert.equal(R.buildDecayWarning({ ...account(), decayState: undefined }), null, 'an Account from before this field');
  });

  await t.test('more than 7 days left: nothing', () => {
    assert.equal(warning(countdown(8)), null);
  });

  await t.test('7 or fewer days left: a warning with an icon and the days', () => {
    const w = warning(countdown(7));
    assert.match(w.textContent, /^⏳ Decay in 7 days$/);
    assert.equal(w.getAttribute('role'), 'status');
    assert.match(warning(countdown(1)).textContent, /Decay in 1 day$/);
    assert.match(warning(countdown(0)).textContent, /Decay starts today/);
  });

  await t.test('red from 3 days or fewer (the notification threshold), and for Decaying', () => {
    assert.equal(warning(countdown(4)).classList.contains('decay-urgent'), false);
    assert.equal(warning(countdown(3)).classList.contains('decay-urgent'), true);
    assert.equal(warning({ kind: 'decaying' }).classList.contains('decay-urgent'), true);
  });

  await t.test('stale: asks to sign in, with no number', () => {
    const w = warning({ kind: 'stale' });
    assert.match(w.textContent, /Sign in to update Decay/);
    assert.doesNotMatch(w.textContent, /\d/);
  });

  await t.test('a run-out countdown asks to sign in, and says why', () => {
    const w = warning({ kind: 'stale', reason: 'expired' });
    assert.match(w.textContent, /Sign in to update Decay/);
    assert.match(w.title, /has run out/);
    assert.equal(R.sameDecayState({ kind: 'stale' }, { kind: 'stale', reason: 'expired' }), false);
  });

  await t.test('inactive with no reading: Decaying', () => {
    assert.match(warning({ kind: 'decaying' }).textContent, /^⚠️ Decaying$/);
  });

  await t.test('a card carries the warning', () => {
    R.run('settings = { apiKeySet: true, apiKeyFormatOk: true }');
    const card = R.buildCard(account(countdown(3)));
    assert.equal(card.querySelectorAll('.decay-warning').length, 1);
  });
});

test('a fresh Decay state from the signed-in poll lands on the matched card without a reload', async () => {
  let status = null;
  const R = loadRenderer(
    { getActiveAccountStatus: async () => status, setTrayStatus: async () => true },
    { setInterval: () => 0, clearInterval: () => {} },
  );
  R.run('settings = { apiKeySet: true, apiKeyFormatOk: true }');
  R.run(`accounts = [${JSON.stringify(account())}]`);
  status = { signedIn: true, ign: 'A#1', matchedAccountId: 'a', inventory: null, loot: null, decayState: countdown(2) };
  await R.run('refreshSignedInAccount(false)');
  assert.equal(R.run('accounts[0].decayState.daysLeft'), 2);
  assert.match(R.run('cardsEl').querySelectorAll('.decay-warning')[0].textContent, /Decay in 2 days/);
});

test('a refresh puts the Decay state from the main process on the card', async () => {
  const R = loadRenderer({
    fetchAccountData: async () => ({ ok: true, data: account().cache, sessionLP: null, goalProgress: null, playtimeToday: null, netLpToday: null, fivesQueueIds: [], decayState: { kind: 'stale' } }),
    syncMastery: async () => ({}),
  });
  R.run('settings = { apiKeySet: true, apiKeyFormatOk: true }');
  R.run(`accounts = [${JSON.stringify(account(countdown(5)))}]`);
  await R.run("refreshOne('a')");
  assert.equal(R.run('accounts[0].decayState.kind'), 'stale');
});

test('at local midnight every card takes a fresh Decay state, even with no API key', async () => {
  const timers = [];
  const R = loadRenderer(
    { getAccounts: async () => [{ id: 'a', decayState: countdown(4) }, { id: 'gone', decayState: countdown(1) }] },
    { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } },
  );
  R.run("settings = { apiKeySet: false, apiKeyFormatOk: false }");
  R.run(`accounts = [${JSON.stringify(account(countdown(5)))}]`);
  R.scheduleMidnightRefresh();
  timers[timers.length - 1].fn();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(R.run('accounts[0].decayState.daysLeft'), 4);
  assert.equal(R.run('accounts.length'), 1, 'only the states are copied, not the list');
});

test('sameDecayState', () => {
  const R = loadRenderer();
  assert.equal(R.sameDecayState(null, undefined), true);
  assert.equal(R.sameDecayState(countdown(3), countdown(3)), true);
  assert.equal(R.sameDecayState(countdown(3), countdown(2)), false);
  assert.equal(R.sameDecayState({ kind: 'stale' }, countdown(3)), false);
  assert.equal(R.sameDecayState(null, { kind: 'decaying' }), false);
});
