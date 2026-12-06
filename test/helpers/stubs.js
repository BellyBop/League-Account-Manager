'use strict';

// Shared test scaffolding. `node --test` runs every test file in its own
// process, so stubbing modules in require.cache here only ever affects the
// one file that asked for it. Within one file, freshWorld() gives each
// describe() block its own module registry.
//
// Nothing in here touches the real userData folder: the stubbed
// `electron.app.getPath()` always points at a fresh temp dir.

const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

function fromRoot(rel) {
  return path.join(ROOT, rel);
}

const tempDirs = [];
process.on('exit', () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  }
});

function makeTempDir(prefix = 'lam-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Puts `exports` into require.cache under the resolved path of `request`, so
// any later require() of that module (from anywhere) gets the stub instead.
function stubModule(absPath, exports) {
  const resolved = require.resolve(absPath);
  const m = new Module(resolved);
  m.filename = resolved;
  m.loaded = true;
  m.exports = exports;
  require.cache[resolved] = m;
  return exports;
}

// Fresh copy of a project module (drops it and anything under lib/ipc from
// the cache first, so module-level state doesn't leak between scenarios).
function freshRequire(rel) {
  const abs = require.resolve(fromRoot(rel));
  delete require.cache[abs];
  return require(abs);
}

// Drops every project module (everything under the repo root except test/ and
// node_modules/) and the electron stub from require.cache. A describe() block
// calls it first, then installs its own stubs and requires the code under
// test, so it shares no module-level state with the blocks before it.
function freshWorld() {
  const skip = [path.join(ROOT, 'test') + path.sep, path.join(ROOT, 'node_modules') + path.sep];
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(ROOT + path.sep) && !skip.some((p) => key.startsWith(p))) delete require.cache[key];
  }
  delete require.cache[require.resolve('electron')];
}

// A reversible, obviously-fake safeStorage: "enc:" + base64. Enough to prove
// the app never stores plaintext and always goes through safeStorage.
function makeSafeStorage() {
  const s = {
    available: true,
    isEncryptionAvailable: () => s.available,
    encryptString: (plaintext) => Buffer.from('enc:' + Buffer.from(String(plaintext), 'utf8').toString('base64'), 'utf8'),
    decryptString: (buf) => {
      const str = Buffer.from(buf).toString('utf8');
      if (!str.startsWith('enc:')) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      return Buffer.from(str.slice(4), 'base64').toString('utf8');
    },
  };
  return s;
}

// Installs a stub `electron` module. Returns handles for inspecting what the
// code under test did (registered IPC handlers, clipboard contents, ...).
function installElectronStub(userDataDir = makeTempDir()) {
  const handlers = new Map();
  const clipboardState = { text: '' };
  const opened = [];
  const dialogQueue = { open: [], save: [] };

  const electron = {
    app: {
      getPath: (name) => {
        if (name !== 'userData') throw new Error(`unexpected getPath(${name})`);
        return userDataDir;
      },
      isPackaged: false,
      getVersion: () => '0.0.0-test',
      setLoginItemSettings: () => {},
    },
    safeStorage: makeSafeStorage(),
    ipcMain: {
      handle: (channel, fn) => {
        if (handlers.has(channel)) throw new Error(`duplicate handler for ${channel}`);
        handlers.set(channel, fn);
      },
    },
    clipboard: {
      writeText: (t) => { clipboardState.text = t; },
      readText: () => clipboardState.text,
      clear: () => { clipboardState.text = ''; },
    },
    shell: {
      openExternal: (url) => { opened.push(url); return Promise.resolve(); },
      openPath: (p) => { opened.push(p); return Promise.resolve(''); },
    },
    dialog: {
      showOpenDialog: async () => dialogQueue.open.shift() || { canceled: true, filePaths: [] },
      showSaveDialog: async () => dialogQueue.save.shift() || { canceled: true },
    },
    BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
    Notification: class { static isSupported() { return false; } show() {} },
    Menu: { setApplicationMenu: () => {} },
  };

  stubModule('electron', electron);

  // Calls a registered ipcMain.handle handler the same way Electron would.
  const invoke = (channel, ...args) => {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`no handler registered for ${channel}`);
    return fn({ sender: null }, ...args);
  };

  return { electron, userDataDir, handlers, invoke, clipboardState, opened, dialogQueue };
}

// A promise you can resolve from the outside — for holding an async call
// open while something else happens concurrently.
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Lets pending promise callbacks run (one macrotask turn).
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

module.exports = {
  ROOT,
  fromRoot,
  makeTempDir,
  stubModule,
  freshRequire,
  freshWorld,
  makeSafeStorage,
  installElectronStub,
  deferred,
  flush,
};
