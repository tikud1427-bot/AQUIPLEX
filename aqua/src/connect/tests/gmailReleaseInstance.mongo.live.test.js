/**
 * Gmail release (2026-12-01) — the single-instance guard against the REAL Mongo mirror writer lease
 * (core/mongoMirror.js), on a disposable local MongoDB only.
 *
 *   I1  this instance holds the writer lease → Gmail may run (declared single instance)
 *   I2  another HOST's instance holds a live lease → ANOTHER_INSTANCE_ACTIVE (connect/sync refused)
 *   I3  that lease expires (the other instance is gone) → this instance takes it over → allowed again
 *
 * Skipped unless MIRROR_DISPOSABLE_MONGO_URI names a LOCAL aqua_disposable_* database; this file
 * uses its own database next to it (aqua_disposable_gmailrel), refuses a non-empty one, drops it after.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.MIRROR_DISPOSABLE_MONGO_URI || '';
function target(uri) {
  if (!uri) return { skip: 'MIRROR_DISPOSABLE_MONGO_URI not set (no disposable local MongoDB)' };
  let u;
  try { u = new URL(uri); } catch { return { skip: 'MIRROR_DISPOSABLE_MONGO_URI is not a URL' }; }
  if (u.protocol !== 'mongodb:') return { skip: 'only mongodb:// (no +srv / remote clusters)' };
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return { skip: `refusing non-local host ${u.hostname}` };
  if (!/^aqua_disposable_[a-z0-9_]+$/.test(u.pathname.replace(/^\//, ''))) return { skip: 'database name must match aqua_disposable_*' };
  u.pathname = '/aqua_disposable_gmailrel';
  return { uri: u.toString() };
}
const T = target(BASE);

describe('Gmail release · single instance against the real mirror writer lease', { skip: T.skip ?? false }, () => {
  let mongoose, conn, col, mirror, R;
  const LOCK_ID = '.aqua-mirror-writer';

  before(async () => {
    mongoose = (await import('mongoose')).default;
    conn = await mongoose.createConnection(T.uri, { serverSelectionTimeoutMS: 3000 }).asPromise();
    if ((await conn.db.listCollections().toArray()).length) throw new Error('refusing: the disposable database is not empty');
    col = conn.db.collection('aqua_kv');
    process.env.AQUA_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'gmailrel-live-'));
    process.env.MONGO_URI = T.uri;
    delete process.env.AQUA_DISABLE_MONGO_MIRROR;
    delete process.env.RENDER;
    process.env.AQUA_MIRROR_ROLE = 'writer';
    process.env.AQUA_GMAIL_SINGLE_INSTANCE = '1';
    mirror = await import('../../core/mongoMirror.js');
    await mirror.hydrateFromMongo(fs.mkdtempSync(path.join(os.tmpdir(), 'gmailrel-hydrate-')));   // connects + claims the lease
    R = await import('../gmail/gmailRelease.js');
  });
  after(async () => {
    try { await conn?.db.dropDatabase(); } finally {
      mirror?.__resetForTests();
      for (const c of mongoose?.connections ?? []) await c.close().catch(() => {});
    }
  });

  test('I1 · this instance holds the writer lease: Gmail may run', async () => {
    await mirror.__heartbeatOnceForTests();
    const s = mirror.getMirrorStatus();
    assert.deepEqual([s.connected, s.role, s.leader], [true, 'writer', true], JSON.stringify({ verdict: s.verdict }));
    assert.equal(R.singleInstanceProblem(), null);
  });

  test('I2 · another host\'s instance holds a live lease: Gmail is refused here', async () => {
    const other = 'other-host-gmailrel:1:abcd';
    await col.updateOne({ _id: LOCK_ID }, { $set: { instanceId: other, leaseOf: other, ts: Date.now(), host: 'other-host-gmailrel' } }, { upsert: true });
    await mirror.__heartbeatOnceForTests();
    assert.equal(mirror.getMirrorStatus().leader, false);
    assert.equal(R.singleInstanceProblem()?.code, 'ANOTHER_INSTANCE_ACTIVE');
  });

  test('I3 · the other lease expires: this instance takes over and Gmail may run again', async () => {
    await col.updateOne({ _id: LOCK_ID }, { $set: { ts: Date.now() - mirror.__leaseTtlForTests() - 1_000 } });
    await mirror.__heartbeatOnceForTests();
    assert.equal(mirror.getMirrorStatus().leader, true);
    assert.equal(R.singleInstanceProblem(), null);
  });
});
