const { encryptNote, decryptNote, ALGORITHM } = require('../src/services/cryptoService');
const assert = require('assert');

console.log('Testing AES-256-GCM encryption & decryption engine...');

const secretNote = 'Secret Token: sk_live_938402948204928402 | Internal API key: confidential';

// 1. Encryption
const encrypted = encryptNote(secretNote);
console.log('Encrypted envelope:', encrypted);

assert.strictEqual(encrypted.algorithm, ALGORITHM);
assert.ok(encrypted.ciphertext && encrypted.ciphertext.length > 0);
assert.ok(encrypted.iv && encrypted.iv.length === 24); // 12 bytes = 24 hex chars
assert.ok(encrypted.authTag && encrypted.authTag.length === 32); // 16 bytes = 32 hex chars
assert.ok(encrypted.salt && encrypted.salt.length === 32); // 16 bytes = 32 hex chars

// 2. Decryption
const decrypted = decryptNote(encrypted);
assert.strictEqual(decrypted, secretNote);
console.log('✔ Decryption verified: matches original plaintext exactly.');

// 3. Tamper resistance (Authenticated encryption GCM check)
const tamperedEnvelope = { ...encrypted, ciphertext: encrypted.ciphertext.slice(0, -2) + 'aa' };
let tamperCaught = false;
try {
  decryptNote(tamperedEnvelope);
} catch (err) {
  tamperCaught = true;
  console.log('✔ Tamper resistance verified: Altered ciphertext threw error:', err.message);
}
assert.ok(tamperCaught, 'Tampering must be rejected by GCM auth tag');

console.log('★ All crypto service tests passed successfully!');
