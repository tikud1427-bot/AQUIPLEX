#!/usr/bin/env node
/**
 * Boot the REAL storage stack against a LOCAL rehearsal MongoDB, like a fresh
 * Render instance (empty disk, writer role), and report what users would see.
 *   REHEARSAL_URI=mongodb://127.0.0.1:57017/aqua_rehearsal node audit/recovery/prod/rehearse-boot.mjs <userId,userId>
 * Refuses any non-localhost URI. Prints counts and gate answers only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const uri = process.env.REHEARSAL_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/[A-Za-z0-9_]+$/.test(uri)) { console.error('REHEARSAL_URI must be mongodb://127.0.0.1:<port>/<db>'); process.exit(2); }
const targets = String(process.argv[2] ?? '').split(',').filter(Boolean);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const u = rel => pathToFileURL(path.join(REPO, rel)).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearse-boot-'));
const child = `
  const quiet = console.log; const lines = []; console.log = (...a) => lines.push(a.join(' '));
  const conv = await import(${JSON.stringify(u('aqua/src/memory/conversationStore.js'))});
  const mind = await import(${JSON.stringify(u('aqua/src/mind/mindStore.js'))});
  const mirror = await import(${JSON.stringify(u('aqua/src/core/mongoMirror.js'))});
  const gate = await import(${JSON.stringify(u('aqua/src/core/storeGate.js'))});
  const { default: router } = await import(${JSON.stringify(u('aqua/src/understanding/understandingRoutes.js'))});
  const { default: express } = await import(${JSON.stringify(u('node_modules/express/index.js'))});
  const app = express();
  app.use((req, _r, next) => { req.aquaUserId = req.get('x-u') || null; next(); });
  app.use(router);
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const gates = {};
  for (const id of ${JSON.stringify(targets)}) {
    const j = await (await fetch('http://127.0.0.1:' + server.address().port + '/intro/state', { headers: { 'x-u': id } })).json();
    gates[id.slice(0, 8)] = { hasIntro: j.hasIntro, score: j.score, offer: j.shouldOffer, conversations: conv.listConversationIdsForUser(id).length };
  }
  server.close();
  // One ordinary write, as a user's next message would: must land, not be refused by the shrink guard.
  const id = conv.listConversationIdsForUser(${JSON.stringify(targets[0] ?? '')})[0];
  if (id) conv.addMessage(id, 'user', 'rehearsal message', { ownerUserId: ${JSON.stringify(targets[0] ?? '')} });
  await new Promise(r => setTimeout(r, 1500));
  await mirror.__settleForTests();
  const s = mirror.getMirrorStatus();
  console.log = quiet;
  process.stdout.write('@@' + JSON.stringify({
    hydrationLine: lines.find(l => l.includes('hydration:')), storeLine: lines.find(l => l.includes('[STORE] Loaded')), mindLine: lines.find(l => l.includes('[MIND] Loaded')),
    stats: conv.getStoreStats(), minds: mind.mindStats().minds, gates,
    storeGate: gate.storeGateReason() ?? 'open', mirror: { durable: s.durable, verdict: s.verdict, sync: s.sync.status, recoveryRequired: s.sync.recoveryRequired, shrink: s.shrinkGuard, lastWriteAt: s.lastWriteAt },
  }));
  process.exit(0);
`;
const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], {
  cwd: dir, encoding: 'utf8', timeout: 300_000,
  env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONGO_URI: uri, AQUA_MIRROR_ROLE: 'writer', AQUA_DATA_DIR: dir, DATABASE_URL: '', AQUA_UUS: 'on', NODE_ENV: 'test' },
});
fs.rmSync(dir, { recursive: true, force: true });
if (!r.stdout.includes('@@')) { console.error((r.stderr || r.stdout).split('\n').slice(-15).join('\n')); process.exit(1); }
console.log(JSON.stringify(JSON.parse(r.stdout.slice(r.stdout.indexOf('@@') + 2)), null, 2));
