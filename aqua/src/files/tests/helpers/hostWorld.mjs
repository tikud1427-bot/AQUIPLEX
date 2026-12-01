/**
 * TEST ONLY — a disposable "world" for host-process tests: a temp dir, a file-backed fake
 * mirror, fresh data directories ("disks"), and a runner for helpers/erasureHost.mjs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mirrorBodies } from './fileBackedMongo.mjs';

const AQUA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const HOST = path.join(AQUA, 'src/files/tests/helpers/erasureHost.mjs');
const OFFLINE_HOST = path.join(AQUA, 'src/files/tests/helpers/offlineHost.mjs');   // Phase 4H: no ukoStore import

export function world(tag, { chunkBytes = 10_000_000, sidecar = false, rollback = false } = {}) {
  // rollback: the Phase 4G encrypted rollback store ON too (implies the sidecar).
  if (rollback) sidecar = true;
  // sidecar: the Phase 4F raw-content sidecar prototype ON in every host of this world (fixed test key).
  const sidecarKey = sidecar ? 'a1'.repeat(32) : '';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gmail-f1-${tag}-`));
  const mongo = path.join(dir, 'mongo.json');
  // LIVE: a disposable local MongoDB (ERASURE_LIVE_MONGO_BASE, e.g. mongodb://127.0.0.1:57017) —
  // one aqua_disposable_* database per world. Tampering (writeDocs) is imported before the next host.
  const base = process.env.ERASURE_LIVE_MONGO_BASE || '';
  const liveUri = base ? `${base.replace(/\/+$/, '')}/aqua_disposable_${tag.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_${Math.random().toString(36).slice(2, 8)}` : '';
  let importNext = false;
  const userSuffix = Math.random().toString(36).slice(2, 8);
  let disks = 0;
  const w = {
    dir, mongo,
    disk: () => { const d = path.join(dir, `disk${++disks}`); fs.mkdirSync(d); return d; },
    /** Run one host. allowErrors: return null when the host exits non-zero (an interruption). */
    host(disk, ops, { down = false, allowErrors = false, env = {}, offline = false } = {}) {
      const res = spawnSync(process.execPath, [offline ? OFFLINE_HOST : HOST, JSON.stringify(ops)], {
        cwd: AQUA, encoding: 'utf8', timeout: 180_000,
        env: { ...process.env, AQUA_DATA_DIR: disk, ERASURE_FAKE_MONGO: mongo, ERASURE_FAKE_DOWN: down ? '1' : '', MONGO_URI: '', AQUA_MIRROR_CHUNK_BYTES: String(chunkBytes),
          ERASURE_MONGO_URI: liveUri, ERASURE_IMPORT: importNext ? '1' : '', ERASURE_USER_SUFFIX: liveUri ? userSuffix : '', ERASURE_SIDECAR_KEY: sidecarKey, ERASURE_ROLLBACK_STORE: rollback ? '1' : '', ERASURE_SIDECAR_PREV_KEYS: '', ...env },
      });
      importNext = false;
      w.lastStdout = res.stdout ?? ''; w.lastStatus = res.status; w.lastStderr = res.stderr ?? '';
      if (allowErrors && res.status !== 0) return null;
      const last = (res.stdout ?? '').trim().split('\n').at(-1);
      let out;
      try { out = JSON.parse(last); } catch { throw new Error(`host failed (status ${res.status}): ${(res.stderr ?? '').slice(-3000)}`); }
      if (!allowErrors) for (const o of out) if (o.error) throw new Error(`${o.op}: ${o.error}\n--- stderr ---\n${(res.stderr ?? '').slice(-3000)}`);
      w.lastStderr = res.stderr ?? '';
      return out;
    },
    /** Occurrences of a marker in every mirror body (live, copies, reassembled part sets). */
    scan(marker) {
      const hits = [];
      for (const b of mirrorBodies(mongo)) { const n = b.json.split(marker).length - 1; if (n) hits.push({ id: b.id, kind: b.kind, n }); }
      return hits;
    },
    docs: () => JSON.parse(fs.readFileSync(mongo, 'utf8')),
    writeDocs: d => { fs.writeFileSync(mongo, JSON.stringify(d)); importNext = true; },
    live: !!liveUri,
    /** The owner key a test user has in the store (live worlds suffix user ids per world). */
    ownerKey: u => `user:${liveUri ? `${u}-${userSuffix}` : u}`,
    sidecarKey,
  };
  return w;
}
export const by = (out, op, i = 0) => out.filter(o => o.op === op)[i];
