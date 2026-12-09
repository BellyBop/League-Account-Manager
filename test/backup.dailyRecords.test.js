'use strict';

// Daily Records in backups: export -> import round trip through the backup
// IPC, merging with what's already here, and sanitising a hostile file.

process.env.TZ = 'Australia/Sydney';

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('backup: Daily Records', () => {
  freshWorld();

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, makeTempDir } = require('./helpers/stubs');

  const { invoke, userDataDir, dialogQueue } = installElectronStub();
  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  const { readDailyRecords, writeDayRecord, updateDailyRecords } = require('../lib/dailyRecords');
  require('../ipc/backupIpc').registerBackupIpc();

  const gold = { tier: 'GOLD', division: 'II', lp: 40 };
  const plat = { tier: 'PLATINUM', division: 'IV', lp: 3 };
  const day = (games, solo = null, flex = null) => ({
    queues: { solo: { games, wins: games, losses: 0, seconds: games * 1800 } },
    rank: { solo, flex, fives: null },
  });

  function reset() {
    for (const f of fs.readdirSync(userDataDir)) fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
    store.saveAccounts([
      { id: 'a', accountType: 'Main', riotId: 'A#1', region: 'oce', cache: null },
      { id: 'b', accountType: 'Smurf', riotId: 'B#2', region: 'oce', cache: null },
    ]);
  }

  async function exportTo() {
    const file = path.join(makeTempDir(), 'backup.json');
    dialogQueue.save.push({ canceled: false, filePath: file });
    assert.equal((await invoke(ch.BACKUP_EXPORT)).ok, true);
    return file;
  }

  async function importFrom(file) {
    dialogQueue.open.push({ canceled: false, filePaths: [file] });
    return invoke(ch.BACKUP_IMPORT, {});
  }

  test('export then import round-trips records', async () => {
    reset();
    writeDayRecord('a', '2026-03-01', day(3, gold));
    writeDayRecord('b', '2026-03-02', day(1, null, plat));
    const file = await exportTo();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).dailyRecords.a['2026-03-01'], day(3, gold));

    fs.rmSync(path.join(userDataDir, 'dailyRecords.json'));
    const res = await importFrom(file);
    assert.equal(res.ok, true);
    const { records } = readDailyRecords();
    assert.deepEqual(records.a['2026-03-01'], day(3, gold));
    assert.deepEqual(records.b['2026-03-02'], day(1, null, plat));
  });

  test('merge keeps local data, takes the backup\'s rank only where the local one is null', async () => {
    reset();
    writeDayRecord('a', '2026-03-01', day(3, null, plat));
    writeDayRecord('a', '2026-03-02', day(2, gold));
    const file = await exportTo();
    // Now locally: the 1st loses its Flex rank reading and gains a Solo one,
    // the 2nd gets more games, and a new day appears.
    writeDayRecord('a', '2026-03-01', day(5, gold, null));
    writeDayRecord('a', '2026-03-02', { queues: {}, rank: { solo: null, flex: null, fives: null } });
    writeDayRecord('a', '2026-03-03', day(1));
    await importFrom(file);
    const days = readDailyRecords().records.a;
    assert.deepEqual(days['2026-03-01'], day(5, gold, plat), 'local games and Solo rank; the backup fills the null Flex');
    assert.deepEqual(days['2026-03-02'], day(2, gold), 'empty local day: the backup fills it');
    assert.deepEqual(days['2026-03-03'], day(1));
  });

  test('a day with games on both sides keeps whichever has more, rank merged as before', async () => {
    reset();
    writeDayRecord('a', '2026-03-01', day(6, null, plat));
    writeDayRecord('a', '2026-03-02', day(1));
    const file = await exportTo();
    // Locally, the 1st now has only part of its games (a capped refresh),
    // and the 2nd has more than the backup.
    writeDayRecord('a', '2026-03-01', day(2, gold));
    writeDayRecord('a', '2026-03-02', day(4));
    await importFrom(file);
    const days = readDailyRecords().records.a;
    assert.deepEqual(days['2026-03-01'], day(6, gold, plat), 'the backup\'s fuller day, local Solo rank kept');
    assert.deepEqual(days['2026-03-02'], day(4), 'the local fuller day');
  });

  test('a backup never replaces a local non-null rank with null', async () => {
    reset();
    writeDayRecord('a', '2026-03-01', day(1));
    const file = await exportTo();
    writeDayRecord('a', '2026-03-01', day(1, gold, plat));
    await importFrom(file);
    assert.deepEqual(readDailyRecords().records.a['2026-03-01'].rank, { solo: gold, flex: plat, fives: null });
  });

  test("captured games round-trip, and a restore keeps both sides' games and its refresh time", async () => {
    reset();
    const figures = { champion: 'Jinx', opponent: null, win: true, kills: 1, deaths: 2, assists: 3, cs: 100, vision: 10, teamKills: 9, durationSec: 1500, patch: '16.23' };
    const captured = (at, lp, over = {}) => ({ queue: 'solo', at, tier: 'GOLD', division: 'II', lp, lpChange: 20, matchId: `OC1_${at}`, figures: null, ...over });
    const rankAt = Date.UTC(2026, 2, 1, 3);
    writeDayRecord('a', '2026-03-01', { ...day(2, gold), rankAt, gameRanks: [captured(1000, 20, { figures }), captured(2000, 40)] });
    const file = await exportTo();
    fs.rmSync(path.join(userDataDir, 'dailyRecords.json'));
    await importFrom(file);
    let saved = readDailyRecords().records.a['2026-03-01'];
    assert.deepEqual(saved.gameRanks, [captured(1000, 20, { figures }), captured(2000, 40)]);
    assert.equal(saved.rankAt, rankAt);

    // Locally: the first game only, without its figures, and a newer one.
    writeDayRecord('a', '2026-03-01', { ...day(2, gold), rankAt: rankAt + 1, gameRanks: [captured(1000, 20), captured(3000, 60)] });
    await importFrom(file);
    saved = readDailyRecords().records.a['2026-03-01'];
    assert.deepEqual(saved.gameRanks.map((g) => g.at), [1000, 2000, 3000], "every game either side captured");
    assert.equal(saved.gameRanks[0].figures.champion, 'Jinx', "the backup's figures fill ours");
    assert.equal(saved.rankAt, rankAt + 1, 'our rank, so our time');
  });

  test("ranked games from match history round-trip, and a restore keeps both sides'", async () => {
    reset();
    const game = (at, over = {}) => ({ queue: 'solo', at, matchId: `OC1_${at}`, win: true, figures: null, ...over });
    writeDayRecord('a', '2026-03-01', { ...day(2, gold), rankedGames: [game(1000), game(2000, { win: false })] });
    const file = await exportTo();
    fs.rmSync(path.join(userDataDir, 'dailyRecords.json'));
    await importFrom(file);
    assert.deepEqual(readDailyRecords().records.a['2026-03-01'].rankedGames, [game(1000), game(2000, { win: false })]);

    writeDayRecord('a', '2026-03-01', { ...day(2, gold), rankedGames: [game(3000)] });
    await importFrom(file);
    assert.deepEqual(readDailyRecords().records.a['2026-03-01'].rankedGames.map((g) => g.at), [1000, 2000, 3000]);
  });

  test('hostile values are dropped', async () => {
    reset();
    const file = path.join(makeTempDir(), 'evil.json');
    const long = 'x'.repeat(500);
    fs.writeFileSync(file, JSON.stringify({
      version: 2,
      accounts: [{ id: 'a', riotId: 'A#1', region: 'oce' }],
      dailyRecords: {
        a: {
          '2026-03-01': {
            queues: {
              solo: { games: 'NaN', wins: 1, losses: 0, seconds: 10 },
              q450: { games: 2, wins: 1, losses: 1, seconds: 2400 },
              [long]: { games: 1, wins: 1, losses: 0, seconds: 1 },
              '<img src=x>': { games: 1, wins: 1, losses: 0, seconds: 1 },
              flex: { games: -1, wins: 0, losses: 0, seconds: 0 },
              q440: { games: 1e12, wins: 0, losses: 0, seconds: 0 },
              constructor: { games: 1, wins: 0, losses: 0, seconds: 0 },
            },
            rank: { solo: { tier: 'WOOD', division: 'I', lp: 5 }, flex: { tier: 'GOLD', division: 'V', lp: 1 } },
          },
          'not-a-day': day(1, gold),
          [long]: day(1, gold),
          '2026-03-02': { queues: 'lots', rank: { solo: { tier: 'GOLD', division: 'I', lp: NaN } } },
          '2026-03-03': { queues: {}, rank: { solo: { tier: 'MASTER', division: 'I', lp: 99 }, flex: { tier: 'GOLD', division: 'I', lp: '7' } } },
        },
        [long]: { '2026-03-01': day(1) },
        ghost: { '2026-03-01': day(1) },
      },
    }));
    const res = await importFrom(file);
    assert.equal(res.ok, true);
    const { records } = readDailyRecords();
    assert.deepEqual(Object.keys(records), ['a'], 'unknown Accounts and long keys are dropped');
    assert.deepEqual(Object.keys(records.a).sort(), ['2026-03-01', '2026-03-03']);
    assert.deepEqual(records.a['2026-03-01'], {
      queues: { q450: { games: 2, wins: 1, losses: 1, seconds: 2400 } },
      rank: { solo: null, flex: null, fives: null },
    });
    assert.deepEqual(records.a['2026-03-03'].rank, { solo: { tier: 'MASTER', division: null, lp: 99 }, flex: null, fives: null });
  });

  test('old backups without records still restore, and local records stay', async () => {
    reset();
    writeDayRecord('a', '2026-03-01', day(2, gold));
    const file = path.join(makeTempDir(), 'old.json');
    fs.writeFileSync(file, JSON.stringify({ version: 2, accounts: [{ id: 'a', riotId: 'A#1', region: 'oce' }] }));
    const res = await importFrom(file);
    assert.equal(res.ok, true);
    assert.equal(res.count, 1);
    assert.deepEqual(readDailyRecords().records.a['2026-03-01'], day(2, gold));
  });

  test('fill cursors are not backed up, and a restore restarts the fill', async () => {
    reset();
    writeDayRecord('a', '2026-03-01', day(2, gold));
    updateDailyRecords((doc) => { doc.fill.a = { token: 't', back: { done: true } }; });
    const file = await exportTo();
    assert.equal('fill' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
    await importFrom(file);
    assert.deepEqual(readDailyRecords().fill, {});
  });

  test('records follow the Account when the backup knows it by another id', async () => {
    reset();
    // This PC: the Account was re-added (id 'a'); the backup has it as 'old-a'.
    writeDayRecord('a', '2026-03-05', day(1, gold));
    const file = path.join(makeTempDir(), 'other-pc.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 2,
      accounts: [{ id: 'old-a', riotId: 'a #1', region: 'oce' }],
      dailyRecords: { 'old-a': { '2026-03-01': day(4, plat) } },
    }));
    await importFrom(file);
    const days = readDailyRecords().records['old-a'];
    assert.deepEqual(days['2026-03-01'], day(4, plat));
    assert.deepEqual(days['2026-03-05'], day(1, gold), 'this PC\'s history moves to the restored Account');
  });
});
