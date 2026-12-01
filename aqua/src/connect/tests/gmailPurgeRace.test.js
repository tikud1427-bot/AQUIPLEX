/**
 * Gmail Phase 4J (2026-11-30) — an account purge completing WHILE an extraction activation or
 * rollback awaits the mirror (account purge takes no owner lock). Before 4J, the resumed operation's
 * saveUKO — or its undo — put the purged owner's objects back into the live store and the mirror.
 * Deterministic: a test hook runs the real purgeOwnerData to completion at the operation's mirror
 * wait ('rollbackPersist' | 'betweenBatches' | 'storeMirror'), or right before the post-commit scrub
 * renames a rewritten local copy. Synthetic MOCK Gmail only; live Mongo via ERASURE_LIVE_MONGO_BASE.
 *
 * After every case, for the purged owner (al): no object in the live store; no segment file of al;
 * the al-only marker (a probe in al's records) nowhere on disk — store, .bak, recovery copy, temp
 * files — nor in any mirror body, preserved copy or reassembled part set; no journal record; the
 * same on a FRESH disk. The other owner (bo) and its upload are byte-identical.
 *
 *   J1  store-path activation, purge during the rollback-record persistence
 *   J2  store-path activation, purge during the store's mirror confirmation (the undo path)
 *   J3  store-path activation, purge between apply batches
 *   J4  store-path rollback, purge during the stash persistence
 *   J5  store-path rollback, purge during the store's mirror confirmation (the undo path)
 *   J6  resident activation, purge during the store's mirror confirmation; and between batches
 *   J7  resident rollback, purge during the store's mirror confirmation
 *   J8  post-commit scrub, purge right before a rewritten local copy is renamed
 *   J9  repeated: after the race, activation / rollback / purge again stay safe
 *   J10 activation (store path, and resident: J10r), purge after verification, before the commit
 *   J11 store-path rollback, purge after verification, before the commit
 *   J12 store-path rollback, purge between its swap batches (before the final save)
 *   J13 store-path activation, purge between the rollback-record sealing batches
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const AT = '2026-11-30T10:00:00.000Z', AT2 = '2026-11-30T11:00:00.000Z';
const AL = 'ZQALONLY';   // exists only in al's records (the downgraded probe)
const UKO = '.aqua-uko.json';

function raced(tag, { store = true, n = 10 } = {}) {
  const w = world(tag, store ? { rollback: true, chunkBytes: 200_000 } : { sidecar: true, chunkBytes: 200_000 });
  const a = w.disk();
  const s = w.host(a, [{ op: 'seedGmail', user: 'al', n, links: 3, words: 300 }, { op: 'seedGmail', user: 'bo', n: 4 }, { op: 'seedUpload', user: 'bo', n: 1 }, { op: 'flush' },
    { op: 'downgradeGmail', user: 'al', prevMarker: AL }, { op: 'downgradeGmail', user: 'bo' }, { op: 'plantLocal' }]);
  const src = s[0].sourceId, boSrc = s[1].sourceId;
  plantMirrorCopy(w);
  const bo = w.host(a, [{ op: 'fingerprint', user: 'bo' }, { op: 'list', user: 'bo' }]);
  assert.ok(w.scan(AL).length >= 2, 'precondition: al\'s records are in the live doc and a preserved copy');
  return { w, a, src, boSrc, bo0: bo[0], boGmail: bo[1].gmail };
}
function plantMirrorCopy(w) {
  const docs = w.docs();
  const live = docs[UKO];
  const body = live.chunked ? Object.values(docs).filter(d => d.part && d.of === (live.partsOf ?? UKO) && d.gen === live.gen).sort((x, y) => x.i - y.i).map(d => d.json).join('') : live.json;
  const id = `conflict/${UKO}/local-old`, gen = 2, step = Math.ceil(body.length / 3);
  docs[id] = { _id: id, conflict: true, localRecovery: true, of: UKO, gen, chunked: true, parts: 3, partsOf: id, bytes: body.length, json: null, preservedAt: Date.now() };
  for (let i = 0; i < 3; i++) docs[`${id}::part${gen}:${i}`] = { _id: `${id}::part${gen}:${i}`, part: true, of: id, i, gen, json: body.slice(i * step, (i + 1) * step) };
  w.writeDocs(docs);
}
/** Nothing of al anywhere (this disk, and the mirror); bo unchanged. */
function assertPurged(w, disk, { src, bo0, boGmail, label }) {
  const out = w.host(disk, [{ op: 'list', user: 'al' }, { op: 'segmentOwners' }, { op: 'diskScan', markers: [AL] }, { op: 'genStatus', user: 'al', sourceId: src },
    { op: 'fingerprint', user: 'bo' }, { op: 'list', user: 'bo' }]);
  const [al, segs, disk1, st, bo, boList] = out;
  assert.equal(al.gmail, 0, `${label}: no object of the purged owner in the live store`);
  assert.ok(!Object.keys(segs.owners).some(k => k.startsWith('user:al')), `${label}: no segment of the purged owner: ${JSON.stringify(segs.owners)}`);
  assert.deepEqual(disk1.hits[AL], [], `${label}: purged records on disk: ${JSON.stringify(disk1.hits[AL])}`);
  assert.deepEqual(w.scan(AL), [], `${label}: purged records in the mirror (live, preserved copies, parts)`);
  assert.deepEqual([st.active, st.pending, st.scrubPending], [null, null, null], `${label}: no journal record of the purged source`);
  assert.equal(bo.records, bo0.records, `${label}: the other owner's records unchanged`);
  assert.equal(bo.uploads, bo0.uploads, `${label}: the other owner's uploads unchanged`);
  assert.equal(boList.gmail, boGmail);
}
/** The racing host's own ops after the operation: in-memory store + every local file (no reload, no filter). */
const after = w => [{ op: 'lastPurge' }, { op: 'list', user: 'al' }, { op: 'segmentOwners' }, { op: 'diskScan', markers: [ownerMark(w), segMark(w)] }];
/** A purged owner's objects in raw store JSON (live doc, copies, .bak, temp files): its key followed by an object. */
const ownerMark = w => `${JSON.stringify(w.ownerKey('al'))}:{"ext_`;
/** A raw or rollback SEGMENT file of the purged owner (its header): encrypted, but erased content all the same. */
const segMark = w => `"owner":${JSON.stringify(w.ownerKey('al'))},"sourceTag"`;
function noResurrection(w, o, label) {
  assert.equal(by(o, 'list').gmail, 0, `${label}: no purged object back in the live store (in the racing process)`);
  const hits = by(o, 'diskScan').hits[ownerMark(w)];
  assert.deepEqual(hits, [], `${label}: no purged object in any local file: ${JSON.stringify(hits)}`);
  assert.deepEqual(w.scan(ownerMark(w)), [], `${label}: no purged object in any mirror body (live, copies, parts)`);
  assert.ok(!Object.keys(by(o, 'segmentOwners').owners).includes(w.ownerKey('al')), `${label}: no segment of the purged owner on disk (racing process): ${JSON.stringify(by(o, 'segmentOwners').owners)}`);
  assert.deepEqual(by(o, 'diskScan').hits[segMark(w)], [], `${label}: no segment file of the purged owner`);
  assert.deepEqual(w.scan(segMark(w)), [], `${label}: no segment of the purged owner in the mirror`);
}
function check(o, op) {
  const r = by(o, op);
  assert.equal(r.state, 'refused', `${op} stops: ${JSON.stringify(r).slice(0, 400)}`);
  assert.equal(r.code, 'SOURCE_ERASED');
  const p = by(o, 'lastPurge');
  assert.equal(p.ran, true, 'the purge ran mid-operation');
  assert.equal(p.complete, true, `the purge completed (nothing re-mirrored behind it): ${JSON.stringify(p.errors)}`);
}

describe('Gmail account purge vs activation and rollback (Phase 4J)', () => {
  for (const [id, label, store] of [['J1', 'rollbackPersist', true], ['J2', 'storeMirror', true], ['J3', 'betweenBatches', true], ['J10', 'beforeCommit', true], ['J10r', 'beforeCommit', false], ['J13', 'persistBatch', true]]) {
    test(`${id} · ${store ? 'store-path' : 'resident'} activation; the purge completes at '${label}'; nothing of the owner comes back`, () => {
      const ctx = raced(`j-${id.toLowerCase()}`, { store });
      const { w, a, src } = ctx;
      const o = w.host(a, [{ op: 'purgeAt', label, user: 'al' }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 3 }, ...after(w)]);
      check(o, 'activate');
      noResurrection(w, o, id);
      assertPurged(w, a, { ...ctx, label: id });
      assertPurged(w, w.disk(), { ...ctx, label: `${id} fresh disk` });
    });
  }

  for (const [id, label] of [['J4', 'rollbackPersist'], ['J5', 'storeMirror'], ['J11', 'beforeCommit'], ['J12', 'betweenBatches']]) {
    test(`${id} · store-path rollback; the purge completes at '${label}'; nothing of the owner comes back`, () => {
      const ctx = raced(`j-${id.toLowerCase()}`);
      const { w, a, src } = ctx;
      const act = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }]);
      assert.equal(act[0].state, 'active');
      const o = w.host(a, [{ op: 'purgeAt', label, user: 'al' }, { op: 'rollback', user: 'al', sourceId: src }, ...after(w)]);
      check(o, 'rollback');
      noResurrection(w, o, id);
      assertPurged(w, a, { ...ctx, label: id });
      assertPurged(w, w.disk(), { ...ctx, label: `${id} fresh disk` });
    });
  }

  for (const label of ['storeMirror', 'betweenBatches']) {
    test(`J6 · resident activation (rollback store off); the purge completes at '${label}'`, () => {
      const ctx = raced(`j6-${label.toLowerCase()}`, { store: false });
      const { w, a, src } = ctx;
      const o = w.host(a, [{ op: 'purgeAt', label, user: 'al' }, { op: 'activate', user: 'al', sourceId: src, at: AT, batchSize: 3 }, ...after(w)]);
      check(o, 'activate');
      noResurrection(w, o, `J6 ${label}`);
      assertPurged(w, a, { ...ctx, label: `J6 ${label}` });
      assertPurged(w, w.disk(), { ...ctx, label: `J6 ${label} fresh disk` });
    });
  }

  test('J7 · resident rollback (rollback store off); the purge completes at the store\'s mirror confirmation', () => {
    const ctx = raced('j7', { store: false });
    const { w, a, src } = ctx;
    const act = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }]);
    assert.equal(act[0].state, 'active');
    const o = w.host(a, [{ op: 'purgeAt', label: 'storeMirror', user: 'al' }, { op: 'rollback', user: 'al', sourceId: src }, ...after(w)]);
    check(o, 'rollback');
    noResurrection(w, o, 'J7');
    assertPurged(w, a, { ...ctx, label: 'J7' });
    assertPurged(w, w.disk(), { ...ctx, label: 'J7 fresh disk' });
  });

  test('J8 · post-commit scrub; the purge completes right before a rewritten local copy is renamed', () => {
    const ctx = raced('j8');
    const { w, a, src } = ctx;
    const o = w.host(a, [{ op: 'purgeAtScrubRename', user: 'al' }, { op: 'activate', user: 'al', sourceId: src, at: AT }, ...after(w)]);
    noResurrection(w, o, 'J8');
    const act = by(o, 'activate');
    assert.equal(act.state, 'active', 'the activation itself had committed before the purge');
    assert.equal(act.scrub.ok, false);
    assert.equal(act.scrub.skipped, 'erased', JSON.stringify(act.scrub));
    assert.equal(by(o, 'lastPurge').complete, true, JSON.stringify(by(o, 'lastPurge').errors));
    assertPurged(w, a, { ...ctx, label: 'J8' });
    assertPurged(w, w.disk(), { ...ctx, label: 'J8 fresh disk' });
  });

  test('J9 · repeated purge / activation / rollback after the race stay safe; the other owner still works', () => {
    const ctx = raced('j9');
    const { w, a, src, boSrc } = ctx;
    const o = w.host(a, [{ op: 'purgeAt', label: 'storeMirror', user: 'al' }, { op: 'activate', user: 'al', sourceId: src, at: AT }, ...after(w)]);
    check(o, 'activate');
    noResurrection(w, o, 'J9');
    const again = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT2 }, { op: 'rollback', user: 'al', sourceId: src }, { op: 'purgeAccount', user: 'al' }, { op: 'checkGen' }]);
    assert.equal(again[0].code, 'SOURCE_ERASED', JSON.stringify(again[0]).slice(0, 300));
    assert.ok(['nothing-to-roll-back', 'refused'].includes(again[1].state), JSON.stringify(again[1]).slice(0, 300));
    assert.equal(again[2].ukoErasure?.complete, true, 'a second purge completes');
    assertPurged(w, a, { ...ctx, label: 'J9' });
    // the other owner is unaffected and still activates normally
    const b = w.host(a, [{ op: 'activate', user: 'bo', sourceId: boSrc, at: AT }]);
    assert.equal(b[0].state, 'active', JSON.stringify(b[0]).slice(0, 300));
    assertPurged(w, w.disk(), { ...ctx, bo0: { ...ctx.bo0, records: w.host(a, [{ op: 'fingerprint', user: 'bo' }])[0].records }, label: 'J9 fresh disk' });
  });
});
