/**
 * AQUA Connect — Gmail EXTRACTION GENERATIONS: in-process, owner-scoped, lock-protected
 * re-extraction with a recoverable local/Mongo protocol (2026-11-28, Priorities 3 + 4).
 *
 * INTERNAL / TEST INTERFACE ONLY. Nothing in the product calls activate/rollback; the only
 * production effect is checkGenerations() at Gmail boot, which does nothing while the
 * journal is empty (it is, until someone activates a generation).
 *
 * ── Authoritative storage model ──────────────────────────────────────────────────────
 *   The API process's in-memory UKO store is authoritative while it runs (single writer).
 *   It is persisted atomically to the local file (temp + rename), then mirrored to MongoDB
 *   asynchronously with CAS generations (core/mongoMirror.js). A fresh disk restores the
 *   mirror. There is NO distributed atomicity between the local file and Mongo, and this
 *   module does not claim any. It gets recoverability from three properties instead:
 *     · INTENT FIRST: a journal record (`.aqua-gmail-generations.json`, mirrored like every
 *       store, no content) is durable — locally AND confirmed in Mongo — before any record
 *       changes. Every store state that holds a new generation therefore has a journal that
 *       names it (pending or active), on any disk.
 *     · DETERMINISM: a generation is (extractor version, `at`); re-extracting the same stored
 *       message with them gives the same items (emailReextraction.reextractUko). Any copy
 *       can be brought to the generation again, exactly, from the messages it already holds.
 *     · VERIFICATION: after the write, the local file AND the mirror's live doc are read back
 *       and compared with the plan by a content digest; only then is the generation committed.
 *
 * ── Records ──────────────────────────────────────────────────────────────────────────
 *   uko.emailUnderstanding           the active record, stamped `generation: <id>`
 *   uko.emailUnderstandingPrevious   the record it replaced (ONE level of rollback)
 *   Objects the extractor refuses (provenance mismatch, invalid record, evidence not in the
 *   message) keep their record; they are counted, never silently converted.
 *
 * ── Failure handling (each one tested: connect/tests/gmailExtractionGenerations.test.js) ──
 *   journal not confirmed in Mongo        → refused, nothing changed
 *   local write fails                     → rolled back in memory, journal cleared
 *   local ok, Mongo write not confirmed   → rolled back (local + queued mirror payload)
 *   read-back verification fails          → rolled back
 *   process interrupted at any step       → the journal is pending; checkGenerations resumes
 *                                           it deterministically (or finishes the commit)
 *   repeated activation                   → already active (verified), no write
 *   concurrent activation                 → serialised by the owner lock; the second is a no-op
 *   disconnect during activation          → serialised by the same lock: the disconnect runs
 *                                           after and deletes everything (it wins); an activation
 *                                           after a disconnect is refused (erasure ledger)
 *   older generation restored at startup  → detected (objects behind the active generation) and
 *                                           repaired deterministically, or flagged STALE when the
 *                                           extractor code changed — never served silently as current
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createDebouncedWriter, loadJsonFile, wrapStore, unwrapStore } from '../../core/atomicStore.js';
import { dataPath } from '../../core/dataDir.js';
import { awaitMirrored, streamMirroredFile, mirrorConfigured, __tamperLiveForTests } from '../../core/mongoMirror.js';
import { createObjectScanner, feedFile, JsonScanError } from '../../core/jsonStoreScanner.js';
import { runWithDataClass } from '../../core/egressGuard.js';
import { dataClassOfSource } from '../../core/dataClass.js';
import * as ukoStore from '../../files/ukoStore.js';
import { withExternalOwnerLock, onVersionsSuperseded } from '../../files/externalSources.js';
import { sourcePrefixes, assertSourceRef } from '../../files/externalIdentity.js';
import { listErasures } from '../../files/erasureLedger.js';
import { scrubCopies, privacyScanTargets, targetsOf, covered as coveredByErasure } from './emailStorageShared.js';
import { loadRaw, rollbackSidecarEnabled, putPrevious, loadPrevious, adoptRef, unpinRef, dropEntry, flushSync as flushSidecar, settleDeletes } from '../../files/rawSidecar.js';
import { reextractUko, isGmailUko } from './emailReextraction.js';
import { EXTRACTOR } from './emailUnderstanding.js';

export const GMAIL_CLASS = 'external:gmail';
export const JOURNAL_FILE = dataPath('.aqua-gmail-generations.json');
const UKO_FILE = dataPath('.aqua-uko.json');
const SCHEMA = 1;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const HISTORY = 20;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

export class GenerationError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ── journal ───────────────────────────────────────────────────────────────────
/** key → { ownerId, ukoPrefix, active, previous, pending, stale, history } */
const journal = new Map();
let journalWriteError = null;
(() => {
  const parsed = loadJsonFile(JOURNAL_FILE, { label: 'gmail-generations' });
  if (parsed == null) return;
  const { data } = unwrapStore(parsed, { expected: SCHEMA, file: JOURNAL_FILE, label: 'gmail-generations' });
  for (const r of Array.isArray(data?.records) ? data.records : []) if (r?.ownerId && r?.ukoPrefix) journal.set(keyOf(r.ownerId, r.ukoPrefix), r);
})();
function keyOf(ownerId, ukoPrefix) { return `${ownerId}\u0000${ukoPrefix}`; }
const writer = createDebouncedWriter(JOURNAL_FILE, {
  onError: err => { journalWriteError = err; },
  onFlushed: () => { journalWriteError = null; },
});
function saveJournal() {
  journalWriteError = null;
  writer.schedule(() => JSON.stringify(wrapStore(SCHEMA, { records: [...journal.values()] })));
  writer.flush();
  if (journalWriteError) throw new GenerationError('JOURNAL_WRITE_FAILED', `generation journal write failed: ${journalWriteError.message ?? journalWriteError}`);
}
const historyPush = (rec, h) => { rec.history = [...(rec.history ?? []), { ...h, at: new Date().toISOString() }].slice(-HISTORY); };

// ── test seams ────────────────────────────────────────────────────────────────
const failpoints = new Map();   // name → 'throw' | 'exit'
/** TESTS ONLY — at step `name`, throw (a failure) or exit the process (an interruption). */
export function __setFailpointForTests(name, action = 'throw') { if (action) failpoints.set(name, action); else failpoints.delete(name); }
let mirrorWaitMs = 15_000;
let reextract = reextractUko;
let profiler = null;
/** TESTS ONLY — called at every activation checkpoint with a label (memory profiling). */
export function __setProfilerForTests(fn) { profiler = typeof fn === 'function' ? fn : null; }
const prof = (label, info) => { if (profiler) profiler(label, info); };
/** TESTS ONLY — replace the re-extraction function (e.g. to simulate an extractor bug); null restores it. */
export function __setReextractForTests(fn) { reextract = typeof fn === 'function' ? fn : reextractUko; }
export function __setMirrorWaitForTests(ms) { mirrorWaitMs = ms; }
/** TESTS ONLY — alter one activated record's CONTENT in a store text (its generation stamp is kept). */
function corruptForTests(text, ownerId, ukoPrefix, gen) {
  const parsed = JSON.parse(text);
  const owners = (parsed?.__aqua ? parsed.data : parsed)?.owners ?? {};
  const u = Object.values(owners[ownerId] ?? {}).find(x => x?.id?.startsWith(ukoPrefix) && x.emailUnderstanding?.generation === gen && x.emailUnderstanding.items?.length);
  if (!u) throw new GenerationError('FAILPOINT', 'nothing to corrupt');
  u.emailUnderstanding.items[0] = { ...u.emailUnderstanding.items[0], statement: 'TAMPERED-RECORD', confidence: 0.123 };
  return JSON.stringify(parsed);
}
/** TESTS ONLY — remove one activated object from a store text (an omission, not a change). */
function dropForTests(text, ownerId, ukoPrefix, gen) {
  const parsed = JSON.parse(text);
  const owners = (parsed?.__aqua ? parsed.data : parsed)?.owners ?? {};
  const id = Object.keys(owners[ownerId] ?? {}).find(k => k.startsWith(ukoPrefix) && owners[ownerId][k]?.emailUnderstanding?.generation === gen);
  if (!id) throw new GenerationError('FAILPOINT', 'nothing to drop');
  delete owners[ownerId][id];
  return JSON.stringify(parsed);
}
function failpoint(name) {
  const a = failpoints.get(name);
  if (!a) return;
  if (typeof a === 'function') { a(name); return; }   // tests: tamper at this point, then continue
  if (a === 'exit') { process.stdout.write(`\n[failpoint] exit at ${name}\n`); process.exit(86); }
  throw new GenerationError('FAILPOINT', `failpoint ${name}`);
}

// ── helpers ───────────────────────────────────────────────────────────────────
export function generationId({ ownerId, ukoPrefix, extractor = EXTRACTOR.version, at }) {
  return `g1_${sha(`${ownerId}\u0000${ukoPrefix}\u0000${extractor}\u0000${at}`).slice(0, 16)}`;
}
/** Digest of what a record SAYS (its items and understanding), not of re-extraction metadata. */
function contentDigest(record) {
  const { reextraction, ...rest } = record ?? {};
  void reextraction;
  return sha(JSON.stringify(rest));
}
const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
/** Every item's evidence must point at THIS message and quote text the stored message contains. */
function evidenceProblem(uko, record, raw) {
  const text = norm(raw);
  const mid = record.source?.gmailMessageId;
  for (const it of record.items ?? []) {
    const ev = it.evidence ?? {};
    if (ev.gmailMessageId !== mid || it.gmailMessageId !== mid) return `item ${it.id}: evidence names another message`;
    const q = norm(ev.quote);
    if (q && !text.includes(q)) return `item ${it.id}: evidence quote not found in the stored message`;
  }
  return null;
}
function sourceObjects(ownerId, ukoPrefix) {
  return ukoStore.listUKOsByPrefix(ownerId, ukoPrefix, { includeRestricted: true }).filter(isGmailUko);
}
/** An erasure covers this whole source (or the owner) and none of its objects is left. */
function sourceErased(ownerId, ukoPrefix) {
  const covering = listErasures().some(e => e.ownerId === ownerId
    && (e.ukoPrefix ? ukoPrefix.startsWith(e.ukoPrefix) : (e.dataClass == null || e.dataClass === GMAIL_CLASS)));
  return covering && sourceObjects(ownerId, ukoPrefix).length === 0;
}
/** The record a generation is computed FROM: never a record of the target generation itself. */
function baseOf(uko, targetGen) {
  const cur = uko.emailUnderstanding;
  if (cur?.generation === targetGen) {
    // Phase 4G prototype: the previous generation may live in the encrypted rollback store.
    if (uko.previousRef) return loadPrevious(uko, uko.previousRef);   // throws RawUnavailable (refused, never guessed)
    return uko.emailUnderstandingPrevious ?? null;
  }
  return cur;
}
/** Re-extract one object for `target` from its base record. { ok, record } | { ok:false, reason } */
function planOne(uko, target) {
  let base;
  try { base = baseOf(uko, target.gen); }
  catch (err) { return { ok: false, baseUnavailable: true, reason: String(err?.message ?? err).slice(0, 120) }; }
  if (!base) return { ok: false, reason: 'no base record to compute the generation from' };
  let raw;
  try { raw = loadRaw(uko); }                              // resident, or the sidecar (Phase 4F prototype)
  catch (err) { return { ok: false, reason: String(err?.message ?? err).slice(0, 120) }; }
  const r = reextract({ ...uko, rawContent: raw, emailUnderstanding: base }, { at: target.at });
  if (!r.ok) return r;
  if (r.record.extractor?.version !== target.extractor) return { ok: false, reason: `extractor ${r.record.extractor?.version} is not the generation's ${target.extractor}` };
  const ev = evidenceProblem(uko, r.record, raw);
  if (ev) return { ok: false, reason: ev };
  const record = { ...r.record, generation: target.gen };
  // Phase 4G prototype: the extractor's quotes are V8 substrings of the decrypted message, and a
  // substring keeps its whole parent alive — every applied record would pin its message text in
  // memory (measured: +94 MB retained at 5,000). The JSON round trip is exactly what is persisted
  // and digested, so the record is unchanged; it just holds fresh strings with no parent.
  return { ok: true, base, record: rollbackSidecarEnabled() ? JSON.parse(JSON.stringify(record)) : record };
}
/**
 * Phase 4E — verify a STORED copy object by object: `feed(write)` streams the store text (the
 * local file in 1 MB chunks, or the mirror's parts one at a time) through the scanner, which
 * captures only this owner's objects under this source's prefix; each is parsed on its own and
 * passed to `check(id, uko)` → true (counts), null (not part of the plan), or a problem string.
 * Every planned id must be seen exactly once. No whole-store string, no whole-store parse.
 */
async function verifyStream(feed, ownerId, ukoPrefix, expectedIds, check) {
  const seen = new Set();
  let problem = null;
  const ours = id => typeof id === 'string' && id.startsWith(ukoPrefix);
  const sc = createObjectScanner({
    want: k => (k.length === 4 && k[0] === 'data' && k[1] === 'owners' && k[2] === ownerId && ours(k[3]))
      || (k.length === 3 && k[0] === 'owners' && k[1] === ownerId && ours(k[2])),
    onObject: (k, text) => {
      if (problem) return;
      const id = k[k.length - 1];
      let u;
      try { u = JSON.parse(text); } catch { problem = 'an object is not readable'; return; }
      if (u?.owner != null && u.owner !== ownerId) { problem = `owner mismatch: ${id.slice(0, 12)}`; return; }
      const r = check(id, u);
      if (r === true) { if (seen.has(id)) problem = `duplicate object: ${id.slice(0, 12)}`; seen.add(id); }
      else if (r) problem = r;
    },
  });
  try {
    const f = await feed(sc.write);
    if (f && f.ok === false) return { ok: false, problem: f.reason ?? 'not readable' };
    sc.end();
  } catch (err) {
    return { ok: false, problem: err instanceof JsonScanError ? 'store is not readable' : String(err?.message ?? err).slice(0, 160) };
  }
  if (problem) return { ok: false, problem };
  if (seen.size !== expectedIds.size) return { ok: false, problem: `${expectedIds.size - seen.size} planned object(s) missing` };
  return { ok: true, checked: seen.size };
}
const feedLocal = write => feedFile(fs, UKO_FILE, write);
const feedMirror = write => streamMirroredFile(UKO_FILE, write);
const yieldTick = () => new Promise(r => setImmediate(r));
export const DEFAULT_BATCH = 100;
const planDigest = expected => sha([...expected.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, d]) => `${id}:${d}`).join('\n'));

function checkArgs(ownerId, sourceId) {
  if (typeof ownerId !== 'string' || !ownerId.startsWith('user:')) throw new GenerationError('BAD_REQUEST', 'an owner (user:<id>) is required');
  assertSourceRef(sourceId);
  if (dataClassOfSource(sourceId) !== GMAIL_CLASS) throw new GenerationError('BAD_REQUEST', 'not a Gmail source');
}

// ── Phase 4J: account purge vs activation / rollback ─────────────────────────
// An account purge takes no owner lock: it can run while an activation or rollback awaits the
// mirror. Afterwards, that operation's saveUKO would put the purged objects back into the store
// (saveUKO re-inserts an object into its owner's map) and the next write would carry them to the
// mirror; an undo would even restore them deliberately. The purge records its erasure ledger entry
// BEFORE it removes the owner's objects and scrubs the copies (files/ukoErasure.eraseUkoContent).
// So erasedNow() is checked synchronously IMMEDIATELY before every save that follows an await, and
// before every commit, with NO await between the check and the save it guards: no erasure found →
// the purge's removal has not run yet and will remove what is saved now; erasure found → nothing is
// saved, the new rollback records are dropped, and the operation stops (SOURCE_ERASED) with its
// journal record pruned (it names the owner).
const erasedNow = (ownerId, ukoPrefix) => coveredByErasure(ownerId, ukoPrefix);
function abortErased(ownerId, ukoPrefix, op, gen) {
  if (journal.delete(keyOf(ownerId, ukoPrefix))) { try { saveJournal(); } catch { /* pruned at the next check */ } }
  return { state: 'refused', code: 'SOURCE_ERASED', reason: `erased during the ${op}`, generation: gen ?? null };
}
let awaitHook = null;
/** TESTS ONLY — an async hook run at the operation's mirror waits ('rollbackPersist', 'betweenBatches', 'storeMirror'): e.g. a purge completing there. */
export function __setAwaitHookForTests(fn) { awaitHook = typeof fn === 'function' ? fn : null; }

// ── activation ────────────────────────────────────────────────────────────────
/**
 * Activate the CURRENT extractor's generation for one Gmail source of one owner.
 * @param {{ ownerId: string, sourceId: string, at?: string, verifyMirror?: boolean }} args
 * @returns {Promise<object>} { state: 'active'|'already-active'|'rolled-back'|'refused', … }
 */
export function activateExtraction({ ownerId, sourceId, at = null, verifyMirror = true, batchSize = DEFAULT_BATCH } = {}) {
  checkArgs(ownerId, sourceId);
  if (at != null && !ISO.test(at)) throw new GenerationError('BAD_REQUEST', '`at` must be an ISO timestamp (UTC)');
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 5000) throw new GenerationError('BAD_REQUEST', 'batchSize must be an integer from 1 to 5000');
  const { ukoPrefix } = sourcePrefixes(sourceId);
  return runWithDataClass(GMAIL_CLASS, () => withExternalOwnerLock(ownerId, () => activateLocked({ ownerId, ukoPrefix, at, verifyMirror, batchSize })));
}

async function activateLocked({ ownerId, ukoPrefix, at, verifyMirror, repair = false, batchSize = DEFAULT_BATCH }) {
  const key = keyOf(ownerId, ukoPrefix);
  if (sourceErased(ownerId, ukoPrefix)) {
    if (journal.delete(key)) saveJournal();
    return { state: 'refused', code: 'SOURCE_ERASED' };
  }
  const rec = journal.get(key) ?? { ownerId, ukoPrefix, active: null, previous: null, pending: null, stale: null, history: [] };
  if (rec.pending && rec.pending.op !== 'activate') return { state: 'refused', code: 'PENDING_ROLLBACK', pending: rec.pending.target };
  if (rec.pending) {
    if (at && at !== rec.pending.target.at) return { state: 'refused', code: 'PENDING_ACTIVATION', pending: rec.pending.target };
    at = rec.pending.target.at;                                  // resume the interrupted one
  }
  at ??= new Date().toISOString();
  const target = { gen: generationId({ ownerId, ukoPrefix, at }), extractor: EXTRACTOR.version, at };
  const objects = sourceObjects(ownerId, ukoPrefix);             // references into the store (no copies)
  if (!objects.length) return { state: 'refused', code: 'NO_OBJECTS' };
  prof('start', { objects: objects.length });

  // Already active? Only when the journal says so; every object re-derived in BATCHES and
  // compared by digest — no record is kept, so this costs no memory beyond one batch.
  if (!rec.pending && rec.active?.gen === target.gen) {
    let all = true, n = 0;
    for (let i = 0; i < objects.length && all; i += batchSize) {
      for (const u of objects.slice(i, i + batchSize)) {
        const p = planOne(u, target);
        if (!p.ok) continue;
        n++;
        if (!(u.emailUnderstanding?.generation === target.gen && contentDigest(u.emailUnderstanding) === contentDigest(p.record))) { all = false; break; }
      }
      await yieldTick();
    }
    if (all && n) return { state: 'already-active', generation: target.gen, objects: objects.length, refused: objects.length - n };
  }

  // 1. INTENT — durable locally and confirmed in the mirror before any record changes.
  const prior = rec.pending?.prior ?? (repair ? rec.previous : rec.active) ?? null;
  rec.pending = { op: 'activate', target, prior, repair: repair === true, startedAt: new Date().toISOString() };
  rec.stale = null;
  journal.set(key, rec);
  saveJournal();
  const intent = await awaitMirrored(JOURNAL_FILE, { timeoutMs: mirrorWaitMs });
  if (!intent.ok) {
    rec.pending = null;
    historyPush(rec, { op: 'activate', gen: target.gen, outcome: 'refused', reason: `journal not in the mirror (${intent.reason})` });
    saveJournal();   // the record stays (history), with no active generation
    return { state: 'refused', code: 'MIRROR_UNAVAILABLE', reason: intent.reason };
  }
  failpoint('afterIntent');
  prof('intent');
  if (rollbackSidecarEnabled()) return applyWithRollbackStore({ rec, target, objects, prior, repair, batchSize, verifyMirror, ownerId, ukoPrefix });

  // 2. PLAN + APPLY IN BATCHES (Phase 4E). Each object is re-extracted, validated (provenance,
  // evidence) and applied in place before the next batch is computed: no plan of the whole
  // generation is held, only the per-object undo references and a 64-char digest per object.
  // The store is written ONCE, after the last batch (a whole-file store has no cheaper unit of
  // durability; per-batch writes would only repeat the full write). Between batches the event
  // loop runs; the owner lock is held throughout, so no sync, deletion or other activation of
  // this owner can interleave. An interruption leaves the journal pending and the disk at the
  // previous generation (or a partly applied copy written by an unrelated save) — the next
  // check resumes the activation deterministically; nothing is committed without step 4.
  const applied = [], refused = [], expected = new Map();
  let batches = 0;
  const undo = () => {
    for (const a of applied) {
      a.u.emailUnderstanding = a.before;
      if (a.prevSlot) a.u.emailUnderstandingPrevious = a.prevSlot; else delete a.u.emailUnderstandingPrevious;
      ukoStore.saveUKO(a.u);
    }
  };
  const fail = async (code, reason) => {
    if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'activation', target.gen);   // Phase 4J: an undo never restores purged objects
    undo();
    let restored = true;
    try { await ukoStore.flushUKOStore(); } catch { restored = false; }
    if (restored) rec.pending = null;
    historyPush(rec, { op: 'activate', gen: target.gen, outcome: restored ? 'rolled-back' : 'interrupted', reason: `${code}: ${reason}`.slice(0, 200) });
    try { saveJournal(); } catch { /* the pending record (if kept) resumes at the next check */ }
    return { state: restored ? 'rolled-back' : 'interrupted', code, reason, generation: target.gen, batches };
  };
  try {
    for (let i = 0; i < objects.length; i += batchSize) {
      let k = 0;
      for (const u of objects.slice(i, i + batchSize)) {
        if (i === 0 && k++ === Math.floor(Math.min(batchSize, objects.length) / 2)) failpoint('midBatch');   // tests: inside the first batch
        const p = planOne(u, target);
        if (!p.ok) { refused.push({ id: u.id, reason: p.reason }); continue; }
        const d = contentDigest(p.record);
        expected.set(u.id, d);
        if (u.emailUnderstanding?.generation === target.gen) {
          if (contentDigest(u.emailUnderstanding) === d) {
            // Applied by an interrupted attempt of this same activation (and persisted by some
            // save meanwhile): kept — but a failure now must revert it too, to its base record.
            applied.push({ u, before: p.base, prevSlot: null });
            continue;
          }
        }
        applied.push({ u, before: u.emailUnderstanding, prevSlot: u.emailUnderstandingPrevious ?? null });
        u.emailUnderstandingPrevious = p.base;
        u.emailUnderstanding = p.record;
      }
      batches++;
      if (batches === 1 && objects.length > batchSize) failpoint('afterFirstBatch');
      await yieldTick();
      if (awaitHook) await awaitHook('betweenBatches');
    }
    if (!expected.size) {
      if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'activation', target.gen);   // Phase 4J: nothing extractable BECAUSE it was erased
      rec.pending = null;
      historyPush(rec, { op: 'activate', gen: target.gen, outcome: 'refused', reason: 'nothing extractable' });
      saveJournal();
      return { state: 'refused', code: 'NOTHING_EXTRACTABLE', refused: refused.length };
    }
    if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'activation', target.gen);   // Phase 4J: no await between this check and the save
    if (applied.length) ukoStore.saveUKO(applied[applied.length - 1].u);   // marks the owner changed (one save follows)
    prof('planned', { planned: expected.size, batches });
    failpoint('afterApply');
    prof('applied');
    // 3. DURABLE locally (one streamed write), then in the mirror's live doc.
    failpoint('flush');
    await ukoStore.flushUKOStore();
  } catch (err) {
    return fail('LOCAL_WRITE_FAILED', String(err?.message ?? err));
  }
  failpoint('afterFlush');
  prof('flushed');
  if (awaitHook) await awaitHook('storeMirror');
  const stored = failpoints.get('storeMirror') ? { ok: false, reason: 'failpoint' } : await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs });
  if (!stored.ok) return fail('MIRROR_NOT_CONFIRMED', stored.reason);
  prof('mirrored');

  // (tests only: corrupt what was stored, to prove the verification below catches it)
  if (failpoints.get('corruptLocal')) fs.writeFileSync(UKO_FILE, corruptForTests(fs.readFileSync(UKO_FILE, 'utf8'), ownerId, ukoPrefix, target.gen));
  if (failpoints.get('dropLocal')) fs.writeFileSync(UKO_FILE, dropForTests(fs.readFileSync(UKO_FILE, 'utf8'), ownerId, ukoPrefix, target.gen));
  if (failpoints.get('corruptMirror')) await __tamperLiveForTests(UKO_FILE, t => corruptForTests(t, ownerId, ukoPrefix, target.gen));
  // 4. VERIFY what was stored — the local file, and the mirror's live doc — object by object.
  const check = (id, u) => {
    const want = expected.get(id);
    if (!want) return null;                                    // refused / not part of the plan
    if (!isGmailUko(u)) return `not a stored Gmail object: ${id.slice(0, 12)}`;
    if (u.emailUnderstanding?.generation !== target.gen) return `object not at the generation: ${id.slice(0, 12)}`;
    if (contentDigest(u.emailUnderstanding) !== want) return `content differs: ${id.slice(0, 12)}`;
    return true;
  };
  const local = await verifyStream(feedLocal, ownerId, ukoPrefix, expected, check);
  if (!local.ok) return fail('VERIFY_LOCAL_FAILED', local.problem);
  prof('verifiedLocal');
  let mirror = { ok: true, skipped: 'not-configured' };
  if (mirrorConfigured() && stored.mirrored && verifyMirror) {
    mirror = await verifyStream(feedMirror, ownerId, ukoPrefix, expected, check);
    if (!mirror.ok) return fail('VERIFY_MIRROR_FAILED', mirror.problem);
  }
  prof('verifiedMirror');
  failpoint('beforeCommit');
  if (awaitHook) await awaitHook('beforeCommit');
  if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'activation', target.gen);   // Phase 4J

  // 5. COMMIT.
  if (!repair) { rec.previous = prior; rec.rollbackAvailable = true; }   // ONE level: the records just replaced
  rec.active = { ...target, digest: planDigest(expected), objects: expected.size, refused: refused.length, verifiedAt: new Date().toISOString() };
  rec.pending = null;
  historyPush(rec, { op: repair ? 'repair' : 'activate', gen: target.gen, outcome: 'active', objects: expected.size, refused: refused.length, batches });
  saveJournal();
  const committed = await awaitMirrored(JOURNAL_FILE, { timeoutMs: mirrorWaitMs });
  prof('committed');
  return {
    state: 'active', generation: target.gen, extractor: target.extractor, at: target.at,
    objects: objects.length, changed: applied.length, refused: refused.length, refusedReasons: refused.slice(0, 20),
    verified: { local: local.checked, mirror: mirror.ok ? (mirror.checked ?? mirror.skipped) : false },
    journalMirrored: committed.ok, repair: repair === true, batches, batchSize,
  };
}

// ── rollback ──────────────────────────────────────────────────────────────────
/** Return a source to the generation before the active one (one level). Idempotent. */
export function rollbackExtraction({ ownerId, sourceId, verifyMirror = true } = {}) {
  checkArgs(ownerId, sourceId);
  const { ukoPrefix } = sourcePrefixes(sourceId);
  return runWithDataClass(GMAIL_CLASS, () => withExternalOwnerLock(ownerId, () => rollbackLocked({ ownerId, ukoPrefix, verifyMirror })));
}

async function rollbackLocked({ ownerId, ukoPrefix, verifyMirror }) {
  const key = keyOf(ownerId, ukoPrefix);
  const rec = journal.get(key);
  if (sourceErased(ownerId, ukoPrefix)) { if (journal.delete(key)) saveJournal(); return { state: 'refused', code: 'SOURCE_ERASED' }; }
  if (!rec?.active || rec.rollbackAvailable !== true) return { state: 'nothing-to-roll-back' };
  if (rec.pending && rec.pending.op !== 'rollback') return { state: 'refused', code: 'PENDING_ACTIVATION', pending: rec.pending.target };
  const from = rec.active, to = rec.previous ?? null;          // null = the records the sync produced
  rec.pending = { op: 'rollback', target: to, from, startedAt: new Date().toISOString() };
  saveJournal();
  const intent = await awaitMirrored(JOURNAL_FILE, { timeoutMs: mirrorWaitMs });
  if (!intent.ok) { rec.pending = null; saveJournal(); return { state: 'refused', code: 'MIRROR_UNAVAILABLE', reason: intent.reason }; }

  const objects = sourceObjects(ownerId, ukoPrefix);
  // Phase 4G prototype: previous generations held in the encrypted rollback store.
  if (rollbackSidecarEnabled() || objects.some(u => u.previousRef)) return rollbackWithRollbackStore({ rec, from, to, objects, ownerId, ukoPrefix, verifyMirror });
  const swapped = [], expected = new Map();
  for (const u of objects) {
    if (u.emailUnderstanding?.generation !== from.gen) continue;
    const prev = u.emailUnderstandingPrevious;
    if (!prev || (prev.generation ?? null) !== (to?.gen ?? null)) continue;   // not this generation's predecessor
    swapped.push({ u, before: u.emailUnderstanding, prevSlot: prev });
    u.emailUnderstanding = prev;
    delete u.emailUnderstandingPrevious;
    expected.set(u.id, contentDigest(prev));
  }
  if (swapped.length) ukoStore.saveUKO(swapped[swapped.length - 1].u);   // marks the owner changed (one save follows)
  const stamped = objects.filter(u => u.emailUnderstanding?.generation === from.gen).length;
  if (stamped && !swapped.length) {
    rec.pending = null; saveJournal();
    return { state: 'refused', code: 'NO_PREVIOUS_RECORDS', stamped };
  }
  const undo = async (code, reason) => {
    if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'rollback', to?.gen ?? null);   // Phase 4J
    for (const s of swapped) { s.u.emailUnderstanding = s.before; s.u.emailUnderstandingPrevious = s.prevSlot; ukoStore.saveUKO(s.u); }
    try { await ukoStore.flushUKOStore(); rec.pending = null; } catch { /* stays pending: resumed at the next check */ }
    historyPush(rec, { op: 'rollback', gen: to?.gen ?? 'sync', outcome: 'failed', reason: `${code}: ${reason}`.slice(0, 200) });
    try { saveJournal(); } catch { /* see above */ }
    return { state: 'failed', code, reason };
  };
  try { await ukoStore.flushUKOStore(); } catch (err) { return undo('LOCAL_WRITE_FAILED', String(err?.message ?? err)); }
  if (awaitHook) await awaitHook('storeMirror');
  const stored = await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs });
  if (!stored.ok) return undo('MIRROR_NOT_CONFIRMED', stored.reason);
  const genTo = to?.gen ?? null;
  const check = (id, u) => {
    const d = expected.get(id);
    if (!d) return null;
    if ((u.emailUnderstanding?.generation ?? null) !== genTo || contentDigest(u.emailUnderstanding) !== d) return `object not rolled back: ${id.slice(0, 12)}`;
    return true;
  };
  const local = await verifyStream(feedLocal, ownerId, ukoPrefix, expected, check);
  if (!local.ok) return undo('VERIFY_LOCAL_FAILED', local.problem);
  if (mirrorConfigured() && stored.mirrored && verifyMirror) {
    const v = await verifyStream(feedMirror, ownerId, ukoPrefix, expected, check);
    if (!v.ok) return undo('VERIFY_MIRROR_FAILED', v.problem);
  }
  if (awaitHook) await awaitHook('beforeCommit');
  if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'rollback', to?.gen ?? null);   // Phase 4J
  rec.active = to;
  rec.previous = null;
  rec.rollbackAvailable = false;
  rec.pending = null;
  historyPush(rec, { op: 'rollback', gen: to?.gen ?? 'sync', outcome: 'active', objects: swapped.length });
  saveJournal();
  await awaitMirrored(JOURNAL_FILE, { timeoutMs: mirrorWaitMs });
  return { state: 'rolled-back', to: to?.gen ?? null, objects: swapped.length };
}

// ── Phase 4G prototype: previous generations in the encrypted rollback store ──────
/**
 * Persist rollback records for `objects` (put(u) → ref), one batch of ciphertext in memory at a
 * time, then CONFIRM them durable — written locally (atomic) and confirmed in the mirror — before
 * the caller changes any active record. { ok, refs: Map(id → ref), files, reason? }.
 */
async function persistRollbackRecords(objects, put, batchSize) {
  const refs = new Map();
  const files = new Set();
  try {
    for (let i = 0; i < objects.length; i += batchSize) {
      for (const u of objects.slice(i, i + batchSize)) {
        const ref = put(u);
        if (ref) { refs.set(u.id, ref); files.add(ref.seg); }
      }
      flushSidecar();
      await yieldTick();
      if (awaitHook) await awaitHook('persistBatch');
    }
  } catch (err) {
    // No vault, an unwritable disk, a segment of another owner: nothing changed yet — refused.
    return { ok: false, code: /erased/.test(String(err?.message ?? '')) ? 'SOURCE_ERASED' : 'ROLLBACK_STORE_UNAVAILABLE', refs, files, reason: `rollback store unavailable (${String(err?.message ?? err).slice(0, 120)})` };
  }
  failpoint('afterRollbackPersisted');
  for (const seg of files) {
    if (awaitHook) await awaitHook('rollbackPersist');
    const m = failpoints.get('rollbackMirror') ? { ok: false, reason: 'failpoint' } : await awaitMirrored(dataPath(seg), { timeoutMs: mirrorWaitMs });
    if (!m.ok) return { ok: false, code: 'ROLLBACK_NOT_DURABLE', refs, files, reason: `rollback segment not confirmed in the mirror (${m.reason})` };
  }
  return { ok: true, refs, files };
}
// Removed rollback records are written out; a segment left empty is deleted locally AND in the mirror
// (confirmed here, not left for a later erasure — a stale mirror copy would return on a fresh disk).
const settleRollbackStore = async () => { flushSidecar(); try { await settleDeletes(); } catch { /* retried by the next settle or erasure */ } };
const dropRefs = async refs => { for (const r of refs.values()) dropEntry(r); await settleRollbackStore(); };

/**
 * Activation when previous generations go to the rollback store (after the durable intent):
 *   1. every object's CURRENT record is sealed as its rollback record and confirmed durable;
 *   2. batches re-extract, validate and apply: the object keeps only `previousRef` — the
 *      previous generation is no longer resident, and undo holds references, not records;
 *   3. one streamed store write, mirror confirmation, streaming verification, commit;
 *   4. only after the commit is confirmed in the mirror: superseded rollback records go.
 * Any failure restores every applied object FROM THE ROLLBACK STORE; a record that cannot be
 * read back stops the undo and leaves the journal pending (resumed later, never discarded).
 */
async function applyWithRollbackStore({ rec, target, objects, prior, repair, batchSize, verifyMirror, ownerId, ukoPrefix }) {
  const refused = [], expected = new Map(), applied = [];
  let batches = 0, baseLost = null;
  const t0 = Date.now();
  const persisted = await persistRollbackRecords(objects, u => (u.emailUnderstanding?.generation === target.gen ? null : putPrevious(u, u.emailUnderstanding)), batchSize);
  const persistMs = Date.now() - t0;
  if (!persisted.ok) {
    await dropRefs(persisted.refs);
    if (persisted.code === 'SOURCE_ERASED' || erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'activation', target.gen);   // Phase 4J
    rec.pending = null;
    historyPush(rec, { op: 'activate', gen: target.gen, outcome: 'refused', reason: persisted.reason.slice(0, 200) });
    saveJournal();
    return { state: 'refused', code: persisted.code, reason: persisted.reason };
  }
  prof('rollbackPersisted', { records: persisted.refs.size, segments: persisted.files.size });
  const fail = async (code, reason) => {
    // A lost base record means the objects already at this generation cannot be put back: nothing
    // is changed and the journal stays pending (reported, resumable once the record is back).
    if (erasedNow(ownerId, ukoPrefix)) { await dropRefs(persisted.refs); return abortErased(ownerId, ukoPrefix, 'activation', target.gen); }   // Phase 4J
    let restorable = !baseLost;
    if (restorable) for (const a of applied.reverse()) {
      if (a.before) { a.u.emailUnderstanding = a.before; ukoStore.saveUKO(a.u); continue; }
      let base;
      try { base = loadPrevious(a.u, a.newRef); }
      catch { restorable = false; break; }                     // never guessed: stop, keep the journal pending
      a.u.emailUnderstanding = base;
      if (a.oldRef) { a.u.previousRef = a.oldRef; adoptRef(a.oldRef); } else delete a.u.previousRef;
      if (a.oldSlot) a.u.emailUnderstandingPrevious = a.oldSlot;
      ukoStore.saveUKO(a.u);
    }
    let restored = restorable;
    if (restorable) {
      // The restored store is written FIRST (its records no longer reference the new rollback
      // records); only once it is durable — locally and in the mirror — do those records go. If
      // the mirror cannot confirm, they stay (unreferenced, collected later): never a dangling ref.
      try { await ukoStore.flushUKOStore(); } catch { restored = false; }
      const m = restored ? await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs }) : { ok: false };
      if (restored && m.ok && !failpoints.get('storeMirror')) {
        for (const r of persisted.refs.values()) dropEntry(r);
        for (const a of applied) if (a.resumed) dropEntry(a.newRef);
        await settleRollbackStore();
      }
    }
    if (restored) rec.pending = null;
    historyPush(rec, { op: 'activate', gen: target.gen, outcome: restored ? 'rolled-back' : 'interrupted', reason: `${code}: ${reason}`.slice(0, 200) });
    try { saveJournal(); } catch { /* resumed at the next check */ }
    return { state: restored ? 'rolled-back' : 'interrupted', code, reason, generation: target.gen, batches };
  };
  try {
    for (let i = 0; i < objects.length; i += batchSize) {
      let k = 0;
      for (const u of objects.slice(i, i + batchSize)) {
        if (i === 0 && k++ === Math.floor(Math.min(batchSize, objects.length) / 2)) failpoint('midBatch');
        const p = planOne(u, target);
        // An object of this generation whose rollback record cannot be read: its base is unknown —
        // never guessed, never skipped. The activation stops (and stays pending if not restorable).
        if (!p.ok && p.baseUnavailable) { baseLost = p.reason; break; }
        if (!p.ok) { refused.push({ id: u.id, reason: p.reason }); continue; }
        const d = contentDigest(p.record);
        expected.set(u.id, d);
        if (u.emailUnderstanding?.generation === target.gen && contentDigest(u.emailUnderstanding) === d) {
          applied.push({ u, newRef: u.previousRef, oldRef: null, oldSlot: null, resumed: true });
          continue;
        }
        if (u.emailUnderstanding?.generation === target.gen) {
          // Repair of a damaged record of this generation: its rollback record (the base) stays
          // as it is; only the damaged current record is replaced. Rare — held for undo.
          applied.push({ u, newRef: null, oldRef: null, oldSlot: null, before: u.emailUnderstanding });
          u.emailUnderstanding = p.record;
          continue;
        }
        const newRef = persisted.refs.get(u.id);
        if (!newRef) { refused.push({ id: u.id, reason: 'no durable rollback record' }); expected.delete(u.id); continue; }
        applied.push({ u, newRef, oldRef: u.previousRef ?? null, oldSlot: u.emailUnderstandingPrevious ?? null });
        adoptRef(newRef);
        u.previousRef = newRef;
        delete u.emailUnderstandingPrevious;
        u.emailUnderstanding = p.record;
      }
      if (baseLost) break;
      batches++;
      if (batches === 1 && objects.length > batchSize) failpoint('afterFirstBatch');
      await yieldTick();
      if (awaitHook) await awaitHook('betweenBatches');
    }
    if (baseLost) return fail('ROLLBACK_RECORD_UNAVAILABLE', baseLost);
    if (!expected.size) {
      await dropRefs(persisted.refs);
      if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'activation', target.gen);   // Phase 4J
      rec.pending = null;
      historyPush(rec, { op: 'activate', gen: target.gen, outcome: 'refused', reason: 'nothing extractable' });
      saveJournal();
      return { state: 'refused', code: 'NOTHING_EXTRACTABLE', refused: refused.length };
    }
    if (erasedNow(ownerId, ukoPrefix)) { await dropRefs(persisted.refs); return abortErased(ownerId, ukoPrefix, 'activation', target.gen); }   // Phase 4J: no await between this check and the save
    if (applied.length) ukoStore.saveUKO(applied[applied.length - 1].u);
    prof('planned', { planned: expected.size, batches });
    failpoint('afterApply');
    prof('applied');
    failpoint('flush');
    await ukoStore.flushUKOStore();
  } catch (err) {
    return fail('LOCAL_WRITE_FAILED', String(err?.message ?? err));
  }
  failpoint('afterFlush');
  prof('flushed');
  if (awaitHook) await awaitHook('storeMirror');
  const stored = failpoints.get('storeMirror') ? { ok: false, reason: 'failpoint' } : await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs });
  if (!stored.ok) return fail('MIRROR_NOT_CONFIRMED', stored.reason);
  prof('mirrored');
  if (failpoints.get('corruptLocal')) fs.writeFileSync(UKO_FILE, corruptForTests(fs.readFileSync(UKO_FILE, 'utf8'), ownerId, ukoPrefix, target.gen));
  if (failpoints.get('corruptMirror')) await __tamperLiveForTests(UKO_FILE, t => corruptForTests(t, ownerId, ukoPrefix, target.gen));
  const check = (id, u) => {
    const want = expected.get(id);
    if (!want) return null;
    if (!isGmailUko(u)) return `not a stored Gmail object: ${id.slice(0, 12)}`;
    if (u.emailUnderstanding?.generation !== target.gen) return `object not at the generation: ${id.slice(0, 12)}`;
    if (contentDigest(u.emailUnderstanding) !== want) return `content differs: ${id.slice(0, 12)}`;
    if (!u.previousRef || u.emailUnderstandingPrevious) return `rollback reference missing: ${id.slice(0, 12)}`;
    return true;
  };
  const local = await verifyStream(feedLocal, ownerId, ukoPrefix, expected, check);
  if (!local.ok) return fail('VERIFY_LOCAL_FAILED', local.problem);
  let mirror = { ok: true, skipped: 'not-configured' };
  if (mirrorConfigured() && stored.mirrored && verifyMirror) {
    mirror = await verifyStream(feedMirror, ownerId, ukoPrefix, expected, check);
    if (!mirror.ok) return fail('VERIFY_MIRROR_FAILED', mirror.problem);
  }
  prof('verified');
  failpoint('beforeCommit');
  if (awaitHook) await awaitHook('beforeCommit');
  if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'activation', target.gen);   // Phase 4J
  if (!repair) { rec.previous = prior; rec.rollbackAvailable = true; }
  rec.active = { ...target, digest: planDigest(expected), objects: expected.size, refused: refused.length, verifiedAt: new Date().toISOString() };
  rec.pending = null;
  historyPush(rec, { op: repair ? 'repair' : 'activate', gen: target.gen, outcome: 'active', objects: expected.size, refused: refused.length, batches, rollbackStore: true });
  rec.scrubPending = { op: repair ? 'repair' : 'activate', gen: target.gen, since: new Date().toISOString(), attempts: 0 };   // Phase 4I
  saveJournal();
  const committed = await awaitMirrored(JOURNAL_FILE, { timeoutMs: mirrorWaitMs });
  // Superseded rollback records (the generation before the previous one) go only once the commit
  // is durable in the mirror; otherwise they stay (unreferenced → collected later), harmless.
  let superseded = 0;
  if (committed.ok) {
    for (const a of applied) { if (!a.resumed && a.oldRef && a.oldRef.key !== a.newRef?.key) { dropEntry(a.oldRef); superseded++; } if (a.newRef) unpinRef(a.newRef); }
    for (const r of persisted.refs.values()) unpinRef(r);
    await settleRollbackStore();
  }
  prof('committed');
  // Phase 4I: only once the commit is durable in the mirror — otherwise the scrub stays pending
  const scrub = committed.ok ? await scrubAfterCommit(rec, ownerId, ukoPrefix) : { ok: false, deferred: 'commit not confirmed in the mirror' };
  return {
    scrub,
    state: 'active', generation: target.gen, extractor: target.extractor, at: target.at,
    objects: objects.length, changed: applied.length, refused: refused.length, refusedReasons: refused.slice(0, 20),
    verified: { local: local.checked, mirror: mirror.ok ? (mirror.checked ?? mirror.skipped) : false },
    journalMirrored: committed.ok, repair: repair === true, batches, batchSize,
    rollbackStore: { records: persisted.refs.size, segments: persisted.files.size, persistMs, superseded },
  };
}

/**
 * Rollback when previous generations live in the rollback store (after the durable intent):
 * every object of the active generation must hold a readable rollback record of the target
 * generation — otherwise nothing changes (no record is silently skipped). The records being
 * replaced are first stashed (encrypted, durable) so an undo can restore them; then batches
 * swap records in, verify, commit; consumed and stashed records go after the commit.
 */
async function rollbackWithRollbackStore({ rec, from, to, objects, ownerId, ukoPrefix, verifyMirror }) {
  const genTo = to?.gen ?? null;
  const candidates = objects.filter(u => u.emailUnderstanding?.generation === from.gen);
  const lacking = candidates.filter(u => !(u.previousRef && (u.previousRef.gen ?? null) === genTo) && !(u.emailUnderstandingPrevious && (u.emailUnderstandingPrevious.generation ?? null) === genTo));
  if (lacking.length) {
    rec.pending = null; saveJournal();
    return { state: 'refused', code: 'NO_PREVIOUS_RECORDS', stamped: candidates.length, lacking: lacking.length };
  }
  const t0 = Date.now();
  const stash = await persistRollbackRecords(candidates, u => putPrevious(u, u.emailUnderstanding, { stash: true }), DEFAULT_BATCH);
  if (!stash.ok) {
    await dropRefs(stash.refs);
    if (stash.code === 'SOURCE_ERASED' || erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'rollback', genTo);   // Phase 4J
    rec.pending = null; saveJournal();
    return { state: 'refused', code: stash.code, reason: stash.reason };
  }
  const persistMs = Date.now() - t0;
  const swapped = [], expected = new Map();
  const undo = async (code, reason) => {
    if (erasedNow(ownerId, ukoPrefix)) { await dropRefs(stash.refs); return abortErased(ownerId, ukoPrefix, 'rollback', genTo); }   // Phase 4J
    let restorable = true;
    for (const s of swapped.reverse()) {
      let cur;
      try { cur = loadPrevious(s.u, s.stashRef); } catch { restorable = false; break; }
      s.u.emailUnderstanding = cur;
      if (s.oldRef) { s.u.previousRef = s.oldRef; adoptRef(s.oldRef); }
      if (s.oldSlot) s.u.emailUnderstandingPrevious = s.oldSlot;
      ukoStore.saveUKO(s.u);
    }
    let ok = restorable;
    if (restorable) {
      // The stash is the only copy of the records being replaced: it goes only after the restored
      // store is durable locally and in the mirror (otherwise it stays, unreferenced).
      try { await ukoStore.flushUKOStore(); } catch { ok = false; }
      const m = ok ? await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs }) : { ok: false };
      if (ok && m.ok && !failpoints.get('storeMirror')) await dropRefs(stash.refs);
    }
    if (ok) rec.pending = null;
    historyPush(rec, { op: 'rollback', gen: genTo ?? 'sync', outcome: ok ? 'failed' : 'interrupted', reason: `${code}: ${reason}`.slice(0, 200) });
    try { saveJournal(); } catch { /* resumed at the next check */ }
    return { state: ok ? 'failed' : 'interrupted', code, reason };
  };
  let loadMs = 0;
  for (let i = 0; i < candidates.length; i += DEFAULT_BATCH) {
    for (const u of candidates.slice(i, i + DEFAULT_BATCH)) {
      let prev;
      const l0 = Date.now();
      try { prev = u.previousRef ? loadPrevious(u, u.previousRef) : u.emailUnderstandingPrevious; }
      catch (err) { return undo('ROLLBACK_RECORD_UNAVAILABLE', String(err?.message ?? err)); }
      loadMs += Date.now() - l0;
      swapped.push({ u, stashRef: stash.refs.get(u.id), oldRef: u.previousRef ?? null, oldSlot: u.emailUnderstandingPrevious ?? null });
      u.emailUnderstanding = prev;
      delete u.previousRef;
      delete u.emailUnderstandingPrevious;
      expected.set(u.id, contentDigest(prev));
    }
    await yieldTick();
    if (awaitHook) await awaitHook('betweenBatches');
  }
  if (erasedNow(ownerId, ukoPrefix)) { await dropRefs(stash.refs); return abortErased(ownerId, ukoPrefix, 'rollback', genTo); }   // Phase 4J: no await between this check and the save
  if (swapped.length) ukoStore.saveUKO(swapped[swapped.length - 1].u);
  try { await ukoStore.flushUKOStore(); } catch (err) { return undo('LOCAL_WRITE_FAILED', String(err?.message ?? err)); }
  if (awaitHook) await awaitHook('storeMirror');
  const stored = failpoints.get('storeMirror') ? { ok: false, reason: 'failpoint' } : await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs });
  if (!stored.ok) return undo('MIRROR_NOT_CONFIRMED', stored.reason);
  const check = (id, u) => {
    const d = expected.get(id);
    if (!d) return null;
    if ((u.emailUnderstanding?.generation ?? null) !== genTo || contentDigest(u.emailUnderstanding) !== d) return `object not rolled back: ${id.slice(0, 12)}`;
    return true;
  };
  const local = await verifyStream(feedLocal, ownerId, ukoPrefix, expected, check);
  if (!local.ok) return undo('VERIFY_LOCAL_FAILED', local.problem);
  if (mirrorConfigured() && stored.mirrored && verifyMirror) {
    const v = await verifyStream(feedMirror, ownerId, ukoPrefix, expected, check);
    if (!v.ok) return undo('VERIFY_MIRROR_FAILED', v.problem);
  }
  if (awaitHook) await awaitHook('beforeCommit');
  if (erasedNow(ownerId, ukoPrefix)) return abortErased(ownerId, ukoPrefix, 'rollback', genTo);   // Phase 4J
  rec.active = to;
  rec.previous = null;
  rec.rollbackAvailable = false;
  rec.pending = null;
  historyPush(rec, { op: 'rollback', gen: genTo ?? 'sync', outcome: 'active', objects: swapped.length, rollbackStore: true });
  if (rollbackSidecarEnabled()) rec.scrubPending = { op: 'rollback', gen: genTo ?? 'sync', since: new Date().toISOString(), attempts: 0 };   // Phase 4I
  saveJournal();
  const committed = await awaitMirrored(JOURNAL_FILE, { timeoutMs: mirrorWaitMs });
  if (committed.ok) { for (const s of swapped) { if (s.oldRef) dropEntry(s.oldRef); } await dropRefs(stash.refs); }
  prof('committed');
  const scrub = !rec.scrubPending ? undefined : committed.ok ? await scrubAfterCommit(rec, ownerId, ukoPrefix) : { ok: false, deferred: 'commit not confirmed in the mirror' };
  return { state: 'rolled-back', to: genTo, objects: swapped.length, rollbackStore: { stashed: stash.refs.size, persistMs, loadMs }, ...(scrub ? { scrub } : {}) };
}

// ── Phase 4I prototype: privacy after activation and rollback ─────────────────
/**
 * After a commit is DURABLE (journal confirmed in the mirror): every local and mirror copy of the
 * store is rewritten as a stream so that no copy holds a record of this source other than the live
 * one — the record an activation just made "previous" (now only in the encrypted rollback store),
 * or the generation a rollback just removed — nor raw text / previous plaintext; copies take the
 * live record and the live (encrypted) rollback reference. Superseded mirror parts are deleted,
 * stale temp files removed, then every local and mirror copy is scanned.
 *
 * The pending scrub is recorded in the journal WITH the commit; it is cleared only when the scan
 * is clean, and resumed by checkGenerations otherwise (interruption, the mirror down, a copy that
 * cannot be rewritten). Nothing is ever deleted that the live store does not also hold: the
 * active generation is live and verified, the previous generation is in the encrypted rollback
 * store (confirmed durable before the commit), and a generation a rollback removed is regenerable
 * from the encrypted raw text (activation is deterministic). The resident objects provide the live
 * records on demand: no copy and no mailbox is held whole.
 */
async function scrubAfterCommit(rec, ownerId, ukoPrefix) {
  const t0 = Date.now();
  prof('scrubStart');
  if (coveredByErasure(ownerId, ukoPrefix)) return { ok: false, skipped: 'erased' };
  const objs = sourceObjects(ownerId, ukoPrefix);
  const byId = new Map(objs.map(u => [u.id, u]));
  const live = new Map(objs.map(u => [u.id, { rawRef: u.rawRef ?? null, previousRef: u.previousRef ?? null, euSha: u.emailUnderstanding != null ? sha(JSON.stringify(u.emailUnderstanding)) : null }]));
  const targets = targetsOf(ownerId, ukoPrefix);
  let scrub = null, scan = null, error = null;
  try {
    scrub = await scrubCopies(targets, live, async () => id => { const u = byId.get(id); return u?.emailUnderstanding != null ? JSON.stringify(u.emailUnderstanding) : null; }, { stillLive: () => !erasedNow(ownerId, ukoPrefix) });
    failpoint('afterScrubCopies');
    scan = await privacyScanTargets(targets, live);
  } catch (err) { error = String(err?.message ?? err).slice(0, 160); }
  if (erasedNow(ownerId, ukoPrefix)) { abortErased(ownerId, ukoPrefix, 'scrub', rec.scrubPending?.gen); return { ok: false, skipped: 'erased' }; }   // Phase 4J
  const ok = !error && scrub.ok && scan.ok;
  const problems = error ? [error] : [...scrub.problems, ...scan.problems].slice(0, 6);
  if (ok) rec.scrubPending = null;
  else if (rec.scrubPending) { rec.scrubPending.attempts = (rec.scrubPending.attempts ?? 0) + 1; rec.scrubPending.lastProblem = (problems[0] ?? 'incomplete').slice(0, 200); }
  historyPush(rec, { op: 'scrub', outcome: ok ? 'clean' : 'incomplete', ...(ok ? {} : { reason: (problems[0] ?? '').slice(0, 200) }) });
  try { saveJournal(); } catch { /* the pending scrub stays recorded from the commit */ }
  if (ok) await awaitMirrored(JOURNAL_FILE, { timeoutMs: mirrorWaitMs });
  prof('scrubDone');
  return { ok, ms: Date.now() - t0, problems,
    local: scrub?.local ?? null, mirror: scrub ? { rewritten: scrub.mirror?.rewritten ?? 0, partsDeleted: scrub.mirror?.partsDeleted ?? 0, bytesRead: scrub.mirror?.bytesRead ?? 0, bytesWritten: scrub.mirror?.bytesWritten ?? 0 } : null,
    counts: scrub?.counts ?? null, older: scrub?.older ?? null };
}

// ── Phase 4K prototype: cleanup after ordinary sync replacements ──────────────
// A Gmail sync that REPLACES a message stores the new version under a new object id and removes the
// old one (files/externalSources.js — not an erasure: no ledger entry). The old version then lives
// on in copies: the store's local backup, the mirror's preserved copies and superseded parts — and
// the Phase 4I scrub does not see it (it compares copies with the LIVE objects; this one has none).
// The sync reports the ids it removed (onVersionsSuperseded); for each Gmail source the cleanup is:
//   1. recorded DURABLY in the generation journal (syncScrubPending) at once, in the sync;
//   2. debounced per source — further syncs before it runs only update the record (coalesced);
//   3. run under the owner lock: the store (without the old versions) written and CONFIRMED in the
//      mirror first; then every local and mirror copy rewritten as a stream with one more rule — an
//      object of this source that is not live is REMOVED from the copy; superseded parts deleted;
//   4. verified: every copy scanned, and every object of the source in it must be live;
//   5. cleared only when clean; otherwise kept pending (attempts + the first problem) and retried
//      with backoff; resumed by checkGenerations at boot. Only while the rollback store is enabled.
let syncScrubDelayMs = 60_000;
/** TESTS ONLY — the debounce before a scheduled sync cleanup runs. */
export function __setSyncScrubDebounceForTests(ms) { syncScrubDelayMs = ms; }
const syncTimers = new Map();     // key → timer (one per source: coalescing)
const syncRuns = new Set();       // cleanups in flight
const syncStats = { noted: 0, scheduled: 0, coalesced: 0, runs: 0 };
/** TESTS ONLY — counters (no content). */
export function __syncScrubStatsForTests() { return { ...syncStats, timers: syncTimers.size, running: syncRuns.size }; }
/** TESTS ONLY — wait until no sync cleanup is scheduled or running. */
export async function __awaitSyncScrubsForTests(timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while ((syncTimers.size || syncRuns.size) && Date.now() < end) { await Promise.allSettled([...syncRuns]); await new Promise(r => setTimeout(r, 20)); }
  return { timers: syncTimers.size, running: syncRuns.size };
}

function noteSuperseded({ ownerId, ukoPrefix, removedIds }) {
  if (!rollbackSidecarEnabled() || !removedIds?.length) return;
  // Phase 4L: a sync that resumed after an account purge / disconnect of this source never
  // records a cleanup for it (the record would name the erased owner; the erasure scrubbed every copy).
  if (erasedNow(ownerId, ukoPrefix)) return;
  syncStats.noted++;
  const key = keyOf(ownerId, ukoPrefix);
  let rec = journal.get(key);
  if (!rec) { rec = { ownerId, ukoPrefix, active: null, previous: null, pending: null, stale: null, rollbackAvailable: false, history: [] }; journal.set(key, rec); }
  const now = new Date().toISOString();
  const was = rec.syncScrubPending;
  rec.syncScrubPending = { since: was?.since ?? now, lastAt: now, superseded: (was?.superseded ?? 0) + removedIds.length, attempts: was?.attempts ?? 0 };
  try { saveJournal(); } catch { /* the record stands in memory; the timer still runs */ }
  scheduleSyncScrub(ownerId, ukoPrefix);
}
onVersionsSuperseded(noteSuperseded);

function scheduleSyncScrub(ownerId, ukoPrefix, delayMs = syncScrubDelayMs) {
  const key = keyOf(ownerId, ukoPrefix);
  if (syncTimers.has(key)) { syncStats.coalesced++; return; }
  syncStats.scheduled++;
  const t = setTimeout(() => {
    syncTimers.delete(key);
    const run = runSyncScrub({ ownerId, ukoPrefix }).then(r => {
      const rec = journal.get(key);
      if (!r.ok && !r.skipped && rec?.syncScrubPending) {
        const n = rec.syncScrubPending.attempts ?? 1;
        if (n <= 8) scheduleSyncScrub(ownerId, ukoPrefix, Math.min(30 * 60_000, syncScrubDelayMs * 2 ** n));
      }
    }, () => { /* the record stays pending: resumed by the next check */ });
    syncRuns.add(run);
    run.finally(() => syncRuns.delete(run));
  }, delayMs);
  t.unref?.();
  syncTimers.set(key, t);
}

/** Run one source's pending sync cleanup now (under the owner lock). */
export function runSyncScrub({ ownerId, ukoPrefix }) {
  return runWithDataClass(GMAIL_CLASS, () => withExternalOwnerLock(ownerId, () => syncScrubLocked(ownerId, ukoPrefix)));
}

async function syncScrubLocked(ownerId, ukoPrefix) {
  const key = keyOf(ownerId, ukoPrefix);
  const rec = journal.get(key);
  if (!rec?.syncScrubPending) return { ok: true, nothing: true };
  if (!rollbackSidecarEnabled()) return { ok: false, skipped: 'disabled' };
  syncStats.runs++;
  if (erasedNow(ownerId, ukoPrefix)) { abortErased(ownerId, ukoPrefix, 'sync cleanup', null); return { ok: false, skipped: 'erased' }; }
  const t0 = Date.now();
  prof('syncScrubStart');
  const incomplete = (code, problems) => {
    rec.syncScrubPending.attempts = (rec.syncScrubPending.attempts ?? 0) + 1;
    rec.syncScrubPending.lastProblem = `${code}: ${problems[0] ?? ''}`.slice(0, 200);
    historyPush(rec, { op: 'syncScrub', outcome: 'incomplete', reason: rec.syncScrubPending.lastProblem });
    try { saveJournal(); } catch { /* pending stays recorded */ }
    prof('syncScrubDone');
    return { ok: false, code, problems: problems.slice(0, 6), ms: Date.now() - t0 };
  };
  // 1. the store without the superseded versions, written and confirmed in the mirror
  try { await ukoStore.flushUKOStore(); } catch (err) { return incomplete('LOCAL_WRITE_FAILED', [String(err?.message ?? err)]); }
  if (awaitHook) await awaitHook('syncScrubStore');
  const stored = failpoints.get('syncStoreMirror') ? { ok: false, reason: 'failpoint' } : await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs });
  if (!stored.ok) return incomplete('MIRROR_NOT_CONFIRMED', [String(stored.reason)]);
  // 2. every copy: superseded (non-live) objects of the source removed; live ones as in Phase 4I
  const objs = sourceObjects(ownerId, ukoPrefix);
  const byId = new Map(objs.map(u => [u.id, u]));
  const live = new Map(objs.map(u => [u.id, { rawRef: u.rawRef ?? null, previousRef: u.previousRef ?? null, euSha: u.emailUnderstanding != null ? sha(JSON.stringify(u.emailUnderstanding)) : null }]));
  const targets = targetsOf(ownerId, ukoPrefix);
  let scrub, scan;
  try {
    scrub = await scrubCopies(targets, live, async () => id => { const u = byId.get(id); return u?.emailUnderstanding != null ? JSON.stringify(u.emailUnderstanding) : null; },
      { stillLive: () => !erasedNow(ownerId, ukoPrefix), dropNonLive: true });
    failpoint('afterSyncScrubCopies');
    scan = await privacyScanTargets(targets, live, { requireLive: true });
  } catch (err) { return incomplete('SCRUB_FAILED', [String(err?.message ?? err).slice(0, 160)]); }
  if (erasedNow(ownerId, ukoPrefix)) { abortErased(ownerId, ukoPrefix, 'sync cleanup', null); return { ok: false, skipped: 'erased' }; }
  if (!scrub.ok || !scan.ok) return incomplete('SCRUB_INCOMPLETE', [...scrub.problems, ...scan.problems]);
  // 3. clean everywhere: the pending cleanup is cleared
  const superseded = rec.syncScrubPending.superseded;
  rec.syncScrubPending = null;
  historyPush(rec, { op: 'syncScrub', outcome: 'clean', superseded, versionsRemoved: scrub.counts.versionsRemoved });
  saveJournal();
  await awaitMirrored(JOURNAL_FILE, { timeoutMs: mirrorWaitMs });
  prof('syncScrubDone');
  return { ok: true, ms: Date.now() - t0, superseded, versionsRemoved: scrub.counts.versionsRemoved, local: scrub.local,
    mirror: { rewritten: scrub.mirror?.rewritten ?? 0, partsDeleted: scrub.mirror?.partsDeleted ?? 0, bytesRead: scrub.mirror?.bytesRead ?? 0, bytesWritten: scrub.mirror?.bytesWritten ?? 0 } };
}

/** Privacy scan for one source where every object of the source in a copy must be live (Phase 4K). */
export function syncPrivacyScan({ ownerId, sourceId }) {
  checkArgs(ownerId, sourceId);
  const { ukoPrefix } = sourcePrefixes(sourceId);
  return runWithDataClass(GMAIL_CLASS, () => {
    const objs = sourceObjects(ownerId, ukoPrefix);
    const live = new Map(objs.map(u => [u.id, { rawRef: u.rawRef ?? null, previousRef: u.previousRef ?? null, euSha: u.emailUnderstanding != null ? sha(JSON.stringify(u.emailUnderstanding)) : null }]));
    return privacyScanTargets(targetsOf(ownerId, ukoPrefix), live, { requireLive: true });
  });
}

// ── startup / on-demand check ─────────────────────────────────────────────────
const versionLess = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0; }
  return false;
};
/** Objects of a source BEHIND its active generation (an older generation restored). */
function behindActive(objects, active) {
  if (!active) return [];
  return objects.filter(u => {
    const r = u.emailUnderstanding;
    if (r?.generation) return r.generation !== active.gen;
    // Unstamped = produced by a sync. Current only if made by the generation's extractor or later.
    return versionLess(r?.extractor?.version ?? '0', active.extractor);
  });
}

/**
 * For every journal record: resume a pending operation; detect a source whose objects are
 * BEHIND the active generation (a stale copy restored at boot, a deploy overlap) and repair
 * it deterministically when the running extractor is the generation's — otherwise mark it
 * STALE (reported by extractionStatus; never presented as current). Prunes erased sources.
 */
export async function checkGenerations({ repair = true } = {}) {
  const out = [];
  for (const rec of [...journal.values()]) {
    const { ownerId, ukoPrefix } = rec;
    const r = await runWithDataClass(GMAIL_CLASS, () => withExternalOwnerLock(ownerId, async () => {
      if (sourceErased(ownerId, ukoPrefix)) {
        journal.delete(keyOf(ownerId, ukoPrefix)); saveJournal();
        return { action: 'pruned' };
      }
      const objects = sourceObjects(ownerId, ukoPrefix);
      if (rec.pending?.op === 'activate') return { action: 'resumed', result: await activateLocked({ ownerId, ukoPrefix, at: rec.pending.target.at, verifyMirror: true, repair: rec.pending.repair === true }) };
      if (rec.pending?.op === 'rollback') { rec.pending = null; saveJournal(); return { action: 'resumed-rollback', result: await rollbackLocked({ ownerId, ukoPrefix, verifyMirror: true }) }; }
      // Phase 4I: a scrub left pending (interrupted, the mirror down, a copy not rewritable)
      if (rec.scrubPending && rollbackSidecarEnabled()) { const sc = await scrubAfterCommit(rec, ownerId, ukoPrefix); if (!rec.syncScrubPending || !sc.ok) return { action: sc.ok ? 'scrubbed' : 'scrub-incomplete', result: sc }; }
      // Phase 4K: a cleanup after sync replacements left pending (restart, the mirror down, a copy not rewritable)
      if (rec.syncScrubPending && rollbackSidecarEnabled()) { const ss = await syncScrubLocked(ownerId, ukoPrefix); return { action: ss.ok ? 'sync-scrubbed' : 'sync-scrub-incomplete', result: ss }; }
      const behind = behindActive(objects, rec.active);
      if (!behind.length) { if (rec.stale) { rec.stale = null; saveJournal(); } return { action: 'ok' }; }
      if (repair && rec.active.extractor === EXTRACTOR.version) {
        console.warn(`[GMAIL] extraction generation: ${behind.length} object(s) behind the active generation (an older copy was restored) — repairing`);
        return { action: 'repaired', behind: behind.length, result: await activateLocked({ ownerId, ukoPrefix, at: rec.active.at, verifyMirror: true, repair: true }) };
      }
      rec.stale = { since: new Date().toISOString(), behind: behind.length, reason: rec.active.extractor === EXTRACTOR.version ? 'repair disabled' : `the running extractor (${EXTRACTOR.version}) cannot reproduce generation ${rec.active.gen} (${rec.active.extractor})` };
      saveJournal();
      console.warn(`[GMAIL] extraction generation STALE: ${behind.length} object(s) behind ${rec.active.gen}; ${rec.stale.reason}`);
      return { action: 'stale', behind: behind.length };
    }));
    out.push({ ownerKey: rec.ownerId, ...r });
  }
  return out;
}

/** Internal status for one source (no content). */
export function extractionStatus({ ownerId, sourceId } = {}) {
  checkArgs(ownerId, sourceId);
  const rec = journal.get(keyOf(ownerId, sourcePrefixes(sourceId).ukoPrefix));
  return rec ? { active: rec.active, previous: rec.previous, pending: rec.pending, stale: rec.stale, scrubPending: rec.scrubPending ?? null, syncScrubPending: rec.syncScrubPending ?? null, history: rec.history } : { active: null, previous: null, pending: null, stale: null, scrubPending: null, syncScrubPending: null, history: [] };
}

let checkTimer = null;
/** Boot: run checkGenerations once shortly after start (only when the journal has records). */
export function scheduleGenerationCheck(delayMs = 3_000) {
  if (checkTimer || !journal.size) return;
  checkTimer = setTimeout(() => {
    checkTimer = null;
    checkGenerations().then(r => { const n = r.filter(x => x.action !== 'ok').length; if (n) console.log(`[GMAIL] extraction generations checked: ${JSON.stringify(r.map(x => x.action))}`); })
      .catch(err => console.warn(`[GMAIL] extraction generation check failed: ${err?.message ?? err}`));
  }, delayMs);
  checkTimer.unref?.();
}
scheduleGenerationCheck();
