'use strict';

// System tray icon. Always present while the app runs; its menu shows the
// account signed in on this PC and how its day is going (both pushed from
// the renderer via tray:status — the renderer already polls the League
// Client and holds today's numbers), plus Open / Refresh all / Quit.
//
// With the "closeToTray" setting on, closing the window only hides it (see
// main.js), so the tray is how you get it back or really quit.

const path = require('path');
const { app, Tray, Menu, nativeImage } = require('electron');
const channels = require('../ipcChannels');

const MAX_LABEL_LENGTH = 80;

let tray = null;
let getWindow = () => null;
let status = { signedIn: null, today: null };

function showWindow() {
  const win = getWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Labels come from the renderer — keep them short plain strings.
function cleanLabel(v) {
  return typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH) : null;
}

// On Windows "&" in a menu label marks a mnemonic; "&&" shows a literal "&".
const menuText = (v) => v.replace(/&/g, '&&');

function buildMenu() {
  const items = [{ label: 'Open League Account Manager', click: showWindow }, { type: 'separator' }];
  items.push({ label: status.signedIn ? `Signed in: ${menuText(status.signedIn)}` : 'Not signed in on this PC', enabled: false });
  if (status.today) items.push({ label: `Today: ${menuText(status.today)}`, enabled: false });
  items.push(
    { type: 'separator' },
    {
      label: 'Refresh all accounts',
      click: () => {
        const win = getWindow();
        if (win) win.webContents.send(channels.TRAY_REFRESH_ALL);
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  );
  return Menu.buildFromTemplate(items);
}

function refreshTray() {
  if (!tray) return;
  tray.setContextMenu(buildMenu());
  const lines = ['League Account Manager'];
  if (status.signedIn) lines.push(status.signedIn);
  if (status.today) lines.push(`Today: ${status.today}`);
  tray.setToolTip(lines.join('\n'));
}

function createTray(windowGetter) {
  getWindow = windowGetter;
  if (tray || !Tray) return tray;
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'AccManageIcon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
  refreshTray();
  return tray;
}

// Called from ipc/trayIpc.js with whatever the renderer sent.
function setTrayStatus(next) {
  status = {
    signedIn: cleanLabel(next && next.signedIn),
    today: cleanLabel(next && next.today),
  };
  refreshTray();
  return status;
}

function hasTray() {
  return Boolean(tray);
}

module.exports = { createTray, setTrayStatus, showWindow, hasTray };
