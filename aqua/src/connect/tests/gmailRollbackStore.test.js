/**
 * Gmail Phase 4G (2026-11-29) — the encrypted ROLLBACK STORE prototype (files/rawSidecar.js
 * rollback namespace + connect/gmail/emailGenerations.js store branches). Off by default; these
 * worlds turn it on (hostWorld({ rollback: true })). Synthetic MOCK Gmail only.
 *
 *   P0  default off: the sidecar alone keeps the previous generation resident (no rollback segments)
 *   P1  activation: previous records leave the resident objects, sealed + durable first; rollback exact
 *   P2  repeated activation: superseded records go after the commit; one record per object; rollback exact
 *   P3  crash at every activation point (intent, rollback persisted, first batch, new generation
 *       written): the restart resumes deterministically to the reference; no record lost or duplicated
 *   P4  mirror failures: rollback records not durable → refused untouched; store not mirrored → restored
 *       from the rollback store; mirror verification failure → restored; mirror outage → refused
 *   P5  local write and local verification failures → restored from the rollback store
 *   P6  corrupted ciphertext: rollback refused untouched; an activation that cannot restore stays
 *       PENDING across restarts (never discarded, never guessed)
 *   P7  wrong key refused untouched; a rotated key (old key kept as previous) rolls back exactly
 *   P8  cross-owner, cross-connection, cross-object, stale, forged-generation and cross-kind
 *       (raw ↔ rollback) references and transplanted ciphertexts do not resolve
 *   P9  concurrent sync (same owner, another owner) and disconnect during activation
 *   P10 erasure during a pending activation: rollback records leave disk and mirror; journal pruned
 *   P11 account purge removes the owner's rollback segments (disk + mirror); others stay
 *   P12 fresh disk: rollback records restored from the mirror; rollback exact there
 *   P13 flag turned off after use (records still in the store) → rollback exact; no vault → refused untouched
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const AT = '2026-11-29T10:00:00.000Z';
const AT2 = '2026-11-29T11:00:00.000Z';
const KEY_B = 'b7'.repeat(32);
const rollDocs = w => Object.entries(w.docs()).filter(([id]) => id.includes('.aqua-groll-'));
const nonEmpty = ([, d]) => /"entries":\{"[^}]/.test(String(d.json ?? ''));

/** A seeded, downgraded source (records look like an older extraction) and its fingerprints. */
function seeded(tag, { n = 24, opts = {} } = {}) {
  const w = world(tag, { rollback: true, ...opts });
  const a = w.disk();
  const s = w.host(a, [{ op: 'seedGmail', user: 'al', n, links: 3 }, { op: 'flush' }, { op: 'downgradeGmail', user: 'al' }]);
  const src = s[0].sourceId;
  const f = w.host(a, [{ op: 'referenceRecords', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' }]);
  return { w, a, src, ref: by(f, 'referenceRecords').records, f0: by(f, 'fingerprint').records };
}

describe('Gmail encrypted rollback store (Phase 4G prototype)', () => {
  test('P15 · purpose separation: a record sealed for one purpose never opens for the other (same owner, connection and object id)', async () => {
    const { createCredentialVault } = await import('../credentialVault.js');
    const v = createCredentialVault({ key: Buffer.from('c3'.repeat(32), 'hex') });
    const b = { ownerId: 'user:al', connectionId: 'conn-1' };
    const sealed = v.contentCipher({ ...b, purpose: 'content' }).seal('obj|sync', 'payload');
    assert.equal(v.contentCipher({ ...b, purpose: 'content' }).open('obj|sync', sealed), 'payload');
    assert.throws(() => v.contentCipher({ ...b, purpose: 'rollback' }).open('obj|sync', sealed), /does not open/);
    const r = v.contentCipher({ ...b, purpose: 'rollback' }).seal('obj|sync', 'payload');
    assert.throws(() => v.contentCipher(b).open('obj|sync', r), /does not open/, 'the default purpose is content');
    assert.throws(() => v.contentCipher({ ...b, purpose: 'other' }), /unknown content purpose/);
  });

  test('P0 · default off: with only the raw sidecar on, the previous generation stays resident', () => {
    const w = world('p0', { sidecar: true });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 10 }, { op: 'flush' }, { op: 'downgradeGmail', user: 'al' }]);
    const out = w.host(a, [{ op: 'activate', user: 'al', sourceId: s[0].sourceId, at: AT }, { op: 'counts', user: 'al' }, { op: 'prevCheck', user: 'al' }]);
    assert.equal(by(out, 'activate').state, 'active');
    assert.equal(by(out, 'activate').rollbackStore, undefined);
    assert.equal(by(out, 'counts').withPrevious, 10);
    assert.deepEqual([by(out, 'prevCheck').refs, by(out, 'prevCheck').segments], [0, 0]);
  });

  test('P1 · activation seals previous records first and drops them from the objects; rollback is exact', () => {
    const { w, a, src, ref, f0 } = seeded('p1');
    const first = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 7 }, { op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }, { op: 'counts', user: 'al' }]);
    const mirroredAfterActivation = rollDocs(w).some(nonEmpty);
    const out = [...first, ...w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }, { op: 'counts', user: 'al' }])];
    const act = by(out, 'activate');
    assert.equal(act.state, 'active', JSON.stringify(act));
    assert.equal(act.rollbackStore.records, 24);
    assert.ok(act.verified.mirror, 'verified in the mirror');
    assert.equal(by(out, 'fingerprint').records, ref, 'active records equal the Phase 4C reference');
    const p = by(out, 'prevCheck');
    assert.deepEqual([p.resident, p.refs, p.loaded, p.entries, p.stash], [0, 24, 24, 24, 0], JSON.stringify(p));
    assert.equal(p.previous, f0, 'the rollback records ARE the records that were replaced');
    assert.equal(p.plainInSegments, false, 'rollback segments hold ciphertext only');
    assert.deepEqual(p.kinds, ['prev']);
    assert.equal(by(out, 'counts').withPrevious, 0, 'no previous generation resident');
    assert.ok(mirroredAfterActivation, 'rollback segments mirrored');
    const rb = by(out, 'rollback');
    assert.equal(rb.state, 'rolled-back', JSON.stringify(rb));
    assert.equal(by(out, 'fingerprint', 1).records, f0, 'rollback restores the exact records');
    assert.deepEqual([by(out, 'prevCheck', 1).refs, by(out, 'prevCheck', 1).entries], [0, 0], 'consumed and stashed records removed after the commit');
    assert.equal(rollDocs(w).filter(nonEmpty).length, 0, 'and from the mirror');
    const f = w.host(w.disk(), [{ op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }]);
    assert.equal(f[0].records, f0, 'fresh disk: the rolled-back state');
    assert.equal(f[1].refs, 0);
  });

  test('P2 · repeated activation: superseded records go after the commit; rollback returns to the previous generation', () => {
    const { w, a, src, f0 } = seeded('p2');
    const out = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' },
      { op: 'activate', user: 'al', sourceId: src, at: AT2 }, { op: 'prevCheck', user: 'al' },
      { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'prevCheck', user: 'al' }]);
    assert.equal(by(out, 'activate', 1).state, 'active', JSON.stringify(by(out, 'activate', 1)));
    assert.equal(by(out, 'activate', 1).rollbackStore.superseded, 24, 'the sync records were superseded');
    const g1 = by(out, 'fingerprint').records;
    assert.notEqual(g1, f0);
    const p = by(out, 'prevCheck');
    assert.deepEqual([p.refs, p.loaded, p.entries], [24, 24, 24], 'one rollback record per object');
    assert.equal(p.previous, g1);
    assert.equal(by(out, 'rollback').state, 'rolled-back');
    assert.equal(by(out, 'fingerprint', 1).records, g1, 'back to the first generation exactly');
    assert.equal(by(out, 'rollback', 1).state, 'nothing-to-roll-back', 'one level of rollback');
    assert.equal(by(out, 'prevCheck', 1).entries, 0);
  });

  for (const point of ['afterIntent', 'afterRollbackPersisted', 'afterFirstBatch', 'afterFlush']) {
    test(`P3 · crash at ${point}: the restart resumes deterministically; nothing lost or duplicated`, () => {
      const { w, a, src, ref, f0 } = seeded(`p3-${point.toLowerCase()}`);
      const crashed = w.host(a, [{ op: 'failpoint', name: point, action: 'exit' }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 7 }], { allowErrors: true });
      assert.equal(crashed, null);
      assert.equal(w.lastStatus, 86, 'the host died at the failpoint');
      const out = w.host(a, [{ op: 'genStatus', user: 'al', sourceId: src }, { op: 'checkGen' }, { op: 'genStatus', user: 'al', sourceId: src },
        { op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }]);
      const st0 = by(out, 'genStatus');
      const r = by(out, 'checkGen').results[0];
      // the boot check may have resumed it already (scheduled 3 s after start)
      if (st0.pending) assert.equal(r.result?.state, 'active', JSON.stringify(r));
      assert.equal(by(out, 'genStatus', 1).pending, null);
      assert.equal(by(out, 'fingerprint').records, ref, 'resumed to the reference');
      const p = by(out, 'prevCheck');
      assert.deepEqual([p.refs, p.loaded, p.resident], [24, 24, 0], JSON.stringify(p));
      assert.equal(p.previous, f0, 'the rollback records are the pre-activation records');
      const rb = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }]);
      assert.equal(rb[0].state, 'rolled-back', JSON.stringify(rb[0]));
      assert.equal(rb[1].records, f0);
      assert.equal(rb[2].entries, 0, 'no orphaned rollback record is left after the rollback commits');
    });
  }

  test('P4 · mirror failures: not durable → refused untouched; store unconfirmed or mirror verification failed → restored; outage → refused', () => {
    const { w, a, src, f0 } = seeded('p4');
    const nd = w.host(a, [{ op: 'failpoint', name: 'rollbackMirror' }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.deepEqual([by(nd, 'activate').state, by(nd, 'activate').code], ['refused', 'ROLLBACK_NOT_DURABLE'], JSON.stringify(by(nd, 'activate')));
    assert.equal(by(nd, 'fingerprint').records, f0, 'no active record changed');
    assert.deepEqual([by(nd, 'prevCheck').refs, by(nd, 'prevCheck').entries], [0, 0], 'the unconfirmed records were dropped');
    assert.equal(by(nd, 'genStatus').pending, null);
    // storeMirror: the restored store is not confirmed in the mirror either → the rollback records
    // are KEPT (unreferenced) rather than dropped while the mirror may still reference them.
    for (const [fp, code, kept] of [['storeMirror', 'MIRROR_NOT_CONFIRMED', 24], ['corruptMirror', 'VERIFY_MIRROR_FAILED', 0]]) {
      const o = w.host(a, [{ op: 'failpoint', name: fp }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 7 }, { op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }, { op: 'counts', user: 'al' }]);
      assert.deepEqual([by(o, 'activate').state, by(o, 'activate').code], ['rolled-back', code], JSON.stringify(by(o, 'activate')));
      assert.equal(by(o, 'fingerprint').records, f0, `${fp}: restored from the rollback store exactly`);
      assert.deepEqual([by(o, 'prevCheck').refs, by(o, 'prevCheck').entries, by(o, 'counts').withPrevious], [0, kept, 0], `${fp}: ${JSON.stringify(by(o, 'prevCheck'))}`);
    }
    const down = w.host(a, [{ op: 'genWait', ms: 300 }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' }], { down: true });
    assert.equal(by(down, 'activate').state, 'refused');
    assert.equal(by(down, 'fingerprint').records, f0);
    const ok = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }]);
    assert.equal(ok[0].state, 'active', 'a later attempt succeeds');
  });

  test('P5 · local write and local verification failures are restored from the rollback store', () => {
    const { w, a, src, f0 } = seeded('p5');
    for (const [fp, code] of [['flush', 'LOCAL_WRITE_FAILED'], ['corruptLocal', 'VERIFY_LOCAL_FAILED']]) {
      const o = w.host(a, [{ op: 'failpoint', name: fp }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 7 }, { op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
      assert.deepEqual([by(o, 'activate').state, by(o, 'activate').code], ['rolled-back', code], JSON.stringify(by(o, 'activate')));
      assert.equal(by(o, 'fingerprint').records, f0, `${fp}: exact`);
      assert.deepEqual([by(o, 'prevCheck').refs, by(o, 'prevCheck').entries], [0, 0]);
      assert.equal(by(o, 'genStatus').pending, null);
    }
    const f = w.host(w.disk(), [{ op: 'fingerprint', user: 'al' }]);
    assert.equal(f[0].records, f0, 'fresh disk agrees');
  });

  test('P6 · corrupted ciphertext: rollback refused untouched; an activation that cannot restore stays pending', () => {
    const { w, a, src } = seeded('p6');
    const act = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' }]);
    const g1 = act[1].records;
    const rb = w.host(a, [{ op: 'corruptPrev', limit: 1 }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }, { op: 'prevCheck', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.deepEqual([by(rb, 'rollback').state, by(rb, 'rollback').code], ['failed', 'ROLLBACK_RECORD_UNAVAILABLE'], JSON.stringify(by(rb, 'rollback')));
    assert.equal(by(rb, 'fingerprint').records, g1, 'nothing changed');
    assert.deepEqual(Object.values(by(rb, 'prevCheck').failures), [1], 'exactly the corrupted record fails');
    assert.equal(by(rb, 'prevCheck').stash, 0, 'the undo stash was removed');
    assert.equal(by(rb, 'genStatus').history.at(-1).outcome, 'failed');

    // an activation whose rollback records are damaged mid-way and whose store write is not confirmed
    const { w: w2, a: a2, src: s2 } = seeded('p6b');
    const bad = w2.host(a2, [{ op: 'failpoint', name: 'afterFlush', action: 'corruptRollback' }, { op: 'failpoint', name: 'storeMirror' },
      { op: 'activate', user: 'al', sourceId: s2, at: AT }, { op: 'genStatus', user: 'al', sourceId: s2 }, { op: 'fingerprint', user: 'al' }]);
    assert.deepEqual([by(bad, 'activate').state, by(bad, 'activate').code], ['interrupted', 'MIRROR_NOT_CONFIRMED'], JSON.stringify(by(bad, 'activate')));
    assert.ok(by(bad, 'genStatus').pending, 'the journal stays pending');
    const again = w2.host(a2, [{ op: 'checkGen' }, { op: 'genStatus', user: 'al', sourceId: s2 }, { op: 'rollback', user: 'al', sourceId: s2 }, { op: 'fingerprint', user: 'al' }]);
    const r = by(again, 'checkGen').results[0];
    if (r.action === 'resumed') assert.deepEqual([r.result.state, r.result.code], ['interrupted', 'ROLLBACK_RECORD_UNAVAILABLE'], JSON.stringify(r));
    assert.ok(by(again, 'genStatus').pending, 'still pending after the restart: never discarded');
    assert.notEqual(by(again, 'rollback').state, 'rolled-back', 'no rollback over a pending activation');
    assert.equal(by(again, 'fingerprint').records, by(bad, 'fingerprint').records, 'and nothing was guessed');
  });

  test('P7 · wrong key refused untouched; rotated key (old one kept as previous) rolls back exactly', () => {
    const { w, a, src, f0 } = seeded('p7');
    const act = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' }]);
    const g1 = act[1].records;
    const wrong = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }], { env: { ERASURE_SIDECAR_KEY: KEY_B } });
    assert.deepEqual([wrong[0].state, wrong[0].code], ['failed', 'ROLLBACK_RECORD_UNAVAILABLE'], JSON.stringify(wrong[0]));
    assert.match(wrong[0].reason, /unknown key/);
    assert.equal(wrong[1].records, g1);
    const rot = w.host(a, [{ op: 'prevCheck', user: 'al' }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }], { env: { ERASURE_SIDECAR_KEY: KEY_B, ERASURE_SIDECAR_PREV_KEYS: w.sidecarKey } });
    assert.equal(rot[0].loaded, 24, 'records sealed under the previous key open');
    assert.equal(rot[1].state, 'rolled-back', JSON.stringify(rot[1]));
    assert.equal(rot[2].records, f0);
    // (the raw text is still sealed under the old key, so activation needs it as a previous key)
    const re = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }], { env: { ERASURE_SIDECAR_KEY: KEY_B, ERASURE_SIDECAR_PREV_KEYS: w.sidecarKey } });
    assert.equal(re[0].state, 'active', JSON.stringify(re[0]));
    const re2 = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }], { env: { ERASURE_SIDECAR_KEY: KEY_B, ERASURE_SIDECAR_PREV_KEYS: w.sidecarKey } });
    assert.equal(re2[0].state, 'active');
    const onlyB = w.host(a, [{ op: 'prevCheck', user: 'al' }], { env: { ERASURE_SIDECAR_KEY: KEY_B } });
    assert.deepEqual([onlyB[0].refs, onlyB[0].loaded], [24, 24], 'rollback records sealed after the rotation open with the new key alone');
    assert.equal(re[1].state, 'rolled-back');
    assert.equal(re[2].records, f0);
  });

  test('P8 · cross-owner, cross-connection, cross-object, stale, forged and cross-kind references do not resolve', () => {
    const w = world('p8', { rollback: true });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 8 }, { op: 'seedGmail', user: 'al', n: 8 }, { op: 'seedGmail', user: 'bo', n: 8 }, { op: 'flush' }]);
    const out = w.host(a, [
      { op: 'activate', user: 'al', sourceId: s[0].sourceId, at: AT }, { op: 'activate', user: 'al', sourceId: s[1].sourceId, at: AT }, { op: 'activate', user: 'bo', sourceId: s[2].sourceId, at: AT },
      { op: 'prevAttack', user: 'al', other: 'bo' }]);
    for (const x of out.filter(o => o.op === 'activate')) assert.equal(x.state, 'active', JSON.stringify(x));
    const r = by(out, 'prevAttack');
    assert.match(r.otherOwnersSegment, /another owner or source/);
    assert.match(r.otherOwnersRef, /another object|another owner/);
    assert.match(r.otherConnection, /another owner or source/);
    assert.match(r.otherObjectsRef, /another object/);
    assert.match(r.staleSha, /stale/);
    assert.match(r.wrongGeneration, /generation differs/);
    assert.match(r.rawRefAsPrevious, /not a rollback segment/);
    assert.match(r.previousAsRaw, /no reference/);
    assert.match(r.rawCiphertextTransplanted, /does not open/);
    assert.match(r.otherObjectsCiphertext, /does not open/);
    assert.equal(r.restored, 'LOADED');
  });

  test('P9 · concurrent sync and disconnect during activation', () => {
    const { w, a, src, f0 } = seeded('p9');
    const out = w.host(a, [{ op: 'seedGmail', user: 'bo', n: 6 }, { op: 'flush' }, { op: 'parallel', ops: [
      { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5 }, { op: 'seedGmail', user: 'al', n: 5 }, { op: 'seedGmail', user: 'bo', n: 4 }] },
    { op: 'prevCheck', user: 'al' }, { op: 'list', user: 'bo' }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'counts', user: 'al' }]);
    const par = by(out, 'parallel').results;
    assert.equal(par[0].state, 'active', JSON.stringify(par[0]));
    assert.ok(par.every(x => !x.error), JSON.stringify(par));
    const p = by(out, 'prevCheck');
    assert.deepEqual([p.objects, p.refs, p.loaded], [29, 24, 24], JSON.stringify(p));
    assert.equal(by(out, 'list').gmail, 10);
    assert.equal(by(out, 'rollback').state, 'rolled-back');
    assert.equal(by(out, 'rollback').objects, 24);
    void f0;

    const { w: w2, a: a2, src: s2 } = seeded('p9b');
    const d = w2.host(a2, [{ op: 'parallel', ops: [{ op: 'activate', user: 'al', sourceId: s2, at: AT, batchSize: 5 }, { op: 'deleteSource', user: 'al', sourceId: s2 }] },
      { op: 'prevCheck', user: 'al' }, { op: 'segmentFiles' }, { op: 'genStatus', user: 'al', sourceId: s2 }]);
    const [act, del] = by(d, 'parallel').results;
    assert.ok(['active', 'refused'].includes(act.state), JSON.stringify(act));
    assert.equal(del.complete, true, JSON.stringify(del));
    assert.deepEqual([by(d, 'prevCheck').objects, by(d, 'prevCheck').segments], [0, 0]);
    assert.deepEqual(by(d, 'segmentFiles').files, []);
    assert.equal(rollDocs(w2).length, 0, 'no rollback segment left in the mirror');
    const f = w2.host(w2.disk(), [{ op: 'list', user: 'al' }, { op: 'segmentFiles' }]);
    assert.deepEqual([f[0].gmail, f[1].files.length], [0, 0], 'nothing returns on a fresh disk');
  });

  test('P10 · erasure during a pending activation removes its rollback records everywhere', () => {
    const { w, a, src } = seeded('p10');
    w.host(a, [{ op: 'failpoint', name: 'afterRollbackPersisted', action: 'exit' }, { op: 'activate', user: 'al', sourceId: src, at: AT }], { allowErrors: true });
    assert.equal(w.lastStatus, 86);
    // (live mode dumps the real collection only when a host exits normally — not after this crash)
    if (!w.live) assert.ok(rollDocs(w).some(nonEmpty), 'precondition: the persisted rollback records reached the mirror');
    const out = w.host(a, [{ op: 'deleteSource', user: 'al', sourceId: src }, { op: 'segmentFiles' }, { op: 'checkGen' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.equal(by(out, 'deleteSource').complete, true, JSON.stringify(by(out, 'deleteSource')));
    assert.deepEqual(by(out, 'segmentFiles').files, []);
    assert.equal(by(out, 'genStatus').active, null, 'journal pruned');
    assert.equal(by(out, 'genStatus').pending, null);
    assert.equal(rollDocs(w).length, 0);
    const f = w.host(w.disk(), [{ op: 'segmentFiles' }, { op: 'list', user: 'al' }]);
    assert.deepEqual([f[0].files.length, f[1].gmail], [0, 0]);
  });

  test('P11 · account purge removes the owner\'s rollback segments from disk and mirror; others stay', () => {
    const w = world('p11', { rollback: true });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 10 }, { op: 'seedGmail', user: 'bo', n: 6 }, { op: 'flush' }]);
    const act = w.host(a, [{ op: 'activate', user: 'al', sourceId: s[0].sourceId, at: AT }, { op: 'activate', user: 'bo', sourceId: s[1].sourceId, at: AT }]);
    assert.ok(act.every(x => x.state === 'active'));
    const p = w.host(a, [{ op: 'purgeAccount', user: 'al' }, { op: 'segmentFiles' }, { op: 'prevCheck', user: 'bo' }]);
    assert.equal(by(p, 'purgeAccount').ukoErasure?.complete, true, JSON.stringify(by(p, 'purgeAccount')));
    const left = by(p, 'segmentFiles').files;
    assert.equal(left.filter(f => f.startsWith('.aqua-groll-')).length, 1, 'only bo\'s rollback segment');
    assert.equal(by(p, 'prevCheck').loaded, 6);
    assert.ok(rollDocs(w).every(([id]) => left.some(f => id.includes(f))), 'al\'s rollback segments are gone from the mirror');
  });

  test('P12 · fresh disk: rollback records restore from the mirror and roll back exactly', () => {
    const { w, a, src, f0 } = seeded('p12');
    w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }]);
    const f = w.host(w.disk(), [{ op: 'prevCheck', user: 'al' }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }]);
    assert.deepEqual([f[0].refs, f[0].loaded], [24, 24], JSON.stringify(f[0]));
    assert.equal(f[0].previous, f0);
    assert.equal(f[1].state, 'rolled-back', JSON.stringify(f[1]));
    assert.equal(f[2].records, f0);
  });

  test('P14 · one message deleted at the source: its rollback record leaves the segment (disk + mirror); the others still resolve', () => {
    const { w, a, src } = seeded('p14', { n: 10 });
    w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }]);
    const segBefore = rollDocs(w).find(nonEmpty)[1];
    const r = w.host(a, [{ op: 'deleteOneResource', user: 'al', sourceId: src }, { op: 'prevCheck', user: 'al' }]);
    assert.equal(by(r, 'deleteOneResource').complete, true, JSON.stringify(by(r, 'deleteOneResource')));
    const victim = by(r, 'deleteOneResource').victimUko;
    assert.deepEqual([by(r, 'prevCheck').objects, by(r, 'prevCheck').loaded, by(r, 'prevCheck').entries], [9, 9, 9], JSON.stringify(by(r, 'prevCheck')));
    assert.ok(segBefore.json.includes(victim), 'precondition: the record was in the mirrored segment');
    assert.ok(!rollDocs(w).some(([, d]) => String(d.json ?? '').includes(victim)), 'the deleted message\'s rollback record left the mirror');
    const f = w.host(w.disk(), [{ op: 'prevCheck', user: 'al' }]);
    assert.deepEqual([f[0].objects, f[0].loaded, f[0].entries], [9, 9, 9]);
  });

  test('P13 · flag off after use still rolls back from the store; without a vault rollback is refused untouched', () => {
    const { w, a, src, f0 } = seeded('p13');
    const act = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' }]);
    const novault = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }], { env: { ERASURE_SIDECAR_KEY: '', ERASURE_ROLLBACK_STORE: '' } });
    assert.deepEqual([novault[0].state, novault[0].code], ['refused', 'ROLLBACK_STORE_UNAVAILABLE'], JSON.stringify(novault[0]));
    assert.equal(novault[1].records, act[1].records);
    const off = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }], { env: { ERASURE_ROLLBACK_STORE: '' } });
    assert.equal(off[0].state, 'rolled-back', JSON.stringify(off[0]));
    assert.equal(off[1].records, f0);
  });
});
