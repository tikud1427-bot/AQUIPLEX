#!/usr/bin/env node
/**
 * Gmail Phase 4H (2026-11-29, PROTOTYPE) — OFFLINE migration of an existing UKO store into the
 * encrypted storage (raw text → raw segments, previous generations → rollback segments), then the
 * scrub of every plaintext copy. connect/gmail/emailStorageMigrationOffline.js describes the
 * protocol. Nothing runs this automatically; it is not wired into the product.
 *
 * Use it for stores the API process cannot hold (measured: 5,000 messages in a 512 MB container).
 * Run it with the API STOPPED, against the API's own data dir, connector key and mirror:
 *
 *   AQUA_DATA_DIR=<dir> MONGO_URI=<uri> AQUA_CONNECTOR_KEY=<key> \
 *     node scripts/gmail-storage-migrate.mjs --i-stopped-the-api [--owner user:<id>] [--batch 128] [--report-memory]
 *
 * It never loads the whole store (files/ukoStore.js is not imported). Exit code 0 when COMPLETE,
 * 2 otherwise (the journal stays pending; running it again resumes). Do not run it against a
 * production data dir or database without explicit approval.
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const flag = n => args.includes(n);
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
if (!flag('--i-stopped-the-api')) {
  console.error('Refusing: pass --i-stopped-the-api. This must run while no API instance uses the data dir.');
  process.exit(64);
}
if (!process.env.AQUA_DATA_DIR) { console.error('Refusing: AQUA_DATA_DIR is required (the data dir to migrate).'); process.exit(64); }
if (process.env.MONGO_URI && !process.env.AQUA_MIRROR_ROLE) process.env.AQUA_MIRROR_ROLE = 'writer';   // the lease still refuses a second writer

let peak = { heap: 0, rss: 0 };
const sample = () => { const m = process.memoryUsage(); peak.heap = Math.max(peak.heap, m.heapUsed); peak.rss = Math.max(peak.rss, m.rss); };
const timer = flag('--report-memory') ? setInterval(sample, 20) : null;
const MB = b => +(b / 1048576).toFixed(1);
const cg = f => { try { return Number(fs.readFileSync(`/sys/fs/cgroup/${f}`, 'utf8').trim()); } catch { return null; } };

const mirror = await import('../src/core/mongoMirror.js');
await import('../src/core/dataDir.js');                     // boot hydration, exactly as the API
sample();
const afterBoot = { heapMB: MB(process.memoryUsage().heapUsed), rssMB: MB(process.memoryUsage().rss) };
const { createCredentialVault } = await import('../src/connect/credentialVault.js');
const raw = await import('../src/files/rawSidecar.js');
raw.enableRawSidecar({ vault: createCredentialVault(), rollback: true });
const off = await import('../src/connect/gmail/emailStorageMigrationOffline.js');
const t0 = Date.now();
let result;
try {
  result = await off.migrateStoreOffline({ ...(opt('--owner') ? { ownerId: opt('--owner') } : {}), ...(opt('--batch') ? { batchSize: Number(opt('--batch')) } : {}) });
} catch (err) {
  result = { state: 'error', error: String(err?.message ?? err).slice(0, 300) };
}
const ms = Date.now() - t0;
await mirror.drainMirror(15_000);
sample();
if (timer) clearInterval(timer);
const report = {
  state: result.state, code: result.code ?? null, reason: result.reason ?? null, ms,
  sources: result.sources ?? null, objects: result.objects ?? null, moved: result.moved ?? null,
  scrub: result.scrub ? { ok: result.scrub.ok, local: result.scrub.local, mirror: { rewritten: result.scrub.mirror?.rewritten, partsDeleted: result.scrub.mirror?.partsDeleted, bytesRead: result.scrub.mirror?.bytesRead, bytesWritten: result.scrub.mirror?.bytesWritten }, counts: result.scrub.counts, older: result.scrub.older, problems: result.scrub.problems } : null,
  scanOk: result.scan?.ok ?? null, scanProblems: (result.scan?.problems ?? []).slice(0, 5), results: result.results ?? [],
  memory: flag('--report-memory') ? { node: process.version, afterBoot, peakHeapMB: MB(peak.heap), peakRssMB: MB(peak.rss), cgroupPeakMB: cg('memory.peak') != null ? MB(cg('memory.peak')) : null, cgroupMaxMB: cg('memory.max') != null ? MB(cg('memory.max')) : null } : undefined,
};
process.stdout.write(`${JSON.stringify(report)}\n`);
process.exit(result.state === 'complete' || result.state === 'complete-unconfirmed' ? 0 : 2);
