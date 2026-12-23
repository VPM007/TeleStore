'use strict';
/**
 * TeleStore Zero-Knowledge Encryption Module
 *
 * Upgrades Tele2Drive's unauthenticated AES-256-CTR to authenticated
 * chunked AES-256-GCM (AEAD):
 *  - Every plaintext block (default 64 KiB) is encrypted with AES-256-GCM
 *    and a unique 96-bit nonce (baseNonce XOR blockIndex).
 *  - Each encrypted block stores: [ciphertext (len)] [authTag (16 bytes)].
 *  - Tampering with even 1 bit in Telegram causes instant authentication failure.
 *  - Supports O(1) random-access seeking for video scrubbing & PDF previews
 *    without downloading the whole file.
 *  - Master key is random 256-bit, wrapped in a vault JSON via scrypt + AES-256-GCM.
 */

const crypto = require('crypto');

const BLOCK_SIZE = 64 * 1024; // 64 KiB plaintext per authenticated block
const TAG_SIZE = 16;          // AES-GCM authentication tag size
const ENC_BLOCK_SIZE = BLOCK_SIZE + TAG_SIZE;
const SCRYPT_PARAMS = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** Derive a 256-bit key from a passphrase and salt using scrypt. */
function deriveKey(passphrase, salt) {
  const normalized = String(passphrase || '').normalize('NFC');
  return crypto.scryptSync(normalized, salt, 32, SCRYPT_PARAMS);
}

/** Short non-secret fingerprint of a master key to verify key/vault pairing. */
function keyId(masterKey) {
  return crypto
    .createHash('sha256')
    .update(Buffer.concat([Buffer.from('telestore-key-id-v1:'), masterKey]))
    .digest('hex')
    .slice(0, 16);
}

/** Create a brand-new random master key and wrap it with a passphrase. */
function createVault(passphrase) {
  const masterKey = crypto.randomBytes(32);
  return { masterKey, vault: wrapKey(masterKey, passphrase) };
}

/** Wrap an existing 32-byte master key with a passphrase (AES-256-GCM + scrypt). */
function wrapKey(masterKey, passphrase) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
    throw new Error('Master key must be 32 bytes.');
  }
  const pw = String(passphrase || '');
  if (pw.length < 8) {
    throw new Error('Encryption passphrase must be at least 8 characters long.');
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const derived = deriveKey(pw, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', derived, iv);
  cipher.setAAD(Buffer.from('telestore-vault-v2'));
  const encrypted = Buffer.concat([cipher.update(masterKey), cipher.final()]);
  return {
    v: 2,
    alg: 'aes-256-gcm-chunked',
    id: keyId(masterKey),
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    key: encrypted.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    createdAt: Date.now(),
  };
}

/** Unwrap a vault with the user's passphrase. Throws on wrong password/tampering. */
function openVault(vault, passphrase) {
  if (!vault || vault.v !== 2) {
    throw new Error('Unsupported or corrupted encryption vault format.');
  }
  try {
    const salt = Buffer.from(vault.salt, 'base64');
    const iv = Buffer.from(vault.iv, 'base64');
    const tag = Buffer.from(vault.tag, 'base64');
    const encrypted = Buffer.from(vault.key, 'base64');
    const derived = deriveKey(passphrase, salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', derived, iv);
    decipher.setAAD(Buffer.from('telestore-vault-v2'));
    decipher.setAuthTag(tag);
    const masterKey = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    if (masterKey.length !== 32) throw new Error('Invalid key length');
    if (vault.id && keyId(masterKey) !== vault.id) throw new Error('Key fingerprint mismatch');
    return masterKey;
  } catch {
    const err = new Error('Wrong encryption passphrase or vault data was tampered with.');
    err.code = 'EAUTH';
    throw err;
  }
}

/** Derive a unique 12-byte nonce for a given block index by XORing baseNonce with blockIndex. */
function blockNonce(baseNonce, blockIndex) {
  const nonce = Buffer.from(baseNonce); // copy 12 bytes
  let idx = BigInt(blockIndex);
  for (let i = 11; i >= 4 && idx > 0n; i--) {
    nonce[i] ^= Number(idx & 0xffn);
    idx >>= 8n;
  }
  return nonce;
}

/** Compute encrypted part byte size from plaintext byte size. */
function encryptedSize(plainSize, blockSize = BLOCK_SIZE) {
  if (plainSize <= 0) return 0;
  const blocks = Math.ceil(plainSize / blockSize);
  return plainSize + blocks * TAG_SIZE;
}

/** Compute plaintext byte size from encrypted part byte size. */
function plaintextSize(encSize, blockSize = BLOCK_SIZE) {
  if (encSize <= 0) return 0;
  const fullStride = blockSize + TAG_SIZE;
  const fullBlocks = Math.floor(encSize / fullStride);
  const rem = encSize % fullStride;
  if (rem === 0) return fullBlocks * blockSize;
  if (rem <= TAG_SIZE) throw new Error('Corrupted encrypted file size.');
  return fullBlocks * blockSize + (rem - TAG_SIZE);
}

/** Encrypt a single plaintext block (<= blockSize) with authenticated AES-256-GCM. */
function encryptBlock(masterKey, baseNonceBuf, blockIndex, plainBuf) {
  const nonce = blockNonce(baseNonceBuf, blockIndex);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, nonce);
  cipher.setAAD(Buffer.from(`ts-blk:${blockIndex}`));
  const ct = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  return Buffer.concat([ct, cipher.getAuthTag()]);
}

/** Decrypt and authenticate a single encrypted block. Throws on any bit flip/tampering. */
function decryptBlock(masterKey, baseNonceBuf, blockIndex, encBuf) {
  if (encBuf.length < TAG_SIZE) {
    const err = new Error(`Encrypted block ${blockIndex} is truncated.`);
    err.code = 'ECORRUPT';
    throw err;
  }
  const ct = encBuf.subarray(0, encBuf.length - TAG_SIZE);
  const tag = encBuf.subarray(encBuf.length - TAG_SIZE);
  const nonce = blockNonce(baseNonceBuf, blockIndex);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
    decipher.setAAD(Buffer.from(`ts-blk:${blockIndex}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    const err = new Error(`Authentication failed for block ${blockIndex}: data may be corrupted or tampered with.`);
    err.code = 'ECORRUPT';
    throw err;
  }
}

/**
 * Create a streaming chunked AES-256-GCM encryptor for uploading a file part.
 * Feed arbitrary Buffer chunks via push(buf), then call finish() to flush the last block.
 */
function createPartEncryptor(masterKey, blockSize = BLOCK_SIZE) {
  const baseNonce = crypto.randomBytes(12);
  let blockIndex = 0;
  let pending = [];
  let pendingLen = 0;

  const take = (n) => {
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const head = pending[0];
      const copyLen = Math.min(head.length, n - offset);
      head.copy(out, offset, 0, copyLen);
      offset += copyLen;
      if (copyLen === head.length) pending.shift();
      else pending[0] = head.subarray(copyLen);
    }
    pendingLen -= n;
    return out;
  };

  return {
    meta: { v: 2, nonce: baseNonce.toString('base64'), bs: blockSize },
    push(buf) {
      if (!buf || !buf.length) return [];
      pending.push(Buffer.from(buf));
      pendingLen += buf.length;
      const out = [];
      while (pendingLen >= blockSize) {
        out.push(encryptBlock(masterKey, baseNonce, blockIndex++, take(blockSize)));
      }
      return out;
    },
    finish() {
      const out = [];
      if (pendingLen > 0) {
        out.push(encryptBlock(masterKey, baseNonce, blockIndex++, take(pendingLen)));
      }
      return out;
    },
  };
}

/**
 * Given a desired plaintext byte range [plainStart, plainEnd] (inclusive) within an
 * encrypted part, return the exact block index range and ciphertext byte range needed.
 */
function mapPlainRangeToCipher(plainStart, plainEnd, blockSize = BLOCK_SIZE) {
  const stride = blockSize + TAG_SIZE;
  const firstBlock = Math.floor(plainStart / blockSize);
  const lastBlock = Math.floor(plainEnd / blockSize);
  return {
    firstBlock,
    lastBlock,
    cipherStart: firstBlock * stride,
    cipherEnd: (lastBlock + 1) * stride - 1, // clamp to actual encSize - 1 by caller
    stride,
    blockSize,
  };
}

/** Compute SHA-256 hex digest of a buffer. */
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

module.exports = {
  BLOCK_SIZE,
  TAG_SIZE,
  ENC_BLOCK_SIZE,
  deriveKey,
  keyId,
  createVault,
  wrapKey,
  openVault,
  blockNonce,
  encryptedSize,
  plaintextSize,
  encryptBlock,
  decryptBlock,
  createPartEncryptor,
  mapPlainRangeToCipher,
  sha256,
};
