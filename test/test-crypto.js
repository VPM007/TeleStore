'use strict';
const assert = require('assert');
const crypto = require('crypto');
const c = require('../src/crypto');

console.log('Testing src/crypto.js...');

// 1. Vault create / wrap / open
const { masterKey, vault } = c.createVault('super-secret-pass-123');
assert.strictEqual(masterKey.length, 32);
assert.strictEqual(vault.v, 2);
assert.strictEqual(vault.alg, 'aes-256-gcm-chunked');

const reopened = c.openVault(vault, 'super-secret-pass-123');
assert.ok(reopened.equals(masterKey), 'Reopened master key must match');

// 2. Wrong passphrase fails
assert.throws(() => c.openVault(vault, 'wrong-password-123'), /Wrong encryption passphrase/);

// 3. Vault tampering fails
const tamperedVault = { ...vault, key: Buffer.from(vault.key, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b)).toString('base64') };
assert.throws(() => c.openVault(tamperedVault, 'super-secret-pass-123'), /Wrong encryption passphrase/);

// 4. Short passphrase rejected
assert.throws(() => c.createVault('12345'), /at least 8 characters/);

// 5. Streaming chunked AES-256-GCM encrypt + full decrypt
const plain = crypto.randomBytes(c.BLOCK_SIZE * 2 + 12345);
const enc = c.createPartEncryptor(masterKey);
const wireBlocks = [
  ...enc.push(plain.subarray(0, 10000)),
  ...enc.push(plain.subarray(10000, c.BLOCK_SIZE + 5000)),
  ...enc.push(plain.subarray(c.BLOCK_SIZE + 5000)),
  ...enc.finish(),
];
assert.strictEqual(wireBlocks.length, 3);
const wireFull = Buffer.concat(wireBlocks);
assert.strictEqual(wireFull.length, c.encryptedSize(plain.length));
assert.strictEqual(c.plaintextSize(wireFull.length), plain.length);

// 6. Random-access block decryption (middle block only!)
const baseNonce = Buffer.from(enc.meta.nonce, 'base64');
const map = c.mapPlainRangeToCipher(c.BLOCK_SIZE + 100, c.BLOCK_SIZE + 500);
assert.strictEqual(map.firstBlock, 1);
assert.strictEqual(map.lastBlock, 1);
const block1Enc = wireFull.subarray(map.cipherStart, map.cipherEnd + 1);
const block1Dec = c.decryptBlock(masterKey, baseNonce, 1, block1Enc);
assert.ok(block1Dec.subarray(100, 501).equals(plain.subarray(c.BLOCK_SIZE + 100, c.BLOCK_SIZE + 501)));

// 7. Tamper detection: flipping 1 bit MUST throw ECORRUPT
const flipped = Buffer.from(block1Enc);
flipped[17] ^= 0x01;
assert.throws(() => c.decryptBlock(masterKey, baseNonce, 1, flipped), (err) => err.code === 'ECORRUPT');

// 8. Nonce uniqueness across blocks
const n0 = c.blockNonce(baseNonce, 0);
const n1 = c.blockNonce(baseNonce, 1);
const n2 = c.blockNonce(baseNonce, 2);
assert.ok(!n0.equals(n1) && !n1.equals(n2) && !n0.equals(n2));

console.log('PASS: src/crypto.js (all 8 assertions passed)');
