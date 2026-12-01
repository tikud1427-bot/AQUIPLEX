/**
 * Gmail Phase 4H (2026-11-29, PROTOTYPE) — what the two migration paths share, WITHOUT importing
 * the UKO store (files/ukoStore.js loads the whole store when imported; the offline path must
 * never do that): the migration journal, streaming verification of a stored copy, the streaming
 * copy rewriter, the local + mirror scrub and the privacy scan.
 *
 *   in-process: connect/gmail/emailStorageMigration.js  (inside the API, per source, owner lock)
 *   offline:    connect/gmail/emailStorageMigrationOffline.js  (before the API loads the store;
 *               the store streamed file → file; for stores the API process cannot hold)
 *
 * A "target" set is Map(ownerId → Set(ukoPrefix)): the Gmail sources a pass concerns.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createDebouncedWriter, loadJsonFile, wrapStore, unwrapStore } from '../../core/atomicStore.js';
import { dataPath } from '../../core/dataDir.js';
import { mirrorConfigured, rewriteMirrorCopiesStreaming, scanMirrorCopiesStreaming } from '../../core/mongoMirror.js';
import { createObjectScanner, feedFile } from '../../core/jsonStoreScanner.js';
import { listErasures } from '../../files/erasureLedger.js';
import { tempPid, staleTemp, deleteStaleTempFiles } from '../../files/storeTempFiles.js';

export const GMAIL_CLASS = 'external:gmail';
export const MIGRATION_FILE = dataPath('.aqua-gmail-storage-migration.json');
export const UKO_FILE = dataPath('.aqua-uko.json');
export const UKO_NAME = path.basename(UKO_FILE);
const SCHEMA = 1;
const HISTORY = 20;
export const sha = s => crypto.createHash('sha256').update(s).digest('hex');

export class MigrationError extends Error { constructor(code, message) { super(message); this.code = code; } }

// ── journal ───────────────────────────────────────────────────────────────────
/** key → { ownerId, ukoPrefix, state: 'migrating'|'complete', phase: 'move'|'scrub'|null, ... } */
export const journal = new Map();
let journalWriteError = null;
export const keyOf = (ownerId, ukoPrefix) => `${ownerId}\u0000${ukoPrefix}`;
(() => {
  const parsed = loadJsonFile(MIGRATION_FILE, { label: 'gmail-storage-migration' });
  if (parsed == null) return;
  const { data } = unwrapStore(parsed, { expected: SCHEMA, file: MIGRATION_FILE, label: 'gmail-storage-migration' });
  for (const r of Array.isArray(data?.records) ? data.records : []) if (r?.ownerId && r?.ukoPrefix) journal.set(keyOf(r.ownerId, r.ukoPrefix), r);
})();
const writer = createDebouncedWriter(MIGRATION_FILE, { onError: err => { journalWriteError = err; }, onFlushed: () => { journalWriteError = null; } });
export function saveJournal() {
  journalWriteError = null;
  writer.schedule(() => JSON.stringify(wrapStore(SCHEMA, { records: [...journal.values()] })));
  writer.flush();
  if (journalWriteError) throw new MigrationError('JOURNAL_WRITE_FAILED', `migration journal write failed: ${journalWriteError.message ?? journalWriteError}`);
}
export const historyPush = (rec, h) => { rec.history = [...(rec.history ?? []), { ...h, at: new Date().toISOString() }].slice(-HISTORY); };

// ── predicates ────────────────────────────────────────────────────────────────
/** An erasure covers this source (or the whole owner). */
export const covered = (ownerId, ukoPrefix) => listErasures().some(e => e.ownerId === ownerId && (e.ukoPrefix ? ukoPrefix.startsWith(e.ukoPrefix) : (e.dataClass == null || e.dataClass === GMAIL_CLASS)));
export const holdsPlain = u => typeof u?.rawContent === 'string' || (u?.emailUnderstandingPrevious != null);
export const targetsOf = (ownerId, ukoPrefix) => new Map([[ownerId, new Set([ukoPrefix])]]);
const inTargets = (targets, ownerId, id) => {
  const ps = targets.get(ownerId);
  if (!ps || typeof id !== 'string') return false;
  for (const p of ps) if (id.startsWith(p)) return true;
  return false;
};
/** Scanner paths of the targets' objects (current and legacy store layouts). */
export const wantTargets = targets => k => (k.length === 4 && k[0] === 'data' && k[1] === 'owners' && inTargets(targets, k[2], k[3]))
  || (k.length === 3 && k[0] === 'owners' && inTargets(targets, k[1], k[2]));
const prefixesOf = targets => [...targets.values()].flatMap(s => [...s]);

// ── streaming verification ────────────────────────────────────────────────────
/**
 * Verify one stored copy of the store as a stream: `check(id, u)` → true (counts), null (not
 * planned), or a problem. Every planned id (expected.size) must be seen.
 */
export async function verifyStore(feed, targets, expected, check) {
  const seen = new Set();
  let problem = null;
  const sc = createObjectScanner({
    want: wantTargets(targets),
    onObject: (k, text) => {
      if (problem) return;
      const id = k[k.length - 1];
      let u;
      try { u = JSON.parse(text); } catch { problem = 'an object is not readable'; return; }
      const r = check(id, u);
      if (r === true) seen.add(id); else if (r) problem = r;
    },
  });
  try {
    const f = await feed(sc.write);
    if (f && f.ok === false) return { ok: false, problem: f.reason ?? 'not readable' };
    sc.end();
  } catch (err) { return { ok: false, problem: String(err?.message ?? err).slice(0, 160) }; }
  if (problem) return { ok: false, problem };
  if (seen.size !== expected.size) return { ok: false, problem: `${expected.size - seen.size} object(s) missing` };
  return { ok: true, checked: seen.size };
}

// ── SCRUB ─────────────────────────────────────────────────────────────────────
/**
 * Streaming rewriter for one copy of the store: the targets' objects that still hold plaintext
 * take the live object's reference when the content is the same (sha), and lose the plaintext
 * otherwise (counted); every other byte passes through unchanged. `live`: Map(id → {rawRef, previousRef}).
 */
/** A copy's active record is an OLDER generation than the live one (plaintext the live store no longer holds). */
const olderRecord = (u, l) => !!(l?.euSha && u?.emailUnderstanding != null && sha(JSON.stringify(u.emailUnderstanding)) !== l.euSha);

/**
 * `recordOf(id)` → the live object's active record (JSON text) or null: a copy whose active record
 * is an older generation (e.g. a backup made before an activation — that record is now the
 * PREVIOUS generation, or older) takes the live record and the live rollback reference, so a copy
 * holds no plaintext the live store does not hold. Unresolvable → counted (a scrub problem).
 */
export function makeCopyRewriter(targets, live, counts, emit, recordOf = () => null, { dropNonLive = false } = {}) {
  let changed = false;
  // Phase 4K: dropping an entry from a STREAM means dropping its key and one adjacent comma too.
  // Pass-through text is held back (a bounded tail) so the key that precedes a dropped object can
  // be cut; when the dropped entry was the first of its map, the comma AFTER it goes instead.
  let hold = '';
  let stripComma = false;
  const HOLD_MAX = 64 * 1024, HOLD_KEEP = 4 * 1024;
  const flushHold = () => { if (hold) { emit(hold); hold = ''; } };
  const out = t => { flushHold(); emit(t); };
  const pass = t => {
    if (stripComma) {
      const m = t.match(/^\s*,/);
      if (m) { t = t.slice(m[0].length); stripComma = false; }
      else if (/\S/.test(t)) stripComma = false;          // '}' — the dropped entry was the map's only one
    }
    hold += t;
    if (hold.length > HOLD_MAX) { emit(hold.slice(0, hold.length - HOLD_KEEP)); hold = hold.slice(-HOLD_KEEP); }
  };
  const dropEntry = id => {
    const m = hold.match(/(,?)\s*("(?:[^"\\]|\\.)*")\s*:\s*$/);
    if (!m || JSON.parse(m[2]) !== id) throw new Error('the entry key of a superseded object could not be located');
    hold = hold.slice(0, hold.length - m[0].length);
    if (!m[1]) stripComma = true;
    counts.versionsRemoved = (counts.versionsRemoved ?? 0) + 1;
    changed = true;
  };
  const sc = createObjectScanner({
    want: wantTargets(targets),
    onObject: (k, text) => {
      const id = k[k.length - 1];
      if (dropNonLive && !live.has(id)) { dropEntry(id); return; }
      const emit = out;
      const l = live.get(id);
      const quick = text.includes('"rawContent"') || text.includes('"emailUnderstandingPrevious"');
      if (!quick && !l?.euSha) { emit(text); return; }
      const u = JSON.parse(text);
      const older = olderRecord(u, l);
      if (!holdsPlain(u) && !older) { emit(text); return; }
      if (older) {
        const rec = recordOf(k[k.length - 1]);
        if (rec != null) {
          u.emailUnderstanding = JSON.parse(rec);
          if (l.previousRef) u.previousRef = l.previousRef; else delete u.previousRef;
          counts.recordsReplaced++;
        } else counts.recordsUnresolved++;
      }
      if (typeof u.rawContent === 'string') {
        if (l?.rawRef && sha(u.rawContent) === l.rawRef.sha) { u.rawRef = l.rawRef; counts.rawReferenced++; }
        else { u.rawUnavailable = 'migrated'; counts.rawRemoved++; }
        delete u.rawContent;
      }
      if (u.emailUnderstandingPrevious != null) {
        if (l?.previousRef && sha(JSON.stringify(u.emailUnderstandingPrevious)) === l.previousRef.sha) { u.previousRef = l.previousRef; counts.previousReferenced++; }
        else counts.previousRemoved++;
        delete u.emailUnderstandingPrevious;
      }
      changed = true;
      emit(JSON.stringify(u));
    },
    onPass: pass,
  });
  return { write: t => sc.write(t), end: () => { sc.end(); flushHold(); return { changed }; } };
}

/** A streaming collector: ids of target objects whose active record is older than the live one. */
function makeOlderCollector(targets, live, into) {
  const sc = createObjectScanner({
    want: wantTargets(targets),
    onObject: (k, text) => { const id = k[k.length - 1]; const l = live.get(id); if (l?.euSha && olderRecord(JSON.parse(text), l)) into.add(id); },
  });
  return { write: t => sc.write(t), end: () => { sc.end(); return into.size; } };
}

// store temp files: names and staleness live in files/storeTempFiles.js (shared with erasure)
export { tempPid, deleteStaleTempFiles };

/** Local copies of the store a scrub rewrites (everything named `.aqua-uko.json.*` except temp files). */
export function localCopyNames() {
  try { return fs.readdirSync(path.dirname(UKO_FILE)).filter(n => n.startsWith(`${UKO_NAME}.`) && tempPid(n) == null && !n.endsWith('.tmp')); } catch { return []; }
}

// ── scrub test seams (Phase 4I) ──
const scrubFailpoints = new Map();
/** TESTS ONLY — at scrub step `name` ('localWrite' | 'afterLocalScrub' | 'afterMirrorScrub'): 'throw', 'exit', or a function. */
export function __setScrubFailpointForTests(name, action = 'throw') { if (action) scrubFailpoints.set(name, action); else scrubFailpoints.delete(name); }
function scrubFailpoint(name) {
  const a = scrubFailpoints.get(name);
  if (!a) return;
  if (typeof a === 'function') { a(name); return; }
  if (a === 'exit') { process.stdout.write(`\n[failpoint] exit at ${name}\n`); process.exit(86); }
  throw Object.assign(new Error(`failpoint ${name}`), { code: 'FAILPOINT' });
}

let scrubAwaitHook = null;
/** TESTS ONLY — an async hook run right before a rewritten local copy is renamed (e.g. a purge completing there). */
export function __setScrubAwaitHookForTests(fn) { scrubAwaitHook = typeof fn === 'function' ? fn : null; }
export class ErasedDuringScrub extends Error { constructor() { super('the source was erased during the scrub'); this.code = 'ERASED_DURING_SCRUB'; } }

/**
 * Rewrite one local file as a stream (atomic: temp + fsync + rename). Phase 4J: `stillLive()` is
 * checked synchronously IMMEDIATELY before the rename — a purge scrubs local copies only after it
 * has recorded its erasure, so a copy read before the purge is never renamed over the purge's result.
 */
export async function rewriteLocalFile(file, makeRewriter, stillLive = null) {
  const tmp = `${file}.scrub.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  let result;
  try {
    const rw = makeRewriter(t => { if (t) fs.writeSync(fd, t); });
    await feedFile(fs, file, t => rw.write(t));
    result = rw.end();
    if (result.changed) scrubFailpoint('localWrite');      // tests: a disk failure before the rename
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
  fs.closeSync(fd);
  if (result.changed && scrubAwaitHook) await scrubAwaitHook('beforeLocalRename', file);
  if (result.changed && stillLive && !stillLive()) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw new ErasedDuringScrub(); }
  if (result.changed) fs.renameSync(tmp, file); else fs.unlinkSync(tmp);
  return result;
}

/** For a file that cannot be parsed: could it hold the targets' plaintext? (conservative, streamed) */
export async function mayHoldPlain(file, targets) {
  const prefixes = prefixesOf(targets);
  let hitPrefix = false, hitField = false, tail = '';
  try {
    await feedFile(fs, file, t => {
      const s = tail + t;
      if (!hitPrefix && prefixes.some(p => s.includes(`"${p}`))) hitPrefix = true;
      if (s.includes('"rawContent"') || s.includes('"emailUnderstandingPrevious"')) hitField = true;
      tail = s.slice(-64);
    });
  } catch { return true; }
  return hitPrefix && hitField;
}

/**
 * Scrub every local and mirror copy of the store for the targets (see makeCopyRewriter).
 * `live`: Map(id → { rawRef, previousRef, euSha }); `loadRecords(ids)` → Promise<(id) → text|null>,
 * the live active records of the ids whose copies hold an older one (found by a first scan).
 */
export async function scrubCopies(targets, live, loadRecords = async () => () => null, { stillLive = null, dropNonLive = false } = {}) {
  const counts = { rawReferenced: 0, rawRemoved: 0, previousReferenced: 0, previousRemoved: 0, recordsReplaced: 0, recordsUnresolved: 0, versionsRemoved: 0 };
  const problems = [];
  const dir = path.dirname(UKO_FILE);
  const local = { scanned: 0, rewritten: 0, unscrubbable: [], tempDeleted: 0 };
  // 1. which objects' copies hold an older active record (local copies + the mirror's)
  const older = new Set();
  const olderIn = new Map();       // local copy → how many older records it holds (a failed rewrite of it is a problem)
  for (const n of localCopyNames()) {
    const mine = new Set();
    const c = makeOlderCollector(targets, live, mine);
    try { await feedFile(fs, path.join(dir, n), t => c.write(t)); c.end(); } catch { /* unreadable: handled below */ }
    olderIn.set(n, mine.size);
    for (const id of mine) older.add(id);
  }
  if (mirrorConfigured()) {
    const s = await scanMirrorCopiesStreaming(UKO_FILE, () => makeOlderCollector(targets, live, older));
    if (!s.ok) problems.push(`mirror copies not examined (${s.reason})`);
  }
  const recordOf = older.size ? await loadRecords(older) : () => null;
  // 2. rewrite
  for (const n of localCopyNames()) {
    const file = path.join(dir, n);
    try { if (!fs.statSync(file).isFile()) continue; } catch { continue; }
    local.scanned++;
    try {
      const r = await rewriteLocalFile(file, emit => makeCopyRewriter(targets, live, counts, emit, recordOf, { dropNonLive }), stillLive);
      if (r.changed) local.rewritten++;
    } catch (err) {
      if (err?.code === 'ERASED_DURING_SCRUB') { problems.push('erased during the scrub: copies left to the erasure'); break; }
      // unreadable, or readable but not rewritable (a disk failure): a problem whenever the copy
      // may hold the targets' plaintext — raw/previous fields, or an older active record
      if ((olderIn.get(n) ?? 0) > 0 || await mayHoldPlain(file, targets)) { local.unscrubbable.push(n); problems.push(`local copy not rewritten and may hold plaintext: ${n}`); }
    }
  }
  scrubFailpoint('afterLocalScrub');
  // stale temp files of OTHER processes (this process's temp files do not outlive their write;
  // its own upload snapshots are released by the mirror)
  for (const n of fs.readdirSync(dir)) {
    if (!staleTemp(dir, n)) continue;
    try { fs.unlinkSync(path.join(dir, n)); local.tempDeleted++; } catch { /* gone */ }
  }
  let mirror = { ok: true, skipped: 'not-configured' };
  if (stillLive && !stillLive()) {
    // Phase 4J: erased meanwhile — the mirror's copies are the erasure's to scrub (same chain)
    mirror = { ok: false, skipped: 'erased' };
    if (!problems.some(p => p.startsWith('erased during the scrub'))) problems.push('erased during the scrub: copies left to the erasure');
  } else if (mirrorConfigured()) {
    mirror = await rewriteMirrorCopiesStreaming(UKO_FILE, emit => makeCopyRewriter(targets, live, counts, emit, recordOf, { dropNonLive }));
    if (!mirror.ok) problems.push(mirror.skipped ? `mirror copies not rewritten (${mirror.skipped})` : `mirror copies: ${mirror.unrewritable.map(x => `${x.id}: ${x.reason}`).join('; ') || mirror.error || 'incomplete'}`);
    scrubFailpoint('afterMirrorScrub');
  }
  if (counts.recordsUnresolved) problems.push(`${counts.recordsUnresolved} older record(s) in copies could not be replaced`);
  return { ok: problems.length === 0, local, mirror, counts, older: older.size, problems };
}

// ── privacy scan ──────────────────────────────────────────────────────────────
function makePlainCounter(targets, live, requireLive = false) {
  const r = { objects: 0, plain: 0, older: 0, notLive: 0 };
  const sc = createObjectScanner({
    want: wantTargets(targets),
    onObject: (k, text) => {
      r.objects++;
      if (requireLive && live && !live.has(k[k.length - 1])) { r.notLive++; return; }
      const l = live?.get(k[k.length - 1]);
      if (!l?.euSha && !text.includes('"rawContent"') && !text.includes('"emailUnderstandingPrevious"')) return;
      const u = JSON.parse(text);
      if (holdsPlain(u)) r.plain++;
      if (olderRecord(u, l)) r.older++;
    },
  });
  return { write: t => sc.write(t), end: () => { sc.end(); return r; } };
}
const plainProblem = (id, r) => (r.plain ? `${id}: ${r.plain} object(s) with plaintext` : r.older ? `${id}: ${r.older} object(s) with a record of another generation than the live one` : r.notLive ? `${id}: ${r.notLive} superseded (non-live) object(s) of the source` : null);

/**
 * Every local and mirror copy of the store, streamed: no target object may hold `rawContent` or
 * `emailUnderstandingPrevious`; no stale temp file of the store may remain; the mirror holds no
 * orphaned chunk part. { ok, local, mirror, problems }.
 */
export async function privacyScanTargets(targets, live = null, { requireLive = false } = {}) {
  const problems = [];
  const local = [];
  const dir = path.dirname(UKO_FILE);
  for (const n of [UKO_NAME, ...localCopyNames()]) {
    const file = path.join(dir, n);
    try { if (!fs.statSync(file).isFile()) continue; } catch { continue; }
    const c = makePlainCounter(targets, live, requireLive);
    try { await feedFile(fs, file, t => c.write(t)); const r = c.end(); local.push({ file: n, ...r }); const pr = plainProblem(n, r); if (pr) problems.push(pr); }
    catch { const may = await mayHoldPlain(file, targets); local.push({ file: n, unreadable: true, mayHoldPlain: may }); if (may) problems.push(`${n}: unreadable and may hold plaintext`); }
  }
  for (const n of fs.readdirSync(dir)) {
    if (staleTemp(dir, n)) problems.push(`stale temp file: ${n}`);
  }
  let mirror = [];
  if (mirrorConfigured()) {
    const m = await scanMirrorCopiesStreaming(UKO_FILE, () => makePlainCounter(targets, live, requireLive));
    if (!m.ok) problems.push(`mirror not scanned (${m.reason})`);
    mirror = m.docs ?? [];
    for (const d of mirror) {
      if (!d.complete) problems.push(`${d.id}: incomplete (cannot be scanned)`);
      else if (d.error) problems.push(`${d.id}: ${d.error}`);
      else if (plainProblem(d.id, d.result ?? {})) problems.push(plainProblem(d.id, d.result));
    }
    if (m.orphanParts) problems.push(`${m.orphanParts} orphaned chunk part(s) of the store remain`);
  }
  return { ok: problems.length === 0, local, mirror, problems };
}
