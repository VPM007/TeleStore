'use strict';
const assert = require('assert');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { ApiServer } = require('../src/api');
const { IndexStore } = require('../src/index-store');

console.log('Testing src/api.js security...');

function request({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telestore-api-'));
  const token = 'a'.repeat(64);
  const index = new IndexStore(path.join(tmpDir, 'index.json'));
  const mockState = {
    status: 'disconnected',
    index,
    snapshot: () => ({ status: 'disconnected', stats: index.stats() }),
    scheduleBackup: () => {},
  };
  const api = new ApiServer({ appState: mockState, publicDir: path.join(__dirname, '..', 'public'), token });
  const port = await api.listen(0);

  try {
    // 1. Health endpoint works & sets strict security headers
    const health = await request({ port, reqPath: '/api/health' });
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(health.headers['x-frame-options'], 'DENY');
    assert.ok(health.headers['content-security-policy'], 'CSP header must be present');

    // 2. Unauthenticated /api/list MUST return 401
    const unauth = await request({ port, reqPath: '/api/list?path=/' });
    assert.strictEqual(unauth.status, 401);

    // 3. DNS rebinding attack (evil Host header) MUST return 403
    const rebind = await request({ port, reqPath: '/api/health', headers: { Host: 'evil.example.com' } });
    assert.strictEqual(rebind.status, 403);

    // 4. Static path traversal blocked
    const trav = await request({ port, reqPath: '/../../package.json' });
    assert.strictEqual(trav.status, 404);

    // 5. Authenticated /api/list works
    const authed = await request({ port, reqPath: '/api/list?path=/', headers: { Authorization: `Bearer ${token}` } });
    assert.strictEqual(authed.status, 200);
    const parsed = JSON.parse(authed.body);
    assert.strictEqual(parsed.ok, true);
    assert.ok(Array.isArray(parsed.items));

    // 6. Authenticated mkdir works
    const mk = await request({
      port,
      method: 'POST',
      reqPath: '/api/mkdir',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/TestFolder' }),
    });
    assert.strictEqual(mk.status, 201);
    assert.ok(index.get('/TestFolder'));

    console.log('PASS: test-api-security.js (all assertions passed)');
  } finally {
    await api.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
