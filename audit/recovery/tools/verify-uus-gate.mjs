#!/usr/bin/env node
/**
 * Offline check of the recovered stores against the REAL UUS gate route.
 *
 *   node audit/recovery/tools/verify-uus-gate.mjs --work recovery-output --targets <id,id>
 *
 * Spawns an isolated child process: AQUA_DATA_DIR = a fresh temp dir holding ONLY
 * the recovered history + Mind, Mongo mirror disabled, MONGO_URI and DATABASE_URL
 * blank — the app modules it imports cannot reach any database. It mounts
 * aqua/src/understanding/understandingRoutes.js on a loopback express server and
 * asks GET /intro/state as each target. Prints hasIntro / score / offer only.
 * The temp dir is deleted afterwards.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const WORK = path.resolve(arg('--work', 'recovery-output'));
const TARGETS = String(arg('--targets', '')).split(',').map(s => s.trim()).filter(Boolean);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uus-verify-'));
try {
  fs.copyFileSync(path.join(WORK, 'history.recovered.json'), path.join(dir, '.aqua-history.json'));
  fs.copyFileSync(path.join(WORK, 'mind.recovered.json'), path.join(dir, '.aqua-mind.json'));
  const routes = pathToFileURL(path.join(REPO, 'aqua', 'src', 'understanding', 'understandingRoutes.js')).href;
  const express = pathToFileURL(path.join(REPO, 'node_modules', 'express', 'index.js')).href;
  const child = `
    const { default: router } = await import(${JSON.stringify(routes)});
    const { default: express } = await import(${JSON.stringify(express)});
    const app = express();
    app.use((req, _res, next) => { req.aquaUserId = req.get('x-test-user') || null; next(); });
    app.use(router);
    const quiet = console.log; console.log = () => {};
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const out = {};
    for (const id of ${JSON.stringify(TARGETS)}) {
      const r = await fetch('http://127.0.0.1:' + server.address().port + '/intro/state', { headers: { 'x-test-user': id } });
      const j = await r.json();
      out[id] = { status: r.status, hasIntro: j.hasIntro, score: j.score, shouldOffer: j.shouldOffer };
    }
    server.close(); console.log = quiet;
    process.stdout.write('@@' + JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], {
    cwd: dir, encoding: 'utf8', timeout: 180_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AQUA_DATA_DIR: dir, AQUA_DISABLE_MONGO_MIRROR: '1',
      MONGO_URI: '', DATABASE_URL: '', AQUA_UUS: 'on', NODE_ENV: 'test' },
  });
  if (r.status !== 0 || !r.stdout.includes('@@')) { console.error('child failed:', (r.stderr || '').split('\n').slice(-8).join('\n')); process.exit(1); }
  const res = JSON.parse(r.stdout.slice(r.stdout.indexOf('@@') + 2));
  for (const [id, v] of Object.entries(res)) console.log(`${id.slice(0, 8)}…  status=${v.status} hasIntro=${v.hasIntro} score=${v.score} offer=${v.shouldOffer}`);
  if (Object.values(res).some(v => v.status !== 200 || v.hasIntro !== true || v.shouldOffer !== false)) process.exit(2);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
