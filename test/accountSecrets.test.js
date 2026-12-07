'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installElectronStub } = require('./helpers/stubs');

const { electron } = installElectronStub();
const { encryptPassword, decryptPassword, sanitizeAccount } = require('../lib/accountSecrets');

test('encrypt/decrypt round-trip through safeStorage', () => {
  const blob = encryptPassword('hunter2 ünïcödé');
  assert.equal(typeof blob, 'string');
  assert.ok(!blob.includes('hunter2'), 'ciphertext must not contain the plaintext');
  assert.equal(decryptPassword(blob), 'hunter2 ünïcödé');
});

test('encryptPassword refuses to run without OS encryption (never falls back to plaintext)', (t) => {
  electron.safeStorage.available = false;
  t.after(() => { electron.safeStorage.available = true; });
  assert.throws(() => encryptPassword('pw'), /ENCRYPTION_UNAVAILABLE/);
});

test('decryptPassword throws on a blob safeStorage cannot decrypt', () => {
  assert.throws(() => decryptPassword(Buffer.from('garbage').toString('base64')));
});

test('sanitizeAccount strips the ciphertext and reports hasPassword', () => {
  const account = { id: 'a', accountType: 'Main', encryptedPassword: 'abc' };
  const clean = sanitizeAccount(account);
  assert.deepEqual(clean, { id: 'a', accountType: 'Main', hasPassword: true });
  assert.equal(account.encryptedPassword, 'abc', 'input is not mutated');
  assert.equal(sanitizeAccount({ id: 'b' }).hasPassword, false);
  assert.equal(sanitizeAccount({ id: 'c', encryptedPassword: '' }).hasPassword, false);
});
