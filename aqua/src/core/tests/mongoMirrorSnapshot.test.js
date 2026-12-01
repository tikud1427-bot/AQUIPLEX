/**
 * Phase 4E (2026-11-28) — file-snapshot mirror uploads (mirrorWriteFile) and streamed reads.
 *
 *   M1  a store with multi-byte characters straddling every part boundary round-trips exactly:
 *       a fresh hydration writes byte-identical text; streamMirroredFile chunks concatenate to it
 *   M2  the snapshot is taken at enqueue time: rewriting the file before the upload does not
 *       change what is uploaded for that write; coalesced snapshots are deleted; none remain
 *   M3  the shrink guard, awaitMirrored and the CAS apply to snapshot payloads as to strings
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

process.env.AQUA_MIRROR_CHUNK_BYTES = '1000';          // many parts; every boundary tested
const mod = await import('../mongoMirror.js');

function mongoLike() {
  const docs = new Map();
  const matches = (d, q) => Object.entries(q).every(([k, v]) => {
    if (v && typeof v === 'object' && '$exists' in v) return (d[k] !== undefined) === v.$exists;
    if (v && typeof v === 'object' && '$lt' in v) return d[k] < v.$lt;
    return d[k] === v;
  });
  const col = {
    find(q = {}) { return { toArray: async () => [...docs.values()].filter(d => matches(d, q)).map(d => ({ ...d })) }; },
    async findOne(q = {}) { const d = [...docs.values()].find(x => matches(x, q)); return d ? { ...d } : null; },
    async updateOne(filter, update, opts = {}) {
      const d = docs.get(filter._id);
      if (d && matches(d, filter)) { docs.set(filter._id, { ...d, ...update.$set }); return { matchedCount: 1 }; }
      if (!opts.upsert) return { matchedCount: 0 };
      if (d) { const e = new Error('E11000 duplicate key error'); e.code = 11000; throw e; }
      docs.set(filter._id, { _id: filter._id, ...update.$set }); return { upsertedCount: 1 };
    },
    async deleteMany(q = {}) { for (const [id, d] of docs) if (matches(d, q)) docs.delete(id); },
    get: id => docs.get(id),
    all: () => [...docs.values()],
  };
  return col;
}
const settle = async (rounds = 25) => { for (let i = 0; i < rounds; i++) { await mod.__settleForTests(); await new Promise(r => setTimeout(r, 5)); } };
const tmp = t => fs.mkdtempSync(path.join(os.tmpdir(), `mirror-snap-${t}-`));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
/** ~30 KB of JSON where 2-, 3- and 4-byte UTF-8 characters fall on every possible offset. */
function text(seed = 0) {
  const units = ['a', 'é', '中', '😀', '"', '\\'];
  let s = '';
  for (let i = 0; s.length < 30_000; i++) s += units[(i * 7 + seed) % units.length];
  return JSON.stringify({ __aqua: { schema: 1 }, data: { owners: { 'user:x': { k: { rawContent: s } } }, cache: {} } });
}

beforeEach(() => { mod.__resetForTests(); mod.__setRetryDelayForTests(1); });

test('M1 · multi-byte characters across every part boundary round-trip exactly (hydration + streamed read)', async () => {
  const col = mongoLike();
  mod.__setCollectionForTests(col);
  const dir = tmp('m1');
  const file = path.join(dir, '.aqua-uko.json');
  const body = text(3);
  fs.writeFileSync(file, body, 'utf8');
  mod.mirrorWriteFile(file);
  const r = await mod.awaitMirrored(file, { timeoutMs: 5000 });
  assert.equal(r.ok, true); assert.equal(r.mirrored, true);
  const live = col.get('.aqua-uko.json');
  assert.equal(live.chunked, true);
  assert.ok(live.parts > 30, `many parts (${live.parts})`);
  assert.equal(live.bytes, Buffer.byteLength(body, 'utf8'));
  for (const p of col.all().filter(d => d.part)) assert.ok(!/[\uD800-\uDBFF]$/.test(p.json) && !/^[\uDC00-\uDFFF]/.test(p.json), 'no part splits a surrogate pair');
  const chunks = [];
  const s = await mod.streamMirroredFile(file, c => chunks.push(c));
  assert.equal(s.ok, true);
  assert.equal(chunks.join(''), body, 'streamed parts concatenate to the file text');
  // fresh hydration
  mod.__resetForTests(); mod.__setRetryDelayForTests(1);
  mod.__setCollectionForTests(col, { sync: 'pending' });
  const fresh = tmp('m1-fresh');
  const h = await mod.hydrateFromMongo(fresh);
  assert.equal(h.verified, true);
  assert.equal(sha(fs.readFileSync(path.join(fresh, '.aqua-uko.json'))), sha(Buffer.from(body, 'utf8')), 'byte-identical after hydration');
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.includes('.mirror-')), [], 'the upload snapshot was deleted');
});

test('M2 · the snapshot is the file AT ENQUEUE TIME; coalesced snapshots are deleted; none remain', async () => {
  const col = mongoLike();
  mod.__setCollectionForTests(col);
  const dir = tmp('m2');
  const file = path.join(dir, '.aqua-uko.json');
  const bodies = [text(1), text(2), text(4)];
  for (const b of bodies) { fs.writeFileSync(`${file}.t`, b); fs.renameSync(`${file}.t`, file); mod.mirrorWriteFile(file); }
  fs.writeFileSync(file, 'NOT THE SNAPSHOT');                    // rewritten after the last enqueue
  await mod.awaitMirrored(file, { timeoutMs: 5000 });
  await settle();
  const chunks = [];
  await mod.streamMirroredFile(file, c => chunks.push(c));
  assert.equal(chunks.join(''), bodies[2], 'the newest enqueued generation, not the later rewrite');
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.includes('.mirror-')), [], 'no snapshot left behind');
});

test('M3 · the shrink guard and awaitMirrored apply to snapshot payloads', async () => {
  const col = mongoLike();
  col.get;   // seed a large verified backup
  const big = JSON.stringify({ __aqua: { schema: 1 }, data: { owners: { 'user:x': { k: { rawContent: 'x'.repeat(150_000) + text(5) } } }, cache: {} } });   // above the guard floor (64 KB)
  await col.updateOne({ _id: '.aqua-uko.json' }, { $set: { json: big, gen: 1_700_000_000_000_001, updatedAt: Date.now() - 60_000, chunked: false, parts: 0 } }, { upsert: true });
  mod.__setCollectionForTests(col, { sync: 'pending' });
  const dir = tmp('m3');
  assert.equal((await mod.hydrateFromMongo(dir)).verified, true);
  const file = path.join(dir, '.aqua-uko.json');
  fs.writeFileSync(file, JSON.stringify({ __aqua: { schema: 1 }, data: { owners: {}, cache: {} } }));
  mod.mirrorWriteFile(file);
  const r = await mod.awaitMirrored(file, { timeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /blocked:shrink-refused/);
  assert.equal(mod.getMirrorStatus().shrinkGuard.refused, 1);
  assert.equal(col.get('.aqua-uko.json').json, big, 'the backup is untouched');
});
