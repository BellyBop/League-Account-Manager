'use strict';

// Each Account keeps a colour slot (`colorSlot`, a whole number from 0), so
// its colour in Stats and on its card follows the Account, never where it
// sits in the list: reordering changes nothing, and deleting one Account
// frees its slot without moving anyone else's. The renderer turns the slot
// into a colour (src/renderer/charts.js accountColor).

const isSlot = (n) => Number.isInteger(n) && n >= 0;

/**
 * Gives every Account without a valid, unique slot the lowest free one, in
 * list order (so existing lists keep the colours they had by position).
 * Mutates the accounts; returns whether anything changed.
 */
function assignColorSlots(accounts) {
  const used = new Set();
  const needSlot = [];
  for (const a of accounts) {
    if (!a || typeof a !== 'object') continue;
    if (isSlot(a.colorSlot) && !used.has(a.colorSlot)) used.add(a.colorSlot);
    else needSlot.push(a);
  }
  let next = 0;
  for (const a of needSlot) {
    while (used.has(next)) next += 1;
    a.colorSlot = next;
    used.add(next);
  }
  return needSlot.length > 0;
}

module.exports = { assignColorSlots, isSlot };
