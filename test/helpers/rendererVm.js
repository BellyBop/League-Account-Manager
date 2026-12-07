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
// importing a name the target does not export, using another module's
// top-level name without importing it, and import forms that can't be
// reproduced in one scope (default, namespace, `as` renames). No top-level
// await either.
//
// loadRenderer(api = {}, globals = {})
//   api      window.api overrides; any method not given returns a promise that
//            never settles, so init() and friends park harmlessly.
//   globals  extra or overridden vm globals (setTimeout, MutationObserver...).
// Returns the vm context, plus:
//   run(code)    evaluate code in the context (reads/writes let/const state)
//   byId(id)     document.getElementById (auto-creates the element; an id
//                that is a <select> in index.html comes back as a select
//                holding that markup's options, the first one selected)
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
  return { file, code, imports, exports, deps };
}

// ---------------------------------------------------------------------------
// Missing-import check. In the one shared scope a module can call another
// module's top-level function without importing it and still pass; a browser
// throws a ReferenceError. So linking also refuses a module that uses a name
// declared at top level in another module unless it imports that name.
//
// This is a rough tokenizer, not a parser: comments, string text and regex
// literals are skipped (a template literal's ${...} parts are code), and a
// name bound anywhere in the module (const/let/var/function/class, a
// parameter, catch) counts as local for the whole module. Properties (a.x),
// object keys ({ x: 1 }) and spread-free reads are told apart by the tokens
// around them. It can miss a use; it should not invent one.
// ---------------------------------------------------------------------------
const ID_START = /[A-Za-z_$]/;
const ID_CHAR = /[\w$]/;
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'instanceof', 'do', 'else', 'yield', 'await']);

function tokenize(code) {
  const tokens = [];
  const templateDepths = []; // brace depth at which each open `${` resumes its template
  let depth = 0;
  let i = 0;
  const n = code.length;
  const push = (kind, t) => tokens.push({ kind, t });
  // Template text from j; returns the index after the closing backtick or `${`.
  const scanTemplate = (j) => {
    while (j < n) {
      if (code[j] === '\\') { j += 2; continue; }
      if (code[j] === '`') { push('str', '`'); return j + 1; }
      if (code[j] === '$' && code[j + 1] === '{') { templateDepths.push(depth); push('punct', '${'); return j + 2; }
      j++;
    }
    return n;
  };
  const regexAllowed = () => {
    const last = tokens[tokens.length - 1];
    if (!last) return true;
    if (last.kind === 'id') return REGEX_AFTER_WORD.has(last.t);
    if (last.kind === 'str' || last.kind === 'num' || last.kind === 're') return false;
    return ![')', ']', '}'].includes(last.t);
  };
  while (i < n) {
    const c = code[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && code[i + 1] === '/') { const e = code.indexOf('\n', i); i = e < 0 ? n : e; continue; }
    if (c === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && code[j] !== c && code[j] !== '\n') j += code[j] === '\\' ? 2 : 1;
      push('str', c); i = j + 1; continue;
    }
    if (c === '`') { i = scanTemplate(i + 1); continue; }
    if (c === '}' && templateDepths.length && templateDepths[templateDepths.length - 1] === depth) {
      templateDepths.pop(); i = scanTemplate(i + 1); continue;
    }
    if (c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < n && code[j] !== '\n') {
        if (code[j] === '\\') { j += 2; continue; }
        if (code[j] === '[') inClass = true;
        else if (code[j] === ']') inClass = false;
        else if (code[j] === '/' && !inClass) break;
        j++;
      }
      j++;
      while (j < n && ID_CHAR.test(code[j])) j++;
      push('re', '/'); i = j; continue;
    }
    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_CHAR.test(code[j])) j++;
      push('id', code.slice(i, j)); i = j; continue;
    }
    if (/\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(code[j])) j++;
      push('num', code.slice(i, j)); i = j; continue;
    }
    if (code.startsWith('...', i)) { push('punct', '...'); i += 3; continue; }
    if (code.startsWith('=>', i)) { push('punct', '=>'); i += 2; continue; }
    if (code.startsWith('?.', i) && !/\d/.test(code[i + 2] || '')) { push('punct', '.'); i += 2; continue; }
    if (c === '{') depth++;
    if (c === '}') depth--;
    push('punct', c); i++;
  }
  return tokens;
}

// Identifiers inside the bracket pair that opens at tokens[open].
function namesInside(tokens, open) {
  const pairs = { '(': ')', '{': '}', '[': ']' };
  const close = pairs[tokens[open].t];
  const names = [];
  let level = 0;
  for (let k = open; k < tokens.length; k++) {
    const { kind, t } = tokens[k];
    if (t === tokens[open].t) level++;
    else if (t === close && --level === 0) break;
    else if (kind === 'id') names.push(t);
  }
  return names;
}

// { bound, used }: names the module binds somewhere, and names it reads as
// variables (not properties or object keys).
function bindingsAndUses(code) {
  const tokens = tokenize(code);
  const bound = new Set();
  const used = new Set();
  tokens.forEach(({ kind, t }, k) => {
    const prev = tokens[k - 1] || {};
    const next = tokens[k + 1] || {};
    if (kind === 'id' && ['const', 'let', 'var'].includes(t)) {
      if (next.kind === 'id') bound.add(next.t);
      else if (next.t === '{' || next.t === '[') namesInside(tokens, k + 1).forEach((x) => bound.add(x));
    } else if (kind === 'id' && (t === 'function' || t === 'class')) {
      let j = k + 1;
      if (tokens[j] && tokens[j].t === '*') j++;
      if (tokens[j] && tokens[j].kind === 'id') bound.add(tokens[j++].t);
      if (t === 'function' && tokens[j] && tokens[j].t === '(') namesInside(tokens, j).forEach((x) => bound.add(x));
    } else if (kind === 'id' && t === 'catch' && next.t === '(') {
      namesInside(tokens, k + 1).forEach((x) => bound.add(x));
    } else if (t === '=>') {
      if (prev.kind === 'id') bound.add(prev.t);
      else if (prev.t === ')') {
        let level = 0;
        let j = k - 1;
        for (; j >= 0; j--) {
          if (tokens[j].t === ')') level++;
          else if (tokens[j].t === '(' && --level === 0) break;
        }
        if (j >= 0) namesInside(tokens, j).forEach((x) => bound.add(x));
      }
    } else if (kind === 'id') {
      if (prev.t === '.') return; // property access (a.x, a?.x)
      if (next.t === ':' && (prev.t === '{' || prev.t === ',')) return; // object key
      used.add(t);
    }
  });
  return { bound, used };
}

const TOP_LEVEL_DECL_RE = /^(?:async\s+)?(?:function\*?|const|let|var|class)\s+([\w$]+)/gm;

function checkMissingImports(mods) {
  const declaredBy = new Map();
  for (const mod of mods) {
    for (const m of mod.code.matchAll(TOP_LEVEL_DECL_RE)) declaredBy.set(m[1], mod.file);
  }
  for (const mod of mods) {
    const imported = new Set(mod.imports);
    const { bound, used } = bindingsAndUses(mod.code);
    for (const name of used) {
      const owner = declaredBy.get(name);
      if (owner && owner !== mod.file && !imported.has(name) && !bound.has(name)) {
        throw new Error(`${rel(mod.file)}: uses "${name}" (declared in ${rel(owner)}) without importing it; it throws in a browser`);
      }
    }
  }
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
  checkMissingImports(order);
  return order.map(({ file, code }) => ({ file, code }));
}

// { id: [option values] } for every <select id="..."> in index.html.
function pageSelects() {
  const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
  const selects = {};
  for (const [, id, body] of html.matchAll(/<select\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    selects[id] = [...body.matchAll(/<option\b[^>]*\bvalue="([^"]*)"/g)].map((m) => m[1]);
  }
  return selects;
}

function loadRenderer(api = {}, globals = {}) {
  const { FakeElement, state } = makeDom();
  const byId = new Map();
  const selects = pageSelects();
  const makeById = (id) => {
    const e = new FakeElement(id in selects ? 'select' : 'div');
    e.id = id;
    for (const value of selects[id] || []) {
      const opt = new FakeElement('option');
      opt.value = value;
      e.appendChild(opt);
    }
    if (selects[id] && selects[id].length) e.value = selects[id][0];
    return e;
  };
  const docListeners = {};
  const alerts = [];
  const storage = new Map();
  const document = {
    getElementById: (id) => { if (!byId.has(id)) byId.set(id, makeById(id)); return byId.get(id); },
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
    // new Option(text, value): an <option> element, as in a browser.
    Option: function Option(text, value) {
      const opt = new FakeElement('option');
      opt.text = text;
      opt.textContent = text;
      opt.value = value === undefined ? text : value;
      return opt;
    },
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
