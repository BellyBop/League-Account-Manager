'use strict';

const { app, BrowserWindow, Menu, dialog, shell } = require('electron');
const path = require('path');

const { registerSettingsIpc } = require('./ipc/settingsIpc');
const { registerAccountsIpc, clearCopiedPassword } = require('./ipc/accountsIpc');
const { registerRiotDataIpc } = require('./ipc/riotDataIpc');
const { registerMasteryIpc } = require('./ipc/masteryIpc');
const { registerBackupIpc } = require('./ipc/backupIpc');
const { registerCloudBackupIpc } = require('./ipc/cloudBackupIpc');
const { registerMiscIpc } = require('./ipc/miscIpc');
const { registerLeagueClientIpc } = require('./ipc/leagueClientIpc');
const { registerUpdateIpc } = require('./ipc/updateIpc');
const { initAutoUpdater } = require('./lib/updater');
const { createTray, hasTray } = require('./lib/tray');
const { registerTrayIpc } = require('./ipc/trayIpc');
const { registerLiveGameIpc } = require('./ipc/liveGameIpc');
const { registerStatsIpc } = require('./ipc/statsIpc');

const { checkApiKeyExpiry, checkDecayNotifications } = require('./lib/notifications');
const { refreshMasteryIfStale } = require('./lib/mastery');
const { runAutoBackupIfDue } = require('./lib/backup');
const { runCloudBackupIfDue } = require('./lib/cloudBackup');
const { HOUR } = require('./lib/constants');
const { getSettings, getAccounts, setAccountsRecoveryHandler } = require('./lib/store');
const { pruneDeletedAccounts, fillFromLpLogAndMatchCache } = require('./lib/dailyRecords');
const { loadMatchCache } = require('./lib/matchCache');
const { getHistoryFill } = require('./lib/historyFill');
const { applyLaunchOnStartup } = require('./lib/autoLaunch');

// Only one instance should ever be running. Without this, launching the app
// again (double-clicking the shortcut while it's already open, or the OS
// auto-starting it via "Launch on startup" on top of an instance that never
// closed) silently spawns a second, fully independent process — same window
// title, no visible difference, but it can't see the first instance's state
// and any install/update done in between won't be reflected in whichever one
// you happen to be looking at. Losing the lock means another instance beat
// us to it, so just hand off to that one instead.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  return;
}
app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show(); // it may be hidden in the tray
    win.focus();
  }
});

// Set once a real quit is under way (tray "Quit", an update install, the OS
// shutting down), so the close-to-tray handler below lets the window close.
let isQuitting = false;
app.on('before-quit', () => { isQuitting = true; });

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#0a0e14',
    title: 'League Account Manager',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Without this, Chromium throttles the renderer's setInterval timers
      // once the window loses focus — which is exactly what happens the
      // whole time you're actually playing League (the game has focus, this
      // window doesn't). That silently slows the active-account poll enough
      // to miss short-lived gameflow phases like EndOfGame entirely.
      backgroundThrottling: false,
    },
  });
  win.setMenuBarVisibility(false);
  // The window only ever shows our own bundled page. Any attempt to navigate
  // it elsewhere or open a new window (an injected link, a drag-and-dropped
  // URL) is blocked — a remote page loaded here would still get the
  // preload's window.api. Real web links go to the system browser instead.
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    console.log(`[renderer] ${message} (${sourceId}:${line})`);
  });
  // "Keep running in the tray": closing the window just hides it — the
  // League Client poll and LP capture keep going. The tray icon brings it
  // back, and its Quit really quits.
  win.on('close', (e) => {
    if (!isQuitting && hasTray() && getSettings().closeToTray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  return win;
}

// accounts.json was unreadable and has been moved aside (see getAccounts in
// lib/store.js) — tell the user what happened and where the original went,
// rather than silently showing fewer (or no) accounts.
setAccountsRecoveryHandler(({ quarantinedTo, recoveredFromBackup }) => {
  const show = () => dialog.showMessageBox({
    type: 'warning',
    title: 'Account list recovered',
    message: recoveredFromBackup
      ? 'Your account list file was damaged, so it was restored from its automatic backup copy.'
      : 'Your account list file was damaged and no backup copy was available.',
    detail: `The damaged file was kept, not deleted:
${quarantinedTo}

You can also restore from a backup in Settings.`,
  });
  if (app.isReady()) show();
  else app.whenReady().then(show);
});

registerSettingsIpc();
registerAccountsIpc();
registerRiotDataIpc();
registerMasteryIpc();
registerBackupIpc();
registerCloudBackupIpc();
registerMiscIpc();
registerLeagueClientIpc();
registerUpdateIpc();
registerTrayIpc();
registerLiveGameIpc();
registerStatsIpc();

app.whenReady().then(() => {
  // The menu bar's already hidden, but Electron's default menu still
  // registers accelerators (Ctrl+R = reload, etc.) that would fight with our
  // own in-app keyboard shortcuts. Removing it entirely frees those keys up.
  Menu.setApplicationMenu(null);

  createWindow();
  // Best-effort: a tray that can't be created (no tray area, a bad icon)
  // must not take the rest of startup down with it. hasTray() tells the
  // close handler there's no way back from a hidden window.
  try {
    createTray(() => BrowserWindow.getAllWindows()[0] || null);
  } catch (e) {
    console.error('Tray unavailable:', e && e.message ? e.message : e);
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // Re-apply on every launch so the OS-level login item stays in sync even
  // if the user removed it some other way (e.g. Windows' Task Manager >
  // Startup apps) without touching our Settings screen.
  applyLaunchOnStartup(getSettings().launchOnStartup);

  // A deleted Account's Daily Records are kept until now: the delete's Undo
  // lives in memory only, so after a restart it can't come back.
  try {
    pruneDeletedAccounts(getAccounts().map((a) => a.id));
  } catch (e) {
    console.error('Daily Record prune skipped:', e && e.message ? e.message : e);
  }

  // What the per-game LP logs and the match cache give the Daily Records:
  // rank readings for days that have none (so the first tracked day's games
  // count as LP gained, see ranksFromLpLog), each captured game's rank, and
  // each ranked game in match history (for the games the LP log missed).
  // Done before the window asks for the records.
  try {
    fillFromLpLogAndMatchCache(getAccounts(), loadMatchCache(), getSettings().fivesQueueIds || []);
  } catch (e) {
    console.error('Daily Record fill from the LP logs and match cache skipped:', e && e.message ? e.message : e);
  }

  // Past days' games, wins, losses and playtime, filled in the background.
  getHistoryFill().run();

  initAutoUpdater();
  refreshMasteryIfStale(false);
  runAutoBackupIfDue();
  runCloudBackupIfDue();
  setInterval(checkApiKeyExpiry, 5 * 60 * 1000);
  // Decay counts down by local day: a half-hourly check catches a new day soon
  // after midnight (or after waking from sleep) without nagging.
  checkDecayNotifications();
  setInterval(() => checkDecayNotifications(), 30 * 60 * 1000);
  setInterval(() => refreshMasteryIfStale(false), 6 * HOUR);
  setInterval(runAutoBackupIfDue, 6 * HOUR);
  setInterval(runCloudBackupIfDue, 6 * HOUR);
});

// A copied password would otherwise outlive the app if it quits within the
// 30-second auto-clear window.
app.on('before-quit', clearCopiedPassword);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
