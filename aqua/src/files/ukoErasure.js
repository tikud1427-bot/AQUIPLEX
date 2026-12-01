/**
 * AQUA Files — erasure of UKO-store content EVERYWHERE it is kept (2026-11-28, Gmail F1).
 *
 * Deleting a Gmail source (disconnect) or an account removed the objects from the live
 * store, but the store is one whole file mirrored to MongoDB, and the mirror's shrink
 * guard either REFUSED the shrunken file (the live Mongo doc kept the mailbox; a fresh
 * disk restored it) or kept the old file as a protected, never-pruned copy. Reproduced
 * on synthetic data (files/tests/gmailMirrorErasure.test.js, F1a/F1b).
 *
 * The protocol, for every intentional erasure:
 *   1. INTENT FIRST — files/erasureLedger.js records the erasure durably (atomic file +
 *      the mirror). From here on every load of any copy filters it out, so a crash at any
 *      later step cannot resurrect what was asked to be deleted.
 *   2. LOCAL — the caller's removal (externalSources sweep / ukoStore.purgeOwner). The
 *      store credits the removed bytes to the mirror's shrink guard (creditIntentionalShrink):
 *      only this removal is excused; the guard is unchanged for anything else.
 *   3. DURABLE — the store is flushed (atomic file), and the mirror's live doc is awaited
 *      (awaitMirrored): the deletion is complete only once Mongo holds the result.
 *   4. COPIES — every preserved copy of the store in the mirror (conflict, shrink-
 *      protected, local-recovery) is rewritten without the erased objects, chunk parts of
 *      superseded generations are deleted, the live doc is re-read and checked, and local
 *      backup files of the store (.bak, .local-*, …) are rewritten the same way.
 *   A step that cannot finish leaves the erasure INCOMPLETE (reported; disconnect stays
 *   `disconnect_incomplete` and a repeat finishes it). Pending scrubs are retried at boot.
 *
 * Per-resource erasures (a message deleted at the source, during a sync) do 1–2 and
 * defer 3–4 to one debounced scrub: a mirror round trip of a 27 MB store per removed
 * message would be unbounded. Their content is already filtered from every load (1).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as ukoStore from './ukoStore.js';
import { recordErasure, pendingScrubs, markScrubbed, filterStoreText, mentionsErased, hasErasures, LEDGER_FILE } from './erasureLedger.js';
import { awaitMirrored, scrubMirrorCopies, registerCopyScrubber, getMirrorStatus } from '../core/mongoMirror.js';
import { atomicWriteFileSync } from '../core/atomicStore.js';
import { dataPath } from '../core/dataDir.js';
import * as rawSidecar from './rawSidecar.js';
import { deleteStaleTempFiles } from './storeTempFiles.js';

const UKO_FILE = dataPath('.aqua-uko.json');
const UKO_NAME = path.basename(UKO_FILE);
const scrubber = Object.freeze({ transform: t => filterStoreText(t), mentions: t => mentionsErased(t) });
let mirrorWaitMs = 15_000;
/** TESTS ONLY — how long an erasure waits for the mirror to confirm a write. */
export function __setMirrorWaitForTests(ms) { mirrorWaitMs = ms; }

/** Rewrite local copies of the store (.bak, .v1.bak, .local-*, .pre-reextract-*, …) without erased objects. */
export function scrubLocalCopies() {
  const dir = path.dirname(UKO_FILE);
  const out = { ok: true, scanned: 0, scrubbed: 0, unscrubbable: [] };
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.startsWith(`${UKO_NAME}.`) && !n.endsWith('.tmp')); } catch { return out; }
  for (const n of names) {
    const file = path.join(dir, n);
    let text;
    try { if (!fs.statSync(file).isFile()) continue; text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    out.scanned++;
    try {
      const r = filterStoreText(text);
      if (r.changed) { atomicWriteFileSync(file, r.text); out.scrubbed++; }
    } catch {
      // Not parseable (a corrupt snapshot kept for manual recovery): rewritten only if it
      // provably holds nothing erased; otherwise reported — never silently passed.
      if (mentionsErased(text)) { out.unscrubbable.push(n); out.ok = false; }
    }
  }
  return out;
}

/** Scrub preserved mirror copies + local copies; mark the ledger when nothing erased is left. */
export async function scrubEverywhere() {
  const pending = pendingScrubs().map(e => e.id);
  const mirror = await scrubMirrorCopies(UKO_FILE, scrubber);
  const local = scrubLocalCopies();
  // Phase 4I: temp files of processes that are gone can hold any older state of the store —
  // including what this erasure covers; they are not copies the ledger can rewrite: deleted.
  local.tempDeleted = deleteStaleTempFiles();
  // Phase 4F prototype: encrypted raw segments — covered segments deleted (locally + mirror,
  // copies included), entries of erased objects removed from the copies of the others.
  rawSidecar.cleanupErased();
  rawSidecar.flushSync();
  const raw = { deletes: await rawSidecar.settleDeletes(), copies: [] };
  for (const f of rawSidecar.takeTouched()) raw.copies.push(await scrubMirrorCopies(f, { transform: t => rawSidecar.scrubSegmentText(t), mentions: rawSidecar.segmentMentions }));
  mirror.raw = raw;
  const ok = mirror.ok && local.ok && raw.deletes.ok && raw.copies.every(c => c.ok);
  if (ok && pending.length) markScrubbed(pending);
  return { ok, mirror, local };
}

let scrubTimer = null, scrubAttempts = 0;
/** Deferred scrub (per-resource erasures, boot retry). Retries with backoff until it succeeds. */
export function scheduleScrub(delayMs = 3_000) {
  if (scrubTimer) return;
  scrubTimer = setTimeout(async () => {
    scrubTimer = null;
    const r = await scrubEverywhere().catch(err => ({ ok: false, error: String(err?.message ?? err) }));
    if (r.ok) { scrubAttempts = 0; return; }
    scrubAttempts++;
    if (scrubAttempts <= 12) scheduleScrub(Math.min(10 * 60_000, 5_000 * 2 ** scrubAttempts));
    else console.warn('[ERASURE] the scrub of erased UKO content keeps failing; it runs again on the next erasure or restart');
  }, delayMs);
  scrubTimer.unref?.();
}

const short = r => (r ? { ok: r.ok === true, ...(r.reason ? { reason: r.reason } : {}), ...(r.skipped ? { skipped: r.skipped } : {}) } : null);

/**
 * Erase UKO content (see the header). `removeLocal` performs the local removal and its
 * return value is reported as `local`.
 * @returns {Promise<{ complete, entryId, local, mirror: object, errors: string[] }>}
 */
export async function eraseUkoContent({ ownerId, ukoPrefix = null, dataClass = null, reason, removeLocal, scrub = 'now' } = {}) {
  const errors = [];
  let entry = null;
  try { entry = recordErasure({ ownerId, ukoPrefix, dataClass, reason }); registerCopyScrubber(UKO_FILE, scrubber); }
  catch (err) { errors.push(`ledger: ${err?.message ?? err}`); }
  const ledger = await awaitMirrored(LEDGER_FILE, { timeoutMs: mirrorWaitMs });

  let local = null;
  try { local = await removeLocal(); } catch (err) { errors.push(`local: ${err?.message ?? err}`); }

  let live = { ok: true, reason: 'deferred' };
  let copies = null;
  if (scrub === 'now') {
    try { await ukoStore.flushUKOStore(); } catch (err) { errors.push(`flush: ${err?.message ?? err}`); }
    live = await awaitMirrored(UKO_FILE, { timeoutMs: mirrorWaitMs });
    copies = await scrubEverywhere();
  } else {
    scheduleScrub();
  }
  const mirror = { ledger: short(ledger), live: short(live), copies: copies ? { ok: copies.ok, live: copies.mirror.live, scrubbed: copies.mirror.scrubbed, partsDeleted: copies.mirror.partsDeleted, unscrubbable: copies.mirror.unscrubbable.length + copies.local.unscrubbable.length, localScrubbed: copies.local.scrubbed, ...(copies.mirror.skipped ? { skipped: copies.mirror.skipped } : {}) } : { deferred: true } };
  if (!ledger.ok) errors.push(`mirror: the erasure record is not in the mirror yet (${ledger.reason})`);
  if (!live.ok) errors.push(`mirror: the store without this content is not in the mirror yet (${live.reason})`);
  if (copies && !copies.ok) errors.push(`mirror: erased content may remain in a preserved copy (${copies.mirror.skipped ?? copies.mirror.error ?? `live ${copies.mirror.live}, ${mirror.copies.unscrubbable} unscrubbable`})`);
  return { complete: errors.length === 0, entryId: entry?.id ?? null, local, mirror, errors };
}

/** Status for health/diagnostics: pending scrubs and the mirror's shrink-guard counters. */
export function erasureStatus() {
  return { pendingScrubs: pendingScrubs().length, shrinkGuard: getMirrorStatus().shrinkGuard ?? null };
}

// Boot: copies preserved later must be scrubbed too; and an erasure whose scrub did not
// finish (or a stale generation the load just filtered) is scrubbed again.
if (hasErasures()) registerCopyScrubber(UKO_FILE, scrubber);
if (pendingScrubs().length || ukoStore.loadFilteredCount() > 0) scheduleScrub(5_000);
