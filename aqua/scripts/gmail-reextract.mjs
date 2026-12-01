#!/usr/bin/env node
/**
 * Gmail re-extraction over an existing UKO store file (Phase 4C). LOCAL ONLY: no Gmail
 * request, no network, no provider, no store module, no database. It never writes the source.
 *
 *   node scripts/gmail-reextract.mjs --mode dry-run       --source <.aqua-uko.json> --out <dir> [--at ISO]
 *   node scripts/gmail-reextract.mjs --mode apply-scratch --source <.aqua-uko.json> --out <dir> [--at ISO]
 *
 *   dry-run        comparison report + per-message inventory (ids and counts only) in <out>
 *   apply-scratch  also writes <out>/data/.aqua-uko.json (a NEW file) + <out>/manifest.json, then
 *                  verifies it (integrity, provenance, validity, idempotency). Re-running with the
 *                  same source, version and --at is a verified no-op.
 * There is deliberately no mode that writes a live store.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { reextractStore, compareStores, verifyScratch, gmailObjects, REEXTRACTION } from '../src/connect/gmail/emailReextraction.js';
import { EXTRACTOR } from '../src/connect/gmail/emailUnderstanding.js';

const arg = k => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const mode = arg('mode'), source = arg('source'), out = arg('out');
const at = arg('at') ?? new Date().toISOString();
const die = m => { console.error(`[reextract] REFUSED: ${m}`); process.exit(2); };
if (!['dry-run', 'apply-scratch'].includes(mode)) die('--mode must be dry-run or apply-scratch');
if (!source || path.basename(source) !== '.aqua-uko.json' || !fs.existsSync(source)) die('--source must be an existing .aqua-uko.json');
if (!out) die('--out is required');
const src = path.resolve(source), dst = path.resolve(out);
if (dst === path.dirname(src) || dst.startsWith(path.dirname(src) + path.sep)) die('--out must not be inside the source folder');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

const t0 = Date.now();
const sourceBuf = fs.readFileSync(src);
const sourceSha256 = sha(sourceBuf);
const outFile = path.join(dst, 'data', '.aqua-uko.json');
const manifestFile = path.join(dst, 'manifest.json');
if (mode === 'apply-scratch' && fs.existsSync(outFile)) {
  const m = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : null;
  if (!m || m.sourceSha256 !== sourceSha256 || m.extractorVersion !== EXTRACTOR.version || sha(fs.readFileSync(outFile)) !== m.outputSha256) die('the output folder holds a different or unverifiable result; choose a new --out');
  console.log(`[reextract] already applied to scratch with this source and version (output ${m.outputSha256.slice(0, 12)}) — verified, nothing to do`);
  process.exit(0);
}

const text = sourceBuf.toString('utf8');
const heap0 = process.memoryUsage().heapUsed;
const { store, results, counts } = reextractStore(text, { at });
const tExtract = Date.now() - t0;
const oldStore = JSON.parse(text);
const comparison = compareStores(oldStore, store);
const heapPeakMB = +((process.memoryUsage().heapUsed - heap0) / 1048576).toFixed(0);

fs.mkdirSync(dst, { recursive: true });
// Inventory: every original message with its provenance (ids and timestamps only — no content).
const inventory = gmailObjects(oldStore).map(({ owner, ukoId, uko }) => {
  const s = uko.emailUnderstanding.source;
  return { owner, ukoId, gmailMessageId: s.gmailMessageId, threadId: s.threadId, rfcMessageId: s.rfcMessageId ?? null, sentAt: s.sourceTimestamp, firstExtractedAt: s.extractedAt, extractor: uko.emailUnderstanding.extractor?.version ?? null };
});
fs.writeFileSync(path.join(dst, 'inventory.json'), JSON.stringify(inventory));
fs.writeFileSync(path.join(dst, 'results.json'), JSON.stringify(results));
const report = { mode, at, reextraction: REEXTRACTION, extractorVersion: EXTRACTOR.version, sourceSha256, sourceBytes: sourceBuf.length, counts, comparison, timings: { extractAndCompareMs: tExtract, heapDeltaMB: heapPeakMB } };

if (mode === 'apply-scratch') {
  const outText = JSON.stringify(store);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(`${outFile}.tmp`, outText);
  fs.renameSync(`${outFile}.tmp`, outFile);
  const outputSha256 = sha(Buffer.from(outText));
  const t1 = Date.now();
  const verification = verifyScratch(text, fs.readFileSync(outFile, 'utf8'), { at });
  report.verification = { ...verification, ms: Date.now() - t1 };
  const manifest = { kind: 'aqua.gmail-reextraction/v1', reextraction: REEXTRACTION, extractorVersion: EXTRACTOR.version, at, sourceSha256, outputSha256, counts, verified: verification.ok };
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 1));
  report.outputSha256 = outputSha256;
}
const after = sha(fs.readFileSync(src));
report.sourceUnchanged = after === sourceSha256;
fs.writeFileSync(path.join(dst, `report-${mode}.json`), JSON.stringify(report, null, 1));
console.log(JSON.stringify({ mode, counts, sourceUnchanged: report.sourceUnchanged, verified: report.verification?.ok ?? null, ms: Date.now() - t0 }));
if (!report.sourceUnchanged) process.exit(3);
if (report.verification && !report.verification.ok) process.exit(4);
