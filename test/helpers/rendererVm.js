'use strict';

// Fake DOM + vm loader for src/renderer.js, copied from qa4.renderer.test.js
// (fifth QA pass) so earlier pass files stay untouched. loadRenderer takes
// an optional second argument of extra/overridden vm globals (e.g. setTimeout).

const fs = require('fs');
const vm = require('vm');
const { fromRoot } = require('./stubs');

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  toggle(c, force) { const on = force === undefined ? !this.set.has(c) : force; on ? this.set.add(c) : this.set.delete(c); return on; }
  contains(c) { return this.set.has(c); }
}

function makeDom() {
  const state = { activeElement: null };
  class FakeElement {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.classList = new FakeClassList();
      this.dataset = {};
      this.style = { setProperty(k, v) { this[k] = v; } };
      this.attributes = {};
      this.listeners = {};
      this.textContent = '';
      this.innerHTML = '';
      this.value = '';
      this.id = '';
      this.disabled = false;
      this.placeholder = '';
      this.offsetParent = {};
      this.parent = null;
    }
    // Unlike qa3's copy: assigning '' clears children (renderFindResults
    // empties its box that way). Other markup is still not parsed.
    get innerHTML() { return this._html || ''; }
    set innerHTML(v) {
      this._html = String(v);
      if (this._html === '' && this.children) { this.children.forEach((c) => { c.parent = null; }); this.children = []; }
    }
    set className(v) { this.classList = new FakeClassList(); String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c)); }
    get className() { return [...this.classList.set].join(' '); }
    appendChild(c) { if (c.parent) c.remove(); this.children.push(c); c.parent = this; return c; }
    append(...cs) { cs.forEach((c) => this.appendChild(c)); }
    insertBefore(c, ref) {
      if (c.parent) c.remove();
      const i = this.children.indexOf(ref);
      if (i === -1) this.children.push(c); else this.children.splice(i, 0, c);
      c.parent = this;
      return c;
    }
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter((x) => x !== this);
      this.parent = null;
      if (state.activeElement === this) state.activeElement = null;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k]; }
    removeAttribute(k) { delete this.attributes[k]; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); }
    dispatch(type, init = {}) {
      const evt = { type, target: this, currentTarget: this, defaultPrevented: false, propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; }, ...init };
      for (const fn of this.listeners[type] || []) fn(evt);
      return evt;
    }
    click() { return this.dispatch('click'); }
    contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
    descendants() { const out = []; const walk = (n) => n.children.forEach((c) => { out.push(c); walk(c); }); walk(this); return out; }
    // Simple selectors only: ".class", "tag", '[data-x="v"]', and
    // descendant combinations of those (".notes-block textarea").
    matches(simple) {
      let m;
      if ((m = /^\.([\w-]+)$/.exec(simple))) return this.classList.contains(m[1]);
      if ((m = /^\[data-([\w-]+)="(.*)"\]$/.exec(simple))) return this.dataset[m[1]] === m[2].replace(/\\(.)/g, '$1');
      return this.tagName === simple.toUpperCase();
    }
    querySelectorAll(sel) {
      const parts = sel.trim().split(/\s+/);
      const last = parts.pop();
      return this.descendants().filter((n) => {
        if (!n.matches(last)) return false;
        let need = parts.length - 1;
        for (let a = n.parent; a && a !== this && need >= 0; a = a.parent) if (a.matches(parts[need])) need -= 1;
        return need < 0;
      });
    }
    querySelector(sel) {
      const found = this.querySelectorAll(sel)[0];
      if (found) return found;
      // Elements created through innerHTML aren't parsed: hand back a stable
      // placeholder for a class that the markup mentions.
      const m = /^\.([\w-]+)$/.exec(sel);
      if (m && new RegExp(`class="[^"]*\\b${m[1]}\\b`).test(this.innerHTML)) {
        this.placeholders = this.placeholders || {};
        if (!this.placeholders[sel]) { this.placeholders[sel] = new FakeElement(); this.placeholders[sel].className = m[1]; }
        return this.placeholders[sel];
      }
      return null;
    }
    focus() { state.activeElement = this; }
    blur() { if (state.activeElement === this) state.activeElement = null; this.dispatch('blur'); }
    select() {}
    closest(sel) {
      const m = /^\[data-([\w-]+)\]$/.exec(sel);
      for (let n = this; n; n = n.parent) if (m && n.dataset && n.dataset[m[1]] !== undefined) return n;
      return null;
    }
    scrollIntoView() {}
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; }
  }
  return { FakeElement, state };
}

// `api` overrides; anything not given returns a promise that never settles,
// so init() and friends park harmlessly.
function loadRenderer(api = {}, globals = {}) {
  const { FakeElement, state } = makeDom();
  const byId = new Map();
  const docListeners = {};
  const alerts = [];
  const storage = new Map();
  const document = {
    getElementById: (id) => { if (!byId.has(id)) { const e = new FakeElement(); e.id = id; byId.set(id, e); } return byId.get(id); },
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener: () => {},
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

// Walks a find-results row: [img?, info[name, sub, owners[chips..., missing?]]].
function rowParts(row) {
  const info = row.children.find((c) => c.classList.contains('find-info'));
  const [name, sub, owners] = info.children;
  const chips = owners.children.filter((c) => c.classList.contains('find-owner'));
  const missing = owners.children.find((c) => c.classList.contains('find-missing'));
  return { name: name.textContent, sub: sub.textContent, chips, owners: chips.map((c) => c.textContent), missing: missing && missing.textContent };
}
const findRows = (R) => R.byId('findResults').children.filter((c) => c.classList.contains('find-item'));
const findNotes = (R) => R.byId('findResults').children.filter((c) => c.classList.contains('find-empty')).map((c) => c.textContent);

// ---------------------------------------------------------------------------

module.exports = { loadRenderer, settle, tick, rowParts, findRows, findNotes };
