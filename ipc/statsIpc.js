'use strict';

// The Stats tab and the cards' Rank history section read Daily Records (see
// lib/dailyRecords.js) through here.

const { ipcMain, BrowserWindow } = require('electron');
const channels = require('../ipcChannels');
const { getAccounts } = require('../lib/store');
const { readDailyRecords } = require('../lib/dailyRecords');
const { queueDisplayNames } = require('../lib/queues');
const { getHistoryFill, setFillProgressListener, reachedHistoryEnd } = require('../lib/historyFill');

function registerStatsIpc() {
  // Records of current Accounts only (a deleted Account's records wait for
  // the start-up prune), plus a display name for every Queue key known, and
  // the Accounts whose history fill has reached the end of Riot's match
  // history (their oldest game is as far back as Riot goes).
  ipcMain.handle(channels.STATS_GET, () => {
    const ids = new Set(getAccounts().map((a) => a.id));
    const { records, fill } = readDailyRecords();
    const current = {};
    for (const [id, days] of Object.entries(records)) if (ids.has(id)) current[id] = days;
    const historyComplete = Object.keys(fill || {}).filter((id) => ids.has(id) && reachedHistoryEnd(fill[id]));
    return { records: current, queueNames: queueDisplayNames(), historyComplete };
  });

  // The history fill's progress: asked for when the Stats tab opens, then
  // pushed on every change.
  ipcMain.handle(channels.STATS_GET_FILL_PROGRESS, () => getHistoryFill().getProgress());
  setFillProgressListener((progress) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channels.STATS_FILL_PROGRESS, progress);
    }
  });
}

module.exports = { registerStatsIpc };
