'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { computePartLimits, FREE_MAX_PART_BYTES, PREMIUM_MAX_PART_BYTES, TelegramEngine } = require('../src/telegram');
const tsCrypto = require('../src/crypto');

console.log('Testing >2 GB splitting & seamless Range reassembly...');

// 1. 4 GB file on free account MUST split into 3 parts, each <= 1900 MiB (< 2 GB)
const FOUR_GB = 4 * 1024 ** 3;
const freeSplits = computePartLimits(FOUR_GB, FREE_MAX_PART_BYTES);
assert.strictEqual(freeSplits.length, 3);
for (const s of freeSplits) assert.ok(s.size <= FREE_MAX_PART_BYTES && s.size > 0);
assert.strictEqual(freeSplits.reduce((a, b) => a + b.size, 0), FOUR_GB);

// 2. 4 GB file on Premium account splits into 2 parts (<= 3900 MiB each)
const premSplits = computePartLimits(FOUR_GB, PREMIUM_MAX_PART_BYTES);
assert.strictEqual(premSplits.length, 2);
for (const s of premSplits) assert.ok(s.size <= PREMIUM_MAX_PART_BYTES && s.size > 0);

// 3. Seamless multi-part Range reassembly WITH authenticated AES-256-GCM encryption!
(async () => {
  const masterKey = crypto.randomBytes(32);
  const fullData = crypto.randomBytes(300000); // 300 KB across 3 virtual parts (100 KB each)
  const rawParts = [fullData.subarray(0, 100000), fullData.subarray(100000, 200000), fullData.subarray(200000, 300000)];
  const blobs = new Map();
  const partMeta = [];

  for (let i = 0; i < rawParts.length; i++) {
    const enc = tsCrypto.createPartEncryptor(masterKey);
    const wire = Buffer.concat([...enc.push(rawParts[i]), ...enc.finish()]);
    const msgId = 1000 + i;
    blobs.set(msgId, wire);
    partMeta.push({ msgId, size: rawParts[i].length, wireSize: wire.length, enc: enc.meta });
  }

  // Mock TelegramEngine.readWireRange to read from in-memory encrypted blobs
  const mockEngine = Object.create(TelegramEngine.prototype);
  mockEngine.masterKey = masterKey;
  mockEngine.readWireRange = async function* (part, start, end) {
    yield blobs.get(part.msgId).subarray(start, end + 1);
  };

  // Read a range that crosses ALL 3 parts (offset 85000..215000)
  const chunks = [];
  for await (const b of mockEngine.readFileRange(partMeta, 85000, 215000)) {
    chunks.push(b);
  }
  const reconstructed = Buffer.concat(chunks);
  assert.ok(reconstructed.equals(fullData.subarray(85000, 215001)), 'Cross-part decrypted Range must match exact bytes!');

  // Read full file recombined
  const fullChunks = [];
  for await (const b of mockEngine.readFileRange(partMeta, 0, fullData.length - 1)) {
    fullChunks.push(b);
  }
  assert.ok(Buffer.concat(fullChunks).equals(fullData), 'Full recombined decrypted file must match!');

  console.log('PASS: test-split-stream.js (all assertions passed)');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
