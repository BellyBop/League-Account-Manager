'use strict';

// vm loader for the renderer. src/renderer.js is an ES module (the entry) that
// imports feature modules from src/renderer/. A browser links those as
// separate module scopes; here they are linked into ONE vm context instead, so
// tests keep reaching every top-level function and let/const binding through
// the context (R.fn(...), R.run('accounts = [...]')), whichever module
// declares it.
//
// Linking (linkModules): walk the import graph from the entry depth-first and
// evaluate each module once, dependencies first (the order a browser
// evaluates them in). Each module runs as its own classic strict-mode script
// in the shared context, with its import statements blanked out and its
// `export` keywords dropped; line numbers are unchanged. Top-level
// declarations then land in the context's one global scope, so two modules
// must not declare the same top-level name (that throws here as a
// redeclaration).
//
// Because the shared scope would hide mistakes a browser rejects, linking
// refuses: reassigning an imported binding (call the owner's setter instead),
// importing a name the target does not export, and import forms that can't be
// reproduced in one scope (default, namespace, `as` renames). No top-level
// await either.
//
// loadRenderer(api = {}, globals = {})
//   api      window.api overrides; any method not given returns a promise that
//            never settles, so init() and friends park harmlessly.
//   globals  extra or overridden vm globals (setTimeout, MutationObserver...).
// Returns the vm context, plus:
//   run(code)    evaluate code in the context (reads/writes let/const state)
//   byId(id)     document.getElementById (auto-creates the element)
//   document, window, localStorage   the fakes the renderer sees
//   state        { activeElement }   (document.activeElement)
//   docListeners document-level listeners by event type
//   alerts       messages passed to alert()
//   storage      the Map behind localStorage
//   FakeElement  the element class, for building fixtures

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { fromRoot } = require('./stubs');
const { makeDom } = require('./fakeDom');

// `import { a, b } from './x.js';` (may span lines) and `export { a } from './x.js';`
const IMPORT_RE = /^import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2\s*;?/gm;
const REEXPORT_RE = /^export\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2\s*;?/gm;
const EXPORT_LIST_RE = /^export\s*\{([^}]*)\}\s*;?/gm;
const EXPORT_DECL_RE = /^export\s+((?:async\s+)?function\*?|const|let|var|class)\s+([\w$]+)/gm;

const blank = (text) => text.replace(/[^\n]/g, '');
const nameList = (list) => list.split(',').map((n) => n.trim()).filter(Boolean);
const rel = (file) => path.relative(process.cwd(), file);
const reEscape = (s) => s.replace(/\$/g, '\\$');

function parseModule(file) {
  const src = fs.readFileSync(file, 'utf8');
  const unsupported = (what) => new Error(`${rel(file)}: unsupported module syntax for the vm loader: ${what}`);
  const imports = [];
  const exports = new Set();
  const deps = [];
  const take = (list, spec, isImport) => {
    const names = nameList(list);
    const renamed = names.find((n) => /\sas\s/.test(n));
    if (renamed) throw unsupported(`"as" rename (${renamed})`);
    deps.push({ target: path.resolve(path.dirname(file), spec), names });
    if (isImport) imports.push(...names); else names.forEach((n) => exports.add(n));
  };
  let code = src.replace(IMPORT_RE, (all, list, _q, spec) => { take(list, spec, true); return blank(all); });
  code = code.replace(REEXPORT_RE, (all, list, _q, spec) => { take(list, spec, false); return blank(all); });
  code = code.replace(EXPORT_LIST_RE, (all, list) => { nameList(list).forEach((n) => exports.add(n)); return blank(all); });
  code = code.replace(EXPORT_DECL_RE, (all, _kind, name) => { exports.add(name); return all.replace(/^export\s+/, ''); });
  const leftover = /^\s*(?:import|export)\b[^\n]*/m.exec(code);
  if (leftover) throw unsupported(leftover[0].trim());
  // Rough comment strip for the check below (a `//` inside a string just cuts
  // the rest of that line from the check).
  const uncommented = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  for (const name of imports) {
    const n = reEscape(name);
    const assign = new RegExp(
      `(^|[^.\\w$])${n}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?![=>])` +
      `|(?:\\+\\+|--)\\s*${n}(?![\\w$])|(^|[^.\\w$])${n}\\s*(?:\\+\\+|--)`, 'm');
    if (assign.test(uncommented)) throw new Error(`${rel(file)}: assigns imported binding "${name}"; call the owning module's setter instead`);
  }
  return { file, code, exports, deps };
}

// Returns [{ file, code }] in evaluation order, entry last.
function linkModules(entry) {
  const parsed = new Map();
  const order = [];
  const visit = (file) => {
    if (parsed.has(file)) return;
    const mod = parseModule(file);
    parsed.set(file, mod);
    for (const dep of mod.deps) visit(dep.target);
    order.push(mod);
  };
  visit(path.resolve(entry));
  for (const mod of order) {
    for (const { target, names } of mod.deps) {
      const { exports } = parsed.get(target);
      for (const n of names) {
        if (!exports.has(n)) throw new Error(`${rel(mod.file)}: "${n}" is not exported by ${rel(target)}`);
      }
    }
  }
  return order.map(({ file, code }) => ({ file, code }));
}

function loadRenderer(api = {}, globals = {}) {
  const { FakeElement, state } = makeDom();
  const byId = new Map();
  const docListeners = {};
  const alerts = [];
  const storage = new Map();
  const document = {
    getElementById: (id) => { if (!byId.has(id)) { const e = new FakeElement(); e.id = id; byId.set(id, e); } return byId.get(id); },
    createElement: (tag) => new FakeElement(tag),
    // No SVG namespace or real text nodes: both come back as plain elements.
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => { const n = new FakeElement('#text'); n.textContent = text; return n; },
    addEventListener: (type, fn) => { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener: (type, fn) => { docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn); },
    querySelectorAll: () => [],
    querySelector: () => null,
    contains: () => true,
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    get activeElement() { return state.activeElement; },
  };
  const never = () => new Promise(() => {});
  const apiProxy = new Proxy(api, { get: (target, k) => (k in target ? target[k] : never) });
  const ctx = {
    document,
    window: { api: apiProxy, focus: () => {} },
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0,
    alert: (m) => alerts.push(m), confirm: () => true,
    console,
    CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    MutationObserver: class { observe() {} },
    Option: class { constructor(text, value) { this.text = text; this.value = value === undefined ? text : value; } },
  };
  Object.assign(ctx, globals);
  vm.createContext(ctx);
  for (const { file, code } of linkModules(fromRoot('src/renderer.js'))) {
    vm.runInContext(`'use strict';${code}`, ctx, { filename: file });
  }
  ctx.run = (code) => vm.runInContext(code, ctx);
  ctx.byId = (id) => document.getElementById(id);
  ctx.state = state;
  ctx.docListeners = docListeners;
  ctx.alerts = alerts;
  ctx.storage = storage;
  ctx.FakeElement = FakeElement;
  return ctx;
}

const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 10; i++) await tick(); }

module.exports = { loadRenderer, linkModules, settle, tick };
