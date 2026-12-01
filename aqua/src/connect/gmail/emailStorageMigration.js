/**
 * Gmail Phase 4H (2026-11-29, PROTOTYPE — off by default; nothing in the product calls it) —
 * migration of an EXISTING Gmail store into the encrypted storage of Phases 4F/4G:
 * resident `rawContent` → encrypted raw segments (`rawRef`); resident
 * `emailUnderstandingPrevious` → encrypted rollback segments (`previousRef`). Then every other
 * plaintext copy of what moved is rewritten or removed: local backups and recovery copies of the
 * store, stale temporary files, and the mirror's preserved copies and superseded chunk parts.
 *
 * STATE MACHINE (one journal record per owner × Gmail source, `.aqua-gmail-storage-migration.json`,
 * written atomically and confirmed in the mirror before the step it announces):
 *
 *   (none) ──intent durable──▶ MOVE ──store durable+verified──▶ SCRUB ──copies clean+verified──▶ COMPLETE
 *                               │ ▲                                 │ ▲
 *                               └─┘ batches (resumable)             └─┘ scrub passes (resumable)
 *
 *   MOVE, per batch of objects (under the owner lock):
 *     1. seal  — each object's resident text (sealRaw) and previous record (putPrevious) is
 *                encrypted into segments; the OBJECT IS NOT CHANGED; entries are pinned
 *     2. write — segments written atomically (local)
 *     3. confirm — every touched segment confirmed in the mirror (awaitMirrored)
 *     4. verify — every new entry DECRYPTED and its sha checked: from the local file, and from
 *                the mirror's copy read back
 *     5. swap  — only now: the object takes rawRef / previousRef and drops its plaintext; the
 *                removed bytes are credited to the mirror's shrink guard (an intentional shrink)
 *     The store on disk is untouched by MOVE (it is written at the commit, or by an unrelated
 *     save — any write then holds only references that are already durable).
 *   COMMIT: one store write → mirror confirmation → streaming verification of the local file and
 *     of the mirror's live doc (no object of the source holds plaintext; every reference is the
 *     one sealed) → journal SCRUB (durable).
 *   SCRUB: every plaintext copy of the source's text / previous records is rewritten as a STREAM
 *     (no whole copy in memory): an object's plaintext becomes the live object's reference when it
 *     is the same content (sha), and is removed otherwise (counted, reported). Local store copies
 *     (.bak, .corrupt-*, .v1.bak, local-recovery asides, …) are rewritten atomically; stale temp
 *     files of other processes are deleted; the mirror's preserved copies are rewritten and its
 *     superseded parts deleted. Then everything is scanned again; COMPLETE only when nothing of
 *     the source's plaintext remains anywhere (local + mirror). A copy that cannot be read
 *     (corrupt) but may hold it is reported and the migration stays at SCRUB — never passed.
 *
 *   A crash leaves: before COMMIT, the old store intact on disk and in the mirror (plus durable,
 *   unreferenced or referenced segments) → the next run (or checkStorageMigrations at boot)
 *   resumes; segments are re-sealed idempotently. After COMMIT, the new store durable → the
 *   scrub resumes. Neither version is ever discarded: plaintext is removed from the live store
 *   only once its encrypted form is confirmed and decrypted back, and from copies only after the
 *   live store's references are durable.
 *
 * Erasure wins: an erased owner/source is never sealed (sealRaw refuses), a pending migration of
 * an erased source is pruned, and segments sealed in the window are removed by the ledger
 * cleanup. What stays plaintext BY DESIGN: the active extraction records (quotes, items),
 * summaries, keywords and metadata — this migrates raw text and previous generations only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createDebouncedWriter, loadJsonFile, wrapStore, unwrapStore } from '../../core/atomicStore.js';
import { dataPath } from '../../core/dataDir.js';
import {
  awaitMirrored, streamMirroredFile, readMirroredFile, mirrorConfigured, creditIntentionalShrink,
  rewriteMirrorCopiesStreaming, scanMirrorCopiesStreaming,
} from '../../core/mongoMirror.js';
import { createObjectScanner, feedFile } from '../../core/jsonStoreScanner.js';
import { runWithDataClass } from '../../core/egressGuard.js';
import { dataClassOfSource } from '../../core/dataClass.js';
import * as ukoStore from '../../files/ukoStore.js';
import { withExternalOwnerLock } from '../../files/externalSources.js';
import { sourcePrefixes, assertSourceRef } from '../../files/externalIdentity.js';
import { listErasures } from '../../files/erasureLedger.js';
import * as raw from '../../files/rawSidecar.js';
import { isGmailUko } from './emailReextraction.js';

import {
  GMAIL_CLASS, MIGRATION_FILE, UKO_FILE, MigrationError, journal, keyOf, saveJournal, historyPush,
  covered, holdsPlain, targetsOf, verifyStore, scrubCopies, privacyScanTargets, sha,
} from './emailStorageShared.js';
export { MIGRATION_FILE, MigrationError };
export const DEFAULT_MIGRATION_BATCH = raw.SEG_MAX;    // one raw + one rollback segment per batch
const yieldTick = () => new Promise(r => setImmediate(r));

// ── test seams ────────────────────────────────────────────────────────────────
const failpoints = new Map();
/** TESTS ONLY — at step `name`: 'throw', 'exit' (process interruption), or a function (tamper, continue). */
export function __setMigrationFailpointForTests(name, action = 'throw') { if (action) failpoints.set(name, action); else failpoints.delete(name); }
let mirrorWaitMs = 15_000;
export function __setMigrationMirrorWaitForTests(ms) { mirrorWaitMs = ms; }
let profiler = null;
/** TESTS ONLY — called at every checkpoint (memory profiling). */
export function __setMigrationProfilerForTests(fn) { profiler = typeof fn === 'function' ? fn : null; }
const prof = (label, info) => { if (profiler) profiler(label, info); };
function failpoint(name) {
  const a = failpoints.get(name);
  if (!a) return;
  if (typeof a === 'function') { a(name); return; }
  if (a === 'exit') { process.stdout.write(`\n[failpoint] exit at ${name}\n`); process.exit(86); }
  throw new MigrationError('FAILPOINT', `failpoint ${name}`);
}

// ── helpers ───────────────────────────────────────────────────────────────────
function checkArgs(ownerId, sourceId) {
  if (typeof ownerId !== 'string' || !ownerId.startsWith('user:')) throw new MigrationError('BAD_REQUEST', 'an owner (user:<id>) is required');
  assertSourceRef(sourceId);
  if (dataClassOfSource(sourceId) !== GMAIL_CLASS) throw new MigrationError('BAD_REQUEST', 'not a Gmail source');
}
const sourceObjects = (ownerId, ukoPrefix) => ukoStore.listUKOsByPrefix(ownerId, ukoPrefix, { includeRestricted: true }).filter(isGmailUko);
const jsonBytes = v => Buffer.byteLength(JSON.stringify(v), 'utf8');
/** The source prefix of a stored Gmail object (from its provenance), '' when not a Gmail object. */
const ukoPrefixOf = u => { const sid = u?.provenance?.external?.sourceId; try { return typeof sid === 'string' ? sourcePrefixes(sid).ukoPrefix : ''; } catch { return ''; } };

function pruneErased(ownerId, ukoPrefix, rec, why) {
  if (rec) { journal.delete(keyOf(ownerId, ukoPrefix)); try { saveJournal(); } catch { /* retried at the next check */ } }
  // segments sealed in the window between the erasure's cleanup and now go with the ledger cleanup
  raw.cleanupErased();
  raw.flushSync();
  return raw.settleDeletes().then(() => ({ state: 'refused', code: 'SOURCE_ERASED', reason: why }));
}

// ── the migration ─────────────────────────────────────────────────────────────
/**
 * Migrate one owner's Gmail source. Requires the raw sidecar AND the rollback store to be on.
 * Resumable; repeatable (a COMPLETE source with nothing resident is a no-op).
 * @returns {Promise<{ state: 'complete'|'interrupted'|'refused'|'incomplete', code?, ... }>}
 */
export function migrateGmailStorage({ ownerId, sourceId, batchSize = DEFAULT_MIGRATION_BATCH } = {}) {
  checkArgs(ownerId, sourceId);
  const { ukoPrefix } = sourcePrefixes(sourceId);
  return runWithDataClass(GMAIL_CLASS, () => withExternalOwnerLock(ownerId, () => migrateLocked({ ownerId, ukoPrefix, batchSize })));
}

async function migrateLocked({ ownerId, ukoPrefix, batchSize }) {
  if (!raw.rawSidecarEnabled() || !raw.rollbackSidecarEnabled()) return { state: 'refused', code: 'STORAGE_DISABLED', reason: 'the raw sidecar and the rollback store must both be enabled' };
  const key = keyOf(ownerId, ukoPrefix);
  let rec = journal.get(key) ?? null;
  if (covered(ownerId, ukoPrefix)) return pruneErased(ownerId, ukoPrefix, rec, 'the source is erased');
  const t0 = Date.now();
  prof('start');
  const objects = sourceObjects(ownerId, ukoPrefix);
  const resident = objects.filter(holdsPlain);
  if (rec?.state === 'complete' && !resident.length) return { state: 'complete', already: true, objects: objects.length };

  // 1. INTENT (durable before anything moves). A record already at SCRUB keeps its phase:
  //    unless new plaintext arrived meanwhile (a sync), the store is already migrated.
  const prior = rec ? { ...rec } : null;
  const phase = rec?.state === 'migrating' && rec.phase === 'scrub' && !resident.length ? 'scrub' : 'move';
  rec = { ownerId, ukoPrefix, state: 'migrating', phase, startedAt: rec?.state === 'migrating' ? rec.startedAt : new Date().toISOString(), updatedAt: new Date().toISOString(),
    attempts: (rec?.attempts ?? 0) + 1, counts: rec?.counts ?? { objects: objects.length, raw: 0, previous: 0 }, history: rec?.history ?? [] };
  journal.set(key, rec);
  saveJournal();
  const intent = await awaitMirrored(MIGRATION_FILE, { timeoutMs: mirrorWaitMs });
  if (!intent.ok) {
    if (prior) journal.set(key, prior); else journal.delete(key);
    try { saveJournal(); } catch { /* the intent stays; resumable */ }
    return { state: 'refused', code: 'MIRROR_UNAVAILABLE', reason: intent.reason };
  }
  failpoint('afterIntent');
  prof('intent');

  // 2. MOVE in batches.
  const stats = { batches: 0, raw: 0, previous: 0, sealMs: 0, confirmMs: 0, verifyMs: 0, bytesMoved: 0 };
  if (rec.phase === 'move') {
    for (let i = 0; i < resident.length; i += batchSize) {
      if (covered(ownerId, ukoPrefix)) return pruneErased(ownerId, ukoPrefix, rec, 'erased during the migration');
      let r;
      try { r = await moveBatch(resident.slice(i, i + batchSize), stats); }
      catch (err) { r = { ok: false, code: err?.code ?? 'MOVE_FAILED', reason: String(err?.message ?? err).slice(0, 160) }; }
      if (!r.ok) {
        if (covered(ownerId, ukoPrefix)) return pruneErased(ownerId, ukoPrefix, rec, 'erased during the migration');
        historyPush(rec, { op: 'move', outcome: 'interrupted', reason: `${r.code}: ${r.reason}`.slice(0, 200) });
        try { saveJournal(); } catch { /* resumable */ }
        return { state: 'interrupted', code: r.code, reason: r.reason, phase: 'move', moved: stats };
      }
      stats.batches++;
      if (stats.batches === 1 && resident.length > batchSize) failpoint('afterFirstBatch');
      await yieldTick();
    }
    prof('moved', { raw: stats.raw, previous: stats.previous, batches: stats.batches });

    // 3. COMMIT: the store holding only references, durable and verified (local + mirror).
    try { failpoint('beforeStoreWrite'); await ukoStore.flushUKOStore(); }
    catch (err) { return interrupted(rec, 'commit', 'LOCAL_WRITE_FAILED', String(err?.message ?? err), stats); }
    failpoint('afterStoreWrite');
    const stored = failpoints.get('storeMirror') ? { ok: false, reason: 'failpoint' } : await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs });
    if (!stored.ok) return interrupted(rec, 'commit', 'MIRROR_NOT_CONFIRMED', stored.reason, stats);
    prof('stored');
    const expected = new Map(sourceObjects(ownerId, ukoPrefix).map(u => [u.id, { raw: u.rawRef?.sha ?? null, prev: u.previousRef?.sha ?? null }]));
    const check = (id, u) => {
      const want = expected.get(id);
      if (!want) return null;                                              // arrived after the plan (a sync): not ours to judge
      if (holdsPlain(u)) return `plaintext still in the stored object: ${id.slice(0, 12)}`;
      if ((u.rawRef?.sha ?? null) !== want.raw || (u.previousRef?.sha ?? null) !== want.prev) return `reference differs: ${id.slice(0, 12)}`;
      return true;
    };
    const local = await verifyStore(write => feedFile(fs, UKO_FILE, write), targetsOf(ownerId, ukoPrefix), expected, check);
    if (!local.ok) return interrupted(rec, 'commit', 'VERIFY_LOCAL_FAILED', local.problem, stats);
    let mirror = { ok: true, skipped: 'not-configured' };
    if (mirrorConfigured() && stored.mirrored) {
      mirror = await verifyStore(write => streamMirroredFile(UKO_FILE, write), targetsOf(ownerId, ukoPrefix), expected, check);
      if (!mirror.ok) return interrupted(rec, 'commit', 'VERIFY_MIRROR_FAILED', mirror.problem, stats);
    }
    prof('verified');
    rec.phase = 'scrub';
    rec.counts = { objects: expected.size, raw: [...expected.values()].filter(v => v.raw).length, previous: [...expected.values()].filter(v => v.prev).length };
    rec.updatedAt = new Date().toISOString();
    historyPush(rec, { op: 'commit', outcome: 'stored', raw: stats.raw, previous: stats.previous, batches: stats.batches });
    saveJournal();
    const committed = await awaitMirrored(MIGRATION_FILE, { timeoutMs: mirrorWaitMs });
    if (!committed.ok) return interrupted(rec, 'scrub', 'MIRROR_NOT_CONFIRMED', committed.reason, stats);
    failpoint('afterCommit');
  }

  // 4. SCRUB every other plaintext copy, then 5. VERIFY everywhere.
  if (covered(ownerId, ukoPrefix)) return pruneErased(ownerId, ukoPrefix, rec, 'erased during the migration');
  let scrub, scan;
  try {
    scrub = await scrubSource(ownerId, ukoPrefix);
    failpoint('afterScrub');
    prof('scrubbed');
    scan = await privacyScan(ownerId, ukoPrefix);
    prof('scanned');
  } catch (err) {
    return interrupted(rec, 'scrub', err?.code ?? 'SCRUB_FAILED', String(err?.message ?? err).slice(0, 160), stats);
  }
  rec.updatedAt = new Date().toISOString();
  if (!scrub.ok || !scan.ok) {
    historyPush(rec, { op: 'scrub', outcome: 'incomplete', reason: (scan.problems[0] ?? scrub.problems[0] ?? 'incomplete').slice(0, 200) });
    try { saveJournal(); } catch { /* resumable */ }
    return { state: 'incomplete', code: 'SCRUB_INCOMPLETE', phase: 'scrub', scrub, scan, moved: stats };
  }
  rec.state = 'complete';
  rec.phase = null;
  rec.completedAt = new Date().toISOString();
  historyPush(rec, { op: 'complete', outcome: 'complete', copies: scrub.mirror?.rewritten ?? 0, localCopies: scrub.local.rewritten });
  saveJournal();
  const done = await awaitMirrored(MIGRATION_FILE, { timeoutMs: mirrorWaitMs });
  prof('complete');
  return { state: done.ok ? 'complete' : 'complete-unconfirmed', objects: rec.counts.objects, counts: rec.counts, moved: stats, scrub, scan, ms: Date.now() - t0 };
}

function interrupted(rec, phase, code, reason, stats) {
  rec.updatedAt = new Date().toISOString();
  historyPush(rec, { op: phase, outcome: 'interrupted', reason: `${code}: ${reason}`.slice(0, 200) });
  try { saveJournal(); } catch { /* resumable */ }
  return { state: 'interrupted', code, reason, phase, moved: stats };
}

/** MOVE one batch: seal → write → confirm in the mirror → decrypt-verify (local + mirror) → swap. */
async function moveBatch(batch, stats) {
  const checks = [];
  const s0 = Date.now();
  try {
    for (const u of batch) {
      if (typeof u.rawContent === 'string') checks.push({ uko: u, kind: 'raw', ref: raw.sealRaw(u) });
      if (u.emailUnderstandingPrevious != null) checks.push({ uko: u, kind: 'prev', ref: raw.putPrevious(u, u.emailUnderstandingPrevious) });
    }
    raw.flushSync();
  } catch (err) {
    release(checks);
    return { ok: false, code: err?.code === 'RAW_UNAVAILABLE' ? 'SEAL_REFUSED' : 'SEAL_FAILED', reason: String(err?.message ?? err).slice(0, 160) };
  }
  stats.sealMs += Date.now() - s0;
  failpoint('afterSegmentsWritten');
  const segs = [...new Set(checks.map(c => c.ref.seg))];
  const c0 = Date.now();
  let mirrored = false;
  for (const seg of segs) {
    const m = failpoints.get('segmentMirror') ? { ok: false, reason: 'failpoint' } : await awaitMirrored(dataPath(seg), { timeoutMs: mirrorWaitMs });
    if (!m.ok) { release(checks); return { ok: false, code: 'SEGMENT_NOT_DURABLE', reason: `segment not confirmed in the mirror (${m.reason})` }; }
    mirrored = mirrored || m.mirrored === true;
  }
  stats.confirmMs += Date.now() - c0;
  failpoint('afterSegmentsMirrored');
  const v0 = Date.now();
  for (const seg of segs) {
    const mine = checks.filter(c => c.ref.seg === seg);
    let text;
    try { text = fs.readFileSync(dataPath(seg), 'utf8'); } catch { release(checks); return { ok: false, code: 'VERIFY_SEGMENT_FAILED', reason: 'segment file missing' }; }
    if (failpoints.get('corruptSegment')) text = text.replace(/"ct":"(.)/, (m0, ch) => `"ct":"${ch === 'A' ? 'B' : 'A'}`);
    const p = raw.verifyRefsInText(text, mine);
    if (p.length) { release(checks); return { ok: false, code: 'VERIFY_SEGMENT_FAILED', reason: `local: ${p[0]}` }; }
    if (mirrorConfigured() && mirrored) {
      const r = await readMirroredFile(dataPath(seg));
      const q = r.ok ? raw.verifyRefsInText(r.body, mine) : [`not readable (${r.reason})`];
      if (q.length) { release(checks); return { ok: false, code: 'VERIFY_SEGMENT_FAILED', reason: `mirror: ${q[0]}` }; }
    }
  }
  stats.verifyMs += Date.now() - v0;
  failpoint('beforeSwap');
  // Phase 4I (found live): an account purge takes no owner lock, so it can run while this batch
  // waited on the mirror above. Saving its objects now would put the purged objects back into the
  // store (and the mirror). Checked with NO await before the swap and the save below: the purge
  // records its ledger entry before it removes anything, so the batch either lands before the
  // erasure (which then removes it) or sees the erasure here and is abandoned unsaved.
  if (batch.some(u => covered(u.owner, ukoPrefixOf(u)))) { release(checks); return { ok: false, code: 'SOURCE_ERASED', reason: 'erased during the batch' }; }
  // SWAP — the encrypted forms are durable and decrypt back: the plaintext leaves the objects.
  let removed = 0;
  for (const c of checks) {
    const u = c.uko;
    if (c.kind === 'raw') {
      removed += jsonBytes(u.rawContent) - jsonBytes(c.ref) + 3;
      raw.adoptRaw(u, c.ref);
      stats.raw++;
    } else {
      removed += jsonBytes(u.emailUnderstandingPrevious) - jsonBytes(c.ref) + 8;
      raw.adoptRef(c.ref);
      raw.unpinRef(c.ref);
      u.previousRef = c.ref;
      delete u.emailUnderstandingPrevious;
      stats.previous++;
    }
  }
  if (removed > 0) creditIntentionalShrink(UKO_FILE, removed);
  stats.bytesMoved += Math.max(0, removed);
  if (batch.length) ukoStore.saveUKO(batch[batch.length - 1]);   // marks the owner changed (written at the commit)
  failpoint('afterSwap');
  return { ok: true };
}
function release(checks) {
  for (const c of checks) { if (c.kind === 'raw') raw.unpinRaw(c.uko, c.ref); else raw.unpinRef(c.ref); }
}

/** Scrub every copy of the store for one source; live references from the resident objects. */
const liveOf = objs => new Map(objs.map(u => [u.id, { rawRef: u.rawRef ?? null, previousRef: u.previousRef ?? null, euSha: u.emailUnderstanding != null ? sha(JSON.stringify(u.emailUnderstanding)) : null }]));
function scrubSource(ownerId, ukoPrefix) {
  const objs = sourceObjects(ownerId, ukoPrefix);
  const byId = new Map(objs.map(u => [u.id, u]));
  // older records in copies take the resident object's record — serialised on demand, none held
  const loadRecords = async () => id => { const u = byId.get(id); return u?.emailUnderstanding != null ? JSON.stringify(u.emailUnderstanding) : null; };
  return scrubCopies(targetsOf(ownerId, ukoPrefix), liveOf(objs), loadRecords, { stillLive: () => !covered(ownerId, ukoPrefix) });   // Phase 4J
}
/** Privacy scan of every local and mirror copy of the store for one source (shared implementation). */
export const privacyScan = (ownerId, ukoPrefix) => runWithDataClass(GMAIL_CLASS, () => privacyScanTargets(targetsOf(ownerId, ukoPrefix), liveOf(sourceObjects(ownerId, ukoPrefix))));

// ── boot / status ─────────────────────────────────────────────────────────────
/** Resume every migration left pending (MOVE or SCRUB); prune erased sources. Only when enabled. */
export async function checkStorageMigrations() {
  const out = [];
  if (!raw.rawSidecarEnabled() || !raw.rollbackSidecarEnabled()) return out;
  for (const rec of [...journal.values()]) {
    // an erased source keeps no migration record (it names the owner), complete or not
    if (covered(rec.ownerId, rec.ukoPrefix)) { out.push({ ownerKey: rec.ownerId, action: 'pruned', result: await pruneErased(rec.ownerId, rec.ukoPrefix, rec, 'the source is erased') }); continue; }
    if (rec.state === 'complete') continue;
    const r = await runWithDataClass(GMAIL_CLASS, () => withExternalOwnerLock(rec.ownerId, () => migrateLocked({ ownerId: rec.ownerId, ukoPrefix: rec.ukoPrefix, batchSize: DEFAULT_MIGRATION_BATCH })));
    out.push({ ownerKey: rec.ownerId, action: 'resumed', result: r });
  }
  return out;
}

/** Internal status for one source (no content). */
export function storageMigrationStatus({ ownerId, sourceId } = {}) {
  checkArgs(ownerId, sourceId);
  const rec = journal.get(keyOf(ownerId, sourcePrefixes(sourceId).ukoPrefix));
  return rec ? { state: rec.state, phase: rec.phase, counts: rec.counts, attempts: rec.attempts, history: rec.history } : { state: null, phase: null, counts: null, attempts: 0, history: [] };
}
