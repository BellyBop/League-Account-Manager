'use strict';

// Main-process side of: CSV export, playtime today, the tray status, and
// the new settings (closeToTray, accentColor, theme).

process.env.TZ = 'Australia/Sydney';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

const env = installElectronStub();
const { invoke, dialogQueue, userDataDir } = env;
stubModule(fromRoot('lib/riotClient.js'), { readInstallManifest: () => null, localApiRequest: async () => { throw new Error('offline'); } });
stubModule(fromRoot('lib/leagueClientApi.js'), { getCurrentSummoner: async () => ({ signedIn: false }), signOut: async () => ({ ok: true }) });
let pageImpl = async () => ({ matches: [], requestedCount: 0 });
stubModule(fromRoot('lib/riotApi.js'), {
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
      label: 'Main', riotId: 'Belly#999', region: 'oce', tags: ['duo', 'flex only'], notes: 'line1\nline2, "quoted"',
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
    { label: 'Smurf', riotId: 'X#1', region: 'mars' },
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
  store.saveAccounts([{ id: 'a', label: 'Main', riotId: 'A#1', region: 'oce', encryptedPassword: 'BLOB' }]);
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
