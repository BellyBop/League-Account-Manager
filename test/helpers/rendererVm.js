'use strict';

// vm loader for src/renderer.js. The renderer is a plain browser script with
// top-level DOM access and an init() call at the bottom, so it can't be
// require()d: it runs unmodified inside a vm context with the shared fake DOM
// (./fakeDom.js) and a fake window.api. Top-level functions and lexical
// globals are then reachable from the returned context.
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
const vm = require('vm');
const { fromRoot } = require('./stubs');
const { makeDom } = require('./fakeDom');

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
  vm.runInContext(fs.readFileSync(fromRoot('src/renderer.js'), 'utf8'), ctx, { filename: 'renderer.js' });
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

module.exports = { loadRenderer, settle, tick };
