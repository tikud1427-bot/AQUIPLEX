/**
 * Gmail Phase 4L (2026-11-30) — an account purge completing WHILE an ordinary Gmail SYNC import is
 * in flight (account purge takes no owner lock; the sync holds the external-source owner lock).
 * Before 4L, the resumed import's saveUKO put the purged owner's messages back into the live store
 * (saveUKO re-creates the owner's map) and the sync's own flushImports carried them to the local
 * file and the mirror — after the purge had reported completion. Phase 4J covered activation and
 * rollback only.
 *
 * Deterministic: a test hook (externalSources.__setSyncAwaitHookForTests and
 * fileEngine.__setIngestAwaitHookForTests) runs the REAL purgeOwnerData to completion at one await
 * of the sync import; the sync then resumes. Everything is checked IN THE SAME PROCESS (no reload,
 * so no load-time ledger filter helps), then again on a fresh disk hydrated from the mirror.
 * Synthetic MOCK Gmail only; live Mongo via ERASURE_LIVE_MONGO_BASE.
 *
 * Checked after every case, for the purged owner (al): no object in the in-memory store; no new
 * (ZQNEWAL) or old (ZQOLDAL) content and no store entry of al in any local file (live store, .bak,
 * recovery copy, temp files) nor in any mirror body (live doc, preserved copies, every chunk set —
 * orphan parts included); no raw/rollback segment of al; no generations-journal record; no
 * connection record (no cursor / checkpoint). The other owner (bo: Gmail + an upload) is
 * byte-identical.
 *
 *   L0  every pause point is reached by an ordinary sync (the hooks are not vacuous)
 *   L1  new mail; purge at each await: lock acquired, deletion-record check, after parse, after
 *       knowledge enrichment, right before the save, after the ingest, before the sync returns,
 *       after the sync's flushImports
 *   L2  replaced messages (new versions) with the rollback store on: the same awaits plus the
 *       old-version cleanup; the 4K superseded-version note never records the purged source
 *   L3  sidecar on, new mail, purge right before the save: no raw segment of al is written
 *   L4  after the race, the next purge and a sync of the other owner behave normally
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const OLD = 'ZQOLDAL';   // in al's messages imported before the race
const NEW = 'ZQNEWAL';   // only in the messages the racing sync imports
const REPLACED_IDS = Array.from({ length: 3 }, (_, i) => `18c${String(i).padStart(13, '0')}`);

const PURGE_KEEPS = ['.aqua-erasures.json', '.aqua-mind.json'];
const ownerMark = w => `${JSON.stringify(w.ownerKey('al'))}:{"ext_`;
const segMark = w => `"owner":${JSON.stringify(w.ownerKey('al'))},"sourceTag"`;

/** One host: seed, plant every kind of copy, race, then inspect the SAME process. */
function race(tag, label, { mode = 'new', opts = {} } = {}) {
  const w = world(tag, { chunkBytes: 60_000, ...opts });
  const a = w.disk();
  const racing = mode === 'new'
    ? { op: 'syncAgain', user: 'al', add: 3, rawMarker: NEW }
    : { op: 'replaceMessages', user: 'al', externalIds: REPLACED_IDS, tag: NEW };
  const o = w.host(a, [
    { op: 'seedGmail', user: 'al', n: 6, words: 200, rawMarker: OLD },
    { op: 'seedGmail', user: 'bo', n: 4 }, { op: 'seedUpload', user: 'bo', n: 1 }, { op: 'flush' },
    { op: 'snapshotBak' }, { op: 'plantLocal' }, { op: 'preserveLiveCopy' },
    ...(mode === 'replace' ? [{ op: 'syncScrubDebounce', ms: 86_400_000 }] : []),
    { op: 'fingerprint', user: 'bo' }, { op: 'list', user: 'bo' },
    { op: 'syncPurgeAt', user: 'al', label },
    racing,
    { op: 'flush' },
    { op: 'syncLabels' }, { op: 'lastPurge' }, { op: 'list', user: 'al' }, { op: 'segmentOwners' },
    { op: 'diskScan', markers: [ownerMark(w), segMark(w), NEW, OLD, w.ownerKey('al')] },
    { op: 'genStatus', user: 'al' }, { op: 'connState', user: 'al' },
    // what the 4K timer does for a pending cleanup (here: 24 h debounce) — it prunes an erased source
    ...(mode === 'replace' ? [{ op: 'runSyncScrub', user: 'al' }, { op: 'genStatus', user: 'al' }, { op: 'diskScan', markers: [w.ownerKey('al')] }] : []),
    { op: 'fingerprint', user: 'bo' }, { op: 'list', user: 'bo' },
  ]);
  return { w, a, o, bo0: by(o, 'fingerprint', 0), boList0: by(o, 'list', 0) };
}

function assertNothingBack({ w, a, o, bo0, boList0 }, label, expectPurgeAt) {
  const labels = by(o, 'syncLabels');
  assert.equal(labels.purgedAt, expectPurgeAt, `${label}: the purge ran at the pause point (reached: ${JSON.stringify(labels.labels)})`);
  // Purged before the ingest: the erased owner's fetched mail is not even parsed afterwards.
  if (['locked', 'afterDeletionCheck'].includes(expectPurgeAt)) assert.ok(!labels.labels.includes('ingest:afterParse'), `${label}: nothing parsed after the purge: ${JSON.stringify(labels.labels)}`);
  const p = by(o, 'lastPurge');
  assert.equal(p.ran, true, `${label}: the purge ran mid-sync`);
  assert.equal(p.complete, true, `${label}: the purge completed: ${JSON.stringify(p.errors)}`);

  // the racing process itself — memory and every local file, no reload
  assert.equal(by(o, 'list', 1).gmail, 0, `${label}: no object of the purged owner in the in-memory store`);
  assert.equal(by(o, 'list', 1).uploads, 0, `${label}: no upload of the purged owner`);
  const hits = by(o, 'diskScan').hits;
  for (const mk of [ownerMark(w), segMark(w), NEW, OLD]) assert.deepEqual(hits[mk], [], `${label}: ${mk} in local files: ${JSON.stringify(hits[mk])}`);
  assert.ok(!Object.keys(by(o, 'segmentOwners').owners).includes(w.ownerKey('al')), `${label}: no raw/rollback segment of the purged owner`);
  // Owner-keyed files left on disk: exactly what a purge with no sync running leaves — the erasure
  // ledger and the mind store's deleted-owner tombstone. (Before 4L the race also re-created empty
  // evidence / PIC / graph buckets of the deleted owner.)
  // A journal note made BEFORE the purge (purge at 'afterFlush') is on disk until the cleanup run.
  const ownerFiles = (expectPurgeAt === 'afterFlush' ? o.filter(x => x.op === 'diskScan').at(-1) : by(o, 'diskScan')).hits[w.ownerKey('al')];
  assert.deepEqual(ownerFiles.filter(n => !PURGE_KEEPS.includes(n)), [], `${label}: files naming the purged owner: ${JSON.stringify(ownerFiles)}`);
  // Generations journal: a sync that resumes after the purge records nothing for the erased source.
  // A note made BEFORE the purge (purge at 'afterFlush') is pruned by the 4K cleanup run (pre-existing, lazy).
  const journalOf = st => [st.active, st.pending, st.scrubPending, st.syncScrubPending ?? null];
  if (expectPurgeAt !== 'afterFlush') assert.deepEqual(journalOf(by(o, 'genStatus', 0)), [null, null, null, null], `${label}: no journal record of the purged source: ${JSON.stringify(by(o, 'genStatus', 0))}`);
  const last = o.filter(x => x.op === 'genStatus').at(-1);
  assert.deepEqual(journalOf(last), [null, null, null, null], `${label}: no journal record after the cleanup run: ${JSON.stringify(last)}`);
  assert.equal(by(o, 'connState').connections, 0, `${label}: no connection record (cursor / checkpoint) of the purged owner: ${JSON.stringify(by(o, 'connState'))}`);

  // the mirror: live doc, preserved copies, every chunk set (orphan parts included)
  for (const mk of [ownerMark(w), segMark(w), NEW, OLD]) assert.deepEqual(w.scan(mk), [], `${label}: ${mk} in the mirror: ${JSON.stringify(w.scan(mk))}`);

  // the other owner: unchanged, in this process and on a fresh disk
  assert.deepEqual(by(o, 'fingerprint', 1), bo0, `${label}: the other owner's records and upload unchanged`);
  assert.deepEqual(by(o, 'list', 2), boList0);
  const f = w.host(w.disk(), [{ op: 'list', user: 'al' }, { op: 'diskScan', markers: [ownerMark(w), NEW, OLD] }, { op: 'fingerprint', user: 'bo' }]);
  assert.equal(by(f, 'list').gmail, 0, `${label}: fresh disk: nothing of the purged owner`);
  for (const mk of [ownerMark(w), NEW, OLD]) assert.deepEqual(by(f, 'diskScan').hits[mk], [], `${label}: fresh disk: ${mk}`);
  assert.deepEqual(by(f, 'fingerprint'), bo0, `${label}: fresh disk: the other owner unchanged`);
}

const NEW_MAIL = ['locked', 'afterDeletionCheck', 'ingest:afterParse', 'ingest:afterKnowledge', 'ingest:beforeSave', 'afterIngest', 'beforeReturn', 'afterFlush'];
const REPLACE = ['ingest:afterKnowledge', 'afterIngest', 'afterReplaceCleanup', 'beforeReturn', 'afterFlush'];

describe('Gmail account purge vs an in-flight sync import (Phase 4L)', () => {
  test('L0 · an ordinary sync reaches every pause point (new mail and replaced messages)', () => {
    const w = world('l0', { chunkBytes: 60_000, rollback: true });
    const o = w.host(w.disk(), [
      { op: 'seedGmail', user: 'al', n: 4 }, { op: 'flush' },
      { op: 'syncPurgeAt', user: 'al', label: 'never' }, { op: 'syncAgain', user: 'al', add: 2 }, { op: 'syncLabels' },
      { op: 'syncPurgeAt', user: 'al', label: 'never' }, { op: 'replaceMessages', user: 'al', externalIds: REPLACED_IDS.slice(0, 2), tag: 'x' }, { op: 'syncLabels' },
      { op: 'list', user: 'al' },
    ]);
    const fresh = by(o, 'syncLabels', 0), repl = by(o, 'syncLabels', 1);
    for (const l of NEW_MAIL) assert.ok(fresh.labels.includes(l), `new mail reaches ${l}: ${JSON.stringify(fresh.labels)}`);
    for (const l of REPLACE) assert.ok(repl.labels.includes(l), `replacement reaches ${l}: ${JSON.stringify(repl.labels)}`);
    assert.equal(by(o, 'syncAgain').created, 2, 'the hooks change nothing: the new mail is imported');
    assert.equal(by(o, 'list').gmail, 6);
  });

  for (const label of NEW_MAIL) {
    test(`L1 · new mail; the purge completes at '${label}'; nothing of the owner comes back`, () => {
      assertNothingBack(race(`l1-${label.replace(/\W/g, '')}`, label), `L1 ${label}`, label);
    });
  }

  for (const label of REPLACE) {
    test(`L2 · replaced messages (rollback store on); the purge completes at '${label}'`, () => {
      assertNothingBack(race(`l2-${label.replace(/\W/g, '')}`, label, { mode: 'replace', opts: { rollback: true } }), `L2 ${label}`, label);
    });
  }

  for (const label of ['ingest:beforeSave', 'afterIngest']) {
    test(`L3 · raw sidecar on, new mail; the purge completes at '${label}'; no raw segment of the owner`, () => {
      assertNothingBack(race(`l3-${label.replace(/\W/g, '')}`, label, { opts: { sidecar: true } }), `L3 ${label}`, label);
    });
  }

  test('L4 · after the race: a repeated purge is clean and the other owner still syncs', () => {
    const w = world('l4', { chunkBytes: 60_000 });
    const a = w.disk();
    const o = w.host(a, [
      { op: 'seedGmail', user: 'al', n: 4, rawMarker: OLD }, { op: 'seedGmail', user: 'bo', n: 3 }, { op: 'flush' },
      { op: 'syncPurgeAt', user: 'al', label: 'ingest:afterParse' }, { op: 'syncAgain', user: 'al', add: 2, rawMarker: NEW }, { op: 'lastPurge' },
      { op: 'purgeAccount', user: 'al' },
      { op: 'syncAgain', user: 'bo', add: 2 },
      { op: 'list', user: 'al' }, { op: 'list', user: 'bo' }, { op: 'diskScan', markers: [NEW, OLD, ownerMark(w)] },
    ]);
    assert.equal(by(o, 'lastPurge').complete, true);
    assert.deepEqual(by(o, 'purgeAccount').errors, [], 'a repeated purge finds nothing to fail on');
    assert.equal(by(o, 'syncAgain', 1).created, 2, 'the other owner\'s sync imports normally');
    assert.equal(by(o, 'list', 0).gmail, 0);
    assert.equal(by(o, 'list', 1).gmail, 5);
    for (const mk of [NEW, OLD, ownerMark(w)]) assert.deepEqual(by(o, 'diskScan').hits[mk], [], mk);
    for (const mk of [NEW, OLD, ownerMark(w)]) assert.deepEqual(w.scan(mk), [], `mirror ${mk}`);
  });
});

describe('Phase 4L — what the save refusal allows (the ledger scopes)', () => {
  const EXT = 'files/externalSources.js';
  const res = (id, text) => ({ externalId: id, name: `${id}.txt`, content: text });
  const sync = (owner, src, list) => ({ op: 'call', module: EXT, fn: 'syncExternalResources', args: [{ ownerId: owner, sourceId: src, resources: list }] });
  const statuses = r => r.result.results.map(x => `${x.externalId}:${x.status}${/erased while this sync was running/.test(x.reason ?? '') ? ':erased' : ''}`);

  test('L5 · a deleted RESOURCE may be re-delivered later; a deleted SOURCE is refused; a new source is not', () => {
    const w = world('l5');
    const cy = w.ownerKey('cy');
    const o = w.host(w.disk(), [
      sync(cy, 'gmail:l5a', [res('m1', 'ZQ5 one'), res('m2', 'ZQ5 two')]),
      { op: 'call', module: EXT, fn: 'deleteExternalResource', args: [cy, 'gmail:l5a', 'm1'] },
      { op: 'sleep', ms: 5 },
      sync(cy, 'gmail:l5a', [res('m1', 'ZQ5 one')]),
      { op: 'call', module: EXT, fn: 'deleteExternalSource', args: [cy, 'gmail:l5a'] },
      sync(cy, 'gmail:l5a', [res('m3', 'ZQ5 three')]),
      sync(cy, 'gmail:l5b', [res('m1', 'ZQ5 other source')]),
      { op: 'list', user: 'cy' },
    ]);
    const calls = o.filter(x => x.fn === 'syncExternalResources');
    assert.deepEqual(statuses(calls[0]), ['m1:created', 'm2:created']);
    assert.deepEqual(statuses(calls[1]), ['m1:created'], 'a resource deleted earlier and delivered again is stored');
    assert.deepEqual(statuses(calls[2]), ['m3:rejected:erased'], 'nothing is stored for a deleted source');
    assert.deepEqual(statuses(calls[3]), ['m1:created'], 'a new source of the same owner is stored');
    assert.equal(by(o, 'list').gmail, 1);
  });

  test('L6 · the purge completes during the unchanged-version cleanup; the rest of the batch is refused', () => {
    const w = world('l6');
    const cy = w.ownerKey('cy');
    const o = w.host(w.disk(), [
      sync(cy, 'gmail:l6', [res('m1', 'ZQ6 one')]), { op: 'flush' },
      { op: 'syncPurgeAt', user: 'cy', label: 'afterUnchangedCleanup' },
      sync(cy, 'gmail:l6', [res('m1', 'ZQ6 one'), res('m2', 'ZQ6NEW two')]),
      { op: 'flush' }, { op: 'syncLabels' }, { op: 'lastPurge' }, { op: 'list', user: 'cy' },
      { op: 'diskScan', markers: ['ZQ6NEW', 'ZQ6 one', cy] },
    ]);
    assert.equal(by(o, 'syncLabels').purgedAt, 'afterUnchangedCleanup');
    assert.equal(by(o, 'lastPurge').complete, true);
    assert.deepEqual(statuses(o.filter(x => x.fn === 'syncExternalResources')[1]), ['m1:unchanged', 'm2:rejected:erased']);
    assert.equal(by(o, 'list').gmail, 0);
    const hits = by(o, 'diskScan').hits;
    assert.deepEqual([hits.ZQ6NEW, hits['ZQ6 one']], [[], []]);
    assert.deepEqual(hits[cy].filter(n => !PURGE_KEEPS.includes(n)), [], JSON.stringify(hits[cy]));
    for (const mk of ['ZQ6NEW', 'ZQ6 one']) assert.deepEqual(w.scan(mk), [], `mirror ${mk}`);
  });
});

describe('Phase 4L — the save rule itself (ukoStore.saveUKO → erasureLedger.refusesStore)', () => {
  test('L7 · an object created AFTER an account / source erasure is refused; after a resource erasure only older objects are', () => {
    const w = world('l7');
    const L = 'files/erasureLedger.js', S = 'files/ukoStore.js';
    const later = 9e12;   // created after every erasure below (a resumed import creates its objects late)
    const obj = (owner, id, dataClass, uploadedAt = later) => ({ id, owner, dataClass, provenance: { uploadedAt }, sourceFile: { name: 'n.txt', ext: '.txt', bytes: 1, hash: `h-${id}` }, fileType: 'document', rawContent: 'x' });
    const o = w.host(w.disk(), [
      { op: 'call', module: L, fn: 'recordErasure', args: [{ ownerId: 'user:z1', reason: 'owner-deleted' }] },
      { op: 'call', module: S, fn: 'saveUKO', args: [obj('user:z1', 'up-1', 'upload')] },
      { op: 'call', module: L, fn: 'recordErasure', args: [{ ownerId: 'user:z2', ukoPrefix: 'ext_aaaaaaaaaaaa_', dataClass: 'external:gmail', reason: 'source-deleted' }] },
      { op: 'call', module: S, fn: 'saveUKO', args: [obj('user:z2', 'ext_aaaaaaaaaaaa_1111_v', 'external:gmail')] },
      { op: 'call', module: S, fn: 'saveUKO', args: [obj('user:z2', 'ext_bbbbbbbbbbbb_1111_v', 'external:gmail')] },
      { op: 'call', module: L, fn: 'recordErasure', args: [{ ownerId: 'user:z3', ukoPrefix: 'ext_cccccccccccc_dddd_', dataClass: 'external:gmail', reason: 'resource-deleted' }] },
      { op: 'call', module: S, fn: 'saveUKO', args: [obj('user:z3', 'ext_cccccccccccc_dddd_v2', 'external:gmail')] },
      { op: 'call', module: S, fn: 'saveUKO', args: [obj('user:z3', 'ext_cccccccccccc_dddd_v1', 'external:gmail', 1)] },
      { op: 'call', module: S, fn: 'getUKOStoreStats' },
    ], { allowErrors: true });
    const saves = o.filter(x => x.op === 'call' && (x.fn === 'saveUKO' || x.error?.includes('saveUKO') || (!x.fn && x.error)));
    const refused = saves.map(x => (x.error ? /not stored: an erasure/.test(x.error) : false));
    assert.deepEqual(refused, [true, true, false, false, true],
      `account → refused; erased source → refused; other source → stored; re-delivered resource → stored; older version of it → refused: ${JSON.stringify(saves).slice(0, 600)}`);
    assert.equal(o.at(-1).result.objects, 2);
  });
});
