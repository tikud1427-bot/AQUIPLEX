#!/usr/bin/env node
/**
 * Build the restore plan (offline): node audit/recovery/prod/make-plan.mjs <work dir>
 * Reads <work>/source/aqua_kv.bson (the backup the recovery was generated from) for the
 * live generation of each target store, and the recovered payloads' sha256.
 * Writes <work>/restore-plan.json. Exactly two targets: history and Mind — nothing else.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { deserialize } = require('bson');

const work = path.resolve(process.argv[2] ?? '');
const src = path.join(work, 'source', 'aqua_kv.bson');
const buf = fs.readFileSync(src);
const live = {};
for (let off = 0; off < buf.length;) {
  const len = buf.readInt32LE(off);
  const d = deserialize(buf.subarray(off, off + len), { promoteLongs: true });
  if (d._id === '.aqua-history.json' || d._id === '.aqua-mind.json') live[d._id] = d;
  off += len;
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const files = [['.aqua-history.json', 'history.recovered.json'], ['.aqua-mind.json', 'mind.recovered.json']].map(([store, payload]) => {
  const body = fs.readFileSync(path.join(work, payload));
  if (!live[store]) throw new Error(`${store} not in the backup`);
  return { store, payload, sha256: sha(body), bytes: body.length, expectedGen: live[store].gen,
    expectedLiveSha256: typeof live[store].json === 'string' ? sha(live[store].json) : null };
});
const plan = { createdAt: new Date().toISOString(), backupSha256: sha(buf), files };
fs.writeFileSync(path.join(work, 'restore-plan.json'), JSON.stringify(plan, null, 2));
const planSha = sha(fs.readFileSync(path.join(work, 'restore-plan.json')));
console.log(JSON.stringify({ plan: path.join(work, 'restore-plan.json'), confirm: planSha.slice(0, 8), files: files.map(f => ({ store: f.store, bytes: f.bytes, expectedGen: f.expectedGen })) }, null, 2));
