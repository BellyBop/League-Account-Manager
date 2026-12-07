'use strict';

// The one fake DOM for renderer tests. It is the superset of the copies the
// QA passes used to carry, so every renderer test runs against the same
// behaviour. makeDom() returns a fresh FakeElement class plus the shared
// `state` (state.activeElement is what document.activeElement reports).
//
// A <select>'s value is the value of its selected <option> (one anywhere
// inside it, optgroups included). Setting a value no option has leaves it
// empty, and so does removing the selected option. (A browser would then fall
// back to the first option; staying empty lets a test see the value is gone.)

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
      this.clicks = 0;
    }
    get value() {
      if (this.tagName !== 'SELECT') return this._value;
      const opt = this._selectedOption;
      return opt && opt !== this && this.contains(opt) ? opt.value : '';
    }
    set value(v) {
      if (this.tagName !== 'SELECT') { this._value = v; return; }
      this._selectedOption = this.descendants().find((o) => o.tagName === 'OPTION' && o.value === String(v)) || null;
    }
    // Assigning '' clears children (renderFindResults empties its box that
    // way). Other markup is stored but not parsed.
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
    // Counts clicks so keyboard-to-click wiring can be checked.
    click() { this.clicks += 1; return this.dispatch('click'); }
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

module.exports = { makeDom, FakeClassList };
