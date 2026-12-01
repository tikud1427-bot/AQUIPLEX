/**
 * AQUA Files — RAW-CONTENT SIDECAR for restricted Gmail objects (2026-11-29, Phase 4F PROTOTYPE).
 *
 * OFF BY DEFAULT and not wired into the production Gmail path: nothing changes until
 * enableRawSidecar({ vault }) is called (tests, benchmarks). With it on, a restricted Gmail
 * object's rendered message text (`rawContent`, ~55 % of the UKO store's bytes, read after
 * ingest only by re-extraction and evidence validation) leaves the resident object graph:
 *
 *   · it is sealed with the connector vault's contentCipher (AES-256-GCM, a subkey HKDF-derived
 *     for (owner, connection); AAD = owner + connection + object id) and kept in SEGMENT files
 *     `.aqua-graw-<ownerTag>-<sourceTag>-<n>.json` (≤ 128 messages each) in the data directory,
 *     written atomically (temp + rename) and mirrored like every store file — Mongo and every
 *     copy of a segment hold ciphertext only;
 *   · the resident object keeps `rawRef = { v, seg, sha, bytes }` (sha256 of the plaintext) and
 *     loads the text on demand (loadRaw), which checks the segment header (owner, source), the
 *     authenticated decryption (owner, connection, object id) and the plaintext sha — a
 *     reference copied to another owner, connection or object, or left stale, does not resolve.
 *
 * ORDER: dirty segments are written BEFORE the store snapshot that references them
 * (ukoStore.produceStore calls flushSync first), so a crash never leaves a reference to text
 * that is not on disk. Removed objects' entries are dropped at the next flush (a segment
 * left empty is deleted, locally and from the mirror — mirrorDeleteFile, copies included);
 * entries no object references any more (orphans) go with their segment's next write.
 * ERASURE: the erasure ledger (files/erasureLedger.js) covers segments by owner and source
 * prefix — a covered segment is deleted at boot and never decrypted, whatever copy restored it.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFileSync } from '../core/atomicStore.js';
import { dataPath } from '../core/dataDir.js';
import { mirrorWrite, mirrorDeleteFile } from '../core/mongoMirror.js';
import { listErasures } from './erasureLedger.js';
import { sourceTag as tagOfSource } from './externalIdentity.js';

export const SEGMENT_PREFIX = '.aqua-graw-';
/**
 * Phase 4G (2026-11-29, PROTOTYPE) — ROLLBACK records: previous extraction generations
 * (`emailUnderstandingPrevious`) kept out of the resident objects, in their OWN segments
 * (`.aqua-groll-…`), sealed with the vault's contentCipher purpose 'rollback' (a different
 * subkey and AAD from raw content: a record of one kind never opens as the other). Entry key
 * `<ukoId>|<generation or 'sync'>` (or `<ukoId>|stash:<gen>` for a rollback's own undo copy),
 * also the AAD object id — a record is bound to its owner, connection, object AND generation.
 * Resident objects keep `previousRef = { v, kind: 'prev', seg, key, sha, gen, bytes }`.
 * Entries an operation still needs (undo, recovery) are PINNED: orphan collection never drops
 * them until the operation commits and unpins them.
 */
export const ROLLBACK_PREFIX = '.aqua-groll-';
export const SEG_MAX = 128;
const SCHEMA = 1;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const ownerTag = ownerId => sha(`owner\u0000${ownerId}`).slice(0, 12);

let enabled = false, vault = null, rollbackOn = false;
/** Turn the prototype on (new Gmail saves move their text to segments) with the connector vault. */
export function enableRawSidecar({ vault: v, rollback = false } = {}) {
  if (!v || typeof v.contentCipher !== 'function') throw new TypeError('enableRawSidecar needs a connector vault');
  vault = v; enabled = true; rollbackOn = rollback === true;
}
/** Phase 4G prototype: previous extraction generations go to encrypted rollback segments. */
export const rollbackSidecarEnabled = () => enabled && rollbackOn;
/** Reading existing references needs only the vault. */
export function setRawSidecarVault(v) { vault = v; }
export const rawSidecarEnabled = () => enabled;
export function _resetRawSidecarForTests() { enabled = false; vault = null; rollbackOn = false; dirty.clear(); cache.clear(); refs.clear(); pendingDeletes.clear(); touched.clear(); pinned.clear(); fill.clear(); sealIndex.clear(); }

// ── state ─────────────────────────────────────────────────────────────────────
const dirty = new Map();          // file → segment doc to write
const cache = new Map();          // file → parsed segment (LRU, 2 entries)
const refs = new Map();           // file → Set(ukoId) referenced by resident objects
const pendingDeletes = new Set(); // files deleted locally, mirror delete not yet confirmed
const touched = new Set();        // files whose entries were dropped (their mirror copies need a scrub)
const pinned = new Set();         // `<file>\u0000<key>`: entries an operation still needs (never collected)
const sealIndex = new Map();      // Phase 4H: `raw:<oTag>-<sTag>` → Map(ukoId → segment file) for sealRaw lookups
const fill = new Map();           // rollback allocation: `<oTag>-<sTag>` → { n, count } of the open segment

const fileOf = name => dataPath(name);
function connectionOf(uko) {
  const sourceId = uko?.provenance?.external?.sourceId;
  if (typeof sourceId !== 'string' || !sourceId.startsWith('gmail:')) return null;
  return { sourceId, connectionId: sourceId.slice(sourceId.indexOf(':') + 1), sourceTag: tagOfSource(sourceId) };
}
function readSeg(file) {
  if (dirty.has(file)) return dirty.get(file);
  if (cache.has(file)) { const d = cache.get(file); cache.delete(file); cache.set(file, d); return d; }
  let d = null;
  try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { d = null; }
  if (!d?.__aqua || d.__aqua.schema !== SCHEMA || typeof d.data?.owner !== 'string') d = null;
  if (d) { cache.set(file, d); while (cache.size > 2) cache.delete(cache.keys().next().value); }
  return d;
}
const newSeg = (ownerId, sTag, n) => ({ __aqua: { schema: SCHEMA }, data: { owner: ownerId, sourceTag: sTag, seg: n, entries: {} } });
const refSet = file => { let s = refs.get(file); if (!s) refs.set(file, (s = new Set())); return s; };

/** Is (owner, source) covered by a recorded erasure? */
function erased(ownerId, sTag) {
  const prefix = `ext_${sTag}_`;
  return listErasures().some(e => e.ownerId === ownerId && (e.ukoPrefix ? prefix.startsWith(e.ukoPrefix) : true));
}
/** Is one object id covered (a resource erasure inside a live source)? */
function entryErased(ownerId, ukoId) {
  return listErasures().some(e => e.ownerId === ownerId && (e.ukoPrefix ? ukoId.startsWith(e.ukoPrefix) : true));
}

// ── write side ────────────────────────────────────────────────────────────────
/**
 * Move a restricted Gmail object's text into its segment (called by ukoStore.saveUKO when the
 * prototype is on). Leaves the object resident and unchanged when it cannot (no vault, no
 * Gmail source). Returns whether the text moved.
 */
export function putRaw(uko) {
  if (!enabled || !vault || typeof uko?.rawContent !== 'string') return false;
  const c = connectionOf(uko);
  if (!c || typeof uko.owner !== 'string') return false;
  const text = uko.rawContent;
  const digest = sha(text);
  const oTag = ownerTag(uko.owner);
  // same object, same text, already stored: nothing to write
  if (uko.rawRef?.sha === digest) {
    const d = readSeg(fileOf(uko.rawRef.seg));
    if (d?.data?.entries?.[uko.id]?.sha === digest) { delete uko.rawContent; refSet(fileOf(uko.rawRef.seg)).add(uko.id); return true; }
  }
  // choose a segment of this (owner, source) with room
  let n = 0, file;
  for (;; n++) {
    file = fileOf(`${SEGMENT_PREFIX}${oTag}-${c.sourceTag}-${n}.json`);
    const used = refs.get(file)?.size ?? 0;
    if (used < SEG_MAX) break;
  }
  const doc = readSeg(file) ?? newSeg(uko.owner, c.sourceTag, n);
  if (doc.data.owner !== uko.owner || doc.data.sourceTag !== c.sourceTag) throw new Error('raw sidecar: segment belongs to another owner or source');
  const env = vault.contentCipher({ ownerId: uko.owner, connectionId: c.connectionId }).seal(uko.id, text);
  doc.data.entries[uko.id] = { ...env, sha: digest, bytes: Buffer.byteLength(text, 'utf8') };
  dirty.set(file, doc);
  refSet(file).add(uko.id);
  uko.rawRef = { v: 1, seg: path.basename(file), sha: digest, bytes: Buffer.byteLength(text, 'utf8') };
  delete uko.rawContent;
  return true;
}

/** A resident object with a reference was removed: drop its entry at the next flush. */
export function dropRaw(uko) {
  if (uko?.previousRef?.seg) dropEntry(uko.previousRef);
  if (!uko?.rawRef?.seg) return;
  const file = fileOf(uko.rawRef.seg);
  refs.get(file)?.delete(uko.id);
  const doc = readSeg(file);
  if (doc?.data?.entries?.[uko.id]) { delete doc.data.entries[uko.id]; dirty.set(file, doc); touched.add(file); }
}

/** Account deletion: every segment of the owner goes (at the next flush). */
export function dropOwner(ownerKey) {
  const oTag = ownerTag(ownerKey);
  for (const f of listSegmentFiles()) {
    if (!path.basename(f).startsWith(`${SEGMENT_PREFIX}${oTag}-`) && !path.basename(f).startsWith(`${ROLLBACK_PREFIX}${oTag}-`)) continue;
    const doc = readSeg(f);
    if (doc && doc.data.owner !== ownerKey) continue;
    dirty.set(f, doc ? { ...doc, data: { ...doc.data, entries: {} } } : newSeg(ownerKey, 'x', 0));
    refs.delete(f);
    for (const k of [...pinned]) if (k.startsWith(`${f}\u0000`)) pinned.delete(k);
  }
}

/**
 * Write every dirty segment (atomic) and mirror it; delete a segment left empty, locally now and
 * in the mirror asynchronously (settleDeletes). Entries no resident object references are
 * dropped on the way (orphans: a removal that raced a crash, a stale copy). Synchronous: the
 * store's producer calls it before writing the snapshot that references these segments.
 */
export function flushSync() {
  let written = 0, deleted = 0;
  for (const [file, doc] of dirty) {
    const live = refs.get(file) ?? new Set();
    for (const id of Object.keys(doc.data.entries)) if (!live.has(id) && !pinned.has(`${file}\u0000${id}`)) { delete doc.data.entries[id]; touched.add(file); }
    if (!Object.keys(doc.data.entries).length) {
      try { fs.unlinkSync(file); } catch { /* never written */ }
      cache.delete(file);
      pendingDeletes.add(file);
      deleted++;
    } else {
      const json = JSON.stringify(doc);
      atomicWriteFileSync(file, json);
      mirrorWrite(file, json);
      // Keep the LRU bound here too (Phase 4G): a run of new segments — a rollback pre-pass, a
      // large sync — would otherwise keep every one of them parsed in memory. They are on disk.
      cache.delete(file); cache.set(file, doc);
      while (cache.size > 2) cache.delete(cache.keys().next().value);
      written++;
    }
  }
  dirty.clear();
  return { written, deleted };
}

/** Confirm the mirror deletions of emptied segments. { ok, results } (erasure completeness). */
export async function settleDeletes() {
  const results = [];
  for (const file of [...pendingDeletes]) {
    const r = await mirrorDeleteFile(file);
    results.push({ file: path.basename(file), ...r });
    if (r.ok) pendingDeletes.delete(file);
  }
  return { ok: results.every(r => r.ok), results };
}
/** Segments whose entries were dropped since the last call (mirror copies to scrub). */
export function takeTouched() { const t = [...touched].filter(f => !pendingDeletes.has(f) && fs.existsSync(f)); touched.clear(); return t; }

// ── rollback records (Phase 4G) ───────────────────────────────────────────────
const keyOfPrev = (ukoId, gen, stash) => `${ukoId}|${stash ? 'stash:' : ''}${gen ?? 'sync'}`;
function openRollbackSegment(uko, c) {
  const oTag = ownerTag(uko.owner);
  const fk = `${oTag}-${c.sourceTag}`;
  let f = fill.get(fk);
  if (!f) {
    let n = 0;
    for (;; n++) {
      const file = fileOf(`${ROLLBACK_PREFIX}${oTag}-${c.sourceTag}-${n}.json`);
      const d = readSeg(file);
      const count = d ? Object.keys(d.data.entries).length : 0;
      if (count < SEG_MAX) { f = { n, count }; break; }
    }
    fill.set(fk, f);
  }
  if (f.count >= SEG_MAX) { f.n++; f.count = 0; }
  return { file: fileOf(`${ROLLBACK_PREFIX}${oTag}-${c.sourceTag}-${f.n}.json`), n: f.n, f };
}
/**
 * Seal one extraction record into the rollback segments (dirty until flushSync) and return its
 * reference. The entry is PINNED: it survives orphan collection until unpinRef/dropEntry.
 * `stash`: a rollback's own undo copy of the record it replaces. Idempotent per key + content.
 */
export function putPrevious(uko, record, { stash = false } = {}) {
  if (!vault) throw new RawUnavailable('no vault');
  const c = connectionOf(uko);
  if (!c || typeof uko?.owner !== 'string') throw new RawUnavailable('not a Gmail object');
  // Phase 4J: an activation/rollback whose owner was purged while it awaited the mirror must not
  // seal that owner's records into new segments (erased content written back, even encrypted).
  if (erased(uko.owner, c.sourceTag) || entryErased(uko.owner, uko.id)) throw new RawUnavailable('erased');
  const json = JSON.stringify(record);
  const digest = sha(json);
  const gen = record?.generation ?? null;
  const key = keyOfPrev(uko.id, gen, stash);
  const { file, n, f } = openRollbackSegment(uko, c);
  const doc = readSeg(file) ?? newSeg(uko.owner, c.sourceTag, n);
  if (doc.data.owner !== uko.owner || doc.data.sourceTag !== c.sourceTag) throw new Error('rollback sidecar: segment belongs to another owner or source');
  const cipher = vault.contentCipher({ ownerId: uko.owner, connectionId: c.connectionId, purpose: 'rollback' });
  // reused only when sealed under the CURRENT key (Phase 4H: a resumed migration after a key
  // change re-seals what the old key sealed — the plaintext is still at hand)
  if (doc.data.entries[key]?.sha !== digest || doc.data.entries[key]?.k !== cipher.keyId) {
    if (!doc.data.entries[key]) f.count++;
    const env = cipher.seal(key, json);
    doc.data.entries[key] = { ...env, kind: 'prev', gen, sha: digest, bytes: Buffer.byteLength(json, 'utf8') };
    dirty.set(file, doc);
  }
  pinned.add(`${file}\u0000${key}`);
  return { v: 1, kind: 'prev', seg: path.basename(file), key, sha: digest, gen, bytes: Buffer.byteLength(json, 'utf8') };
}
/** The record a rollback reference names — every check of loadRaw, under purpose 'rollback'. Throws RawUnavailable. */
export function loadPrevious(uko, ref) {
  if (!ref || ref.v !== 1 || ref.kind !== 'prev' || typeof ref.seg !== 'string' || typeof ref.key !== 'string') throw new RawUnavailable('no rollback reference');
  if (!ref.seg.startsWith(ROLLBACK_PREFIX) || ref.seg.includes('/') || ref.seg.includes('\\')) throw new RawUnavailable('not a rollback segment');
  if (!ref.key.startsWith(`${uko.id}|`)) throw new RawUnavailable('reference names another object');
  const c = connectionOf(uko);
  if (!c) throw new RawUnavailable('not a Gmail object');
  if (!ref.seg.startsWith(`${ROLLBACK_PREFIX}${ownerTag(uko.owner)}-${c.sourceTag}-`)) throw new RawUnavailable('reference names another owner or source');
  if (erased(uko.owner, c.sourceTag) || entryErased(uko.owner, uko.id)) throw new RawUnavailable('erased');
  if (!vault) throw new RawUnavailable('no vault');
  const doc = readSeg(fileOf(ref.seg));
  if (!doc) throw new RawUnavailable('rollback segment missing');
  if (doc.data.owner !== uko.owner || doc.data.sourceTag !== c.sourceTag) throw new RawUnavailable('segment belongs to another owner or source');
  const entry = doc.data.entries?.[ref.key];
  if (!entry || entry.kind !== 'prev') throw new RawUnavailable('rollback entry missing');
  let json;
  try { json = vault.contentCipher({ ownerId: uko.owner, connectionId: c.connectionId, purpose: 'rollback' }).open(ref.key, entry); }
  catch (err) { throw new RawUnavailable(err?.code === 'KEY_MISMATCH' ? 'sealed under an unknown key' : 'does not open'); }
  if (sha(json) !== ref.sha || entry.sha !== ref.sha) throw new RawUnavailable('stale (content differs from the reference)');
  const record = JSON.parse(json);
  if ((record?.generation ?? null) !== (ref.gen ?? null)) throw new RawUnavailable('generation differs from the reference');
  return record;
}
/** A resident object now holds `ref` (counts as referenced). */
export function adoptRef(ref) { if (ref?.seg) refSet(fileOf(ref.seg)).add(ref.key); }
/** The operation that pinned `ref` no longer needs it (it stays while referenced). */
export function unpinRef(ref) { if (ref?.seg) pinned.delete(`${fileOf(ref.seg)}\u0000${ref.key}`); }
/** Remove a rollback entry now (superseded / consumed / erased): unpinned, unreferenced, dropped at the next flush. */
export function dropEntry(ref) {
  if (!ref?.seg) return;
  const file = fileOf(ref.seg);
  pinned.delete(`${file}\u0000${ref.key}`);
  refs.get(file)?.delete(ref.key);
  const doc = readSeg(file);
  if (doc?.data?.entries?.[ref.key]) { delete doc.data.entries[ref.key]; dirty.set(file, doc); touched.add(file); }
}
/** TESTS ONLY — forget parsed segments (the next read comes from disk). */
export function _dropSegmentCacheForTests() { cache.clear(); }
// ── existing-store migration (Phase 4H) ───────────────────────────────────────
/**
 * Seal an object's resident `rawContent` into a raw segment WITHOUT changing the object (the
 * migration swaps the reference in only after the segment is durable and verified). The entry is
 * PINNED until adoptRaw / unpinRef. Refused (RawUnavailable) for erased content. Idempotent: the
 * same text already sealed for this object is reused. Allocation counts entries (pinned ones too).
 */
export function sealRaw(uko) {
  if (!vault) throw new RawUnavailable('no vault');
  if (typeof uko?.rawContent !== 'string') throw new RawUnavailable('no resident text');
  const c = connectionOf(uko);
  if (!c || typeof uko.owner !== 'string') throw new RawUnavailable('not a Gmail object');
  if (erased(uko.owner, c.sourceTag) || entryErased(uko.owner, uko.id)) throw new RawUnavailable('erased');
  const text = uko.rawContent;
  const digest = sha(text);
  const bytes = Buffer.byteLength(text, 'utf8');
  const oTag = ownerTag(uko.owner);
  const fk = `raw:${oTag}-${c.sourceTag}`;
  let f = fill.get(fk);
  if (!f) {
    let n = 0;
    for (;; n++) {
      const d = readSeg(fileOf(`${SEGMENT_PREFIX}${oTag}-${c.sourceTag}-${n}.json`));
      const used = Math.max(d ? Object.keys(d.data.entries).length : 0, refs.get(fileOf(`${SEGMENT_PREFIX}${oTag}-${c.sourceTag}-${n}.json`))?.size ?? 0);
      if (used < SEG_MAX) { f = { n, count: used }; break; }
    }
    fill.set(fk, f);
  }
  // already sealed (a resumed migration): reuse when the stored entry carries the same text.
  // One pass over this source's segments builds an id → segment index; each lookup then reads
  // ONE segment (scanning every segment per object re-parsed ~1 MB files n × segments times:
  // measured 38 s of a 45 s migration at 1,367 messages). The entry's sha still decides.
  let idx = sealIndex.get(fk);
  if (!idx) {
    idx = new Map();
    for (let n = 0; ; n++) {
      const file = fileOf(`${SEGMENT_PREFIX}${oTag}-${c.sourceTag}-${n}.json`);
      const d = readSeg(file);
      if (!d) { if (n > f.n) break; continue; }
      for (const id of Object.keys(d.data.entries)) idx.set(id, file);
    }
    sealIndex.set(fk, idx);
  }
  const prior = idx.get(uko.id);
  const cipher = vault.contentCipher({ ownerId: uko.owner, connectionId: c.connectionId });
  const priorEntry = prior ? readSeg(prior)?.data?.entries?.[uko.id] : null;
  // reused only when the same text was sealed under the CURRENT key; otherwise re-sealed below
  if (priorEntry?.sha === digest && priorEntry.k === cipher.keyId) { pinned.add(`${prior}\u0000${uko.id}`); return { v: 1, seg: path.basename(prior), sha: digest, bytes }; }
  if (priorEntry) {
    // an entry of this object sealed under another key (or holding other text): replaced in place,
    // in the segment it already lives in — no duplicate, no stale ciphertext left behind
    const pdoc = readSeg(prior);
    pdoc.data.entries[uko.id] = { ...cipher.seal(uko.id, text), sha: digest, bytes };
    dirty.set(prior, pdoc);
    pinned.add(`${prior}\u0000${uko.id}`);
    return { v: 1, seg: path.basename(prior), sha: digest, bytes };
  }
  if (f.count >= SEG_MAX) { f.n++; f.count = 0; }
  const file = fileOf(`${SEGMENT_PREFIX}${oTag}-${c.sourceTag}-${f.n}.json`);
  const doc = readSeg(file) ?? newSeg(uko.owner, c.sourceTag, f.n);
  if (doc.data.owner !== uko.owner || doc.data.sourceTag !== c.sourceTag) throw new Error('raw sidecar: segment belongs to another owner or source');
  const env = vault.contentCipher({ ownerId: uko.owner, connectionId: c.connectionId }).seal(uko.id, text);
  if (!doc.data.entries[uko.id]) f.count++;
  doc.data.entries[uko.id] = { ...env, sha: digest, bytes };
  dirty.set(file, doc);
  pinned.add(`${file}\u0000${uko.id}`);
  idx.set(uko.id, file);
  return { v: 1, seg: path.basename(file), sha: digest, bytes };
}
/** The object now references its sealed text: rawContent leaves the object; the entry is referenced, not pinned. */
export function adoptRaw(uko, ref) {
  const file = fileOf(ref.seg);
  refSet(file).add(uko.id);
  pinned.delete(`${file}\u0000${uko.id}`);
  uko.rawRef = ref;
  delete uko.rawContent;
}
/** Release a pin taken by sealRaw without adopting (the entry is collected unless referenced). */
export function unpinRaw(uko, ref) { if (ref?.seg) pinned.delete(`${fileOf(ref.seg)}\u0000${uko.id}`); }
/**
 * Verify entries of ONE segment body (e.g. the mirror's copy, read back): each check
 * { uko, ref, kind: 'raw'|'prev' } must decrypt under its purpose and match ref.sha.
 * Returns the problems (empty = all verified).
 */
export function verifyRefsInText(text, checks) {
  const problems = [];
  let d;
  try { d = JSON.parse(text); } catch { return ['segment not readable']; }
  for (const { uko, ref, kind } of checks) {
    const c = connectionOf(uko);
    const key = kind === 'raw' ? uko.id : ref.key;
    const e = d?.data?.entries?.[key];
    if (!c || !e || d.data.owner !== uko.owner || d.data.sourceTag !== c.sourceTag) { problems.push(`${kind} entry missing: ${uko.id.slice(0, 12)}`); continue; }
    try {
      const plain = vault.contentCipher({ ownerId: uko.owner, connectionId: c.connectionId, purpose: kind === 'raw' ? 'content' : 'rollback' }).open(key, e);
      if (sha(plain) !== ref.sha || e.sha !== ref.sha) problems.push(`${kind} entry differs: ${uko.id.slice(0, 12)}`);
    } catch { problems.push(`${kind} entry does not open: ${uko.id.slice(0, 12)}`); }
  }
  return problems;
}

/** Files with unwritten changes (durability waits: awaitMirrored on each after flushSync). */
export function dirtyFiles() { return [...dirty.keys()]; }

// ── read side ─────────────────────────────────────────────────────────────────
export class RawUnavailable extends Error { constructor(reason) { super(`raw content unavailable: ${reason}`); this.code = 'RAW_UNAVAILABLE'; } }

/**
 * The text of a stored Gmail object: resident text as is, else the sidecar entry — only when the
 * segment belongs to this object's owner and source, the entry opens under this owner,
 * connection and object id, and the plaintext matches the reference's sha. Throws RawUnavailable.
 */
export function loadRaw(uko) {
  if (typeof uko?.rawContent === 'string') return uko.rawContent;
  const ref = uko?.rawRef;
  if (!ref || ref.v !== 1 || typeof ref.seg !== 'string' || !ref.seg.startsWith(SEGMENT_PREFIX) || ref.seg.includes('/') || ref.seg.includes('\\')) throw new RawUnavailable('no reference');
  const c = connectionOf(uko);
  if (!c) throw new RawUnavailable('not a Gmail object');
  if (!ref.seg.startsWith(`${SEGMENT_PREFIX}${ownerTag(uko.owner)}-${c.sourceTag}-`)) throw new RawUnavailable('reference names another owner or source');
  if (erased(uko.owner, c.sourceTag) || entryErased(uko.owner, uko.id)) throw new RawUnavailable('erased');
  if (!vault) throw new RawUnavailable('no vault');
  const doc = readSeg(fileOf(ref.seg));
  if (!doc) throw new RawUnavailable('segment missing');
  if (doc.data.owner !== uko.owner || doc.data.sourceTag !== c.sourceTag) throw new RawUnavailable('segment belongs to another owner or source');
  const entry = doc.data.entries?.[uko.id];
  if (!entry) throw new RawUnavailable('entry missing');
  let text;
  try { text = vault.contentCipher({ ownerId: uko.owner, connectionId: c.connectionId }).open(uko.id, entry); }
  catch (err) { throw new RawUnavailable(err?.code === 'KEY_MISMATCH' ? 'sealed under an unknown key' : 'does not open'); }
  if (sha(text) !== ref.sha || entry.sha !== ref.sha) throw new RawUnavailable('stale (content differs from the reference)');
  return text;
}

// ── load / boot ───────────────────────────────────────────────────────────────
/** ukoStore load: count which objects reference which segment. */
export function noteLoaded(byOwner) {
  refs.clear();
  for (const m of byOwner.values()) for (const u of m.values()) {
    if (u?.rawRef?.seg) refSet(fileOf(u.rawRef.seg)).add(u.id);
    if (u?.previousRef?.seg) refSet(fileOf(u.previousRef.seg)).add(u.previousRef.key);
  }
}
export function listSegmentFiles() {
  try { return fs.readdirSync(path.dirname(dataPath('x'))).filter(f => (f.startsWith(SEGMENT_PREFIX) || f.startsWith(ROLLBACK_PREFIX)) && f.endsWith('.json')).map(fileOf); }
  catch { return []; }
}
/**
 * Boot / after an erasure: a segment an erasure covers is deleted locally (and queued for mirror
 * deletion) — whatever restored it (a stale mirror doc, a backup). Its text is never decrypted.
 */
export function cleanupErased() {
  let removed = 0;
  for (const f of listSegmentFiles()) {
    let head = null;
    try { head = JSON.parse(fs.readFileSync(f, 'utf8'))?.data; } catch { head = null; }
    if (!head || !erased(head.owner, head.sourceTag)) continue;
    try { fs.unlinkSync(f); } catch { /* gone */ }
    cache.delete(f); dirty.delete(f); refs.delete(f);
    for (const k of [...pinned]) if (k.startsWith(`${f}\u0000`)) pinned.delete(k);
    pendingDeletes.add(f);
    removed++;
  }
  return removed;
}

/** Mirror-copy scrub transform for a segment file: remove entries a recorded erasure covers. */
export function scrubSegmentText(text) {
  const d = JSON.parse(text);
  if (!d?.data?.entries || typeof d.data.owner !== 'string') throw new Error('not a raw segment');
  let removed = 0;
  for (const id of Object.keys(d.data.entries)) if (entryErased(d.data.owner, id.split('|')[0]) || erased(d.data.owner, d.data.sourceTag)) { delete d.data.entries[id]; removed++; }
  return removed ? { changed: true, text: JSON.stringify(d) } : { changed: false };
}
export const segmentMentions = text => /"entries":\{"[^}]/.test(String(text));

cleanupErased();
