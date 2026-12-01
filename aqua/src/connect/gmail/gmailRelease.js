/**
 * AQUA Connect — Gmail RELEASE WIRING (2026-12-01).
 *
 * Connects the storage-privacy mechanisms of Phases 4F–4L to the real Gmail lifecycle, and adds
 * the release limits. Nothing here re-implements them; it decides WHEN they run and REFUSES Gmail
 * when they cannot.
 *
 *   ENCRYPTED STORAGE IS MANDATORY. With Gmail Connect on, productionDeps calls
 *   enableGmailStorage({ vault }) at build time:
 *     · the raw sidecar (4F) AND the encrypted rollback store (4G) are turned on with the
 *       connector vault — every Gmail message body saved from then on is sealed in a segment;
 *       previous extraction generations go to encrypted rollback segments;
 *     · importing emailGenerations registers the 4K sync-replacement cleanup listener and
 *       its boot check (4I post-commit scrub, 4J race checks ride along);
 *     · there is NO plaintext fallback: an unavailable vault, or the store partitions (not
 *       covered by 4E–4L), leave Gmail BLOCKED — connect and sync are refused, never run in clear.
 *   BOOT RECOVERY (once, in the background; Gmail connect/sync wait for it):
 *     1. checkStorageMigrations (4H) — resumes a migration left pending by a restart;
 *     2. every Gmail source still holding resident plaintext (bodies, previous generations)
 *        is migrated (migrateGmailStorage, under the owner lock, verified, copies scrubbed);
 *        an owner whose migration does not complete is BLOCKED for connect/sync (reads stay);
 *     3. checkGenerations (4D/4I/4K) — resumes activations, rollbacks, pending scrubs;
 *     4. extraction upgrade — a source whose records were made by an older extractor is
 *        re-extracted through activateExtraction (encrypted rollback record, verified commit,
 *        post-commit scrub; a failed verification rolls back). Failure leaves the old records.
 *   CAPACITY (admitImport, called by the sync engine before every import batch and with the
 *   listing's size estimate): bounded per owner and per process (the store is one in-memory
 *   whole file for every user), plus a heap check. Refusals are FAILED syncs with a fixed code —
 *   never a success — and what was imported stays durable for a retry.
 *   SINGLE INSTANCE: singleInstanceProblem — the operator must declare a one-instance
 *   deployment (AQUA_GMAIL_SINGLE_INSTANCE=1) and, when the Mongo mirror is configured, this
 *   instance must hold its writer lease with no second writer detected. Checked before connect,
 *   before a sync starts, and before every import batch.
 *
 * Never logs or returns content: codes, counts and owner pseudonyms only.
 */
import v8 from 'node:v8';
import { getMirrorStatus } from '../../core/mongoMirror.js';
import { dataClassOfSource } from '../../core/dataClass.js';
import { runWithDataClass } from '../../core/egressGuard.js';
import { ownerLogId } from '../../core/logSafety.js';
import * as ukoStore from '../../files/ukoStore.js';
import * as rawSidecar from '../../files/rawSidecar.js';
import { sourcePrefixes } from '../../files/externalIdentity.js';

export const GMAIL_CLASS = 'external:gmail';

/**
 * Release limits, from the measurements of Phases 4E–4K (full API, Node 22, 512 MB container,
 * heap limit ≈ 259 MB, ~20 KB per real message, sidecar + rollback store on):
 *   1,367 messages: activation 173 MB (67 %); 2,500: idle ≈ 116 MB, 4K cleanup 170 MB (66 %);
 *   5,000: cleanup 222 MB (86 %), erase right after 241 MB (93 %) — the boundary.
 * The store holds EVERY user's objects in one process, so the per-process total is the real
 * bound: 2,500 keeps the measured worst case near two thirds of the heap. One owner may use most
 * of it (a founder / first-customer mailbox); a larger mailbox is refused, not partially served.
 */
export const GMAIL_RELEASE_LIMITS = Object.freeze({
  maxMessagesPerOwner: 2_000,
  maxMessagesTotal: 2_500,
  maxHeapFraction: 0.8,        // no new import batch while the heap is above 80 % of its limit
});

export class GmailReleaseError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ── state ─────────────────────────────────────────────────────────────────────
const state = {
  phase: 'off',               // off | starting | ready | blocked
  code: null, reason: null,   // why blocked
  blockedOwners: new Map(),   // ownerId → code (storage migration incomplete)
  boot: null,                 // content-free summary of the last boot recovery
  bootPromise: null,
};
let limits = GMAIL_RELEASE_LIMITS;
let heapStats = () => v8.getHeapStatistics();
let mirrorStatus = () => getMirrorStatus();

const MESSAGES = {
  CREDENTIAL_KEY_UNAVAILABLE: 'Gmail is unavailable: the connector key (AQUA_CONNECTOR_KEY) is missing or invalid, and Gmail content is only ever stored encrypted with it',
  STORE_PARTITIONS_UNSUPPORTED: 'Gmail is unavailable: encrypted Gmail storage supports the whole-file UKO store only (AQUA_STORE_PARTITIONS must be off)',
  STORAGE_SETUP_FAILED: 'Gmail is unavailable: encrypted Gmail storage could not be set up',
  GMAIL_STORAGE_STARTING: 'Gmail storage is being checked after a restart; try again in a moment',
  STORAGE_MIGRATION_INCOMPLETE: 'Your existing Gmail data is still being moved to encrypted storage; Gmail sync is paused until that completes',
};

/**
 * Turn on encrypted Gmail storage and start the boot recovery. Idempotent per process.
 * @returns {{ ok: boolean, code?: string }}
 */
export function enableGmailStorage({ vault, log = console } = {}) {
  if (state.phase !== 'off') return state.phase === 'blocked' ? { ok: false, code: state.code } : { ok: true };
  const block = code => {
    state.phase = 'blocked'; state.code = code; state.reason = MESSAGES[code];
    log.warn?.(`[GMAIL] Gmail blocked: ${code} — ${MESSAGES[code]}`);
    return { ok: false, code };
  };
  if (!vault || vault.unavailable || typeof vault.contentCipher !== 'function') return block('CREDENTIAL_KEY_UNAVAILABLE');
  if (ukoStore.ukoPartitionBinding()?.mode !== 'off') return block('STORE_PARTITIONS_UNSUPPORTED');
  try { rawSidecar.enableRawSidecar({ vault, rollback: true }); }
  catch { return block('STORAGE_SETUP_FAILED'); }
  state.phase = 'starting';
  state.bootPromise = runBootRecovery({ log }).then(summary => {
    state.boot = summary;
    if (state.phase === 'starting') state.phase = 'ready';
    log.log?.(`[GMAIL] encrypted Gmail storage ready: ${JSON.stringify(summary)}`);
    return summary;
  }, err => {
    // A recovery step that THROWS (not one that reports incomplete) leaves Gmail blocked:
    // nothing is known about the state of the encrypted storage.
    state.phase = 'blocked'; state.code = 'STORAGE_SETUP_FAILED'; state.reason = MESSAGES.STORAGE_SETUP_FAILED;
    log.warn?.(`[GMAIL] Gmail blocked: boot recovery failed (${String(err?.code ?? 'ERROR').slice(0, 40)})`);
    return null;
  });
  return { ok: true };
}

/** Sources (per owner) holding Gmail objects, with their plaintext counts. Content-free. */
function gmailSources() {
  const out = [];
  for (const [ownerId, o] of ukoStore.censusByDataClass(GMAIL_CLASS).owners) {
    if (!ownerId.startsWith('user:')) continue;
    for (const [sourceId, s] of o.sources) out.push({ ownerId, sourceId, ...s });
  }
  return out;
}

async function runBootRecovery({ log }) {
  const [M, G, U] = await Promise.all([
    import('./emailStorageMigration.js'),
    import('./emailGenerations.js'),      // registers the 4K sync-replacement cleanup listener
    import('./emailUnderstanding.js'),
  ]);
  const summary = { resumedMigrations: 0, migrated: 0, migrationIncomplete: 0, generations: 0, upgraded: 0, upgradeFailed: 0 };
  // 1. migrations a restart interrupted (MOVE or SCRUB)
  for (const r of await M.checkStorageMigrations()) {
    summary.resumedMigrations++;
    if (r.action === 'resumed' && r.result?.state !== 'complete') block(r.ownerKey, r.result?.code);
  }
  // 2. plaintext still resident (data stored before encrypted storage was on)
  for (const s of gmailSources()) {
    if (!s.residentRaw && !s.residentPrevious) continue;
    let r;
    try { r = await M.migrateGmailStorage({ ownerId: s.ownerId, sourceId: s.sourceId }); }
    catch (err) { r = { state: 'refused', code: err?.code ?? 'ERROR' }; }
    if (r?.state === 'complete') { summary.migrated++; state.blockedOwners.delete(s.ownerId); }
    else if (r?.code !== 'SOURCE_ERASED') { summary.migrationIncomplete++; block(s.ownerId, r?.code); }
  }
  // 3. extraction generations: pending activations / rollbacks / scrubs
  summary.generations = (await G.checkGenerations()).filter(x => x.action !== 'ok').length;
  // 4. records made by an older extractor → a new generation (encrypted rollback + scrub)
  for (const s of gmailSources()) {
    if (state.blockedOwners.has(s.ownerId)) continue;
    if (G.extractionStatus({ ownerId: s.ownerId, sourceId: s.sourceId }).active?.extractor === U.EXTRACTOR.version) continue;   // done for this extractor (refused objects keep theirs)
    const { ukoPrefix } = sourcePrefixes(s.sourceId);
    const old = runWithDataClass(GMAIL_CLASS, () => ukoStore.listUKOsByPrefix(s.ownerId, ukoPrefix, { includeRestricted: true })
      .some(u => u.emailUnderstanding && u.emailUnderstanding.extractor?.version !== U.EXTRACTOR.version));
    if (!old) continue;
    let r;
    try { r = await G.activateExtraction({ ownerId: s.ownerId, sourceId: s.sourceId }); }
    catch (err) { r = { state: 'refused', code: err?.code ?? 'ERROR' }; }
    if (r?.state === 'active' || r?.state === 'already-active') summary.upgraded++;
    else { summary.upgradeFailed++; log.warn?.(`[GMAIL] extraction upgrade not applied owner=${ownerLogId(s.ownerId)} state=${r?.state} code=${String(r?.code ?? '-').slice(0, 40)}`); }
  }
  return summary;

  function block(ownerId, code) {
    if (typeof ownerId !== 'string') return;
    state.blockedOwners.set(ownerId, 'STORAGE_MIGRATION_INCOMPLETE');
    log.warn?.(`[GMAIL] storage migration incomplete owner=${ownerLogId(ownerId)} code=${String(code ?? '-').slice(0, 40)}; Gmail connect/sync refused for this owner until it completes`);
  }
}

/** Resolves when the boot recovery has finished (tests, operators). */
export const gmailStorageSettled = () => state.bootPromise ?? Promise.resolve(null);

// ── single instance ───────────────────────────────────────────────────────────
/**
 * Why this deployment may NOT run Gmail as a single instance, or null. The UKO store is a
 * single-writer whole file and a sync runs inside the API process: a second instance would hold
 * its own copy (a disconnect or account deletion on one would not reach the other).
 */
export function singleInstanceProblem(env = process.env) {
  if (String(env.AQUA_GMAIL_SINGLE_INSTANCE ?? '').trim() !== '1') {
    return { code: 'SINGLE_INSTANCE_REQUIRED', message: 'Gmail requires a single-instance deployment. Run the API as exactly one instance (Cloud Run maxScale 1 / one Render instance) and set AQUA_GMAIL_SINGLE_INSTANCE=1.' };
  }
  const s = mirrorStatus();
  if (!s?.enabled) return null;   // no shared backup: one disk, one process (declared above)
  if (!s.connected) return { code: 'INSTANCE_NOT_CONFIRMED', message: 'Gmail is waiting for the storage backup (MongoDB) to confirm this is the only writing instance; try again shortly.' };
  if (s.role !== 'writer') return { code: 'INSTANCE_NOT_WRITER', message: 'Gmail runs only on the instance that writes the storage backup (AQUA_MIRROR_ROLE=writer).' };
  if (s.multiWriterConflict) return { code: 'MULTIPLE_INSTANCES_DETECTED', message: 'Another instance is writing the same storage; Gmail is refused until the deployment runs as one instance.' };
  if (!s.leader) return { code: 'ANOTHER_INSTANCE_ACTIVE', message: 'Another instance holds the storage writer lease; Gmail runs only on that instance. Scale the API to one instance.' };
  return null;
}

// ── operation gates ───────────────────────────────────────────────────────────
/**
 * May `ownerId` start a Gmail connect or sync now? null, or { code, message }.
 * Removal operations (pause, revoke, disconnect, account deletion) are NEVER gated: they only
 * reduce what is held.
 */
export function gmailOperationProblem({ ownerId = null, env = process.env } = {}) {
  if (state.phase === 'off') return { code: 'STORAGE_SETUP_FAILED', message: MESSAGES.STORAGE_SETUP_FAILED };
  if (state.phase === 'blocked') return { code: state.code, message: state.reason };
  const inst = singleInstanceProblem(env);
  if (inst) return inst;
  if (state.phase === 'starting') return { code: 'GMAIL_STORAGE_STARTING', message: MESSAGES.GMAIL_STORAGE_STARTING };
  if (ownerId && state.blockedOwners.has(ownerId)) {
    retryOwnerMigration(ownerId);
    return { code: 'STORAGE_MIGRATION_INCOMPLETE', message: MESSAGES.STORAGE_MIGRATION_INCOMPLETE };
  }
  return null;
}

/** A blocked owner's migration is retried (single flight) when they next try to use Gmail. */
const retrying = new Map();
function retryOwnerMigration(ownerId) {
  if (retrying.has(ownerId)) return;
  const run = (async () => {
    const M = await import('./emailStorageMigration.js');
    let done = true;
    for (const s of gmailSources().filter(x => x.ownerId === ownerId)) {
      let r;
      try { r = await M.migrateGmailStorage({ ownerId, sourceId: s.sourceId }); } catch (err) { r = { state: 'refused', code: err?.code }; }
      if (r?.state !== 'complete' && r?.code !== 'SOURCE_ERASED') done = false;
    }
    if (done) state.blockedOwners.delete(ownerId);
  })().catch(() => {}).finally(() => retrying.delete(ownerId));
  retrying.set(ownerId, run);
}
/** TESTS ONLY — resolves when retried migrations have finished. */
export const __awaitMigrationRetriesForTests = () => Promise.all([...retrying.values()]);

/**
 * Capacity admission for the sync engine (connectService → runSync `admit`). Only Gmail sources
 * are limited. `phase: 'estimate'` carries the listing's size estimate (before anything is
 * fetched); `phase: 'batch'` the number of NEW messages the next batch would add.
 * @returns {null | { code: string, error: string }}
 */
export function admitImport({ ownerId, sourceId, phase, estimate = null, newCount = 0, env = process.env } = {}) {
  if (dataClassOfSource(sourceId) !== GMAIL_CLASS) return null;
  const gate = gmailOperationProblem({ ownerId, env });
  if (gate) return { code: gate.code, error: gate.message };
  const census = ukoStore.censusByDataClass(GMAIL_CLASS);
  const own = census.owners.get(ownerId)?.count ?? 0;
  const others = census.total - own;
  const { maxMessagesPerOwner: perOwner, maxMessagesTotal: total } = limits;
  const tooLarge = n => ({ code: 'MAILBOX_TOO_LARGE', error: `This mailbox has about ${n} messages; this release supports up to ${perOwner} per account. Nothing beyond the limit was imported.` });
  const full = () => ({ code: 'GMAIL_CAPACITY_REACHED', error: `This server has reached its Gmail capacity (${total} messages across all accounts). Nothing beyond the limit was imported.` });
  if (phase === 'estimate') {
    if (!Number.isFinite(estimate) || estimate < 0) return null;
    const after = Math.max(own, estimate);   // a re-listing counts what is already held once
    if (after > perOwner) return tooLarge(estimate);
    if (others + after > total) return full();
    return null;
  }
  const n = Math.max(0, Number(newCount) || 0);
  if (own + n > perOwner) return tooLarge(own + n);
  if (census.total + n > total) return full();
  const h = heapStats();
  if (h?.heap_size_limit > 0 && h.used_heap_size / h.heap_size_limit > limits.maxHeapFraction) {
    return { code: 'MEMORY_PRESSURE', error: 'The server is low on memory; the sync stopped before importing more. Imported messages are kept — try again later.' };
  }
  return null;
}

/** Owner-scoped, content-free status for the Email page (and operators). */
export function gmailReleaseStatus({ ownerId = null, env = process.env } = {}) {
  const census = ukoStore.censusByDataClass(GMAIL_CLASS);
  const p = gmailOperationProblem({ ownerId, env });
  return {
    storage: state.phase === 'ready' ? 'encrypted' : state.phase,
    available: p == null,
    reason: p?.code ?? null,
    message: p?.message ?? null,
    limits: { maxMessagesPerAccount: limits.maxMessagesPerOwner },
    messagesHeld: ownerId ? census.owners.get(ownerId)?.count ?? 0 : null,
  };
}

// ── test seams ────────────────────────────────────────────────────────────────
/** TESTS ONLY. */
export function __setReleaseLimitsForTests(l) { limits = l ? Object.freeze({ ...GMAIL_RELEASE_LIMITS, ...l }) : GMAIL_RELEASE_LIMITS; }
export function __setHeapStatsForTests(fn) { heapStats = typeof fn === 'function' ? fn : () => v8.getHeapStatistics(); }
export function __setMirrorStatusForTests(fn) { mirrorStatus = typeof fn === 'function' ? fn : () => getMirrorStatus(); }
export function __releaseStateForTests() { return { phase: state.phase, code: state.code, blockedOwners: [...state.blockedOwners.keys()], boot: state.boot }; }
export function __resetReleaseForTests() { state.phase = 'off'; state.code = null; state.reason = null; state.blockedOwners.clear(); state.boot = null; state.bootPromise = null; }
