/**
 * Gmail extraction GENERATIONS (2026-11-28, Priorities 3 + 4) — in-process, owner-scoped,
 * lock-protected re-extraction with a recoverable local/Mongo protocol
 * (connect/gmail/emailGenerations.js). Synthetic data only: MOCK Gmail through the real
 * connector + sync, stored records then made to look like the older (1.0.0) extraction the
 * real mailbox holds; a file-backed fake mirror shared by successive host processes; a host
 * on a NEW data directory = a fresh disk that hydrates from the mirror.
 *
 *   G1  activate: statements restored, local file AND mirror verified, generation survives a fresh disk
 *   G2  repeated activation is a verified no-op; a new `at` is a new generation (previous recorded)
 *   G3  rollback restores the previous generation everywhere; a second rollback is a no-op
 *   G4  mirror unreachable → refused before anything changes (intent could not be made durable)
 *   G5  local write ok, Mongo write not confirmed → rolled back (locally and on a fresh disk)
 *   G6  local write fails → rolled back in memory
 *   G7  interrupted (process exits) after the intent / after the flush → the next start resumes it,
 *       on the same disk and on a fresh one
 *   G8  an older generation restored at startup is detected and repaired deterministically; with an
 *       extractor that cannot reproduce it, it is flagged STALE and left untouched — never silent
 *   G9  concurrent activation: serialised; exactly one generation is applied
 *   G14 a sync concurrent with an activation: serialised, nothing lost, nothing half-applied
 *   G12/G13 stored content corrupted (local file / Mongo live doc) → detected by digest, not committed, rolled back
 *   G11 evidence verification refuses a record whose quote is not in the stored message
 *   G10 disconnect during activation: everything is deleted (disconnect wins); activation afterwards
 *       is refused; nothing returns on a fresh disk
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { world, by } from '../../files/tests/helpers/hostWorld.mjs';

const AT = '2026-11-28T10:00:00.000Z', AT2 = '2026-11-28T11:00:00.000Z';
/** A fresh world with a downgraded mailbox: 24 messages, 0 statements, extractor 1.0.0. */
function downgraded(tag, n = 24) {
  const w = world(`gen-${tag}`);
  const a = w.disk();
  const out = w.host(a, [{ op: 'seedGmail', user: 'al', n }, { op: 'seedUpload', user: 'al', n: 2 }, { op: 'flush' }, { op: 'counts', user: 'al' }, { op: 'downgradeGmail', user: 'al' }, { op: 'counts', user: 'al' }]);
  const original = out[3], old = out[5];
  assert.equal(original.statements, n, 'precondition: the current extractor finds one commitment per message');
  assert.deepEqual([old.statements, old.extractors], [0, ['1.0.0']], 'precondition: the older extraction lost them');
  return { w, a, src: out[0].sourceId, n };
}
const stamps = c => Object.keys(c.stamps).filter(k => k !== 'unstamped');

describe('Gmail extraction generations', () => {
  test('G1 · activate: statements restored, verified locally and in the mirror, kept by a fresh disk', () => {
    const { w, a, src, n } = downgraded('g1');
    const out = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'counts', user: 'al' }]);
    const r = out[0];
    assert.equal(r.state, 'active', JSON.stringify(r));
    assert.deepEqual([r.changed, r.refused, r.verified.local, r.verified.mirror, r.journalMirrored], [n, 0, n, n, true]);
    assert.deepEqual([out[1].statements, out[1].extractors, out[1].withPrevious], [n, ['1.1.0'], n], 'Phase 4C behaviour: the 1.1.0 extraction, previous kept');
    const f = w.host(w.disk(), [{ op: 'counts', user: 'al' }, { op: 'checkGen' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.equal(f[0].statements, n);
    assert.deepEqual(stamps(f[0]), [r.generation]);
    assert.deepEqual(f[1].results.map(x => x.action), ['ok']);
    assert.equal(f[2].active.gen, r.generation);
    assert.equal(f[2].pending, null);
  });

  test('G2 · repeated activation is a no-op; a new `at` is a new generation with the old one as previous', () => {
    const { w, a, src } = downgraded('g2');
    const first = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }])[0];
    const gen0 = w.docs()['.aqua-uko.json'].gen;
    const again = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }])[0];
    assert.equal(again.state, 'already-active');
    assert.equal(w.docs()['.aqua-uko.json'].gen, gen0, 'no write');
    const second = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT2 }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.equal(second[0].state, 'active');
    assert.notEqual(second[0].generation, first.generation);
    assert.equal(second[1].previous.gen, first.generation);
  });

  test('G3 · rollback restores the previous generation everywhere; a second rollback is a no-op', () => {
    const { w, a, src, n } = downgraded('g3');
    const g1 = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }])[0].generation;
    w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT2 }]);
    const rb = w.host(a, [{ op: 'rollback', user: 'al', sourceId: src }, { op: 'counts', user: 'al' }, { op: 'rollback', user: 'al', sourceId: src }]);
    assert.deepEqual([rb[0].state, rb[0].to, rb[0].objects], ['rolled-back', g1, n]);
    assert.deepEqual(stamps(rb[1]), [g1]);
    assert.equal(rb[2].state, 'nothing-to-roll-back');
    const f = w.host(w.disk(), [{ op: 'counts', user: 'al' }, { op: 'checkGen' }]);
    assert.deepEqual(stamps(f[0]), [g1], 'a fresh disk has the rolled-back generation');
    assert.deepEqual(f[1].results.map(x => x.action), ['ok']);
    // Back to the sync's own records (the first activation's previous).
    const { w: w2, a: a2, src: src2 } = downgraded('g3b');
    w2.host(a2, [{ op: 'activate', user: 'al', sourceId: src2, at: AT }]);
    const back = w2.host(a2, [{ op: 'rollback', user: 'al', sourceId: src2 }, { op: 'counts', user: 'al' }]);
    assert.equal(back[0].to, null);
    assert.deepEqual([back[1].statements, back[1].extractors, stamps(back[1])], [0, ['1.0.0'], []]);
  });

  test('G4 · mirror unreachable: refused before anything changes', () => {
    const { w, a, src } = downgraded('g4');
    const out = w.host(a, [{ op: 'genWait', ms: 300 }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }], { down: true });
    assert.deepEqual([out[1].state, out[1].code], ['refused', 'MIRROR_UNAVAILABLE']);
    assert.deepEqual([out[2].statements, stamps(out[2])], [0, []], 'no record changed');
    assert.equal(out[3].pending, null);
  });

  test('G5 · local write ok, Mongo write not confirmed → rolled back, locally and on a fresh disk', () => {
    const { w, a, src } = downgraded('g5');
    const out = w.host(a, [{ op: 'failpoint', name: 'storeMirror' }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.deepEqual([out[1].state, out[1].code], ['rolled-back', 'MIRROR_NOT_CONFIRMED']);
    assert.deepEqual([out[2].statements, stamps(out[2]), out[2].withPrevious], [0, [], 0]);
    assert.equal(out[3].pending, null);
    assert.equal(out[3].history.at(-1).outcome, 'rolled-back');
    const f = w.host(w.disk(), [{ op: 'counts', user: 'al' }, { op: 'checkGen' }]);
    assert.deepEqual([f[0].statements, stamps(f[0])], [0, []]);
  });

  test('G6 · local write fails → rolled back in memory', () => {
    const { w, a, src } = downgraded('g6');
    const out = w.host(a, [{ op: 'failpoint', name: 'flush' }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'counts', user: 'al' }]);
    assert.deepEqual([out[1].state, out[1].code], ['rolled-back', 'LOCAL_WRITE_FAILED']);
    assert.deepEqual([out[2].statements, stamps(out[2])], [0, []]);
  });

  test('G7 · interrupted after the intent or after the flush → resumed at the next start (same disk, fresh disk)', () => {
    for (const step of ['afterIntent', 'afterFlush']) {
      for (const where of ['same disk', 'fresh disk']) {
        const { w, a, src, n } = downgraded(`g7-${step}-${where === 'same disk' ? 's' : 'f'}`);
        const crashed = w.host(a, [{ op: 'failpoint', name: step, action: 'exit' }, { op: 'activate', user: 'al', sourceId: src, at: AT }], { allowErrors: true });
        assert.equal(crashed, null, `${step}: the host was interrupted`);
        assert.equal(w.lastStatus, 86);
        const disk = where === 'same disk' ? a : w.disk();
        const r = w.host(disk, [{ op: 'genStatus', user: 'al', sourceId: src }, { op: 'checkGen' }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
        assert.equal(r[0].pending?.op, 'activate', `${step}/${where}: the journal names the interrupted activation`);
        assert.equal(r[1].results[0].action, 'resumed', JSON.stringify(r[1]));
        assert.equal(r[1].results[0].result.state, 'active', JSON.stringify(r[1].results[0].result));
        assert.equal(r[2].statements, n, `${step}/${where}: every statement restored`);
        assert.equal(r[3].pending, null);
        assert.ok(r[3].active?.gen);
      }
    }
  });

  test('G8 · an older generation restored at startup is repaired, or flagged STALE when it cannot be reproduced', () => {
    const { w, a, src, n } = downgraded('g8');
    const before = w.docs()['.aqua-uko.json'];               // the pre-activation store (1.0.0 records)
    const gen = w.host(a, [{ op: 'activate', user: 'al', sourceId: src, at: AT }])[0].generation;
    // An old instance (deploy overlap) writes the pre-activation store back.
    const d = w.docs();
    d['.aqua-uko.json'] = { ...before, gen: d['.aqua-uko.json'].gen + 1, updatedAt: Date.now(), writer: 'old:1:zz' };
    w.writeDocs(d);
    const f = w.host(w.disk(), [{ op: 'counts', user: 'al' }, { op: 'checkGen' }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.equal(f[0].statements, 0, 'precondition: the fresh disk got the older generation');
    assert.equal(f[1].results[0].action, 'repaired');
    assert.equal(f[1].results[0].behind, n);
    assert.deepEqual([f[2].statements, stamps(f[2])], [n, [gen]]);
    assert.equal(f[3].history.at(-1).op, 'repair');
    // The running extractor can no longer reproduce the active generation: STALE, untouched.
    const d2 = w.docs();
    d2['.aqua-uko.json'] = { ...before, gen: d2['.aqua-uko.json'].gen + 1, updatedAt: Date.now(), writer: 'old:1:zz' };
    const j = d2['.aqua-gmail-generations.json'];
    const jj = JSON.parse(j.json);
    jj.data.records[0].active.extractor = '9.9.9';
    d2['.aqua-gmail-generations.json'] = { ...j, json: JSON.stringify(jj), gen: j.gen + 1, updatedAt: Date.now() };
    w.writeDocs(d2);
    const s = w.host(w.disk(), [{ op: 'checkGen' }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.equal(s[0].results[0].action, 'stale');
    assert.equal(s[1].statements, 0, 'left as restored — not rewritten by a different extractor');
    assert.match(s[2].stale.reason, /cannot reproduce/);
  });

  test('G9 · concurrent activations are serialised: one generation, applied once', () => {
    const { w, a, src, n } = downgraded('g9');
    const out = w.host(a, [{ op: 'parallel', ops: [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'activate', user: 'al', sourceId: src, at: AT }] }, { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    const states = out[0].results.map(r => r.state).sort();
    assert.deepEqual(states, ['active', 'already-active']);
    assert.equal(out[1].statements, n);
    assert.equal(out[2].history.filter(h => h.outcome === 'active').length, 1);
  });

  test('G10 · disconnect during activation: everything deleted, activation afterwards refused, nothing returns', () => {
    const { w, a, src } = downgraded('g10');
    const out = w.host(a, [
      { op: 'parallel', ops: [{ op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'deleteSource', user: 'al', sourceId: src }] },
      { op: 'list', user: 'al' },
      { op: 'activate', user: 'al', sourceId: src, at: AT2 },
      { op: 'genStatus', user: 'al', sourceId: src },
    ]);
    const [act, del] = out[0].results;
    assert.equal(del.complete, true, JSON.stringify(del));
    assert.ok(['active', 'refused'].includes(act.state), JSON.stringify(act));
    assert.deepEqual([out[1].gmail, out[1].uploads], [0, 2]);
    assert.deepEqual([out[2].state, out[2].code], ['refused', 'SOURCE_ERASED']);
    assert.equal(out[3].active, null, 'the journal no longer tracks an erased source');
    const f = w.host(w.disk(), [{ op: 'list', user: 'al' }, { op: 'checkGen' }]);
    assert.equal(f[0].gmail, 0);
    assert.deepEqual(w.scan('GMAILSECRET-'), []);
  });

  test('G11 · evidence is verified: an object whose new record quotes text its message lacks is refused and keeps its record', () => {
    const { w, a, src, n } = downgraded('g11');
    const out = w.host(a, [{ op: 'forgeExtractor', every: 4 }, { op: 'activate', user: 'al', sourceId: src, at: AT }, { op: 'counts', user: 'al' }]);
    const r = out[1];
    assert.equal(r.state, 'active');
    assert.equal(r.refused, Math.ceil(n / 4), JSON.stringify(r.refusedReasons));
    assert.ok(r.refusedReasons.every(x => /evidence quote not found/.test(x.reason)));
    assert.equal(out[2].stamps.unstamped, r.refused, 'refused objects keep their previous (unstamped) record');
  });

  // Stage 3 (2026-11-28): the read-back verification catches CORRUPTED stored content — not a count.
  test('G12 · local store corrupted after the write → mismatch detected, not committed, rolled back (local + mirror clean)', () => {
    const { w, a, src } = downgraded('g12');
    const out = w.host(a, [{ op: 'failpoint', name: 'corruptLocal' }, { op: 'activate', user: 'al', sourceId: src, at: AT },
      { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }, { op: 'localFileHas', marker: 'TAMPERED-RECORD' }]);
    assert.deepEqual([out[1].state, out[1].code], ['rolled-back', 'VERIFY_LOCAL_FAILED'], JSON.stringify(out[1]));
    assert.match(out[1].reason, /content differs/, 'caught by the content digest');
    assert.deepEqual([out[2].statements, stamps(out[2]), out[2].withPrevious], [0, [], 0], 'records back to the previous generation');
    assert.equal(out[3].active, null, 'generation not committed');
    assert.equal(out[3].pending, null);
    assert.equal(out[3].history.at(-1).outcome, 'rolled-back');
    assert.equal(out[4].has, false, 'the corrupted content is gone from the local file');
    assert.deepEqual(w.scan('TAMPERED-RECORD'), [], 'and was never in the mirror');
    const f = w.host(w.disk(), [{ op: 'counts', user: 'al' }, { op: 'checkGen' }]);
    assert.deepEqual([f[0].statements, stamps(f[0])], [0, []], 'a fresh disk restores the previous generation');
  });

  test('G13 · Mongo live doc corrupted after the write → mismatch detected on read-back, not committed, rolled back everywhere', () => {
    const { w, a, src } = downgraded('g13');
    const out = w.host(a, [{ op: 'failpoint', name: 'corruptMirror' }, { op: 'activate', user: 'al', sourceId: src, at: AT },
      { op: 'counts', user: 'al' }, { op: 'genStatus', user: 'al', sourceId: src }]);
    assert.deepEqual([out[1].state, out[1].code], ['rolled-back', 'VERIFY_MIRROR_FAILED'], JSON.stringify(out[1]));
    assert.match(out[1].reason, /content differs/);
    assert.deepEqual([out[2].statements, stamps(out[2])], [0, []]);
    assert.equal(out[3].active, null);
    assert.deepEqual(w.scan('TAMPERED-RECORD'), [], 'the rollback write replaced the corrupted live doc');
    const f = w.host(w.disk(), [{ op: 'counts', user: 'al' }]);
    assert.deepEqual([f[0].statements, stamps(f[0])], [0, []], 'a fresh disk (from Mongo) has the previous generation');
  });

  test('G14 · a sync running concurrently with an activation is serialised: nothing lost, nothing half-applied', () => {
    // Seed, downgrade and race in ONE host (the resync needs the seeding host's connection).
    const n = 24, add = 6;
    const w = world('gen-g14');
    const d = w.disk();
    const out = w.host(d, [{ op: 'seedGmail', user: 'al', n }, { op: 'flush' }, { op: 'downgradeGmail', user: 'al' },
      { op: 'parallel', ops: [{ op: 'activate', user: 'al', at: AT }, { op: 'syncAgain', user: 'al', add }] },
      { op: 'counts', user: 'al' }, { op: 'checkGen' }]);
    const [act, sync] = by(out, 'parallel').results;
    assert.equal(act.state, 'active', JSON.stringify(act));
    assert.equal(sync.created, add, JSON.stringify(sync));
    const c = by(out, 'counts');
    assert.equal(c.objects, n + add, 'nothing lost: every original and every new message is stored');
    assert.equal(c.statements, n + add, 'every record is complete: the originals at the generation, the new ones from the current extractor');
    assert.deepEqual(c.extractors, ['1.1.0'], 'no object left with the older (1.0.0) record');
    assert.deepEqual(by(out, 'checkGen').results.map(x => x.action), ['ok'], 'the boot check finds nothing behind the active generation');
    const f = w.host(w.disk(), [{ op: 'counts', user: 'al' }]);
    assert.deepEqual([f[0].objects, f[0].statements], [n + add, n + add], 'and a fresh disk restores exactly that');
  });
});
