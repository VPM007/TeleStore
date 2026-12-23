'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { IndexStore, norm, mergeIndices } = require('../src/index-store');

console.log('Testing src/index-store.js...');

// 1. Path traversal normalization
assert.strictEqual(norm('/../../etc/passwd'), '/etc/passwd');
assert.strictEqual(norm('/Photos/../Videos//trip.mp4/'), '/Videos/trip.mp4');
assert.strictEqual(norm('\\\\Windows\\\\System32'), '/Windows/System32');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telestore-idx-'));
try {
  const idx = new IndexStore(path.join(tmpDir, 'index.json'));
  idx.mkdir('/Videos/2026');
  idx.putFile('/Videos/2026/vacation.mp4', { size: 4200000000, parts: [{ msgId: 10, size: 1992294400 }, { msgId: 11, size: 2207705600 }], encrypted: true });
  idx.putFile('/Photos/beach.jpg', { size: 2500000, parts: [{ msgId: 12, size: 2500000 }] });

  // Instant search & category
  assert.strictEqual(idx.search('vacat').length, 1);
  assert.strictEqual(idx.search('', { category: 'photos' }).length, 1);
  assert.strictEqual(idx.search('', { category: 'videos' }).length, 1);

  // Star toggle
  idx.toggleStar('/Photos/beach.jpg');
  assert.strictEqual(idx.search('', { starredOnly: true }).length, 1);

  // Move & orphan cleanup
  idx.move('/Photos/beach.jpg', '/Photos/summer.jpg');
  assert.strictEqual(idx.get('/Photos/beach.jpg'), null);
  assert.ok(idx.get('/Photos/summer.jpg'));

  const orphans = idx.remove('/Videos/2026');
  assert.strictEqual(orphans.length, 2, 'Deleting folder must return all child chunk refs as orphans');

  // Persist & reload
  idx.saveNow();
  const idx2 = new IndexStore(path.join(tmpDir, 'index.json'));
  assert.ok(idx2.load());
  assert.ok(idx2.get('/Photos/summer.jpg'));
  assert.strictEqual(idx2.stats().files, 1);

  // 3-way merge
  const base = { rev: 1, meta: {}, nodes: [{ path: '/', type: 'dir', mtime: 1 }, { path: '/a.txt', type: 'file', size: 10, mtime: 1 }] };
  const local = { rev: 2, meta: {}, nodes: [{ path: '/', type: 'dir', mtime: 1 }, { path: '/local.txt', type: 'file', size: 20, mtime: 5 }] };
  const remote = { rev: 2, meta: {}, nodes: [{ path: '/', type: 'dir', mtime: 1 }, { path: '/a.txt', type: 'file', size: 10, mtime: 1 }, { path: '/remote.txt', type: 'file', size: 30, mtime: 6 }] };
  const merged = mergeIndices(base, local, remote);
  const paths = new Set(merged.json.nodes.map((n) => n.path));
  assert.ok(paths.has('/local.txt'), 'Local addition preserved');
  assert.ok(paths.has('/remote.txt'), 'Remote addition preserved');
  assert.ok(!paths.has('/a.txt'), 'Local deletion respected');

  console.log('PASS: src/index-store.js (all assertions passed)');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
