'use strict';

// Colour slots (lib/accountColors.js): an Account keeps its colour however
// the list is reordered or trimmed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { assignColorSlots } = require('../lib/accountColors');

test('a list without slots gets them in list order, once', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(assignColorSlots(list), true);
  assert.deepEqual(list.map((a) => a.colorSlot), [0, 1, 2]);
  assert.equal(assignColorSlots(list), false, 'running it again changes nothing');
});

test('reordering keeps every slot', () => {
  const list = [{ id: 'c', colorSlot: 2 }, { id: 'a', colorSlot: 0 }, { id: 'b', colorSlot: 1 }];
  assert.equal(assignColorSlots(list), false);
  assert.deepEqual(list.map((a) => a.colorSlot), [2, 0, 1]);
});

test('a new Account takes the lowest free slot, so a deleted one is reused and no one moves', () => {
  const list = [{ id: 'c', colorSlot: 2 }, { id: 'a', colorSlot: 0 }, { id: 'new' }];
  assignColorSlots(list);
  assert.deepEqual(list.map((a) => a.colorSlot), [2, 0, 1]);
});

test('a clashing or invalid slot is replaced; the first holder keeps it', () => {
  const list = [{ id: 'a', colorSlot: 1 }, { id: 'b', colorSlot: 1 }, { id: 'c', colorSlot: -3 }, { id: 'd', colorSlot: '2' }];
  assignColorSlots(list);
  assert.deepEqual(list.map((a) => a.colorSlot), [1, 0, 2, 3]);
});
