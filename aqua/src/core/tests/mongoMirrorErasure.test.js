/**
 * Gmail F1 (2026-11-28) — the mirror's erasure support, unit level (in-memory Mongo-shaped
 * fake with CAS + duplicate-key semantics, as in mongoMirrorRecoveryGuards.test.js).
 *
 *   E1  credit excuses exactly the erased bytes: the deletion lands with no preserved copy
 *   E2  the guard is unchanged for everything NOT credited (refuse / preserve as before)
 *   E3  credit is consumed only by a payload that actually shrank; E3b and never outlives it
 *   E4  durable excuse: with no credit (after a restart) the remote is measured through the
 *       registered erasure transform; an unexplained shrink is still refused
 *   E5  awaitMirrored: mirrored / blocked / not configured / standby
 *   E6  scrubMirrorCopies: small + chunked copies rewritten (metadata kept), unreadable and
 *       incomplete copies judged by what they may hold, live checked, superseded parts GC'd,
 *       parts newer than the live generation (a write in flight) never touched
 *   E7  a copy preserved LATER (CAS conflict) is scrubbed shortly after it is created
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AQUA_MIRROR_CHUNK_BYTES = '50000';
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
    put(doc) { docs.set(doc._id, { ...doc }); },
    get: id => docs.get(id),
    all: () => [...docs.values()],
  };
  return col;
}

const FILE = '.aqua-uko.json';
const GEN = 1_700_000_000_000_001;
const settle = async (rounds = 15) => { for (let i = 0; i < rounds; i++) { await mod.__settleForTests(); await new Promise(r => setTimeout(r, 5)); } };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-erasure-'));
/** A store: `secret` objects of owner A (the erasable kind) + `keep` objects of owner B. */
const store = ({ secret = 0, keep = 0, size = 1000 } = {}) => JSON.stringify({ __aqua: { schema: 1 }, data: { owners: {
  ...(secret ? { 'user:a': Object.fromEntries(Array.from({ length: secret }, (_, i) => [`ext_s_${i}`, { id: `ext_s_${i}`, body: `SECRET-${i}-${'s'.repeat(size)}` }])) } : {}),
  ...(keep ? { 'user:b': Object.fromEntries(Array.from({ length: keep }, (_, i) => [`k${i}`, { id: `k${i}`, body: `KEEP-${i}-${'k'.repeat(size)}` }])) } : {}),
} } });
/** The erasure transform the UKO store registers, reduced to "remove owner A's ext_s_ objects". */
const scrubber = {
  transform(text) {
    const p = JSON.parse(text);
    const a = p.data?.owners?.['user:a'];
    if (!a || !Object.keys(a).some(k => k.startsWith('ext_s_'))) return { changed: false };
    for (const k of Object.keys(a)) if (k.startsWith('ext_s_')) delete a[k];
    if (!Object.keys(a).length) delete p.data.owners['user:a'];
    return { changed: true, text: JSON.stringify(p) };
  },
  mentions: t => t.includes('"ext_s_'),
};

beforeEach(() => { mod.__resetForTests(); mod.__setRetryDelayForTests(1); });
afterEach(() => { delete process.env.AQUA_MIRROR_SHRINK_GUARD; });

async function bootWith(json) {
  const col = mongoLike();
  col.put({ _id: FILE, json, gen: GEN, updatedAt: Date.now() - 60_000, chunked: false, parts: 0, writer: 'w:1:a' });
  mod.__setCollectionForTests(col, { sync: 'pending' });
  const r = await mod.hydrateFromMongo(tmpDir());
  assert.equal(r.verified, true);
  return col;
}
const liveText = async col => { const d = col.get(FILE); return d.chunked ? col.all().filter(p => p.part && p.of === FILE && p.gen === d.gen).sort((a, b) => a.i - b.i).map(p => p.json).join('') : d.json; };

test('E1 · the credited erasure lands with no refusal and no preserved copy', async () => {
  const before = store({ secret: 200, keep: 5 });
  const col = await bootWith(before);
  const after = store({ keep: 5 });
  mod.creditIntentionalShrink(FILE, Buffer.byteLength(before) - Buffer.byteLength(after));
  mod.mirrorWrite(`/x/${FILE}`, after);
  await settle();
  const s = mod.getMirrorStatus();
  assert.deepEqual([s.shrinkGuard.refused, s.shrinkGuard.preserved], [0, 0]);
  assert.equal(await liveText(col), after);
  assert.equal(col.all().filter(d => d.conflict).length, 0);
});

test('E2 · everything NOT credited keeps the guard: unexplained loss is refused or preserved as before', async () => {
  const before = store({ secret: 50, keep: 150 });
  const credit = Buffer.byteLength(before) - Buffer.byteLength(store({ keep: 150 }));
  // (a) the credit covers owner A, yet the payload is near-empty: refused.
  let col = await bootWith(before);
  mod.creditIntentionalShrink(FILE, credit);
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 1 }));
  await settle();
  assert.equal(mod.getMirrorStatus().shrinkGuard.refused, 1);
  assert.equal(await liveText(col), before, 'the backup is untouched');
  // (b) a loss beyond the credit, but plausible: the previous generation is preserved first.
  mod.__resetForTests(); mod.__setRetryDelayForTests(1);
  col = await bootWith(before);
  mod.creditIntentionalShrink(FILE, credit);
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 60 }));
  await settle();
  assert.equal(mod.getMirrorStatus().shrinkGuard.preserved, 1);
});

test('E3 · credit is consumed only by a payload that actually shrank', async () => {
  const before = store({ secret: 200, keep: 5 });
  const col = await bootWith(before);
  const after = store({ keep: 5 });
  mod.creditIntentionalShrink(FILE, Buffer.byteLength(before) - Buffer.byteLength(after));
  mod.mirrorWrite(`/x/${FILE}`, store({ secret: 200, keep: 6 }));    // an older snapshot, written first
  await settle();
  mod.mirrorWrite(`/x/${FILE}`, after);                             // the one that reflects the removal
  await settle();
  assert.deepEqual([mod.getMirrorStatus().shrinkGuard.refused, mod.getMirrorStatus().shrinkGuard.preserved], [0, 0]);
  assert.equal(await liveText(col), after);
});

test('E3b · once the credited erasure has landed, a later unrelated shrink is guarded again', async () => {
  const before = store({ secret: 100, keep: 100 });
  const col = await bootWith(before);
  const after = store({ keep: 100 });
  mod.creditIntentionalShrink(FILE, Buffer.byteLength(before) - Buffer.byteLength(after));
  mod.mirrorWrite(`/x/${FILE}`, after);
  await settle();
  assert.equal(mod.getMirrorStatus().shrinkGuard.preserved, 0, 'the erasure itself is excused');
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 40 }));          // an unexplained 60 % loss afterwards
  await settle();
  assert.equal(mod.getMirrorStatus().shrinkGuard.preserved, 1, 'no leftover credit excuses it: preserved first');
  assert.ok(col.all().some(d => d.conflict && d.protected));
});

test('E4 · no credit (restart): the remote measured through the erasure transform excuses only erased bytes', async () => {
  const before = store({ secret: 200, keep: 5 });
  let col = await bootWith(before);
  mod.registerCopyScrubber(FILE, scrubber);
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 5 }));
  await settle();
  assert.deepEqual([mod.getMirrorStatus().shrinkGuard.refused, mod.getMirrorStatus().shrinkGuard.preserved], [0, 0]);
  assert.equal(await liveText(col), store({ keep: 5 }));
  // Without a transform that explains it, the same shrink is refused exactly as before.
  mod.__resetForTests(); mod.__setRetryDelayForTests(1);
  col = await bootWith(before);
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 5 }));
  await settle();
  assert.equal(mod.getMirrorStatus().shrinkGuard.refused, 1);
  // And a transform cannot excuse loss of what it does not cover.
  mod.__resetForTests(); mod.__setRetryDelayForTests(1);
  col = await bootWith(store({ secret: 20, keep: 200 }));
  mod.registerCopyScrubber(FILE, scrubber);
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 2 }));
  await settle();
  assert.equal(mod.getMirrorStatus().shrinkGuard.refused, 1);
});

test('E5 · awaitMirrored: mirrored, blocked, not configured, standby', async () => {
  assert.deepEqual(await mod.awaitMirrored(FILE), { ok: true, mirrored: false, reason: 'not-configured' });
  const col = await bootWith(store({ keep: 3 }));
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 4 }));
  const r = await mod.awaitMirrored(FILE, { timeoutMs: 2000 });
  assert.equal(r.ok, true); assert.equal(r.mirrored, true);
  assert.equal(await liveText(col), store({ keep: 4 }));
  mod.blockMirrorFile(`/x/${FILE}`, 'test-block');
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 5 }));
  assert.deepEqual(await mod.awaitMirrored(FILE, { timeoutMs: 500 }), { ok: false, mirrored: false, reason: 'blocked:test-block' });
  // A standby (another instance holds the writer lease) never confirms.
  mod.__resetForTests(); mod.__setRetryDelayForTests(50);
  mod.__setCollectionForTests(mongoLike(), { role: 'writer', leader: false });
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 1 }));
  assert.deepEqual(await mod.awaitMirrored(FILE, { timeoutMs: 200 }), { ok: false, mirrored: false, reason: 'standby' });
});

test('E6 · scrubMirrorCopies: rewrites, judges unreadable/incomplete copies, checks live, GC spares in-flight parts', async () => {
  const col = await bootWith(store({ keep: 3 }));
  const contaminated = store({ secret: 30, keep: 60 });           // > CHUNK_BYTES: rewritten chunked
  col.put({ _id: `conflict/${FILE}/shrink-9`, conflict: true, protected: true, reason: 'shrink', of: FILE, gen: 9, chunked: false, parts: 0, json: store({ secret: 2, keep: 2, size: 10 }), preservedAt: 1 });
  col.put({ _id: `conflict/${FILE}/local-x`, conflict: true, localRecovery: true, of: FILE, chunked: false, parts: 0, json: contaminated, preservedAt: 2 });
  col.put({ _id: `conflict/${FILE}/junk`, conflict: true, of: FILE, chunked: false, parts: 0, json: '{not json "ext_s_1"', preservedAt: 3 });
  col.put({ _id: `conflict/${FILE}/junk-clean`, conflict: true, of: FILE, chunked: false, parts: 0, json: '{not json at all', preservedAt: 4 });
  col.put({ _id: `conflict/${FILE}/torn`, conflict: true, of: FILE, chunked: true, parts: 3, gen: 7, preservedAt: 5 });
  col.put({ _id: `${FILE}::part7:0`, part: true, of: FILE, i: 0, gen: 7, json: '{"__aqua":1,"data":{"owners":{"user:a":{"ext_s_0"' });
  col.put({ _id: `conflict/${FILE}/torn-empty`, conflict: true, of: FILE, chunked: true, parts: 2, gen: 8, preservedAt: 6 });
  col.put({ _id: `${FILE}::part${GEN - 3}:0`, part: true, of: FILE, i: 0, gen: GEN - 3, json: 'old SECRET' });          // superseded, unreferenced
  col.put({ _id: `${FILE}::part${GEN + 99}:0`, part: true, of: FILE, i: 0, gen: GEN + 99, json: 'in flight' });       // newer than live: a write in progress

  const r = await mod.scrubMirrorCopies(FILE, scrubber);
  assert.equal(r.scrubbed, 2, JSON.stringify(r));
  assert.deepEqual(r.unscrubbable.map(u => u.id).sort(), [`conflict/${FILE}/junk`, `conflict/${FILE}/torn`]);
  assert.equal(r.live, 'clean');
  assert.equal(r.ok, false, 'unscrubbable copies keep the erasure incomplete');
  const shrink = col.get(`conflict/${FILE}/shrink-9`);
  assert.equal(shrink.protected, true); assert.equal(shrink.reason, 'shrink'); assert.equal(shrink.preservedGen, 9);
  assert.ok(!shrink.json.includes('SECRET') && shrink.json.includes('KEEP-1'));
  const local = col.get(`conflict/${FILE}/local-x`);
  assert.equal(local.chunked, true); assert.equal(local.partsOf, `conflict/${FILE}/local-x`);
  const localBody = col.all().filter(p => p.part && p.of === local._id && p.gen === local.gen).sort((a, b) => a.i - b.i).map(p => p.json).join('');
  assert.ok(!localBody.includes('SECRET') && localBody.includes('KEEP-59'), 'rewritten copy keeps every other object');
  assert.equal(col.get(`${FILE}::part${GEN - 3}:0`), undefined, 'superseded unreferenced part deleted');
  assert.ok(col.get(`${FILE}::part${GEN + 99}:0`), 'a part newer than the live generation is never touched');
  assert.ok(col.get(`${FILE}::part7:0`), 'parts of a referenced (torn) copy are kept for an operator');

  // Live still holding erased content is reported.
  col.put({ _id: FILE, json: store({ secret: 1, keep: 1 }), gen: GEN + 1, chunked: false, parts: 0 });
  assert.equal((await mod.scrubMirrorCopies(FILE, scrubber)).live, 'contains');
});

test('E7 · a copy preserved later (CAS conflict) is scrubbed shortly after it is created', async () => {
  const col = await bootWith(store({ keep: 3 }));
  mod.registerCopyScrubber(FILE, scrubber);
  // Another writer moves the live doc (an old instance with the erased content in memory).
  col.put({ ...col.get(FILE), gen: GEN + 5, json: store({ secret: 5, keep: 3 }), writer: 'old:1:z' });
  mod.mirrorWrite(`/x/${FILE}`, store({ keep: 4 }));
  await settle();
  const copy = col.all().find(d => d.conflict && d.of === FILE);
  assert.ok(copy, 'the foreign generation was preserved');
  assert.ok(copy.json.includes('SECRET'), 'precondition: it holds erased content');
  await new Promise(r => setTimeout(r, 2_400));
  await settle();
  assert.ok(!col.get(copy._id).json.includes('SECRET'), 'scrubbed by the debounced copy scrub');
  assert.ok(col.get(copy._id).json.includes('KEEP-2'));
});
