/**
 * Gmail Phase 4I (2026-11-29) — privacy that persists after every extraction activation and
 * rollback (connect/gmail/emailGenerations.js scrubAfterCommit; the rollback store must be on —
 * off by default). Synthetic MOCK Gmail only.
 *
 * An activation turns the active record into the PREVIOUS generation (encrypted in the rollback
 * store); copies made before it — the .bak of the process's first write, the mirror's superseded
 * parts, preserved copies — still hold that record in plaintext, as their ACTIVE record. A rollback
 * removes a generation whose only remaining copies are such backups. Markers: PM exists only in the
 * record that becomes previous; AM only in a generation a rollback removes.
 *
 *   S0  default off: no scrub runs
 *   S1  activation with pre-existing local + mirror copies: copies take the live record and the live
 *       rollback reference; superseded parts go; PM nowhere; uploads unchanged; rollback exact
 *   S2  rollback with pre-existing copies: the removed generation (AM) nowhere; fresh disk agrees
 *   S3  the mirror down during the scrub: reported, pending, completed at the next check
 *   S4  a local disk failure: the copy is named, pending, completed at the next check
 *   S5  process killed during the scrub: completed at restart
 *   S6  killed during the scrub, restarted on a FRESH disk: completed there
 *   S7  repeated activation and rollback
 *   S8  disconnect while a scrub is pending
 *   S9  account purge while a scrub is pending; another owner untouched
 *   S10 plaintext appearing after the copy rewrite is caught by the final scan
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const AT = '2026-11-29T10:00:00.000Z', AT2 = '2026-11-29T11:00:00.000Z', AT3 = '2026-11-29T12:00:00.000Z';
const PM = 'ZQPREVGEN', AM = 'ZQGONEGEN';
const UKO = '.aqua-uko.json';

function seeded(tag, { n = 12, opts = {}, uploads = true } = {}) {
  const w = world(tag, { rollback: true, chunkBytes: 200_000, ...opts });
  const a = w.disk();
  const s = w.host(a, [{ op: 'seedGmail', user: 'al', n, links: 3, words: 400 }, ...(uploads ? [{ op: 'seedUpload', user: 'al', n: 2 }] : []), { op: 'flush' }, { op: 'downgradeGmail', user: 'al', prevMarker: PM }]);
  const src = s[0].sourceId;
  const f = w.host(a, [{ op: 'fingerprint', user: 'al' }]);
  return { w, a, src, n, f0: f[0].records, uploads: f[0].uploads };
}
/** Copies an older deploy could have left: local (recovery copy, stale temps) + mirror (protected; chunked local-recovery). */
function plantCopies(w, a) {
  w.host(a, [{ op: 'plantLocal' }]);
  const docs = w.docs();
  const live = docs[UKO];
  const body = live.chunked ? Object.values(docs).filter(d => d.part && d.of === (live.partsOf ?? UKO) && d.gen === live.gen).sort((x, y) => x.i - y.i).map(d => d.json).join('') : live.json;
  const now = Date.now();
  docs[`conflict/${UKO}/shrink-1`] = { _id: `conflict/${UKO}/shrink-1`, conflict: true, protected: true, reason: 'shrink', of: UKO, gen: 1, preservedGen: 1, chunked: false, parts: 0, bytes: body.length, json: body, preservedAt: now };
  const id = `conflict/${UKO}/local-old`, gen = 2, step = Math.ceil(body.length / 3);
  docs[id] = { _id: id, conflict: true, localRecovery: true, of: UKO, gen, chunked: true, parts: 3, partsOf: id, bytes: body.length, json: null, preservedAt: now };
  for (let i = 0; i < 3; i++) docs[`${id}::part${gen}:${i}`] = { _id: `${id}::part${gen}:${i}`, part: true, of: id, i, gen, json: body.slice(i * step, (i + 1) * step) };
  w.writeDocs(docs);
}
/** After a completed scrub: nothing pending, the scan clean, `absent` markers nowhere, copies = live. */
function assertClean(w, disk, src, { absent, uploads, label = '' }) {
  const out = w.host(disk, [{ op: 'genStatus', user: 'al', sourceId: src }, { op: 'privacyScan', user: 'al', sourceId: src }, { op: 'diskScan', markers: absent },
    { op: 'fingerprint', user: 'al' }, { op: 'copyShape', user: 'al', name: `${UKO}.bak` }, { op: 'copyShape', user: 'al', name: `${UKO}.local-recovery-old` }]);
  const [st, scan, disk1, fp, bak, rec] = out;
  assert.equal(st.scrubPending, null, `${label} nothing pending: ${JSON.stringify(st.scrubPending)}`);
  assert.equal(scan.ok, true, `${label} scan: ${JSON.stringify(scan.problems)}`);
  for (const m of absent) assert.deepEqual(disk1.hits[m], [], `${label} ${m} on disk: ${JSON.stringify(disk1.hits[m])}`);
  for (const m of absent) assert.deepEqual(w.scan(m), [], `${label} ${m} in the mirror (live, copies, parts)`);
  assert.equal(fp.uploads, uploads, `${label} uploads unchanged`);
  for (const c of [bak, rec]) if (c.exists) assert.deepEqual([c.sameRecord, c.samePrevRef, c.plain], [c.objects, c.objects, 0], `${label} copy = live record + live rollback reference: ${JSON.stringify(c)}`);
  return out;
}

describe('Gmail privacy after activation and rollback (Phase 4I prototype)', () => {
  test('S0 · default off (rollback store off): no scrub', () => {
    const w = world('s0', { sidecar: true });
    const a = w.disk();
    const s = w.host(a, [{ op: 'seedGmail', user: 'al', n: 4 }, { op: 'flush' }, { op: 'downgradeGmail', user: 'al' }]);
    const o = w.host(a, [{ op: 'activate', user: 'al', sourceId: s[0].sourceId, at: AT }, { op: 'genStatus', user: 'al', sourceId: s[0].sourceId }]);
    assert.equal(o[0].state, 'active');
    assert.equal(o[0].scrub, undefined);
    assert.equal(o[1].scrubPending, null);
  });

  test('S1 · activation with pre-existing copies: the new previous generation is nowhere in plaintext; rollback exact', () => {
    const { w, a, src, n, f0, uploads } = seeded('s1');
    plantCopies(w, a);
    assert.ok(w.scan(PM).length >= 3, 'precondition: live + copies hold the record that will become previous');
    const o = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5 }]);
    assert.equal(o[0].state, 'active', JSON.stringify(o[0]).slice(0, 600));
    assert.equal(o[0].scrub.ok, true, JSON.stringify(o[0].scrub));
    assert.ok(o[0].scrub.counts.recordsReplaced > 0, 'older records in copies replaced');
    assert.ok(o[0].scrub.mirror.partsDeleted > 0, 'superseded parts deleted');
    assertClean(w, a, src, { absent: [PM], uploads, label: 'S1' });
    const r = w.host(a, [{ op: 'prevCheck', user: 'al' }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }]);
    assert.equal(r[0].loaded, n, 'the encrypted rollback reference is preserved');
    assert.equal(r[1].state, 'rolled-back');
    assert.equal(r[2].records, f0, 'rollback exact');
  });

  test('S2 · rollback with pre-existing copies: the removed generation is nowhere; fresh disk agrees', () => {
    const { w, a, src, f0, uploads } = seeded('s2');
    const act = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'tagActive', user: 'al', marker: AM }]);
    assert.equal(act[0].scrub.ok, true);
    plantCopies(w, a);
    assert.ok(w.scan(AM).length >= 3, 'precondition: copies hold the generation the rollback removes');
    const r = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }]);
    assert.equal(r[0].state, 'rolled-back', JSON.stringify(r[0]).slice(0, 400));
    assert.equal(r[0].scrub.ok, true, JSON.stringify(r[0].scrub));
    assert.equal(r[1].records, f0);
    assertClean(w, a, src, { absent: [AM], uploads, label: 'S2' });
    assertClean(w, w.disk(), src, { absent: [AM], uploads, label: 'S2 fresh disk' });
  });

  test('S3 · the mirror down during the scrub: reported, kept pending, completed at the next check', t => {
    const { w, a, src, uploads } = seeded('s3');
    if (w.live) { t.skip('the fake mirror is taken down in-process'); return; }
    plantCopies(w, a);
    const o = w.host(a, [{ op: 'scrubFailpoint', name: 'afterLocalScrub', action: 'mirrorDown' }, { op: 'genWait', ms: 300 }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'genStatus', user: 'al', sourceId: src }]);
    const act = by(o, 'activate');
    assert.equal(act.state, 'active', 'the activation itself is committed');
    assert.equal(act.scrub.ok, false, JSON.stringify(act.scrub));
    assert.ok(act.scrub.problems.length, 'incomplete is explicit');
    assert.ok(by(o, 'genStatus').scrubPending, 'pending, durable with the commit');
    const c = w.host(a, [{ op: 'checkGen' }]);
    assert.equal(c[0].results[0].action, 'scrubbed', JSON.stringify(c[0].results[0]).slice(0, 400));
    assertClean(w, a, src, { absent: [PM], uploads, label: 'S3' });
  });

  test('S4 · a local disk failure while rewriting a copy: named, pending, completed at the next check', () => {
    const { w, a, src, uploads } = seeded('s4');
    plantCopies(w, a);
    const o = w.host(a, [{ op: 'scrubFailpoint', name: 'localWrite' }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'genStatus', user: 'al', sourceId: src }]);
    const act = by(o, 'activate');
    assert.equal(act.scrub.ok, false, JSON.stringify(act.scrub));
    assert.ok(act.scrub.local.unscrubbable.length > 0, 'the copy that could not be rewritten is named');
    assert.ok(by(o, 'genStatus').scrubPending);
    const c = w.host(a, [{ op: 'checkGen' }]);
    assert.equal(c[0].results[0].action, 'scrubbed', JSON.stringify(c[0].results[0]).slice(0, 400));
    assertClean(w, a, src, { absent: [PM], uploads, label: 'S4' });
  });

  test('S4b · disk failure on a copy whose only plaintext is OLDER RECORDS (no raw or previous fields anywhere): still reported', () => {
    const { w, a, src, uploads } = seeded('s4b', { uploads: false });
    w.host(a, [{ op: 'plantLocal' }]);
    const o = w.host(a, [{ op: 'scrubFailpoint', name: 'localWrite' }, { op: 'activate', user: 'al', sourceId: src, at: AT }]);
    const act = by(o, 'activate');
    assert.equal(act.scrub.ok, false, JSON.stringify(act.scrub));
    assert.ok(act.scrub.local.unscrubbable.length > 0, `named: ${JSON.stringify(act.scrub.local)}`);
    const c = w.host(a, [{ op: 'checkGen' }]);
    assert.equal(c[0].results[0].action, 'scrubbed');
    assertClean(w, a, src, { absent: [PM], uploads, label: 'S4b' });
  });

  for (const [point, fresh] of [['afterLocalScrub', false], ['afterMirrorScrub', false], ['afterLocalScrub', true]]) {
    test(`S5/S6 · killed at ${point}${fresh ? ' and restarted on a FRESH disk' : ''}: completed at restart`, () => {
      const { w, a, src, n, f0, uploads } = seeded(`s5-${point.toLowerCase()}-${fresh ? 'f' : 's'}`);
      plantCopies(w, a);
      w.host(a, [{ op: 'scrubFailpoint', name: point, action: 'exit' }, { op: 'activate', user: 'al', sourceId: src, at: AT }], { allowErrors: true });
      assert.equal(w.lastStatus, 86, 'died during the scrub');
      const disk = fresh ? w.disk() : a;
      const c = w.host(disk, [{ op: 'genStatus', user: 'al', sourceId: src }, { op: 'checkGen' }]);
      assert.ok(c[0].scrubPending, 'the pending scrub survived the crash (recorded with the commit)');
      assert.equal(c[0].active?.gen != null, true, 'the activation is committed');
      assert.equal(c[1].results[0].action, 'scrubbed', JSON.stringify(c[1].results[0]).slice(0, 400));
      assertClean(w, disk, src, { absent: [PM], uploads, label: point });
      const r = w.host(disk, [{ op: 'prevCheck', user: 'al' }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' }]);
      assert.equal(r[0].loaded, n);
      assert.equal(r[2].records, f0, 'never the only recoverable generation: rollback exact');
    });
  }

  test('S7 · repeated activation and rollback keep every copy clean', () => {
    const { w, a, src, uploads } = seeded('s7');
    plantCopies(w, a);
    const g1 = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }]);
    assert.equal(g1[0].scrub.ok, true);
    assertClean(w, a, src, { absent: [PM], uploads, label: 'S7 g1' });
    // the marker AM now exists only in g1's records (a write outside an activation: copies made
    // before it differ from the live records until the next activation's scrub)
    w.host(a, [{ op: 'tagActive', user: 'al', marker: AM }]);
    const g2 = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT2 }]);
    assert.equal(g2[0].scrub.ok, true, JSON.stringify(g2[0].scrub));
    assertClean(w, a, src, { absent: [PM, AM], uploads, label: 'S7 g2 (g1 now previous)' });
    const rb = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }]);
    assert.equal(rb[0].scrub.ok, true, JSON.stringify(rb[0].scrub));
    assertClean(w, a, src, { absent: [PM], uploads, label: 'S7 rolled back to g1' });   // AM is live again (g1 active)
    const g3 = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT3 }]);
    assert.equal(g3[0].scrub.ok, true);
    assertClean(w, a, src, { absent: [PM, AM], uploads, label: 'S7 g3 (g1 previous again)' });
  });

  test('S8 · disconnect while a scrub is pending: everything goes, the record is pruned', () => {
    const { w, a, src } = seeded('s8');
    plantCopies(w, a);
    w.host(a, [{ op: 'scrubFailpoint', name: 'afterLocalScrub', action: 'exit' }, { op: 'activate', user: 'al', sourceId: src, at: AT }], { allowErrors: true });
    assert.equal(w.lastStatus, 86);
    const d = w.host(a, [{ op: 'deleteSource', user: 'al', sourceId: src }, { op: 'checkGen' }, { op: 'genStatus', user: 'al', sourceId: src }, { op: 'segmentFiles' }, { op: 'diskScan', markers: [PM] }]);
    assert.equal(by(d, 'deleteSource').complete, true, JSON.stringify(by(d, 'deleteSource')).slice(0, 400));
    assert.deepEqual([by(d, 'genStatus').active, by(d, 'genStatus').scrubPending], [null, null], 'pruned');
    assert.deepEqual(by(d, 'segmentFiles').files, []);
    assert.deepEqual(by(d, 'diskScan').hits[PM], []);
    assert.deepEqual(w.scan(PM), []);
  });

  test('S9 · account purge while a scrub is pending: the owner goes everywhere; another owner untouched', () => {
    const { w, a, src } = seeded('s9');
    w.host(a, [{ op: 'seedGmail', user: 'bo', n: 3 }, { op: 'seedUpload', user: 'bo', n: 1 }, { op: 'flush' }]);
    const bo0 = w.host(a, [{ op: 'fingerprint', user: 'bo' }]);
    plantCopies(w, a);
    w.host(a, [{ op: 'scrubFailpoint', name: 'afterLocalScrub', action: 'exit' }, { op: 'activate', user: 'al', sourceId: src, at: AT }], { allowErrors: true });
    assert.equal(w.lastStatus, 86);
    const p = w.host(a, [{ op: 'purgeAccount', user: 'al' }, { op: 'checkGen' }, { op: 'genStatus', user: 'al', sourceId: src }, { op: 'diskScan', markers: [PM] }, { op: 'fingerprint', user: 'bo' }, { op: 'list', user: 'bo' }]);
    assert.equal(by(p, 'purgeAccount').ukoErasure?.complete, true, JSON.stringify(by(p, 'purgeAccount')).slice(0, 400));
    assert.deepEqual([by(p, 'genStatus').active, by(p, 'genStatus').scrubPending], [null, null]);
    assert.deepEqual(by(p, 'diskScan').hits[PM], []);
    assert.deepEqual(w.scan(PM), []);
    assert.equal(by(p, 'fingerprint').uploads, bo0[0].uploads, 'the other owner\'s uploads unchanged');
    assert.equal(by(p, 'fingerprint').records, bo0[0].records, 'and its Gmail records');
    assert.equal(by(p, 'list').gmail, 3);
  });

  test('S11 · the commit not confirmed in the mirror: the scrub is DEFERRED (never before a durable commit), then completed', t => {
    const { w, a, src, uploads } = seeded('s11', { n: 6 });
    if (w.live) { t.skip('the fake mirror is taken down in-process'); return; }
    plantCopies(w, a);
    const o = w.host(a, [{ op: 'failpoint', name: 'beforeCommit', action: 'mirrorDown' }, { op: 'genWait', ms: 300 }, { op: 'activate', user: 'al', sourceId: src, at: AT }]);
    const act = by(o, 'activate');
    assert.equal(act.state, 'active');
    assert.equal(act.journalMirrored, false, 'precondition: the commit is not in the mirror');
    assert.ok(act.scrub.deferred, `deferred, not attempted: ${JSON.stringify(act.scrub)}`);
    const c = w.host(a, [{ op: 'checkGen' }]);
    assert.ok(c[0].results.some(r => r.action === 'scrubbed'), JSON.stringify(c[0].results).slice(0, 600));
    assertClean(w, a, src, { absent: [PM], uploads, label: 'S11' });
  });

  test('S10 · plaintext appearing after the copy rewrite is caught by the final scan', () => {
    const { w, a, src, uploads } = seeded('s10', { n: 6 });
    const o = w.host(a, [{ op: 'failpoint', name: 'afterScrubCopies', action: 'plantLateCopy', user: 'al' }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'genStatus', user: 'al', sourceId: src }]);
    const act = by(o, 'activate');
    assert.equal(act.scrub.ok, false, JSON.stringify(act.scrub));
    assert.ok(act.scrub.problems.some(p => p.includes('local-late')), JSON.stringify(act.scrub.problems));
    assert.ok(by(o, 'genStatus').scrubPending);
    const c = w.host(a, [{ op: 'checkGen' }]);
    assert.equal(c[0].results[0].action, 'scrubbed', JSON.stringify(c[0].results[0]).slice(0, 400));
    assertClean(w, a, src, { absent: [PM], uploads, label: 'S10' });
  });
});
