import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
const secrets = await import('../src/secretStore.js');

test('encrypts credentials with AES-256-GCM and decrypts them with the configured key', () => {
  const plaintext = 'roblox-sensitive-session-value';
  const encrypted = secrets.encryptSecret(plaintext);
  assert.ok(encrypted.startsWith('enc:v1:'));
  assert.notEqual(encrypted, plaintext);
  assert.equal(encrypted.includes(plaintext), false);
  assert.equal(secrets.isEncryptedSecret(encrypted), true);
  assert.equal(secrets.decryptSecret(encrypted), plaintext);
});

test('leaves missing and empty credentials unchanged', () => {
  assert.equal(secrets.encryptSecret(null), null);
  assert.equal(secrets.encryptSecret(''), '');
  assert.equal(secrets.decryptSecret(null), null);
});

test('does not double-encrypt an encrypted value', () => {
  const encrypted = secrets.encryptSecret('another-session-value');
  assert.equal(secrets.encryptSecret(encrypted), encrypted);
});

test('fails closed when the encryption key is missing or incorrect', () => {
  const encrypted = secrets.encryptSecret('do-not-lose-this-secret');
  const original = process.env.CREDENTIAL_ENCRYPTION_KEY;
  delete process.env.CREDENTIAL_ENCRYPTION_KEY;
  assert.throws(() => secrets.decryptSecret(encrypted), /Configure CREDENTIAL_ENCRYPTION_KEY/);
  process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
  assert.throws(() => secrets.decryptSecret(encrypted), /could not be decrypted/);
  process.env.CREDENTIAL_ENCRYPTION_KEY = original;
});

test('rejects malformed encryption keys instead of storing unusable ciphertext', () => {
  process.env.CREDENTIAL_ENCRYPTION_KEY = 'too-short';
  assert.throws(() => secrets.encryptSecret('sensitive'), /32-byte base64 value/);
});
