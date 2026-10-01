'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encryptWithPassphrase, decryptWithPassphrase } = require('../lib/passphraseCrypto');

test('round-trips with the right passphrase', () => {
  const blob = encryptWithPassphrase('s3cret pässword', 'correct horse battery');
  assert.equal(blob.v, 1);
  for (const k of ['salt', 'iv', 'authTag', 'ciphertext']) assert.equal(typeof blob[k], 'string');
  assert.equal(decryptWithPassphrase(blob, 'correct horse battery'), 's3cret pässword');
});

test('uses a fresh salt and IV every time', () => {
  const a = encryptWithPassphrase('x', 'passphrase');
  const b = encryptWithPassphrase('x', 'passphrase');
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ciphertext + a.authTag, b.ciphertext + b.authTag);
  assert.equal(Buffer.from(a.iv, 'base64').length, 12);
  assert.equal(Buffer.from(a.salt, 'base64').length, 16);
});

test('wrong passphrase fails closed', () => {
  const blob = encryptWithPassphrase('x', 'right-passphrase');
  assert.throws(() => decryptWithPassphrase(blob, 'wrong-passphrase'));
});

test('tampered ciphertext or tag fails closed', () => {
  const blob = encryptWithPassphrase('attack at dawn', 'passphrase');
  const ct = Buffer.from(blob.ciphertext, 'base64');
  ct[0] ^= 0xff;
  assert.throws(() => decryptWithPassphrase({ ...blob, ciphertext: ct.toString('base64') }, 'passphrase'));
  const tag = Buffer.from(blob.authTag, 'base64');
  tag[0] ^= 0xff;
  assert.throws(() => decryptWithPassphrase({ ...blob, authTag: tag.toString('base64') }, 'passphrase'));
});

test('a truncated auth tag is rejected', () => {
  const blob = encryptWithPassphrase('x', 'passphrase');
  const shortTag = Buffer.from(blob.authTag, 'base64').subarray(0, 4).toString('base64');
  assert.throws(() => decryptWithPassphrase({ ...blob, authTag: shortTag }, 'passphrase'));
});

test('empty plaintext round-trips', () => {
  assert.equal(decryptWithPassphrase(encryptWithPassphrase('', 'passphrase'), 'passphrase'), '');
});
