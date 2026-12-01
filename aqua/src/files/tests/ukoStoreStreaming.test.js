/**
 * Phase 4E (2026-11-28) — the UKO store is written piece by piece and loaded object by object.
 *
 *   S1  the streamed text is byte-identical to JSON.stringify(wrapStore(…)) (savedAt aside)
 *   S2  a fresh process loads exactly what JSON.parse of the file holds (streaming loader)
 *   S3  a truncated file falls back to the generic loader: corrupt copy kept, .bak recovered
 *   S4  one flushUKOStore = one write of the store (the double write is gone)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ukoStore = await import('../ukoStore.js');
const { dataPath } = await import('../../core/dataDir.js');
const STORE = dataPath('.aqua-uko.json');
const UKO_STORE_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ukoStore.js')).href;

const NASTY = 'quote " backslash \\ brace } ] { [ comma , colon : nl \n tab \t é “smart” 😀 中文 \u0000  ';
function seed(owner, n) {
  for (let i = 0; i < n; i++) {
    ukoStore.saveUKO({ id: crypto.randomUUID(), owner, dataClass: 'upload', provenance: { uploadedAt: 1700000000000 + i }, sourceFile: { name: `f${i}.md`, hash: `h${owner}${i}` }, fileType: 'document', rawContent: `${NASTY} #${i}`, nested: { a: [1, { b: NASTY }], u: undefined }, gone: undefined });
  }
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

test('S1 · the streamed text equals JSON.stringify(wrapStore(…)) byte for byte (savedAt aside)', () => {
  seed('user:s1-a', 5); seed('user:s1-"b"é', 3);
  const text = ukoStore._serializeStoreForTests();
  const parsed = JSON.parse(text);
  const reference = JSON.stringify({ __aqua: { schema: 1, savedAt: parsed.__aqua.savedAt }, data: { owners: parsed.data.owners, cache: parsed.data.cache } });
  assert.equal(text, reference);
  assert.ok(text.includes('😀') && text.includes('\\u0000'), 'non-ASCII and control characters survive exactly');
});

test('S2 · a fresh process loads exactly what JSON.parse of the written file holds', async () => {
  await ukoStore.flushUKOStore();
  const fileText = fs.readFileSync(STORE, 'utf8');
  const owners = JSON.parse(fileText).data.owners;
  const expected = Object.fromEntries(Object.entries(owners).map(([o, m]) => [o, sha(JSON.stringify(Object.keys(m).sort().map(k => [k, m[k]])))]));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const s = await import(${JSON.stringify(UKO_STORE_URL)});
    const crypto = await import('node:crypto');
    const out = {};
    for (const o of ${JSON.stringify(Object.keys(owners))}) { const l = s.listUKOs(o, { limit: 1e6 }); const m = Object.fromEntries(l.map(u => [u.id, u])); out[o] = crypto.createHash('sha256').update(JSON.stringify(Object.keys(m).sort().map(k => [k, m[k]]))).digest('hex'); }
    process.stdout.write(JSON.stringify(out));`], { env: { ...process.env, AQUA_DATA_DIR: path.dirname(STORE), AQUA_DISABLE_MONGO_MIRROR: '1', MONGO_URI: '' }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), expected);
});

test('S3 · a truncated file falls back to the generic loader (corrupt copy kept, .bak recovered)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uko-stream-s3-'));
  const good = fs.readFileSync(STORE, 'utf8');
  fs.writeFileSync(path.join(dir, '.aqua-uko.json.bak'), good);
  fs.writeFileSync(path.join(dir, '.aqua-uko.json'), good.slice(0, Math.floor(good.length * 0.6)));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const s = await import(${JSON.stringify(UKO_STORE_URL)});
    process.stdout.write(JSON.stringify(s.getUKOStoreStats()));`], { env: { ...process.env, AQUA_DATA_DIR: dir, AQUA_DISABLE_MONGO_MIRROR: '1', MONGO_URI: '' }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const stats = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(stats.objects, Object.values(JSON.parse(good).data.owners).reduce((n, m) => n + Object.keys(m).length, 0), 'recovered from .bak');
  assert.match(child.stderr + child.stdout, /RECOVERED from \.aqua-uko\.json\.bak/);
  assert.ok(fs.readdirSync(dir).some(f => f.includes('.corrupt-')), 'the corrupt file is kept for manual recovery');
});

test('S4 · one flushUKOStore writes the store once', async () => {
  const before = fs.statSync(STORE).mtimeMs;
  const writes = [];
  const w = fs.watch(path.dirname(STORE), (ev, f) => { if (f && f.includes('.aqua-uko.json.tmp.')) writes.push(f); });
  try {
    seed('user:s4', 1);
    await ukoStore.flushUKOStore();
    await new Promise(r => setTimeout(r, 200));
  } finally { w.close(); }
  assert.ok(fs.statSync(STORE).mtimeMs >= before);
  const temps = new Set(writes.map(f => f.replace(/^\.aqua-uko\.json\.tmp\./, '')));
  assert.ok(temps.size <= 1, `one temp file per flush (saw ${temps.size}: ${[...temps].join(', ')})`);
});
