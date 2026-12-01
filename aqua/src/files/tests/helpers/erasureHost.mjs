#!/usr/bin/env node
/**
 * TEST ONLY — one "application host" (a deploy of the API) for the Gmail mirror-erasure and
 * extraction-generation tests.
 *
 *   node erasureHost.mjs '<json list of ops>'
 *
 * The parent sets AQUA_DATA_DIR (this host's own disk: a NEW directory = a fresh Render disk)
 * and ERASURE_FAKE_MONGO (the shared file-backed fake mirror). The fake is installed BEFORE
 * dataDir.js is imported, so boot hydrates from it exactly as production hydrates from Atlas.
 * MOCK Gmail only (connect/testing/mockGmailTransport.js); no network, no real Mongo.
 *
 * Ops (results printed as JSON on the last stdout line):
 *   { op: 'seedGmail', user, n, words }      connect a MOCK Gmail account and sync n messages
 *   { op: 'seedUpload', user, n, bytes }     n ordinary uploads (must survive every Gmail erasure)
 *   { op: 'flush' }                          flush the UKO store and let the mirror settle
 *   { op: 'deleteSource', user, sourceId }   files/externalSources.deleteExternalSource (what disconnect calls)
 *   { op: 'disconnect', user }               connectService.disconnect of the connection seeded in THIS host
 *   { op: 'purgeAccount', user }             account/accountPurge.purgeOwnerData
 *   { op: 'list', user }                     the owner's objects: { gmail, uploads }
 *   { op: 'status' }                         mirror status (shrink guard, blocked files)
 *   { op: 'downgradeGmail', user }           make stored records look like an older extraction
 *                                            (extractor 1.0.0, statements dropped — the real mailbox's state)
 *   { op: 'activate', user, sourceId, at }   connect/gmail/emailGenerations.activateExtraction
 *   { op: 'rollback', user, sourceId }       … rollbackExtraction
 *   { op: 'checkGen' }                       … checkGenerations
 *   { op: 'genStatus', user, sourceId }      … extractionStatus
 *   { op: 'counts', user }                   statements + generation stamps of the owner's Gmail records
 *   { op: 'failpoint', name, action }        emailGenerations.__setFailpointForTests
 *   { op: 'forgeExtractor', every }       simulate an extractor bug (a quote not in the message)
 *   { op: 'genWait', ms }                    emailGenerations.__setMirrorWaitForTests
 *   { op: 'parallel', ops: [...] }           run ops concurrently (results in order)
 *   { op: 'call', module, fn, args }         call an exported function (relative to src/)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { fileBackedMongo } from './fileBackedMongo.mjs';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const imp = rel => import(pathToFileURL(path.join(src, rel)).href);
// LIVE mode (ERASURE_MONGO_URI = a disposable LOCAL MongoDB database aqua_disposable_*): the
// mirror's REAL connect path runs (driver, canary, writer lease, CAS) instead of the fake.
// ERASURE_IMPORT=1 replaces the collection with the JSON file first (a test's tampering); after
// the ops the collection is dumped to that file (content scans). ERASURE_FAKE_DOWN=1 in live mode
// points the mirror at a port where nothing listens: a real driver-level outage.
const LIVE = process.env.ERASURE_MONGO_URI || '';
let liveConn = null, liveCol = null;
if (LIVE) {
  const u = new URL(LIVE);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname) || !/^\/aqua_disposable_[a-z0-9_]+$/.test(u.pathname)) throw new Error('ERASURE_MONGO_URI must be a local aqua_disposable_* database');
  const mongoose = (await import('mongoose')).default;
  liveConn = await mongoose.createConnection(LIVE, { serverSelectionTimeoutMS: 5000 }).asPromise();
  liveCol = liveConn.db.collection('aqua_kv');
  // The platform's default connection (connection records: createMongoConnectionStore) — the
  // same disposable database. With Postgres configured a process-local store is refused (right).
  await mongoose.connect(LIVE, { serverSelectionTimeoutMS: 5000 });
  if (process.env.ERASURE_IMPORT === '1' && fs.existsSync(process.env.ERASURE_FAKE_MONGO)) {
    const docs = Object.values(JSON.parse(fs.readFileSync(process.env.ERASURE_FAKE_MONGO, 'utf8')));
    await liveCol.deleteMany({});
    if (docs.length) await liveCol.insertMany(docs);
  }
  process.env.MONGO_URI = process.env.ERASURE_FAKE_DOWN === '1' ? `mongodb://127.0.0.1:1${u.pathname}` : LIVE;   // nothing listens on :1
  process.env.AQUA_MIRROR_ROLE = 'writer';
  delete process.env.AQUA_DISABLE_MONGO_MIRROR;
} else {
  process.env.MONGO_URI = '';
}

const mirror = await imp('core/mongoMirror.js');
if (!LIVE) { globalThis.__fakeMongo = fileBackedMongo(process.env.ERASURE_FAKE_MONGO, { down: process.env.ERASURE_FAKE_DOWN === '1' }); mirror.__setCollectionForTests(globalThis.__fakeMongo, { sync: 'pending' }); }
mirror.__setRetryDelayForTests(5);
await imp('core/dataDir.js');                         // boot: hydrateFromMongo(DATA_DIR) against the fake

const ukoStore = await imp('files/ukoStore.js');
// Phase 4F prototype: the raw-content sidecar ON for this host (ERASURE_SIDECAR_KEY = 32-byte hex test key).
const rawSidecar = await imp('files/rawSidecar.js');
if (process.env.ERASURE_SIDECAR_KEY) {
  const { createCredentialVault } = await imp('connect/credentialVault.js');
  // Phase 4G prototype: ERASURE_ROLLBACK_STORE=1 → previous generations go to the encrypted rollback
  // store; ERASURE_SIDECAR_PREV_KEYS = comma-separated previous (decrypt-only) keys — a rotation.
  const previousKeys = (process.env.ERASURE_SIDECAR_PREV_KEYS || '').split(',').filter(Boolean).map(h => Buffer.from(h, 'hex'));
  rawSidecar.enableRawSidecar({ vault: createCredentialVault({ key: Buffer.from(process.env.ERASURE_SIDECAR_KEY, 'hex'), previousKeys }), rollback: process.env.ERASURE_ROLLBACK_STORE === '1' });
}
const external = await imp('files/externalSources.js');
const { runWithDataClass } = await imp('core/egressGuard.js');

const ops = JSON.parse(process.argv[2] ?? '[]');
const settle = async () => { for (let i = 0; i < 40; i++) { await mirror.__settleForTests(); await new Promise(r => setTimeout(r, 5)); } };
const services = new Map();
const STATEMENTS = new Set(['commitment', 'task', 'deadline', 'decision', 'event', 'date', 'project']);
const gmailOf = user => runWithDataClass('external:gmail', () => ukoStore.listUKOs(`user:${user}`, { limit: 100_000, includeRestricted: true })).filter(u => u.dataClass === 'external:gmail');
// Live mode shares one disposable Postgres across worlds; an account purge leaves a durable
// deletion marker, so each world gets its own owner ids (content markers keep the plain names).
const U = u => (process.env.ERASURE_USER_SUFFIX ? `${u}-${process.env.ERASURE_USER_SUFFIX}` : u);
const gen = () => imp('connect/gmail/emailGenerations.js');

// (Not connect/tests/testkit.js: it rewrites process.env on import.)
const prov = await imp('embeddings/embeddingProvider.js');
prov.__setEmbedderForTests(async texts => texts.map(() => new Array(32).fill(0)));   // offline; Gmail never embeds anyway
async function gmailService() {
  const { createConnectorRegistry } = await imp('connect/registry.js');
  const { createMemoryConnectionStore } = await imp('connect/connectionStore.js');
  const { createCredentialVault } = await imp('connect/credentialVault.js');
  const { createConnectService } = await imp('connect/connectService.js');
  const { createGmailConnector } = await imp('connect/gmail/gmailConnector.js');
  const { createMockGmailService } = await imp('connect/testing/mockGmailTransport.js');
  const mock = createMockGmailService({ now: Date.now });
  const registry = createConnectorRegistry({ allowTestOnly: true });
  registry.register(createGmailConnector({ transport: mock.transport }));
  const { createMongoConnectionStore } = await imp('connect/connectionStore.js');
  const service = createConnectService({ registry, store: LIVE ? createMongoConnectionStore() : createMemoryConnectionStore(), vault: createCredentialVault({ key: crypto.randomBytes(32) }), log: { log() {}, warn() {} }, retry: { sleep: async () => {}, baseMs: 0 } });
  return { mock, service };
}

function corruptRollbackEntries(limit = Infinity) {
  let n = 0;
  for (const f of rawSidecar.listSegmentFiles().filter(x => path.basename(x).startsWith(rawSidecar.ROLLBACK_PREFIX))) {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const e of Object.values(d.data.entries)) {
      if (n >= limit) break;
      const ct = Buffer.from(e.ct, 'base64'); ct[0] ^= 0xff; e.ct = ct.toString('base64'); n++;
    }
    fs.writeFileSync(f, JSON.stringify(d));
  }
  rawSidecar._dropSegmentCacheForTests();
  return n;
}
/** Phase 4K: the source an op names, or the one seeded (under its alias) in THIS host. */
const srcOf = o => o.sourceId ?? services.get(o.as ?? o.user)?.sourceId;
async function runOp(o) {
  if (o.op === 'seedGmail') {
    const F = await imp('connect/testing/gmailFixtures.js');
    const { principalForServerJob } = await imp('connect/principal.js');
    const { mock, service } = await gmailService();
    const acct = `acct-${crypto.randomBytes(3).toString('hex')}@example.test`;
    const filler = Array.from({ length: o.words ?? 120 }, (_, k) => `word${k}`).join(' ');
    // o.links: tracking-style links per message — the real mailbox's density is ≈ 6 items per
    // message, mostly `document` links (8,425 items over 1,367 messages; 6,648 of them links).
    const links = i => Array.from({ length: o.links ?? 0 }, (_, k) => `https://t.example.com/c/${i}/${k}/${'aZ9'.repeat(12)}?utm_source=mail&utm_medium=email&id=${i}${k}`).join('\n');
    for (let i = 0; i < o.n; i++) {
      mock.addMessage(acct, F.buildMessage({
        id: `18c${String(i).padStart(13, '0')}`, threadId: `th${i % 7}`, date: new Date(Date.UTC(2026, 5, 1) + i * 60_000).toUTCString(),
        headers: { From: 'Priya <priya@acme.example>', To: 'Raj <raj@acme.example>', Subject: `Subject ${i}`, 'Message-ID': `<m${i}@acme>` },
        text: `GMAILSECRET-${i} I'll send the signed contract by Friday. ${filler}${o.links ? `\n${links(i)}` : ''}${o.rawMarker ? `\n${o.rawMarker}${i}x` : ''}`,
      }));
    }
    if (o.failFetch) mock.failNext('getMessage', 400, o.failFetch);   // fetches that fail: recorded in lastSync.failed
    const principal = principalForServerJob(U(o.user));
    const conn = await service.connect({ principal, connectorId: 'gmail', input: { code: mock.authorizeCode(acct) } });
    let r;
    for (let k = 0; k < 20; k++) { r = await service.sync({ principal, connectionId: conn.connectionId }); if (!r.lastSync?.more) break; }
    services.set(o.as ?? o.user, { service, principal, connectionId: conn.connectionId, sourceId: `gmail:${conn.connectionId}`, mock, acct, F, filler, next: o.n });
    return { sourceId: `gmail:${conn.connectionId}`, connectionId: conn.connectionId, imported: r?.lastSync?.counts ?? null };
  }
  if (o.op === 'syncAgain') {
    // New mail arrives at the same (mock) account; the existing connection syncs it.
    const s = services.get(o.user);
    for (let i = s.next; i < s.next + o.add; i++) {
      s.mock.addMessage(s.acct, s.F.buildMessage({ id: `18c${String(i).padStart(13, '0')}`, threadId: `th${i % 7}`, date: new Date(Date.UTC(2026, 5, 1) + i * 60_000).toUTCString(),
        headers: { From: 'Priya <priya@acme.example>', To: 'Raj <raj@acme.example>', Subject: `Subject ${i}`, 'Message-ID': `<m${i}@acme>` }, text: `GMAILSECRET-${i} I'll send the signed contract by Friday. ${s.filler}${o.rawMarker ? `
${o.rawMarker}${i}x` : ''}` }));
    }
    s.next += o.add;
    const r = await s.service.sync({ principal: s.principal, connectionId: s.connectionId }).catch(err => ({ error: String(err?.code ?? err?.message ?? err) }));
    return { state: r.lastSync?.state ?? null, created: r.lastSync?.counts?.created ?? null, failed: r.lastSync?.counts?.failed ?? null, status: r.status ?? null, aborted: r.aborted ?? false, ...(r.error ? { syncError: r.error } : {}) };
  }
  if (o.op === 'seedUpload') {
    for (let i = 0; i < o.n; i++) {
      ukoStore.saveUKO({ id: crypto.randomUUID(), owner: `user:${U(o.user)}`, dataClass: 'upload', provenance: { uploadedAt: Date.now() }, sourceFile: { name: `n${i}.md`, ext: '.md', bytes: 5, hash: `h-${o.user}-${i}` }, fileType: 'document', rawContent: `UPLOADKEEP-${o.user}-${i} ${'u'.repeat(o.bytes ?? 2000)}` });
    }
    return { n: o.n };
  }
  if (o.op === 'flush') { await ukoStore.flushUKOStore(); await settle(); return {}; }
  if (o.op === 'deleteSource') {
    const r = await external.deleteExternalSource(`user:${U(o.user)}`, o.sourceId);
    await settle();
    return { complete: r.complete, removedUkos: r.removed?.ukos ?? null, errors: r.errors, mirror: r.mirror ?? null };
  }
  if (o.op === 'disconnect') {
    const s = services.get(o.user);
    const r = await s.service.disconnect({ principal: s.principal, connectionId: s.connectionId });
    await settle();
    return { deleted: r.deleted, knowledgeRemoved: r.knowledgeRemoved, remaining: r.remaining ?? null };
  }
  if (o.op === 'purgeAccount') {
    const { purgeOwnerData } = await imp('account/accountPurge.js');
    const r = await purgeOwnerData({ userId: U(o.user) });
    await settle();
    return { ukos: r.ukos, errors: (r.errors ?? []).map(e => String(e.step ?? e).slice(0, 80)), ukoErasure: r.ukoErasure ?? null };
  }
  if (o.op === 'list') {
    const all = runWithDataClass('external:gmail', () => ukoStore.listUKOs(`user:${U(o.user)}`, { limit: 100_000, includeRestricted: true }));
    return { gmail: all.filter(u => u.dataClass === 'external:gmail').length, uploads: all.filter(u => u.dataClass === 'upload').length };
  }
  if (o.op === 'status') {
    const s = mirror.getMirrorStatus();
    return { shrinkGuard: s.shrinkGuard, blocked: s.sync?.blocked ?? [], recoveryRequired: s.sync?.recoveryRequired ?? null };
  }
  if (o.op === 'downgradeGmail') {
    let n = 0;
    for (const u of gmailOf(U(o.user))) {
      const r = u.emailUnderstanding;
      u.emailUnderstanding = { ...r, extractor: { ...r.extractor, version: '1.0.0' }, items: r.items.filter(i => !STATEMENTS.has(i.type)) };
      delete u.emailUnderstanding.generation; delete u.emailUnderstanding.reextraction;
      if (o.prevMarker) u.emailUnderstanding.probe = `${o.prevMarker}${n}x`;   // Phase 4H: exists only in this (soon previous) generation
      delete u.emailUnderstandingPrevious;
      ukoStore.saveUKO(u); n++;
    }
    await ukoStore.flushUKOStore(); await settle();
    return { downgraded: n };
  }
  if (o.op === 'rawCheck') {
    // Every Gmail object's text: resident or a sidecar reference; loaded and verified on demand.
    const objs = gmailOf(U(o.user));
    const { createHash } = await import('node:crypto');
    let resident = 0, refs = 0, loaded = 0; const failures = {};
    for (const u of objs) {
      if (typeof u.rawContent === 'string') resident++;
      if (u.rawRef) refs++;
      try { const t = rawSidecar.loadRaw(u); if (u.rawRef && createHash('sha256').update(t).digest('hex') !== u.rawRef.sha) throw new Error('sha'); loaded++; }
      catch (err) { const k = String(err?.message ?? err).slice(0, 80); failures[k] = (failures[k] ?? 0) + 1; }
    }
    const segs = rawSidecar.listSegmentFiles();
    const plainInSegments = segs.some(f => fs.readFileSync(f, 'utf8').includes(o.marker ?? 'GMAILSECRET-'));
    return { objects: objs.length, resident, refs, loaded, failures, segments: segs.length, plainInSegments };
  }
  if (o.op === 'rawAttack') {
    // Cross-owner / swapped / stale references and a transplanted ciphertext must not resolve.
    const a = gmailOf(U(o.user))[0], b = gmailOf(U(o.other))[0];
    const tryLoad = u => { try { rawSidecar.loadRaw(u); return 'LOADED'; } catch (err) { return String(err?.message ?? err); } };
    const out = {};
    out.otherOwnersSegment = tryLoad({ ...a, rawRef: { ...a.rawRef, seg: b.rawRef.seg } });
    out.staleSha = tryLoad({ ...a, rawRef: { ...a.rawRef, sha: '0'.repeat(64) } });
    const seg = path.join(process.env.AQUA_DATA_DIR, a.rawRef.seg);
    const segB = path.join(process.env.AQUA_DATA_DIR, b.rawRef.seg);
    const da = JSON.parse(fs.readFileSync(seg, 'utf8')), db = JSON.parse(fs.readFileSync(segB, 'utf8'));
    const keep = da.data.entries[a.id];
    da.data.entries[a.id] = { ...db.data.entries[b.id], sha: a.rawRef.sha };     // b's ciphertext under a's id
    fs.writeFileSync(seg, JSON.stringify(da));
    rawSidecar._resetRawSidecarForTests();
    const { createCredentialVault } = await imp('connect/credentialVault.js');
    rawSidecar.enableRawSidecar({ vault: createCredentialVault({ key: Buffer.from(process.env.ERASURE_SIDECAR_KEY, 'hex') }) });
    out.transplantedCiphertext = tryLoad(a);
    da.data.entries[a.id] = keep; fs.writeFileSync(seg, JSON.stringify(da));
    rawSidecar._resetRawSidecarForTests();
    rawSidecar.enableRawSidecar({ vault: createCredentialVault({ key: crypto.randomBytes(32) }) });
    out.wrongKey = tryLoad(a);
    rawSidecar._resetRawSidecarForTests();
    rawSidecar.enableRawSidecar({ vault: createCredentialVault({ key: Buffer.from(process.env.ERASURE_SIDECAR_KEY, 'hex') }) });
    rawSidecar.noteLoaded(new Map([...[U(o.user), U(o.other)].map(x => [`user:${x}`, new Map(gmailOf(x).map(u => [u.id, u]))])]));
    out.restored = tryLoad(a);
    return out;
  }
  if (o.op === 'deleteOneResource') {
    // What a sync does when one message is gone at the source (files/externalSources.deleteExternalResource).
    const ownerId = `user:${U(o.user)}`;
    const held = runWithDataClass('external:gmail', () => external.listExternalResources(ownerId, o.sourceId));
    const victim = held[0];
    const r = await external.deleteExternalResource(ownerId, o.sourceId, victim.externalId);
    await ukoStore.flushUKOStore();
    await (await imp('files/ukoErasure.js')).scrubEverywhere();
    await settle();
    return { complete: r.complete, removedUkos: r.removed?.ukos ?? null, victimUko: victim.ukoId };
  }
  if (o.op === 'segmentFiles') return { files: rawSidecar.listSegmentFiles().map(f => path.basename(f)) };
  if (o.op === 'referenceRecords') {
    // The Phase 4C reference: emailReextraction.reextractUko on each stored object (one at a time,
    // no batching, no store write), stamped with the generation id — what activation must produce.
    const { createHash } = await import('node:crypto');
    const { reextractUko } = await imp('connect/gmail/emailReextraction.js');
    const { generationId } = await gen();
    const { sourcePrefixes } = await imp('files/externalIdentity.js');
    const ownerId = `user:${U(o.user)}`;
    const gid = generationId({ ownerId, ukoPrefix: sourcePrefixes(o.sourceId).ukoPrefix, at: o.at });
    const objs = gmailOf(U(o.user)).sort((a, b) => (a.id < b.id ? -1 : 1));
    const recs = objs.map(u => { const r = reextractUko({ ...u, rawContent: rawSidecar.loadRaw(u) }, { at: o.at }); return r.ok ? JSON.stringify({ ...r.record, generation: gid }) : JSON.stringify(u.emailUnderstanding); });
    return { records: createHash('sha256').update(recs.join(String.fromCharCode(10))).digest('hex').slice(0, 16), n: objs.length };
  }
  if (o.op === 'fingerprint') {
    // Digest of every Gmail record of the owner (sorted by id) and of every upload object — equivalence checks.
    const { createHash } = await import('node:crypto');
    const h = x => createHash('sha256').update(x).digest('hex').slice(0, 16);
    const objs = gmailOf(U(o.user)).sort((a, b) => (a.id < b.id ? -1 : 1));
    const all = runWithDataClass('external:gmail', () => ukoStore.listUKOs(`user:${U(o.user)}`, { limit: 1e6, includeRestricted: true }));
    const uploads = all.filter(u => u.dataClass === 'upload').sort((a, b) => (a.id < b.id ? -1 : 1));
    return { records: h(objs.map(u => JSON.stringify(u.emailUnderstanding)).join(String.fromCharCode(10))), recordsNoMeta: h(objs.map(u => { const { reextraction, ...r } = u.emailUnderstanding ?? {}; void reextraction; return JSON.stringify(r); }).join(String.fromCharCode(10))),
      previous: h(objs.map(u => JSON.stringify(u.emailUnderstandingPrevious ?? null)).join(String.fromCharCode(10))), uploads: h(uploads.map(u => JSON.stringify(u)).join(String.fromCharCode(10))), n: objs.length, nUploads: uploads.length };
  }
  if (o.op === 'counts') {
    const objs = gmailOf(U(o.user));
    const stamps = {};
    for (const u of objs) { const g = u.emailUnderstanding?.generation ?? 'unstamped'; stamps[g] = (stamps[g] ?? 0) + 1; }
    return { objects: objs.length, statements: objs.reduce((n, u) => n + u.emailUnderstanding.items.filter(i => STATEMENTS.has(i.type)).length, 0), stamps,
      extractors: [...new Set(objs.map(u => u.emailUnderstanding.extractor?.version))], withPrevious: objs.filter(u => u.emailUnderstandingPrevious).length };
  }
  if (o.op === 'activate') { const r = await (await gen()).activateExtraction({ ownerId: `user:${U(o.user)}`, sourceId: o.sourceId ?? services.get(o.user)?.sourceId, at: o.at ?? null, ...(o.batchSize ? { batchSize: o.batchSize } : {}) }); await settle(); return r; }
  if (o.op === 'rollback') { const r = await (await gen()).rollbackExtraction({ ownerId: `user:${U(o.user)}`, sourceId: o.sourceId }); await settle(); return r; }
  if (o.op === 'checkGen') { const r = await (await gen()).checkGenerations(); await settle(); return { results: r }; }
  // a snapshot: the status holds the journal's own objects, and timers running later (retries) must not change what this op saw
  if (o.op === 'genStatus') return structuredClone((await gen()).extractionStatus({ ownerId: `user:${U(o.user)}`, sourceId: srcOf(o) }));
  if (o.op === 'failpoint') {
    // action 'plantStale' (Phase 4K): a local copy holding a SUPERSEDED (non-live) object of the
    // source — no plaintext fields at all — appears after the copy rewrite; only the live-only scan catches it
    const stalePrefix = o.action === 'plantStale' ? (await imp('files/externalIdentity.js')).sourcePrefixes(srcOf(o)).ukoPrefix : null;
    // action 'corruptRollback': at that point, flip one byte of every rollback entry's ciphertext on disk.
    // action 'plantLateCopy' (Phase 4I): a local copy holding plaintext appears after the copy
    // rewrite and before the final scan — only the scan can catch it
    const action = o.action === 'corruptRollback' ? () => corruptRollbackEntries()
      : o.action === 'mirrorDown' ? () => { if (globalThis.__fakeMongo) globalThis.__fakeMongo.down = true; }   // Phase 4I (fake mirror only)
      : o.action === 'plantStale' ? () => {
        const u = { id: `${stalePrefix}zzsuperseded`, owner: `user:${U(o.user)}`, dataClass: 'external:gmail', fileType: 'email' };
        fs.writeFileSync(path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json.local-late'), JSON.stringify({ __aqua: { schema: 1 }, data: { owners: { [u.owner]: { [u.id]: u } }, cache: {} } }));
      }
      : o.action === 'plantLateCopy' ? () => {
        const u = { ...gmailOf(U(o.user))[0], rawContent: 'LATE-PLAINTEXT' };
        fs.writeFileSync(path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json.local-late'), JSON.stringify({ __aqua: { schema: 1 }, data: { owners: { [`user:${U(o.user)}`]: { [u.id]: u } }, cache: {} } }));
      } : (o.action ?? 'throw');
    (await gen()).__setFailpointForTests(o.name, action); return {};
  }
  if (o.op === 'prevCheck') {
    // Phase 4G: every Gmail object's previous generation — resident slot or rollback reference — loaded and verified.
    const { createHash } = await import('node:crypto');
    const objs = gmailOf(U(o.user)).sort((a, b) => (a.id < b.id ? -1 : 1));
    let resident = 0, refs = 0, loaded = 0; const failures = {}; const recs = [];
    for (const u of objs) {
      if (u.emailUnderstandingPrevious) resident++;
      if (u.previousRef) refs++;
      try {
        const r = u.previousRef ? rawSidecar.loadPrevious(u, u.previousRef) : (u.emailUnderstandingPrevious ?? null);
        recs.push(JSON.stringify(r)); if (u.previousRef) loaded++;
      } catch (err) { const k = String(err?.message ?? err).slice(0, 80); failures[k] = (failures[k] ?? 0) + 1; recs.push('UNAVAILABLE'); }
    }
    const segs = rawSidecar.listSegmentFiles().filter(f => path.basename(f).startsWith(rawSidecar.ROLLBACK_PREFIX));
    let entries = 0, stash = 0; const kinds = new Set();
    for (const f of segs) { const d = JSON.parse(fs.readFileSync(f, 'utf8')).data; for (const [k, e] of Object.entries(d.entries)) { entries++; if (k.includes('|stash:')) stash++; kinds.add(e.kind); } }
    const plain = segs.some(f => fs.readFileSync(f, 'utf8').includes(o.marker ?? 'GMAILSECRET-'));
    return { objects: objs.length, resident, refs, loaded, failures, segments: segs.length, entries, stash, kinds: [...kinds],
      plainInSegments: plain, previous: createHash('sha256').update(recs.join(String.fromCharCode(10))).digest('hex').slice(0, 16) };
  }
  if (o.op === 'prevAttack') {
    // Cross-owner, cross-connection, cross-object, stale and cross-kind (raw ↔ rollback) references must not resolve.
    const a = gmailOf(U(o.user)).find(u => u.previousRef);
    const b = gmailOf(U(o.other)).find(u => u.previousRef);
    const sib = gmailOf(U(o.user)).find(u => u.previousRef && u.previousRef.seg !== a.previousRef.seg) ?? null;
    const tryLoad = (u, ref) => { try { rawSidecar.loadPrevious(u, ref); return 'LOADED'; } catch (err) { return String(err?.message ?? err); } };
    const tryRaw = (u, ref) => { try { rawSidecar.loadRaw({ ...u, rawRef: ref }); return 'LOADED'; } catch (err) { return String(err?.message ?? err); } };
    const out = {};
    out.otherOwnersSegment = tryLoad(a, { ...a.previousRef, seg: b.previousRef.seg });
    out.otherOwnersRef = tryLoad(a, b.previousRef);
    out.otherConnection = sib ? tryLoad(a, { ...a.previousRef, seg: sib.previousRef.seg }) : null;
    const other = gmailOf(U(o.user)).find(u => u.previousRef && u.id !== a.id && u.previousRef.seg === a.previousRef.seg);
    out.otherObjectsRef = tryLoad(a, other.previousRef);
    out.staleSha = tryLoad(a, { ...a.previousRef, sha: '0'.repeat(64) });
    out.wrongGeneration = tryLoad(a, { ...a.previousRef, gen: 'g-forged' });
    out.rawRefAsPrevious = tryLoad(a, { ...a.rawRef, kind: 'prev', key: a.id + '|sync' });
    out.previousAsRaw = tryRaw(a, { v: 1, seg: a.previousRef.seg, sha: a.previousRef.sha, bytes: 1 });
    // transplant: a's RAW entry (purpose 'content', same owner/connection) placed under a's rollback key
    const rollSeg = path.join(process.env.AQUA_DATA_DIR, a.previousRef.seg), rawSeg = path.join(process.env.AQUA_DATA_DIR, a.rawRef.seg);
    const dr = JSON.parse(fs.readFileSync(rollSeg, 'utf8')), dw = JSON.parse(fs.readFileSync(rawSeg, 'utf8'));
    const keep = dr.data.entries[a.previousRef.key];
    dr.data.entries[a.previousRef.key] = { ...dw.data.entries[a.id], kind: 'prev', gen: keep.gen, sha: a.previousRef.sha };
    fs.writeFileSync(rollSeg, JSON.stringify(dr)); rawSidecar._dropSegmentCacheForTests();
    out.rawCiphertextTransplanted = tryLoad(a, a.previousRef);
    // transplant: another object's rollback ciphertext under a's key (the AAD names the object and generation)
    dr.data.entries[a.previousRef.key] = { ...dr.data.entries[other.previousRef.key], sha: a.previousRef.sha };
    fs.writeFileSync(rollSeg, JSON.stringify(dr)); rawSidecar._dropSegmentCacheForTests();
    out.otherObjectsCiphertext = tryLoad(a, a.previousRef);
    dr.data.entries[a.previousRef.key] = keep; fs.writeFileSync(rollSeg, JSON.stringify(dr)); rawSidecar._dropSegmentCacheForTests();
    out.restored = tryLoad(a, a.previousRef);
    return out;
  }
  // ── Phase 4H: existing-store migration ──
  if (o.op === 'migrate') {
    const m = await imp('connect/gmail/emailStorageMigration.js');
    const r = await m.migrateGmailStorage({ ownerId: `user:${U(o.user)}`, sourceId: o.sourceId, ...(o.batchSize ? { batchSize: o.batchSize } : {}) });
    await settle();
    return r;
  }
  if (o.op === 'migStatus') return (await imp('connect/gmail/emailStorageMigration.js')).storageMigrationStatus({ ownerId: `user:${U(o.user)}`, sourceId: o.sourceId });
  if (o.op === 'checkMig') { const r = await (await imp('connect/gmail/emailStorageMigration.js')).checkStorageMigrations(); await settle(); return { results: r }; }
  if (o.op === 'migFailpoint') {
    // action 'plantPlainLocal': the written store file gets one object's plaintext back (a write
    // that did not hold the migrated objects) — the commit's local verification must catch it.
    // action 'plantLateCopy': a local copy holding one object's plaintext appears AFTER the scrub
    // pass (an old instance's write landing late) — only the final privacy scan can see it.
    // action 'plantOwnPidTemp': a plaintext temp file named with THIS process's pid but written
    // before it started — what a crashed predecessor leaves in a container (every process pid 1).
    if (o.action === 'plantOwnPidTemp') {
      (await imp('connect/gmail/emailStorageMigration.js')).__setMigrationFailpointForTests(o.name, () => {
        const dir = process.env.AQUA_DATA_DIR;
        const f = path.join(dir, `..aqua-uko.json.tmp.${process.pid}.7`);
        fs.copyFileSync(path.join(dir, '.aqua-uko.json'), f);
        const old = new Date(Date.now() - 3_600_000);
        fs.utimesSync(f, old, old);
      });
      return {};
    }
    if (o.action === 'plantLateCopy') {
      (await imp('connect/gmail/emailStorageMigration.js')).__setMigrationFailpointForTests(o.name, () => {
        const objs = gmailOf(U(o.user));
        const u = { ...objs[0], rawContent: 'LATE-PLAINTEXT' };
        const body = JSON.stringify({ __aqua: { schema: 1 }, data: { owners: { [`user:${U(o.user)}`]: { [u.id]: u } }, cache: {} } });
        fs.writeFileSync(path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json.local-late'), body);
      });
      return {};
    }
    const action = o.action === 'plantPlainLocal' ? () => {
      const f = path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json');
      const t = fs.readFileSync(f, 'utf8');
      fs.writeFileSync(f, t.replace('"rawRef":', '"rawContent":"PLANTED","rawRef":'));
    } : (o.action ?? 'throw');
    (await imp('connect/gmail/emailStorageMigration.js')).__setMigrationFailpointForTests(o.name, action); return {};
  }
  if (o.op === 'migWait') { (await imp('connect/gmail/emailStorageMigration.js')).__setMigrationMirrorWaitForTests(o.ms); return {}; }
  if (o.op === 'privacyScan') {
    const { sourcePrefixes } = await imp('files/externalIdentity.js');
    return (await imp('connect/gmail/emailStorageMigration.js')).privacyScan(`user:${U(o.user)}`, sourcePrefixes(o.sourceId).ukoPrefix);
  }
  if (o.op === 'diskScan') {
    // Every file in this host's data dir: which contain each marker as PLAINTEXT (ciphertext never matches).
    const out = {};
    for (const mk of o.markers) out[mk] = [];
    for (const n of fs.readdirSync(process.env.AQUA_DATA_DIR)) {
      const f = path.join(process.env.AQUA_DATA_DIR, n);
      if (!fs.statSync(f).isFile()) continue;
      const t = fs.readFileSync(f, 'latin1');
      for (const mk of o.markers) if (t.includes(mk)) out[mk].push(n);
    }
    return { hits: out, files: fs.readdirSync(process.env.AQUA_DATA_DIR) };
  }
  if (o.op === 'plantLocal') {
    // Local copies an old deploy could have left: a recovery copy of the CURRENT store, a corrupt
    // snapshot (optional), and a stale temp file of another process.
    const dir = process.env.AQUA_DATA_DIR, store = path.join(dir, '.aqua-uko.json');
    const body = fs.readFileSync(store, 'utf8');
    fs.writeFileSync(path.join(dir, '.aqua-uko.json.local-recovery-old'), body);
    fs.writeFileSync(path.join(dir, '..aqua-uko.json.tmp.99999.0'), body);
    fs.writeFileSync(path.join(dir, '..aqua-uko.json.mirror-99999-1'), body);
    if (o.corrupt) fs.writeFileSync(path.join(dir, '.aqua-uko.json.corrupt-1'), body.slice(0, Math.floor(body.length / 2)));
    return { planted: fs.readdirSync(dir).filter(n => n.includes('aqua-uko.json')) };
  }
  // ── Phase 4I: post-commit scrub ──
  if (o.op === 'scrubFailpoint') {
    // action 'mirrorDown': the (fake) mirror becomes unreachable at that point; otherwise throw/exit
    const action = o.action === 'mirrorDown' ? () => { if (globalThis.__fakeMongo) globalThis.__fakeMongo.down = true; } : (o.action ?? 'throw');
    (await imp('connect/gmail/emailStorageShared.js')).__setScrubFailpointForTests(o.name, action);
    return { live: !!LIVE };
  }
  if (o.op === 'tagActive') {
    // a marker that exists ONLY in the current active generation (its records): after a rollback
    // removes that generation, the marker must be nowhere in plaintext
    let n = 0;
    for (const u of gmailOf(U(o.user))) { u.emailUnderstanding = { ...u.emailUnderstanding, activeProbe: `${o.marker}${n}x` }; ukoStore.saveUKO(u); n++; }
    await ukoStore.flushUKOStore(); await settle();
    return { tagged: n };
  }
  if (o.op === 'copyShape') {
    // A local copy of the store: for the owner's Gmail objects, does each hold exactly the live
    // record and the live rollback reference (no plaintext)? (no content returned)
    const { createHash } = await import('node:crypto');
    const h = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    const live = new Map(gmailOf(U(o.user)).map(u => [u.id, u]));
    const f = path.join(process.env.AQUA_DATA_DIR, o.name);
    if (!fs.existsSync(f)) return { exists: false };
    const owners = (JSON.parse(fs.readFileSync(f, 'utf8')).data?.owners ?? {})[`user:${U(o.user)}`] ?? {};
    let objects = 0, sameRecord = 0, samePrevRef = 0, plain = 0;
    for (const [id, c] of Object.entries(owners)) {
      const l = live.get(id); if (!l) continue;
      objects++;
      if (h(c.emailUnderstanding) === h(l.emailUnderstanding)) sameRecord++;
      if ((c.previousRef?.sha ?? null) === (l.previousRef?.sha ?? null)) samePrevRef++;
      if (typeof c.rawContent === 'string' || c.emailUnderstandingPrevious != null) plain++;
    }
    return { exists: true, objects, sameRecord, samePrevRef, plain };
  }
  // ── Phase 4J: an account purge completing while an activation/rollback awaits the mirror ──
  if (o.op === 'purgeAt' || o.op === 'purgeAtScrubRename') {
    let done = false;
    const run = async label => {
      if (done || label !== (o.op === 'purgeAt' ? o.label : 'beforeLocalRename')) return;
      done = true;
      const { purgeOwnerData } = await imp('account/accountPurge.js');
      globalThis.__lastPurge = await purgeOwnerData({ userId: U(o.user) });   // runs to completion HERE, mid-operation
    };
    if (o.op === 'purgeAt') (await gen()).__setAwaitHookForTests(run);
    else (await imp('connect/gmail/emailStorageShared.js')).__setScrubAwaitHookForTests(run);
    return { armed: o.label ?? 'beforeLocalRename' };
  }
  // ── Phase 4L: an account purge completing while a SYNC import awaits (ingest, cleanup, flush) ──
  if (o.op === 'syncPurgeAt') {
    let done = false;
    const seen = (globalThis.__syncLabels = []);
    const run = async label => {
      seen.push(label);
      if (done || label !== o.label) return;
      done = true;
      const { purgeOwnerData } = await imp('account/accountPurge.js');
      globalThis.__lastPurge = await purgeOwnerData({ userId: U(o.user) });   // runs to completion HERE, mid-sync
      globalThis.__purgeLabel = label;
    };
    external.__setSyncAwaitHookForTests(run);
    (await imp('files/fileEngine.js')).__setIngestAwaitHookForTests(run);
    return { armed: o.label };
  }
  if (o.op === 'ingestUpload') {
    // an ordinary upload through the real ingest (fileEngine.ingestFiles), e.g. racing an account purge
    const { ingestFiles } = await imp('files/fileEngine.js');
    const r = await ingestFiles({ files: [{ name: o.name ?? 'notes.md', buffer: Buffer.from(o.text, 'utf8') }], ownerId: `user:${U(o.user)}`, deps: { skipUnderstanding: true } });
    return { statuses: r.results.map(x => x.status), errors: r.results.map(x => x.error ?? null) };
  }
  if (o.op === 'sleep') { await new Promise(r => setTimeout(r, o.ms)); return {}; }
  if (o.op === 'syncLabels') return { labels: [...new Set(globalThis.__syncLabels ?? [])], purgedAt: globalThis.__purgeLabel ?? null };
  if (o.op === 'connState') {
    // the seeded connection as the connect service sees it after the race (records, positions)
    const s = services.get(o.as ?? o.user);
    const list = await s.service.listConnections({ principal: s.principal }).catch(err => ({ error: String(err?.code ?? err?.message ?? err) }));
    return { connections: Array.isArray(list) ? list.length : list, listed: Array.isArray(list) ? list.map(c => ({ status: c.status, hasCheckpoint: c.checkpoint != null, hasFullSync: c.fullSync != null })) : null };
  }
  if (o.op === 'lastPurge') { const r = globalThis.__lastPurge; return r ? { ran: true, complete: r.ukoErasure?.complete === true, ukos: r.ukos, errors: r.errors } : { ran: false }; }
  if (o.op === 'segmentOwners') {
    // the owner recorded in every raw/rollback segment file on this disk (no content)
    const owners = {};
    for (const f of rawSidecar.listSegmentFiles()) { let ow = 'unreadable'; try { ow = JSON.parse(fs.readFileSync(f, 'utf8')).data.owner; } catch { /* reported as unreadable */ } owners[ow] = (owners[ow] ?? 0) + 1; }
    return { owners };
  }
  // ── Phase 4K: ordinary sync replacements ──
  if (o.op === 'probeRecords') {
    // The CURRENT versions of the first n messages of a source carry a marker in their record:
    // after those messages are replaced at the source, the marker exists only in the old versions.
    const { sourcePrefixes } = await imp('files/externalIdentity.js');
    const prefix = sourcePrefixes(srcOf(o)).ukoPrefix;
    const objs = gmailOf(U(o.user)).filter(u => u.id.startsWith(prefix)).sort((a, b) => String(a.provenance.external.externalId).localeCompare(String(b.provenance.external.externalId))).slice(0, o.n);
    for (const u of objs) { u.emailUnderstanding = { ...u.emailUnderstanding, oldVersionProbe: `${o.marker}${u.provenance.external.externalId}x` }; ukoStore.saveUKO(u); }
    await ukoStore.flushUKOStore(); await settle();
    (globalThis.__probed ??= {})[o.as ?? o.user] = objs.map(u => u.provenance.external.externalId);
    if (o.quiet) return { probed: objs.length, sourceId: srcOf(o), prefix };
    return { externalIds: objs.map(u => u.provenance.external.externalId), oldIds: objs.map(u => u.id), sourceId: srcOf(o), prefix };
  }
  if (o.op === 'snapshotBak') {
    // what a long-running process holds: its boot-time .bak (the store as it was then)
    const dir = process.env.AQUA_DATA_DIR;
    fs.copyFileSync(path.join(dir, '.aqua-uko.json'), path.join(dir, '.aqua-uko.json.bak'));
    return {};
  }
  if (o.op === 'preserveLiveCopy') {
    // a CHUNKED preserved copy of the live doc (its own parts) — the mirror then keeps superseded parts too
    const col = LIVE ? liveCol : globalThis.__fakeMongo;
    const live = await col.findOne({ _id: '.aqua-uko.json' });
    let body = live.json;
    if (live.chunked) { const parts = (await col.find({ part: true, of: live.partsOf ?? '.aqua-uko.json', gen: live.gen }).toArray()).sort((a, b) => a.i - b.i); body = parts.map(p => p.json).join(''); }
    const id = 'conflict/.aqua-uko.json/local-sync-old', gen = 7, k = 3, step = Math.ceil(body.length / k);
    for (let i = 0; i < k; i++) await col.updateOne({ _id: `${id}::part${gen}:${i}` }, { $set: { part: true, of: id, i, gen, json: body.slice(i * step, (i + 1) * step) } }, { upsert: true });
    await col.updateOne({ _id: id }, { $set: { conflict: true, localRecovery: true, of: '.aqua-uko.json', gen, chunked: true, parts: k, partsOf: id, bytes: body.length, json: null, preservedAt: Date.now() } }, { upsert: true });
    return { bytes: body.length, liveChunked: !!live.chunked };
  }
  if (o.op === 'replaceMessages') {
    // The source changes these messages (new content, or new labels): the next sync stores new versions.
    const s = services.get(o.as ?? o.user);
    for (const ext of o.externalIds ?? globalThis.__probed?.[o.as ?? o.user] ?? []) {
      const id = String(ext).replace(/^msg:/, '');   // the connector's external id is msg:<Gmail message id>
      if (o.mode === 'relabel') s.mock.relabel(s.acct, id, { add: ['STARRED'] });
      else {
        const i = Number(String(id).slice(3));
        s.mock.addMessage(s.acct, s.F.buildMessage({ id, threadId: `th${i % 7}`, date: new Date(Date.UTC(2026, 5, 1) + i * 60_000).toUTCString(),
          headers: { From: 'Priya <priya@acme.example>', To: 'Raj <raj@acme.example>', Subject: `Subject ${i}`, 'Message-ID': `<m${i}@acme>` }, text: `GMAILSECRET-${i} NEW VERSION ${o.tag ?? ''} ${s.filler}` }));
      }
    }
    // as many sync runs as the source needs (a large replacement spans several pages); counts summed
    let r; const counts = {};
    for (let k = 0; k < 200; k++) {
      r = await s.service.sync({ principal: s.principal, connectionId: s.connectionId }).catch(err => ({ error: String(err?.code ?? err?.message ?? err) }));
      if (r.error) break;   // Phase 4L: the connection was purged under the run
      for (const [x, v] of Object.entries(r.lastSync?.counts ?? {})) if (typeof v === 'number') counts[x] = (counts[x] ?? 0) + v;
      if (!r.lastSync?.more && !(r.lastSync?.counts?.considered > 0)) break;   // until a run finds nothing more to do
    }
    return { state: r.lastSync?.state ?? null, counts, status: r.status ?? null, aborted: r.aborted ?? false, ...(r.error ? { syncError: r.error } : {}) };
  }
  if (o.op === 'syncScrubDebounce') { (await gen()).__setSyncScrubDebounceForTests(o.ms); return {}; }
  if (o.op === 'awaitSyncScrubs') { const g = await gen(); const w = await g.__awaitSyncScrubsForTests(o.timeoutMs ?? 60_000); await settle(); return { ...w, stats: g.__syncScrubStatsForTests() }; }
  if (o.op === 'syncScrubStats') return (await gen()).__syncScrubStatsForTests();
  if (o.op === 'waitSyncRuns') {
    // until n cleanups have run and none is running (a retry may stay scheduled)
    const g = await gen(); const end = Date.now() + (o.timeoutMs ?? 60_000);
    for (;;) { const st = g.__syncScrubStatsForTests(); if ((st.runs >= o.n && !st.running) || Date.now() > end) { await settle(); return st; } await new Promise(r => setTimeout(r, 20)); }
  }
  if (o.op === 'runSyncScrub') {
    const { sourcePrefixes } = await imp('files/externalIdentity.js');
    const r = await (await gen()).runSyncScrub({ ownerId: `user:${U(o.user)}`, ukoPrefix: sourcePrefixes(srcOf(o)).ukoPrefix });
    await settle();
    return r;
  }
  if (o.op === 'propDrop') {
    // Property: the streaming rewriter with dropNonLive removes exactly the non-live target objects
    // (key + one comma) and leaves valid JSON otherwise identical — any nesting, hostile strings, any chunking.
    const { makeCopyRewriter } = await imp('connect/gmail/emailStorageShared.js');
    let seed = o.seed ?? 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const NASTY = ['"', '\\', '{', '}', ',', ':', 'é', '😀', '"ext_aaa_":{', '\\"', '\n'];
    const str = () => { let t = ''; for (let i = 0; i < Math.floor(rnd() * 8); i++) t += rnd() < 0.4 ? NASTY[Math.floor(rnd() * NASTY.length)] : String.fromCharCode(97 + Math.floor(rnd() * 26)); return t; };
    let bad = 0, cases = 0, dropped = 0, firstDropped = 0, onlyDropped = 0;
    for (let t = 0; t < (o.cases ?? 3000); t++) {
      const al = {};
      if (rnd() < 0.3) al[`upload-${t}`] = { id: 'u0', t: str() };
      const nAl = Math.floor(rnd() * 5);
      for (let i = 0; i < nAl; i++) al[`ext_src_${i}${str().replace(/[^a-z]/g, '')}`] = { id: `x${i}`, t: str(), nested: { a: str(), b: [str(), { c: str() }] } };
      if (rnd() < 0.3) al[`upload-b${t}`] = { id: 'u1', t: str() };
      const owners = { 'user:al': al, 'user:bo': { ext_src_0: { id: 'bo', t: str() } } };
      const doc = { __aqua: { schema: 1 }, data: { owners, cache: { h: str() } } };
      const text = JSON.stringify(doc);
      const live = new Map(); const expectAl = {};
      const keys = Object.keys(al);
      keys.forEach((id, idx) => {
        if (!id.startsWith('ext_src_') || rnd() < 0.5) { live.set(id, {}); expectAl[id] = al[id]; }
        else { dropped++; if (idx === 0) firstDropped++; if (keys.length === 1) onlyDropped++; }
      });
      let out = '';
      const rw = makeCopyRewriter(new Map([['user:al', new Set(['ext_src_'])]]), live, {}, x => { out += x; }, () => null, { dropNonLive: true });
      for (let i = 0; i < text.length;) { const n = 1 + Math.floor(rnd() * 30); rw.write(text.slice(i, i + n)); i += n; }
      rw.end();
      cases++;
      let parsed; try { parsed = JSON.parse(out); } catch { bad++; continue; }
      if (JSON.stringify(parsed) !== JSON.stringify({ ...doc, data: { ...doc.data, owners: { ...owners, 'user:al': expectAl } } })) bad++;
    }
    return { cases, bad, dropped, firstDropped, onlyDropped };
  }
  if (o.op === 'mirrorScan') {
    // in-process: occurrences of each marker in every mirror body (single docs; part sets reassembled per (of, gen))
    const col = LIVE ? liveCol : globalThis.__fakeMongo;
    const docs = await col.find({}).toArray();
    const bodies = []; const sets = new Map();
    for (const d of docs) { if (d.part) { const k = `${d.of} ${d.gen}`; if (!sets.has(k)) sets.set(k, []); sets.get(k).push(d); } else if (typeof d.json === 'string') bodies.push({ id: d._id, json: d.json }); }
    for (const [k, ps] of sets) bodies.push({ id: k.replace(' ', '::parts@'), json: ps.sort((a, b) => a.i - b.i).map(x => x.json).join('') });
    const hits = {};
    for (const m of o.markers) hits[m] = bodies.filter(b => b.json.includes(m)).map(b => b.id);
    return { hits };
  }
  if (o.op === 'keepHash') {
    // Digest of everything in each copy EXCEPT the target source's objects (other owners, other
    // sources, uploads, caches): a cleanup of the source must leave it byte-identical (after parse).
    const { createHash } = await import('node:crypto');
    const { sourcePrefixes } = await imp('files/externalIdentity.js');
    const prefix = sourcePrefixes(srcOf(o)).ukoPrefix, key = `user:${U(o.user)}`;
    const keep = text => {
      const d = JSON.parse(text); const owners = {};
      for (const [k, v] of Object.entries(d.data?.owners ?? {})) owners[k] = k === key ? Object.fromEntries(Object.entries(v).filter(([id]) => !id.startsWith(prefix))) : v;
      return createHash('sha256').update(JSON.stringify({ owners, rest: { ...d.data, owners: null }, meta: d.__aqua ?? null })).digest('hex').slice(0, 16);
    };
    const out = {};
    for (const n of ['.aqua-uko.json.bak', '.aqua-uko.json.local-recovery-old']) { const f = path.join(process.env.AQUA_DATA_DIR, n); out[n] = fs.existsSync(f) ? keep(fs.readFileSync(f, 'utf8')) : null; }
    const col = LIVE ? liveCol : globalThis.__fakeMongo;
    const id = 'conflict/.aqua-uko.json/local-sync-old';
    const c = await col.findOne({ _id: id });
    if (c) { const parts = (await col.find({ part: true, of: c.partsOf ?? id, gen: c.gen }).toArray()).sort((a, b) => a.i - b.i); out[id] = keep(c.chunked ? parts.map(x => x.json).join('') : c.json); }
    else out[id] = null;
    return out;
  }
  if (o.op === 'syncPrivacy') return (await gen()).syncPrivacyScan({ ownerId: `user:${U(o.user)}`, sourceId: srcOf(o) });
  if (o.op === 'sourceFingerprint') {
    const { createHash } = await import('node:crypto');
    const { sourcePrefixes } = await imp('files/externalIdentity.js');
    const prefix = sourcePrefixes(srcOf(o)).ukoPrefix;
    const objs = gmailOf(U(o.user)).filter(u => u.id.startsWith(prefix)).sort((a, b) => (a.id < b.id ? -1 : 1));
    return { n: objs.length, records: createHash('sha256').update(objs.map(u => `${u.id}:${JSON.stringify(u.emailUnderstanding)}:${JSON.stringify(u.previousRef ?? null)}`).join('\n')).digest('hex').slice(0, 16) };
  }
  if (o.op === 'copyStale') {
    // a local copy of the store: objects of the source NOT in the live store (superseded versions)
    const { sourcePrefixes } = await imp('files/externalIdentity.js');
    const prefix = sourcePrefixes(srcOf(o)).ukoPrefix;
    const live = new Set(gmailOf(U(o.user)).map(u => u.id));
    const f = path.join(process.env.AQUA_DATA_DIR, o.name);
    if (!fs.existsSync(f)) return { exists: false };
    const objs = (JSON.parse(fs.readFileSync(f, 'utf8')).data?.owners ?? {})[`user:${U(o.user)}`] ?? {};
    const ids = Object.keys(objs).filter(id => id.startsWith(prefix));
    return { exists: true, objects: ids.length, stale: ids.filter(id => !live.has(id)).length };
  }
  if (o.op === 'unlink') { fs.unlinkSync(path.join(process.env.AQUA_DATA_DIR, path.basename(o.name))); return { removed: o.name }; }
  if (o.op === 'storeShape') {
    // The live store's Gmail objects of the owner: what they hold (no content).
    const objs = gmailOf(U(o.user));
    return { objects: objs.length, rawContent: objs.filter(u => typeof u.rawContent === 'string').length, rawRef: objs.filter(u => u.rawRef).length,
      previousResident: objs.filter(u => u.emailUnderstandingPrevious).length, previousRef: objs.filter(u => u.previousRef).length,
      prevMatchesActiveGen: objs.filter(u => u.previousRef && u.emailUnderstanding?.generation).length };
  }
  if (o.op === 'corruptPrev') { const n = corruptRollbackEntries(o.limit ?? 1); return { corrupted: n }; }
  if (o.op === 'forgeExtractor') {
    // Simulate an extractor bug: every n-th object's first item quotes text its message does not contain.
    const g = await gen();
    const { reextractUko } = await imp('connect/gmail/emailReextraction.js');
    let k = 0;
    g.__setReextractForTests((u, opts) => {
      const r = reextractUko(u, opts);
      if (r.ok && r.record.items.length && (k++ % (o.every ?? 4)) === 0) r.record.items[0] = { ...r.record.items[0], evidence: { ...r.record.items[0].evidence, quote: 'a sentence that was never written' } };
      return r;
    });
    return {};
  }
  if (o.op === 'localFileHas') return { has: fs.readFileSync(path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json'), 'utf8').includes(o.marker) };
  if (o.op === 'genWait') { (await gen()).__setMirrorWaitForTests(o.ms); (await imp('files/ukoErasure.js')).__setMirrorWaitForTests(o.ms); return {}; }
  // ── resource measurement (Stage 4) ──
  if (o.op === 'memInfo') {
    const v8 = await import('node:v8');
    const cg = f => { try { return fs.readFileSync(`/sys/fs/cgroup/${f}`, 'utf8').trim(); } catch { return null; } };
    const m = process.memoryUsage();
    return { node: process.version, heapLimitMB: +(v8.getHeapStatistics().heap_size_limit / 1048576).toFixed(0), cgroupMemoryMax: cg('memory.max'), cgroupMemoryPeak: cg('memory.peak'),
      heapUsedMB: +(m.heapUsed / 1048576).toFixed(1), rssMB: +(m.rss / 1048576).toFixed(1), storeFileMB: (() => { try { return +(fs.statSync(path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json')).size / 1e6).toFixed(2); } catch { return null; } })() };
  }
  if (o.op === 'measure') {
    let peakHeap = 0, peakRss = 0, peakExt = 0;
    const sample = () => { const m = process.memoryUsage(); peakHeap = Math.max(peakHeap, m.heapUsed); peakRss = Math.max(peakRss, m.rss); peakExt = Math.max(peakExt, m.external + m.arrayBuffers); };
    sample();
    const t = setInterval(sample, 20);
    const t0 = Date.now();
    const results = [];
    try { for (const x of o.ops) results.push({ op: x.op, ...(await runOp(x)) }); }
    finally { clearInterval(t); sample(); }
    const MB = b => +(b / 1048576).toFixed(1);
    return { label: o.label, ms: Date.now() - t0, peakHeapUsedMB: MB(peakHeap), peakRssMB: MB(peakRss), peakExternalMB: MB(peakExt), results };
  }
  if (o.op === 'census') {
    // Sizes of what activation touches (no content leaves the process: counts and byte sizes only).
    const objs = gmailOf(U(o.user));
    const sum = f => objs.reduce((n, u) => n + f(u), 0);
    const items = sum(u => u.emailUnderstanding?.items?.length ?? 0);
    const rec = sum(u => Buffer.byteLength(JSON.stringify(u.emailUnderstanding ?? null)));
    const prev = sum(u => (u.emailUnderstandingPrevious ? Buffer.byteLength(JSON.stringify(u.emailUnderstandingPrevious)) : 0));
    const raw = sum(u => Buffer.byteLength(u.rawContent ?? ''));
    const whole = sum(u => Buffer.byteLength(JSON.stringify(u)));
    const MB = b => +(b / 1e6).toFixed(2);
    return { objects: objs.length, itemsPerMessage: +(items / Math.max(1, objs.length)).toFixed(2), recordsMB: MB(rec), previousMB: MB(prev), rawContentMB: MB(raw), objectsJsonMB: MB(whole),
      storeFileMB: (() => { try { return MB(fs.statSync(path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json')).size); } catch { return null; } })() };
  }
  if (o.op === 'profileActivate') {
    // Peak heap / RSS between activation checkpoints, and the heap RETAINED at each one (after a
    // full GC — run node with --expose-gc). Identifies where activation holds what.
    const g = await gen();
    const v8mod = await import('node:v8');
    const rows = [];
    let pk = { heap: 0, rss: 0, ext: 0 };
    const sample = () => { const m = process.memoryUsage(); pk.heap = Math.max(pk.heap, m.heapUsed); pk.rss = Math.max(pk.rss, m.rss); pk.ext = Math.max(pk.ext, m.external + m.arrayBuffers); };
    const MB = b => +(b / 1048576).toFixed(1);
    if (global.gc) global.gc();
    const t0 = Date.now();
    let last = t0;
    const timer = setInterval(sample, 10);
    g.__setProfilerForTests((label, info) => {
      sample();
      const row = { label, ms: Date.now() - last, peakHeapMB: MB(pk.heap), peakRssMB: MB(pk.rss), peakExtMB: MB(pk.ext), ...(info ?? {}) };
      if (global.gc) { global.gc(); row.retainedHeapMB = MB(process.memoryUsage().heapUsed); }
      if (o.snapshotAt === label) row.snapshot = v8mod.writeHeapSnapshot(o.snapshotFile);   // retainer analysis (no limit)
      rows.push(row);
      pk = { heap: 0, rss: 0, ext: 0 }; sample(); last = Date.now();
    });
    let r;
    try { r = await (o.op2 === 'rollback' ? g.rollbackExtraction({ ownerId: `user:${U(o.user)}`, sourceId: o.sourceId }) : g.activateExtraction({ ownerId: `user:${U(o.user)}`, sourceId: o.sourceId, at: o.at ?? null })); }
    finally { clearInterval(timer); g.__setProfilerForTests(null); }
    return { totalMs: Date.now() - t0, state: r.state, code: r.code ?? null, changed: r.changed ?? r.objects ?? null, verified: r.verified ?? null, rows };
  }
  if (o.op === 'saveOnly') {
    // One ordinary whole-store save and its mirror confirmation (serialization + upload cost).
    ukoStore.saveUKO({ ...gmailOf(U(o.user))[0] });
    await ukoStore.flushUKOStore();
    const w = await mirror.awaitMirrored(path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json'), { timeoutMs: 120_000 });
    return { mirrored: w.ok === true && w.mirrored === true, reason: w.reason ?? null };
  }
  if (o.op === 'mirrorRoundTrip') {
    // A whole-store write to the mirror and a full read-back of the live doc.
    const { awaitMirrored, readMirroredFile } = mirror;
    ukoStore.saveUKO({ ...gmailOf(U(o.user))[0] });           // mark dirty: the next flush writes the whole store
    await ukoStore.flushUKOStore();
    const w = await awaitMirrored(path.join(process.env.AQUA_DATA_DIR, '.aqua-uko.json'), { timeoutMs: 120_000 });
    const r = await readMirroredFile('.aqua-uko.json');
    return { mirrored: w.ok === true && w.mirrored === true, readBackMB: r.ok ? +(Buffer.byteLength(r.body) / 1e6).toFixed(2) : null, reason: w.reason ?? r.reason ?? null };
  }
  if (o.op === 'plantProtectedCopy') {
    // The mirror's own shrink-protected copy of the CURRENT live generation (what the pre-fix code
    // left behind): the erasure must scrub this 27 MB copy.
    const { default: mongoose } = await import('mongoose');
    const c = await mongoose.createConnection(LIVE, { serverSelectionTimeoutMS: 5000 }).asPromise();
    const col = c.db.collection('aqua_kv');
    const live = await col.findOne({ _id: '.aqua-uko.json' }, { projection: { json: 0 } });
    await col.updateOne({ _id: `conflict/.aqua-uko.json/shrink-${live.gen}` }, { $set: { conflict: true, protected: true, reason: 'shrink', of: '.aqua-uko.json', gen: live.gen, chunked: !!live.chunked, parts: live.parts ?? 0, bytes: live.bytes, json: live.chunked ? null : (await col.findOne({ _id: '.aqua-uko.json' })).json, preservedAt: Date.now() } }, { upsert: true });
    await c.close();
    return { planted: true, chunked: !!live.chunked, bytesMB: +(live.bytes / 1e6).toFixed(2) };
  }
  if (o.op === 'connectionRecords') {
    // Every persisted connection record (Mongo connection store), as stored — for the raw-id check.
    const { default: mongoose } = await import('mongoose');
    const sets = await mongoose.connection.db.collection('aqua_connection_sets').find({}).toArray();
    const legacy = await mongoose.connection.db.collection('aqua_connections').find({}).toArray().catch(() => []);
    return { json: JSON.stringify({ sets, legacy }), sets: sets.length };
  }
  if (o.op === 'parallel') return { results: await Promise.all(o.ops.map(x => runOp(x).then(r => ({ op: x.op, ...r }), err => ({ op: x.op, error: String(err?.message ?? err) })))) };
  if (o.op === 'call') { const m = await imp(o.module); return { fn: o.fn, result: await m[o.fn](...(o.args ?? [])) }; }
  throw new Error(`unknown op ${o.op}`);
}

const out = [];
for (const o of ops) {
  try { out.push({ op: o.op, ...(await runOp(o)) }); }
  catch (err) { out.push({ op: o.op, error: String(err?.stack ?? err).slice(0, 600) }); }
}
await settle();
if (LIVE) {
  await mirror.drainMirror(8_000);                 // land queued writes, release the writer lease
  if (process.env.ERASURE_NO_DUMP !== '1') {        // (resource measurement: no full dump after measuring)
    const docs = await liveCol.find({}).toArray();
    fs.writeFileSync(process.env.ERASURE_FAKE_MONGO, JSON.stringify(Object.fromEntries(docs.map(d => [d._id, d]))));
  }
  await liveConn.close();
  await (await import('mongoose')).default.disconnect();
}
process.stdout.write(`\n${JSON.stringify(out)}\n`);
process.exit(0);
