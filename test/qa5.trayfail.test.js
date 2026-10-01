'use strict';

// Fifth QA pass (N32): with no tray icon, "close to tray" must not hide the
// window (there would be no way back), the app must still quit normally, and
// a second launch must still bring the window up. main.js runs against a fake
// Electron whose Tray constructor throws, with closeToTray saved as true.

const test = require('node:test');
const assert = require('node:assert/strict');
const { installElectronStub, stubModule, fromRoot, flush } = require('./helpers/stubs');

const env = installElectronStub();
const { electron } = env;

const windows = [];
const startupErrors = [];
const appEvents = new Map();
let quits = 0;
let resolveReady;
const readyPromise = new Promise((r) => { resolveReady = r; });
Object.assign(electron.app, {
  requestSingleInstanceLock: () => true,
  quit: () => { quits += 1; for (const fn of appEvents.get('before-quit') || []) fn(); },
  on: (ev, fn) => { appEvents.set(ev, [...(appEvents.get(ev) || []), fn]); },
  whenReady: () => ({ then: (fn) => { const p = readyPromise.then(fn); p.catch((e) => startupErrors.push(e)); return p; } }),
  isReady: () => true,
});
class FakeBrowserWindow {
  constructor() {
    this.webContents = { on() {}, setWindowOpenHandler() {}, getURL: () => '', send() {} };
    this.handlers = {};
    this.hidden = false;
    this.shown = 0;
    windows.push(this);
  }
  setMenuBarVisibility() {}
  loadFile() {}
  on(ev, fn) { this.handlers[ev] = fn; }
  hide() { this.hidden = true; }
  show() { this.hidden = false; this.shown += 1; }
  focus() {}
  isMinimized() { return false; }
  restore() {}
  static getAllWindows() { return windows; }
  static getFocusedWindow() { return windows[0] || null; }
}
electron.BrowserWindow = FakeBrowserWindow;
electron.Tray = class { constructor() { throw new Error('Failed to create tray icon'); } };
electron.Menu = { setApplicationMenu: () => {}, buildFromTemplate: (items) => ({ items }) };
electron.nativeImage = { createFromPath: () => ({ resize() { return this; } }) };

stubModule(fromRoot('lib/updater.js'), {
  initAutoUpdater: () => {}, applyAutoCheckSetting: () => {}, checkForUpdates: async () => ({}),
  getUpdateState: () => ({}), quitAndInstall: () => {},
});
stubModule(fromRoot('lib/mastery.js'), { refreshMasteryIfStale: async () => null });
stubModule(fromRoot('lib/riotClient.js'), {
  findRiotClientPath: () => null, endRiotClientSession: async () => ({ ok: true }),
  readInstallManifest: () => null, localApiRequest: async () => { throw new Error('no LCU'); },
});
stubModule(fromRoot('lib/leagueClientApi.js'), {
  getCurrentSummoner: async () => ({ signedIn: false }), closeLeagueClient: async () => ({ ok: true }),
});

const store = require('../lib/store');
store.saveSettings({ ...store.getSettings(), closeToTray: true });

const realSetInterval = global.setInterval;
global.setInterval = () => 0;
const realConsoleError = console.error;
console.error = () => {};
require('../main');

test('N32: no tray -> close really closes, quit works, second launch shows the window', async (t) => {
  resolveReady();
  await flush();
  await flush();
  global.setInterval = realSetInterval;
  console.error = realConsoleError;
  const { hasTray } = require('../lib/tray');

  await t.test('startup completed without a tray', () => {
    assert.deepEqual(startupErrors, []);
    assert.equal(hasTray(), false);
    assert.equal(windows.length, 1);
    assert.equal(store.getSettings().closeToTray, true, 'precondition: close-to-tray is on');
  });

  await t.test('second-instance still brings the window up', () => {
    windows[0].hidden = true;
    for (const fn of appEvents.get('second-instance')) fn();
    assert.equal(windows[0].hidden, false);
  });

  await t.test('closing the window is not cancelled (no hide into a missing tray)', () => {
    let prevented = false;
    windows[0].handlers.close({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(windows[0].hidden, false);
  });

  await t.test('window-all-closed then quits the app (Windows)', () => {
    for (const fn of appEvents.get('window-all-closed')) fn();
    if (process.platform !== 'darwin') assert.equal(quits, 1);
  });
});
