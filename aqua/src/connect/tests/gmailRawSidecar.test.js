/**
 * Gmail Phase 4F (2026-11-29) — the raw-content sidecar PROTOTYPE (files/rawSidecar.js), off by
 * default; these worlds turn it on (hostWorld({ sidecar: true })). Synthetic MOCK Gmail only.
 *
 *   R1  ingest: the text leaves the resident objects; segments hold ciphertext only; uploads keep theirs
 *   R2  load on demand: every reference resolves and matches its sha — also on a fresh disk (mirror)
 *   R3  extraction activation from sidecar text equals the Phase 4C reference; rollback is exact
 *   R4  a reference to another owner's segment, a stale reference, a transplanted ciphertext and a
 *       wrong key all fail; the genuine reference still resolves
 *   R5  disconnect: the source's segments leave the disk and the mirror (copies included); another
 *       owner's segments stay; nothing returns on a fresh disk
 *   R6  account purge: the owner's segments leave the disk and the mirror
 *   R7  a stale segment written back into the mirror after the erasure is deleted at boot, never read
 *   R8  one message deleted at the source: its entry leaves the segment; the others still resolve
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const AT = '2026-11-29T10:00:00.000Z';
const segDocs = w => Object.keys(w.docs()).filter(id => id.includes('.aqua-graw-'));

describe('Gmail raw-content sidecar (Phase 4F prototype)', () => {
  test('R1 + R2 · text leaves the resident objects; ciphertext-only segments; every reference resolves, also on a fresh disk', () => {
    const w = world('r1', { sidecar: true });
    const a = w.disk();
    const out = w.host(a, [{ op: 'seedGmail', user: 'al', n: 30, links: 3 }, { op: 'seedUpload', user: 'al', n: 2 }, { op: 'flush' }, { op: 'rawCheck', user: 'al' }]);
    const c = by(out, 'rawCheck');
    assert.deepEqual([c.objects, c.resident, c.refs, c.loaded], [30, 0, 30, 30], JSON.stringify(c));
    assert.equal(c.segments, 1, '30 messages fit one segment');
    assert.equal(c.plainInSegments, false, 'segments hold ciphertext only');
    assert.ok(w.scan('UPLOADKEEP-al-0').length > 0, 'uploads keep their resident text');
    assert.ok(segDocs(w).length >= 1, 'the segment is mirrored');
    const f = w.host(w.disk(), [{ op: 'rawCheck', user: 'al' }]);
    assert.deepEqual([f[0].refs, f[0].loaded, f[0].segments], [30, 30, 1], 'fresh disk: restored from the mirror and resolvable');
  });

  test('R3 · activation from sidecar text equals the Phase 4C reference; rollback is exact', () => {
    const w = world('r3', { sidecar: true });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 24, links: 3 }, { op: 'flush' }, { op: 'downgradeGmail', user: 'al' }]);
    const src = s[0].sourceId;
    const out = w.host(a, [{ op: 'referenceRecords', user: 'al', sourceId: src, at: AT }, { op: 'fingerprint', user: 'al' },
      { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 7 }, { op: 'fingerprint', user: 'al' }, { op: 'counts', user: 'al' },
      { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }, { op: 'rawCheck', user: 'al' }]);
    assert.equal(by(out, 'activate').state, 'active', JSON.stringify(by(out, 'activate')));
    assert.equal(by(out, 'activate').refused, 0);
    assert.equal(by(out, 'fingerprint', 1).records, by(out, 'referenceRecords').records);
    assert.equal(by(out, 'counts').statements, 24);
    assert.equal(by(out, 'fingerprint', 2).records, by(out, 'fingerprint', 0).records);
    assert.equal(by(out, 'rawCheck').loaded, 24, 'the text is untouched by activation and rollback');
  });

  test('R4 · cross-owner, stale, transplanted and wrong-key references do not resolve', () => {
    const w = world('r4', { sidecar: true });
    const a = w.disk();
    const out = w.host(a, [{ op: 'seedGmail', user: 'al', n: 5 }, { op: 'seedGmail', user: 'bo', n: 5 }, { op: 'flush' }, { op: 'rawAttack', user: 'al', other: 'bo' }]);
    const r = by(out, 'rawAttack');
    assert.match(r.otherOwnersSegment, /another owner or source/);
    assert.match(r.staleSha, /stale/);
    assert.match(r.transplantedCiphertext, /does not open/);
    assert.match(r.wrongKey, /unknown key|does not open/);
    assert.equal(r.restored, 'LOADED');
  });

  test('R5 · disconnect removes the source\'s segments from disk and mirror; the other owner keeps theirs; nothing returns', () => {
    const w = world('r5', { sidecar: true, chunkBytes: 200_000 });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 140, links: 3 }, { op: 'seedGmail', user: 'bo', n: 10 }, { op: 'flush' }, { op: 'segmentFiles' }]);
    const before = by(s, 'segmentFiles').files;
    assert.equal(before.length, 3, '140 → 2 segments for al, 1 for bo');
    const d = w.host(a, [{ op: 'deleteSource', user: 'al', sourceId: s[0].sourceId }, { op: 'segmentFiles' }, { op: 'rawCheck', user: 'bo' }]);
    assert.equal(by(d, 'deleteSource').complete, true, JSON.stringify(by(d, 'deleteSource')));
    assert.equal(by(d, 'segmentFiles').files.length, 1, 'only bo\'s segment is left on disk');
    assert.equal(by(d, 'rawCheck').loaded, 10);
    assert.equal(segDocs(w).filter(id => !id.includes(by(d, 'segmentFiles').files[0])).length, 0, 'al\'s segments (and any copies or parts) are gone from the mirror');
    const f = w.host(w.disk(), [{ op: 'list', user: 'al' }, { op: 'segmentFiles' }, { op: 'rawCheck', user: 'bo' }]);
    assert.equal(f[0].gmail, 0);
    assert.equal(f[1].files.length, 1);
    assert.equal(f[2].loaded, 10);
  });

  test('R6 · account purge removes the owner\'s segments from disk and mirror', () => {
    const w = world('r6', { sidecar: true });
    const a = w.disk();
    w.host(a, [{ op: 'seedGmail', user: 'al', n: 20 }, { op: 'seedGmail', user: 'bo', n: 5 }, { op: 'flush' }]);
    const p = w.host(a, [{ op: 'purgeAccount', user: 'al' }, { op: 'segmentFiles' }]);
    assert.equal(by(p, 'purgeAccount').ukoErasure?.complete, true, JSON.stringify(by(p, 'purgeAccount')));
    assert.equal(by(p, 'segmentFiles').files.length, 1);
    assert.equal(segDocs(w).length >= 1 && segDocs(w).every(id => id.includes(by(p, 'segmentFiles').files[0])), true);
  });

  test('R7 · a stale segment written back into the mirror after the erasure is deleted at boot and never read', () => {
    const w = world('r7', { sidecar: true });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 12 }, { op: 'flush' }]);
    const stale = Object.fromEntries(Object.entries(w.docs()).filter(([id]) => id.includes('.aqua-graw-')));
    w.host(a, [{ op: 'deleteSource', user: 'al', sourceId: s[0].sourceId }]);
    assert.equal(segDocs(w).length, 0);
    w.writeDocs({ ...w.docs(), ...stale });                          // an old instance writes it back
    const f = w.host(w.disk(), [{ op: 'segmentFiles' }, { op: 'list', user: 'al' }]);
    assert.deepEqual(f[0].files, [], 'deleted at boot by the erasure ledger');
    assert.equal(f[1].gmail, 0);
  });

  test('R8 · one message deleted at the source: its entry leaves the segment; the others still resolve', () => {
    const w = world('r8', { sidecar: true });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 10 }, { op: 'flush' }]);
    const segBefore = Object.entries(w.docs()).find(([id]) => id.includes('.aqua-graw-'))[1];
    const r = w.host(a, [{ op: 'deleteOneResource', user: 'al', sourceId: s[0].sourceId }, { op: 'rawCheck', user: 'al' }]);
    assert.equal(by(r, 'deleteOneResource').complete, true, JSON.stringify(by(r, 'deleteOneResource')));
    assert.deepEqual([by(r, 'rawCheck').objects, by(r, 'rawCheck').loaded], [9, 9]);
    const victim = by(r, 'deleteOneResource').victimUko;
    const segAfter = Object.entries(w.docs()).find(([id]) => id.includes('.aqua-graw-'))[1];
    assert.ok(segBefore.json.includes(victim), 'precondition: the entry was in the mirrored segment');
    assert.ok(!segAfter.json.includes(victim), 'the deleted message\'s entry left the mirrored segment');
    const f = w.host(w.disk(), [{ op: 'rawCheck', user: 'al' }]);
    assert.deepEqual([f[0].objects, f[0].loaded], [9, 9]);
  });
});
