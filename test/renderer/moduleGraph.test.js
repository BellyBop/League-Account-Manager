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

test('no renderer feature module imports the entry module', () => {
  const entry = path.resolve(__dirname, '../../src/renderer.js');
  const dir = path.resolve(__dirname, '../../src/renderer');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [, spec] of src.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/gm)) {
      assert.notStrictEqual(path.resolve(dir, spec), entry, `${file} imports the entry module`);
    }
  }
});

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

test('using another module\'s top-level name without importing it is refused (it throws in a browser)', () => {
  const entry = graph({
    'entry.js': "import { a } from './a.js';\nexport function go() { return a() + helper(); }\n",
    'a.js': 'export function a() { return 1; }\nexport function helper() { return 2; }\n',
  });
  assert.throws(() => linkModules(entry), /entry\.js.*uses "helper".*a\.js.*without importing it/);
});

test('a template-literal expression counts as a use of the name', () => {
  const entry = graph({
    'entry.js': "import { a } from './a.js';\nexport const s = `${a}: ${b}`;\n",
    'a.js': 'export const a = 1;\nexport const b = 2;\n',
  });
  assert.throws(() => linkModules(entry), /uses "b"/);
});

test('properties, object keys, strings, comments and local bindings are not uses of another module\'s name', () => {
  const entry = graph({
    'entry.js': [
      "import { a } from './a.js';",
      '// helper() in a comment',
      '/* and node here */',
      'export function go(icon, { node } = {}) {',
      "  const label = 'helper' + \"node\" + `helper`;",
      '  const helper = a.helper;',
      '  const obj = { helper: 1, label };',
      '  const f = (formatClock) => formatClock;',
      '  const g = queueName => queueName;',
      '  try { obj.node(); } catch (count) { return count; }',
      '  const re = /helper/g;',
      '  return [icon, node, helper, obj, f, g, re, label];',
      '}',
      '',
    ].join('\n'),
    'a.js': [
      'export const a = {};',
      'export function helper() {}',
      'export function node() {}',
      'export function icon() {}',
      'export function formatClock() {}',
      'export function queueName() {}',
      'export let count = 0;',
      'export const label = 1;',
      '',
    ].join('\n'),
  });
  assert.doesNotThrow(() => linkModules(entry));
});
