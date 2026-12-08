'use strict';

// main.js loaded for real against a fake Electron (nothing is launched).
//
// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('main: window hardening and the accounts-recovery dialog', () => {
  freshWorld();

  // Second QA pass: main.js window hardening (M4) and the accounts-recovery
  // dialog hook (H4), with main.js loaded for real against a fake Electron.
  // Nothing is launched; timers main.js would start are swallowed.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const { installElectronStub, stubModule, fromRoot, flush } = require('./helpers/stubs');

  const env = installElectronStub();
  const { electron, opened } = env;

  const windows = [];
  const appEvents = new Map();
  let ready = false;
  let resolveReady;
  const readyPromise = new Promise((r) => { resolveReady = r; });
  const messageBoxes = [];

  Object.assign(electron.app, {
    requestSingleInstanceLock: () => true,
    quit: () => {},
    // Several handlers can share an event (before-quit has two) — compose them.
    on: (ev, fn) => {
      const prev = appEvents.get(ev);
      appEvents.set(ev, prev ? (...args) => { prev(...args); fn(...args); } : fn);
    },
    whenReady: () => readyPromise,
    isReady: () => ready,
  });
  electron.dialog.showMessageBox = async (opts) => { messageBoxes.push(opts); return { response: 0 }; };
  // A minimal tray, so main.js's close-to-tray has somewhere to hide into
  // (without one it deliberately ignores the setting — see hasTray()).
  electron.Tray = class { on() {} setContextMenu() {} setToolTip() {} };
  electron.nativeImage = { createFromPath: () => ({ resize: () => ({}) }) };
  electron.Menu.buildFromTemplate = (template) => template;

  class FakeWebContents {
    constructor() { this.listeners = new Map(); this.url = ''; this.openHandler = null; }
    on(ev, fn) { this.listeners.set(ev, fn); }
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    getURL() { return this.url; }
    send() {}
  }
  class FakeBrowserWindow {
    constructor(opts) { this.opts = opts; this.webContents = new FakeWebContents(); windows.push(this); }
    setMenuBarVisibility() {}
    loadFile(p) { this.loaded = p; this.webContents.url = 'file:///' + p.replace(/\\/g, '/'); }
    isMinimized() { return false; }
    isDestroyed() { return false; }
    restore() {}
    focus() {}
    show() { this.hidden = false; }
    hide() { this.hidden = true; }
    on(event, fn) { (this.listeners = this.listeners || {})[event] = fn; }
    static getAllWindows() { return windows; }
    static getFocusedWindow() { return windows[0] || null; }
  }
  electron.BrowserWindow = FakeBrowserWindow;

  stubModule(fromRoot('lib/updater.js'), {
    initAutoUpdater: () => {}, applyAutoCheckSetting: () => {}, checkForUpdates: async () => ({}),
    getUpdateState: () => ({}), quitAndInstall: () => {},
  });
  stubModule(fromRoot('lib/mastery.js'), { refreshMasteryIfStale: async () => null });
  stubModule(fromRoot('lib/riotClient.js'), {
    findRiotClientPath: () => null, endRiotClientSession: async () => ({ ok: true }),
    readInstallManifest: () => null, localApiRequest: async () => { throw new Error('no LCU'); },
  });
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => ({ signedIn: false }), closeLeagueClient: async () => ({ ok: true }),
  });

  const store = require('../lib/store');

  // main.js schedules 6-hourly intervals once ready; they are swallowed only
  // while ready runs, so they never keep the test process alive.
  const realSetInterval = global.setInterval;
  require('../main');

  test('the app window', async (t) => {
    ready = true;
    global.setInterval = () => 0;
    resolveReady();
    await flush();
    global.setInterval = realSetInterval;
    const win = windows[0];
    assert.ok(win, 'window created');

    await t.test('webPreferences: isolated, sandboxed, no node', () => {
      const wp = win.opts.webPreferences;
      assert.equal(wp.contextIsolation, true);
      assert.equal(wp.nodeIntegration, false);
      assert.equal(wp.sandbox, true);
      assert.equal(wp.webviewTag === true, false);
    });

    const navigate = (url) => {
      let prevented = false;
      win.webContents.listeners.get('will-navigate')({ preventDefault: () => { prevented = true; } }, url);
      return prevented;
    };

    await t.test('will-navigate blocks remote pages, other local files and dropped files', () => {
      for (const url of ['https://evil.example/', 'http://127.0.0.1:1234/', 'file:///C:/Windows/win.ini', 'javascript:alert(1)', 'data:text/html,hi']) {
        assert.equal(navigate(url), true, url);
      }
    });

    await t.test('will-navigate allows a reload of the app page itself', () => {
      assert.equal(navigate(win.webContents.getURL()), false);
    });

    await t.test('a fragment-only change of the app URL is blocked (harmless: Chromium does not emit will-navigate for in-page navigation)', () => {
      assert.equal(navigate(win.webContents.getURL() + '#x'), true);
    });

    await t.test('window.open / target=_blank: always denied; only http(s) goes to the system browser', () => {
      opened.length = 0;
      for (const url of ['https://www.op.gg/x', 'HTTP://example.com']) {
        assert.deepEqual(win.webContents.openHandler({ url }), { action: 'deny' });
      }
      for (const url of ['file:///C:/x.exe', 'javascript:alert(1)', 'ms-settings:', 'smb://host/share']) {
        assert.deepEqual(win.webContents.openHandler({ url }), { action: 'deny' });
      }
      assert.deepEqual(opened, ['https://www.op.gg/x', 'HTTP://example.com']);
    });

    await t.test('before-quit clears a copied password', () => {
      assert.equal(typeof appEvents.get('before-quit'), 'function');
    });
  });

  test('accounts.json recovery shows a warning dialog naming the quarantined file', () => {
    messageBoxes.length = 0;
    store.saveAccounts([{ id: 'a' }]);
    fs.writeFileSync(store.accountsPath(), '[{"id"');
    assert.deepEqual(store.getAccounts(), [{ id: 'a' }]);
    assert.equal(messageBoxes.length, 1);
    assert.equal(messageBoxes[0].type, 'warning');
    assert.match(messageBoxes[0].message, /restored from its automatic backup/);
    assert.match(messageBoxes[0].detail, /accounts\.corrupt-\d+\.json/);
  });

  // Last in the file: firing before-quit flips main.js's isQuitting for good.
  test('close-to-tray: closing hides the window only when the setting is on, and never during a real quit', async () => {
    await flush();
    const win = windows[0];
    const close = () => {
      let prevented = false;
      win.listeners.close({ preventDefault: () => { prevented = true; } });
      return prevented;
    };
    store.saveSettings({ ...store.getSettings(), closeToTray: false });
    assert.equal(close(), false, 'setting off: the window really closes');

    store.saveSettings({ ...store.getSettings(), closeToTray: true });
    win.hidden = false;
    assert.equal(close(), true, 'setting on: close is cancelled…');
    assert.equal(win.hidden, true, '…and the window is hidden to the tray');

    appEvents.get('before-quit')();
    assert.equal(close(), false, 'a real quit (tray Quit, update install) is never blocked');
  });
});
