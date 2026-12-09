'use strict';

// preload.js keeps its own inlined copy of the channel names (it can't
// require ipcChannels.js from the sandboxed preload). These tests catch the
// two copies drifting apart, and any window.api method whose channel has no
// ipcMain handler in the main process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const { installElectronStub, stubModule, fromRoot } = require('./helpers/stubs');

const channels = require('../ipcChannels');

// --- run preload.js in a sandbox and capture what it exposes ------------------
function loadPreload() {
  const invoked = [];
  const listeners = [];
  let exposed = null;
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed = { name, api }; } },
    ipcRenderer: {
      invoke: (channel, ...args) => { invoked.push({ channel, args }); return Promise.resolve(); },
      on: (channel, fn) => listeners.push({ channel, fn }),
      removeListener: () => {},
    },
    webFrame: { getZoomLevel: () => 0, setZoomLevel: () => {} },
  };
  const sandbox = {
    require: (name) => {
      if (name !== 'electron') throw new Error(`preload tried to require ${name}`);
      return fakeElectron;
    },
  };
  vm.runInNewContext(fs.readFileSync(fromRoot('preload.js'), 'utf8'), sandbox, { filename: 'preload.js' });
  return { exposed, invoked, listeners };
}

test('preload exposes window.api and requires nothing but electron', () => {
  const { exposed } = loadPreload();
  assert.equal(exposed.name, 'api');
  for (const [k, v] of Object.entries(exposed.api)) assert.equal(typeof v, 'function', k);
});

test('preload does not expose raw ipcRenderer / send / arbitrary-channel invoke', () => {
  const { exposed } = loadPreload();
  const names = Object.keys(exposed.api);
  for (const bad of ['invoke', 'send', 'on', 'ipcRenderer', 'require']) assert.ok(!names.includes(bad), bad);
});

test('every window.api method uses a channel defined in ipcChannels.js', () => {
  const { exposed, invoked, listeners } = loadPreload();
  const known = new Set(Object.values(channels));
  for (const [name, fn] of Object.entries(exposed.api)) {
    invoked.length = 0;
    fn(() => {});
    for (const { channel } of invoked) assert.ok(known.has(channel), `${name} -> unknown channel ${channel}`);
  }
  for (const { channel } of listeners) assert.ok(known.has(channel), `listener on unknown channel ${channel}`);
});

test('preload\'s inlined channel table matches ipcChannels.js exactly', () => {
  const src = fs.readFileSync(fromRoot('preload.js'), 'utf8');
  const block = src.slice(src.indexOf('const channels = {'), src.indexOf('};', src.indexOf('const channels = {')));
  const inlined = Object.fromEntries([...block.matchAll(/(\w+):\s*'([^']+)'/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(inlined, channels);
});

test('every invoke channel has exactly one ipcMain handler', () => {
  const { handlers } = installElectronStub();
  // Keep the real Riot/LCU clients off this machine while registering.
  stubModule(fromRoot('lib/riotClient.js'), {
    findRiotClientPath: () => null, endRiotClientSession: async () => ({ ok: true }),
    readInstallManifest: () => null, localApiRequest: async () => { throw new Error('offline'); },
  });
  for (const f of ['settingsIpc', 'accountsIpc', 'riotDataIpc', 'masteryIpc', 'backupIpc', 'cloudBackupIpc', 'miscIpc', 'leagueClientIpc', 'updateIpc', 'trayIpc', 'liveGameIpc', 'statsIpc']) {
    const mod = require(`../ipc/${f}`);
    const register = Object.values(mod).find((v) => typeof v === 'function');
    register();
  }
  const pushOnly = new Set([channels.UPDATE_STATUS, channels.TRAY_REFRESH_ALL, channels.STATS_FILL_PROGRESS]); // main -> renderer events, not invoke
  for (const [key, channel] of Object.entries(channels)) {
    if (pushOnly.has(channel)) continue;
    assert.ok(handlers.has(channel), `no handler for ${key} (${channel})`);
  }
  for (const channel of handlers.keys()) {
    assert.ok(Object.values(channels).includes(channel), `handler for undeclared channel ${channel}`);
  }
});
