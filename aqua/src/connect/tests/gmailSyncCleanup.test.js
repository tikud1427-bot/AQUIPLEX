/**
 * Gmail Phase 4K (2026-11-30) — persistent cleanup after ordinary sync updates
 * (connect/gmail/emailGenerations.js syncScrubLocked; the rollback store must be on — off by default).
 * Synthetic MOCK Gmail only; live Mongo via ERASURE_LIVE_MONGO_BASE.
 *
 * A sync that sees a changed message stores the new version under a NEW object id and removes the
 * old one from the live store — but the old version lives on in copies: the process's boot-time
 * .bak, a stale recovery copy and temp files, the mirror's preserved copies and their parts. The
 * marker OLD exists only in the old versions of the replaced messages (probeRecords). Every world
 * is chunked (20 kB parts) and has a chunked preserved copy in the mirror.
 *
 * After a successful cleanup: nothing pending; the live-only privacy scan clean; OLD nowhere on this
 * disk (store, .bak, recovery copy, temp files), on a FRESH disk, in any mirror body, preserved copy
 * or part set; no orphaned parts; everything that is not the source's (other owner, the owner's
 * other Gmail source, uploads, caches) byte-identical in every copy.
 *
 *   K0  default off: nothing scheduled; a pure add schedules nothing either
 *   K1  one replacement (also checked inside the cleaning process, before any reload)
 *   K2  many replacements in one sync — new content; K2r: label changes
 *   K3  several syncs before the debounce fires: coalesced into one cleanup
 *   K4  restart while pending (same disk; and a FRESH disk)
 *   K5  the mirror unconfirmed before the cleanup: pending, retried, completed at the next check
 *   K6  the mirror down during the cleanup (fake mirror): pending, completed at the next check
 *   K7  a local copy cannot be rewritten: named, pending, completed at the next check
 *   K8  killed during the cleanup (three points; and restarted on a FRESH disk)
 *   K9  repeated: a second round of replacements, and a cleanup with nothing pending
 *   K10 source deleted while the cleanup is pending
 *   K11 account purge while the cleanup is pending; another owner untouched
 *   K12 rollback references stay valid; rollback works after the cleanup
 *   K5b the same failure cleared in the running process: the scheduled retry completes it
 *   K14 a superseded object appearing in a copy after the rewrite is caught by the live-only scan
 *   K13 property: the streaming removal cuts exactly the superseded entries (3,000 random documents)
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const AT = '2026-11-30T10:00:00.000Z';
const OLD = 'ZQOLDVER', OLD2 = 'ZQOLDTWO';
const UKO = '.aqua-uko.json';
const COPY = `conflict/${UKO}/local-sync-old`;

/** The setup ops (one host: the mock mailbox lives in the process that seeded it). */
function setupOps({ n = 8, probe = 2, debounce = 50, pre = [] } = {}) {
  return [
    { op: 'seedGmail', user: 'al', n, links: 2, words: 200 }, { op: 'seedGmail', user: 'al', as: 'al2', n: 3 },
    { op: 'seedGmail', user: 'bo', n: 3 }, { op: 'seedUpload', user: 'al', n: 1 }, { op: 'seedUpload', user: 'bo', n: 1 }, { op: 'flush' },
    ...pre,
    { op: 'probeRecords', user: 'al', n: probe, marker: OLD },
    { op: 'snapshotBak' }, { op: 'plantLocal' }, { op: 'preserveLiveCopy' },
    { op: 'keepHash', user: 'al' },
    { op: 'fingerprint', user: 'bo' }, { op: 'fingerprint', user: 'al' }, { op: 'sourceFingerprint', user: 'al', as: 'al2' },
    { op: 'diskScan', markers: [OLD] }, { op: 'mirrorScan', markers: [OLD] },
    { op: 'syncScrubDebounce', ms: debounce },
  ];
}
function base(o) {
  const p = by(o, 'probeRecords');
  const seeds = o.filter(x => x.op === 'seedGmail');
  assert.ok(by(o, 'diskScan').hits[OLD].length >= 3, 'precondition: the old versions are in the store and its local copies');
  assert.ok(by(o, 'mirrorScan').hits[OLD].length >= 2, `precondition: and in the mirror (live parts, the preserved copy): ${JSON.stringify(by(o, 'mirrorScan').hits)}`);
  return { src: p.sourceId, prefix: p.prefix, probed: p.externalIds, src2: seeds[1].sourceId, keep0: by(o, 'keepHash'),
    bo0: o.filter(x => x.op === 'fingerprint')[0], alUploads0: o.filter(x => x.op === 'fingerprint')[1].uploads, al20: by(o, 'sourceFingerprint') };
}
/** Every mirror part belongs to a live doc or copy at that doc's current generation. */
function orphanParts(w) {
  const docs = Object.values(w.docs());
  const heads = new Map(docs.filter(d => !d.part).map(d => [d.partsOf ?? d._id, d]));
  return docs.filter(d => d.part && !(heads.get(d.of)?.chunked && heads.get(d.of).gen === d.gen)).map(d => d._id);
}
/** After a completed cleanup, on this disk: nothing pending, scans clean, markers nowhere, the rest identical. */
// restarted: a new process retakes the .bak at its first write (atomicStore.backupOnce) — that copy is then
// the current store, not the one the setup made, so only its cleanliness is compared, not its identity
function assertClean(w, disk, c, { markers = [OLD], label = '', fresh = false, restarted = false } = {}) {
  const out = w.host(disk, [{ op: 'genStatus', user: 'al', sourceId: c.src }, { op: 'syncPrivacy', user: 'al', sourceId: c.src }, { op: 'diskScan', markers },
    { op: 'copyStale', user: 'al', sourceId: c.src, name: `${UKO}.bak` }, { op: 'copyStale', user: 'al', sourceId: c.src, name: `${UKO}.local-recovery-old` },
    { op: 'fingerprint', user: 'bo' }, { op: 'fingerprint', user: 'al' }, { op: 'sourceFingerprint', user: 'al', sourceId: c.src2 }, { op: 'keepHash', user: 'al', sourceId: c.src }]);
  const st = by(out, 'genStatus'), scan = by(out, 'syncPrivacy'), dsk = by(out, 'diskScan');
  assert.equal(st.syncScrubPending, null, `${label}: nothing pending: ${JSON.stringify(st.syncScrubPending)}`);
  assert.equal(scan.ok, true, `${label}: live-only scan: ${JSON.stringify(scan.problems)}`);
  for (const m of markers) {
    assert.deepEqual(dsk.hits[m], [], `${label}: ${m} on disk: ${JSON.stringify(dsk.hits[m])}`);
    assert.deepEqual(w.scan(m), [], `${label}: ${m} in the mirror (live, copies, part sets)`);
  }
  for (const s of out.filter(x => x.op === 'copyStale')) if (s.exists) assert.equal(s.stale, 0, `${label}: superseded objects in a local copy`);
  assert.deepEqual(orphanParts(w), [], `${label}: obsolete chunks left in the mirror`);
  const [bo, al] = out.filter(x => x.op === 'fingerprint');
  assert.equal(bo.records, c.bo0.records, `${label}: the other owner's records`);
  assert.equal(bo.uploads, c.bo0.uploads, `${label}: the other owner's uploads`);
  assert.equal(al.uploads, c.alUploads0, `${label}: the owner's uploads`);
  assert.equal(by(out, 'sourceFingerprint').records, c.al20.records, `${label}: the owner's other Gmail source`);
  const keep = by(out, 'keepHash');
  assert.equal(keep[COPY], c.keep0[COPY], `${label}: the preserved copy outside the source is byte-identical`);
  if (!fresh) for (const n of [`${UKO}.local-recovery-old`, ...(restarted ? [] : [`${UKO}.bak`])]) assert.equal(keep[n], c.keep0[n], `${label}: ${n} outside the source is byte-identical`);
  return out;
}

describe('Gmail persistent cleanup after ordinary sync updates (Phase 4K)', () => {
  test('K0 · default off: nothing scheduled; with it on, a pure add schedules nothing', () => {
    const w = world('k0', { sidecar: true, chunkBytes: 20_000 });
    const o = w.host(w.disk(), [...setupOps(), { op: 'replaceMessages', user: 'al' }, { op: 'genStatus', user: 'al' }, { op: 'syncScrubStats' }]);
    assert.equal(by(o, 'replaceMessages').counts.updated, 2);
    assert.equal(by(o, 'genStatus').syncScrubPending, null);
    assert.equal(by(o, 'syncScrubStats').noted, 0);
    const w2 = world('k0b', { rollback: true, chunkBytes: 20_000 });
    const o2 = w2.host(w2.disk(), [...setupOps(), { op: 'replaceMessages', user: 'al', externalIds: ['msg:18c0000000000099'] }, { op: 'genStatus', user: 'al' }, { op: 'syncScrubStats' }]);
    assert.deepEqual([by(o2, 'replaceMessages').counts.created, by(o2, 'replaceMessages').counts.updated], [1, 0]);
    assert.equal(by(o2, 'genStatus').syncScrubPending, null);
    assert.equal(by(o2, 'syncScrubStats').noted, 0, 'only a sync that supersedes a version schedules a cleanup');
  });

  test('K1 · one replacement: every copy cleaned (checked in the cleaning process and after reload)', () => {
    const w = world('k1', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps({ probe: 1 }), { op: 'replaceMessages', user: 'al' }, { op: 'genStatus', user: 'al' }, { op: 'awaitSyncScrubs' },
      { op: 'genStatus', user: 'al' }, { op: 'syncPrivacy', user: 'al' }, { op: 'diskScan', markers: [OLD] }]);
    const c = base(o);
    assert.equal(by(o, 'replaceMessages').counts.updated, 1);
    const [st1, st2] = o.filter(x => x.op === 'genStatus');
    assert.equal(st1.syncScrubPending?.superseded, 1, 'recorded durably in the sync');
    assert.equal(st2.syncScrubPending, null);
    assert.equal(st2.history.at(-1).outcome, 'clean');
    assert.ok(st2.history.at(-1).versionsRemoved >= 3, `the old version removed from the copies: ${JSON.stringify(st2.history.at(-1))}`);
    assert.equal(by(o, 'syncPrivacy').ok, true, JSON.stringify(by(o, 'syncPrivacy').problems));
    assert.deepEqual(o.filter(x => x.op === 'diskScan')[1].hits[OLD], [], 'in-process: no old version in any local file');
    assertClean(w, a, c, { label: 'K1' });
    assertClean(w, w.disk(), c, { label: 'K1 fresh disk', fresh: true });
  });

  for (const mode of ['content', 'relabel']) {
    test(`K2${mode === 'relabel' ? 'r' : ''} · many replacements in one sync (${mode})`, () => {
      const w = world(`k2${mode[0]}`, { rollback: true, chunkBytes: 20_000 });
      const a = w.disk();
      const o = w.host(a, [...setupOps({ probe: 6 }), { op: 'replaceMessages', user: 'al', mode }, { op: 'awaitSyncScrubs' }, { op: 'genStatus', user: 'al' }]);
      const c = base(o);
      assert.equal(by(o, 'replaceMessages').counts.updated, 6, JSON.stringify(by(o, 'replaceMessages').counts));
      const h = by(o, 'genStatus').history.at(-1);
      assert.deepEqual([h.outcome, h.superseded], ['clean', 6]);
      assert.equal(by(o, 'awaitSyncScrubs').stats.runs, 1, 'one cleanup for the whole sync');
      assertClean(w, a, c, { label: `K2 ${mode}` });
    });
  }

  test('K3 · several syncs within the debounce: coalesced into one cleanup', () => {
    const w = world('k3', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps({ probe: 3, debounce: 3000 }), { op: 'replaceMessages', user: 'al' }, { op: 'replaceMessages', user: 'al', mode: 'relabel' },
      { op: 'replaceMessages', user: 'al', tag: 'third' }, { op: 'genStatus', user: 'al' }, { op: 'awaitSyncScrubs' }, { op: 'genStatus', user: 'al' }]);
    const c = base(o);
    for (const r of o.filter(x => x.op === 'replaceMessages')) assert.equal(r.counts.updated, 3, JSON.stringify(r.counts));
    const [pend, done] = o.filter(x => x.op === 'genStatus');
    assert.equal(pend.syncScrubPending.superseded, 9, 'coalesced: every superseded version accumulated in one record');
    const st = by(o, 'awaitSyncScrubs').stats;
    assert.deepEqual([st.noted, st.scheduled, st.coalesced, st.runs], [3, 1, 2, 1], JSON.stringify(st));
    assert.equal(done.history.filter(x => x.op === 'syncScrub').length, 1);
    assertClean(w, a, c, { label: 'K3' });
  });

  for (const fresh of [false, true]) {
    test(`K4 · restart while the cleanup is pending${fresh ? ' (FRESH disk)' : ''}: resumed by the check`, () => {
      const w = world(`k4${fresh ? 'f' : 's'}`, { rollback: true, chunkBytes: 20_000 });
      const a = w.disk();
      const o = w.host(a, [...setupOps({ debounce: 600_000 }), { op: 'replaceMessages', user: 'al' }, { op: 'genStatus', user: 'al' }]);
      const c = base(o);
      assert.ok(by(o, 'genStatus').syncScrubPending, 'pending when the process ends');
      const disk = fresh ? w.disk() : a;
      const r = w.host(disk, [{ op: 'genStatus', user: 'al', sourceId: c.src }, { op: 'checkGen' }]);
      assert.equal(r[0].syncScrubPending?.superseded, 2, 'the durable record survived the restart');
      const res = r[1].results.find(x => x.action?.startsWith('sync'));
      assert.equal(res?.action, 'sync-scrubbed', JSON.stringify(r[1].results).slice(0, 500));
      assertClean(w, disk, c, { label: 'K4', fresh, restarted: true });
    });
  }

  test('K5 · the mirror not confirmed before the cleanup: nothing rewritten, pending, completed at the next check', () => {
    const w = world('k5', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps(), { op: 'failpoint', name: 'syncStoreMirror' }, { op: 'replaceMessages', user: 'al' }, { op: 'waitSyncRuns', n: 1 },
      { op: 'genStatus', user: 'al' }, { op: 'diskScan', markers: [OLD] }]);
    const c = base(o);
    const p = by(o, 'genStatus').syncScrubPending;
    assert.ok(p && p.attempts >= 1 && /^MIRROR_NOT_CONFIRMED/.test(p.lastProblem), JSON.stringify(p));
    assert.ok(o.filter(x => x.op === 'diskScan')[1].hits[OLD].includes(`${UKO}.bak`), 'no copy touched before the store is confirmed');
    const r = w.host(a, [{ op: 'checkGen' }]);
    assert.equal(r[0].results.find(x => x.action?.startsWith('sync'))?.action, 'sync-scrubbed', JSON.stringify(r[0].results).slice(0, 500));
    assertClean(w, a, c, { label: 'K5', restarted: true });
  });

  test('K5b · a failed cleanup is retried in the running process once the failure clears', () => {
    const w = world('k5b', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps(), { op: 'failpoint', name: 'syncStoreMirror' }, { op: 'replaceMessages', user: 'al' }, { op: 'waitSyncRuns', n: 1 },
      { op: 'failpoint', name: 'syncStoreMirror', action: '' }, { op: 'waitSyncRuns', n: 2 }, { op: 'awaitSyncScrubs' }, { op: 'genStatus', user: 'al' }]);
    const c = base(o);
    const st = by(o, 'genStatus');
    assert.equal(st.syncScrubPending, null, JSON.stringify(st.syncScrubPending));
    const outcomes = st.history.filter(x => x.op === 'syncScrub').map(x => x.outcome);
    assert.ok(outcomes.length >= 2 && outcomes.at(-1) === 'clean' && outcomes.slice(0, -1).every(x => x === 'incomplete'), JSON.stringify(outcomes));
    assertClean(w, a, c, { label: 'K5b' });
  });

  test('K14 · a superseded object appearing in a copy after the rewrite: the live-only scan keeps the cleanup pending', () => {
    const w = world('k14', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps(), { op: 'failpoint', name: 'afterSyncScrubCopies', action: 'plantStale', user: 'al' }, { op: 'replaceMessages', user: 'al' },
      { op: 'waitSyncRuns', n: 1 }, { op: 'genStatus', user: 'al' }]);
    const c = base(o);
    const p = by(o, 'genStatus').syncScrubPending;
    assert.ok(p && /superseded \(non-live\)/.test(p.lastProblem), `caught by the scan: ${JSON.stringify(p)}`);
    const r = w.host(a, [{ op: 'checkGen' }]);
    assert.equal(r[0].results.find(x => x.action?.startsWith('sync'))?.action, 'sync-scrubbed', JSON.stringify(r[0].results).slice(0, 500));
    assertClean(w, a, c, { label: 'K14', restarted: true });
    assert.equal(w.host(a, [{ op: 'copyStale', user: 'al', sourceId: c.src, name: '.aqua-uko.json.local-late' }])[0].stale, 0, 'the late copy cleaned too');
  });

  test('K6 · the mirror down during the cleanup: reported, pending, completed at the next check', t => {
    const w = world('k6', { rollback: true, chunkBytes: 20_000 });
    if (w.live) { t.skip('the fake mirror is taken down in-process'); return; }
    const a = w.disk();
    const o = w.host(a, [...setupOps(), { op: 'scrubFailpoint', name: 'afterLocalScrub', action: 'mirrorDown' }, { op: 'genWait', ms: 300 },
      { op: 'replaceMessages', user: 'al' }, { op: 'waitSyncRuns', n: 1 }, { op: 'genStatus', user: 'al' }]);
    const c = base(o);
    const p = by(o, 'genStatus').syncScrubPending;
    assert.ok(p && p.attempts >= 1 && p.lastProblem, `incomplete is explicit: ${JSON.stringify(p)}`);
    const r = w.host(a, [{ op: 'checkGen' }]);
    assert.equal(r[0].results.find(x => x.action?.startsWith('sync'))?.action, 'sync-scrubbed', JSON.stringify(r[0].results).slice(0, 500));
    assertClean(w, a, c, { label: 'K6', restarted: true });
  });

  test('K7 · a local copy cannot be rewritten: named, pending, completed at the next check', () => {
    const w = world('k7', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps(), { op: 'scrubFailpoint', name: 'localWrite' }, { op: 'replaceMessages', user: 'al' }, { op: 'waitSyncRuns', n: 1 }, { op: 'genStatus', user: 'al' }]);
    const c = base(o);
    const p = by(o, 'genStatus').syncScrubPending;
    assert.ok(p && p.attempts >= 1 && /aqua-uko\.json/.test(p.lastProblem), `the copy is named: ${JSON.stringify(p)}`);
    const r = w.host(a, [{ op: 'checkGen' }]);
    assert.equal(r[0].results.find(x => x.action?.startsWith('sync'))?.action, 'sync-scrubbed', JSON.stringify(r[0].results).slice(0, 500));
    assertClean(w, a, c, { label: 'K7', restarted: true });
  });

  for (const [kind, point, fresh] of [['scrub', 'afterLocalScrub', false], ['scrub', 'afterMirrorScrub', false], ['gen', 'afterSyncScrubCopies', false], ['scrub', 'afterLocalScrub', true]]) {
    test(`K8 · killed at ${point}${fresh ? ', restarted on a FRESH disk' : ''}: completed at restart`, () => {
      const w = world(`k8-${point.toLowerCase()}-${fresh ? 'f' : 's'}`, { rollback: true, chunkBytes: 20_000 });
      const a = w.disk();
      const fp = kind === 'scrub' ? { op: 'scrubFailpoint', name: point, action: 'exit' } : { op: 'failpoint', name: point, action: 'exit' };
      const s = w.host(a, [...setupOps()]);
      const c = base(s);
      // the crash run: its own setup (a mailbox lives in one process), replacing the same messages
      w.host(a, [{ op: 'seedGmail', user: 'cy', n: 4, links: 1 }, { op: 'probeRecords', user: 'cy', n: 2, marker: OLD2 }, { op: 'snapshotBak' }, { op: 'syncScrubDebounce', ms: 50 }, fp,
        { op: 'replaceMessages', user: 'cy' }, { op: 'awaitSyncScrubs' }], { allowErrors: true });
      assert.equal(w.lastStatus, 86, `died during the cleanup: ${w.lastStderr.slice(-600)}`);
      const disk = fresh ? w.disk() : a;
      const r = w.host(disk, [{ op: 'checkGen' }]);
      assert.equal(r[0].results.find(x => x.action?.startsWith('sync'))?.action, 'sync-scrubbed', JSON.stringify(r[0].results).slice(0, 500));
      const cy = w.host(disk, [{ op: 'diskScan', markers: [OLD2] }]);
      assert.deepEqual(cy[0].hits[OLD2], [], 'the crashed cleanup completed on this disk');
      assert.deepEqual(w.scan(OLD2), [], 'and in the mirror');
      assert.deepEqual(orphanParts(w), []);
      // al's own superseded versions were never part of that cleanup (al's source had nothing superseded)
      void c;
    });
  }

  test('K9 · repeated: a second round of replacements; a cleanup with nothing pending is a no-op', () => {
    const w = world('k9', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps(), { op: 'replaceMessages', user: 'al' }, { op: 'awaitSyncScrubs' }, { op: 'runSyncScrub', user: 'al' },
      { op: 'probeRecords', user: 'al', n: 4, marker: OLD2 }, { op: 'snapshotBak' }, { op: 'plantLocal' }, { op: 'preserveLiveCopy' },
      { op: 'keepHash', user: 'al' }, { op: 'replaceMessages', user: 'al', mode: 'relabel' }, { op: 'awaitSyncScrubs' }, { op: 'genStatus', user: 'al' }]);
    const c = base(o);
    assert.equal(by(o, 'runSyncScrub').nothing, true, 'nothing pending: nothing run');
    c.keep0 = o.filter(x => x.op === 'keepHash')[1];
    assert.equal(by(o, 'genStatus').history.filter(x => x.op === 'syncScrub' && x.outcome === 'clean').length, 2);
    assertClean(w, a, c, { markers: [OLD, OLD2], label: 'K9' });
  });

  test('K10 · source deleted while the cleanup is pending: everything of the source goes; the record is pruned', () => {
    const w = world('k10', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps({ debounce: 600_000 }), { op: 'replaceMessages', user: 'al' }]);
    const c = base(o);
    const d = w.host(a, [{ op: 'deleteSource', user: 'al', sourceId: c.src }, { op: 'checkGen' }, { op: 'genStatus', user: 'al', sourceId: c.src }, { op: 'diskScan', markers: [OLD] },
      { op: 'fingerprint', user: 'bo' }, { op: 'sourceFingerprint', user: 'al', sourceId: c.src2 }, { op: 'fingerprint', user: 'al' }]);
    assert.equal(by(d, 'deleteSource').complete, true, JSON.stringify(by(d, 'deleteSource')).slice(0, 400));
    assert.equal(by(d, 'genStatus').syncScrubPending, null, 'pruned');
    assert.deepEqual(by(d, 'diskScan').hits[OLD], []);
    assert.deepEqual(w.scan(OLD), []);
    assert.equal(by(d, 'fingerprint').records, c.bo0.records);
    assert.equal(by(d, 'sourceFingerprint').records, c.al20.records, 'the owner\'s other source unchanged');
    assert.equal(d.filter(x => x.op === 'fingerprint')[1].uploads, c.alUploads0);
  });

  test('K11 · account purge while the cleanup is pending: the owner goes everywhere; another owner untouched', () => {
    const w = world('k11', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps({ debounce: 600_000 }), { op: 'replaceMessages', user: 'al' }]);
    const c = base(o);
    const p = w.host(a, [{ op: 'purgeAccount', user: 'al' }, { op: 'checkGen' }, { op: 'genStatus', user: 'al', sourceId: c.src }, { op: 'diskScan', markers: [OLD] },
      { op: 'fingerprint', user: 'bo' }, { op: 'list', user: 'al' }]);
    assert.equal(by(p, 'purgeAccount').ukoErasure?.complete, true, JSON.stringify(by(p, 'purgeAccount')).slice(0, 400));
    assert.equal(by(p, 'genStatus').syncScrubPending, null);
    assert.deepEqual(by(p, 'diskScan').hits[OLD], []);
    assert.deepEqual(w.scan(OLD), []);
    assert.equal(by(p, 'list').gmail, 0);
    assert.equal(by(p, 'fingerprint').records, c.bo0.records);
    assert.equal(by(p, 'fingerprint').uploads, c.bo0.uploads);
  });

  test('K13 · property: the streaming removal cuts exactly the superseded entries, any chunking', () => {
    const w = world('k13', { rollback: true });
    const r = w.host(w.disk(), [{ op: 'propDrop', cases: 3000 }])[0];
    assert.equal(r.bad, 0, JSON.stringify(r));
    assert.ok(r.dropped > 1000 && r.firstDropped > 100 && r.onlyDropped > 10, `every shape exercised: ${JSON.stringify(r)}`);
  });

  test('K12 · rollback references stay valid; rollback after the cleanup works and brings no old version back', () => {
    const w = world('k12', { rollback: true, chunkBytes: 20_000 });
    const a = w.disk();
    const o = w.host(a, [...setupOps({ pre: [{ op: 'downgradeGmail', user: 'al' }, { op: 'activate', user: 'al', at: AT }] }),
      { op: 'replaceMessages', user: 'al' }, { op: 'awaitSyncScrubs' }, { op: 'prevCheck', user: 'al', marker: OLD }]);
    const c = base(o);
    assert.equal(by(o, 'activate').state, 'active', JSON.stringify(by(o, 'activate')).slice(0, 300));
    const pc = by(o, 'prevCheck');
    assert.deepEqual(pc.failures, {}, `every rollback reference loads: ${JSON.stringify(pc)}`);
    assert.equal(pc.loaded, pc.refs);
    assert.ok(pc.refs > 0);
    assertClean(w, a, c, { label: 'K12' });
    const r = w.host(a, [{ op: 'rollback', user: 'al', sourceId: c.src }, { op: 'diskScan', markers: [OLD] }]);
    assert.equal(r[0].state, 'rolled-back', JSON.stringify(r[0]).slice(0, 300));
    assert.deepEqual(r[1].hits[OLD], []);
    assert.deepEqual(w.scan(OLD), []);
  });
});
