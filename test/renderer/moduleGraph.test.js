'use strict';

// The vm loader links the renderer's ES-module graph into one vm context.
// These check the loader's own promises against throwaway module graphs: it
// evaluates modules in the order a browser would, and it refuses graphs that
// would pass under the vm loader but fail in Electron.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { linkModules, loadRenderer } = require('../helpers/rendererVm');

function graph(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-modgraph-'));
  for (const [name, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), src);
  }
  return path.join(dir, 'entry.js');
}

const names = (mods) => mods.map((m) => path.basename(m.file));

test('modules are evaluated dependencies-first, each once, entry last', () => {
  const entry = graph({
    'entry.js': "import { a } from './mods/a.js';\nimport { b } from './mods/b.js';\nexport const e = a + b;\n",
    'mods/a.js': "import { s } from './shared.js';\nexport const a = s;\n",
    'mods/b.js': "import { s } from './shared.js';\nexport function b() { return s; }\n",
    'mods/shared.js': 'export let s = 1;\n',
  });
  assert.deepEqual(names(linkModules(entry)), ['shared.js', 'a.js', 'b.js', 'entry.js']);
});

test('import and export syntax is stripped without moving line numbers', () => {
  const entry = graph({
    'entry.js': "import {\n  x,\n} from './x.js';\nexport async function go() { return x; }\n",
    'x.js': 'export const x = 1;\n',
  });
  const code = linkModules(entry).at(-1).code;
  assert.equal(code.split('\n')[3], 'async function go() { return x; }');
  assert.doesNotMatch(code, /\bimport\b|\bexport\b/);
});

test('a module that reassigns an imported binding is refused (it throws in a browser)', () => {
  const entry = graph({
    'entry.js': "import { accounts } from './state.js';\nfunction load() { accounts = []; }\n",
    'state.js': 'export let accounts = [];\n',
  });
  assert.throws(() => linkModules(entry), /entry\.js.*assigns imported binding "accounts"/);
});

test('importing a name the target module does not export is refused', () => {
  const entry = graph({
    'entry.js': "import { missing } from './x.js';\n",
    'x.js': 'const missing = 1;\n',
  });
  assert.throws(() => linkModules(entry), /"missing" is not exported by .*x\.js/);
});

test('a re-export counts as an export and links the re-exported module', () => {
  const entry = graph({
    'entry.js': "export { f } from './f.js';\n",
    'user.js': "import { f } from './entry.js';\n",
    'f.js': 'export function f() {}\n',
  });
  assert.deepEqual(names(linkModules(entry)), ['f.js', 'entry.js']);
});

test('import forms the vm loader cannot reproduce are refused', () => {
  for (const line of ["import x from './x.js';", "import * as x from './x.js';", "import { y as x } from './x.js';"]) {
    const entry = graph({ 'entry.js': line + '\n', 'x.js': 'export const y = 1;\nexport default 1;\n' });
    assert.throws(() => linkModules(entry), /unsupported/i, line);
  }
});

test('state declared in a shared module is reachable through run(), as before', () => {
  const R = loadRenderer();
  R.run("accounts = [{ id: 'x' }]");
  assert.equal(R.run('accounts.length'), 1);
  assert.equal(R.run("typeof setAccounts"), 'function');
  assert.equal(R.escapeHtml('<a>'), '&lt;a&gt;');
});
