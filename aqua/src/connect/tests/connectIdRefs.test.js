/**
 * Phase 4D (2026-11-24) — keyed references instead of raw source ids in connection records
 * (fullSync.seenHeld, lastSync.failed). Synthetic fixtures (fake connector, memory store).
 *
 *   I1 the reference: deterministic, owner- and connection-bound, key-separated, rotation-visible
 *   I2 a multi-run full pass judges removals correctly from refs (and stores no raw id)
 *   I3 a record written before 4D (raw seenHeld) is resumed correctly and converted to refs
 *   I4 key rotation mid-pass: refs of the old key cannot match → no absence-based removal that
 *      pass (fetch-confirmed removals still apply); the next complete pass judges it
 *   I5 no raw id reaches the logs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const K = await import('./testkit.js');
const { SYNC_LIMITS } = await import('../syncEngine.js');
const { createUnavailableVault } = await import('../credentialVault.js');

const KEY_A = crypto.randomBytes(32), KEY_B = crypto.randomBytes(32);
const RAW = /"(?:item-\d+|gone-\d+)"/;   // raw ids of this file's fixtures, as JSON strings

function world(n, { prefix = 'item' } = {}) {
  const w = K.createFakeWorld({ pageSize: 2 });
  for (let i = 0; i < n; i++) w.put('acct', `${prefix}-${i}`, { name: `${prefix}-${i}.md`, content: `# Note ${i}\n\nSome body text number ${i}.` });
  return w;
}
function service(w, { key = KEY_A, previousKeys = [], logs = null, store = K.createMemoryConnectionStore() } = {}) {
  const registry = K.createConnectorRegistry({ allowTestOnly: true });
  registry.register(K.createFakeConnector({ world: w }));
  const vault = K.createCredentialVault({ key, previousKeys });
  const log = logs ? { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) } : { log() {}, warn() {} };
  return { vault, store, svc: K.createConnectService({ registry, store, vault, retry: { sleep: async () => {}, baseMs: 0 }, log, trustRawUserId: true, syncLimits: { ...SYNC_LIMITS, maxPages: 2 } }) };
}
const held = (owner, connId) => K.external.listExternalResources(owner, `fake:${connId}`).map(r => r.externalId).sort();
const fullUntilDone = async (svc, userId, connectionId, max = 30) => { let r; for (let i = 0; i < max; i++) { r = await svc.sync({ userId, connectionId, mode: i === 0 ? 'full' : 'auto' }); if (!r.lastSync.more) break; } return r; };

describe('I · keyed references for source ids in connection records', () => {
  test('I1 · deterministic; bound to owner and connection; key-separated; rotation visible; unavailable vault refuses', () => {
    const a = K.createCredentialVault({ key: KEY_A }), b = K.createCredentialVault({ key: KEY_B });
    const r = a.idRefs({ ownerId: 'user:u1', connectionId: 'conn_1' });
    assert.match(r.ref('msg:abc'), /^r1:[0-9a-f]{16}:[A-Za-z0-9_-]{22}$/);
    assert.equal(r.ref('msg:abc'), a.idRefs({ ownerId: 'user:u1', connectionId: 'conn_1' }).ref('msg:abc'), 'stable across calls / runs');
    assert.notEqual(r.ref('msg:abc'), a.idRefs({ ownerId: 'user:u2', connectionId: 'conn_1' }).ref('msg:abc'), 'another owner: unrelated ref');
    assert.notEqual(r.ref('msg:abc'), a.idRefs({ ownerId: 'user:u1', connectionId: 'conn_2' }).ref('msg:abc'), 'another connection: unrelated ref');
    const rb = b.idRefs({ ownerId: 'user:u1', connectionId: 'conn_1' });
    assert.notEqual(r.ref('msg:abc'), rb.ref('msg:abc'));
    assert.equal(r.isCurrent(rb.ref('msg:abc')), false, 'a ref of another key is recognisable');
    assert.equal(r.isRef(rb.ref('msg:abc')), true);
    // Key separation: the ref is not an HMAC under the encryption key itself.
    const direct = crypto.createHmac('sha256', KEY_A).update('user:u1\u0000conn_1\u0000msg:abc').digest('base64url').slice(0, 22);
    assert.ok(!r.ref('msg:abc').endsWith(direct));
    assert.deepEqual(Object.keys(r).sort(), ['isCurrent', 'isRef', 'keyId', 'prefix', 'ref'], 'only a closure — no key material');
    assert.throws(() => createUnavailableVault().idRefs({ ownerId: 'user:u1', connectionId: 'conn_1' }), e => e.code === 'KEY_MISSING');
    assert.throws(() => a.idRefs({ ownerId: '', connectionId: 'conn_1' }), e => e.code === 'BINDING_INVALID');
  });

  test('I2 · a multi-run full pass stores refs only and still judges a removal correctly', async () => {
    const w = world(10);
    const { svc, store, vault } = service(w);
    const userId = K.freshUser('i2');
    const conn = await svc.connect({ userId, connectorId: 'fake', input: { account: 'acct', code: 'ok' } });
    await fullUntilDone(svc, userId, conn.connectionId);
    assert.equal(held(`user:${userId}`, conn.connectionId).length, 10);
    w.remove('acct', 'item-7');
    const r1 = await svc.sync({ userId, connectionId: conn.connectionId, mode: 'full' });   // first run of a new pass
    assert.equal(r1.lastSync.more, true);
    const mid = await store.get(`user:${userId}`, conn.connectionId);
    const refs = vault.idRefs({ ownerId: `user:${userId}`, connectionId: conn.connectionId });
    assert.ok(mid.fullSync.seenHeld.length > 0 && mid.fullSync.seenHeld.every(refs.isCurrent));
    assert.doesNotMatch(JSON.stringify(mid), RAW, 'no raw id in the record');
    await fullUntilDone(svc, userId, conn.connectionId);
    assert.deepEqual(held(`user:${userId}`, conn.connectionId), Array.from({ length: 10 }, (_, i) => `item-${i}`).filter(x => x !== 'item-7').sort(), 'exactly the deleted item removed');
  });

  test('I3 · a record from before 4D (raw seenHeld) resumes correctly and is converted to refs', async () => {
    const w = world(10);
    const { svc, store, vault } = service(w);
    const userId = K.freshUser('i3');
    const owner = `user:${userId}`;
    const conn = await svc.connect({ userId, connectorId: 'fake', input: { account: 'acct', code: 'ok' } });
    await fullUntilDone(svc, userId, conn.connectionId);
    w.remove('acct', 'item-1');
    // The first run of the pass by PRE-4D code: a vault without idRefs → raw ids in seenHeld.
    const registry = K.createConnectorRegistry({ allowTestOnly: true });
    registry.register(K.createFakeConnector({ world: w }));
    const legacyVault = Object.fromEntries(Object.entries(vault).filter(([k]) => k !== 'idRefs'));
    const legacySvc = K.createConnectService({ registry, store, vault: legacyVault, retry: { sleep: async () => {}, baseMs: 0 }, log: { log() {}, warn() {} }, trustRawUserId: true, syncLimits: { ...SYNC_LIMITS, maxPages: 2 } });
    await legacySvc.sync({ userId, connectionId: conn.connectionId, mode: 'full' });
    const rec = await store.get(owner, conn.connectionId);
    assert.ok(rec.fullSync.seenHeld.length > 0 && rec.fullSync.seenHeld.every(id => /^item-\d+$/.test(id)), 'a legacy record: raw ids');
    const r = await svc.sync({ userId, connectionId: conn.connectionId });
    const after = await store.get(owner, conn.connectionId);
    if (after.fullSync) assert.ok(after.fullSync.seenHeld.every(vault.idRefs({ ownerId: owner, connectionId: conn.connectionId }).isCurrent), 'converted on the next save');
    void r;
    await fullUntilDone(svc, userId, conn.connectionId);
    assert.ok(!held(owner, conn.connectionId).includes('item-1'), 'the deleted item is removed');
    assert.equal(held(owner, conn.connectionId).length, 9, 'nothing else removed');
  });

  test('I4 · key rotation mid-pass: no absence-based removal from old refs; the next complete pass removes it', async () => {
    const w = world(10);
    const store = K.createMemoryConnectionStore();
    const a = service(w, { key: KEY_A, store });
    const userId = K.freshUser('i4');
    const owner = `user:${userId}`;
    const conn = await a.svc.connect({ userId, connectorId: 'fake', input: { account: 'acct', code: 'ok' } });
    await fullUntilDone(a.svc, userId, conn.connectionId);
    w.remove('acct', 'item-9');
    await a.svc.sync({ userId, connectionId: conn.connectionId, mode: 'full' });   // pass started under key A
    // Rotate: the new key is current, the old one stays as a previous key (credentials still open).
    const b = service(w, { key: KEY_B, previousKeys: [KEY_A], store });
    const done = await fullUntilDone(b.svc, userId, conn.connectionId);
    assert.ok(held(owner, conn.connectionId).includes('item-9'), 'not removed on stale (old-key) evidence');
    assert.match(String(done.lastSync.note ?? ''), /previous connector key/);
    await fullUntilDone(b.svc, userId, conn.connectionId);   // a complete pass under key B
    assert.ok(!held(owner, conn.connectionId).includes('item-9'), 'the next complete pass judges and removes it');
    assert.equal(held(owner, conn.connectionId).length, 9);
  });

  test('I5 · no raw id reaches the logs; deleting the connection deletes every ref', async () => {
    const logs = [];
    const w = world(6, { prefix: 'gone' });
    const { svc, store } = service(w, { logs });
    const userId = K.freshUser('i5');
    const conn = await svc.connect({ userId, connectorId: 'fake', input: { account: 'acct', code: 'ok' } });
    w.failFetch('gone-2', { times: 99, transient: false });
    await svc.sync({ userId, connectionId: conn.connectionId, mode: 'full' });
    const rec = await store.get(`user:${userId}`, conn.connectionId);
    assert.doesNotMatch(JSON.stringify(rec), RAW);
    assert.ok(rec.lastSync.failed.length >= 1 && rec.lastSync.failed.every(f => /^r1:/.test(f.ref)));
    assert.equal(logs.filter(l => /gone-\d/.test(l)).length, 0, 'no raw id in any log line');
    await svc.disconnect({ userId, connectionId: conn.connectionId });
    assert.equal(await store.get(`user:${userId}`, conn.connectionId), null);
  });
});

// ── Phase 4D completion (2026-11-28): the withheld mass deletion and free-text reasons ──
describe('I · pendingDeletion and failure reasons carry refs only (engine)', async () => {
  const { runSync, MASS_DELETION } = await import('../syncEngine.js');
  const HOUR = 60 * 60 * 1000;
  const T0 = Date.parse('2026-11-18T09:00:00Z');
  const rid = i => `r${String(i).padStart(3, '0')}`;
  const OWNER = 'user:idref-engine', CONN = `conn_${'f'.repeat(20)}`;
  const refsFor = key => K.createCredentialVault({ key }).idRefs({ ownerId: OWNER, connectionId: CONN });
  function engine({ total = 6, failReason = null, held = true } = {}) {
    let t = T0;
    const now = () => t;
    const world = K.createFakeWorld({ now, pageSize: 100, tokenTtlMs: 365 * 24 * HOUR });
    for (let i = 0; i < total; i++) world.put('acct', rid(i), { name: `${rid(i)}.md`, content: `body ${i}` });
    const items = new Map(held ? [...world.accountOf('acct').resources.values()].map(r => [r.externalId, { externalId: r.externalId, version: r.version }]) : []);
    const deleted = [];
    const ext = {
      EXTERNAL_LIMITS: { resourcesPerSync: 100 },
      listExternalResources: () => [...items.values()].map(r => ({ ...r })),
      async syncExternalResources({ resources }) {
        return { results: resources.map(r => {
          if (failReason && r.externalId === rid(1)) return { externalId: r.externalId, status: 'failed', reason: failReason(r.externalId) };
          const st = items.has(r.externalId) ? 'updated' : 'created'; items.set(r.externalId, { externalId: r.externalId, version: r.version }); return { externalId: r.externalId, status: st };
        }) };
      },
      async deleteExternalResource(_o, _s, x) { items.delete(x); deleted.push(x); return { complete: true }; },
    };
    const connector = K.createFakeConnector({ world });
    const token = world.issue('acct').accessToken;
    let conn = { connectionId: CONN, sourceId: `fake:${CONN}`, checkpoint: null, fullSync: null, pendingDeletion: null };
    const ctx = { connectionId: CONN, credentials: () => ({ accessToken: token }) };
    const run = async (opts = {}) => {
      const out = await runSync({ ownerId: OWNER, conn, connector, ctx, external: ext, retry: { sleep: () => Promise.resolve(), baseMs: 0 }, now, mode: 'full', ...opts });
      conn = { ...conn, checkpoint: out.checkpoint, fullSync: out.fullSync, pendingDeletion: out.pendingDeletion };
      return out;
    };
    return { deleted, run, advance: ms => { t += ms; }, removeAtSource: (...xs) => xs.forEach(x => world.remove('acct', x)) };
  }
  const RAW_R = /"r\d{3}"/;

  test('I6 · a withheld mass deletion stores refs and a key over refs; it confirms after the hour as before', async () => {
    const e = engine();
    const idRef = refsFor(KEY_A);
    e.removeAtSource(rid(0), rid(1), rid(2), rid(3));
    const first = await e.run({ idRef });
    assert.equal(first.lastSync.counts.withheldRemovals, 4);
    assert.ok(first.pendingDeletion.ids.every(x => idRef.isCurrent(x)), 'refs only');
    assert.doesNotMatch(JSON.stringify(first.pendingDeletion), RAW_R);
    e.advance(MASS_DELETION.confirmAfterMs);
    const ok = await e.run({ idRef });
    assert.equal(ok.lastSync.counts.removed, 4);
    assert.deepEqual(e.deleted.sort(), [rid(0), rid(1), rid(2), rid(3)]);
  });

  test('I7 · a sighting recorded before 4D (raw ids) still confirms after the hour (converted, not restarted)', async () => {
    const e = engine();
    e.removeAtSource(rid(0), rid(1), rid(2), rid(3));
    const legacy = await e.run();                                   // pre-4D: no idRef
    assert.deepEqual(legacy.pendingDeletion.ids, [rid(0), rid(1), rid(2), rid(3)]);
    e.advance(MASS_DELETION.confirmAfterMs);
    const ok = await e.run({ idRef: refsFor(KEY_A) });
    assert.equal(ok.lastSync.counts.removed, 4, 'the legacy sighting confirms');
    assert.equal(ok.pendingDeletion, null);
  });

  test('I8 · key rotation between sightings restarts the sequence: nothing early, removed one hour later', async () => {
    const e = engine();
    e.removeAtSource(rid(0), rid(1), rid(2), rid(3));
    await e.run({ idRef: refsFor(KEY_A) });
    e.advance(MASS_DELETION.confirmAfterMs);
    const rotated = await e.run({ idRef: refsFor(KEY_B) });
    assert.equal(rotated.lastSync.counts.removed, 0, 'old-key refs cannot confirm');
    assert.equal(rotated.lastSync.counts.withheldRemovals, 4);
    assert.deepEqual(e.deleted, []);
    e.advance(MASS_DELETION.confirmAfterMs);
    const ok = await e.run({ idRef: refsFor(KEY_B) });
    assert.equal(ok.lastSync.counts.removed, 4);
  });

  test('I9 · a free-text failure reason never carries the raw id (replaced by its ref)', async () => {
    const idRef = refsFor(KEY_A);
    const e = engine({ held: false, failReason: x => `import failed for ${x}: storage refused ${x}` });
    const out = await e.run({ idRef });
    const f = out.lastSync.failed.find(x => x.ref === idRef.ref(rid(1)));
    assert.ok(f, JSON.stringify(out.lastSync.failed));
    assert.ok(!f.reason.includes(rid(1)), f.reason);
    assert.ok(f.reason.includes(idRef.ref(rid(1))));
    assert.doesNotMatch(JSON.stringify(out.lastSync.failed), RAW_R);
  });
});
