'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ConfigStore } = require('../src/config-store');

console.log('Testing src/config-store.js...');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telestore-cfg-'));
try {
  // 1. Save & reload encrypted secrets (with GCM fallback so test is fast & cross-platform)
  const store1 = new ConfigStore(tmpDir, { useDpapi: false });
  const cfg1 = store1.load();
  assert.ok(cfg1.uiToken && cfg1.uiToken.length === 64, 'uiToken must be generated');
  store1.save({ apiId: '123456', apiHash: '0123456789abcdef0123456789abcdef', session: 'my-secret-tg-session' });

  // Verify raw file does NOT contain plaintext secrets
  const rawTxt = fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8');
  assert.ok(!rawTxt.includes('my-secret-tg-session'), 'Session must be encrypted on disk');
  assert.ok(!rawTxt.includes('0123456789abcdef0123456789abcdef'), 'apiHash must be encrypted on disk');

  const store2 = new ConfigStore(tmpDir, { useDpapi: false });
  const cfg2 = store2.load();
  assert.strictEqual(cfg2.session, 'my-secret-tg-session');
  assert.strictEqual(cfg2.apiHash, '0123456789abcdef0123456789abcdef');
  assert.strictEqual(cfg2.uiToken, cfg1.uiToken);

  // 2. Backup recovery when config.json is corrupted
  fs.writeFileSync(path.join(tmpDir, 'config.json'), '{broken json!!!');
  const store3 = new ConfigStore(tmpDir, { useDpapi: false });
  const cfg3 = store3.load();
  assert.strictEqual(cfg3.session, 'my-secret-tg-session', 'Must recover session from .bak');

  // 3. Undecryptable secret blob must be PRESERVED rather than wiped
  const rawObj = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json.bak'), 'utf8'));
  rawObj.sessionEnc = 'unknown-future-cipher:abcdef';
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(rawObj));
  const store4 = new ConfigStore(tmpDir, { useDpapi: false });
  store4.load();
  store4.save({ partSizeMB: 1800 });
  const afterRaw = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
  assert.strictEqual(afterRaw.sessionEnc, 'unknown-future-cipher:abcdef', 'Unreadable session blob must be preserved!');

  console.log('PASS: src/config-store.js (all assertions passed)');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
