const crypto = require('crypto');
const { promisify } = require('util');

const scryptAsync = promisify(crypto.scrypt);

// Standard Authenticated Encryption Algorithm
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;      // 96-bit IV recommended for GCM
const SALT_LENGTH = 16;    // 128-bit salt for key derivation
const KEY_LENGTH = 32;     // 256-bit AES key

// Read master key from environment or fallback for development
const RAW_MASTER_KEY =
  process.env.ENCRYPTION_MASTER_KEY ||
  'c4b75a1d0f836928e46b3f71c905b6379f8261e479a05b382098b6c4e09f5812';

// Ensure 32-byte master key buffer
const MASTER_KEY_BUFFER = Buffer.from(RAW_MASTER_KEY.slice(0, 64), 'hex');

/**
 * Derives a dedicated 256-bit encryption key per note using Scrypt KDF
 * This prevents key-reuse vulnerabilities across encrypted notes.
 */
function deriveKey(salt) {
  return crypto.scryptSync(MASTER_KEY_BUFFER, salt, KEY_LENGTH);
}

/**
 * Non-blocking async Scrypt KDF offloaded to libuv worker thread pool.
 * Prevents heavy note decryption workloads from freezing the Node.js event loop.
 */
async function deriveKeyAsync(salt) {
  return scryptAsync(MASTER_KEY_BUFFER, salt, KEY_LENGTH);
}

/**
 * Encrypts sensitive note text using AES-256-GCM authenticated encryption.
 *
 * @param {string} plaintext - Raw note content
 * @returns {Object} Encrypted envelope: { ciphertext, iv, authTag, salt }
 */
function encryptNote(plaintext) {
  if (typeof plaintext !== 'string') {
    throw new TypeError('Plaintext must be a string');
  }

  // 1. Generate cryptographically strong random salt and IV
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);

  // 2. Derive per-note key
  const derivedKey = deriveKey(salt);

  // 3. Create cipher instance
  const cipher = crypto.createCipheriv(ALGORITHM, derivedKey, iv);

  // 4. Encrypt plaintext
  let ciphertext = cipher.update(plaintext, 'utf8', 'hex');
  ciphertext += cipher.final('hex');

  // 5. Extract 128-bit authentication tag (ensures data integrity and authenticity)
  const authTag = cipher.getAuthTag();

  return {
    ciphertext,
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex'),
    salt: salt.toString('hex'),
    algorithm: ALGORITHM
  };
}

/**
 * Decrypts an encrypted note envelope using AES-256-GCM.
 * Validates integrity via authTag; throws error if tampered with.
 *
 * @param {Object} envelope - { ciphertext, iv, authTag, salt }
 * @returns {string} Decrypted plaintext
 */
function decryptNote(envelope) {
  const { ciphertext, iv, authTag, salt } = envelope;

  if (!ciphertext || !iv || !authTag || !salt) {
    throw new Error('Malformed encrypted note envelope: missing required crypto fields');
  }

  const saltBuffer = Buffer.from(salt, 'hex');
  const ivBuffer = Buffer.from(iv, 'hex');
  const authTagBuffer = Buffer.from(authTag, 'hex');

  // 1. Derive identical key using stored salt
  const derivedKey = deriveKey(saltBuffer);

  // 2. Create decipher instance
  const decipher = crypto.createDecipheriv(ALGORITHM, derivedKey, ivBuffer);

  // 3. Set expected authentication tag
  decipher.setAuthTag(authTagBuffer);

  // 4. Decrypt and verify
  let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
  decrypted += decipher.final('utf8'); // Throws if authTag does not match!

  return decrypted;
}

/**
 * Async version of encryptNote using non-blocking libuv Scrypt derivation.
 */
async function encryptNoteAsync(plaintext) {
  if (typeof plaintext !== 'string') {
    throw new TypeError('Plaintext must be a string');
  }

  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const derivedKey = await deriveKeyAsync(salt);

  const cipher = crypto.createCipheriv(ALGORITHM, derivedKey, iv);
  let ciphertext = cipher.update(plaintext, 'utf8', 'hex');
  ciphertext += cipher.final('hex');
  const authTag = cipher.getAuthTag();

  return {
    ciphertext,
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex'),
    salt: salt.toString('hex'),
    algorithm: ALGORITHM
  };
}

/**
 * Async version of decryptNote using non-blocking libuv Scrypt derivation.
 */
async function decryptNoteAsync(envelope) {
  const { ciphertext, iv, authTag, salt } = envelope;

  if (!ciphertext || !iv || !authTag || !salt) {
    throw new Error('Malformed encrypted note envelope: missing required crypto fields');
  }

  const derivedKey = await deriveKeyAsync(Buffer.from(salt, 'hex'));
  const decipher = crypto.createDecipheriv(ALGORITHM, derivedKey, Buffer.from(iv, 'hex'));
  decipher.setAuthTag(Buffer.from(authTag, 'hex'));

  let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

module.exports = {
  encryptNote,
  decryptNote,
  encryptNoteAsync,
  decryptNoteAsync,
  ALGORITHM
};
