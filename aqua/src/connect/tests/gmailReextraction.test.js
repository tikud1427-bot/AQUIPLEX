/**
 * Phase 4C (2026-11-24) — safe local Gmail re-extraction (connect/gmail/emailReextraction.js,
 * scripts/gmail-reextract.mjs). Disposable data only: a store built by the REAL sync path from
 * MOCK Gmail, plus an ordinary upload that must never change.
 *
 *   X1 records extracted by an older extractor are re-extracted; everything else is byte-identical
 *   X2 refusals keep the previous record (provenance mismatch, unreadable text)
 *   X3 idempotent: same source + same `at` → byte-identical output
 *   X4 verifyScratch detects every kind of damage
 *   X5 activate / rollback: hash-guarded, atomic, idempotent, refuse while the owner process runs
 *   X6 the CLI: dry-run writes no store; apply-scratch verifies; re-run is a no-op; refuses unsafe paths;
 *      the source is never modified
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const K = await import('./testkit.js');
const F = await import('../testing/gmailFixtures.js');
const { createGmailConnector } = await import('../gmail/gmailConnector.js');
const { createMockGmailService } = await import('../testing/mockGmailTransport.js');
const { principalForServerJob } = await import('../principal.js');
const R = await import('../gmail/emailReextraction.js');
const { EXTRACTOR } = await import('../gmail/emailUnderstanding.js');
const ukoStore = await import('../../files/ukoStore.js');

const AT = '2026-11-24T10:00:00.000Z';
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const AQUA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
let sourceText, workDir, owner;

before(async () => {
  const mock = createMockGmailService({ now: Date.now });
  const acct = `rx-${crypto.randomBytes(4).toString('hex')}@example.test`;
  const msgs = [
    "I'll send the invoice by Friday.",
    `Could you review the contract?\n${Array.from({ length: 15 }, (_, i) => `https://t.example.com/c/${'aZ9'.repeat(10)}${i}?utm_source=x`).join('\n')}`,
    'We decided to go with vendor A.',
    'Project Atlas kicks off next week.',
    'Hola Raj, enviaré el informe el lunes. Decidimos usar Postgres para el almacenamiento.',
  ];
  msgs.forEach((text, i) => mock.addMessage(acct, F.buildMessage({ id: `18b${String(i).padStart(13, '0')}`, threadId: `t${i}`, date: new Date(Date.UTC(2026, 5, 1) + i * 60_000).toUTCString(), headers: { From: 'Priya <priya@acme.example>', To: 'Raj <raj@acme.example>', Subject: `S${i}`, 'Message-ID': `<x${i}@a>` }, text })));
  const registry = K.createConnectorRegistry({ allowTestOnly: true });
  registry.register(createGmailConnector({ transport: mock.transport }));
  const service = K.createConnectService({ registry, store: K.createMemoryConnectionStore(), vault: K.createCredentialVault({ key: K.TEST_KEY }), log: { log() {}, warn() {} }, retry: { sleep: async () => {}, baseMs: 0 } });
  const user = `rx-${crypto.randomBytes(4).toString('hex')}`;
  owner = `user:${user}`;
  const principal = principalForServerJob(user);
  const conn = await service.connect({ principal, connectorId: 'gmail', input: { code: mock.authorizeCode(acct) } });
  await service.sync({ principal, connectionId: conn.connectionId });
  ukoStore.saveUKO({ id: crypto.randomUUID(), owner, dataClass: 'upload', provenance: { uploadedAt: Date.now() }, sourceFile: { name: 'notes.md', ext: '.md', bytes: 5, hash: 'h' }, fileType: 'document', rawContent: 'my own notes' });
  await ukoStore.flushUKOStore();
  const find = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { const r = find(p); if (r) return r; } else if (e.name === '.aqua-uko.json') return p; } return null; };
  // Make the stored records look like the 1.0.0 extraction of the real mailbox: link-heavy English
  // misread as unsupported (statements dropped), and the old extractor version.
  const store = JSON.parse(fs.readFileSync(find(K.TMP), 'utf8'));
  for (const u of Object.values(R.ownersOf(store)[owner])) {
    if (!R.isGmailUko(u)) continue;
    u.emailUnderstanding.extractor.version = '1.0.0';
    if (/review the contract/.test(u.rawContent)) { u.emailUnderstanding.language = { detected: 'not-english', supported: false }; u.emailUnderstanding.items = u.emailUnderstanding.items.filter(i => ['document', 'topic'].includes(i.type)); }
  }
  sourceText = JSON.stringify(store);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqua-rx-'));
});

describe('X · Gmail re-extraction', () => {
  test('X1 · old records are re-extracted; the misread English message regains its request; every other byte stays', () => {
    const { store, counts } = R.reextractStore(sourceText, { at: AT });
    assert.deepEqual(counts, { gmailObjects: 5, reextracted: 5, refused: 0 });
    const objs = R.gmailObjects(store);
    assert.ok(objs.every(o => o.uko.emailUnderstanding.extractor.version === EXTRACTOR.version && o.uko.emailUnderstanding.reextraction.fromExtractor === '1.0.0'));
    const contract = objs.find(o => /review the contract/.test(o.uko.rawContent)).uko.emailUnderstanding;
    assert.equal(contract.language.supported, true);
    assert.ok(contract.items.some(i => i.type === 'task'));
    const es = objs.find(o => /Hola Raj/.test(o.uko.rawContent)).uko.emailUnderstanding;
    assert.deepEqual([es.language.detected, es.items.filter(i => !['document', 'topic'].includes(i.type)).length], ['es', 0], 'real Spanish stays unsupported');
    const v = R.verifyScratch(sourceText, JSON.stringify(store), { at: AT });
    assert.deepEqual([v.ok, v.checked, v.idempotencyChecked], [true, 5, 5], JSON.stringify(v.problems));
    const cmp = R.compareStores(JSON.parse(sourceText), store);
    // Without its 15 links the message is short prose: 'too-short' (supported) — either way no longer unsupported.
    assert.equal(Object.entries(cmp.languageTransitions).filter(([k]) => k.startsWith('unsupported:not-english → supported:')).reduce((n, [, v]) => n + v, 0), 1);
    assert.ok(Object.keys(cmp.addedStatements).some(k => k.startsWith('task | language: unsupported→supported')));
    assert.deepEqual(cmp.removedStatements, {});
  });

  test('X2 · refusals keep the previous record: provenance mismatch, unreadable text', () => {
    const store = JSON.parse(sourceText);
    const objs = R.gmailObjects(store);
    const a = objs[0].uko, b = objs[1].uko;
    a.emailUnderstanding.source.threadId = 'someone-elses-thread';
    b.rawContent = 'not a rendered message';
    const before = [JSON.stringify(a.emailUnderstanding), JSON.stringify(b.emailUnderstanding)];
    const out = R.reextractStore(JSON.stringify(store), { at: AT });
    assert.equal(out.counts.refused, 2);
    assert.deepEqual(out.results.filter(r => !r.ok).map(r => r.reason).sort(), ['provenance mismatch: threadId', 'stored text is not a rendered Gmail message']);
    const after = R.gmailObjects(out.store);
    assert.equal(JSON.stringify(after[0].uko.emailUnderstanding), before[0]);
    assert.equal(JSON.stringify(after[1].uko.emailUnderstanding), before[1]);
    assert.throws(() => R.reextractUko(a, { at: 'yesterday' }), /fixed ISO/);
  });

  test('X3 · idempotent: same source + same `at` → byte-identical output', () => {
    const one = JSON.stringify(R.reextractStore(sourceText, { at: AT }).store);
    const two = JSON.stringify(R.reextractStore(sourceText, { at: AT }).store);
    assert.equal(sha(one), sha(two));
    const re = JSON.stringify(R.reextractStore(one, { at: AT }).store);
    const strip = s => s.replace(/"fromExtractor":"[^"]*"/g, '').replace(/"firstExtractedAt":"[^"]*"/g, '');
    assert.equal(strip(re), strip(one), 're-extracting the output again changes nothing but its lineage fields');
  });

  test('X4 · verifyScratch detects tampering with messages, other objects, provenance and the object set', () => {
    const good = R.reextractStore(sourceText, { at: AT }).store;
    const tamper = fn => { const s = structuredClone(good); fn(s); return R.verifyScratch(sourceText, JSON.stringify(s), { at: AT }); };
    assert.match(tamper(s => { R.gmailObjects(s)[0].uko.rawContent += ' x'; }).problems.join(), /stored message or metadata changed/);
    assert.match(tamper(s => { const m = R.ownersOf(s)[owner]; const up = Object.values(m).find(u => u.dataClass === 'upload'); up.rawContent = 'changed'; }).problems.join(), /non-Gmail object changed/);
    assert.match(tamper(s => { R.gmailObjects(s)[0].uko.emailUnderstanding.source.sourceTimestamp = '2000-01-01T00:00:00.000Z'; }).problems.join(), /provenance changed/);
    assert.match(tamper(s => { const m = R.ownersOf(s)[owner]; delete m[Object.keys(m)[0]]; }).problems.join(), /object set differs/);
    assert.match(tamper(s => { R.gmailObjects(s)[0].uko.emailUnderstanding.items.push({ type: 'task', id: 'forged' }); }).problems.join(), /invalid record|not idempotent/);
  });

  test('X5 · activate / rollback: hash-guarded, atomic, idempotent; refused while the owner process runs', () => {
    const dir = fs.mkdtempSync(path.join(workDir, 'live-'));
    fs.writeFileSync(path.join(dir, '.aqua-uko.json'), sourceText);
    const outText = JSON.stringify(R.reextractStore(sourceText, { at: AT }).store);
    const scratch = path.join(workDir, 'scratch.json');
    fs.writeFileSync(scratch, outText);
    const manifest = { sourceSha256: sha(sourceText), outputSha256: sha(outText) };
    assert.throws(() => R.activate({ dataDir: dir, scratchFile: scratch, manifest }), e => e.code === 'PROCESS_RUNNING');
    assert.throws(() => R.activate({ dataDir: dir, scratchFile: scratch, manifest: { ...manifest, outputSha256: 'f'.repeat(64) }, processStopped: true }), e => e.code === 'OUTPUT_CHANGED');
    const a = R.activate({ dataDir: dir, scratchFile: scratch, manifest, processStopped: true });
    assert.equal(a.activated, true);
    assert.equal(sha(fs.readFileSync(path.join(dir, '.aqua-uko.json'))), manifest.outputSha256);
    assert.equal(sha(fs.readFileSync(a.backup)), manifest.sourceSha256, 'the original is kept, byte for byte');
    assert.equal(R.activate({ dataDir: dir, scratchFile: scratch, manifest, processStopped: true }).alreadyActive, true);
    assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), [], 'no staging file left behind');
    const rb = R.rollback({ dataDir: dir, manifest, processStopped: true });
    assert.equal(rb.rolledBack, true);
    assert.equal(sha(fs.readFileSync(path.join(dir, '.aqua-uko.json'))), manifest.sourceSha256);
    assert.equal(R.rollback({ dataDir: dir, manifest, processStopped: true }).alreadyOriginal, true);
    // The live store changed since the re-extraction was built (e.g. a sync ran) → refuse.
    fs.writeFileSync(path.join(dir, '.aqua-uko.json'), sourceText.replace('"__aqua"', '"__aqua_"'));
    assert.throws(() => R.activate({ dataDir: dir, scratchFile: scratch, manifest, processStopped: true }), e => e.code === 'SOURCE_CHANGED');
  });

  test('X6 · the CLI: dry-run writes no store; apply-scratch verifies; re-run is a no-op; unsafe paths refused; source untouched', () => {
    const srcDir = fs.mkdtempSync(path.join(workDir, 'src-'));
    const src = path.join(srcDir, '.aqua-uko.json');
    fs.writeFileSync(src, sourceText);
    const before = sha(fs.readFileSync(src));
    const env = { ...process.env, AQUA_DATA_DIR: K.TMP };
    const run = (...a) => spawnSync(process.execPath, ['scripts/gmail-reextract.mjs', ...a], { cwd: AQUA, env, encoding: 'utf8' });
    const dry = run('--mode', 'dry-run', '--source', src, '--out', path.join(workDir, 'dry'), '--at', AT);
    assert.equal(dry.status, 0, dry.stderr);
    assert.ok(!fs.existsSync(path.join(workDir, 'dry', 'data')), 'dry-run wrote no store');
    const app = run('--mode', 'apply-scratch', '--source', src, '--out', path.join(workDir, 'apply'), '--at', AT);
    assert.equal(app.status, 0, app.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(workDir, 'apply', 'manifest.json'), 'utf8')).verified, true);
    assert.match(run('--mode', 'apply-scratch', '--source', src, '--out', path.join(workDir, 'apply'), '--at', AT).stdout, /already applied/);
    assert.equal(run('--mode', 'apply-scratch', '--source', src, '--out', path.join(srcDir, 'inside'), '--at', AT).status, 2, 'output inside the source folder');
    assert.equal(run('--mode', 'apply', '--source', src, '--out', path.join(workDir, 'x')).status, 2, 'no live apply mode exists');
    assert.equal(sha(fs.readFileSync(src)), before, 'the source is never modified');
  });
});
