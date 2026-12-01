/**
 * AQUA Files — ERASURE LEDGER (2026-11-28, Gmail F1).
 *
 * The durable record of every intentional erasure of UKO-store content: a disconnected
 * restricted source (Gmail), a deleted message of one, a deleted account. It exists so
 * that no older copy of the UKO store — a stale Mongo generation, a preserved copy, a
 * local .bak — can bring erased content back:
 *
 *   · files/ukoStore.js applies it when the store loads (after boot hydration), so a
 *     stale generation restored from the mirror is filtered before anything reads it;
 *   · files/ukoErasure.js uses it as the transform that scrubs preserved mirror copies
 *     and local backup files.
 *
 * An entry holds NO content and no source identifier: the owner id, the store-internal
 * id prefix (hashed source/item tags, files/externalIdentity.js), the data class, a
 * reason and a time. It matches an object when the owner is the same, the object's id
 * starts with the prefix (or, with no prefix, the data class matches — null = every
 * object of the owner: account deletion), and the object was stored no later than the
 * erasure (`provenance.uploadedAt <= at`; a NEW connection always gets a new source id,
 * the bound is defence in depth).
 *
 * Persisted like every store (atomicStore: atomic file + the Mongo mirror), so a fresh
 * disk gets it back from the mirror together with the store it filters. Entries are kept:
 * they are tiny, and a stale generation can surface long after the erasure (a deploy
 * overlap). Subsumed entries (a resource prefix inside an erased source) are compacted.
 */
import path from 'node:path';
import { createDebouncedWriter, loadJsonFile, wrapStore, unwrapStore } from '../core/atomicStore.js';
import { dataPath } from '../core/dataDir.js';

export const LEDGER_FILE = dataPath('.aqua-erasures.json');
export const UKO_FILE_NAME = '.aqua-uko.json';
const SCHEMA = 1;
const REASONS = new Set(['source-deleted', 'resource-deleted', 'owner-deleted']);

/** @type {Array<{ id, file, ownerId, ukoPrefix: string|null, dataClass: string|null, reason, at: number, scrubbedAt: number|null }>} */
let entries = [];
let lastWriteError = null;

function load() {
  const parsed = loadJsonFile(LEDGER_FILE, { label: 'erasures' });
  if (parsed == null) return;
  const { data } = unwrapStore(parsed, { expected: SCHEMA, file: LEDGER_FILE, label: 'erasures' });
  entries = Array.isArray(data?.entries) ? data.entries.filter(valid) : [];
  ownerIndex = null;
}
// Phase 4L: ownerId → that owner's entries, for the checks made on EVERY save (refusesStore,
// scopeErased) — their cost follows the owner's own entries, not the whole ledger. Rebuilt lazily
// after any change of `entries`.
let ownerIndex = null;
function entriesOf(ownerKey, list) {
  if (list !== entries) return list;
  if (!ownerIndex) {
    ownerIndex = new Map();
    for (const e of entries) { const a = ownerIndex.get(e.ownerId); if (a) a.push(e); else ownerIndex.set(e.ownerId, [e]); }
  }
  return ownerIndex.get(ownerKey) ?? [];
}
const valid = e => e && typeof e.ownerId === 'string' && e.ownerId && Number.isFinite(e.at) && REASONS.has(e.reason)
  && (e.ukoPrefix == null || typeof e.ukoPrefix === 'string') && (e.dataClass == null || typeof e.dataClass === 'string');

const writer = createDebouncedWriter(LEDGER_FILE, {
  onError: err => { lastWriteError = err; console.warn(`[ERASURE] ledger write failed: ${err?.message ?? err}`); },
  onFlushed: () => { lastWriteError = null; },
});
const serialize = () => JSON.stringify(wrapStore(SCHEMA, { entries }));

load();

/** Write the ledger NOW (synchronous atomic file write + mirror enqueue). Throws on failure. */
export function flushLedger() {
  lastWriteError = null;
  writer.schedule(serialize);
  writer.flush();
  if (lastWriteError) throw Object.assign(new Error(`erasure ledger write failed: ${lastWriteError.message ?? lastWriteError}`), { code: 'LEDGER_WRITE_FAILED' });
}

const keyOf = e => `${e.ownerId}\u0000${e.ukoPrefix ?? ''}\u0000${e.dataClass ?? ''}`;

/**
 * Record an erasure (idempotent per owner/prefix/class: a repeat moves `at` forward and
 * clears `scrubbedAt`, so the scrub runs again). Durable on return (throws otherwise).
 */
export function recordErasure({ ownerId, ukoPrefix = null, dataClass = null, reason, at = Date.now() } = {}) {
  const e = { file: UKO_FILE_NAME, ownerId, ukoPrefix: ukoPrefix ?? null, dataClass: dataClass ?? null, reason, at, scrubbedAt: null };
  if (!valid(e)) throw new TypeError('recordErasure: owner, reason and a valid prefix/class are required');
  const k = keyOf(e);
  const existing = entries.find(x => keyOf(x) === k);
  if (existing) { existing.at = Math.max(existing.at, at); existing.scrubbedAt = null; existing.reason = reason; }
  else entries.push({ id: `er_${at.toString(36)}_${entries.length.toString(36)}`, ...e });
  ownerIndex = null;
  // Compaction: a resource entry inside an erased source (same owner, longer prefix, same
  // class) is subsumed when the source entry is at least as recent.
  if (e.ukoPrefix) {
    entries = entries.filter(x => !(x !== existing && x.ownerId === e.ownerId && x.ukoPrefix && x.ukoPrefix !== e.ukoPrefix
      && x.ukoPrefix.startsWith(e.ukoPrefix) && x.at <= at));
    ownerIndex = null;
  }
  flushLedger();
  return { ...(existing ?? entries[entries.length - 1]) };
}

/** Mark the scrub of preserved copies done for entries recorded at or before `upTo`. */
export function markScrubbed(ids, at = Date.now()) {
  const set = new Set(ids);
  let changed = false;
  for (const e of entries) if (set.has(e.id) && e.scrubbedAt == null) { e.scrubbedAt = at; changed = true; }
  if (changed) flushLedger();
}

export const listErasures = () => entries.map(e => ({ ...e }));
export const pendingScrubs = () => entries.filter(e => e.scrubbedAt == null).map(e => ({ ...e }));
export const hasErasures = () => entries.length > 0;

/** Does any erasure cover this stored object of this owner? */
export function erasedBy(ownerKey, uko, list = entries) {
  if (!uko || !list.length) return null;
  const t = Number(uko?.provenance?.uploadedAt);
  for (const e of list) {
    if (e.ownerId !== ownerKey) continue;
    if (Number.isFinite(t) && t > e.at) continue;              // stored after the erasure
    if (e.ukoPrefix) { if (typeof uko.id === 'string' && uko.id.startsWith(e.ukoPrefix)) return e; continue; }
    if (e.dataClass == null || uko.dataClass === e.dataClass) return e;
  }
  return null;
}

/**
 * Phase 4L (2026-11-30) — may this object be STORED now (ukoStore.saveUKO)? Stricter than
 * erasedBy for the two scopes that never come back: an ACCOUNT deletion (no prefix) and a SOURCE
 * deletion (a new connection always gets a new source id) refuse every object of their scope,
 * whenever it was created — an import that started before the purge creates its objects after
 * it. A RESOURCE deletion keeps the time bound: the resource may legitimately be re-delivered.
 */
export function refusesStore(ownerKey, uko, list = entries) {
  if (!uko || !list.length) return null;
  const t = Number(uko?.provenance?.uploadedAt);
  for (const e of entriesOf(ownerKey, list)) {
    if (e.ownerId !== ownerKey) continue;
    if (e.reason === 'resource-deleted' && Number.isFinite(t) && t > e.at) continue;
    if (e.ukoPrefix) { if (typeof uko.id === 'string' && uko.id.startsWith(e.ukoPrefix)) return e; continue; }
    if (e.dataClass == null || uko.dataClass === e.dataClass) return e;
  }
  return null;
}

/** Phase 4L — is a whole scope (an owner, or one source of it) erased by an account or source deletion? */
export function scopeErased(ownerKey, ukoPrefix, dataClass, list = entries) {
  for (const e of entriesOf(ownerKey, list)) {
    if (e.ownerId !== ownerKey || e.reason === 'resource-deleted') continue;
    if (e.ukoPrefix ? (typeof ukoPrefix === 'string' && ukoPrefix.startsWith(e.ukoPrefix)) : (e.dataClass == null || e.dataClass === dataClass)) return true;
  }
  return false;
}

/**
 * Apply the ledger to a parsed UKO store's `owners` section in place.
 * @returns {{ removed: number, bytes: number }}
 */
export function filterOwners(owners, list = entries) {
  let removed = 0, bytes = 0;
  if (!owners || typeof owners !== 'object' || !list.length) return { removed, bytes };
  const owned = new Set(list.map(e => e.ownerId));
  for (const ownerKey of Object.keys(owners)) {
    if (!owned.has(ownerKey)) continue;
    const m = owners[ownerKey];
    const isMap = m instanceof Map;
    for (const [id, uko] of isMap ? [...m.entries()] : Object.entries(m ?? {})) {
      if (!erasedBy(ownerKey, uko, list)) continue;
      bytes += Buffer.byteLength(JSON.stringify(uko), 'utf8') + Buffer.byteLength(JSON.stringify(id), 'utf8') + 2;
      if (isMap) m.delete(id); else delete m[id];
      removed++;
    }
    if (isMap ? m.size === 0 : Object.keys(m ?? {}).length === 0) delete owners[ownerKey];
  }
  return { removed, bytes };
}

/**
 * The scrub transform for any whole-file copy of the UKO store (a mirror copy, a .bak):
 * text → { changed, text, removed }. Throws when the text is not a UKO store.
 */
export function filterStoreText(text, list = entries) {
  const parsed = JSON.parse(text);
  const data = parsed?.__aqua ? parsed.data : parsed;
  if (!data || typeof data !== 'object' || (data.owners != null && typeof data.owners !== 'object')) throw new Error('not a UKO store');
  const { removed } = filterOwners(data.owners ?? {}, list);
  return removed ? { changed: true, text: JSON.stringify(parsed), removed } : { changed: false, removed: 0 };
}

/**
 * For text that cannot be parsed: could it hold content an erasure covers? Conservative
 * (a mention of an erased prefix, or of an erased owner as a JSON key, is enough).
 */
export function mentionsErased(text, list = entries) {
  const s = String(text ?? '');
  return list.some(e => (e.ukoPrefix ? s.includes(`"${e.ukoPrefix}`)
    : e.dataClass == null ? s.includes(`${JSON.stringify(e.ownerId)}:`)       // a whole owner: its key in `owners`
      : s.includes(`${JSON.stringify(e.ownerId)}:`) && s.includes(`"dataClass":${JSON.stringify(e.dataClass)}`)));
}

export function _resetLedgerForTests() { entries = []; ownerIndex = null; writer.cancel(); }
export const ledgerPath = () => path.resolve(LEDGER_FILE);
