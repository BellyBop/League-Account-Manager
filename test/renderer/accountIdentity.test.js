'use strict';

// Account Identity in the renderer: the main process decides whether an add
// is allowed; the renderer shows its refusal reason and keeps the modal open.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

function addRefused(error) {
  const confirms = [];
  const R = loadRenderer({
    addAccount: async () => ({ ok: false, error }),
  }, { confirm: (msg) => { confirms.push(msg); return true; } });
  R.run("settings = { defaultRegion: 'kr' }; accounts = [{ id: 'a', accountType: 'Main', riotId: 'Faker#KR1', region: 'kr', tags: [] }]");
  R.openAccountModal();
  R.byId('fieldRiotId').value = 'Faker#KR1';
  R.byId('fieldRegion').value = 'kr';
  R.saveAccountModal();
  return { R, confirms };
}

test('a duplicate add refused by the main process shows the reason and keeps the modal open', async () => {
  const { R, confirms } = addRefused('DUPLICATE_ACCOUNT');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(confirms, [], 'the renderer no longer asks; the main process decides');
  assert.equal(R.alerts.length, 1);
  assert.match(R.alerts[0], /already tracked/i);
  assert.equal(R.byId('accountModal').classList.contains('hidden'), false);
  assert.equal(R.run("accounts.map((a) => a.id).join()"), 'a');
});
