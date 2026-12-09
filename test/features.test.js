'use strict';

// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

process.env.TZ = 'Australia/Sydney';

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('features: CSV export, playtime, tray status', () => {
  freshWorld();

  // Main-process side of: CSV export, playtime today, the tray status, and
  // the new settings (closeToTray, accentColor, theme).

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

  const env = installElectronStub();
  const { invoke, dialogQueue, userDataDir } = env;
  stubModule(fromRoot('lib/riotClient.js'), { readInstallManifest: () => null, localApiRequest: async () => { throw new Error('offline'); } });
  stubModule(fromRoot('lib/leagueClient/index.js'), { getCurrentSummoner: async () => ({ signedIn: false }), signOut: async () => ({ ok: true }) });
  let pageImpl = async () => ({ matches: [], requestedCount: 0 });
  stubModule(fromRoot('lib/riotApi/index.js'), {
    REGIONS: require('../lib/regions').REGIONS,
    fetchMatchPage: (opts) => pageImpl(opts),
  });

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  const { buildAccountsCsv, csvCell } = require('../lib/csvExport');
  const { ensureTodayMatches, todayPlaytimeSeconds } = require('../lib/todayMatches');
  require('../ipc/settingsIpc').registerSettingsIpc();
  require('../ipc/backupIpc').registerBackupIpc();
  const { setTrayStatus } = require('../lib/tray');
  require('../ipc/trayIpc').registerTrayIpc();

  test.beforeEach(() => {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  });

  // --- CSV ---------------------------------------------------------------------

  function parseCsv(text) {
    // Minimal RFC 4180 reader for assertions.
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; } else cell += c;
    }
    return rows;
  }

  test('CSV: one row per account, ranks formatted, BOM + CRLF, never a password', () => {
    const csv = buildAccountsCsv([
      {
        accountType: 'Main', riotId: 'Belly#999', region: 'oce', tags: ['duo', 'flex only'], notes: 'line1\nline2, "quoted"',
        email: 'a@b.c', loginUsername: 'login', favorite: true, encryptedPassword: 'SECRET-BLOB', goal: { tier: 'MASTER', rank: null },
        cache: {
          ign: 'Belly#999', summonerLevel: 592, fetchedAt: Date.UTC(2026, 0, 1),
          solo: { tier: 'EMERALD', rank: 'II', lp: 26, wins: 191, losses: 183 },
          flex: null,
          fives: { tier: 'MASTER', rank: 'I', lp: 18, wins: 62, losses: 52 },
        },
        inventory: { blueEssence: 113385, championsOwned: 173, ownedSkins: [{ id: 1 }, { id: 2 }] },
      },
      null,
      { accountType: 'Smurf', riotId: 'X#1', region: 'mars' },
    ]);
    assert.ok(csv.startsWith('﻿'));
    assert.ok(csv.endsWith('\r\n'));
    assert.ok(!csv.includes('SECRET-BLOB'));
    const rows = parseCsv(csv.slice(1));
    assert.equal(rows.length, 3, 'header + 2 accounts (null skipped)');
    const header = rows[0];
    const main = Object.fromEntries(header.map((h, i) => [h, rows[1][i]]));
    assert.equal(main['Riot ID'], 'Belly#999');
    assert.equal(main.Region, 'Oceania (OCE)');
    assert.equal(main.Tags, 'duo; flex only');
    assert.equal(main['Solo/Duo'], 'Emerald II 26 LP');
    assert.equal(main['Solo/Duo W/L'], '191W 183L (51%)');
    assert.equal(main.Flex, 'Unranked');
    assert.equal(main['5s'], 'Master 18 LP', 'apex tiers have no division');
    assert.equal(main.Goal, 'Master');
    assert.equal(main['Skins owned'], '2');
    assert.equal(main.Notes, 'line1\nline2, "quoted"');
    assert.equal(main['Last refreshed'], '2026-01-01T00:00:00.000Z');
    const smurf = Object.fromEntries(header.map((h, i) => [h, rows[2][i]]));
    assert.equal(smurf.Region, 'mars');
    assert.equal(smurf['Solo/Duo'], 'Unranked');
  });

  test('CSV cells that a spreadsheet would run as a formula are neutralised', () => {
    for (const evil of ['=HYPERLINK("http://x")', '+1', '-2+3', '@SUM(A1)', '\tx', '\rx']) {
      const cell = csvCell(evil);
      assert.ok(cell.startsWith("'") || cell.startsWith(`"'`), `${JSON.stringify(evil)} -> ${cell}`);
    }
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell(null), '');
    assert.equal(csvCell(42), '42');
    assert.equal(csvCell('a,b'), '"a,b"');
  });

  test('accounts:exportCsv writes the file where the user chose, and handles cancel', async () => {
    store.saveAccounts([{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', encryptedPassword: 'BLOB' }]);
    assert.deepEqual(await invoke(ch.ACCOUNTS_EXPORT_CSV), { ok: false, error: 'CANCELED' });
    const target = path.join(userDataDir, 'out.csv');
    dialogQueue.save.push({ canceled: false, filePath: target });
    const res = await invoke(ch.ACCOUNTS_EXPORT_CSV);
    assert.deepEqual(res, { ok: true, filePath: target, count: 1 });
    const text = fs.readFileSync(target, 'utf8');
    assert.ok(text.includes('A#1'));
    assert.ok(!text.includes('BLOB'));
  });

  // --- Playtime today -----------------------------------------------------------

  test('playtime today: every queue and remakes count, yesterday and bad durations do not', async (t) => {
    const NOW = Date.UTC(2026, 2, 5, 9, 0);
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const HOUR = 3600 * 1000;
    const g = (id, hoursAgo, durationSec, queueId = 420, extra = {}) =>
      ({ matchId: `OC1_${id}`, queueId, win: true, durationSec, gameEndTimestamp: NOW - hoursAgo * HOUR, ...extra });
    const games = [
      g(1, 1, 1800),                      // ranked solo
      g(2, 2, 1200, 450),                 // ARAM — counts for playtime
      g(3, 3, 240, 420, { remake: true }), // remake — still time spent
      g(4, 4, 'x'),                       // unreadable duration — ignored
      { ...g(5, 0, 2000), gameEndTimestamp: Date.UTC(2026, 2, 4, 12, 0) }, // yesterday
    ];
    const acc = { id: 'a', region: 'oce' };
    const storeObj = await ensureTodayMatches(acc, { puuid: 'p', games }, 'k', {}, []);
    assert.equal(todayPlaytimeSeconds(storeObj), 1800 + 1200 + 240);
    assert.equal(todayPlaytimeSeconds(null), 0);
    assert.equal(todayPlaytimeSeconds({ durations: { a: -5, b: NaN, c: 60 } }), 60);
  });

  // --- Settings -------------------------------------------------------------------

  test('closeToTray / accentColor / theme are saved only with valid values', () => {
    invoke(ch.SETTINGS_SAVE, { closeToTray: true, accentColor: 'purple', theme: 'midnight' });
    let s = store.getSettings();
    assert.equal(s.closeToTray, true);
    assert.equal(s.accentColor, 'purple');
    assert.equal(s.theme, 'midnight');
    invoke(ch.SETTINGS_SAVE, { closeToTray: 'yes', accentColor: '#ff0000', theme: 'light; background:url(x)' });
    s = store.getSettings();
    assert.equal(s.closeToTray, true);
    assert.equal(s.accentColor, 'purple');
    assert.equal(s.theme, 'midnight');
    const view = invoke(ch.SETTINGS_GET);
    assert.equal(view.accentColor, 'purple');
  });

  test('defaults for the new settings', () => {
    const s = store.getSettings();
    assert.equal(s.closeToTray, false);
    assert.equal(s.accentColor, 'gold');
    assert.equal(s.theme, 'dark');
  });

  // --- Tray status ----------------------------------------------------------------

  test('tray status from the renderer is reduced to short plain labels', async () => {
    assert.equal(await invoke(ch.TRAY_STATUS, { signedIn: '  Belly#999 \n (Main) ', today: 'x'.repeat(500) }), true);
    const st = setTrayStatus({ signedIn: 'A', today: '3W 2L' });
    assert.deepEqual(st, { signedIn: 'A', today: '3W 2L' });
    assert.deepEqual(setTrayStatus({ signedIn: { evil: 1 }, today: 42 }), { signedIn: null, today: null });
    assert.deepEqual(setTrayStatus(null), { signedIn: null, today: null });
    assert.equal(setTrayStatus({ signedIn: 'y'.repeat(300) }).signedIn.length, 80);
    assert.equal(setTrayStatus({ signedIn: '  a \n  b ' }).signedIn, 'a b');
  });
});

describe('features: CSV, playtime and settings edge cases', () => {
  freshWorld();

  // Fourth QA pass (main process): CSV export edge cases, playtime today across
  // retries / migration / day rollover / the riot:fetch payload, and settings
  // payload parity between every window.api.saveSettings call in the renderer
  // and the settings:save allow-list.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

  const env = installElectronStub();
  const { invoke, dialogQueue, userDataDir } = env;
  stubModule(fromRoot('lib/riotClient.js'), { readInstallManifest: () => null, localApiRequest: async () => { throw new Error('offline'); } });
  stubModule(fromRoot('lib/leagueClient/index.js'), { getCurrentSummoner: async () => ({ signedIn: false }), signOut: async () => ({ ok: true }) });

  const pageCalls = [];
  let pageImpl = async () => ({ matches: [], requestedCount: 0 });
  let accountDataImpl = async () => { throw new Error('not stubbed'); };
  stubModule(fromRoot('lib/riotApi/index.js'), {
    REGIONS: require('../lib/regions').REGIONS,
    fetchMatchPage: (opts) => { pageCalls.push({ start: opts.start, count: opts.count }); return pageImpl(opts); },
    fetchAccountData: (opts) => accountDataImpl(opts),
    validateApiKey: async () => ({ ok: true }),
    getChampionCatalog: async () => ({ version: null, champions: [] }),
  });

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  const { buildAccountsCsv, csvCell } = require('../lib/csvExport');
  const { ensureTodayMatches, todayPlaytimeSeconds, todayWinLoss } = require('../lib/todayMatches');
  require('../ipc/settingsIpc').registerSettingsIpc();
  require('../ipc/backupIpc').registerBackupIpc();
  require('../ipc/riotDataIpc').registerRiotDataIpc();

  const HOUR = 3600 * 1000;
  const NOW = Date.UTC(2026, 2, 5, 9, 0); // 20:00 Sydney
  const YESTERDAY_TS = Date.UTC(2026, 2, 4, 12, 0);

  function wipe() {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
  }

  // Minimal RFC 4180 reader (same as features.test.js).
  function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; } else cell += c;
    }
    return rows;
  }
  const rowsAsObjects = (csv) => {
    const [header, ...rest] = parseCsv(csv.slice(1));
    return rest.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
  };

  // --- CSV ------------------------------------------------------------------------

  test('CSV: Riot IDs / Account Types with commas, quotes and non-ASCII survive a round trip', () => {
    const csv = buildAccountsCsv([
      { accountType: 'Duo, "flex"', riotId: '페이커#KR1', region: 'kr', notes: 'línea 1\r\nline 2 🙂', tags: ['a,b', 'c"d'] },
    ]);
    const [row] = rowsAsObjects(csv);
    assert.equal(row['Account Type'], 'Duo, "flex"');
    assert.equal(row['Riot ID'], '페이커#KR1');
    assert.equal(row.Region, 'Korea (KR)');
    assert.equal(row.Notes, 'línea 1\r\nline 2 🙂');
    assert.equal(row.Tags, 'a,b; c"d');
    assert.equal(parseCsv(csv.slice(1))[0].length, parseCsv(csv.slice(1))[1].length, 'every row has every column');
  });

  test('CSV: every formula trigger is neutralised even when the cell also needs quoting', () => {
    for (const evil of ['=1+1,2', '+"x"', '-1\n2', '@A1', '\t=1', '\r=1', '-']) {
      const cell = csvCell(evil);
      const unquoted = cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell;
      assert.equal(unquoted, `'${evil}`, JSON.stringify(evil));
    }
    // Numbers: none of the numeric columns (level, BE, champions, skins) can be
    // negative; a negative number would be prefixed like any other "-" cell.
    assert.equal(csvCell(0), '0');
    assert.equal(csvCell(113385), '113385');
    assert.equal(csvCell(-5), "'-5");
    // A rank cell with LP in it is never touched.
    const [row] = rowsAsObjects(buildAccountsCsv([{ accountType: 'x', cache: { solo: { tier: 'GOLD', rank: 'IV', lp: 0, wins: 0, losses: 0 } } }]));
    assert.equal(row['Solo/Duo'], 'Gold IV 0 LP');
    assert.equal(row['Solo/Duo W/L'], '0W 0L', 'no "(NaN%)" with zero games');
  });

  test('CSV: bad or missing cached values never produce "undefined" / "null" / NaN', () => {
    const [row] = rowsAsObjects(buildAccountsCsv([{
      accountType: 'x', riotId: 'X#1', region: '__proto__', tags: 'not-an-array', goal: { tier: 'GOLD', rank: null },
      cache: { summonerLevel: undefined, solo: { tier: 42 }, flex: { tier: 'SILVER', rank: 'II', lp: 'abc', wins: 'x', losses: null } },
      inventory: { ownedSkins: 'nope' },
    }]));
    for (const [k, v] of Object.entries(row)) assert.ok(!/undefined|null|NaN/.test(v), `${k}: ${v}`);
    assert.equal(row.Region, '__proto__');
    assert.equal(row['Solo/Duo'], 'Unranked');
    assert.equal(row.Flex, 'Silver II 0 LP');
    assert.equal(row.Goal, 'Gold');
  });

  test(
    'CSV: an unreadable "Last refreshed" timestamp does not abort the whole export',
    () => {
      assert.doesNotThrow(() => buildAccountsCsv([{ accountType: 'x', cache: { fetchedAt: 'yesterday' } }]));
    }
  );

  test('CSV: 1,000 accounts with long notes build quickly', () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({
      accountType: `Acc ${i}`, riotId: `Name${i}#OCE`, region: 'oce', notes: 'x, "y"\n'.repeat(200), tags: ['a', 'b'],
      inventory: { ownedSkins: Array.from({ length: 300 }, (_, j) => ({ id: j })) },
    }));
    const t0 = Date.now();
    const csv = buildAccountsCsv(many);
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(rowsAsObjects(csv).length, 1000);
  });

  test('accounts:exportCsv reports a write failure instead of throwing (e.g. file locked / a folder)', async () => {
    wipe();
    store.saveAccounts([{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce' }]);
    const dir = path.join(userDataDir, 'a-folder.csv');
    fs.mkdirSync(dir);
    dialogQueue.save.push({ canceled: false, filePath: dir });
    const res = await invoke(ch.ACCOUNTS_EXPORT_CSV);
    assert.equal(res.ok, false);
    assert.match(res.error, /EISDIR|EPERM|EACCES/);
  });

  test('accounts:exportCsv never includes a saved password or the backup passphrase', async () => {
    wipe();
    store.saveSettings({ ...store.getSettings(), backupPassphraseEncrypted: 'PASSPHRASE-BLOB', apiKey: 'RGAPI-secret-key' });
    store.saveAccounts([{ id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', encryptedPassword: 'PW-BLOB', password: 'plain?' }]);
    const target = path.join(userDataDir, 'out.csv');
    dialogQueue.save.push({ canceled: false, filePath: target });
    assert.equal((await invoke(ch.ACCOUNTS_EXPORT_CSV)).ok, true);
    const text = fs.readFileSync(target, 'utf8');
    for (const secret of ['PW-BLOB', 'plain?', 'PASSPHRASE-BLOB', 'RGAPI-secret-key']) assert.ok(!text.includes(secret), secret);
  });

  // --- Playtime today -------------------------------------------------------------

  let seq = 70000;
  function match({ hoursAgo = 1, durationSec = 1500, queueId = 420, ts, win = true } = {}) {
    return { matchId: `OC1_${seq++}`, queueId, win, remake: false, durationSec, gameEndTimestamp: ts != null ? ts : NOW - hoursAgo * HOUR };
  }
  function history(list, fail) {
    let call = 0;
    return async ({ start, count }) => {
      call += 1;
      const failing = typeof fail === 'function' ? fail(call) : (fail || new Set());
      const slice = list.slice(start, start + count);
      return { matches: slice.filter((m) => !failing.has(m.matchId)), requestedCount: slice.length };
    };
  }
  const sum = (list) => list.reduce((s, m) => s + m.durationSec, 0);

  test('playtime: a page with a failed detail keeps what loaded, and the retry never double counts', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const day = Array.from({ length: 12 }, (_, i) => match({ hoursAgo: (i + 1) / 2, durationSec: 1000 + i }));
    const all = [...day, match({ ts: YESTERDAY_TS })];
    const flaky = day[7].matchId;
    pageImpl = history(all, (call) => (call === 1 ? new Set([flaky]) : new Set()));
    const acc = { id: 'a', region: 'oce' };
    let s = await ensureTodayMatches(acc, { puuid: 'p', games: all.slice(0, 5) }, 'k', {}, []);
    assert.equal(s.complete, false);
    assert.equal(todayPlaytimeSeconds(s), sum(day) - day[7].durationSec);
    for (let i = 0; i < 3; i++) s = await ensureTodayMatches(acc, { puuid: 'p', games: all.slice(0, 5) }, 'k', {}, []);
    assert.equal(s.complete, true);
    assert.equal(todayPlaytimeSeconds(s), sum(day), 'exact after retries');
  });

  test('playtime: a same-day v3 store is rebuilt once (one rescan), then refreshes are free', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const day = Array.from({ length: 9 }, (_, i) => match({ hoursAgo: i + 1, durationSec: 1200 }));
    const all = [...day, match({ ts: YESTERDAY_TS })];
    pageImpl = history(all);
    const acc = {
      id: 'a', region: 'oce',
      todayMatches: { v: 3, date: '2026-03-05', fivesKey: '', seen: all.map((m) => m.matchId), matches: [], complete: true },
    };
    pageCalls.length = 0;
    let s = await ensureTodayMatches(acc, { puuid: 'p', games: all.slice(0, 5) }, 'k', {}, []);
    assert.equal(s.v, 5);
    assert.ok(pageCalls.length >= 1, 'the migration pays one rescan');
    assert.equal(todayPlaytimeSeconds(s), 9 * 1200);
    pageCalls.length = 0;
    s = await ensureTodayMatches(acc, { puuid: 'p', games: all.slice(0, 5) }, 'k', {}, []);
    assert.equal(pageCalls.length, 0, 'no further cost');
    assert.equal(todayPlaytimeSeconds(s), 9 * 1200);
  });

  test('playtime: day rollover starts from zero; a game ending after midnight counts in full for the new day', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const acc = { id: 'a', region: 'oce' };
    const late = match({ hoursAgo: 0.5, durationSec: 2400 });
    pageImpl = history([]);
    let s = await ensureTodayMatches(acc, { puuid: 'p', games: [late, match({ ts: YESTERDAY_TS })] }, 'k', {}, []);
    assert.equal(todayPlaytimeSeconds(s), 2400);
    // Next day, 00:20 Sydney: a game that started 23:50 and ended 00:15.
    const nextDay = Date.UTC(2026, 2, 5, 13, 20);
    t.mock.timers.setTime(nextDay);
    const straddle = { ...match({ durationSec: 1500 }), gameEndTimestamp: nextDay - 5 * 60 * 1000 };
    s = await ensureTodayMatches(acc, { puuid: 'p', games: [straddle, late] }, 'k', {}, []);
    assert.equal(s.date, '2026-03-06');
    assert.equal(todayPlaytimeSeconds(s), 1500, "yesterday's 2400 s is gone; the straddling game counts whole");
  });

  test('playtime: learning a 5s queue id mid-scan restarts the day without doubling playtime', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const fivesGame = { ...match({ hoursAgo: 7, durationSec: 1800, queueId: 3140 }) };
    const day = [...Array.from({ length: 6 }, (_, i) => match({ hoursAgo: i + 1, durationSec: 1000 })), fivesGame];
    const all = [...day, match({ ts: YESTERDAY_TS })];
    pageImpl = history(all);
    const acc = { id: 'a', region: 'oce', lpLog: [{ queue: 'fives', gameId: Number(fivesGame.matchId.split('_')[1]) }] };
    const fives = [];
    const s = await ensureTodayMatches(acc, { puuid: 'p', games: all.slice(0, 5) }, 'k', {}, fives);
    assert.deepEqual(fives, [3140], "learned from the captured 5s game");
    assert.equal(todayPlaytimeSeconds(s), 6 * 1000 + 1800);
    const wl = todayWinLoss(s, fives);
    assert.equal(wl.solo.wins + wl.fives.wins, s.matches.length);
  });

  test('riot:fetch stores and returns a dated playtimeToday plus the learned fivesQueueIds', async (t) => {
    wipe();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    pageImpl = history([]);
    const games = [match({ hoursAgo: 1, durationSec: 1860 }), match({ hoursAgo: 2, durationSec: 600, queueId: 450 }), match({ ts: YESTERDAY_TS })];
    accountDataImpl = async () => ({ puuid: 'p1', ign: 'A#1', solo: null, flex: null, fives: null, games, fetchedAt: NOW });
    store.saveSettings({ ...store.getSettings(), apiKey: 'RGAPI-k', fivesQueueIds: [3140] });
    store.saveAccounts([{ id: 'a1', accountType: 'Main', riotId: 'A#1', region: 'oce' }]);
    const res = await invoke(ch.RIOT_FETCH, { id: 'a1' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.playtimeToday, { date: '2026-03-05', seconds: 2460 });
    assert.deepEqual(res.fivesQueueIds, [3140]);
    assert.deepEqual(store.getAccounts()[0].playtimeToday, { date: '2026-03-05', seconds: 2460 });
    // A failed refresh leaves the stored value alone.
    accountDataImpl = async () => { throw new Error('TIMEOUT'); };
    assert.equal((await invoke(ch.RIOT_FETCH, { id: 'a1' })).ok, false);
    assert.deepEqual(store.getAccounts()[0].playtimeToday, { date: '2026-03-05', seconds: 2460 });
  });

  test('lootVisible: every Loot item except the shard counts by default, on a fresh install and on upgrade', () => {
    const expected = ['orangeEssence', 'mythicEssence', 'keys', 'keyFragments', 'chests', 'eventTokens'];
    wipe();
    assert.deepEqual(store.getSettings().lootVisible, expected);
    store.saveSettings({ theme: 'slate' }); // a settings.json from before Loot existed
    assert.deepEqual(store.getSettings().lootVisible, expected);
    assert.deepEqual(invoke(ch.SETTINGS_GET).lootVisible, expected);
  });

  test('lootVisible is saved as known, unique Loot keys only', () => {
    wipe();
    invoke(ch.SETTINGS_SAVE, { lootVisible: ['keys', 'keys', '<img>', 7, 'skinShards'] });
    assert.deepEqual(store.getSettings().lootVisible, ['keys', 'skinShards']);
    invoke(ch.SETTINGS_SAVE, { lootVisible: [] });
    assert.deepEqual(store.getSettings().lootVisible, [], 'nothing ticked is a real choice');
    invoke(ch.SETTINGS_SAVE, { lootVisible: 'keys' });
    assert.deepEqual(store.getSettings().lootVisible, []);
  });

  test('decayNotify (Decay notifications) is off until turned on, and saved as a boolean only', () => {
    wipe();
    assert.equal(store.getSettings().decayNotify, false);
    assert.equal(invoke(ch.SETTINGS_GET).decayNotify, false);
    invoke(ch.SETTINGS_SAVE, { decayNotify: 'yes' });
    assert.equal(store.getSettings().decayNotify, false);
    invoke(ch.SETTINGS_SAVE, { decayNotify: true });
    assert.equal(store.getSettings().decayNotify, true);
  });

  // --- Settings payload parity -------------------------------------------------------

  test('every key the renderer sends through saveSettings is accepted by settings:save', () => {
    wipe();
    // The entry plus every feature module (settings code lives in src/renderer/).
    const moduleDir = fromRoot('src/renderer');
    const src = [fromRoot('src/renderer.js'), ...fs.readdirSync(moduleDir).filter((f) => f.endsWith('.js')).sort()
      .map((f) => path.join(moduleDir, f))].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    const keys = new Set();
    for (const m of src.matchAll(/window\.api\.saveSettings\(\{([^}]*)\}\)/g)) {
      for (const k of m[1].split(',')) keys.add(k.split(':')[0].trim());
    }
    for (const m of src.matchAll(/setAppearance\(\{\s*(\w+):/g)) keys.add(m[1]);
    const changes = /const changes = \{([^}]*)\}/.exec(src);
    for (const k of changes[1].split(',')) keys.add(k.split(':')[0].trim());
    if (/changes\.apiKey = apiKey/.test(src)) keys.add('apiKey');
    keys.delete('');

    const sample = {
      compactView: true, zoomLevel: 1.5, cloudBackupEnabled: true, localBackupIncludePasswords: true,
      cloudBackupIncludePasswords: true, defaultRegion: 'euw', launchOnStartup: true, autoUpdateCheck: false,
      closeToTray: true, apiKey: 'RGAPI-new', accentColor: 'green', theme: 'slate', lootVisible: ['keys', 'chests'],
      decayNotify: true,
      view: 'stats', statsPeriod: 'season', statsQueue: 'name:ARAM', statsAccounts: ['a1'],
    };
    for (const k of keys) {
      assert.ok(Object.prototype.hasOwnProperty.call(sample, k), `renderer sends "${k}" — add it to this test`);
      invoke(ch.SETTINGS_SAVE, { [k]: sample[k] });
      assert.deepEqual(store.getSettings()[k], sample[k], `settings:save dropped "${k}"`);
    }
    // Every sample key must still be found, so the scan can't silently shrink.
    assert.deepEqual([...keys].sort(), Object.keys(sample).sort());
  });
});
