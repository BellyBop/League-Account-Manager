'use strict';

// Today strip: W/L and net LP per queue, tabs, last-LP block, playtime,
// day gating of dated data and the midnight refresh.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const R = loadRenderer();

test('Today strip helpers', async (t) => {
  await t.test('legacy sessionLP / netLpToday shapes still show on the Solo tab only', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(R.todayWinLossFor({ soloWins: 3, soloLosses: 1 }, 'solo'))), { wins: 3, losses: 1 });
    assert.equal(R.todayWinLossFor({ soloWins: 3, soloLosses: 1 }, 'flex'), null);
    assert.deepEqual(R.todayWinLossFor({ flex: { wins: 1, losses: 0 } }, 'flex'), { wins: 1, losses: 0 });
    assert.equal(R.todayWinLossFor(null, 'solo'), null);
    const legacyNet = { total: 12, gamesCounted: 1 };
    assert.equal(R.lpLogNetLp(legacyNet, 'solo'), legacyNet);
    assert.equal(R.lpLogNetLp(legacyNet, 'fives'), null);
  });

  await t.test('formatNetLpToday', () => {
    assert.match(R.formatNetLpToday(null), /No LP tracked/);
    assert.match(R.formatNetLpToday({ total: 0, gamesCounted: 0, promotions: 0, demotions: 0, remakes: 0 }), /No LP tracked/);
    assert.match(R.formatNetLpToday({ total: 18, gamesCounted: 1, promotions: 1, demotions: 0, remakes: 0 }), /class="lp-sub gain">\+18 LP · 1 promo</);
    assert.match(R.formatNetLpToday({ total: -5, gamesCounted: 2, promotions: 0, demotions: 0, remakes: 0 }), /drop">-5 LP</);
    assert.match(R.formatNetLpToday({ total: 0, gamesCounted: 0, promotions: 0, demotions: 0, remakes: 2 }), /\+?0 LP · 2 remake/);
  });

  await t.test('formatWinLossToday', () => {
    assert.match(R.formatWinLossToday({ wins: 0, losses: 0 }), /No games today/);
    assert.match(R.formatWinLossToday({ wins: 2, losses: 1 }), /2W<\/span> <span class="l">1L/);
    assert.match(R.formatWinLossToday(null), /&nbsp;/);
  });

  await t.test('every LP change is labelled with its queue (legacy entries are Solo/Duo)', () => {
    assert.equal(R.lpDeltaQueueName({ queue: 'solo' }), 'Solo/Duo');
    assert.equal(R.lpDeltaQueueName({}), 'Solo/Duo');
    assert.equal(R.lpDeltaQueueName({ queue: 'flex' }), 'Flex');
    assert.equal(R.lpDeltaQueueName({ queue: 'fives' }), '5s');
    assert.equal(R.formatLpDeltaFlash({ queue: 'flex', lpChange: 18 }), 'Flex: +18 LP');
    assert.equal(R.formatLpDeltaFlash({ lpChange: -21 }), 'Solo/Duo: -21 LP');
    assert.equal(R.buildLastLpBlock({ lastLpDelta: { queue: 'fives', lpChange: 12, capturedAt: Date.now() } }).textContent.startsWith('Last 5s game: +12 LP'), true);
  });
});

test('new features (renderer): Today strip', async (t) => {
  t.afterEach(() => R.run("accounts = []; findIndex = null; championById = new Map(); settings = {}"));

  await t.test('formatDuration / playtimeTodayText', () => {
    assert.equal(R.formatDuration(45 * 60), '45m');
    assert.equal(R.formatDuration(60 * 60), '1h');
    assert.equal(R.formatDuration(80 * 60 + 20), '1h 20m');
    const today = R.localTodayKey();
    assert.equal(R.playtimeTodayText({ playtimeToday: { date: today, seconds: 4800 } }), '1h 20m today');
    assert.equal(R.playtimeTodayText({ playtimeToday: { date: '2000-01-01', seconds: 4800 } }), null, 'an earlier day is never shown as today');
    assert.equal(R.playtimeTodayText({ playtimeToday: { date: today, seconds: 30 } }), null);
    assert.equal(R.playtimeTodayText({ playtimeToday: { date: today, seconds: '<b>' } }), null);
    assert.equal(R.playtimeTodayText({}), null);
  });
});

test('new features (renderer): tray text', async (t) => {
  t.afterEach(() => R.run("accounts = []; findIndex = null; championById = new Map(); settings = {}"));

  await t.test('trayTodayText sums every ranked queue', () => {
    const account = {
      sessionLP: { solo: { wins: 2, losses: 1 }, flex: { wins: 1, losses: 1 }, fives: { wins: 0, losses: 0 } },
      netLpToday: {
        solo: { total: 20, gamesCounted: 3 }, flex: { total: -5, gamesCounted: 1 }, fives: { total: 0, gamesCounted: 0 },
      },
    };
    assert.equal(R.trayTodayText(account), '3W 2L · +15 LP');
    assert.equal(R.trayTodayText({ sessionLP: { solo: { wins: 1, losses: 0 } } }), '1W 0L');
    assert.equal(R.trayTodayText({}), 'no ranked games yet');
  });
});

// --- Net LP with games the app didn't see --------------------------------------

test("today's net LP counts games the app didn't see, from the Daily Records", async (t) => {
  const R = loadRenderer();
  const today = R.localDayKey();
  const yesterday = R.addDays(today, -1);
  const at = (dayKey, hour) => { const [y, m, d] = dayKey.split('-').map(Number); return new Date(y, m - 1, d, hour).getTime(); };
  const g4 = (lp) => ({ tier: 'GOLD', division: 'IV', lp });
  const missed = (hour, win) => ({ queue: 'solo', at: at(today, hour), matchId: `OC1_${hour}`, win, figures: null });
  const captured = (hour, lp, lpChange) => ({ queue: 'solo', at: at(today, hour), tier: 'GOLD', division: 'IV', lp, lpChange, matchId: `OC1_${hour}`, figures: null });
  const net = (account) => R.formatNetLpToday(R.run(`todayNetLp(${JSON.stringify(account)}, 'solo')`));
  const seed = (days) => R.run(`dailyRecords = ${JSON.stringify({ a1: days })}`);
  const yesterdayClose = { [yesterday]: { queues: {}, rank: { solo: g4(20) }, rankAt: at(yesterday, 22) } };
  const noCaptures = { solo: { total: 0, gamesCounted: 0, promotions: 0, demotions: 0, remakes: 0 } };

  await t.test('missed games only: the rank change since yesterday, marked as estimated', () => {
    seed({ ...yesterdayClose, [today]: { queues: {}, rank: { solo: g4(70) }, rankAt: at(today, 5), rankedGames: [missed(1, true), missed(2, true)] } });
    assert.match(net({ id: 'a1', netLpToday: noCaptures }), /~\+50 LP/);
  });

  await t.test('a game captured after the refresh arrives with its record day and counts once', () => {
    // As the League Client poll hands it over (recordCapturedGame in lib/dailyRecords.js).
    R.applyFilledRecords('a1', { [today]: { queues: {}, rank: { solo: g4(70) }, rankAt: at(today, 5), rankedGames: [missed(1, true), missed(2, true)], gameRanks: [captured(6, 88, 18)] } });
    const live = { solo: { total: 18, gamesCounted: 1, promotions: 0, demotions: 0, remakes: 0 } };
    assert.match(net({ id: 'a1', netLpToday: live }), /~\+68 LP/, '+50 estimated, then +18 captured, not +18 twice');
  });

  await t.test('every game captured: exact, no ~', () => {
    seed({ ...yesterdayClose, [today]: { queues: {}, rank: { solo: g4(41) }, rankAt: at(today, 5), gameRanks: [captured(1, 41, 21)], rankedGames: [missed(1, true)] } });
    const live = { solo: { total: 21, gamesCounted: 1, promotions: 0, demotions: 0, remakes: 0 } };
    const text = net({ id: 'a1', netLpToday: live });
    assert.match(text, /\+21 LP/);
    assert.doesNotMatch(text, /~/);
  });

  await t.test('a capture the records missed (its fold failed) still counts, from the LP Log', () => {
    seed({ ...yesterdayClose, [today]: { queues: {}, rank: { solo: g4(20) }, rankAt: at(today, 5), gameRanks: [captured(6, 38, 18), captured(7, 20, -18)] } });
    const live = { solo: { total: 20, gamesCounted: 3, promotions: 0, demotions: 0, remakes: 0 } };
    const result = R.run(`todayNetLp(${JSON.stringify({ id: 'a1', netLpToday: live })}, 'solo')`);
    assert.equal(result.total, 20, 'two recorded games net 0, the third (+20) only in the LP Log');
    assert.equal(result.gamesCounted, 3);
  });

  await t.test('no records for today: the LP log alone, as before', () => {
    seed(yesterdayClose);
    assert.match(net({ id: 'a1', netLpToday: { solo: { total: 12, gamesCounted: 1 } } }), />\+12 LP</);
  });
});

// --- Today tabs ------------------------------------------------------------
test('Today tabs: roving tabindex, ARIA wiring, arrow/Home/End keys', () => {
  const account = { id: 'acc1', sessionLP: { solo: { wins: 2, losses: 1 }, flex: { wins: 0, losses: 0 }, fives: { wins: 1, losses: 0 } }, netLpToday: null };
  const badge = R.todayBadge(account);
  const [head, body] = badge.children;
  const tabs = head.children[1];
  const buttons = tabs.children;
  const state = () => buttons.map((b) => [b.dataset.key, b.tabIndex, b.attributes['aria-selected']]);

  assert.equal(tabs.attributes.role, 'tablist');
  assert.equal(body.attributes.role, 'tabpanel');
  for (const b of buttons) assert.equal(b.attributes['aria-controls'], body.id);
  assert.deepEqual(state(), [['solo', 0, 'true'], ['flex', -1, 'false'], ['fives', -1, 'false']]);
  assert.equal(body.attributes['aria-labelledby'], buttons[0].id);

  const key = (k) => tabs.dispatch('keydown', { key: k });
  key('ArrowLeft');
  assert.deepEqual(state().map((s) => s[1]), [-1, -1, 0], 'ArrowLeft wraps to the last tab');
  assert.equal(R.state.activeElement, buttons[2]);
  key('Home');
  assert.deepEqual(state().map((s) => s[1]), [0, -1, -1]);
  key('ArrowRight');
  assert.equal(body.attributes['aria-labelledby'], buttons[1].id);
  key('End');
  assert.match(body.innerHTML, /1W/);
  const other = key('Tab');
  assert.equal(other.defaultPrevented, false, 'Tab is not swallowed');

  // The selected tab survives a rebuild (render() rebuilds every card).
  const again = R.todayBadge(account);
  assert.equal(again.children[0].children[1].children[2].tabIndex, 0);
});

test(
  'the Today W/L numbers are escaped/coerced (sessionLP also comes verbatim from an imported backup)',
  () => {
    const html = R.formatWinLossToday({ wins: '<a href="https://evil">x</a>', losses: 0 });
    assert.ok(!html.includes('<a href'), html);
  }
);

test(
  'buildLastLpBlock / formatLpDeltaFlash survive a promotion record without post-game rank',
  () => {
    assert.doesNotThrow(() => R.buildLastLpBlock({ lastLpDelta: { promoted: true, capturedAt: Date.now() } }));
    assert.doesNotThrow(() => R.formatLpDeltaFlash({ demoted: true }));
  }
);

test('buildLastLpBlock uses textContent, so delta fields cannot inject markup', () => {
  const block = R.buildLastLpBlock({ lastLpDelta: { promoted: true, post: { tier: '<img src=x>', division: 'I' }, capturedAt: Date.now() } });
  assert.equal(block.innerHTML, '');
  assert.match(block.textContent, /<img src=x>/i);
});

test('N7: rankLabel/formatLpDeltaFlash with odd snapshots', () => {
  const R = loadRenderer();
  assert.equal(R.rankLabel({ tier: 'MASTER', division: 'NA' }), 'Master');
  assert.equal(R.rankLabel({ tier: 'GOLD', division: 'II' }), 'Gold II');
  assert.equal(R.rankLabel({ tier: 'GOLD' }), 'Gold', 'sanitised snapshot with no division');
  assert.equal(R.rankLabel({ tier: 5 }), 'Unknown');
  assert.equal(R.formatLpDeltaFlash({ queue: 'fives', promoted: true, post: { tier: 'SILVER', division: 'III' } }), '5s: Promoted! Silver III');
  assert.equal(R.formatLpDeltaFlash({ queue: 'flex', lpChange: 'x' }), 'Flex: Game recorded');
  assert.equal(R.formatLpDeltaFlash({ queue: 'flex', lpChange: NaN }), 'Flex: Game recorded');
  assert.equal(R.formatLpDeltaFlash({ remake: true }), 'Solo/Duo: Remake — no LP change');
  const block = R.buildLastLpBlock({ lastLpDelta: { queue: 'flex', demoted: true, post: { tier: 'DIAMOND', division: 'I' }, capturedAt: Date.now() } });
  assert.match(block.textContent, /^Last Flex game: Demoted to Diamond I/);
});

test('playtime shows in the Today strip head as plain text, and not for another day', () => {
  const R = loadRenderer();
  const today = R.localTodayKey();
  const head = (account) => R.todayBadge(account).children.find((c) => c.classList.contains('today-head'));
  const pt = (account) => head(account).children.find((c) => c.classList.contains('today-playtime'));
  const node = pt({ id: 'a', sessionLP: { solo: { wins: 1, losses: 0 } }, playtimeToday: { date: today, seconds: 3 * 3600 + 5 * 60 } });
  assert.equal(node.textContent, '⏱ 3h 5m today');
  assert.equal(node.innerHTML, '');
  assert.equal(pt({ id: 'b', playtimeToday: { date: '2000-01-01', seconds: 9000 } }), undefined);
  assert.equal(pt({ id: 'c' }), undefined);
  assert.equal(R.formatDuration(89), '1m');
  assert.equal(R.formatDuration(59 * 60 + 40), '1h', 'rounding up to the hour shows "1h", not "60m"');
});

// ---------------------------------------------------------------------------
// Dated sessionLP, midnight refresh and the net-LP reset
// ---------------------------------------------------------------------------

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const yesterdayKey = () => { const d = new Date(); d.setDate(d.getDate() - 1); return dayKey(d); };
const stripBody = (R, account) => R.todayBadge(account).children.find((c) => c.classList.contains('today-body')) ||
  R.todayBadge(account).children[1];

// ---------------------------------------------------------------------------
// N31: dated sessionLP
// ---------------------------------------------------------------------------
test('N31: todayDataIsCurrent and the extra `date` key on sessionLP', async (t) => {
  const R = loadRenderer();
  const today = R.localTodayKey();

  await t.test('renderer localTodayKey matches main todayKey (lib/rank.js) for the same clock', () => {
    const { todayKey } = require('../../lib/rank');
    assert.equal(today, todayKey());
  });

  await t.test('dated today -> current; dated yesterday -> not; nothing dated -> current (legacy)', () => {
    assert.equal(R.todayDataIsCurrent({ sessionLP: { date: today } }), true);
    assert.equal(R.todayDataIsCurrent({ sessionLP: { date: yesterdayKey() } }), false);
    assert.equal(R.todayDataIsCurrent({ sessionLP: { solo: { wins: 1, losses: 0 } } }), true);
    assert.equal(R.todayDataIsCurrent({}), true);
    assert.equal(R.todayDataIsCurrent({ sessionLP: null }), true, 'restored backup: sessionLP null');
  });

  await t.test('sessionLP.date wins over the fallbacks; undated sessionLP falls back to todayMatches, then playtime', () => {
    assert.equal(R.todayDataIsCurrent({ sessionLP: { date: today }, todayMatches: { date: '2000-01-01' } }), true);
    assert.equal(R.todayDataIsCurrent({ sessionLP: {}, todayMatches: { date: '2000-01-01' }, playtimeToday: { date: today } }), false);
    assert.equal(R.todayDataIsCurrent({ playtimeToday: { date: today } }), true);
    assert.equal(R.todayDataIsCurrent({ sessionLP: { date: 12345 } }), true, 'a non-string date is ignored, not compared');
  });

  await t.test('the `date` key is never read as a queue by the W/L readers', () => {
    const sessionLP = { date: today, solo: { wins: 2, losses: 1 }, flex: { wins: 0, losses: 1 }, fives: { wins: 0, losses: 0 } };
    assert.deepEqual({ ...R.todayWinLossFor(sessionLP, 'solo') }, { wins: 2, losses: 1 });
    assert.equal(R.todayWinLossFor({ date: today }, 'solo'), null);
    assert.equal(R.trayTodayText({ sessionLP, netLpToday: { solo: { total: 15, gamesCounted: 1 } } }), '2W 2L · +15 LP');
  });

  await t.test('the Today strip shows today-dated numbers and hides yesterday-dated ones', () => {
    const live = stripBody(R, { id: 'x1', sessionLP: { date: today, solo: { wins: 3, losses: 1 } } });
    assert.match(live.innerHTML, /3W/);
    const stale = stripBody(R, { id: 'x2', sessionLP: { date: yesterdayKey(), solo: { wins: 3, losses: 1 } } });
    assert.match(stale.innerHTML, /No games today/);
  });

  await t.test(
    "LP captured live today (from the League Client) still shows when the last successful Riot refresh was yesterday (expired key)",
    () => {
      const account = {
        id: 'k1',
        _error: 'EXPIRED_KEY',
        sessionLP: { date: yesterdayKey(), solo: { wins: 5, losses: 3 } }, // last good refresh: yesterday
        netLpToday: { solo: { total: 21, gamesCounted: 1, promotions: 0, demotions: 0, remakes: 0 } }, // captured today
      };
      assert.match(stripBody(R, account).innerHTML, /\+21 LP/);
      assert.match(R.trayTodayText(account), /\+21 LP/);
    }
  );
});

// ---------------------------------------------------------------------------
// N31: midnight timer
// ---------------------------------------------------------------------------
test('N31: scheduleMidnightRefresh', async (t) => {
  const timers = [];
  const R = loadRenderer({}, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });

  await t.test('arms one timer for 5 s past the next local midnight', () => {
    const now = new Date();
    R.scheduleMidnightRefresh();
    assert.equal(timers.length, 1);
    const expected = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5) - now;
    assert.ok(Math.abs(timers[0].ms - expected) < 2000, `${timers[0].ms} vs ${expected}`);
    assert.ok(timers[0].ms > 0 && timers[0].ms <= 24 * 3600 * 1000 + 5000 + 3600 * 1000);
  });

  await t.test('firing with a valid-looking key re-renders, starts refreshAll and re-arms exactly one timer', () => {
    R.run("settings = { apiKeySet: true, apiKeyFormatOk: true }; accounts = []");
    const before = timers.length;
    timers[before - 1].fn();
    assert.equal(R.run('refreshAllInProgress'), true, 'refreshAll started (syncMastery never settles here)');
    const rearmed = timers.slice(before).filter((x) => x.ms > 60 * 1000);
    assert.equal(rearmed.length, 1);
  });

  await t.test('firing while a refreshAll is still running queues one more pass instead of starting a second', () => {
    const before = timers.length;
    timers[before - 1].fn();
    assert.equal(R.run('refreshAllQueued'), true);
    assert.equal(timers.slice(before).filter((x) => x.ms > 60 * 1000).length, 1);
  });

  await t.test('with no API key it only re-renders (no refreshAll) and still re-arms', () => {
    const R2 = loadRenderer({}, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
    R2.run("settings = { apiKeySet: false, apiKeyFormatOk: false }; accounts = []");
    const before = timers.length;
    R2.scheduleMidnightRefresh();
    timers[timers.length - 1].fn();
    assert.equal(R2.run('refreshAllInProgress'), false);
    assert.equal(timers.length - before, 2, 'the first arm plus one re-arm');
  });
});

// ---------------------------------------------------------------------------
// Re-check after the N42 / N43 fixes (QA_REPORT_5 addendum)
// ---------------------------------------------------------------------------
test('N42 re-check: net LP shown independently of the W/L date', async (t) => {
  const R = loadRenderer();
  const today = R.localTodayKey();
  const lp = (total, gamesCounted = 1) => ({ solo: { total, gamesCounted, promotions: 0, demotions: 0, remakes: 0 } });

  await t.test('trayTodayText: every combination of current/stale W/L and captured LP', () => {
    const stale = { date: yesterdayKey(), solo: { wins: 5, losses: 3 } };
    const cur = { date: today, solo: { wins: 2, losses: 1 } };
    assert.equal(R.trayTodayText({ sessionLP: stale, netLpToday: lp(21) }), '+21 LP');
    assert.equal(R.trayTodayText({ sessionLP: stale, netLpToday: lp(-5) }), '-5 LP');
    assert.equal(R.trayTodayText({ sessionLP: stale }), 'no ranked games yet');
    assert.equal(R.trayTodayText({ sessionLP: stale, netLpToday: lp(0, 0) }), 'no ranked games yet');
    assert.equal(R.trayTodayText({ sessionLP: cur, netLpToday: lp(21) }), '2W 1L · +21 LP');
    assert.equal(R.trayTodayText({ sessionLP: cur }), '2W 1L');
    assert.equal(R.trayTodayText({ sessionLP: { date: today, solo: { wins: 0, losses: 0 } }, netLpToday: lp(21) }), '+21 LP');
    assert.equal(R.trayTodayText({ netLpToday: lp(21) }), '+21 LP', 'never had a key: LP alone');
    assert.equal(R.trayTodayText({ sessionLP: cur, netLpToday: null }), '2W 1L', 'after the midnight reset');
  });

  await t.test('Today strip: stale W/L hidden, captured LP shown, accent follows the LP', () => {
    const badge = R.todayBadge({ id: 's1', sessionLP: { date: yesterdayKey(), solo: { wins: 5, losses: 3 } }, netLpToday: lp(-12) });
    const body = badge.children[1];
    assert.match(body.innerHTML, /-12 LP/);
    assert.doesNotMatch(body.innerHTML, /5W/);
    assert.ok(badge.classList.contains('today-down'));
  });

  await t.test(
    'Today strip: with stale W/L but captured LP it does not claim "No games today"',
    () => {
      const body = R.todayBadge({ id: 's2', sessionLP: { date: yesterdayKey(), solo: { wins: 5, losses: 3 } }, netLpToday: lp(21) }).children[1];
      assert.match(body.innerHTML, /\+21 LP/);
      assert.doesNotMatch(body.innerHTML, /No games today/);
    }
  );
});

test("at midnight nothing is redrawn with yesterday's net LP while main is still being asked", () => {
  const timers = [];
  const trays = [];
  const R = loadRenderer({
    getAccounts: () => new Promise(() => {}), // never answers
    setTrayStatus: (s) => trays.push(s),
  }, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  R.run(`settings = { apiKeySet: false, apiKeyFormatOk: false };
    accounts = [{ id: 'a', accountType: 'A', riotId: 'A#1', region: 'oce', netLpToday: { solo: { total: 45, gamesCounted: 3 } } }];
    setSignedInAccountStatus({ signedIn: true, ign: 'A#1', matchedAccountId: 'a' })`);
  R.scheduleMidnightRefresh();
  timers[timers.length - 1].fn();
  assert.deepEqual(trays.filter((s) => /45 LP/.test(s.today || '')), []);
});

test('N42 re-check: the midnight net-LP reset', async (t) => {
  const timers = [];
  const fetched = [];
  // What main's accounts:get returns: netLpToday recomputed from the date-filtered LP Log.
  let mainAccounts = null;
  let mainRejects = false;
  const R = loadRenderer({
    fetchAccountData: async (id) => { fetched.push(id); return { ok: true, data: { ign: 'A#1' }, sessionLP: { date: 'x' }, goalProgress: null, playtimeToday: null, netLpToday: { solo: { total: 7, gamesCounted: 1 } }, fivesQueueIds: [] }; },
    getAccounts: () => (mainRejects ? Promise.reject(new Error('ACCOUNTS_UNREADABLE'))
      : mainAccounts ? Promise.resolve(mainAccounts) : new Promise(() => {})),
  }, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  const lpOf = (id) => R.run(`JSON.stringify(accounts.find((a) => a.id === '${id}').netLpToday)`);

  await t.test("yesterday's in-memory net LP is replaced by main's value for the new day on every account (no key)", async () => {
    R.run(`settings = { apiKeySet: false, apiKeyFormatOk: false };
      accounts = [{ id: 'a', accountType: 'A', riotId: 'A#1', netLpToday: { solo: { total: 40, gamesCounted: 3 } } },
                  { id: 'b', accountType: 'B', riotId: 'B#1', netLpToday: { flex: { total: -8, gamesCounted: 1 } } }]`);
    mainAccounts = [{ id: 'a', netLpToday: null }, { id: 'b', netLpToday: null }];
    R.scheduleMidnightRefresh();
    timers[timers.length - 1].fn();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    mainAccounts = null;
    assert.equal(lpOf('a'), 'null');
    assert.equal(lpOf('b'), 'null');
    assert.equal(R.trayTodayText(R.run('accounts[0]')), 'no ranked games yet');
  });

  await t.test("if main can't be asked, yesterday's net LP is still cleared, not shown as today's", async () => {
    R.run(`settings = { apiKeySet: false, apiKeyFormatOk: false };
      accounts = [{ id: 'a', accountType: 'A', riotId: 'A#1', netLpToday: { solo: { total: 40, gamesCounted: 3 } } }]`);
    mainRejects = true;
    R.scheduleMidnightRefresh();
    timers[timers.length - 1].fn();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    mainRejects = false;
    assert.equal(lpOf('a'), 'null');
  });

  await t.test("with a key, the midnight refreshAll puts main's recomputed value back", async () => {
    R.run(`settings = { apiKeySet: true, apiKeyFormatOk: true, fivesQueueIds: [] };
      accounts = [{ id: 'a', accountType: 'A', riotId: 'A#1', region: 'oce', netLpToday: { solo: { total: 40, gamesCounted: 3 } } }]`);
    R.scheduleMidnightRefresh();
    timers[timers.length - 1].fn();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(fetched, ['a']);
    assert.equal(lpOf('a'), JSON.stringify({ solo: { total: 7, gamesCounted: 1 } }));
  });

  await t.test(
    'a game captured shortly before a late-firing midnight timer keeps its LP on screen (no key)',
    () => {
      R.run(`settings = { apiKeySet: false, apiKeyFormatOk: false };
        // as left by refreshSignedInAccount's getAccounts() after a capture at 00:00:03
        accounts = [{ id: 'a', accountType: 'A', riotId: 'A#1', netLpToday: { solo: { total: 21, gamesCounted: 1 } } }]`);
      R.scheduleMidnightRefresh();
      timers[timers.length - 1].fn();
      assert.equal(R.trayTodayText(R.run('accounts[0]')), '+21 LP');
    }
  );
});
