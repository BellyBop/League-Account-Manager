'use strict';

// The shared fake DOM's <select>, which every renderer test gets: its value
// is its selected option's value, as in a browser.

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDom } = require('../helpers/fakeDom');
const { loadRenderer } = require('../helpers/rendererVm');

function selectWith(...values) {
  const { FakeElement } = makeDom();
  const select = new FakeElement('select');
  for (const v of values) {
    const opt = new FakeElement('option');
    opt.value = v;
    select.appendChild(opt);
  }
  return select;
}

test('a select reports the value of the option set on it', () => {
  const select = selectWith('Smurf', 'Main');
  select.value = 'Main';
  assert.equal(select.value, 'Main');
});

test('setting a value no option has leaves the select empty', () => {
  const select = selectWith('Smurf', 'Main');
  select.value = 'Main';
  select.value = 'Duo';
  assert.equal(select.value, '');
});

test('removing the selected option clears the select', () => {
  const select = selectWith('Smurf', 'Main');
  select.value = 'Main';
  select.children[1].remove();
  assert.equal(select.value, '');
});

test('emptying the select through innerHTML clears it', () => {
  const select = selectWith('oce', 'kr');
  select.value = 'kr';
  select.innerHTML = '';
  assert.equal(select.value, '');
});

test('options inside an optgroup count', () => {
  const { FakeElement } = makeDom();
  const select = new FakeElement('select');
  const group = select.appendChild(new FakeElement('optgroup'));
  const opt = group.appendChild(new FakeElement('option'));
  opt.value = 'rank-desc';
  select.value = 'rank-desc';
  assert.equal(select.value, 'rank-desc');
});

test('other elements keep whatever value is set', () => {
  const { FakeElement } = makeDom();
  const input = new FakeElement('input');
  assert.equal(input.value, '');
  input.value = 'anything';
  assert.equal(input.value, 'anything');
});

test('the page\'s selects come with the options index.html gives them, first one selected', () => {
  const R = loadRenderer();
  const type = R.byId('fieldAccountType');
  assert.equal(type.tagName, 'SELECT');
  assert.deepEqual(type.querySelectorAll('option').map((o) => o.value), ['Smurf', 'Main']);
  assert.equal(type.value, 'Smurf');
  assert.equal(R.byId('sortBy').querySelectorAll('option').length, 9);
  assert.equal(R.byId('fieldRegion').querySelectorAll('option').length, 0, 'filled from regions at run time');
  assert.equal(R.byId('fieldRiotId').tagName, 'DIV', 'other ids are plain elements');
});
