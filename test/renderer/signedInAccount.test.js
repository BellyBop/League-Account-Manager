'use strict';

// The Signed-in Account widget: the tray status it pushes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

// ---------------------------------------------------------------------------
// Tray status pushed from the renderer
// ---------------------------------------------------------------------------
test('tray status push', async (t) => {
  const sent = [];
  const R = loadRenderer({ setTrayStatus: async (s) => { sent.push(s); return true; } });
  const card = (extra) => ({ id: 'a', accountType: 'Main', riotId: 'A#1', ...extra });

  await t.test('signed out, then signed in on a tracked account, sends only real changes', () => {
    R.run('signedInAccountStatus = { signedIn: false }; pushTrayStatus()');
    assert.deepEqual({ ...sent.pop() }, { signedIn: null, today: null });
    R.run('pushTrayStatus()');
    assert.equal(sent.length, 0, 'deduplicated');
    R.run(`accounts = [${JSON.stringify(card({ sessionLP: { solo: { wins: 2, losses: 1 } }, netLpToday: { solo: { total: 18, gamesCounted: 3 } } }))}];
      signedInAccountStatus = { signedIn: true, ign: 'A#1', matchedAccountType: 'Main', matchedAccountId: 'a' }; pushTrayStatus()`);
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'A#1 (Main)', today: '2W 1L · +18 LP' });
  });

  await t.test('a signed-in account that is not tracked shows its IGN and no day', () => {
    R.run("signedInAccountStatus = { signedIn: true, ign: 'Other#9', matchedAccountType: null, matchedAccountId: null }; pushTrayStatus()");
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'Other#9', today: null });
  });

  await t.test('render() after a refresh that changes the day pushes the new numbers', () => {
    R.run(`accounts = [${JSON.stringify(card({ sessionLP: { solo: { wins: 2, losses: 1 } } }))}];
      signedInAccountStatus = { signedIn: true, ign: 'A#1', matchedAccountType: 'Main', matchedAccountId: 'a' }; render()`);
    sent.length = 0;
    R.run('accounts[0].sessionLP = { solo: { wins: 3, losses: 1 } }; render()');
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'A#1 (Main)', today: '3W 1L' });
  });

  await t.test('deleting the matched account drops the day from the tray', () => {
    R.run('accounts = []; render()');
    assert.deepEqual({ ...sent.pop() }, { signedIn: 'A#1 (Main)', today: null });
  });

  await t.test('net LP: a losing day shows a negative number without a "+"', () => {
    assert.equal(R.trayTodayText({ sessionLP: { solo: { wins: 0, losses: 2 } }, netLpToday: { solo: { total: -34, gamesCounted: 2 } } }), '0W 2L · -34 LP');
    assert.equal(R.trayTodayText({ sessionLP: { solo: { wins: 1, losses: 1 } }, netLpToday: { solo: { total: 0, gamesCounted: 2 } } }), '1W 1L · 0 LP');
    assert.equal(R.trayTodayText({ sessionLP: { solo: { wins: '9', losses: null } } }), 'no ranked games yet', 'non-numbers coerced');
  });

  await t.test(
    "after midnight the tray does not keep showing yesterday's W/L as today's",
    () => {
      const yesterdayAccount = {
        sessionLP: { solo: { wins: 5, losses: 3 } },
        todayMatches: { date: '2000-01-01' },
        playtimeToday: { date: '2000-01-01', seconds: 9000 },
      };
      assert.equal(R.trayTodayText(yesterdayAccount), 'no ranked games yet');
    }
  );
});
