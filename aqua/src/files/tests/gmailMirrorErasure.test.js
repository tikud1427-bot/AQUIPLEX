/**
 * Gmail F1 (2026-11-28) — deleted Gmail content must not survive in, or come back from,
 * the MongoDB mirror of the UKO store. Synthetic data only: MOCK Gmail through the real
 * connector + sync engine, a file-backed fake mirror shared by successive host processes
 * (helpers/erasureHost.mjs). A host started on a NEW data directory is a fresh Render disk:
 * it hydrates from the mirror exactly as production does.
 *
 *   F1a  Gmail ≫ the rest of the store: before the fix the shrink guard REFUSED the write and a
 *        fresh disk restored the whole mailbox. Now: the deletion lands; nothing comes back.
 *   F1b  Gmail ≈ 60 % (chunked): before the fix the old file was kept as a PROTECTED copy that is
 *        never pruned. Now: no copy holds Gmail; nothing was preserved.
 *   F1c  copies that ALREADY hold Gmail (shrink-protected, local-recovery, orphaned parts) are
 *        rewritten without it; every other object in them is kept.
 *   F1d  a stale generation written back by an overlapping old instance AFTER the erasure is
 *        filtered at load on a fresh disk, and the live doc is cleaned by the next write.
 *   F1e  mirror unreachable during the deletion → reported INCOMPLETE (remaining.mirror = 1);
 *        a repeat with the mirror back completes it; a fresh disk then holds no Gmail.
 *   F1f  account purge: the owner's objects leave every copy; another user's are untouched.
 *   F1g  repeated deletion + restarts are idempotent; a NEW connection's mail is not filtered
 *        by the old erasure, and its own deletion is clean too.
 *   F1h  the service path: connectService.disconnect → deleted, and a fresh disk holds nothing.
 * (That unrelated data keeps the shrink guard is proved at unit level: core/tests/mongoMirrorErasure.test.js E2/E4.)
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from './helpers/hostWorld.mjs';

const seed = (n = 150, uploadBytes = 2000) => [
  { op: 'seedGmail', user: 'alice', n },
  { op: 'seedUpload', user: 'alice', n: 3, bytes: uploadBytes },
  { op: 'seedUpload', user: 'bob', n: 3, bytes: uploadBytes },
  { op: 'flush' },
];
function assertNoGmailAnywhere(w) {
  assert.deepEqual(w.scan('GMAILSECRET-'), [], 'no Gmail content in any mirror doc, copy or part set');
}
function assertUploadsKept(w, users = ['alice', 'bob']) {
  for (const u of users) assert.ok(w.scan(`UPLOADKEEP-${u}-0`).some(h => h.kind === 'live' || h.kind === 'parts'), `${u}'s uploads are still in the live store`);
}

describe('F1 · deleted Gmail content cannot survive in, or return from, the mirror', () => {
  test('F1a · Gmail ≫ store: the deletion lands (no refusal); a fresh disk restores nothing', () => {
    const w = world('a');
    const a = w.disk();
    const s = w.host(a, seed(150, 2000));
    assert.equal(by(s, 'list') ?? s[0].imported.created, 150);
    assert.ok(w.scan('GMAILSECRET-').length > 0, 'precondition: the mailbox is in the mirror');
    const b = w.host(a, [{ op: 'deleteSource', user: 'alice', sourceId: s[0].sourceId }, { op: 'status' }]);
    const d = by(b, 'deleteSource');
    assert.equal(d.complete, true, JSON.stringify(d));
    assert.equal(d.removedUkos, 150);
    assert.equal(d.mirror.complete, true);
    assert.equal(d.mirror.copies.live, 'clean');
    const st = by(b, 'status');
    assert.deepEqual([st.shrinkGuard.refused, st.shrinkGuard.preserved, st.blocked.length], [0, 0, 0], 'nothing refused, nothing preserved, nothing blocked');
    const c = w.host(w.disk(), [{ op: 'list', user: 'alice' }, { op: 'list', user: 'bob' }]);
    assert.deepEqual([c[0].gmail, c[0].uploads, c[1].uploads], [0, 3, 3], 'fresh disk: no Gmail; every upload kept');
    assertNoGmailAnywhere(w);
    assertUploadsKept(w);
  });

  test('F1b · Gmail ≈ 60 %, chunked: no protected copy of the mailbox is created', () => {
    const w = world('b', { chunkBytes: 200_000 });
    const a = w.disk();
    const s = w.host(a, seed(150, 120_000));
    const b = w.host(a, [{ op: 'deleteSource', user: 'alice', sourceId: s[0].sourceId }, { op: 'status' }]);
    assert.equal(by(b, 'deleteSource').complete, true);
    assert.equal(by(b, 'status').shrinkGuard.preserved, 0, 'no shrink-protected copy');
    assert.equal(Object.values(w.docs()).filter(d => d.conflict).length, 0, 'no preserved copy at all');
    const c = w.host(w.disk(), [{ op: 'list', user: 'alice' }]);
    assert.equal(c[0].gmail, 0);
    assertNoGmailAnywhere(w);
    assertUploadsKept(w);
  });

  test('F1c · copies that already hold Gmail are scrubbed; their other objects are kept', () => {
    const w = world('c', { chunkBytes: 200_000 });
    const a = w.disk();
    const s = w.host(a, seed(150, 20_000));
    // Contaminate the mirror the way the old code did: a shrink-protected copy of the live
    // generation (its parts stay under the live name), a local-recovery copy with the whole
    // body, and an orphaned older part set.
    const docs = w.docs();
    const live = docs['.aqua-uko.json'];
    assert.ok(live.chunked, 'precondition: the live store is chunked');
    const parts = Object.values(docs).filter(d => d.part && d.of === '.aqua-uko.json' && d.gen === live.gen).sort((x, y) => x.i - y.i);
    const body = parts.map(p => p.json).join('');
    docs[`conflict/.aqua-uko.json/shrink-${live.gen}`] = { _id: `conflict/.aqua-uko.json/shrink-${live.gen}`, conflict: true, protected: true, reason: 'shrink', of: '.aqua-uko.json', gen: live.gen, chunked: true, parts: live.parts, bytes: live.bytes, json: null, preservedAt: Date.now() };
    docs['conflict/.aqua-uko.json/local-old:1:aa'] = { _id: 'conflict/.aqua-uko.json/local-old:1:aa', conflict: true, localRecovery: true, of: '.aqua-uko.json', chunked: false, parts: 0, json: body, bytes: body.length, preservedAt: Date.now() };
    const oldGen = live.gen - 5;
    for (const p of parts) docs[`.aqua-uko.json::part${oldGen}:${p.i}`] = { ...p, _id: `.aqua-uko.json::part${oldGen}:${p.i}`, gen: oldGen };
    w.writeDocs(docs);
    assert.ok(w.scan('GMAILSECRET-').length >= 3, 'precondition: Gmail in live, two copies and an orphan part set');

    const b = w.host(a, [{ op: 'deleteSource', user: 'alice', sourceId: s[0].sourceId }]);
    const d = by(b, 'deleteSource');
    assert.equal(d.complete, true, JSON.stringify(d.mirror));
    assert.equal(d.mirror.copies.scrubbed, 2, 'both preserved copies rewritten');
    assert.ok(d.mirror.copies.partsDeleted >= parts.length * 2, 'the orphaned set and the protected copy\'s old parts are gone');
    assertNoGmailAnywhere(w);
    const after = w.docs();
    assert.equal(after[`conflict/.aqua-uko.json/shrink-${live.gen}`].protected, true, 'the copy keeps its protection and metadata');
    for (const id of [`conflict/.aqua-uko.json/shrink-${live.gen}`, 'conflict/.aqua-uko.json/local-old:1:aa']) {
      assert.ok(w.scan('UPLOADKEEP-bob-0').some(h => h.id.startsWith(id)), `${id} still holds bob's uploads`);
      assert.ok(w.scan('UPLOADKEEP-alice-0').some(h => h.id.startsWith(id)), `${id} still holds alice's own uploads`);
    }
  });

  test('F1d · a stale generation written back after the erasure is filtered on a fresh disk, then cleaned', () => {
    const w = world('d');
    const a = w.disk();
    const s = w.host(a, seed(120, 2000));
    const stale = w.docs()['.aqua-uko.json'];                 // the pre-deletion live doc
    w.host(a, [{ op: 'deleteSource', user: 'alice', sourceId: s[0].sourceId }]);
    // An old instance (deploy overlap) still holding the mailbox in memory writes it back.
    const docs = w.docs();
    docs['.aqua-uko.json'] = { ...stale, gen: docs['.aqua-uko.json'].gen + 1, updatedAt: Date.now(), writer: 'old-instance:1:zz' };
    w.writeDocs(docs);
    assert.ok(w.scan('GMAILSECRET-').length > 0, 'precondition: the live doc holds the mailbox again');
    const c = w.host(w.disk(), [{ op: 'list', user: 'alice' }, { op: 'flush' }, { op: 'status' }]);
    assert.equal(c[0].gmail, 0, 'the stale generation is filtered before anything reads it');
    assert.equal(c[0].uploads, 3);
    assert.match(w.lastStderr, /covered by a recorded erasure/);
    assert.deepEqual([by(c, 'status').shrinkGuard.refused, by(c, 'status').shrinkGuard.preserved], [0, 0], 'the clean-up write is not refused or preserved');
    assertNoGmailAnywhere(w);
    assertUploadsKept(w);
  });

  test('F1e · mirror down during the deletion → INCOMPLETE; a repeat completes it; a fresh disk holds no Gmail', () => {
    const w = world('e');
    const a = w.disk();
    const s = w.host(a, seed(120, 2000));
    const b = w.host(a, [
      { op: 'call', module: 'files/ukoErasure.js', fn: '__setMirrorWaitForTests', args: [300] },
      { op: 'deleteSource', user: 'alice', sourceId: s[0].sourceId },
      { op: 'list', user: 'alice' },
    ], { down: true });
    const d = by(b, 'deleteSource');
    assert.equal(d.complete, false, 'never reported complete while the mirror still holds the mailbox');
    assert.ok(d.errors.some(e => /mirror/.test(e)), JSON.stringify(d.errors));
    assert.equal(by(b, 'list').gmail, 0, 'locally the content is gone at once');
    const c = w.host(a, [{ op: 'list', user: 'alice' }, { op: 'deleteSource', user: 'alice', sourceId: s[0].sourceId }]);
    assert.equal(c[0].gmail, 0, 'restart on the same disk: the restored backup is filtered by the local ledger');
    assert.equal(by(c, 'deleteSource').complete, true, JSON.stringify(by(c, 'deleteSource')));
    const e = w.host(w.disk(), [{ op: 'list', user: 'alice' }, { op: 'list', user: 'bob' }]);
    assert.deepEqual([e[0].gmail, e[0].uploads, e[1].uploads], [0, 3, 3]);
    assertNoGmailAnywhere(w);
  });

  test('F1f · account purge: the owner leaves every copy; another user is untouched', () => {
    const w = world('f', { chunkBytes: 200_000 });
    const a = w.disk();
    w.host(a, seed(120, 20_000));
    const b = w.host(a, [{ op: 'purgeAccount', user: 'alice' }, { op: 'purgeAccount', user: 'alice' }]);
    const p = by(b, 'purgeAccount');
    const again = by(b, 'purgeAccount', 1);
    assert.deepEqual([again.ukos, again.ukoErasure?.complete], [0, true], 'a repeated purge finds nothing and completes again (idempotent)');
    assert.ok(p.ukos >= 123, `all of alice's objects purged (${p.ukos})`);
    assert.equal(p.ukoErasure?.complete, true, JSON.stringify(p));
    const c = w.host(w.disk(), [{ op: 'list', user: 'alice' }, { op: 'list', user: 'bob' }]);
    assert.deepEqual([c[0].gmail, c[0].uploads, c[1].uploads], [0, 0, 3]);
    assertNoGmailAnywhere(w);
    assert.deepEqual(w.scan('UPLOADKEEP-alice-'), [], 'none of the deleted account\'s uploads either');
    assertUploadsKept(w, ['bob']);
  });

  test('F1g · repeated deletion and restarts are idempotent; a new connection is not filtered by the old erasure', () => {
    const w = world('g');
    const a = w.disk();
    const s = w.host(a, seed(80, 2000));
    const b = w.host(a, [
      { op: 'deleteSource', user: 'alice', sourceId: s[0].sourceId },
      { op: 'deleteSource', user: 'alice', sourceId: s[0].sourceId },
    ]);
    assert.deepEqual(b.map(x => x.complete), [true, true]);
    assert.equal(b[1].removedUkos, 0, 'the repeat finds nothing to remove');
    const c1 = w.disk();
    const c = w.host(c1, [{ op: 'list', user: 'alice' }, { op: 'seedGmail', user: 'alice', n: 40 }, { op: 'flush' }]);
    assert.equal(c[0].gmail, 0);
    const d = w.host(w.disk(), [{ op: 'list', user: 'alice' }]);
    assert.equal(d[0].gmail, 40, 'mail of the NEW connection survives a restart');
    const e = w.host(c1, [{ op: 'deleteSource', user: 'alice', sourceId: c[1].sourceId }]);
    assert.equal(e[0].complete, true);
    const f = w.host(w.disk(), [{ op: 'list', user: 'alice' }, { op: 'list', user: 'bob' }]);
    assert.deepEqual([f[0].gmail, f[0].uploads, f[1].uploads], [0, 3, 3]);
    assertNoGmailAnywhere(w);
  });

  test('F1h · the service path: connectService.disconnect deletes, and a fresh disk holds nothing', () => {
    const w = world('h');
    const a = w.disk();
    const out = w.host(a, [...seed(120, 2000), { op: 'disconnect', user: 'alice' }]);
    const d = by(out, 'disconnect');
    assert.deepEqual([d.deleted, d.knowledgeRemoved], [true, true], JSON.stringify(d));
    const c = w.host(w.disk(), [{ op: 'list', user: 'alice' }]);
    assert.equal(c[0].gmail, 0);
    assertNoGmailAnywhere(w);
    assertUploadsKept(w);
  });

  test('F1i · (live) persisted connector metadata and host output hold no raw Gmail message id', { skip: process.env.ERASURE_LIVE_MONGO_BASE ? false : 'needs the disposable MongoDB (ERASURE_LIVE_MONGO_BASE)' }, () => {
    const w = world('i');
    const a = w.disk();
    const out = w.host(a, [{ op: 'seedGmail', user: 'alice', n: 40, failFetch: 2 }, { op: 'flush' }, { op: 'connectionRecords' }]);
    const recs = by(out, 'connectionRecords');
    assert.ok(recs.sets >= 1, 'the connection record is persisted in MongoDB');
    const RAW = /18c\d{13}/;                                 // the mock mailbox's message ids
    const failed = JSON.parse(recs.json).sets.flatMap(s => Object.values(s.connections ?? {})).flatMap(c => c.lastSync?.failed ?? []);
    assert.ok(failed.length >= 1, 'precondition: failure diagnostics were persisted');
    assert.ok(failed.every(f => /^r1:/.test(f.ref) && !('externalId' in f)), JSON.stringify(failed));
    assert.doesNotMatch(recs.json, RAW, 'no raw message id in any persisted connection record');
    assert.doesNotMatch(w.lastStderr, RAW, 'none in the host log output');
    assert.doesNotMatch(w.lastStdout.split('\n').slice(0, -2).join('\n'), RAW, 'none in its stdout log lines');
  });
});
