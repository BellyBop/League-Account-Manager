'use strict';

// The system tray (lib/tray.js, ipc/trayIpc.js) and its wiring in main.js,
// with main.js loaded for real against a fake Electron.
//
// Each describe() is self-contained: freshWorld() drops every project module
// from the require cache, then the block installs its own stubs and loads the
// code under test, so fixtures never leak between blocks.

const { describe } = require('node:test');
const { freshWorld } = require('./helpers/stubs');

describe('tray: created by main.js, menu and close-to-tray', () => {
  freshWorld();

  // Fourth QA pass (main process): the system tray (lib/tray.js, ipc/trayIpc.js)
  // and its wiring in main.js — created once after the window, the menu's
  // Open / Refresh all / Quit, status pushed from the renderer, second-instance
  // and 'activate' with a hidden window, and the close-to-tray handler when
  // settings.json is unreadable. main.js is loaded for real against a fake
  // Electron (same approach as main.test.js); nothing is launched.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { installElectronStub, stubModule, fromRoot, flush } = require('./helpers/stubs');

  const env = installElectronStub();
  const { electron, invoke } = env;

  const windows = [];
  const appEvents = new Map();
  let resolveReady;
  const readyPromise = new Promise((r) => { resolveReady = r; });
  let ready = false;
  let quitCalls = 0;

  Object.assign(electron.app, {
    requestSingleInstanceLock: () => true,
    // Like Electron: app.quit() emits before-quit first.
    quit: () => { quitCalls += 1; const h = appEvents.get('before-quit'); if (h) h({ preventDefault() {} }); },
    on: (ev, fn) => {
      const prev = appEvents.get(ev);
      appEvents.set(ev, prev ? (...args) => { prev(...args); fn(...args); } : fn);
    },
    whenReady: () => readyPromise,
    isReady: () => ready,
  });
  electron.dialog.showMessageBox = async () => ({ response: 0 });

  class FakeWebContents {
    constructor() { this.listeners = new Map(); this.url = ''; this.sent = []; }
    on(ev, fn) { this.listeners.set(ev, fn); }
    setWindowOpenHandler() {}
    getURL() { return this.url; }
    send(channel, ...args) { this.sent.push({ channel, args }); }
  }
  class FakeBrowserWindow {
    constructor(opts) {
      this.opts = opts; this.webContents = new FakeWebContents(); this.listeners = {};
      this.hidden = false; this.minimized = false; this.focused = 0;
      windows.push(this);
    }
    setMenuBarVisibility() {}
    loadFile(p) { this.webContents.url = 'file:///' + p.replace(/\\/g, '/'); }
    isMinimized() { return this.minimized; }
    isDestroyed() { return false; }
    restore() { this.minimized = false; }
    focus() { this.focused += 1; }
    show() { this.hidden = false; }
    hide() { this.hidden = true; }
    on(event, fn) { this.listeners[event] = fn; }
    static getAllWindows() { return windows; }
    static getFocusedWindow() { return windows[0] || null; }
  }
  electron.BrowserWindow = FakeBrowserWindow;

  // Fake Tray / Menu / nativeImage.
  const trays = [];
  const imagePaths = [];
  class FakeTray {
    constructor(image) { this.image = image; this.handlers = {}; this.menu = null; this.tooltip = ''; trays.push(this); }
    on(ev, fn) { this.handlers[ev] = fn; }
    setContextMenu(menu) { this.menu = menu; }
    setToolTip(t) { this.tooltip = t; }
  }
  electron.Tray = FakeTray;
  electron.Menu = { setApplicationMenu: () => {}, buildFromTemplate: (items) => ({ items }) };
  electron.nativeImage = {
    createFromPath: (p) => {
      imagePaths.push(p);
      const img = { path: p, empty: !fs.existsSync(p), isEmpty() { return this.empty; }, resize() { return img; } };
      return img;
    },
  };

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

  const ch = require('../ipcChannels');
  const store = require('../lib/store');
  const { createTray } = require('../lib/tray');

  // main.js schedules 6-hourly intervals once ready; they are swallowed only
  // while ready runs, so they never keep the test process alive.
  const realSetInterval = global.setInterval;
  require('../main');

  const menuItem = (label) => trays[0].menu.items.find((i) => typeof i.label === 'string' && i.label.startsWith(label));
  const closeWindow = (win) => {
    let prevented = false;
    win.listeners.close({ preventDefault: () => { prevented = true; } });
    return prevented;
  };

  test('tray', async (t) => {
    ready = true;
    global.setInterval = () => 0;
    resolveReady();
    await flush();
    global.setInterval = realSetInterval;
    const win = windows[0];

    await t.test('created exactly once, after the window, from an icon that exists and is packaged', () => {
      assert.equal(windows.length, 1);
      assert.equal(trays.length, 1);
      assert.equal(imagePaths.length, 1);
      const iconPath = imagePaths[0];
      assert.equal(path.resolve(iconPath), fromRoot('AccManageIcon.png'));
      assert.ok(fs.existsSync(iconPath), 'icon file exists in dev');
      const pkg = JSON.parse(fs.readFileSync(fromRoot('package.json'), 'utf8'));
      assert.ok(pkg.build.files.includes('AccManageIcon.png'), 'icon listed in build.files so it lands in app.asar');
      // A second createTray (e.g. a future 'activate' path) must not add a
      // second icon. (Note: it does rebind the window getter even though it
      // returns early — see QA_REPORT_4 Info — so pass main.js's own getter.)
      createTray(() => FakeBrowserWindow.getAllWindows()[0] || null);
      assert.equal(trays.length, 1);
    });

    await t.test('initial menu: Open, not signed in, Refresh all, Quit; tooltip is the app name', () => {
      const labels = trays[0].menu.items.filter((i) => i.label).map((i) => i.label);
      assert.deepEqual(labels, ['Open League Account Manager', 'Not signed in on this PC', 'Refresh all accounts', 'Quit']);
      assert.equal(trays[0].tooltip, 'League Account Manager');
    });

    await t.test('tray:status from the renderer updates the menu and tooltip', async () => {
      assert.equal(await invoke(ch.TRAY_STATUS, { signedIn: 'Belly#999 (Main)', today: '3W 2L · +15 LP' }), true);
      assert.equal(menuItem('Signed in').label, 'Signed in: Belly#999 (Main)');
      assert.equal(menuItem('Signed in').enabled, false);
      assert.equal(menuItem('Today').label, 'Today: 3W 2L · +15 LP');
      assert.equal(trays[0].tooltip, 'League Account Manager\nBelly#999 (Main)\nToday: 3W 2L · +15 LP');
      await invoke(ch.TRAY_STATUS, { signedIn: null, today: null });
      assert.ok(menuItem('Not signed in'));
      assert.equal(menuItem('Today'), undefined);
    });

    await t.test('Open (menu, click, double-click) restores, shows and focuses a hidden, minimized window', () => {
      for (const trigger of [() => menuItem('Open').click(), () => trays[0].handlers.click(), () => trays[0].handlers['double-click']()]) {
        win.hidden = true;
        win.minimized = true;
        const before = win.focused;
        trigger();
        assert.equal(win.hidden, false);
        assert.equal(win.minimized, false);
        assert.equal(win.focused, before + 1);
      }
    });

    await t.test('Refresh all sends tray:refreshAll to the window, even while it is hidden', () => {
      win.hidden = true;
      win.webContents.sent.length = 0;
      menuItem('Refresh all').click();
      assert.deepEqual(win.webContents.sent, [{ channel: ch.TRAY_REFRESH_ALL, args: [] }]);
      assert.equal(win.hidden, true, 'refreshing does not pop the window up');
      win.hidden = false;
    });

    await t.test('menu actions are harmless when there is no window', () => {
      const saved = windows.splice(0);
      try {
        assert.doesNotThrow(() => menuItem('Open').click());
        assert.doesNotThrow(() => menuItem('Refresh all').click());
        assert.doesNotThrow(() => trays[0].handlers.click());
      } finally {
        windows.push(...saved);
      }
    });

    await t.test('second-instance brings back a window hidden in the tray', () => {
      win.hidden = true;
      win.minimized = true;
      appEvents.get('second-instance')();
      assert.equal(win.hidden, false);
      assert.equal(win.minimized, false);
    });

    await t.test("'activate' with a hidden window does not create a second window", () => {
      win.hidden = true;
      appEvents.get('activate')();
      assert.equal(windows.length, 1);
      win.hidden = false;
    });

    await t.test('close-to-tray with an unreadable settings.json falls back to really closing (fail-safe)', () => {
      store.saveSettings({ ...store.getSettings(), closeToTray: true });
      assert.equal(closeWindow(win), true);
      win.hidden = false;
      fs.writeFileSync(store.settingsPath(), '{ not json');
      assert.equal(closeWindow(win), false, 'defaults (closeToTray: false) apply');
      store.saveSettings({ ...store.getSettings(), closeToTray: true });
    });

    await t.test(
      'menu labels escape "&" so Windows does not turn it into a mnemonic',
      { todo: 'BUG (Low): lib/tray.js buildMenu puts renderer text (account label, Riot ID) straight into a MenuItem label; on Windows "&" marks a mnemonic, so a label like "Duo & Flex" shows as "Duo  Flex" with an underlined F. Escape as "&&" (cleanLabel)' },
      async () => {
        await invoke(ch.TRAY_STATUS, { signedIn: 'A#1 (Duo & Flex)', today: null });
        assert.equal(menuItem('Signed in').label, 'Signed in: A#1 (Duo && Flex)');
      }
    );

    // Last: quitting flips main.js's isQuitting for good.
    await t.test('tray Quit with closeToTray on really closes the window (before-quit runs first)', () => {
      store.saveSettings({ ...store.getSettings(), closeToTray: true });
      win.hidden = false;
      assert.equal(closeWindow(win), true, 'precondition: a plain close only hides');
      win.hidden = false;
      menuItem('Quit').click();
      assert.equal(quitCalls, 1);
      assert.equal(closeWindow(win), false, 'the close that follows app.quit() is not cancelled');
    });
  });
});

describe('tray: startup continues when the icon cannot be created', () => {
  freshWorld();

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
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => ({ signedIn: false }), closeLeagueClient: async () => ({ ok: true }),
  });

  // main.js schedules 6-hourly intervals once ready; they are swallowed only
  // while ready runs, so they never keep the test process alive.
  const realSetInterval = global.setInterval;
  require('../main');

  test(
    'a tray icon that fails to construct does not abort the rest of startup',
    async () => {
      global.setInterval = () => 0;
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
});

describe('tray: with no icon, close-to-tray does not hide the window', () => {
  freshWorld();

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
  stubModule(fromRoot('lib/leagueClient/index.js'), {
    getCurrentSummoner: async () => ({ signedIn: false }), closeLeagueClient: async () => ({ ok: true }),
  });

  const store = require('../lib/store');
  store.saveSettings({ ...store.getSettings(), closeToTray: true });

  // main.js schedules intervals and logs the tray failure once ready; both are
  // swallowed only while ready runs.
  const realSetInterval = global.setInterval;
  const realConsoleError = console.error;
  require('../main');
  const { hasTray } = require('../lib/tray');

  test('N32: no tray -> close really closes, quit works, second launch shows the window', async (t) => {
    global.setInterval = () => 0;
    console.error = () => {};
    resolveReady();
    await flush();
    await flush();
    global.setInterval = realSetInterval;
    console.error = realConsoleError;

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
});
