'use strict';

// Fourth QA pass: main.js startup when the tray icon can't be created.
// createTray() runs in the middle of app.whenReady().then(...), before the
// auto-updater, launch-on-startup sync, backups and the 'activate' handler.
// Loaded in its own process (node --test isolates files) with a Tray whose
// constructor throws.

const test = require('node:test');
const assert = require('node:assert/strict');
const { installElectronStub, stubModule, fromRoot, flush } = require('./helpers/stubs');

const env = installElectronStub();
const { electron } = env;

const windows = [];
const startupErrors = [];
const appEvents = new Map();
let resolveReady;
const readyPromise = new Promise((r) => { resolveReady = r; });
Object.assign(electron.app, {
  requestSingleInstanceLock: () => true,
  quit: () => {},
  on: (ev, fn) => { appEvents.set(ev, fn); },
  // The chained promise gets a catch here only so the test runner does not
  // report a stray unhandled rejection after the test; in the real app it is
  // unhandled.
  whenReady: () => ({ then: (fn) => { const p = readyPromise.then(fn); p.catch((e) => startupErrors.push(e)); return p; } }),
  isReady: () => true,
});
class FakeBrowserWindow {
  constructor() { this.webContents = { on() {}, setWindowOpenHandler() {}, getURL: () => '', send() {} }; windows.push(this); }
  setMenuBarVisibility() {}
  loadFile() {}
  on() {}
  static getAllWindows() { return windows; }
  static getFocusedWindow() { return windows[0] || null; }
}
electron.BrowserWindow = FakeBrowserWindow;
electron.Tray = class { constructor() { throw new Error('Failed to create tray icon'); } };
electron.Menu = { setApplicationMenu: () => {}, buildFromTemplate: (items) => ({ items }) };
electron.nativeImage = { createFromPath: () => ({ resize() { return this; } }) };

let updaterStarted = 0;
stubModule(fromRoot('lib/updater.js'), {
  initAutoUpdater: () => { updaterStarted += 1; }, applyAutoCheckSetting: () => {}, checkForUpdates: async () => ({}),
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

const realSetInterval = global.setInterval;
global.setInterval = () => 0;
require('../main');

test(
  'a tray icon that fails to construct does not abort the rest of startup',
  async () => {
    resolveReady();
    await flush();
    await flush();
    global.setInterval = realSetInterval;
    assert.equal(windows.length, 1, 'the window itself is created first');
    assert.deepEqual(startupErrors.map((e) => e.message), [], 'startup callback did not throw');
    assert.equal(updaterStarted, 1, 'auto-updater still initialised');
    assert.equal(typeof appEvents.get('activate'), 'function');
  }
);
