#!/usr/bin/env node
/**
 * AQUIPLEX production recovery operations (2026-11-24). The ONLY tool in
 * audit/recovery that connects to MongoDB. Connection string: MONGO_URI from the
 * environment — never printed, never written, never passed on the command line.
 *
 *   status                                   read-only: writer lease + live history/Mind metadata
 *   backup  --out <dir>                      read-only: full aqua_kv as mongodump-format BSON (raw docs,
 *                                            byte-exact) + user _id list; verified count + sha256
 *   apply   --plan <plan.json> --confirm <8 hex>   the restore (see below)
 *   verify  --plan <plan.json>               read-only: live docs equal the plan's payloads
 *   rollback --plan <plan.json> --confirm <8 hex>  writes the pre-recovery copies back (CAS)
 *
 * apply, per store in the plan (history, then Mind), stops at the FIRST failed check, before any write:
 *   1. writer lease: no live lease (ts 0 or older than 120 s) — the service must be suspended
 *   2. live doc gen === plan.expectedGen (nothing changed since the backup the plan was built from)
 *   3. live doc is a single document (not chunked)
 *   then:  insert  conflict/<file>/pre-recovery-<ISO>   (copy of the live doc; localRecovery+protected:
 *          never pruned) → read back, sha256 must equal the live body
 *          updateOne({_id:file, gen:expectedGen}, $set recovered body + new gen) → matchedCount must be 1
 *          read back → sha256 must equal the plan's payload
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { MongoClient } = require('mongodb');
const { deserialize } = require('bson');

const COLLECTION = 'aqua_kv';
const LOCK_ID = '.aqua-mirror-writer';
const LEASE_IDLE_MS = 120_000;
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const iso = ms => (ms ? new Date(Number(ms)).toISOString() : null);
const hostOf = id => (id ? String(id).split(':')[0] : null);
const argv = process.argv.slice(2);
const cmd = argv[0];
const arg = n => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const die = (msg, code = 1) => { console.error(`ABORT: ${msg}`); process.exit(code); };

const uri = process.env.MONGO_URI;
if (!uri) die('MONGO_URI is not set in the environment', 2);

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000, readPreference: 'primary', retryWrites: false });

function lockState(lock, now = Date.now()) {
  const ts = Number(lock?.ts ?? 0);
  return { host: hostOf(lock?.instanceId), ts: iso(ts), ageS: ts ? Math.round((now - ts) / 1000) : null, live: ts > 0 && now - ts < LEASE_IDLE_MS };
}
const metaOf = d => (d ? { gen: d.gen ?? null, updatedAt: iso(d.updatedAt), writerHost: hostOf(d.writer), chunked: !!d.chunked,
  bytes: typeof d.json === 'string' ? Buffer.byteLength(d.json) : (d.bytes ?? null), sha256: typeof d.json === 'string' ? sha(d.json) : null } : null);

function loadPlan() {
  const p = arg('--plan');
  if (!p) die('--plan is required', 2);
  const raw = fs.readFileSync(p);
  const plan = JSON.parse(raw);
  plan.__sha = sha(raw);
  plan.__dir = path.dirname(path.resolve(p));
  for (const f of plan.files) {
    f.body = fs.readFileSync(path.resolve(plan.__dir, f.payload), 'utf8');
    if (sha(f.body) !== f.sha256) die(`${f.store}: payload file does not match the plan's sha256`);
    JSON.parse(f.body);   // must parse
  }
  return plan;
}
function requireConfirm(plan) {
  const c = arg('--confirm');
  if (c !== plan.__sha.slice(0, 8)) die(`--confirm must be the first 8 hex of the plan's sha256 (${plan.__sha.slice(0, 8)})`, 2);
}

await client.connect();
try {
  const db = client.db();
  const col = db.collection(COLLECTION);

  if (cmd === 'status') {
    const now = Date.now();
    console.log(JSON.stringify({
      readAt: iso(now), docs: await col.countDocuments({}),
      lease: lockState(await col.findOne({ _id: LOCK_ID }), now),
      history: metaOf(await col.findOne({ _id: '.aqua-history.json' })),
      mind: metaOf(await col.findOne({ _id: '.aqua-mind.json' })),
      preRecoveryCopies: (await col.find({ _id: /^conflict\/.*\/pre-recovery-/ }, { projection: { _id: 1 } }).toArray()).map(d => d._id),
    }, null, 2));
  } else if (cmd === 'backup') {
    const out = arg('--out');
    if (!out) die('--out <dir> is required', 2);
    if (fs.existsSync(out) && fs.readdirSync(out).length) die(`${out} is not empty — refusing to overwrite a backup`);
    fs.mkdirSync(path.join(out, 'aqua'), { recursive: true });
    const readAt = Date.now();
    const expected = await col.countDocuments({});
    const raws = await col.find({}, { raw: true, sort: { _id: 1 } }).toArray();
    const buf = Buffer.concat(raws.map(r => Buffer.from(r)));
    const file = path.join(out, 'aqua', 'aqua_kv.bson');
    fs.writeFileSync(file, buf, { flag: 'wx' });
    // Verify: re-read from disk, every document parses, count matches.
    const back = fs.readFileSync(file);
    let n = 0;
    for (let off = 0; off < back.length; n++) { const len = back.readInt32LE(off); deserialize(back.subarray(off, off + len)); off += len; }
    if (n !== raws.length || n !== expected) die(`backup verification failed: wrote ${n}, read ${raws.length}, server count ${expected}`);
    const users = (await db.collection('users').find({}, { projection: { _id: 1 } }).toArray()).map(u => String(u._id));
    fs.writeFileSync(path.join(out, 'users-ids.json'), JSON.stringify(users), { flag: 'wx' });
    const manifest = { readAt: iso(readAt), collection: COLLECTION, documents: n, bytes: back.length, sha256: sha(back), users: users.length,
      lease: lockState(await col.findOne({ _id: LOCK_ID })) };
    fs.writeFileSync(path.join(out, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
    console.log(JSON.stringify(manifest, null, 2));
  } else if (cmd === 'verify') {
    const plan = loadPlan();
    let ok = true;
    for (const f of plan.files) {
      const live = await col.findOne({ _id: f.store });
      const m = metaOf(live);
      const match = m?.sha256 === f.sha256;
      ok &&= match;
      console.log(`${f.store}: live gen ${m?.gen} writer=${m?.writerHost} bytes=${m?.bytes} ${match ? 'EQUALS the recovered payload' : 'DIFFERS from the recovered payload'}`);
    }
    process.exitCode = ok ? 0 : 3;
  } else if (cmd === 'apply' || cmd === 'rollback') {
    const plan = loadPlan();
    requireConfirm(plan);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // Pre-flight for ALL files before the first write.
    const lease = lockState(await col.findOne({ _id: LOCK_ID }));
    if (lease.live) die(`a writer holds the lease (host ${lease.host}, ${lease.ageS}s ago) — suspend the service first`);
    const lives = {};
    for (const f of plan.files) {
      const live = await col.findOne({ _id: f.store });
      if (!live) die(`${f.store}: no live doc`);
      if (live.chunked) die(`${f.store}: live doc is chunked — not handled by this script`);
      if (cmd === 'apply' && live.gen !== f.expectedGen) die(`${f.store}: live gen ${live.gen} != plan ${f.expectedGen} — production changed since the backup; rebuild the plan`);
      lives[f.store] = live;
    }
    for (const [i, f] of plan.files.entries()) {
      const live = lives[f.store];
      const again = lockState(await col.findOne({ _id: LOCK_ID }));
      if (again.live) die(`a writer took the lease before ${f.store} — stopped (earlier files: see output above)`);
      let body;
      if (cmd === 'apply') {
        body = f.body;
        const keepId = `conflict/${f.store}/pre-recovery-${stamp}`;
        await col.insertOne({ _id: keepId, conflict: true, localRecovery: true, protected: true, reason: 'pre-recovery', of: f.store,
          gen: live.gen ?? null, chunked: false, parts: 0, json: live.json, bytes: Buffer.byteLength(live.json),
          writer: live.writer ?? null, updatedAt: live.updatedAt ?? null, preservedAt: Date.now(), preservedBy: 'recovery-2026-11-24' });
        const kept = await col.findOne({ _id: keepId });
        if (sha(kept?.json ?? '') !== sha(live.json)) die(`${f.store}: preserved copy did not read back identical — stopped before writing`);
        console.log(`${f.store}: current generation preserved as ${keepId}`);
      } else {
        const keep = await col.find({ _id: new RegExp(`^conflict/${f.store.replace(/\./g, '\\.')}/pre-recovery-`) }).sort({ preservedAt: -1 }).limit(1).next();
        if (!keep) die(`${f.store}: no pre-recovery copy to roll back to`);
        body = keep.json;
        console.log(`${f.store}: rolling back to ${keep._id}`);
      }
      const gen = Date.now() * 1000 + 900 + i;
      const r = await col.updateOne({ _id: f.store, gen: live.gen },
        { $set: { json: body, bytes: Buffer.byteLength(body), chunked: false, parts: 0, gen, updatedAt: Date.now(), writer: `recovery-${stamp}:0:${cmd}` } });
      if (r.matchedCount !== 1) die(`${f.store}: compare-and-swap matched ${r.matchedCount} — someone wrote it meanwhile; nothing overwritten`);
      const back = await col.findOne({ _id: f.store });
      if (sha(back.json) !== sha(body)) die(`${f.store}: read-back differs after write`);
      console.log(`${f.store}: ${cmd === 'apply' ? 'recovered data written' : 'rolled back'} — gen ${gen}, ${Buffer.byteLength(body)} bytes, sha256 ${sha(body).slice(0, 16)}… verified by read-back`);
    }
  } else {
    die('command: status | backup | verify | apply | rollback', 2);
  }
} finally {
  await client.close();
}
