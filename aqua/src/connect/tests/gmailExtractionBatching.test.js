/**
 * Gmail Phase 4E (2026-11-28) — memory-bounded, batched extraction activation
 * (connect/gmail/emailGenerations.js) on the streamed store (files/ukoStore.js) and file-snapshot
 * mirror uploads (core/mongoMirror.js). Synthetic MOCK Gmail only; host processes over a shared
 * fake mirror (or the disposable MongoDB with ERASURE_LIVE_MONGO_BASE). G1–G14 stay in
 * gmailExtractionGenerations.test.js, unchanged.
 *
 *   B1  exact equivalence: batch sizes 1 / 7 / 5000 give byte-identical records, equal to the
 *       Phase 4C reference (reextractUko per object), and the same journal digest
 *   B2  restart DURING a batch and BETWEEN batches → resumed (same disk and fresh disk)
 *   B3  Mongo not confirming, local write failing, a failure after partial progress → rolled back
 *       everywhere; no object left at the new generation
 *   B4  corrupted local / Mongo read-back with several batches → detected, not committed, rolled back
 *   B5  owner isolation + unrelated uploads: another owner's mail and every upload are
 *       byte-identical through activation and rollback, locally and on a fresh disk
 *   B6  concurrent sync and disconnect while a small-batch activation yields between batches
 *   B7  repeated activation with batches is a verified no-op
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const AT = '2026-11-28T10:00:00.000Z';
const N = 24;
const stamps = c => Object.keys(c.stamps).filter(k => k !== 'unstamped');
function downgraded(tag, n = N) {
  const w = world(`b-${tag}`);
  const a = w.disk();
  const out = w.host(a, [{ op: 'seedGmail', user: 'al', n, links: 3 }, { op: 'seedUpload', user: 'al', n: 2 }, { op: 'flush' }, { op: 'downgradeGmail', user: 'al' }, { op: 'counts', user: 'al' }]);
  assert.equal(by(out, 'counts').statements, 0, 'precondition: the older extraction lost the statements');
  return { w, a, src: out[0].sourceId, n };
}

describe('Gmail extraction activation — bounded batches (Phase 4E)', () => {
  test('B1 · batch sizes 1, 7 and 5000 produce byte-identical records, equal to the Phase 4C reference', () => {
    const { w, a, src, n } = downgraded('b1');
    const out = w.host(a, [
      { op: 'referenceRecords', user: 'al', sourceId: src, at: AT },
      { op: 'fingerprint', user: 'al' },
      { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 7 }, { op: 'fingerprint', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'fingerprint', user: 'al' },
      { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 1 }, { op: 'fingerprint', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }, { op: 'rollback', user: 'al', sourceId: src },
      { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5000 }, { op: 'fingerprint', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src },
    ]);
    const ref = by(out, 'referenceRecords'), before = by(out, 'fingerprint', 0);
    const [a7, a1, a5000] = [by(out, 'activate', 0), by(out, 'activate', 1), by(out, 'activate', 2)];
    assert.deepEqual([a7.batches, a1.batches, a5000.batches], [Math.ceil(n / 7), n, 1]);
    assert.ok([a7, a1, a5000].every(x => x.state === 'active' && x.changed === n && x.refused === 0), JSON.stringify([a7, a1, a5000]));
    const [f7, f1, f5000] = [by(out, 'fingerprint', 1), by(out, 'fingerprint', 3), by(out, 'fingerprint', 4)];
    assert.equal(f7.records, ref.records, 'equal to the Phase 4C reference (reextractUko per object)');
    assert.equal(f1.records, f7.records);
    assert.equal(f5000.records, f7.records);
    assert.equal(by(out, 'fingerprint', 2).records, before.records, 'rollback restores the exact previous records');
    const [s7, s1, s5000] = [by(out, 'genStatus', 0), by(out, 'genStatus', 1), by(out, 'genStatus', 2)];
    assert.equal(s1.active.digest, s7.active.digest);
    assert.equal(s5000.active.digest, s7.active.digest);
    assert.equal(f7.uploads, before.uploads, 'uploads untouched');
  });

  test('B2 · restart during a batch and between batches → resumed, on the same disk and on a fresh disk', () => {
    for (const step of ['midBatch', 'afterFirstBatch']) {
      for (const where of ['same', 'fresh']) {
        const { w, a, src, n } = downgraded(`b2-${step}-${where}`);
        const crashed = w.host(a, [{ op: 'failpoint', name: step, action: 'exit' }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5 }], { allowErrors: true });
        assert.equal(crashed, null, `${step}: interrupted`);
        assert.equal(w.lastStatus, 86);
        const disk = where === 'same' ? a : w.disk();
        const r = w.host(disk, [{ op: 'genStatus', user: 'al', sourceId: src }, { op: 'checkGen' }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
        assert.equal(r[0].pending?.op, 'activate', `${step}/${where}: the interrupted activation is named in the journal`);
        assert.equal(r[1].results[0].action, 'resumed');
        assert.equal(r[1].results[0].result.state, 'active', JSON.stringify(r[1].results[0].result));
        assert.equal(r[2].statements, n);
        assert.equal(r[3].pending, null);
      }
    }
  });

  test('B3 · Mongo not confirming, a local write failure, a failure after partial progress → rolled back, nothing left at the generation', () => {
    for (const [fp, code] of [['storeMirror', 'MIRROR_NOT_CONFIRMED'], ['flush', 'LOCAL_WRITE_FAILED'], ['afterFirstBatch', 'LOCAL_WRITE_FAILED']]) {
      const { w, a, src } = downgraded(`b3-${fp}`);
      const out = w.host(a, [{ op: 'fingerprint', user: 'al' }, { op: 'failpoint', name: fp }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5 }, { op: 'counts', user: 'al' }, { op: 'fingerprint', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
      const r = by(out, 'activate');
      assert.deepEqual([r.state, r.code], ['rolled-back', code], `${fp}: ${JSON.stringify(r)}`);
      assert.deepEqual([by(out, 'counts').statements, stamps(by(out, 'counts')), by(out, 'counts').withPrevious], [0, [], 0], `${fp}: no object left at the generation`);
      assert.equal(by(out, 'fingerprint', 1).records, by(out, 'fingerprint', 0).records, `${fp}: records exactly as before`);
      assert.equal(by(out, 'genStatus').active, null);
      const f = w.host(w.disk(), [{ op: 'counts', user: 'al' }, { op: 'fingerprint', user: 'al' }]);
      assert.deepEqual([f[0].statements, stamps(f[0])], [0, []], `${fp}: a fresh disk has the previous generation`);
      assert.equal(f[1].records, by(out, 'fingerprint', 0).records);
    }
  });

  test('B4 · corrupted local / Mongo read-back with several batches → detected, not committed, rolled back', () => {
    for (const [fp, code] of [['corruptLocal', 'VERIFY_LOCAL_FAILED'], ['corruptMirror', 'VERIFY_MIRROR_FAILED']]) {
      const { w, a, src } = downgraded(`b4-${fp}`);
      const out = w.host(a, [{ op: 'failpoint', name: fp }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5 }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }, { op: 'localFileHas', marker: 'TAMPERED-RECORD' }]);
      assert.deepEqual([by(out, 'activate').state, by(out, 'activate').code], ['rolled-back', code], JSON.stringify(by(out, 'activate')));
      assert.match(by(out, 'activate').reason, /content differs/);
      assert.deepEqual([by(out, 'counts').statements, stamps(by(out, 'counts'))], [0, []]);
      assert.equal(by(out, 'genStatus').active, null);
      assert.equal(by(out, 'localFileHas').has, false);
      assert.deepEqual(w.scan('TAMPERED-RECORD'), []);
    }
  });

  test('B3b · interrupted AFTER the flush (new generation on disk), then the resume fails → everything rolled back, incl. what the first attempt persisted', () => {
    const { w, a, src } = downgraded('b3b');
    const base = w.host(a, [{ op: 'fingerprint', user: 'al' }])[0];
    const crashed = w.host(a, [{ op: 'failpoint', name: 'afterFlush', action: 'exit' }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5 }], { allowErrors: true });
    assert.equal(crashed, null);
    const r = w.host(a, [{ op: 'counts', user: 'al' }, { op: 'failpoint', name: 'storeMirror' }, { op: 'checkGen' }, { op: 'counts', user: 'al' }, { op: 'fingerprint', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.ok(r[0].statements > 0, 'precondition: the interrupted attempt persisted the new generation locally');
    assert.equal(r[2].results[0].action, 'resumed');
    assert.equal(r[2].results[0].result.state, 'rolled-back', JSON.stringify(r[2].results[0].result));
    assert.deepEqual([r[3].statements, stamps(r[3]), r[3].withPrevious], [0, [], 0], 'no object left at the generation — not even those the first attempt wrote');
    assert.equal(r[4].records, base.records, 'records exactly as before the activation');
    assert.equal(r[5].pending, null);
    assert.equal(r[5].active, null);
  });

  test('B4b · a planned object MISSING from the stored copy → detected, not committed, rolled back', () => {
    const { w, a, src } = downgraded('b4b');
    const out = w.host(a, [{ op: 'failpoint', name: 'dropLocal' }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5 }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.deepEqual([by(out, 'activate').state, by(out, 'activate').code], ['rolled-back', 'VERIFY_LOCAL_FAILED'], JSON.stringify(by(out, 'activate')));
    assert.match(by(out, 'activate').reason, /missing/);
    assert.equal(by(out, 'counts').objects, N, 'the rollback write restores the full store from memory');
    assert.deepEqual([by(out, 'counts').statements, stamps(by(out, 'counts'))], [0, []]);
    assert.equal(by(out, 'genStatus').active, null);
  });

  test('B5 · owner isolation and unrelated uploads: byte-identical through activation and rollback, locally and on a fresh disk', () => {
    const w = world('b-b5');
    const a = w.disk();
    const out = w.host(a, [
      { op: 'seedGmail', user: 'al', n: N, links: 3 }, { op: 'seedGmail', user: 'bo', n: 10, links: 3 },
      { op: 'seedUpload', user: 'al', n: 3 }, { op: 'seedUpload', user: 'bo', n: 3 }, { op: 'seedUpload', user: 'cy', n: 3 }, { op: 'flush' },
      { op: 'downgradeGmail', user: 'al' }, { op: 'downgradeGmail', user: 'bo' },
      { op: 'fingerprint', user: 'al' }, { op: 'fingerprint', user: 'bo' }, { op: 'fingerprint', user: 'cy' },
      { op: 'activate', user: 'al', batchSize: 4, at: AT },
      { op: 'fingerprint', user: 'al' }, { op: 'fingerprint', user: 'bo' }, { op: 'fingerprint', user: 'cy' }, { op: 'counts', user: 'al' }, { op: 'counts', user: 'bo' },
    ]);
    const [al0, bo0, cy0, al1, bo1, cy1] = [0, 1, 2, 3, 4, 5].map(i => by(out, 'fingerprint', i));
    assert.equal(by(out, 'activate').state, 'active');
    assert.equal(by(out, 'counts', 0).statements, N, 'the owner activated');
    assert.deepEqual(bo1, bo0, 'the other owner is byte-identical (records, previous slots, uploads)');
    assert.deepEqual(cy1, cy0, 'an owner without Gmail is byte-identical');
    assert.equal(al1.uploads, al0.uploads, 'the owner\'s own uploads are byte-identical');
    assert.deepEqual([by(out, 'counts', 1).statements, stamps(by(out, 'counts', 1))], [0, []]);
    const f = w.host(w.disk(), [{ op: 'fingerprint', user: 'al' }, { op: 'fingerprint', user: 'bo' }, { op: 'fingerprint', user: 'cy' }]);
    assert.deepEqual([f[1], f[2]], [bo0, cy0], 'fresh disk: the other owners exactly as before');
    assert.equal(f[0].records, al1.records, 'fresh disk: the activated generation');
    assert.equal(f[0].uploads, al0.uploads);
  });

  test('B6 · sync and disconnect while a small-batch activation yields between batches: serialised', () => {
    const w = world('b-b6');
    const d = w.disk();
    const out = w.host(d, [{ op: 'seedGmail', user: 'al', n: N, links: 3 }, { op: 'flush' }, { op: 'downgradeGmail', user: 'al' },
      { op: 'parallel', ops: [{ op: 'activate', user: 'al', at: AT, batchSize: 2 }, { op: 'syncAgain', user: 'al', add: 4 }] },
      { op: 'counts', user: 'al' }]);
    const [act, sync] = by(out, 'parallel').results;
    assert.equal(act.state, 'active', JSON.stringify(act));
    assert.ok(act.batches >= N / 2, 'the activation really ran in many batches');
    assert.equal(sync.created, 4);
    assert.deepEqual([by(out, 'counts').objects, by(out, 'counts').statements, by(out, 'counts').extractors], [N + 4, N + 4, ['1.1.0']]);
    const { w: w2, a, src } = downgraded('b6b');
    const out2 = w2.host(a, [{ op: 'parallel', ops: [{ op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 2 }, { op: 'deleteSource', user: 'al', sourceId: src }] }, { op: 'list', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    const [act2, del] = by(out2, 'parallel').results;
    assert.equal(del.complete, true, JSON.stringify(del));
    assert.ok(['active', 'refused'].includes(act2.state), JSON.stringify(act2));
    assert.deepEqual([by(out2, 'list').gmail, by(out2, 'list').uploads], [0, 2]);
    assert.equal(by(out2, 'genStatus').active, null);
    assert.deepEqual(w2.scan('GMAILSECRET-'), []);
  });

  test('B7 · a repeated activation with batches is a verified no-op (no write)', () => {
    const { w, a, src } = downgraded('b7');
    w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 5 }]);
    const gen0 = w.docs()['.aqua-uko.json'].gen;
    const again = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 3 }])[0];
    assert.equal(again.state, 'already-active');
    assert.equal(w.docs()['.aqua-uko.json'].gen, gen0);
  });
});
