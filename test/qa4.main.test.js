'use strict';

// Fourth QA pass (main process): the system tray (lib/tray.js, ipc/trayIpc.js)
// and its wiring in main.js — created once after the window, the menu's
// Open / Refresh all / Quit, status pushed from the renderer, second-instance
// and 'activate' with a hidden window, and the close-to-tray handler when
// settings.json is unreadable. main.js is loaded for real against a fake
// Electron (same approach as qa2.main.test.js); nothing is launched.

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
stubModule(fromRoot('lib/leagueClientApi.js'), {
  getCurrentSummoner: async () => ({ signedIn: false }), closeLeagueClient: async () => ({ ok: true }),
});

const ch = require('../ipcChannels');
const store = require('../lib/store');
const { createTray } = require('../lib/tray');

const realSetInterval = global.setInterval;
global.setInterval = () => 0;
require('../main');

const menuItem = (label) => trays[0].menu.items.find((i) => typeof i.label === 'string' && i.label.startsWith(label));
const closeWindow = (win) => {
  let prevented = false;
  win.listeners.close({ preventDefault: () => { prevented = true; } });
  return prevented;
};

test('tray', async (t) => {
  ready = true;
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
