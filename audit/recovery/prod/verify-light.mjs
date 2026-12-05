#!/usr/bin/env node
/**
 * Lightweight READ-ONLY production verification after the restore (2026-11-24).
 *   node --env-file=.env audit/recovery/prod/verify-light.mjs <fresh backup aqua_kv.bson> <restore-plan.json>
 * Reads: metadata + server-side $bsonSize of every doc (no bodies), the two restored
 * records, the two pre-recovery copies. Writes nothing. Prints counts, ids, hashes only.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { MongoClient } = require('mongodb');
const { deserialize } = require('bson');

const [backupFile, planFile] = process.argv.slice(2);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));

// Fresh backup: per document, its exact BSON size and metadata.
const buf = fs.readFileSync(backupFile);
const before = new Map();
for (let off = 0; off < buf.length;) {
  const len = buf.readInt32LE(off);
  const d = deserialize(buf.subarray(off, off + len), { promoteLongs: true });
  before.set(String(d._id), { size: len, gen: d.gen ?? null, updatedAt: d.updatedAt ?? null, ts: d.ts ?? null, liveSha: typeof d.json === 'string' ? sha(d.json) : null });
  off += len;
}

const client = new MongoClient(process.env.MONGO_URI, { readPreference: 'primary', serverSelectionTimeoutMS: 15_000, socketTimeoutMS: 60_000 });
await client.connect();
const problems = [];
try {
  const col = client.db().collection('aqua_kv');
  const meta = await col.aggregate([{ $project: { _id: 1, gen: 1, updatedAt: 1, ts: 1, size: { $bsonSize: '$$ROOT' } } }], { maxTimeMS: 60_000 }).toArray();
  const now = new Map(meta.map(m => [String(m._id), m]));
  const restored = new Set(plan.files.map(f => f.store));

  // 1. The 137 other records: identical gen, timestamps, exact size.
  let same = 0;
  const changed = [];
  for (const [id, b] of before) {
    if (restored.has(id)) continue;
    const n = now.get(id);
    if (!n) { changed.push(`${id}: MISSING`); continue; }
    const diffs = [];
    if ((n.gen ?? null) !== b.gen) diffs.push('gen');
    if ((n.updatedAt ?? null) !== b.updatedAt) diffs.push('updatedAt');
    if ((n.ts ?? null) !== b.ts) diffs.push('ts');
    if (n.size !== b.size) diffs.push(`size ${b.size}→${n.size}`);
    if (diffs.length) changed.push(`${id}: ${diffs.join(', ')}`); else same++;
  }
  const added = [...now.keys()].filter(id => !before.has(id));
  console.log(`OTHER RECORDS: ${same} of ${before.size - restored.size} unchanged (gen, updatedAt, ts, exact BSON size)`);
  if (changed.length) { console.log(`  CHANGED: ${JSON.stringify(changed)}`); problems.push('other records changed'); }
  console.log(`  documents: backup ${before.size}, now ${now.size}; added since backup: ${JSON.stringify(added)}`);
  const unexpectedAdds = added.filter(id => !/^conflict\/\.aqua-(history|mind)\.json\/pre-recovery-/.test(id));
  if (unexpectedAdds.length) problems.push(`unexpected new records ${JSON.stringify(unexpectedAdds)}`);

  // 2. Restored records: content and counts.
  for (const f of plan.files) {
    const d = await col.findOne({ _id: f.store }, { maxTimeMS: 60_000 });
    const ok = typeof d?.json === 'string' && sha(d.json) === f.sha256;
    if (!ok) problems.push(`${f.store} differs from the approved payload`);
    const data = JSON.parse(d.json).data;
    if (f.store === '.aqua-history.json') {
      const convs = Object.values(data);
      console.log(`HISTORY ${ok ? 'equals' : 'DIFFERS from'} the approved payload — gen ${d.gen}, writer ${String(d.writer).split(':')[0]}`);
      console.log(`  ${convs.length} conversations, ${convs.reduce((s, c) => s + c.messages.length, 0)} messages, ${new Set(convs.map(c => c.meta?.userId).filter(Boolean)).size} owners, ${convs.filter(c => c.meta?.kind === 'understanding_intro').length} intro-completed`);
    } else {
      const minds = Object.values(data);
      const n = b => minds.reduce((s, m) => s + Object.keys(m?.[b] ?? {}).length, 0);
      console.log(`MIND ${ok ? 'equals' : 'DIFFERS from'} the approved payload — gen ${d.gen}, writer ${String(d.writer).split(':')[0]}`);
      console.log(`  ${minds.length} minds (${Object.keys(data).filter(k => k.startsWith('user:')).length} user), beliefs ${n('beliefs')}, goals ${n('goals')}, facts ${n('facts')}, episodes ${n('episodes')}, files ${n('files')}`);
    }
  }

  // 3. Pre-recovery copies: exist, protected, original content.
  for (const f of plan.files) {
    const copies = await col.find({ _id: new RegExp(`^conflict/${f.store.replace(/\./g, '\\.')}/pre-recovery-`) }, { maxTimeMS: 60_000 }).toArray();
    if (copies.length !== 1) problems.push(`${f.store}: ${copies.length} pre-recovery copies`);
    for (const c of copies) {
      const match = sha(c.json ?? '') === f.expectedLiveSha256;
      if (!match) problems.push(`${c._id} does not match the original`);
      console.log(`UNDO COPY ${c._id}: protected=${c.protected === true} localRecovery=${c.localRecovery === true} originalGen=${c.gen} (expected ${f.expectedGen}) bytes=${c.bytes} sha256 ${match ? 'MATCHES' : 'DOES NOT MATCH'} the original ${f.expectedLiveSha256.slice(0, 16)}…`);
      if (c.gen !== f.expectedGen || c.protected !== true || c.localRecovery !== true) problems.push(`${c._id}: flags/gen`);
    }
  }

  // 4. Writer lease: still idle (service suspended).
  const lock = await col.findOne({ _id: '.aqua-mirror-writer' });
  const age = Math.round((Date.now() - Number(lock?.ts ?? 0)) / 1000);
  console.log(`WRITER LEASE: last stamped ${new Date(Number(lock?.ts ?? 0)).toISOString()} (${age}s ago) — ${age > 120 ? 'no live writer' : 'LIVE WRITER'}`);
  if (age <= 120) problems.push('a writer is live');
} finally {
  await client.close();
}
console.log(problems.length ? `\nRESULT: ${problems.length} PROBLEM(S): ${JSON.stringify(problems)}` : '\nRESULT: all checks passed');
process.exitCode = problems.length ? 1 : 0;
