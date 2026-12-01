/**
 * Gmail Phase 4H (2026-11-29) — migration of EXISTING plaintext stores into the encrypted storage
 * (connect/gmail/emailStorageMigration.js). Off by default. Synthetic MOCK Gmail only.
 *
 * Every world starts as a pre-4F store: hosts run WITHOUT the sidecar (plaintext rawContent) and
 * activate a generation (resident emailUnderstandingPrevious). Two markers make leaks visible:
 * RM sits only in the raw text (past any summary prefix), PM only in the previous generation.
 * Migration hosts run with the raw sidecar + rollback store on.
 *
 *   H0  default off: refused; nothing changes
 *   H1  migration: references only; every record decrypts; local copies (.bak, recovery copy, a
 *       stale temp file) and the mirror's preserved copies (protected + chunked local-recovery)
 *       and superseded parts hold no marker; a copy whose text differs loses it (reported);
 *       uploads unchanged; the connector key appears nowhere; the active generation keeps its
 *       rollback reference and rolls back exactly; fresh disk agrees
 *   H2  crash (process exit) at every step → the restart resumes to COMPLETE with the same result;
 *       two of them restarted on a FRESH disk
 *   H3  mirror unavailable / segments not durable / segment verification fails / store write fails
 *       → interrupted or refused, plaintext kept, then completed
 *   H4  backup scrub cannot finish (an unreadable copy; the mirror down) → INCOMPLETE (never
 *       passed), completed once resolved
 *   H5  disconnect during the migration; a disconnect while a migration is pending
 *   H6  account purge during the migration
 *   H7  key rotation in the middle of a migration
 *   H8  repeated migration is a no-op; concurrent syncs (same owner, another owner)
 *   H9  several owners and connections: only the migrated source changes
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const AT = '2026-11-29T10:00:00.000Z';
const PLAIN = { ERASURE_SIDECAR_KEY: '', ERASURE_ROLLBACK_STORE: '' };
const RM = 'ZQRAWONLY', PM = 'ZQPREVONLY';
const KEY_B = 'b7'.repeat(32);
const UKO = '.aqua-uko.json';

/** A pre-4F plaintext world: n messages (raw resident), an activated generation (previous resident). */
function plaintextWorld(tag, { n = 24, opts = {}, rawMarker = RM, prevMarker = PM, words = 120 } = {}) {
  const w = world(tag, { rollback: true, ...opts });
  const a = w.disk();
  const s = w.host(a, [{ op: 'seedGmail', user: 'al', n, links: 3, rawMarker, words }, { op: 'seedUpload', user: 'al', n: 2 }, { op: 'flush' }, { op: 'downgradeGmail', user: 'al', prevMarker }], { env: PLAIN });
  const src = s[0].sourceId;
  const b = w.host(a, [{ op: 'fingerprint', user: 'al' }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' }, { op: 'storeShape', user: 'al' }], { env: PLAIN });
  assert.equal(b[1].state, 'active', JSON.stringify(b[1]));
  assert.deepEqual([b[3].rawContent, b[3].previousResident], [n, n], 'precondition: a plaintext store with resident previous records');
  assert.ok(w.scan(rawMarker).length && w.scan(prevMarker).length, 'precondition: both markers are in the mirror as plaintext');
  return { w, a, src, n, f0: b[0].records, g1: b[2].records, uploads: b[0].uploads };
}

/** Preserved copies of the live store in the mirror: a protected one and a chunked local-recovery one. */
function plantMirrorCopies(w, { alterOne = false } = {}) {
  const docs = w.docs();
  const live = docs[UKO];
  let body = live.json;
  if (live.chunked) body = Object.values(docs).filter(d => d.part && d.of === (live.partsOf ?? UKO) && d.gen === live.gen).sort((x, y) => x.i - y.i).map(d => d.json).join('');
  if (alterOne) {
    const before = body;
    body = body.replace(/("rawContent":"(?:[^"\\]|\\.)*?)GMAILSECRET-0 /, '$1GMAILSECRET-0 ALTERED ');
    assert.notEqual(body, before, 'precondition: one copy holds a different text for one message');
  }
  const now = Date.now();
  docs[`conflict/${UKO}/shrink-1`] = { _id: `conflict/${UKO}/shrink-1`, conflict: true, protected: true, reason: 'shrink', of: UKO, gen: 1, preservedGen: 1, chunked: false, parts: 0, bytes: body.length, json: body, preservedAt: now };
  const id = `conflict/${UKO}/local-old`, gen = 2, step = Math.ceil(body.length / 3);
  docs[id] = { _id: id, conflict: true, localRecovery: true, of: UKO, gen, chunked: true, parts: 3, partsOf: id, bytes: body.length, json: null, preservedAt: now };
  for (let i = 0; i < 3; i++) docs[`${id}::part${gen}:${i}`] = { _id: `${id}::part${gen}:${i}`, part: true, of: id, i, gen, json: body.slice(i * step, (i + 1) * step) };
  w.writeDocs(docs);
}

/** Everything a completed migration must show (on `disk`). Returns the host output. */
function assertMigrated(w, disk, src, { n, g1, uploads }, label = '') {
  const keyB64 = Buffer.from(w.sidecarKey, 'hex').toString('base64');
  const out = w.host(disk, [{ op: 'migStatus', user: 'al', sourceId: src }, { op: 'storeShape', user: 'al' }, { op: 'privacyScan', user: 'al', sourceId: src },
    { op: 'diskScan', markers: [RM, PM, w.sidecarKey, keyB64] }, { op: 'rawCheck', user: 'al' }, { op: 'prevCheck', user: 'al' }, { op: 'fingerprint', user: 'al' }]);
  const [st, shape, scan, disk1, rc, pc, fp] = out;
  assert.equal(st.state, 'complete', `${label} status ${JSON.stringify(st)}`);
  assert.deepEqual([shape.rawContent, shape.previousResident, shape.rawRef, shape.previousRef, shape.prevMatchesActiveGen], [0, 0, n, n, n], `${label} ${JSON.stringify(shape)}`);
  assert.equal(scan.ok, true, `${label} privacy scan: ${JSON.stringify(scan.problems)}`);
  assert.deepEqual([disk1.hits[RM], disk1.hits[PM]], [[], []], `${label} markers on disk: ${JSON.stringify(disk1.hits)}`);
  assert.deepEqual([disk1.hits[w.sidecarKey], disk1.hits[keyB64]], [[], []], `${label} the connector key is never stored`);
  assert.deepEqual([w.scan(RM), w.scan(PM)], [[], []], `${label} markers in the mirror (live, copies, parts)`);
  assert.deepEqual([w.scan(w.sidecarKey), w.scan(keyB64)], [[], []], `${label} key in the mirror`);
  assert.deepEqual([rc.loaded, pc.loaded, Object.keys(pc.failures).length], [n, n, 0], `${label} every record decrypts`);
  assert.equal(fp.records, g1, `${label} the active generation is unchanged`);
  assert.equal(fp.uploads, uploads, `${label} uploads unchanged`);
  return out;
}

describe('Gmail existing-store migration (Phase 4H prototype)', () => {
  test('H0 · default off: refused, nothing changes', () => {
    const { w, a, src, n } = plaintextWorld('h0', { n: 8 });
    const out = w.host(a, [{ op: 'migrate', user: 'al', sourceId: src }, { op: 'storeShape', user: 'al' }], { env: { ERASURE_ROLLBACK_STORE: '' } });
    assert.deepEqual([out[0].state, out[0].code], ['refused', 'STORAGE_DISABLED']);
    assert.deepEqual([out[1].rawContent, out[1].previousResident], [n, n]);
  });

  test('H1 · migration moves raw + previous records, scrubs every copy, keeps the active generation and its rollback', () => {
    const ctx = plaintextWorld('h1', { opts: { chunkBytes: 200_000 }, words: 1186 });   // real density: raw text dominates the store
    const { w, a, src } = ctx;
    w.host(a, [{ op: 'plantLocal' }], { env: PLAIN });
    plantMirrorCopies(w, { alterOne: true });
    assert.ok(w.scan(RM).length >= 3, 'precondition: live + two preserved copies hold the marker');
    // one batch: the whole shrink lands in ONE store write — only the credit keeps the guard from
    // preserving the plaintext generation as a protected copy (multi-batch paths: H2, H3)
    const m = w.host(a, [{ op: 'migrate', user: 'al', sourceId: src }, { op: 'status' }]);
    assert.equal(m[0].state, 'complete', JSON.stringify(m[0]).slice(0, 1500));
    assert.deepEqual([by(m, 'status').shrinkGuard.preserved, by(m, 'status').shrinkGuard.refused], [0, 0], 'the shrink is credited: no protected plaintext copy is made, nothing refused');
    assert.equal(m[0].moved.raw, 24);
    assert.equal(m[0].moved.previous, 24);
    assert.equal(m[0].scrub.mirror.rewritten, 2, 'both preserved copies rewritten');
    assert.ok(m[0].scrub.mirror.partsDeleted > 0, 'superseded plaintext parts deleted');
    assert.ok(m[0].scrub.local.rewritten >= 2, '.bak and the recovery copy rewritten');
    assert.equal(m[0].scrub.local.tempDeleted, 1, 'the stale temp file of another process deleted');
    assert.ok(m[0].scrub.counts.rawRemoved >= 1, 'a copy whose text differs from the migrated one loses it (reported, not silent)');
    assertMigrated(w, a, src, ctx, 'H1');
    const f = assertMigrated(w, w.disk(), src, ctx, 'H1 fresh disk');
    void f;
    const rb = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }]);
    assert.equal(rb[0].state, 'rolled-back', JSON.stringify(rb[0]));
    assert.equal(rb[1].records, ctx.f0, 'the migrated rollback records restore the pre-activation generation exactly');
  });

  for (const [point, fresh] of [['afterIntent', false], ['afterSegmentsWritten', false], ['afterSegmentsMirrored', true], ['afterFirstBatch', false], ['afterStoreWrite', true], ['afterCommit', false], ['afterScrub', false]]) {
    test(`H2 · crash at ${point}${fresh ? ' (restart on a fresh disk)' : ''}: resumed to COMPLETE`, () => {
      const ctx = plaintextWorld(`h2-${point.toLowerCase()}`);
      const { w, a, src } = ctx;
      const crashed = w.host(a, [{ op: 'migFailpoint', name: point, action: 'exit' }, { op: 'migrate', user: 'al', sourceId: src, batchSize: 7 }], { allowErrors: true });
      assert.equal(crashed, null);
      assert.equal(w.lastStatus, 86, 'the host died at the failpoint');
      const disk = fresh ? w.disk() : a;
      const r = w.host(disk, [{ op: 'checkMig' }]);
      const res = r[0].results[0]?.result;
      assert.equal(res?.state, 'complete', JSON.stringify(r[0]).slice(0, 1500));
      assertMigrated(w, disk, src, ctx, point);
      const rb = w.host(disk, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }]);
      assert.equal(rb[1].records, ctx.f0, 'neither version lost: rollback exact');
    });
  }

  test('H3 · mirror down / segments not durable / verification fails / store write fails → plaintext kept, then completed', () => {
    const ctx = plaintextWorld('h3');
    const { w, a, src, n } = ctx;
    const down = w.host(a, [{ op: 'migWait', ms: 300 }, { op: 'migrate', user: 'al', sourceId: src }, { op: 'storeShape', user: 'al' }], { down: true });
    assert.deepEqual([down[1].state, down[1].code], ['refused', 'MIRROR_UNAVAILABLE'], JSON.stringify(down[1]));
    assert.deepEqual([down[2].rawContent, down[2].previousResident], [n, n]);
    for (const [fp, code] of [['segmentMirror', 'SEGMENT_NOT_DURABLE'], ['corruptSegment', 'VERIFY_SEGMENT_FAILED'], ['beforeStoreWrite', 'FAILPOINT']]) {
      const o = w.host(a, [{ op: 'migFailpoint', name: fp }, { op: 'migrate', user: 'al', sourceId: src, batchSize: 7 }, { op: 'migStatus', user: 'al', sourceId: src }, { op: 'storeShape', user: 'al' }]);
      const res = by(o, 'migrate');
      assert.equal(res.state, 'interrupted', `${fp}: ${JSON.stringify(res)}`);
      assert.equal(res.code === code || res.code === 'LOCAL_WRITE_FAILED', true, `${fp}: ${res.code}`);
      assert.equal(by(o, 'migStatus').state, 'migrating', 'pending, resumable');
      if (fp !== 'beforeStoreWrite') assert.deepEqual([by(o, 'storeShape').rawContent, by(o, 'storeShape').previousResident], [n, n], `${fp}: nothing swapped before durable + verified`);
    }
    // the written store does not hold what memory holds: the commit's local verification refuses it
    const v = w.host(a, [{ op: 'migFailpoint', name: 'afterStoreWrite', action: 'plantPlainLocal' }, { op: 'migrate', user: 'al', sourceId: src, batchSize: 7 }]);
    assert.deepEqual([v[1].state, v[1].code], ['interrupted', 'VERIFY_LOCAL_FAILED'], JSON.stringify(v[1]).slice(0, 600));
    const ok = w.host(a, [{ op: 'migrate', user: 'al', sourceId: src, batchSize: 7 }]);
    assert.equal(ok[0].state, 'complete', JSON.stringify(ok[0]).slice(0, 800));
    assertMigrated(w, a, src, ctx, 'H3');
  });

  test('H4 · backup scrub that cannot finish is INCOMPLETE (never passed), then completed', () => {
    const ctx = plaintextWorld('h4');
    const { w, a, src } = ctx;
    w.host(a, [{ op: 'plantLocal', corrupt: true }], { env: PLAIN });
    const o = w.host(a, [{ op: 'migrate', user: 'al', sourceId: src }, { op: 'migStatus', user: 'al', sourceId: src }]);
    assert.deepEqual([o[0].state, o[0].code], ['incomplete', 'SCRUB_INCOMPLETE'], JSON.stringify(o[0]).slice(0, 800));
    assert.ok(o[0].scrub.local.unscrubbable.includes(`${UKO}.corrupt-1`), 'the unreadable copy is named');
    assert.deepEqual([o[1].state, o[1].phase], ['migrating', 'scrub']);
    // the mirror down during the scrub pass: still not complete
    const d = w.host(a, [{ op: 'unlink', name: `${UKO}.corrupt-1` }, { op: 'migWait', ms: 300 }, { op: 'checkMig' }, { op: 'migStatus', user: 'al', sourceId: src }], { down: true });
    assert.notEqual(by(d, 'checkMig').results[0]?.result?.state, 'complete', JSON.stringify(by(d, 'checkMig')).slice(0, 600));
    assert.equal(by(d, 'migStatus').state, 'migrating');
    const r = w.host(a, [{ op: 'checkMig' }]);
    assert.equal(r[0].results[0]?.result?.state, 'complete', JSON.stringify(r[0]).slice(0, 800));
    assertMigrated(w, a, src, ctx, 'H4');
  });

  test('H10 · plaintext that appears after the scrub pass is caught by the final scan: INCOMPLETE, then completed', () => {
    const ctx = plaintextWorld('h10', { n: 8 });
    const { w, a, src } = ctx;
    const o = w.host(a, [{ op: 'migFailpoint', name: 'afterScrub', action: 'plantLateCopy', user: 'al' }, { op: 'migrate', user: 'al', sourceId: src }]);
    assert.deepEqual([o[1].state, o[1].code], ['incomplete', 'SCRUB_INCOMPLETE'], JSON.stringify(o[1]).slice(0, 600));
    assert.equal(o[1].scrub.ok, true, 'the scrub pass itself saw nothing left');
    assert.ok(o[1].scan.problems.some(p => p.includes('local-late')), JSON.stringify(o[1].scan.problems));
    const r = w.host(a, [{ op: 'migrate', user: 'al', sourceId: src }]);
    assert.equal(r[0].state, 'complete', JSON.stringify(r[0]).slice(0, 600));
    assert.ok(r[0].scrub.counts.rawRemoved >= 1, 'the late copy\'s different text was removed (reported)');
    assertMigrated(w, a, src, ctx, 'H10');
  });

  test('H11 · OFFLINE (store never loaded): every owner\'s Gmail sources migrated file → file, copies scrubbed, rollback exact', () => {
    const ctx = plaintextWorld('h11', { opts: { chunkBytes: 200_000 }, words: 600 });
    const { w, a, src } = ctx;
    w.host(a, [{ op: 'seedGmail', user: 'bo', n: 5, rawMarker: 'ZQRAWBO' }, { op: 'flush' }, { op: 'plantLocal' }], { env: PLAIN });
    plantMirrorCopies(w);
    const o = w.host(a, [{ op: 'migrateOffline', batchSize: 7 }], { offline: true });
    assert.equal(o[0].state, 'complete', JSON.stringify(o[0]).slice(0, 1200));
    assert.ok(!/UKO store loaded/.test(w.lastStdout + w.lastStderr), 'the offline process never loaded the store');
    assert.deepEqual([o[0].moved.raw, o[0].moved.previous, o[0].sources], [29, 24, 2]);
    assert.equal(o[0].scrub.mirror.rewritten, 2);
    assertMigrated(w, a, src, ctx, 'H11');
    const bo = w.host(a, [{ op: 'storeShape', user: 'bo' }, { op: 'rawCheck', user: 'bo' }, { op: 'diskScan', markers: ['ZQRAWBO'] }]);
    assert.deepEqual([bo[0].rawContent, bo[0].rawRef, bo[1].loaded, bo[2].hits.ZQRAWBO.length], [0, 5, 5, 0]);
    assert.deepEqual(w.scan('ZQRAWBO'), []);
    assertMigrated(w, w.disk(), src, ctx, 'H11 fresh disk');
    const again = w.host(a, [{ op: 'migrateOffline' }], { offline: true });
    assert.deepEqual([again[0].state, again[0].nothing], ['complete', true], 'repeat: nothing to do');
    // plaintext reappearing after COMPLETE (a stale temp file of another process): the next run
    // re-scans completed sources, reopens them and scrubs again
    w.host(a, [{ op: 'plantLocal' }], { env: PLAIN });
    const re = w.host(a, [{ op: 'migrateOffline' }], { offline: true });
    assert.equal(re[0].state, 'complete', JSON.stringify(re[0]).slice(0, 800));
    assert.ok(re[0].results.some(x => x.action === 'reopened'), 'reopened by the re-scan');
    assert.ok(re[0].scrub.local.tempDeleted >= 1);
    const rb = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }]);
    assert.equal(rb[1].records, ctx.f0);
  });

  for (const point of ['afterSegmentsMirrored', 'beforeRename', 'afterRename', 'afterCommit']) {
    test(`H12 · OFFLINE crash at ${point}: the next offline run completes`, () => {
      const ctx = plaintextWorld(`h12-${point.toLowerCase()}`);
      const { w, a, src } = ctx;
      w.host(a, [{ op: 'offFailpoint', name: point, action: 'exit' }, { op: 'migrateOffline', batchSize: 7 }], { offline: true, allowErrors: true });
      assert.equal(w.lastStatus, 86, 'died at the failpoint');
      const r = w.host(a, [{ op: 'migrateOffline', batchSize: 7 }], { offline: true });
      assert.equal(r[0].state, 'complete', JSON.stringify(r[0]).slice(0, 1200));
      assertMigrated(w, a, src, ctx, point);
      const rb = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }]);
      assert.equal(rb[1].records, ctx.f0, 'neither version lost');
    });
  }

  test('H13 · OFFLINE resumes an interrupted in-process migration; refuses without the mirror; prunes erased sources', () => {
    const ctx = plaintextWorld('h13');
    const { w, a, src } = ctx;
    w.host(a, [{ op: 'migFailpoint', name: 'afterFirstBatch', action: 'exit' }, { op: 'migrate', user: 'al', sourceId: src, batchSize: 7 }], { allowErrors: true });
    assert.equal(w.lastStatus, 86);
    const d = w.host(a, [{ op: 'offWait', ms: 300 }, { op: 'migrateOffline' }], { offline: true, down: true });
    assert.deepEqual([d[1].state, d[1].code], ['refused', 'MIRROR_UNAVAILABLE'], JSON.stringify(d[1]).slice(0, 400));
    const r = w.host(a, [{ op: 'migrateOffline' }], { offline: true });
    assert.equal(r[0].state, 'complete', JSON.stringify(r[0]).slice(0, 1200));
    assertMigrated(w, a, src, ctx, 'H13');

    const { w: w2, a: a2, src: s2 } = plaintextWorld('h13b', { n: 6 });
    w2.host(a2, [{ op: 'migFailpoint', name: 'afterFirstBatch', action: 'exit' }, { op: 'migrate', user: 'al', sourceId: s2, batchSize: 3 }], { allowErrors: true });
    w2.host(a2, [{ op: 'deleteSource', user: 'al', sourceId: s2 }]);
    const p = w2.host(a2, [{ op: 'migrateOffline' }], { offline: true });
    assert.equal(p[0].state, 'complete', JSON.stringify(p[0]).slice(0, 400));
    assert.ok(p[0].results.some(x => x.action === 'pruned'), 'the erased source\'s pending record is pruned');
    const st = w2.host(a2, [{ op: 'migStatus', user: 'al', sourceId: s2 }, { op: 'segmentFiles' }]);
    assert.equal(st[0].state, null);
    assert.deepEqual(st[1].files, []);
  });

  test('H14 · a crashed predecessor\'s plaintext temp file carrying this process\'s own pid (containers) is deleted', () => {
    const ctx = plaintextWorld('h14', { n: 6 });
    const { w, a, src } = ctx;
    const o = w.host(a, [{ op: 'migFailpoint', name: 'afterIntent', action: 'plantOwnPidTemp' }, { op: 'migrate', user: 'al', sourceId: src }]);
    assert.equal(o[1].state, 'complete', JSON.stringify(o[1]).slice(0, 600));
    assert.equal(o[1].scrub.local.tempDeleted, 1, 'stale by age, not by pid');
    assertMigrated(w, a, src, ctx, 'H14');
  });

  test('H5 · disconnect during a migration, and while one is pending: everything goes; the record is pruned', () => {
    const { w, a, src } = plaintextWorld('h5');
    const d = w.host(a, [{ op: 'parallel', ops: [{ op: 'migrate', user: 'al', sourceId: src, batchSize: 5 }, { op: 'deleteSource', user: 'al', sourceId: src }] },
      { op: 'segmentFiles' }, { op: 'checkMig' }, { op: 'migStatus', user: 'al', sourceId: src }, { op: 'diskScan', markers: [RM, PM] }]);
    const [mig, del] = by(d, 'parallel').results;
    assert.ok(['complete', 'refused'].includes(mig.state), JSON.stringify(mig).slice(0, 500));
    assert.equal(del.complete, true, JSON.stringify(del));
    assert.deepEqual(by(d, 'segmentFiles').files, []);
    assert.equal(by(d, 'migStatus').state, null, 'pruned');
    assert.deepEqual([by(d, 'diskScan').hits[RM], by(d, 'diskScan').hits[PM]], [[], []]);
    assert.deepEqual([w.scan(RM), w.scan(PM)], [[], []]);

    // a COMPLETED migration, then a disconnect: the check leaves no record naming the owner
    const { w: w3, a: a3, src: s3 } = plaintextWorld('h5c', { n: 6 });
    const c = w3.host(a3, [{ op: 'migrate', user: 'al', sourceId: s3 }, { op: 'deleteSource', user: 'al', sourceId: s3 }, { op: 'checkMig' }, { op: 'migStatus', user: 'al', sourceId: s3 }]);
    assert.equal(c[0].state, 'complete');
    assert.equal(by(c, 'checkMig').results[0]?.action, 'pruned', JSON.stringify(by(c, 'checkMig')));
    assert.equal(by(c, 'migStatus').state, null);

    const { w: w2, a: a2, src: s2 } = plaintextWorld('h5b');
    w2.host(a2, [{ op: 'migFailpoint', name: 'afterFirstBatch', action: 'exit' }, { op: 'migrate', user: 'al', sourceId: s2, batchSize: 7 }], { allowErrors: true });
    assert.equal(w2.lastStatus, 86);
    const e = w2.host(a2, [{ op: 'deleteSource', user: 'al', sourceId: s2 }, { op: 'checkMig' }, { op: 'migStatus', user: 'al', sourceId: s2 }, { op: 'segmentFiles' }, { op: 'diskScan', markers: [RM, PM] }]);
    assert.equal(by(e, 'deleteSource').complete, true);
    assert.equal(by(e, 'migStatus').state, null);
    assert.deepEqual(by(e, 'segmentFiles').files, [], 'segments sealed before the crash are gone');
    assert.deepEqual([w2.scan(RM), w2.scan(PM)], [[], []]);
    const f = w2.host(w2.disk(), [{ op: 'segmentFiles' }, { op: 'list', user: 'al' }]);
    assert.deepEqual([f[0].files.length, f[1].gmail], [0, 0]);
  });

  test('H6 · account purge during a migration removes everything of the owner; others stay', () => {
    const { w, a, src } = plaintextWorld('h6');
    w.host(a, [{ op: 'seedGmail', user: 'bo', n: 4 }, { op: 'flush' }], { env: PLAIN });
    const p = w.host(a, [{ op: 'parallel', ops: [{ op: 'migrate', user: 'al', sourceId: src, batchSize: 5 }, { op: 'purgeAccount', user: 'al' }] },
      { op: 'checkMig' }, { op: 'migStatus', user: 'al', sourceId: src }, { op: 'segmentFiles' }, { op: 'list', user: 'bo' }, { op: 'diskScan', markers: [RM, PM] }]);
    const [mig, purge] = by(p, 'parallel').results;
    assert.ok(!mig.error, JSON.stringify(mig).slice(0, 400));
    assert.equal(purge.ukoErasure?.complete, true, JSON.stringify(purge).slice(0, 400));
    assert.equal(by(p, 'migStatus').state, null, 'no record names the purged owner');
    assert.equal(by(p, 'segmentFiles').files.length, 0, 'no segment of the purged owner (bo was never migrated)');
    assert.equal(by(p, 'list').gmail, 4);
    assert.deepEqual([by(p, 'diskScan').hits[RM], by(p, 'diskScan').hits[PM]], [[], []]);
    assert.deepEqual([w.scan(RM), w.scan(PM)], [[], []]);
  });

  test('H7 · key rotation in the middle of a migration: resumed under the new key, everything opens', () => {
    const ctx = plaintextWorld('h7');
    const { w, a, src, n } = ctx;
    w.host(a, [{ op: 'migFailpoint', name: 'afterFirstBatch', action: 'exit' }, { op: 'migrate', user: 'al', sourceId: src, batchSize: 7 }], { allowErrors: true });
    assert.equal(w.lastStatus, 86);
    const env = { ERASURE_SIDECAR_KEY: KEY_B, ERASURE_SIDECAR_PREV_KEYS: w.sidecarKey };
    const r = w.host(a, [{ op: 'checkMig' }, { op: 'rawCheck', user: 'al' }, { op: 'prevCheck', user: 'al' }, { op: 'privacyScan', user: 'al', sourceId: src }], { env });
    assert.equal(r[0].results[0]?.result?.state, 'complete', JSON.stringify(r[0]).slice(0, 800));
    assert.deepEqual([r[1].loaded, r[2].loaded], [n, n]);
    assert.equal(r[3].ok, true, JSON.stringify(r[3].problems));
    const onlyB = w.host(a, [{ op: 'rawCheck', user: 'al' }], { env: { ERASURE_SIDECAR_KEY: KEY_B } });
    // the batch sealed before the crash was never committed (its objects were still plaintext on
    // disk): the resumed run re-sealed it under the CURRENT key — everything opens with it alone
    assert.equal(onlyB[0].loaded, n, `every entry is sealed under the current key (${onlyB[0].loaded}/${n})`);
  });

  test('H8 · repeated migration is a no-op; concurrent syncs of the same and another owner', () => {
    const ctx = plaintextWorld('h8');
    const { w, a, src } = ctx;
    const o = w.host(a, [{ op: 'parallel', ops: [{ op: 'migrate', user: 'al', sourceId: src, batchSize: 5 }, { op: 'seedGmail', user: 'al', n: 4 }, { op: 'seedGmail', user: 'bo', n: 3 }] },
      { op: 'migrate', user: 'al', sourceId: src }, { op: 'migStatus', user: 'al', sourceId: src }, { op: 'privacyScan', user: 'al', sourceId: src }, { op: 'list', user: 'bo' }]);
    const par = by(o, 'parallel').results;
    assert.ok(par.every(x => !x.error), JSON.stringify(par).slice(0, 600));
    assert.equal(par[0].state, 'complete', JSON.stringify(par[0]).slice(0, 600));
    assert.deepEqual([by(o, 'migrate').state, by(o, 'migrate').already], ['complete', true]);
    assert.equal(by(o, 'migStatus').attempts, 1, 'the repeat records nothing');
    assert.equal(by(o, 'privacyScan').ok, true, JSON.stringify(by(o, 'privacyScan').problems));
    assert.equal(by(o, 'list').gmail, 3);
  });

  test('H9 · several owners and connections: only the migrated source changes', () => {
    const w = world('h9', { rollback: true });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 6, rawMarker: 'ZQRAWA' }, { op: 'seedGmail', user: 'al', n: 5, rawMarker: 'ZQRAWB' }, { op: 'seedGmail', user: 'bo', n: 4, rawMarker: 'ZQRAWC' }, { op: 'seedUpload', user: 'bo', n: 1 }, { op: 'flush' }], { env: PLAIN });
    const m1 = w.host(a, [{ op: 'migrate', user: 'al', sourceId: s[0].sourceId }, { op: 'diskScan', markers: ['ZQRAWA', 'ZQRAWB', 'ZQRAWC'] }, { op: 'fingerprint', user: 'bo' }]);
    assert.equal(m1[0].state, 'complete', JSON.stringify(m1[0]).slice(0, 600));
    assert.deepEqual(m1[1].hits.ZQRAWA, []);
    assert.ok(m1[1].hits.ZQRAWB.length && m1[1].hits.ZQRAWC.length, 'the other connection and the other owner are untouched');
    assert.ok(w.scan('ZQRAWB').length && w.scan('ZQRAWC').length && !w.scan('ZQRAWA').length);
    const m2 = w.host(a, [{ op: 'migrate', user: 'al', sourceId: s[1].sourceId }, { op: 'migrate', user: 'bo', sourceId: s[2].sourceId }, { op: 'diskScan', markers: ['ZQRAWA', 'ZQRAWB', 'ZQRAWC'] }, { op: 'fingerprint', user: 'bo' }, { op: 'rawCheck', user: 'al' }, { op: 'rawCheck', user: 'bo' }]);
    assert.deepEqual([m2[0].state, m2[1].state], ['complete', 'complete']);
    assert.deepEqual([m2[2].hits.ZQRAWA, m2[2].hits.ZQRAWB, m2[2].hits.ZQRAWC], [[], [], []]);
    assert.equal(m2[3].uploads, m1[2].uploads, 'bo\'s upload unchanged');
    assert.deepEqual([m2[4].loaded, m2[5].loaded], [11, 4]);
    assert.deepEqual([w.scan('ZQRAWA'), w.scan('ZQRAWB'), w.scan('ZQRAWC')], [[], [], []]);
  });
});
