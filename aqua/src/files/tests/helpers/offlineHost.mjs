#!/usr/bin/env node
/**
 * TEST ONLY — an OFFLINE migration process (Gmail Phase 4H): boots like erasureHost.mjs (the fake
 * or a disposable live mirror, hydration of AQUA_DATA_DIR) but NEVER imports files/ukoStore.js —
 * exactly how scripts/gmail-storage-migrate.mjs runs before the API loads the store.
 *
 *   node offlineHost.mjs '<json list of ops>'
 * Ops: { op: 'migrateOffline', ownerUser? }   { op: 'offFailpoint', name, action }   { op: 'offWait', ms }
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fileBackedMongo } from './fileBackedMongo.mjs';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const imp = rel => import(pathToFileURL(path.join(src, rel)).href);
const LIVE = process.env.ERASURE_MONGO_URI || '';
let liveConn = null, liveCol = null;
if (LIVE) {
  const u = new URL(LIVE);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname) || !/^\/aqua_disposable_[a-z0-9_]+$/.test(u.pathname)) throw new Error('ERASURE_MONGO_URI must be a local aqua_disposable_* database');
  const mongoose = (await import('mongoose')).default;
  liveConn = await mongoose.createConnection(LIVE, { serverSelectionTimeoutMS: 5000 }).asPromise();
  liveCol = liveConn.db.collection('aqua_kv');
  if (process.env.ERASURE_IMPORT === '1' && fs.existsSync(process.env.ERASURE_FAKE_MONGO)) {
    const docs = Object.values(JSON.parse(fs.readFileSync(process.env.ERASURE_FAKE_MONGO, 'utf8')));
    await liveCol.deleteMany({});
    if (docs.length) await liveCol.insertMany(docs);
  }
  process.env.MONGO_URI = process.env.ERASURE_FAKE_DOWN === '1' ? `mongodb://127.0.0.1:1${u.pathname}` : LIVE;
  process.env.AQUA_MIRROR_ROLE = 'writer';
  delete process.env.AQUA_DISABLE_MONGO_MIRROR;
} else {
  process.env.MONGO_URI = '';
}
const mirror = await imp('core/mongoMirror.js');
if (!LIVE) mirror.__setCollectionForTests(fileBackedMongo(process.env.ERASURE_FAKE_MONGO, { down: process.env.ERASURE_FAKE_DOWN === '1' }), { sync: 'pending' });
mirror.__setRetryDelayForTests(5);
await imp('core/dataDir.js');                       // boot hydration, as at a deploy
const rawSidecar = await imp('files/rawSidecar.js');
if (process.env.ERASURE_SIDECAR_KEY) {
  const { createCredentialVault } = await imp('connect/credentialVault.js');
  const previousKeys = (process.env.ERASURE_SIDECAR_PREV_KEYS || '').split(',').filter(Boolean).map(h => Buffer.from(h, 'hex'));
  rawSidecar.enableRawSidecar({ vault: createCredentialVault({ key: Buffer.from(process.env.ERASURE_SIDECAR_KEY, 'hex'), previousKeys }), rollback: process.env.ERASURE_ROLLBACK_STORE === '1' });
}
const off = await imp('connect/gmail/emailStorageMigrationOffline.js');
const U = u => (process.env.ERASURE_USER_SUFFIX ? `${u}-${process.env.ERASURE_USER_SUFFIX}` : u);
const settle = async () => { for (let i = 0; i < 40; i++) { await mirror.__settleForTests(); await new Promise(r => setTimeout(r, 5)); } };

async function runOp(o) {
  if (o.op === 'migrateOffline') { const r = await off.migrateStoreOffline({ ...(o.ownerUser ? { ownerId: `user:${U(o.ownerUser)}` } : {}), ...(o.batchSize ? { batchSize: o.batchSize } : {}) }); await settle(); return r; }
  if (o.op === 'offFailpoint') { off.__setOfflineFailpointForTests(o.name, o.action ?? 'throw'); return {}; }
  if (o.op === 'offWait') { off.__setOfflineMirrorWaitForTests(o.ms); return {}; }
  throw new Error(`unknown op ${o.op}`);
}
const out = [];
for (const o of JSON.parse(process.argv[2] ?? '[]')) {
  try { out.push({ op: o.op, ...(await runOp(o)) }); }
  catch (err) { out.push({ op: o.op, error: String(err?.stack ?? err).slice(0, 600) }); }
}
await settle();
if (LIVE) {
  await mirror.drainMirror(8_000);
  if (process.env.ERASURE_NO_DUMP !== '1') {
    const docs = await liveCol.find({}).toArray();
    fs.writeFileSync(process.env.ERASURE_FAKE_MONGO, JSON.stringify(Object.fromEntries(docs.map(d => [d._id, d]))));
  }
  await liveConn.close();
  await (await import('mongoose')).default.disconnect();
}
process.stdout.write(`\n${JSON.stringify(out)}\n`);
process.exit(0);
