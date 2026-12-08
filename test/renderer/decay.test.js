'use strict';

// Decay on cards (GLOSSARY.md): the warning a Diamond+ card shows from its
// stored reading (account.decay) or Riot's inactive flag.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
// Noon today, so "N days later" never straddles a DST change at midnight.
const NOON = (() => { const d = new Date(); d.setHours(12, 0, 0, 0); return d.getTime(); })();

const account = ({ tier = 'DIAMOND', inactive = false, games = [], decay = null } = {}) => ({
  id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', notes: '', tags: [], lpLog: [],
  cache: { puuid: 'p1', ign: 'A#1', solo: tier ? { tier, rank: 'II', lp: 40, wins: 1, losses: 1, inactive } : null, flex: null, games, fetchedAt: NOON },
  decay,
});
const reading = (daysUntilDecay, readAt = NOON) => ({ daysUntilDecay, readAt, lastSoloGameAt: null });
const soloGame = (endedAt) => ({ matchId: `OC1_${endedAt}`, queueId: 420, win: true, remake: false, gameEndTimestamp: endedAt, championName: 'Ahri', kills: 1, deaths: 1, assists: 1 });

test('the Decay warning on a card', async (t) => {
  const R = loadRenderer();
  const warning = (a) => R.buildDecayWarning(a, NOON);

  await t.test('no reading and not inactive: nothing', () => {
    assert.equal(warning(account()), null);
  });

  await t.test('more than 7 days left: nothing', () => {
    assert.equal(warning(account({ decay: reading(8) })), null);
  });

  await t.test('7 or fewer days left: a warning with an icon and the days, counted down since the reading', () => {
    const w = warning(account({ decay: reading(9, NOON - 2 * DAY) }));
    assert.match(w.textContent, /^⏳ Decay in 7 days$/);
    assert.equal(w.getAttribute('role'), 'status');
    assert.match(warning(account({ decay: reading(1) })).textContent, /Decay in 1 day$/);
    assert.match(warning(account({ decay: reading(0) })).textContent, /Decay starts today/);
  });

  await t.test('red from 3 days or fewer (the notification threshold), and for Decaying', () => {
    assert.equal(warning(account({ decay: reading(4) })).classList.contains('decay-urgent'), false);
    assert.equal(warning(account({ decay: reading(3) })).classList.contains('decay-urgent'), true);
    assert.equal(warning(account({ inactive: true })).classList.contains('decay-urgent'), true);
  });

  await t.test('stale (a Solo/Duo game since the reading): asks to sign in, with no number', () => {
    const w = warning(account({ decay: reading(5, NOON - DAY), games: [soloGame(NOON - HOUR)] }));
    assert.match(w.textContent, /Sign in to update Decay/);
    assert.doesNotMatch(w.textContent, /\d/);
  });

  await t.test('inactive (Riot API) with no reading: Decaying', () => {
    assert.match(warning(account({ inactive: true })).textContent, /^⚠️ Decaying$/);
  });

  await t.test('below Diamond: nothing, whatever is stored', () => {
    assert.equal(warning(account({ tier: 'EMERALD', inactive: true, decay: reading(2) })), null);
  });

  await t.test('a card carries the warning', () => {
    R.run('settings = { apiKeySet: true, apiKeyFormatOk: true }');
    const card = R.buildCard(account({ decay: reading(3, Date.now()) }));
    assert.equal(card.querySelectorAll('.decay-warning').length, 1);
  });
});


test('the renderer\'s Decay state agrees with the main process\'s', () => {
  const { decayState } = require('../../lib/decay');
  const R = loadRenderer();
  const cases = [
    account(),
    account({ inactive: true }),
    account({ tier: 'MASTER', decay: reading(12, NOON - 3 * DAY) }),
    account({ tier: 'CHALLENGER', decay: reading(2, NOON - 5 * DAY) }),
    account({ tier: 'GOLD', decay: reading(2) }),
    account({ tier: null, inactive: true }),
    account({ decay: reading(4, NOON - DAY), games: [soloGame(NOON - 2 * HOUR)] }),
    account({ decay: { ...reading(4, NOON - DAY), lastSoloGameAt: NOON - 2 * DAY }, games: [soloGame(NOON - DAY - HOUR)] }),
    account({ inactive: true, decay: reading(6) }),
    { id: 'x', cache: null },
  ];
  for (const a of cases) {
    assert.deepEqual(JSON.parse(JSON.stringify(R.decayState(a, NOON))), decayState(a, NOON), JSON.stringify(a));
  }
});

test('a fresh reading from the signed-in poll lands on the matched card without a reload', async () => {
  let status = null;
  const R = loadRenderer(
    { getActiveAccountStatus: async () => status, setTrayStatus: async () => true },
    { setInterval: () => 0, clearInterval: () => {} },
  );
  R.run('settings = { apiKeySet: true, apiKeyFormatOk: true }');
  R.run(`accounts = [${JSON.stringify(account())}]`);
  status = { signedIn: true, ign: 'A#1', matchedAccountId: 'a', inventory: null, loot: null, decay: reading(2, Date.now()) };
  await R.run('refreshSignedInAccount(false)');
  assert.equal(R.run('accounts[0].decay.daysUntilDecay'), 2);
  assert.match(R.run('cardsEl').querySelectorAll('.decay-warning')[0].textContent, /Decay in 2 days/);
});
