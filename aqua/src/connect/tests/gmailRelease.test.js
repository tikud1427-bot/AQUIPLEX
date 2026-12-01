/**
 * Gmail release wiring (2026-12-01) — the Phase 4F–4L mechanisms reached through the REAL
 * product path: real HTTP routes, the in-process runner, connectService with the release's
 * capacity admission, and connect/gmail/gmailRelease.js enabling encrypted storage the way
 * productionDeps does. Mock Google only; one process; no network, no database, no Mongo.
 *
 *   R0  no connector key → Gmail BLOCKED: no plaintext fallback, connect/sync refused, status says why
 *   R1  plaintext Gmail data stored before the release (+ an older extractor) is MIGRATED at boot:
 *       bodies → encrypted segments, extraction upgraded through an encrypted rollback record,
 *       every local copy scrubbed; nothing of any body remains in clear in the data directory
 *   R2  a new account through the routes: OAuth → sync → bodies stored encrypted only; the
 *       model-free intelligence (overview, views, ask, evidence) still works; owner isolation
 *   R3  a sync REPLACEMENT (label change → new version) triggers the 4K cleanup, which completes
 *   R4  mailbox over the per-account limit: refused on the listing estimate, nothing imported,
 *       reported as FAILED with MAILBOX_TOO_LARGE (never a success); a later sync under a higher
 *       limit imports it
 *   R5  admission unit checks: batch over the account limit, server total, heap pressure
 *   R6  single instance: undeclared / backup not confirmed / not the writer / lease elsewhere /
 *       two writers → connect and sync refused (503 + reason); the OAuth callback refuses BEFORE
 *       the code exchange; pause/resume/revoke stay allowed
 *   R7  one sync per OWNER at a time (a second connection of the same owner is refused BUSY)
 *   R8  disconnect and account deletion remove the encrypted segments (raw + rollback) too
 *   R9  productionConnectDeps wires the release (preflight + status on the deps)
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const K = await import('./testkit.js');
process.env.AQUA_GMAIL_SINGLE_INSTANCE = '1';
const egress = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => { const u = new URL(String(url)); if (u.hostname !== '127.0.0.1') { egress.push(u.host); throw new Error('network refused'); } return realFetch(url, init); };

const express = (await import('express')).default;
const F = await import('../testing/gmailFixtures.js');
const { createGmailConnector, GMAIL_READONLY_SCOPE } = await import('../gmail/gmailConnector.js');
const { createMockGmailService } = await import('../testing/mockGmailTransport.js');
const { createConnectRouter } = await import('../../routes/connect.js');
const { buildGmailOAuth } = await import('../gmail/gmailOAuthConfig.js');
const { createInProcessSyncRunner, productionConnectDeps, _resetProductionConnectDepsForTests } = await import('../productionDeps.js');
const { createUnavailableVault } = await import('../credentialVault.js');
const EG = await import('../../core/egressGuard.js');
const R = await import('../gmail/gmailRelease.js');
const raw = await import('../../files/rawSidecar.js');
const ukoStore = await import('../../files/ukoStore.js');
const G = await import('../gmail/emailGenerations.js');
const { EXTRACTOR } = await import('../gmail/emailUnderstanding.js');

const ORIGIN = 'https://aquiplex.com';
const REDIRECT = `${ORIGIN}/api/aqua/connect/gmail/callback`;
const OAUTH = buildGmailOAuth({ AQUA_GMAIL_CLIENT_ID: '1-a.apps.googleusercontent.com', AQUA_GMAIL_CLIENT_SECRET: 'secret-rel-123', AQUA_GMAIL_REDIRECT_URI: REDIRECT, APP_URL: ORIGIN, NODE_ENV: 'production' });
const NOW = Date.parse('2026-01-06T00:00:00Z');
const quiet = { log() {}, warn() {} };
const FILLER = 'This paragraph is ordinary filler text written only to make the message longer than the summary. '.repeat(4);
const mail = (id, o) => F.buildMessage({ id, threadId: o.thread ?? `thr-${id}`, date: o.date ?? 'Mon, 5 Jan 2026 09:00:00 +0000', headers: { From: 'Priya Sharma <priya@acme.example>', To: 'Raj Mehta <raj@acme.example>', Subject: o.subject ?? 'Launch plan', 'Message-ID': `<${id}@acme.example>` }, text: o.text });
const MAILBOX = tag => [
  [`18e${tag}000000000001`, { text: `I'll send the deck by Monday. We decided to use Postgres for storage. ${FILLER}The quartz harbour ledger ${tag} sits behind the third blue door.` }],
  [`18e${tag}000000000002`, { subject: 'Re: Launch plan', text: `The launch is March 15. ${FILLER}Copper lanterns ${tag} hum quietly over the western pier.` }],
  [`18e${tag}000000000003`, { subject: 'Atlas kickoff', text: `Raj, please review the budget by Friday. ${FILLER}Seven violet kites ${tag} drift above the granary roof.` }],
];

const ownerOf = u => `user:${u}`;
const inGmail = fn => EG.runWithDataClass('external:gmail', fn);
const gmailObjects = owner => inGmail(() => ukoStore.listUKOs(owner, { limit: 10_000, includeRestricted: true }).filter(u => u.dataClass === 'external:gmail'));
/** Every file in the data directory (recursively) that contains `needle` (raw or JSON-escaped). */
function filesContaining(needles) {
  const hits = [];
  const walk = dir => {
    for (const n of fs.readdirSync(dir)) {
      const f = path.join(dir, n);
      const st = fs.statSync(f);
      if (st.isDirectory()) { walk(f); continue; }
      const text = fs.readFileSync(f, 'utf8');
      for (const s of needles) if (text.includes(s) || text.includes(JSON.stringify(s).slice(1, -1))) hits.push(`${n}: ${s.slice(0, 40)}`);
    }
  };
  walk(process.env.AQUA_DATA_DIR);
  return hits;
}
const ownerSegments = owner => {
  const oTag = crypto.createHash('sha256').update(`owner\u0000${owner}`).digest('hex').slice(0, 12);
  return raw.listSegmentFiles().map(f => path.basename(f)).filter(n => n.includes(`-${oTag}-`) || n.startsWith(`${raw.SEGMENT_PREFIX}${oTag}-`) || n.startsWith(`${raw.ROLLBACK_PREFIX}${oTag}-`));
};

describe('Gmail release · encrypted storage, limits and single instance through the real routes', () => {
  let srv, base, mock, registry, store, vault, service, legacy, runner, sessions;
  const A = { user: `rel-a-${crypto.randomBytes(4).toString('hex')}`, acct: `a-${crypto.randomBytes(3).toString('hex')}@example.test`, tag: 'a1' };
  const B = { user: `rel-b-${crypto.randomBytes(4).toString('hex')}`, acct: `b-${crypto.randomBytes(3).toString('hex')}@example.test`, tag: 'b2' };
  const C = { user: `rel-c-${crypto.randomBytes(4).toString('hex')}`, acct: `c-${crypto.randomBytes(3).toString('hex')}@example.test`, tag: 'c3' };
  const legacyBodies = [];

  before(async () => {
    mock = createMockGmailService({ now: Date.now });
    for (const P of [A, B, C]) for (const [id, o] of MAILBOX(P.tag)) mock.addMessage(P.acct, mail(id, o));
    mock.addMessage(C.acct, mail('18ec3000000000004', { text: 'A fourth message for the limit test.' }));
    registry = K.createConnectorRegistry({ allowTestOnly: true });
    registry.register(createGmailConnector({ transport: mock.transport, pageSize: 2 }));
    store = K.createMemoryConnectionStore();
    vault = K.createCredentialVault({ key: K.TEST_KEY });
    const retry = { sleep: async () => {}, baseMs: 0 };
    // the product service (as productionDeps builds it) and a PRE-RELEASE service (no admission) for R1's legacy data
    service = K.createConnectService({ registry, store, vault, log: quiet, retry, admitImport: q => R.admitImport(q) });
    legacy = K.createConnectService({ registry, store, vault, log: quiet, retry, trustRawUserId: true });   // a trusted server-side caller (pre-release tooling)
    runner = createInProcessSyncRunner({ service, log: quiet });
    const mkSession = userId => { const s = { userId }; Object.defineProperty(s, 'save', { value: cb => cb(), enumerable: false }); return s; };
    sessions = new Map([['a', mkSession(A.user)], ['b', mkSession(B.user)], ['c', mkSession(C.user)]]);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      const sess = sessions.get(req.get('x-sid') ?? 'none');
      if (!sess?.userId) return res.status(401).json({ error: 'Login required' });
      req.session = sess;
      req.aquaUserId = String(sess.userId);
      EG.runWithDataClass('user', () => next());
    });
    app.use('/api/aqua/connect', createConnectRouter({
      getDeps: async () => ({
        gmail: OAUTH.config, service, vault, startSync: runner.start, isSyncing: runner.isRunning,
        gmailProblem: owner => R.gmailOperationProblem({ ownerId: owner }), gmailStatus: owner => R.gmailReleaseStatus({ ownerId: owner }),
      }),
      now: () => NOW, log: quiet,
    }));
    srv = await new Promise(r => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    base = `http://127.0.0.1:${srv.address().port}/api/aqua/connect`;
  });
  after(() => new Promise(r => srv.close(r)));

  const call = async (p, { sid = 'a', method = 'GET', body } = {}) => {
    const r = await fetch(base + p, { method, redirect: 'manual', headers: { 'x-sid': sid, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: r.status, location: r.headers.get('location'), body: json, text };
  };
  /** OAuth through the routes; returns the connection id. */
  const connectViaRoutes = async (P, sid) => {
    const start = await call('/gmail/start', { sid });
    assert.equal(start.status, 302, start.text);
    const p = Object.fromEntries(new URL(start.location).searchParams);
    const code = mock.authorizeCode(P.acct, { redirectUri: p.redirect_uri, codeChallenge: p.code_challenge, scopes: [GMAIL_READONLY_SCOPE] });
    const cb = await call(`/gmail/callback?${new URLSearchParams({ state: p.state, code })}`, { sid });
    assert.equal(new URL(cb.location, ORIGIN).searchParams.get('gmailConnect'), 'connected', cb.location);
    return (await call('/connections', { sid })).body.connections[0].connectionId;
  };
  const syncViaRoutes = async (sid, id) => {
    const r = await call(`/connections/${id}/sync`, { sid, method: 'POST', body: { mode: 'auto' } });
    assert.equal(r.status, 202, r.text);
    await runner.idle();
    return (await call(`/connections/${id}`, { sid })).body.connection;
  };

  test('R0 · no connector key: Gmail is blocked — no plaintext fallback; connect and sync refused with the reason', async () => {
    assert.deepEqual(R.enableGmailStorage({ vault: createUnavailableVault(), log: quiet }), { ok: false, code: 'CREDENTIAL_KEY_UNAVAILABLE' });
    assert.equal(raw.rawSidecarEnabled(), false, 'the sidecar is not on');
    const st = await call('/gmail/status');
    assert.deepEqual([st.status, st.body.available, st.body.reason], [200, false, 'CREDENTIAL_KEY_UNAVAILABLE']);
    const start = await call('/gmail/start');
    assert.deepEqual([start.status, start.body.reason], [503, 'CREDENTIAL_KEY_UNAVAILABLE']);
    assert.match(start.body.error, /stored encrypted/);
    R.__resetReleaseForTests();
  });

  test('R1 · plaintext Gmail data from before the release is migrated at boot; an older extractor is upgraded via encrypted rollback; no body remains in clear', async () => {
    // Legacy: connected and synced by pre-release code (no encrypted storage, no admission).
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const code = mock.authorizeCode(A.acct, { redirectUri: REDIRECT, codeChallenge: challenge, scopes: [GMAIL_READONLY_SCOPE] });
    const c = await legacy.connect({ userId: A.user, connectorId: 'gmail', input: { code, redirectUri: REDIRECT, codeVerifier: verifier } });
    A.connectionId = c.connectionId ?? c.connection?.connectionId ?? (await legacy.listConnections({ userId: A.user }))[0].connectionId;
    const r = await legacy.sync({ userId: A.user, connectionId: A.connectionId });
    assert.equal(r.lastSync.state, 'succeeded', JSON.stringify(r.lastSync));
    const before = gmailObjects(ownerOf(A.user));
    assert.equal(before.length, 3);
    assert.ok(before.every(u => typeof u.rawContent === 'string' && !u.rawRef), 'stored in plaintext by the legacy path');
    legacyBodies.push(...before.map(u => u.rawContent));
    // …and made by an OLDER extractor (records the release must upgrade)
    for (const u of before) u.emailUnderstanding.extractor = { ...u.emailUnderstanding.extractor, version: '1.0.0' };
    await ukoStore.flushUKOStore();
    await ukoStore.flushUKOStore();   // a second write: the plaintext store now also sits in .bak
    assert.ok(filesContaining(legacyBodies).length > 0, 'precondition: bodies are in clear on disk');

    // The release boots (as productionDeps does): encrypted storage on, boot recovery.
    assert.deepEqual(R.enableGmailStorage({ vault, log: quiet }), { ok: true });
    assert.equal(R.gmailOperationProblem({ ownerId: ownerOf(A.user) })?.code, 'GMAIL_STORAGE_STARTING', 'nothing starts before the recovery finishes');
    const summary = await R.gmailStorageSettled();
    assert.ok(summary, 'boot recovery completed');
    assert.deepEqual([summary.migrated, summary.migrationIncomplete, summary.upgraded, summary.upgradeFailed], [1, 0, 1, 0], JSON.stringify(summary));
    assert.equal(R.gmailOperationProblem({ ownerId: ownerOf(A.user) }), null);
    assert.equal(raw.rawSidecarEnabled() && raw.rollbackSidecarEnabled(), true);

    const after = gmailObjects(ownerOf(A.user));
    assert.equal(after.length, 3);
    assert.ok(after.every(u => u.rawContent === undefined && u.rawRef?.v === 1), 'bodies left the resident objects');
    assert.ok(after.every(u => u.emailUnderstandingPrevious === undefined && u.previousRef?.kind === 'prev'), 'the replaced generation is an encrypted rollback record');
    assert.ok(after.every(u => u.emailUnderstanding.extractor.version === EXTRACTOR.version), 'records upgraded to the running extractor');
    const status = G.extractionStatus({ ownerId: ownerOf(A.user), sourceId: after[0].provenance.external.sourceId });
    assert.equal(status.active.extractor, EXTRACTOR.version);
    assert.equal(status.scrubPending, null, 'the post-commit scrub completed');
    // the text is still there — decrypted on demand, bound to its owner and object
    assert.deepEqual(after.map(u => raw.loadRaw(u)).sort(), [...legacyBodies].sort());
    await ukoStore.flushUKOStore();
    assert.deepEqual(filesContaining(legacyBodies), [], 'no body in clear anywhere in the data directory (store, .bak, segments, journals)');
  });

  test('R2 · a new account through the routes: OAuth → sync stores bodies encrypted only; model-free intelligence works; owners isolated', async () => {
    B.connectionId = await connectViaRoutes(B, 'b');
    const conn = await syncViaRoutes('b', B.connectionId);
    assert.deepEqual([conn.lastSync.state, conn.imported, conn.initialSyncComplete], ['succeeded', 3, true], JSON.stringify(conn.lastSync));
    const objs = gmailObjects(ownerOf(B.user));
    assert.ok(objs.length === 3 && objs.every(u => u.rawContent === undefined && u.rawRef?.v === 1));
    await ukoStore.flushUKOStore();
    assert.deepEqual(filesContaining(objs.map(u => raw.loadRaw(u))), [], 'B\'s bodies are nowhere in clear');
    assert.ok(ownerSegments(ownerOf(B.user)).length >= 1, 'B has encrypted raw segments');
    for (const sid of ['a', 'b']) {
      const dec = (await call('/gmail/intelligence/ask', { sid, method: 'POST', body: { question: 'What did we decide about storage?' } })).body;
      assert.deepEqual([dec.supported, dec.modelUsed, dec.items.map(i => i.statement)], [true, false, ['We decided to use Postgres for storage.']], sid);
      const ev = (await call(`/gmail/intelligence/evidence/${dec.items[0].id}`, { sid })).body;
      assert.match(ev.evidence.quote, /Postgres for storage/);
      assert.equal((await call(`/gmail/intelligence/evidence/${dec.items[0].id}`, { sid: sid === 'a' ? 'b' : 'a' })).status, 404, 'another owner\'s evidence is not found');
    }
    const ov = (await call('/gmail/intelligence/overview', { sid: 'b' })).body;
    assert.ok(ov.counts.openCommitments >= 1 && ov.counts.openTasks >= 1, JSON.stringify(ov.counts));
    const st = (await call('/gmail/status', { sid: 'b' })).body;
    assert.deepEqual([st.storage, st.available, st.messagesHeld, st.limits.maxMessagesPerAccount], ['encrypted', true, 3, R.GMAIL_RELEASE_LIMITS.maxMessagesPerOwner]);
  });

  test('R3 · a sync replacement (label change → new version) runs the 4K cleanup to completion', async () => {
    G.__setSyncScrubDebounceForTests(10);
    const runsBefore = G.__syncScrubStatsForTests();
    mock.relabel(B.acct, `18e${B.tag}000000000002`, { add: ['STARRED'] });
    const conn = await syncViaRoutes('b', B.connectionId);
    assert.equal(conn.lastSync.state, 'succeeded', JSON.stringify(conn.lastSync));
    assert.equal(conn.lastSync.counts.updated, 1, JSON.stringify(conn.lastSync.counts));
    await G.__awaitSyncScrubsForTests();
    const after = G.__syncScrubStatsForTests();
    assert.ok(JSON.stringify(after) !== JSON.stringify(runsBefore), `the cleanup ran: ${JSON.stringify(after)}`);
    const sourceId = gmailObjects(ownerOf(B.user))[0].provenance.external.sourceId;
    assert.equal(G.extractionStatus({ ownerId: ownerOf(B.user), sourceId }).syncScrubPending, null, 'nothing left pending');
  });

  test('R4 · a mailbox over the per-account limit is refused on the listing estimate: FAILED, nothing imported; a higher limit then imports it', async () => {
    R.__setReleaseLimitsForTests({ maxMessagesPerOwner: 3 });
    try {
      C.connectionId = await connectViaRoutes(C, 'c');
      const conn = await syncViaRoutes('c', C.connectionId);
      assert.deepEqual([conn.lastSync.state, conn.lastSync.code, conn.imported, conn.initialSyncComplete, conn.syncPhase], ['failed', 'MAILBOX_TOO_LARGE', 0, false, 'failed'], JSON.stringify(conn));
      assert.match(conn.lastSync.error, /up to 3 per account/);
      assert.equal(gmailObjects(ownerOf(C.user)).length, 0, 'nothing partially imported');
      assert.equal(mock.calls.filter(x => x.op === 'getMessage' && x.account === C.acct).length, 0, 'no message was even fetched');
      assert.equal(mock.calls.filter(x => x.op === 'listMessages' && x.account === C.acct).length, 1, 'refused on the FIRST listing page (the estimate), not after listing everything');
    } finally { R.__setReleaseLimitsForTests(null); }
    const conn = await syncViaRoutes('c', C.connectionId);
    assert.deepEqual([conn.lastSync.state, conn.imported], ['succeeded', 4], JSON.stringify(conn.lastSync));
  });

  test('R4b · new mail beyond the limit on an incremental sync (no estimate) is refused per batch: FAILED, nothing of the batch imported; kept for a retry', async () => {
    for (const n of ['5', '6']) mock.addMessage(B.acct, mail(`18e${B.tag}00000000000${n}`, { text: `New mail number ${n}.` }));
    R.__setReleaseLimitsForTests({ maxMessagesPerOwner: 4 });
    try {
      const conn = await syncViaRoutes('b', B.connectionId);
      assert.deepEqual([conn.lastSync.mode, conn.lastSync.state, conn.lastSync.code, conn.imported], ['incremental', 'failed', 'MAILBOX_TOO_LARGE', 3], JSON.stringify(conn.lastSync));
      assert.equal(conn.initialSyncComplete, true, 'the earlier complete import stays complete');
    } finally { R.__setReleaseLimitsForTests(null); }
    const conn = await syncViaRoutes('b', B.connectionId);
    assert.deepEqual([conn.lastSync.state, conn.imported], ['succeeded', 5], JSON.stringify(conn.lastSync));
  });

  test('R5 · admission: batch over the account limit, the server total, heap pressure; non-Gmail sources are not limited', () => {
    const owner = ownerOf(B.user), sourceId = gmailObjects(owner)[0].provenance.external.sourceId;
    const own = gmailObjects(owner).length, total = ukoStore.censusByDataClass('external:gmail').total;
    R.__setReleaseLimitsForTests({ maxMessagesPerOwner: own + 1, maxMessagesTotal: 100 });
    try {
      assert.equal(R.admitImport({ ownerId: owner, sourceId, phase: 'batch', newCount: 1 }), null);
      assert.equal(R.admitImport({ ownerId: owner, sourceId, phase: 'batch', newCount: 2 }).code, 'MAILBOX_TOO_LARGE');
      assert.equal(R.admitImport({ ownerId: owner, sourceId, phase: 'estimate', estimate: own }), null, 'a re-listing of what is held counts once');
      R.__setReleaseLimitsForTests({ maxMessagesPerOwner: 100, maxMessagesTotal: total });
      assert.equal(R.admitImport({ ownerId: owner, sourceId, phase: 'batch', newCount: 1 }).code, 'GMAIL_CAPACITY_REACHED');
      R.__setReleaseLimitsForTests(null);
      R.__setHeapStatsForTests(() => ({ used_heap_size: 90, heap_size_limit: 100 }));
      assert.equal(R.admitImport({ ownerId: owner, sourceId, phase: 'batch', newCount: 1 }).code, 'MEMORY_PRESSURE');
      assert.equal(R.admitImport({ ownerId: owner, sourceId: 'fake:docs', phase: 'batch', newCount: 10_000 }), null, 'other connectors are unaffected');
    } finally { R.__setReleaseLimitsForTests(null); R.__setHeapStatsForTests(null); }
  });

  test('R6 · single instance: refused unless declared and (with a backup) the sole writer; the callback refuses before the code exchange; removal stays allowed', async () => {
    const mirror = s => R.__setMirrorStatusForTests(() => ({ enabled: true, connected: true, role: 'writer', leader: true, multiWriterConflict: false, ...s }));
    try {
      delete process.env.AQUA_GMAIL_SINGLE_INSTANCE;
      const sync = await call(`/connections/${B.connectionId}/sync`, { sid: 'b', method: 'POST' });
      assert.deepEqual([sync.status, sync.body.reason], [503, 'SINGLE_INSTANCE_REQUIRED']);
      assert.match(sync.body.error, /exactly one instance/);
      assert.deepEqual([(await call('/gmail/start', { sid: 'b' })).status], [503]);
      // removal and pausing are never gated
      assert.equal((await call(`/connections/${B.connectionId}/pause`, { sid: 'b', method: 'POST' })).status, 200);
      assert.equal((await call(`/connections/${B.connectionId}/resume`, { sid: 'b', method: 'POST' })).status, 200);
      process.env.AQUA_GMAIL_SINGLE_INSTANCE = '1';
      for (const [s, code] of [[{ connected: false }, 'INSTANCE_NOT_CONFIRMED'], [{ role: 'reader' }, 'INSTANCE_NOT_WRITER'], [{ leader: false }, 'ANOTHER_INSTANCE_ACTIVE'], [{ multiWriterConflict: true }, 'MULTIPLE_INSTANCES_DETECTED']]) {
        mirror(s);
        const r = await call(`/connections/${B.connectionId}/sync`, { sid: 'b', method: 'POST' });
        assert.deepEqual([r.status, r.body.reason], [503, code], JSON.stringify(s));
      }
      mirror({});
      assert.equal(R.gmailOperationProblem({ ownerId: ownerOf(B.user) }), null, 'the sole writer may run Gmail');
      // callback: started while allowed, refused at the callback once the instance check fails — no exchange
      const start = await call('/gmail/start', { sid: 'b' });
      const p = Object.fromEntries(new URL(start.location).searchParams);
      const code = mock.authorizeCode(B.acct, { redirectUri: p.redirect_uri, codeChallenge: p.code_challenge, scopes: [GMAIL_READONLY_SCOPE] });
      const exchanges = mock.calls.filter(x => x.op === 'exchangeCode').length;
      mirror({ leader: false });
      const cb = await call(`/gmail/callback?${new URLSearchParams({ state: p.state, code })}`, { sid: 'b' });
      const back = new URL(cb.location, ORIGIN);
      assert.deepEqual([back.searchParams.get('gmailConnect'), back.searchParams.get('reason')], ['failed', 'ANOTHER_INSTANCE_ACTIVE']);
      assert.equal(mock.calls.filter(x => x.op === 'exchangeCode').length, exchanges, 'no code was exchanged');
    } finally { process.env.AQUA_GMAIL_SINGLE_INSTANCE = '1'; R.__setMirrorStatusForTests(null); }
  });

  test('R7 · one Gmail sync per owner: a second connection of the same owner is refused BUSY', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const slow = createInProcessSyncRunner({ service: { sync: async () => { await gate; } }, log: quiet });
    const principal = { userId: 'rel-busy' };
    assert.deepEqual(slow.start({ principal, connectionId: 'conn_00000000000000000001' }), { started: true, running: true });
    assert.deepEqual(slow.start({ principal, connectionId: 'conn_00000000000000000001' }), { started: false, running: true });
    assert.throws(() => slow.start({ principal, connectionId: 'conn_00000000000000000002' }), e => e.code === 'BUSY');
    assert.deepEqual(slow.start({ principal: { userId: 'rel-other' }, connectionId: 'conn_00000000000000000002' }), { started: true, running: true }, 'other owners are independent');
    assert.equal(slow.isRunning('user:rel-busy', 'conn_00000000000000000002'), false);
    release();
    await slow.idle();
    // a sync that never finishes keeps the owner busy for any other connection (routes map BUSY to 409)
    const r = await (async () => {
      const blocked = createInProcessSyncRunner({ service: { sync: () => new Promise(() => {}) }, log: quiet });
      blocked.start({ principal: { userId: B.user }, connectionId: 'conn_00000000000000000009' });
      try { blocked.start({ principal: { userId: B.user }, connectionId: B.connectionId }); return null; } catch (e) { return e.code; }
    })();
    assert.equal(r, 'BUSY');
  });

  test('R8 · disconnect and account deletion remove the encrypted segments (raw and rollback)', async () => {
    assert.ok(ownerSegments(ownerOf(B.user)).length >= 1);
    const del = await call(`/connections/${B.connectionId}`, { sid: 'b', method: 'DELETE' });
    assert.equal(del.status, 200, del.text);
    assert.equal(gmailObjects(ownerOf(B.user)).length, 0);
    assert.deepEqual(ownerSegments(ownerOf(B.user)), [], 'B\'s segments are gone');
    assert.equal((await call('/gmail/intelligence/overview', { sid: 'b' })).body.counts.items, 0);

    assert.ok(ownerSegments(ownerOf(A.user)).some(n => n.startsWith(raw.ROLLBACK_PREFIX)), 'A holds raw and rollback segments');
    const { purgeOwnerData } = await import('../../account/accountPurge.js');
    await purgeOwnerData({ userId: A.user });
    assert.equal(gmailObjects(ownerOf(A.user)).length, 0);
    assert.deepEqual(ownerSegments(ownerOf(A.user)), [], 'A\'s raw and rollback segments are gone');
    await ukoStore.flushUKOStore();
    assert.deepEqual(filesContaining(legacyBodies), []);
    assert.deepEqual(egress, [], 'no network egress');
  });

  test('R9 · productionConnectDeps wires the release: storage on, preflight and status on the deps', async () => {
    _resetProductionConnectDepsForTests();
    const env = {
      AQUA_GMAIL_CONNECT: 'on', AQUA_GMAIL_CLIENT_ID: '1-a.apps.googleusercontent.com', AQUA_GMAIL_CLIENT_SECRET: 'secret-rel-123',
      AQUA_GMAIL_REDIRECT_URI: REDIRECT, APP_URL: ORIGIN, NODE_ENV: 'production', AQUA_CONNECTOR_KEY: crypto.randomBytes(32).toString('base64'),
    };
    const deps = await productionConnectDeps(env, quiet);
    try {
      assert.equal(typeof deps.gmailProblem, 'function');
      assert.equal(deps.gmailProblem(ownerOf(C.user))?.code, 'SINGLE_INSTANCE_REQUIRED', 'the deps\' env has no single-instance declaration');
      assert.equal(deps.gmailStatus(ownerOf(C.user)).reason, 'SINGLE_INSTANCE_REQUIRED');
      assert.equal(raw.rawSidecarEnabled() && raw.rollbackSidecarEnabled(), true);
    } finally { _resetProductionConnectDepsForTests(); }
  });
});
