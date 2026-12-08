'use strict';

// The account modal's tag editor.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { loadRenderer, settle } = require('../helpers/rendererVm');
const { fromRoot } = require('../helpers/stubs');

// ---------------------------------------------------------------------------
// Tags — editor keyboard handling
// ---------------------------------------------------------------------------
test('tag editor (setupTagEditor / commitTagInput / renderModalTags)', async (t) => {
  const R = loadRenderer();
  const editor = R.byId('fieldTags');
  const input = R.byId('fieldTagInput');
  editor.appendChild(input);
  R.setupTagEditor();
  const key = (k) => input.dispatch('keydown', { key: k });
  const tags = () => [...R.run('modalTags')];
  const chips = () => editor.querySelectorAll('.tag-chip');
  t.beforeEach(() => { R.setModalTags([]); input.value = ''; });

  await t.test('Enter with text adds the tag and is consumed (never reaches a submit/close)', () => {
    input.value = '  flex   only ';
    const evt = key('Enter');
    assert.equal(evt.defaultPrevented, true);
    assert.deepEqual(tags(), ['flex only']);
    assert.equal(input.value, '');
    assert.equal(chips().length, 1);
    assert.equal(chips()[0].children[0].textContent, 'flex only');
  });

  await t.test('comma adds; comma with nothing typed is swallowed; Enter with nothing typed is left alone', () => {
    input.value = 'duo';
    assert.equal(key(',').defaultPrevented, true);
    assert.deepEqual(tags(), ['duo']);
    assert.equal(key(',').defaultPrevented, true, 'a bare comma never lands in the input');
    assert.equal(key('Enter').defaultPrevented, false);
    assert.deepEqual(tags(), ['duo']);
  });

  await t.test('Backspace on an empty input removes the last tag; with text it does not', () => {
    R.setModalTags(['a', 'b']);
    input.value = 'x';
    key('Backspace');
    assert.deepEqual(tags(), ['a', 'b']);
    input.value = '';
    key('Backspace');
    assert.deepEqual(tags(), ['a']);
    key('Backspace');
    key('Backspace'); // nothing left: no throw
    assert.deepEqual(tags(), []);
  });

  await t.test('pasting "a, b, c" (input event) adds all three; case-insensitive duplicates are ignored', () => {
    R.setModalTags(['Duo']);
    input.value = 'a, b,DUO, c';
    input.dispatch('input');
    assert.deepEqual(tags(), ['Duo', 'a', 'b', 'c']);
    assert.equal(input.value, '');
  });

  await t.test('blur commits pending text; the commit in saveAccountModal afterwards does not double-add', () => {
    input.value = 'main';
    input.dispatch('blur');
    assert.deepEqual(tags(), ['main']);
    R.commitTagInput();
    assert.deepEqual(tags(), ['main']);
    assert.equal(chips().length, 1);
  });

  await t.test('at 12 tags the input is disabled with a hint; removing one re-enables and refocuses it', () => {
    R.setModalTags(Array.from({ length: 12 }, (_, i) => `t${i}`));
    assert.equal(input.disabled, true);
    assert.match(input.placeholder, /Up to 12 tags/);
    const remove = chips()[3].children.find((c) => c.classList.contains('tag-remove'));
    assert.equal(remove.getAttribute('aria-label'), 'Remove tag t3');
    remove.click();
    assert.deepEqual(tags().length, 11);
    assert.equal(tags().includes('t3'), false);
    assert.equal(input.disabled, false);
    assert.equal(R.state.activeElement, input);
  });

  await t.test('typing two tags with one slot left keeps the first and drops the rest silently', () => {
    R.setModalTags(Array.from({ length: 11 }, (_, i) => `t${i}`));
    input.value = 'x, y';
    key('Enter');
    assert.deepEqual(tags().slice(-1), ['x']);
    assert.equal(tags().length, 12);
  });

  await t.test('tag text with markup is shown as text, and suggestions are built as Options', () => {
    R.run(`accounts = [{ id: 'a', tags: ['<img src=x onerror=alert(1)>'] }]`);
    R.setModalTags(['<b>bold</b>']);
    assert.equal(chips()[0].children[0].textContent, '<b>bold</b>');
    assert.equal(chips()[0].innerHTML, '');
    const list = R.byId('tagSuggestions');
    assert.equal(list.children[0].text, '<img src=x onerror=alert(1)>');
    R.run('accounts = []');
  });

  await t.test(
    'pasting several comma-separated tags is not cut off by the input\'s maxlength',
    { todo: 'BUG (Low): #fieldTagInput has maxlength="24" (index.html:141), the per-tag limit — but the field also accepts comma-separated lists ("pasting a, b, c" is supported in setupTagEditor), and the browser truncates a pasted list to 24 characters before the input event, silently dropping the later tags. Drop maxlength (normalizeTagList already caps each tag) or enforce it per segment' },
    () => {
      const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
      const tag = /<input[^>]*id="fieldTagInput"[^>]*>/.exec(html)[0];
      const m = /maxlength="(\d+)"/.exec(tag);
      assert.ok(!m || Number(m[1]) >= 24 * 12 + 2 * 11, `maxlength=${m && m[1]}`);
    }
  );
});

// ---------------------------------------------------------------------------
// Tags — Enter in the modal, filters, chips, Any/All
// ---------------------------------------------------------------------------
test('tags: Enter inside the account modal does not close or submit it (global handlers)', async () => {
  const R = loadRenderer({
    getRegions: async () => ({}),
    getSettings: async () => ({}),
    getAccounts: async () => [],
    getMastery: async () => null,
    getAppVersion: async () => 'x',
    getChampionCatalog: async () => null,
  });
  await settle();
  R.byId('accountModal').classList.remove('hidden');
  let saved = false;
  R.byId('accountSaveBtn').listeners.click = [() => { saved = true; }];
  for (const fn of R.docListeners.keydown || []) fn({ key: 'Enter', target: R.byId('fieldTagInput'), preventDefault() {}, stopPropagation() {} });
  assert.equal(R.byId('accountModal').classList.contains('hidden'), false);
  assert.equal(saved, false);
  const html = fs.readFileSync(fromRoot('src/index.html'), 'utf8');
  assert.equal(/<form/i.test(html), false, 'no <form> for Enter to implicitly submit');
});
