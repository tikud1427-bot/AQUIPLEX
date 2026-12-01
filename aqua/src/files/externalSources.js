/**
 * AQUA — external knowledge lifecycle (Phase 1a.2)
 *
 * The layer a future connector calls. It owns no knowledge of its own: every
 * resource goes through the EXISTING ingestFiles pipeline (parse → UKO →
 * enrichment → evidence/facts → search index → reasoning graph → PIC → file
 * memory + chunks), and every deletion goes through the existing per-store
 * removers. What it adds is the three things external sources need and uploads
 * never did:
 *
 *   IDENTITY   a resource is (sourceId, externalId), never its file name; its
 *              ids are derived from that (files/externalIdentity.js), so two
 *              sources' README.md coexist and a re-sync finds what it imported.
 *   LIFECYCLE  re-syncing identical content is a no-op; changed content becomes
 *              a new version that REPLACES the old one only after it ingested
 *              successfully; deleting a source or one resource removes exactly
 *              what came from it, from every store, and can be retried.
 *   BUDGET     external items have their own per-owner limits; they never evict
 *              a user's upload, and a limit is reported, not worked around.
 *
 * No new store, no new database: the source of every artefact is readable from
 * its id, in each store's own keys.
 *
 * CONCURRENCY: one in-process lock per owner serialises sync and delete (they
 * rebuild the same owner graph). AQUIPLEX runs one writer process today
 * (core/mongoMirror.js). A multi-instance deployment needs a shared lock
 * first; do not run syncs or deletions from more than one process.
 */
import crypto from 'node:crypto';
import { ingestFiles } from './fileEngine.js';
import { observeExternalSourceForSync, externalResourcesDeletedForImport } from './documentUnderstanding.js';
import * as ukoStore from './ukoStore.js';
import * as evidenceStore from './evidenceStore.js';
import { indexedFileIdsByPrefix, removeUKOFromIndex } from './fileSearchIndex.js';
import { graphFileIds, removeFile as removeGraphFile, detachFiles, nodesByType, NODE_TYPES, getNode, edgesOf } from '../reasoning/reasoningGraph.js';
import { pruneReflectionSnapshot } from '../brain/reflectionV2/reflectionStore.js';
import { forgetExternalSourceClaims } from '../core/worldModel/sourceDeletion.js';
import { rebuildOwnerGraph } from '../reasoning/graphBuilder.js';
import { forgetSubjects, picBucket } from '../pic/picStore.js';
import { forgetExternalFiles } from '../memory/engine.js';
import { remove as removeVector, idsIn } from '../embeddings/vectorStore.js';
import { externalFileNamespace } from '../embeddings/fileMemory.js';
import { canonicalClaimNamespace } from '../brain/contextEngine/canonicalSemantic.js';
import { classifyUpload } from '../upload/uploadClassifier.js';
import { getMind, mindPartitionBinding } from '../mind/mindStore.js';
import { graphPartitionBinding } from '../reasoning/reasoningGraph.js';
import { picPartitionBinding } from '../pic/picStore.js';
import { fileIndexPartitionBinding } from './fileSearchIndex.js';
import { vectorsPartitionBinding } from '../embeddings/vectorStore.js';
import { flushOwnerStrict } from '../core/storage/ownerBinding.js';
import { pruneUkos, pruneEvidence, pruneFileIndex, prunePic, pruneChunks, pruneClaimVectors, pruneMindFiles, pruneGraph } from './externalPrune.js';
import {
  externalIdentity, sourcePrefixes, itemPrefixes, assertSourceRef, isExternalFileId,
} from './externalIdentity.js';
import { ownerLogId } from '../core/logSafety.js';
import { dataClassOfSource, isUnrestricted } from '../core/dataClass.js';
import { runWithDataClass } from '../core/egressGuard.js';
import { eraseUkoContent } from './ukoErasure.js';
import { scopeErased } from './erasureLedger.js';

// ── Limits (per owner, all sources together) ─────────────────────────────────
// Deterministic behaviour at a limit: resources are considered in the order the
// caller gives them; one that would exceed a limit is REJECTED with a reason and
// nothing is written for it; nothing already stored is evicted to make room.
// Updates replace in place (no extra item), so they only need the byte budget.
// The two per-owner TOTALS apply to capped sources only: Gmail (ukoStore.UNCAPPED_CLASSES)
// has none since 2026-11-23 (founder decision). Per-resource and per-call bounds apply to all.
export const EXTERNAL_LIMITS = Object.freeze({
  itemsPerOwner:    ukoStore.MAX_EXTERNAL_UKOS_PER_OWNER,   // 200 resources (capped sources)
  bytesPerOwner:    50 * 1024 * 1024,                       // 50 MB of source bytes (capped sources)
  bytesPerResource: 10 * 1024 * 1024,                       // 10 MB per resource
  resourcesPerSync: 100,                                    // per call
});

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

// ── Per-owner serialisation ──────────────────────────────────────────────────
const locks = new Map();
function withOwnerLock(ownerId, fn) {
  const prev = locks.get(ownerId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  locks.set(ownerId, tail);
  tail.then(() => { if (locks.get(ownerId) === tail) locks.delete(ownerId); });
  return run;
}

/**
 * Run `fn` under this owner's external-source lock — the lock every sync import and every
 * source/resource deletion takes. Gmail re-extraction (connect/gmail/emailGenerations.js)
 * runs under it, so it is serialised with a sync and with a disconnect.
 */
/**
 * Gmail Phase 4K: a sync that REPLACES a resource ingests the new version under a new object id
 * and only then removes the old version(s) (removeItemArtifacts → sweep → ukoStore.removeUKO) —
 * not an erasure: no ledger entry, no copy scrub, so a superseded version stays in the store's
 * local backup and the mirror's preserved copies / superseded parts. A listener registered here
 * (connect/gmail/emailGenerations.js) is told, at the end of a Gmail sync, which object ids that
 * sync actually removed, and schedules a durable per-source cleanup of every copy.
 */
let supersededListener = null;
export function onVersionsSuperseded(fn) { supersededListener = typeof fn === 'function' ? fn : null; }

// Phase 4L: TESTS ONLY — an async hook run at each await of a sync import ('locked',
// 'afterUnchangedCleanup', 'afterDeletionCheck', 'afterIngest', 'afterReplaceCleanup',
// 'beforeReturn', 'afterFlush'; files/fileEngine.js adds 'ingest:*'): e.g. an account purge
// completing there. Null in production: no extra await.
let syncAwaitHook = null;
export function __setSyncAwaitHookForTests(fn) { syncAwaitHook = typeof fn === 'function' ? fn : null; }

export function withExternalOwnerLock(ownerId, fn) {
  assertOwner(ownerId);
  return withOwnerLock(ownerId, fn);
}

function assertOwner(ownerId) {
  if (typeof ownerId !== 'string' || !ownerId.trim()) throw new TypeError('ownerId is required');
}

// ── Reading ──────────────────────────────────────────────────────────────────

/** All external UKOs of one owner (every source). */
function externalUKOs(ownerId) {
  return ukoStore.listUKOs(ownerId, { limit: 100_000, includeRestricted: true }).filter(u => isExternalFileId(u.id));
}

/** Items and source bytes currently stored for this owner, with the limits. */
export function externalUsage(ownerId) {
  assertOwner(ownerId);
  // G1-2: reads every source's resources (their classes enter the scope).
  return runWithDataClass('user', () => usageOf(ownerId));
}

function usageOf(ownerId) {
  // 2026-11-23: only CAPPED sources count toward the per-owner totals; an uncapped
  // class (Gmail) neither uses nor is limited by them (ukoStore.UNCAPPED_CLASSES).
  const ukos = externalUKOs(ownerId).filter(u => !ukoStore.UNCAPPED_CLASSES.has(ukoStore.dataClassOfUko(u)));
  return {
    // Resources, not versions (a version id is <item prefix>_<versionTag>).
    items: new Set(ukos.map(u => u.id.slice(0, u.id.lastIndexOf('_')))).size,
    bytes: ukos.reduce((n, u) => n + (u.sourceFile?.bytes ?? 0), 0),
    limits: EXTERNAL_LIMITS,
  };
}

/** Sources this owner has knowledge from: [{ sourceId, items, bytes, lastSyncedAt }]. */
export function listExternalSources(ownerId) {
  assertOwner(ownerId);
  return runWithDataClass('user', () => sourcesOf(ownerId));
}

function sourcesOf(ownerId) {
  const by = new Map();
  for (const u of externalUKOs(ownerId)) {
    const sid = u.provenance?.external?.sourceId;
    if (!sid) continue;
    const s = by.get(sid) ?? { sourceId: sid, items: 0, bytes: 0, lastSyncedAt: 0 };
    s.items += 1;
    s.bytes += u.sourceFile?.bytes ?? 0;
    s.lastSyncedAt = Math.max(s.lastSyncedAt, u.provenance.external.syncedAt ?? 0);
    by.set(sid, s);
  }
  return [...by.values()];
}

/** Resources currently stored from one source: [{ externalId, ukoId, name, bytes, version, sourceUpdatedAt, syncedAt }]. */
export function listExternalResources(ownerId, sourceId) {
  assertOwner(ownerId);
  const { ukoPrefix } = sourcePrefixes(sourceId);
  return runWithDataClass(dataClassOfSource(sourceId), () => ukoStore.listUKOsByPrefix(ownerId, ukoPrefix, { includeRestricted: true }).map(u => ({
    externalId: u.provenance.external?.externalId ?? null,
    ukoId: u.id, name: u.sourceFile.name, bytes: u.sourceFile.bytes,
    version: u.provenance.external?.version ?? null,
    sourceUpdatedAt: u.provenance.external?.sourceUpdatedAt ?? null,
    syncedAt: u.provenance.external?.syncedAt ?? null,
  })));
}

// ── Sync ─────────────────────────────────────────────────────────────────────

/**
 * Import or refresh resources from one source.
 *
 * @param {object} args
 * @param {string} args.ownerId
 * @param {string} args.sourceId            "<connector>:<scope>", e.g. "github:inst-123"
 * @param {Array<{ externalId: string, name: string, buffer?: Buffer, content?: string,
 *                 version?: string, sourceUpdatedAt?: string|number, url?: string, title?: string }>} args.resources
 * @param {Date|string|null} [args.observedAt]  D-1: when the sync saw the source
 *   (observeSource, taken by connect/syncEngine.runSync BEFORE discovery). Omitted
 *   → observed here, before ingest. null → unknown (an enqueue is conservative).
 * @param {object} [args.deps]              passed to ingestFiles (tests)
 * @returns {Promise<{ sourceId, results: Array<{ externalId, status, ukoId?, reason? }>, usage }>}
 *   status: 'created' | 'updated' | 'unchanged' | 'rejected' | 'failed'
 */
export function syncExternalResources({ ownerId, sourceId, resources = [], observedAt = undefined, deps = {} } = {}) {
  assertOwner(ownerId);
  assertSourceRef(sourceId);
  if (!Array.isArray(resources)) throw new TypeError('resources must be an array');
  // G1-2: the whole sync — parse, enrichment, every provider a parser might
  // call — runs in the source's data class (core/egressGuard.js).
  return runWithDataClass(dataClassOfSource(sourceId),
    () => withOwnerLock(ownerId, async () => {
      const seen = observedAt !== undefined ? observedAt : await observeSource(ownerId, sourceId, deps);
      if (syncAwaitHook) await syncAwaitHook('locked');
      return syncLocked({ ownerId, sourceId, resources, observedAt: seen, deps });
    }));
}

/**
 * D-1 — observe a source for the enqueue protocol: the per-source lock plus
 * the database clock (files/documentUnderstanding.observeExternalSourceForSync).
 * The sync engine calls this BEFORE discovery, so a deletion committed at any
 * later point — even while resources are being fetched — keeps what this run
 * fetched from being enqueued for understanding. Reads nothing of the source's
 * content; returns null without a database.
 */
export async function observeSource(ownerId, sourceId, deps = {}) {
  assertOwner(ownerId);
  assertSourceRef(sourceId);
  return observeExternalSourceForSync(ownerId, sourcePrefixes(sourceId).ukoPrefix, deps.observation ?? {});
}

// External-source understanding (extraction by a provider + canonical claims)
// stays OFF in production (G1 plan; G1-2 founder acceptance). This switch only
// lets the test suite exercise the real D-1 enqueue path end to end; nothing in
// production sets it. Restricted classes (external:gmail) never produce a
// document either way (files/fileEngine.js).
let externalUnderstandingForTests = false;
export function __setExternalUnderstandingForTests(on) { externalUnderstandingForTests = on === true; }

// Phase 4L: an account purge takes no owner lock — it can complete while this sync awaits (the
// unchanged-version cleanup, the deletion-record check, the ingest, the old-version cleanup).
// ukoStore.saveUKO refuses the erased content itself; these checks stop the sync from touching
// any store for the erased owner/source afterwards (its cleanups would re-create empty owner
// buckets — evidence, PIC, graph — that name a deleted account). No await between check and use.
const ERASED = 'source-deleted: erased while this sync was running';   // the existing 'source-deleted' reason family
const erasedScope = (ownerId, sourceId) => scopeErased(ownerId, sourcePrefixes(sourceId).ukoPrefix, dataClassOfSource(sourceId));

async function syncLocked({ ownerId, sourceId, resources, observedAt = null, deps }) {
  // One outcome per input resource, reported in the caller's order (deterministic),
  // whatever order the ingest completes in.
  const slots = new Array(resources.length);
  const seen = new Set();
  const queue = [];   // accepted for ingest: { externalId, name, buffer, ident, meta, previous }
  const superseded = [];   // Phase 4K: object ids of versions this sync removed (replaced or stale)

  // Budget as it stands, then as this call claims it, in order.
  // 2026-11-23 (founder decision): a Gmail mailbox is imported completely — no
  // per-owner item or byte TOTAL. Per-resource size and per-call count still apply.
  const capped = !ukoStore.UNCAPPED_CLASSES.has(dataClassOfSource(sourceId));
  const usage = externalUsage(ownerId);
  let items = usage.items;
  let bytes = usage.bytes;

  for (const [i, r] of resources.entries()) {
    const reject = (reason, externalId = r?.externalId ?? null) => { slots[i] = { externalId, status: 'rejected', reason }; };
    if (erasedScope(ownerId, sourceId)) { reject(ERASED); continue; }
    if (i >= EXTERNAL_LIMITS.resourcesPerSync) { reject('limit:resources-per-sync'); continue; }
    try { assertSourceRef(sourceId, r?.externalId); } catch (err) { reject(`invalid:${err.message}`); continue; }
    if (seen.has(r.externalId)) { reject('duplicate:externalId-in-batch'); continue; }
    seen.add(r.externalId);
    if (typeof r.name !== 'string' || !r.name.trim()) { reject('invalid:name'); continue; }

    const buffer = Buffer.isBuffer(r.buffer) ? r.buffer : typeof r.content === 'string' ? Buffer.from(r.content, 'utf8') : null;
    if (!buffer || !buffer.length) { reject('invalid:empty-content'); continue; }
    if (buffer.length > EXTERNAL_LIMITS.bytesPerResource) { reject('limit:resource-bytes'); continue; }
    if (classifyUpload(r.name, buffer)?.kind === 'repository') { reject('unsupported:archive'); continue; }

    const ident = externalIdentity(sourceId, r.externalId, sha256(buffer));
    const { ukoPrefix } = itemPrefixes(sourceId, r.externalId);
    const versions = ukoStore.listUKOsByPrefix(ownerId, ukoPrefix, { includeRestricted: true });
    const current = versions.find(u => u.id === ident.ukoId);
    const previous = versions.filter(u => u.id !== ident.ukoId);

    if (current) {
      // Identical content: nothing to ingest. Tidy any stale version or a
      // crashed sync's leftovers for this resource, keeping the live one.
      const cleaned = await removeItemArtifacts(ownerId, sourceId, r.externalId, { keepUkoId: ident.ukoId, keepFileKey: ident.fileKey });
      superseded.push(...(cleaned.removedUkoIds ?? []));
      if (syncAwaitHook) await syncAwaitHook('afterUnchangedCleanup');
      slots[i] = { externalId: r.externalId, status: 'unchanged', ukoId: ident.ukoId, ...(cleaned.removedUkoIds.length ? { cleaned: cleaned.removedUkoIds.length } : {}) };
      continue;
    }

    const oldBytes = previous.reduce((n, u) => n + (u.sourceFile?.bytes ?? 0), 0);
    const nextItems = previous.length ? items : items + 1;
    const nextBytes = bytes - oldBytes + buffer.length;
    if (capped && nextItems > EXTERNAL_LIMITS.itemsPerOwner) { reject('limit:items'); continue; }
    if (capped && nextBytes > EXTERNAL_LIMITS.bytesPerOwner) { reject('limit:bytes'); continue; }
    items = nextItems;
    bytes = nextBytes;

    queue.push({
      slot: i, externalId: r.externalId, name: r.name, buffer, ident, previous,
      meta: { version: r.version ?? null, sourceUpdatedAt: r.sourceUpdatedAt ?? null, url: r.url ?? null, title: r.title ?? null,
        // D-1: carried to the understanding document (fileEngine) for the enqueue check; not stored on the UKO.
        observedAt: observedAt ?? null },
    });
  }

  // Multi-instance connect safety — re-check the deletion records BEFORE this
  // batch is imported: a resource deleted since the sync observed the source
  // (another instance, an operator, an expired lease) is not written to any
  // store. No database → nothing recorded to check; the check failing →
  // refuse the batch (fail closed).
  if (queue.length) {
    let deleted = null;
    let checkError = null;
    try { deleted = await externalResourcesDeletedForImport(ownerId, queue.map(q => q.ident.ukoId), observedAt, deps.observation ?? {}); }
    catch (err) { checkError = err; }
    if (syncAwaitHook) await syncAwaitHook('afterDeletionCheck');
    const erased = erasedScope(ownerId, sourceId);
    for (let k = queue.length - 1; k >= 0; k--) {
      const q = queue[k];
      if (erased) slots[q.slot] = { externalId: q.externalId, status: 'rejected', reason: ERASED };
      else if (checkError) slots[q.slot] = { externalId: q.externalId, status: 'failed', reason: 'deletion records could not be checked; import refused' };
      else if (deleted?.has(q.ident.ukoId)) slots[q.slot] = { externalId: q.externalId, status: 'rejected', reason: 'source-deleted: removed after this sync started' };
      else continue;
      queue.splice(k, 1);
    }
  }

  if (queue.length) {
    let ingest = null;
    let ingestError = null;
    try {
      ingest = await ingestFiles({
        files: queue.map(q => ({
          name: q.name, buffer: q.buffer,
          external: { sourceId, externalId: q.externalId, ...q.meta },
        })),
        ownerId, conversationId: null, workspaceName: 'External source',
        // No canonical (Postgres) claims for external resources until source-scoped
        // deletion reaches that store too.
        deps: { ...deps, skipUnderstanding: !externalUnderstandingForTests },
      });
    } catch (err) {
      ingestError = err;
    }
    if (syncAwaitHook) await syncAwaitHook('afterIngest');

    let replaced = false;
    for (const q of queue) {
      if (erasedScope(ownerId, sourceId)) { slots[q.slot] = { externalId: q.externalId, status: 'rejected', reason: ERASED }; continue; }   // nothing to clean: the erasure removed it all
      const stored = ukoStore.getUKO(ownerId, q.ident.ukoId, { includeRestricted: true });
      if (stored) {
        // The new version is in. Only now remove the old version(s) and any
        // leftovers of this resource — a failed update never loses the old one.
        const cleaned = await removeItemArtifacts(ownerId, sourceId, q.externalId, { keepUkoId: q.ident.ukoId, keepFileKey: q.ident.fileKey, rebuild: false });
        if (cleaned.removedUkoIds.length) replaced = true;
        superseded.push(...cleaned.removedUkoIds);
        if (syncAwaitHook) await syncAwaitHook('afterReplaceCleanup');
        slots[q.slot] = { externalId: q.externalId, status: q.previous.length ? 'updated' : 'created', ukoId: q.ident.ukoId };
      } else {
        // Failed: remove whatever this attempt wrote (only THIS version's ids).
        await removeVersionArtifacts(ownerId, q.ident);
        const failure = ingest?.results?.find(x => x.status === 'failed' && x.name === q.name);
        slots[q.slot] = { externalId: q.externalId, status: 'failed', reason: failure?.error ?? ingestError?.message ?? 'ingest failed' };
        replaced = true;   // partial artefacts may have reached the graph
      }
    }
    if (replaced && !erasedScope(ownerId, sourceId)) rebuildGraphSafely(ownerId);
  }

  if (syncAwaitHook) await syncAwaitHook('beforeReturn');
  // Phase 4K: only when this sync actually removed an existing version (never for a pure add).
  if (superseded.length && supersededListener && dataClassOfSource(sourceId) === 'external:gmail' && !erasedScope(ownerId, sourceId)) {
    try { supersededListener({ ownerId, sourceId, ukoPrefix: sourcePrefixes(sourceId).ukoPrefix, removedIds: [...new Set(superseded)] }); }
    catch (err) { console.warn(`[EXTERNAL] superseded-version cleanup not scheduled: ${String(err?.message ?? err).slice(0, 160)}`); }
  }
  const results = slots.filter(Boolean);
  const summary = results.reduce((m, r) => (m[r.status] = (m[r.status] ?? 0) + 1, m), {});
  console.log(`[EXTERNAL] sync source=#${sourcePrefixes(sourceId).ukoPrefix.slice(4, 10)} owner=${ownerLogId(ownerId)} ${JSON.stringify(summary)}`);
  return { sourceId, results, usage: externalUsage(ownerId) };
}

// ── Deletion ─────────────────────────────────────────────────────────────────

/**
 * Delete everything that came from one source, from every store. Idempotent:
 * safe to call again after a partial failure, and a no-op for an unknown
 * source. Uploads, other sources and conversation memory are never touched
 * (their ids cannot carry this source's prefix).
 *
 * @returns {Promise<{ sourceId, removed: object, remaining: object, complete: boolean, errors: string[] }>}
 */
/**
 * 2026-11-23 — make this owner's imported resources durable NOW (connect/syncEngine
 * calls it before a listing or history position is persisted, so a position never
 * runs ahead of what was stored). Throws when the write could not be completed.
 */
export async function flushImports() {
  await ukoStore.flushUKOStore();
  if (syncAwaitHook) await syncAwaitHook('afterFlush');
}

export function deleteExternalSource(ownerId, sourceId) {
  assertOwner(ownerId);
  assertSourceRef(sourceId);
  return runWithDataClass(dataClassOfSource(sourceId), () => withOwnerLock(ownerId, async () => {
    const { ukoPrefix, keyPrefix } = sourcePrefixes(sourceId);
    const report = await sweepRestrictedAware(ownerId, sourceId, { ukoPrefix, keyPrefix }, 'source-deleted', 'now');
    console.log(`[EXTERNAL] delete-source source=#${ukoPrefix.slice(4, 10)} owner=${ownerLogId(ownerId)} ukos=${report.removed.ukos} facts=${report.removed.facts} complete=${report.complete}${report.mirror ? ` mirror=${report.mirror.complete ? 'clean' : 'incomplete'}` : ''}`);
    return { sourceId, ...report };
  }));
}

/**
 * Gmail F1 (2026-11-28): a RESTRICTED source's content (external:gmail) is erased from
 * every copy the store keeps — the erasure ledger, the mirror's live doc, its preserved
 * copies and the local backup files (files/ukoErasure.js). The deletion is complete only
 * when all of that is done; `remaining.mirror` = 1 otherwise (disconnect then stays
 * `disconnect_incomplete` and a repeat finishes it). Unrestricted sources: unchanged.
 */
async function sweepRestrictedAware(ownerId, sourceId, prefixes, reason, scrub) {
  const dataClass = dataClassOfSource(sourceId);
  if (isUnrestricted(dataClass)) return sweep(ownerId, prefixes);
  const er = await eraseUkoContent({ ownerId, ukoPrefix: prefixes.ukoPrefix, dataClass, reason, scrub, removeLocal: () => sweep(ownerId, prefixes) });
  const report = er.local ?? { removed: {}, remaining: null, complete: false, errors: [], removedUkoIds: [], removedFactIds: [] };
  const remaining = report.remaining ? { ...report.remaining, mirror: er.complete ? 0 : 1 } : report.remaining;
  return {
    ...report, remaining,
    complete: report.complete === true && er.complete,
    errors: [...(report.errors ?? []), ...er.errors],
    mirror: { complete: er.complete, ...er.mirror },
  };
}

/** Delete one resource (every version) of one source. Same guarantees as deleteExternalSource. */
export function deleteExternalResource(ownerId, sourceId, externalId) {
  assertOwner(ownerId);
  assertSourceRef(sourceId, externalId);
  return runWithDataClass(dataClassOfSource(sourceId), () => withOwnerLock(ownerId, async () => {
    const { ukoPrefix, keyPrefix } = itemPrefixes(sourceId, externalId);
    // Restricted: recorded + filtered at once; the mirror scrub is deferred (one per burst).
    return { sourceId, externalId, ...(await sweepRestrictedAware(ownerId, sourceId, { ukoPrefix, keyPrefix }, 'resource-deleted', 'deferred')) };
  }));
}

/**
 * Remove every artefact under (ukoPrefix, keyPrefix) — except `keep` — from
 * every store, then verify nothing under the prefix is left. Each step is
 * independent and fail-safe; a step that throws is reported and the rest
 * still run, so a retry only has the remainder to do.
 */
async function sweep(ownerId, { ukoPrefix, keyPrefix, keepUkoId = null, keepFileKey = null, rebuild = true }) {
  const errors = [];
  const step = (name, fn) => { try { return fn(); } catch (err) { errors.push(`${name}: ${err?.message ?? err}`); return null; } };
  const removed = { ukos: 0, facts: 0, fileLinks: 0, indexed: 0, graphFiles: 0, graphNodes: 0, graphEdges: 0, picRecords: 0, fileEntries: 0, cacheEntries: 0, claimVectors: 0, reflectionNodes: 0, reflectionEdges: 0 };

  // 1. Every file id under the prefix that ANY store knows — including files a
  //    crashed sync wrote derived data for without saving the UKO.
  const ids = new Set();
  const collect = (name, list) => { for (const id of step(name, list) ?? []) if (id.startsWith(ukoPrefix) && id !== keepUkoId) ids.add(id); };
  collect('list:ukos', () => ukoStore.listUKOsByPrefix(ownerId, ukoPrefix, { includeRestricted: true }).map(u => u.id));
  collect('list:evidence', () => evidenceStore.fileIdsByPrefix(ownerId, ukoPrefix));
  collect('list:index', () => indexedFileIdsByPrefix(ownerId, ukoPrefix));
  collect('list:graph', () => graphFileIds(ownerId));
  collect('list:pic', () => [...picBucket(ownerId).lifecycle.keys()].filter(s => s.startsWith('uko:')).map(s => s.slice(4)));

  // 2. Retrieval-facing derived data first: facts/evidence (knowledge lane),
  //    their claim vectors, lifecycle records, the search index, the graph.
  const hashes = new Set();
  const sweptFactIds = new Set();
  for (const id of ids) {
    const uko = ukoStore.getUKO(ownerId, id, { includeRestricted: true });
    if (uko?.sourceFile?.hash) hashes.add(uko.sourceFile.hash);
    const factIds = step(`facts:${id}`, () => evidenceStore.factIdsForFile(ownerId, id)) ?? [];
    for (const fid of factIds) sweptFactIds.add(String(fid));
    step(`claimVectors:${id}`, () => {
      const ns = canonicalClaimNamespace(ownerId);
      const present = new Set(idsIn(ns));
      for (const f of factIds) if (present.has(String(f))) { removeVector(ns, String(f)); removed.claimVectors++; }
    });
    removed.picRecords += step(`pic:${id}`, () => forgetSubjects(ownerId, { ukoIds: [id], factIds })) ?? 0;
    if (step(`evidence:${id}`, () => evidenceStore.removeFile(ownerId, id))) { removed.fileLinks++; removed.facts += factIds.length; }
    if (step(`index:${id}`, () => removeUKOFromIndex(ownerId, id))) removed.indexed++;
    if (step(`graph:${id}`, () => removeGraphFile(ownerId, id))) removed.graphFiles++;
  }

  // 2b. Graph by provenance: entity nodes span files and carry no per-file link,
  //     so removeFile alone leaves an entity only the deleted source mentioned.
  if (ids.size) {
    const g = step('graph:detach', () => detachFiles(ownerId, [...ids]));
    if (g) { removed.graphNodes += g.nodes; removed.graphEdges += g.edges; }
  }

  // 3. File memory entries + content chunks (FILE RECALL / KNOWN FILES lanes).
  removed.fileEntries = step('fileMemory', () => forgetExternalFiles(ownerId, keyPrefix, { keep: keepFileKey ? [keepFileKey] : [] }).entries) ?? 0;

  // 4. The UKOs themselves, last — and the parse cache for content no live UKO still has.
  for (const id of ids) {
    if (step(`uko:${id}`, () => ukoStore.removeUKO(ownerId, id))) removed.ukos++;
  }
  for (const hash of hashes) {
    if (step('cache', () => ukoStore.dropCachedKnowledgeIfUnused(ownerId, hash))) removed.cacheEntries++;
  }

  // 5. Re-derive the owner graph from what remains (cross-file entities and
  //    contradictions that involved the removed facts disappear with them).
  if (rebuild && ids.size) step('graph:rebuild', () => rebuildGraphSafely(ownerId, { throwOnError: true }));

  // 5b. G0 (SD-9): the Reflection V2 snapshot holds entity labels; drop the
  //     entries the rebuilt graph no longer has (a deletion, not a world change).
  if (rebuild && ids.size) {
    const pr = step('reflection:prune', () => {
      const r = pruneReflectionSnapshot(ownerId, {
        isLiveNode: nid => getNode(ownerId, nid) != null,
        isLiveEdge: e => edgesOf(ownerId, e.from).some(x => x.id === e.id),
      });
      // Partitioned mode with this owner's reflection state not loaded: reported, not fatal —
      // failing here would make the disconnect itself un-completable.
      return r ?? { nodes: 0, edges: 0, deferred: true };
    });
    if (pr) { removed.reflectionNodes = pr.nodes; removed.reflectionEdges = pr.edges; if (pr.deferred) removed.reflectionDeferred = true; }
  }

  // 5d. Safety Fix 2 — make the deletion hold IN THE DATABASE, whatever another
  //     instance did meanwhile (authoritative partitions only; otherwise the JSON
  //     stores of this one process are the truth and the steps above suffice).
  //     (a) every pending write of the owner reaches the database (fenced);
  //     (b) each store's LATEST row is pruned of everything under the prefix via
  //         commit(): re-run on the newer row after a version conflict, so items
  //         another instance added or edited since this process loaded them go too.
  //     A concurrent writer elsewhere cannot bring them back afterwards: the
  //     merge lets an external deletion win and refuses unfenced external
  //     additions (core/storage/entryMerge.js, mindStore, reasoningGraph).
  const m = { ukoPrefix, keyPrefix, keepUkoId, keepFileKey };
  const durable = authoritativeExternalStores();
  if (durable) {
    const at = Date.now();
    const commitStep = async (name, fn) => { try { await fn(); } catch (err) { errors.push(`db:${name}: ${err?.code ?? ''} ${String(err?.message ?? err).slice(0, 160)}`.trim()); } };
    await commitStep('flush', () => flushOwnerStrict(ownerId));
    const pruneVia = prune => cur => { const r = prune(cur); return r.removed ? r.entry : undefined; };
    await commitStep('evidence', () => evidenceStore.evidencePartitionBinding().commit(ownerId, cur => {
      const r = pruneEvidence(cur, m, [...sweptFactIds]);
      for (const fid of r.factIds) sweptFactIds.add(String(fid));   // a re-run after a conflict only adds
      return r.removed ? r.entry : undefined;
    }, { ownerId }));
    const facts = () => [...sweptFactIds];
    await commitStep('ukos', () => ukoStore.ukoPartitionBinding().commit(ownerId, pruneVia(c => pruneUkos(c, m)), { ownerId }));
    await commitStep('fileindex', () => fileIndexPartitionBinding().commit(ownerId, pruneVia(c => pruneFileIndex(c, m)), { ownerId }));
    await commitStep('pic', () => picPartitionBinding().commit(ownerId, pruneVia(c => prunePic(c, m, facts())), { ownerId }));
    await commitStep('chunks', () => vectorsPartitionBinding().commit(externalFileNamespace(ownerId), pruneVia(c => pruneChunks(c, m)), { ownerId }));
    await commitStep('claimVectors', () => vectorsPartitionBinding().commit(canonicalClaimNamespace(ownerId), pruneVia(c => pruneClaimVectors(c, facts())), { ownerId }));
    await commitStep('mind', () => mindPartitionBinding().commit(ownerId, pruneVia(c => pruneMindFiles(c, m, at))));
    await commitStep('graph', () => graphPartitionBinding().commit(ownerId, pruneVia(c => pruneGraph(c, m, at))));
  }

  // 5c. G1-1: canonical (Postgres) World Model knowledge derived from this
  //     prefix — claims with independent support survive. No-op without
  //     Postgres. Runs even when no JSON-store artefact was found: canonical
  //     rows can outlive a crashed sync's local artefacts.
  let canonical = null;
  try {
    canonical = await forgetExternalSourceClaims(ownerId, { ukoPrefix, keepUkoId });
    // `removed` stays a flat map of numbers (callers sum/compare it); the full
    // canonical breakdown is returned separately as `canonical`.
    removed.canonicalClaims = canonical.counts.claimsDeleted;
    removed.canonicalSources = canonical.counts.sources;
    if (!canonical.complete) errors.push('canonical: knowledge remains under the prefix');
  } catch (err) {
    errors.push(`canonical: ${err?.message ?? err}`);
  }

  // 6. Verify: nothing under the prefix may remain anywhere we can look —
  //    with authoritative partitions, in the DATABASE (fresh reads), not here.
  const remaining = durable
    ? await remainingInDatabase(ownerId, m, [...sweptFactIds], errors)
    : (step('verify', () => remainingUnder(ownerId, { ukoPrefix, keyPrefix, keepUkoId, keepFileKey })) ?? null);
  if (remaining && canonical?.remaining && !canonical.remaining.skipped) {
    remaining.canonicalSources = canonical.remaining.sources;
    remaining.canonicalClaims = canonical.remaining.claimsRemaining;
    remaining.canonicalJobs = canonical.remaining.queuedJobs;
  }
  const complete = !errors.length && remaining != null && Object.values(remaining).every(n => n === 0);
  return { removed, remaining, complete, errors, removedUkoIds: [...ids], removedFactIds: [...sweptFactIds], canonical: canonical?.counts ?? null };
}

/** Counts of artefacts still stored under a prefix (all must be 0 after a complete deletion). */
export function remainingUnder(ownerId, { ukoPrefix, keyPrefix, keepUkoId = null, keepFileKey = null }) {
  const notKept = id => id !== keepUkoId;
  const mind = getMind(ownerId);
  const chunkPrefixKept = keepFileKey ? `${keepFileKey}#` : null;
  return {
    ukos:       ukoStore.listUKOsByPrefix(ownerId, ukoPrefix, { includeRestricted: true }).filter(u => notKept(u.id)).length,
    fileLinks:  evidenceStore.fileIdsByPrefix(ownerId, ukoPrefix).filter(notKept).length,
    indexed:    indexedFileIdsByPrefix(ownerId, ukoPrefix).filter(notKept).length,
    graphFiles: graphFileIds(ownerId).filter(id => id.startsWith(ukoPrefix) && notKept(id)).length,
    // Any node still citing a removed file as its provenance (entity, file, fact, …).
    graphRefs: NODE_TYPES.flatMap(type => nodesByType(ownerId, type))
      .filter(n => (n.sourceFiles ?? []).some(id => typeof id === 'string' && id.startsWith(ukoPrefix) && notKept(id))).length,
    picSubjects: [...picBucket(ownerId).lifecycle.keys()].filter(s => s.startsWith(`uko:${ukoPrefix}`) && s !== `uko:${keepUkoId}`).length,
    fileEntries: Object.keys(mind?.files ?? {}).filter(k => k.startsWith(keyPrefix) && k !== keepFileKey).length,
    chunks:     idsIn(externalFileNamespace(ownerId)).filter(id => id.startsWith(keyPrefix) && !(chunkPrefixKept && id.startsWith(chunkPrefixKept))).length,
  };
}

/** Safety Fix 2: are all stores an external source writes to partition-authoritative? */
function authoritativeExternalStores() {
  try {
    return [ukoStore.ukoPartitionBinding(), evidenceStore.evidencePartitionBinding(), fileIndexPartitionBinding(), picPartitionBinding(),
      vectorsPartitionBinding(), mindPartitionBinding(), graphPartitionBinding()].every(b => b?.authoritative?.() === true);
  } catch {
    return false;
  }
}

/**
 * Safety Fix 2: what is STILL under the prefix in the database — fresh reads of
 * every row, counted with the same prune definitions the deletion applied.
 * null (and an error) when a row cannot be read: completeness is then unknown.
 */
export async function remainingInDatabase(ownerId, m, factIds = [], errors = []) {
  try {
    const [uko, ev, idx, pic, chunks, claims, mind, graph] = await Promise.all([
      ukoStore.ukoPartitionBinding().readCommitted(ownerId, { ownerId }),
      evidenceStore.evidencePartitionBinding().readCommitted(ownerId, { ownerId }),
      fileIndexPartitionBinding().readCommitted(ownerId, { ownerId }),
      picPartitionBinding().readCommitted(ownerId, { ownerId }),
      vectorsPartitionBinding().readCommitted(externalFileNamespace(ownerId), { ownerId }),
      vectorsPartitionBinding().readCommitted(canonicalClaimNamespace(ownerId), { ownerId }),
      mindPartitionBinding().readCommitted(ownerId),
      graphPartitionBinding().readCommitted(ownerId),
    ]);
    const e = pruneEvidence(ev, m, factIds);   // the swept facts count even without their links
    const ids = [...new Set([...factIds.map(String), ...e.factIds.map(String)])];
    const g = pruneGraph(graph, m);
    return {
      ukos: pruneUkos(uko, m).removed,
      facts: e.facts, evidence: e.evidence, fileLinks: e.files,
      indexed: pruneFileIndex(idx, m).removed,
      picSubjects: prunePic(pic, m, ids).removed,
      chunks: pruneChunks(chunks, m).removed,
      claimVectors: pruneClaimVectors(claims, ids).removed,
      fileEntries: pruneMindFiles(mind, m).removed,
      graphFiles: g.files, graphRefs: g.refs,
    };
  } catch (err) {
    errors.push(`verify: ${String(err?.message ?? err).slice(0, 160)}`);
    return null;
  }
}

/** Remove every version of one resource except the kept one (no lock: callers hold it). */
function removeItemArtifacts(ownerId, sourceId, externalId, { keepUkoId, keepFileKey, rebuild = true }) {
  const { ukoPrefix, keyPrefix } = itemPrefixes(sourceId, externalId);
  return sweep(ownerId, { ukoPrefix, keyPrefix, keepUkoId, keepFileKey, rebuild });
}

/** Remove exactly one version's artefacts (a failed ingest attempt). */
function removeVersionArtifacts(ownerId, ident) {
  return sweep(ownerId, { ukoPrefix: ident.ukoId, keyPrefix: ident.fileKey, rebuild: false });
}

function rebuildGraphSafely(ownerId, { throwOnError = false } = {}) {
  try {
    rebuildOwnerGraph({ evidenceStore, ukoStore }, ownerId);
  } catch (err) {
    console.warn(`[EXTERNAL] graph rebuild failed owner=${ownerLogId(ownerId)}: ${err?.message ?? err}`);
    if (throwOnError) throw err;
  }
}

/** Test-only: whether a lock is held for an owner. */
export function _lockHeldForTests(ownerId) { return locks.has(ownerId); }
