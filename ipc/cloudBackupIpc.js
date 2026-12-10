'use strict';

const fs = require('fs');
const { ipcMain, BrowserWindow, dialog, shell } = require('electron');
const channels = require('../ipcChannels');
const { getSettings, saveSettings } = require('../lib/store');
const { restoreBackupFile } = require('../lib/backup');
const { CLOUD_BACKUP_KIND, runCloudBackupNow } = require('../lib/cloudBackup');

function registerCloudBackupIpc() {
  ipcMain.handle(channels.CLOUD_BACKUP_CHOOSE_FOLDER, async () => {
    const win = BrowserWindow.getFocusedWindow();
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Choose a cloud-synced folder for backups',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths[0]) return { ok: false, error: 'CANCELED' };

    saveSettings({ ...getSettings(), cloudBackupFolder: filePaths[0] });
    return { ok: true, folder: filePaths[0] };
  });

  ipcMain.handle(channels.CLOUD_BACKUP_OPEN_FOLDER, () => {
    const folder = getSettings().cloudBackupFolder;
    if (!folder) return { ok: false, error: 'NO_FOLDER' };
    try {
      fs.mkdirSync(folder, { recursive: true });
      shell.openPath(folder);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: 'FOLDER_UNAVAILABLE' };
    }
  });

  // passphraseUnavailable: see backupPassphrase in lib/backup.js.
  ipcMain.handle(channels.CLOUD_BACKUP_RUN_NOW, () => runCloudBackupNow());

  // Cloud backups live in a user-chosen folder rather than a fixed one, so
  // the file picker starts there instead of the renderer having to know the
  // path.
  ipcMain.handle(channels.CLOUD_BACKUP_RESTORE, async (_e, { passphrase } = {}) => {
    const win = BrowserWindow.getFocusedWindow();
    const settings = getSettings();
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Restore from cloud backup',
      defaultPath: settings.cloudBackupFolder || undefined,
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePaths[0]) return { ok: false, error: 'CANCELED' };

    return restoreBackupFile(filePaths[0], { passphrase, kind: CLOUD_BACKUP_KIND });
  });
}

module.exports = { registerCloudBackupIpc };
