'use strict';

const { ipcMain } = require('electron');
const channels = require('../ipcChannels');
const { setTrayStatus } = require('../lib/tray');

function registerTrayIpc() {
  // The renderer pushes the signed-in account and its day so far; the tray
  // menu and tooltip show them (see lib/tray.js).
  ipcMain.handle(channels.TRAY_STATUS, (_e, next) => {
    setTrayStatus(next);
    return true;
  });
}

module.exports = { registerTrayIpc };
