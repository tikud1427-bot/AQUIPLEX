/**
 * Temp files of the UKO store (Gmail Phases 4H/4I): their names, and which are STALE — written by
 * a process that is gone. A stale temp file can hold any older state of the store: plaintext raw
 * text or previous generations from before a migration or an activation, or content an erasure
 * covers. Used by the migration/scrub (connect/gmail/emailStorageShared.js) and by the erasure
 * path (files/ukoErasure.js).
 *
 * A pid alone does not identify the writer: in a container every process is pid 1, so a temp file
 * left by a crashed predecessor carries this process's own pid (measured in Phase 4H: a plaintext
 * `..aqua-uko.json.tmp.1.5` left by an API that died mid-write). Stale = another pid, OR written
 * before this process started (this process's own temp files are always newer).
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../core/dataDir.js';

const UKO_FILE = dataPath('.aqua-uko.json');
const UKO_NAME = path.basename(UKO_FILE);
const esc = s => s.replace(/\./g, '\\.');
const PATTERNS = [
  new RegExp(`^\\.${esc(UKO_NAME)}\\.tmp\\.(\\d+)\\.\\d+$`),     // jsonFileAdapter temp
  new RegExp(`^${esc(UKO_NAME)}\\.tmp\\.(\\d+)$`),               // mirror temp
  new RegExp(`^\\.${esc(UKO_NAME)}\\.hydrate\\.(\\d+)$`),        // hydration temp
  new RegExp(`^\\.${esc(UKO_NAME)}\\.mirror-(\\d+)-\\d+$`),       // mirror upload snapshot
  new RegExp(`^${esc(UKO_NAME)}\\.(?:scrub|migrate)\\.(\\d+)\\.tmp$`),   // migration / scrub temp files
];
/** The writer pid in a store temp file's name, or null when `name` is not one. */
export const tempPid = name => { for (const re of PATTERNS) { const m = name.match(re); if (m) return Number(m[1]); } return null; };
const PROCESS_START_MS = Date.now() - Math.round(process.uptime() * 1000);
/** Is `name` (in `dir`) a store temp file of a process that is gone? */
export function staleTemp(dir, name) {
  const pid = tempPid(name);
  if (pid == null) return false;
  if (pid !== process.pid) return true;
  try { return fs.statSync(path.join(dir, name)).mtimeMs < PROCESS_START_MS - 1000; } catch { return false; }
}
/** Delete every stale temp file of the store. This process's own temp files are never touched. */
export function deleteStaleTempFiles() {
  const dir = path.dirname(UKO_FILE);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const f of names) {
    if (!staleTemp(dir, f)) continue;
    try { fs.unlinkSync(path.join(dir, f)); n++; } catch { /* gone */ }
  }
  return n;
}
