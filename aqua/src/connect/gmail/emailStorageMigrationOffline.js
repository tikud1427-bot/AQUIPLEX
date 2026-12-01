/**
 * Gmail Phase 4H (2026-11-29, PROTOTYPE — off by default) — OFFLINE migration of an existing store,
 * for stores the API process cannot hold: it runs BEFORE the API loads the store (the API stopped;
 * scripts/gmail-storage-migrate.mjs) and never imports files/ukoStore.js. The store is streamed
 * FILE → FILE: neither the old nor the new generation is ever held whole.
 *
 * Same journal, same guarantees, same scrub and privacy scan as the in-process path
 * (emailStorageShared.js); the state machine per Gmail source is identical:
 *   (none) ─intent durable─▶ MOVE ─new store durable + verified─▶ SCRUB ─clean everywhere─▶ COMPLETE
 *
 *   PRE-PASS   stream the store once: every reference objects already hold (so a segment this pass
 *              appends to never loses a live entry), and the Gmail sources still holding plaintext.
 *   INTENT     journal records for those sources, written and confirmed in the mirror.
 *   MOVE       stream the store again into a temp file. Each batch of objects holding plaintext is
 *              sealed (raw text → raw segment, previous record → rollback segment), the segments
 *              written, CONFIRMED in the mirror and DECRYPTED back (local file + mirror copy) BEFORE
 *              the batch's objects are written into the temp file with references instead of plaintext.
 *              Every other byte is copied unchanged. The live store is not touched by MOVE.
 *   COMMIT     temp fsync'd → atomic rename over the store (the removed bytes credited to the shrink
 *              guard) → mirror upload confirmed → streaming verification of the local file and of the
 *              mirror's live doc → journal SCRUB (durable).
 *   SCRUB      as in-process: local copies, stale temp files, mirror copies + superseded parts;
 *              privacy scan; COMPLETE only when clean everywhere.
 *
 *   A crash before the rename leaves the old store (and durable segments, re-sealed idempotently
 *   on the next run); a stale temp file holds only references and is deleted by the next scrub.
 *   After the rename the new store is local; the next run re-verifies and re-uploads it.
 *
 * Concurrency: it must not run while an API instance uses the same data dir. The mirror's writer
 * lease already refuses a second writer for Mongo (awaitMirrored fails as a standby → refused).
 */
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { awaitMirrored, streamMirroredFile, readMirroredFile, mirrorConfigured, creditIntentionalShrink, mirrorWriteFile } from '../../core/mongoMirror.js';
import { createObjectScanner, feedFile } from '../../core/jsonStoreScanner.js';
import { dataPath } from '../../core/dataDir.js';
import { sourcePrefixes } from '../../files/externalIdentity.js';
import * as raw from '../../files/rawSidecar.js';
import {
  GMAIL_CLASS, MIGRATION_FILE, UKO_FILE, journal, keyOf, saveJournal, historyPush, covered, holdsPlain,
  verifyStore, scrubCopies, privacyScanTargets, sha,
} from './emailStorageShared.js';

export const DEFAULT_OFFLINE_BATCH = raw.SEG_MAX;
const failpoints = new Map();
/** TESTS ONLY — 'throw', 'exit' or a function at step `name`. */
export function __setOfflineFailpointForTests(name, action = 'throw') { if (action) failpoints.set(name, action); else failpoints.delete(name); }
let mirrorWaitMs = 60_000;
export function __setOfflineMirrorWaitForTests(ms) { mirrorWaitMs = ms; }
let profiler = null;
export function __setOfflineProfilerForTests(fn) { profiler = typeof fn === 'function' ? fn : null; }
const prof = (label, info) => { if (profiler) profiler(label, info); };
function failpoint(name) {
  const a = failpoints.get(name);
  if (!a) return;
  if (typeof a === 'function') { a(name); return; }
  if (a === 'exit') { process.stdout.write(`\n[failpoint] exit at ${name}\n`); process.exit(86); }
  throw Object.assign(new Error(`failpoint ${name}`), { code: 'FAILPOINT' });
}

const gmailSourceOf = u => {
  const sid = u?.provenance?.external?.sourceId;
  if (u?.dataClass !== GMAIL_CLASS || typeof sid !== 'string' || !sid.startsWith('gmail:')) return null;
  const { ukoPrefix } = sourcePrefixes(sid);
  return typeof u.id === 'string' && u.id.startsWith(ukoPrefix) ? ukoPrefix : null;
};
const objPath = k => k.length === 4 && k[0] === 'data' && k[1] === 'owners';
const jsonBytes = v => Buffer.byteLength(JSON.stringify(v), 'utf8');
const liveEntry = u => ({ rawRef: u.rawRef ?? null, previousRef: u.previousRef ?? null, euSha: u.emailUnderstanding != null ? sha(JSON.stringify(u.emailUnderstanding)) : null });

/**
 * Migrate every Gmail source of the store (or only `ownerId`'s). Requires the raw sidecar AND the
 * rollback store enabled (with the connector vault). Resumable and repeatable.
 */
export async function migrateStoreOffline({ ownerId = null, batchSize = DEFAULT_OFFLINE_BATCH } = {}) {
  if (!raw.rawSidecarEnabled() || !raw.rollbackSidecarEnabled()) return { state: 'refused', code: 'STORAGE_DISABLED' };
  const t0 = Date.now();
  prof('start');
  // ── PRE-PASS ──
  const light = new Map();        // owner → Map(id → { id, rawRef, previousRef }) — references already held
  const plain = new Map();        // key → { ownerId, ukoPrefix, objects }
  if (fs.existsSync(UKO_FILE)) {
    const sc = createObjectScanner({
      want: objPath,
      onObject: (k, text) => {
        const hasRef = text.includes('"rawRef"') || text.includes('"previousRef"');
        const mayPlain = text.includes('"rawContent"') || text.includes('"emailUnderstandingPrevious"');
        if (!hasRef && !mayPlain) return;
        const u = JSON.parse(text);
        if (u.rawRef || u.previousRef) {
          let m = light.get(k[2]); if (!m) light.set(k[2], (m = new Map()));
          m.set(k[3], { id: k[3], rawRef: u.rawRef ?? null, previousRef: u.previousRef ?? null });
        }
        const p = gmailSourceOf(u);
        if (p && holdsPlain(u) && (!ownerId || k[2] === ownerId)) {
          const key = keyOf(k[2], p);
          const e = plain.get(key) ?? { ownerId: k[2], ukoPrefix: p, objects: 0 };
          e.objects++; plain.set(key, e);
        }
      },
    });
    await feedFile(fs, UKO_FILE, sc.write);
    sc.end();
  }
  raw.noteLoaded(light);
  light.clear();
  prof('prepass', { sources: plain.size });

  // sources to finish: plaintext ones + journal records left pending (e.g. at SCRUB); erased ones pruned
  const targets = new Map();      // owner → Set(prefix)
  const results = [];
  for (const rec of [...journal.values()]) {
    if (covered(rec.ownerId, rec.ukoPrefix)) { journal.delete(keyOf(rec.ownerId, rec.ukoPrefix)); results.push({ ownerKey: rec.ownerId, action: 'pruned' }); continue; }
    if (rec.state !== 'complete' && (!ownerId || rec.ownerId === ownerId)) addTarget(targets, rec.ownerId, rec.ukoPrefix);
  }
  for (const e of plain.values()) { if (!covered(e.ownerId, e.ukoPrefix)) addTarget(targets, e.ownerId, e.ukoPrefix); }
  if (!targets.size) {
    // Nothing pending. A COMPLETE record does not silence the check: every completed source is
    // scanned again (a late temp file, a copy restored since); anything found reopens it at SCRUB.
    const done = new Map();
    for (const rec of journal.values()) if (rec.state === 'complete' && (!ownerId || rec.ownerId === ownerId)) addTarget(done, rec.ownerId, rec.ukoPrefix);
    if (done.size) {
      const liveDone = new Map();
      await collectLive(done, liveDone);
      const recheck = await privacyScanTargets(done, liveDone);
      if (!recheck.ok) {
        for (const [o, ps] of done) for (const p of ps) {
          const rec = journal.get(keyOf(o, p));
          rec.state = 'migrating'; rec.phase = 'scrub';
          historyPush(rec, { op: 'recheck', outcome: 'reopened', reason: recheck.problems[0]?.slice(0, 200) ?? 'plaintext found' });
          addTarget(targets, o, p);
        }
        results.push({ action: 'reopened', problems: recheck.problems.slice(0, 5) });
      }
    }
    if (!targets.size) { if (results.length) saveJournal(); return { state: 'complete', nothing: true, results, ms: Date.now() - t0 }; }
  }

  // ── INTENT ──
  const recs = [];
  for (const [o, ps] of targets) for (const p of ps) {
    const key = keyOf(o, p);
    const prior = journal.get(key);
    const needsMove = plain.has(key);
    const rec = { ownerId: o, ukoPrefix: p, state: 'migrating', phase: needsMove ? 'move' : (prior?.phase ?? 'scrub'), mode: 'offline',
      startedAt: prior?.state === 'migrating' ? prior.startedAt : new Date().toISOString(), updatedAt: new Date().toISOString(),
      attempts: (prior?.attempts ?? 0) + 1, counts: prior?.counts ?? { objects: plain.get(key)?.objects ?? 0, raw: 0, previous: 0 }, history: prior?.history ?? [] };
    journal.set(key, rec);
    recs.push(rec);
  }
  saveJournal();
  const intent = await awaitMirrored(MIGRATION_FILE, { timeoutMs: mirrorWaitMs });
  if (!intent.ok) return { state: 'refused', code: 'MIRROR_UNAVAILABLE', reason: intent.reason };
  failpoint('afterIntent');
  prof('intent');

  // ── MOVE + COMMIT (only when some source still holds plaintext) ──
  const stats = { batches: 0, raw: 0, previous: 0, sealMs: 0, confirmMs: 0, verifyMs: 0, bytesBefore: 0, bytesAfter: 0 };
  const live = new Map();         // id → { rawRef, previousRef } of every target object (final state)
  const expected = new Map();     // id → { raw: sha|null, prev: sha|null }
  if (plain.size) {
    const r = await streamMove(targets, batchSize, stats, live, expected);
    if (!r.ok) return interrupted(recs, 'move', r.code, r.reason, stats);
    prof('moved', { raw: stats.raw, previous: stats.previous });
    failpoint('beforeRename');
    try { fs.renameSync(r.tmp, UKO_FILE); }
    catch (err) { try { fs.unlinkSync(r.tmp); } catch { /* gone */ } return interrupted(recs, 'commit', 'LOCAL_WRITE_FAILED', String(err?.message ?? err), stats); }
    if (stats.bytesBefore > stats.bytesAfter) creditIntentionalShrink(UKO_FILE, stats.bytesBefore - stats.bytesAfter);
    failpoint('afterRename');
    let stored = { ok: true, mirrored: false };
    if (mirrorConfigured()) { mirrorWriteFile(UKO_FILE); stored = await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs }); }
    if (!stored.ok) return interrupted(recs, 'commit', 'MIRROR_NOT_CONFIRMED', stored.reason, stats);
    prof('stored');
    const check = (id, u) => {
      const want = expected.get(id);
      if (!want) return null;
      if (holdsPlain(u)) return `plaintext still in the stored object: ${id.slice(0, 12)}`;
      if ((u.rawRef?.sha ?? null) !== want.raw || (u.previousRef?.sha ?? null) !== want.prev) return `reference differs: ${id.slice(0, 12)}`;
      return true;
    };
    const local = await verifyStore(write => feedFile(fs, UKO_FILE, write), targets, expected, check);
    if (!local.ok) return interrupted(recs, 'commit', 'VERIFY_LOCAL_FAILED', local.problem, stats);
    if (mirrorConfigured() && stored.mirrored) {
      const mv = await verifyStore(write => streamMirroredFile(UKO_FILE, write), targets, expected, check);
      if (!mv.ok) return interrupted(recs, 'commit', 'VERIFY_MIRROR_FAILED', mv.problem, stats);
    }
    prof('verified');
    for (const rec of recs) {
      rec.phase = 'scrub'; rec.updatedAt = new Date().toISOString();
      historyPush(rec, { op: 'commit', outcome: 'stored', mode: 'offline' });
    }
    saveJournal();
    const committed = await awaitMirrored(MIGRATION_FILE, { timeoutMs: mirrorWaitMs });
    if (!committed.ok) return interrupted(recs, 'scrub', 'MIRROR_NOT_CONFIRMED', committed.reason, stats);
    failpoint('afterCommit');
  } else {
    // Nothing left to move locally: the live references come from the store as it is. The mirror's
    // live doc may still be the OLD store (a crash after the rename, before the upload landed):
    // verify it against the local store and upload again when it differs.
    await collectLive(targets, live);
    if (mirrorConfigured()) {
      const exp = new Map([...live].map(([id, l]) => [id, { raw: l.rawRef?.sha ?? null, prev: l.previousRef?.sha ?? null }]));
      const check = (id, u) => {
        const want = exp.get(id);
        if (!want) return null;
        if (holdsPlain(u)) return `plaintext still in the stored object: ${id.slice(0, 12)}`;
        if ((u.rawRef?.sha ?? null) !== want.raw || (u.previousRef?.sha ?? null) !== want.prev) return `reference differs: ${id.slice(0, 12)}`;
        return true;
      };
      let mv = await verifyStore(write => streamMirroredFile(UKO_FILE, write), targets, exp, check);
      if (!mv.ok) {
        mirrorWriteFile(UKO_FILE);
        const st = await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs });
        if (!st.ok) return interrupted(recs, 'commit', 'MIRROR_NOT_CONFIRMED', st.reason, stats);
        mv = await verifyStore(write => streamMirroredFile(UKO_FILE, write), targets, exp, check);
        if (!mv.ok) return interrupted(recs, 'commit', 'VERIFY_MIRROR_FAILED', mv.problem, stats);
        stats.reuploaded = true;
      }
    }
  }

  // ── SCRUB + SCAN ──
  let scrub, scan;
  try {
    scrub = await scrubCopies(targets, live, ids => loadRecords(targets, ids));
    failpoint('afterScrub');
    prof('scrubbed');
    scan = await privacyScanTargets(targets, live);
    prof('scanned');
  } catch (err) { return interrupted(recs, 'scrub', err?.code ?? 'SCRUB_FAILED', String(err?.message ?? err).slice(0, 160), stats); }
  if (!scrub.ok || !scan.ok) {
    for (const rec of recs) historyPush(rec, { op: 'scrub', outcome: 'incomplete', reason: (scan.problems[0] ?? scrub.problems[0] ?? 'incomplete').slice(0, 200) });
    try { saveJournal(); } catch { /* resumable */ }
    return { state: 'incomplete', code: 'SCRUB_INCOMPLETE', moved: stats, scrub, scan, results, ms: Date.now() - t0 };
  }
  for (const rec of recs) {
    rec.state = 'complete'; rec.phase = null; rec.completedAt = new Date().toISOString(); rec.updatedAt = rec.completedAt;
    historyPush(rec, { op: 'complete', outcome: 'complete', mode: 'offline' });
  }
  saveJournal();
  const done = await awaitMirrored(MIGRATION_FILE, { timeoutMs: mirrorWaitMs });
  prof('complete');
  return { state: done.ok ? 'complete' : 'complete-unconfirmed', sources: recs.length, objects: expected.size || live.size, moved: stats, scrub, scan, results, ms: Date.now() - t0 };
}

function addTarget(targets, o, p) { let s = targets.get(o); if (!s) targets.set(o, (s = new Set())); s.add(p); }
const inTargets = (targets, o, id) => { const ps = targets.get(o); if (!ps) return false; for (const p of ps) if (id.startsWith(p)) return true; return false; };

function interrupted(recs, phase, code, reason, stats) {
  for (const rec of recs) { rec.updatedAt = new Date().toISOString(); historyPush(rec, { op: phase, outcome: 'interrupted', reason: `${code}: ${reason}`.slice(0, 200) }); }
  try { saveJournal(); } catch { /* resumable */ }
  return { state: 'interrupted', code, reason, phase, moved: stats };
}

/** The live active records (JSON text) of the given ids, from the stored file, for copies that hold older ones. */
async function loadRecords(targets, ids) {
  const recs = new Map();
  const sc = createObjectScanner({
    want: k => objPath(k) && ids.has(k[3]) && inTargets(targets, k[2], k[3]),
    onObject: (k, text) => { const u = JSON.parse(text); if (u.emailUnderstanding != null) recs.set(k[3], JSON.stringify(u.emailUnderstanding)); },
  });
  await feedFile(fs, UKO_FILE, sc.write);
  sc.end();
  return id => recs.get(id) ?? null;
}
/** The live references of the targets' objects, from the stored file (no plaintext expected). */
async function collectLive(targets, live) {
  const sc = createObjectScanner({
    want: k => objPath(k) && inTargets(targets, k[2], k[3]),
    onObject: (k, text) => { live.set(k[3], liveEntry(JSON.parse(text))); },
  });
  await feedFile(fs, UKO_FILE, sc.write);
  sc.end();
}

/**
 * MOVE: stream the store into a temp file; batches of plaintext objects are sealed, confirmed and
 * verified before they are written out with references. { ok, tmp } or { ok: false, code, reason }.
 */
async function streamMove(targets, batchSize, stats, live, expected) {
  const tmp = `${UKO_FILE}.migrate.${process.pid}.tmp`;
  const out = fs.openSync(tmp, 'w');
  const inFd = fs.openSync(UKO_FILE, 'r');
  const queue = [];               // output in order: strings, or { u, text? } items resolved by a batch
  let batch = [];
  let failure = null;
  const note = (id, u) => { live.set(id, liveEntry(u)); expected.set(id, { raw: u.rawRef?.sha ?? null, prev: u.previousRef?.sha ?? null }); };
  const sc = createObjectScanner({
    want: objPath,
    onObject: (k, text) => {
      if (!inTargets(targets, k[2], k[3])) { queue.push(text); return; }
      const u = JSON.parse(text);
      if (!holdsPlain(u)) { note(k[3], u); queue.push(text); return; }
      const item = { u };
      queue.push(item); batch.push(item);
    },
    onPass: t => queue.push(t),
  });
  const drain = () => {
    let i = 0;
    for (; i < queue.length; i++) {
      const q = queue[i];
      const s = typeof q === 'string' ? q : q.text;
      if (s == null) break;
      if (s) { fs.writeSync(out, s); stats.bytesAfter += Buffer.byteLength(s, 'utf8'); }
    }
    queue.splice(0, i);
  };
  const runBatch = async () => {
    const items = batch; batch = [];
    const r = await sealBatch(items.map(x => x.u), stats);
    if (!r.ok) return r;
    for (const it of items) { it.text = JSON.stringify(it.u); note(it.u.id, it.u); it.u = null; }
    stats.batches++;
    if (stats.batches === 1) failpoint('afterFirstBatch');
    return { ok: true };
  };
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    const dec = new StringDecoder('utf8');
    for (;;) {
      const got = fs.readSync(inFd, buf, 0, buf.length, null);
      if (!got) break;
      stats.bytesBefore += got;
      sc.write(dec.write(got === buf.length ? buf : buf.subarray(0, got)));
      if (batch.length >= batchSize) { const r = await runBatch(); if (!r.ok) { failure = r; break; } }
      drain();
    }
    if (!failure) {
      sc.write(dec.end());
      sc.end();
      if (batch.length) { const r = await runBatch(); if (!r.ok) failure = r; }
      if (!failure) drain();
      if (!failure && queue.length) failure = { ok: false, code: 'MOVE_FAILED', reason: 'unresolved output remained' };
    }
    if (!failure) fs.fsyncSync(out);
  } catch (err) {
    failure = { ok: false, code: err?.code ?? 'MOVE_FAILED', reason: String(err?.message ?? err).slice(0, 160) };
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(out);
  }
  if (failure) { try { fs.unlinkSync(tmp); } catch { /* gone */ } return failure; }
  return { ok: true, tmp };
}

/** Seal one batch → write → confirm in the mirror → decrypt-verify (local + mirror) → adopt. */
async function sealBatch(objs, stats) {
  const checks = [];
  const release = () => { for (const c of checks) { if (c.kind === 'raw') raw.unpinRaw(c.uko, c.ref); else raw.unpinRef(c.ref); } };
  const s0 = Date.now();
  try {
    for (const u of objs) {
      if (covered(u.owner, gmailSourceOf(u) ?? '')) throw Object.assign(new Error('the source is erased'), { code: 'SOURCE_ERASED' });
      if (typeof u.rawContent === 'string') checks.push({ uko: u, kind: 'raw', ref: raw.sealRaw(u) });
      if (u.emailUnderstandingPrevious != null) checks.push({ uko: u, kind: 'prev', ref: raw.putPrevious(u, u.emailUnderstandingPrevious) });
    }
    raw.flushSync();
  } catch (err) { release(); return { ok: false, code: err?.code === 'RAW_UNAVAILABLE' ? 'SEAL_REFUSED' : (err?.code ?? 'SEAL_FAILED'), reason: String(err?.message ?? err).slice(0, 160) }; }
  stats.sealMs += Date.now() - s0;
  failpoint('afterSegmentsWritten');
  const segs = [...new Set(checks.map(c => c.ref.seg))];
  const c0 = Date.now();
  let mirrored = false;
  for (const seg of segs) {
    const m = await awaitMirrored(dataPath(seg), { timeoutMs: mirrorWaitMs });
    if (!m.ok) { release(); return { ok: false, code: 'SEGMENT_NOT_DURABLE', reason: `segment not confirmed in the mirror (${m.reason})` }; }
    mirrored = mirrored || m.mirrored === true;
  }
  stats.confirmMs += Date.now() - c0;
  failpoint('afterSegmentsMirrored');
  const v0 = Date.now();
  for (const seg of segs) {
    const mine = checks.filter(c => c.ref.seg === seg);
    let text;
    try { text = fs.readFileSync(dataPath(seg), 'utf8'); } catch { release(); return { ok: false, code: 'VERIFY_SEGMENT_FAILED', reason: 'segment file missing' }; }
    const p = raw.verifyRefsInText(text, mine);
    if (p.length) { release(); return { ok: false, code: 'VERIFY_SEGMENT_FAILED', reason: `local: ${p[0]}` }; }
    if (mirrorConfigured() && mirrored) {
      const r = await readMirroredFile(dataPath(seg));
      const q = r.ok ? raw.verifyRefsInText(r.body, mine) : [`not readable (${r.reason})`];
      if (q.length) { release(); return { ok: false, code: 'VERIFY_SEGMENT_FAILED', reason: `mirror: ${q[0]}` }; }
    }
  }
  stats.verifyMs += Date.now() - v0;
  for (const c of checks) {
    if (c.kind === 'raw') { raw.adoptRaw(c.uko, c.ref); stats.raw++; }
    else { raw.adoptRef(c.ref); raw.unpinRef(c.ref); c.uko.previousRef = c.ref; delete c.uko.emailUnderstandingPrevious; stats.previous++; }
  }
  void jsonBytes;
  return { ok: true };
}
