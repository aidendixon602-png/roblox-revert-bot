// Authenticated encryption for Roblox group credentials stored in SQLite.
import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';

function configuredKey() {
  const raw = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!raw) return null;
  const trimmed = String(raw).trim();
  let key;
  if (/^[a-f0-9]{64}$/i.test(trimmed)) {
    key = Buffer.from(trimmed, 'hex');
  } else {
    const normalized = trimmed.replaceAll('-', '+').replaceAll('_', '/');
    key = Buffer.from(normalized, 'base64');
  }
  if (key.length !== 32) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be a 32-byte base64 value or 64-character hex value');
  }
  return key;
}

export function hasCredentialEncryptionKey() {
  return Boolean(process.env.CREDENTIAL_ENCRYPTION_KEY);
}

export function isEncryptedSecret(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

export function encryptSecret(value) {
  if (value === null || value === undefined || value === '') return value ?? null;
  const text = String(value);
  if (isEncryptedSecret(text)) return text;
  const key = configuredKey();
  if (!key) return text;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

export function decryptSecret(value) {
  if (value === null || value === undefined || value === '') return value ?? null;
  const text = String(value);
  if (!isEncryptedSecret(text)) return text;
  const key = configuredKey();
  if (!key) throw new Error('This database contains encrypted credentials. Configure CREDENTIAL_ENCRYPTION_KEY before starting the bot.');
  try {
    const data = Buffer.from(text.slice(PREFIX.length), 'base64');
    if (data.length < 29) throw new Error('Encrypted value is too short');
    const iv = data.subarray(0, 12);
    const tag = data.subarray(12, 28);
    const ciphertext = data.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Stored credential could not be decrypted. Check CREDENTIAL_ENCRYPTION_KEY; the saved credential was not changed.');
  }
}

export const CREDENTIAL_PREFIX = PREFIX;
