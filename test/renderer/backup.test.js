'use strict';

// Backup in the renderer (src/renderer/backup.js): restoring from a file or
// from the cloud, what the player is told when a restore is refused, and CSV
// export feedback.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('../helpers/rendererVm');

const tick = () => new Promise((r) => setImmediate(r));

// Runs a restore flow to the end: confirm, then a blank passphrase.
async function restoreRefused(flow, error) {
  const R = loadRenderer({
    importBackup: async () => ({ ok: false, error }),
    restoreCloudBackup: async () => ({ ok: false, error }),
  });
  const done = R[flow]();
  await tick();
  R.byId('confirmModalOkBtn').click();
  await tick();
  R.byId('passphraseOkBtn').click();
  await done;
  return R;
}

for (const flow of ['importBackup', 'cloudRestore']) {
  test(`${flow}: a backup from a newer version of the app says to update, and that nothing changed`, async () => {
    const R = await restoreRefused(flow, 'NEWER_BACKUP_VERSION');
    assert.deepEqual(R.alerts, ['This backup was made by a newer version of the app. Update the app to restore it; nothing was changed.']);
  });

  test(`${flow}: an unknown refusal is shown as a failed restore`, async () => {
    const R = await restoreRefused(flow, 'DISK_ON_FIRE');
    assert.deepEqual(R.alerts, ['Restore failed: DISK_ON_FIRE']);
  });

  test(`${flow}: a wrong passphrase says nothing was restored`, async () => {
    const R = await restoreRefused(flow, 'BAD_PASSPHRASE');
    assert.deepEqual(R.alerts, ['Wrong passphrase — nothing was restored, try again.']);
  });
}

test('the newer-backup message is written once, in the shared readable-error lookup', () => {
  const fs = require('fs');
  const { fromRoot } = require('../helpers/stubs');
  const sources = ['src/renderer.js', ...fs.readdirSync(fromRoot('src/renderer')).map((f) => `src/renderer/${f}`)]
    .map((f) => fs.readFileSync(fromRoot(f), 'utf8'));
  const count = sources.join('\n').split('made by a newer version of the app').length - 1;
  assert.equal(count, 1);
  const R = loadRenderer();
  assert.match(R.friendlyError('NEWER_BACKUP_VERSION'), /newer version of the app/);
});

test('CSV export: success, failure and cancel feedback', async () => {
  let next;
  const R = loadRenderer({ exportAccountsCsv: async () => next });
  next = { ok: true, filePath: 'C:\\x\\a.csv', count: 1 };
  await R.exportCsv();
  assert.equal(R.alerts.pop(), 'Exported 1 account to:\nC:\\x\\a.csv');
  next = { ok: true, filePath: 'b.csv', count: 3 };
  await R.exportCsv();
  assert.match(R.alerts.pop(), /^Exported 3 accounts/);
  next = { ok: false, error: "EBUSY: resource busy or locked, open 'b.csv'" };
  await R.exportCsv();
  assert.match(R.alerts.pop(), /^Couldn't export the CSV: EBUSY/);
  next = { ok: false, error: 'CANCELED' };
  await R.exportCsv();
  assert.equal(R.alerts.length, 0);
});
