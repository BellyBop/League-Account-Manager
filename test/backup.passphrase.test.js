'use strict';

// One passphrase decision for every kind of backup (lib/backup.js
// backupPassphrase): include passwords? then the cached passphrase, or say
// it's unavailable so the renderer can ask for it again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installElectronStub, makeTempDir } = require('./helpers/stubs');

installElectronStub();
const store = require('../lib/store');
const backup = require('../lib/backup');
const cloud = require('../lib/cloudBackup');

const settings = (changes) => store.saveSettings({ ...store.getSettings(), ...changes });

test('passwords not wanted: no passphrase, nothing unavailable', () => {
  settings({ localBackupIncludePasswords: false, cloudBackupIncludePasswords: false });
  assert.deepEqual(backup.backupPassphrase('local'), { passphrase: null, passphraseUnavailable: false });
  assert.deepEqual(backup.backupPassphrase('cloud'), { passphrase: null, passphraseUnavailable: false });
});

test('passwords wanted but no cached passphrase: unavailable', () => {
  backup.clearBackupPassphrase();
  settings({ localBackupIncludePasswords: true });
  assert.deepEqual(backup.backupPassphrase('local'), { passphrase: null, passphraseUnavailable: true });
});

test('passwords wanted and cached: that passphrase, for each kind by its own setting', () => {
  backup.setBackupPassphrase('correct horse');
  settings({ localBackupIncludePasswords: true, cloudBackupIncludePasswords: false });
  assert.equal(backup.backupPassphrase('local').passphrase, 'correct horse');
  assert.equal(backup.backupPassphrase('cloud').passphrase, null);
});

test('a manual export and a cloud backup run report an unavailable passphrase', () => {
  backup.clearBackupPassphrase();
  settings({ localBackupIncludePasswords: true, cloudBackupIncludePasswords: true, cloudBackupFolder: makeTempDir('lam-cloud-') });
  const file = path.join(makeTempDir('lam-export-'), 'b.json');
  const exported = backup.exportBackup(file);
  assert.equal(exported.ok, true);
  assert.equal(exported.passphraseUnavailable, true);
  assert.ok(fs.existsSync(file));
  const ran = cloud.runCloudBackupNow();
  assert.equal(ran.ok, true);
  assert.equal(ran.passphraseUnavailable, true);
});
