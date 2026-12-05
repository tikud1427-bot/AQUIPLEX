#!/usr/bin/env node
/**
 * Phase D — local recovery generation (OFFLINE; never touches MongoDB).
 *
 *   node audit/recovery/tools/recover.mjs \
 *     --work recovery-output \
 *     --report audit/recovery/recovery-run-summary.json \
 *     --targets 69b6c6d87c83e9504c4e0cde,69b6c1b8cd3038e700ab58ff \
 *     [--include-developer-machine]      (off by default; see Phase B §3.5)
 *
 * Reads <work>/source/aqua_kv.bson (the verified working copy made by inventory.mjs).
 * Writes, all inside <work>/ (Git-excluded):
 *   history.recovered.json, mind.recovered.json        store envelopes the app loads unchanged
 *   mind.superseded.private.json                       items a per-key merge did not keep (never lost)
 *   unresolved/                                        owner-mismatched conversation versions (if any)
 *   provenance.private.json                            per conversation / owner: contributing sources
 *   recovery-manifest.json                             counts, roles, checksums (no user content)
 * and a sanitized copy of the manifest to --report.
 * Deterministic: identical input → byte-identical output (verified by running twice).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  readBsonDump, assembleSources, unwrap, sha256, HISTORY, MIND, summarizeHistory, summarizeMind, iso,
} from './recoveryLib.mjs';
import { mergeHistory, mergeMinds } from './mergeLib.mjs';

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const WORK = path.resolve(arg('--work', 'recovery-output'));
const REPORT = arg('--report', 'audit/recovery/recovery-run-summary.json');
const TARGETS = String(arg('--targets', '')).split(',').map(s => s.trim()).filter(Boolean);
const INCLUDE_DEV = argv.includes('--include-developer-machine');
// Platform user ids whose accounts no longer exist (account deletion leaves no
// trace in these stores): their conversations and minds are removed from every
// source BEFORE merging. JSON array of user ids.
const EXCLUDE_FILE = arg('--exclude-owners');
const EXCLUDED = new Set(EXCLUDE_FILE ? JSON.parse(fs.readFileSync(EXCLUDE_FILE, 'utf8')).map(String) : []);

const SOURCE = path.join(WORK, 'source', 'aqua_kv.bson');
if (!fs.existsSync(SOURCE)) { console.error(`missing ${SOURCE} — run inventory.mjs first`); process.exit(2); }
const sourceBytes = fs.readFileSync(SOURCE);
const sourceSha = sha256(sourceBytes);

const all = assembleSources(readBsonDump(SOURCE));
const isRender = s => /^srv-/.test(s.host ?? '');
const lossSrc = all.find(s => s.store === HISTORY && s.kind === 'preserved' && isRender(s));
const lossAt = lossSrc ? Date.parse(lossSrc.preservedAt) : null;
if (!lossAt) { console.error('pre-loss baseline not found — refusing to guess'); process.exit(3); }

/** Recovery sources for one store, in chronological order of the state they hold. */
function pick(store) {
  const chosen = all.filter(s => s.store === store && s.parseOk && (
    s.kind === 'live'
    || (s.kind === 'preserved' && isRender(s) && Math.abs(Date.parse(s.preservedAt) - lossAt) < 5 * 60_000)
    || (s.kind === 'local' && isRender(s))
    || (INCLUDE_DEV && s.kind === 'local' && !isRender(s))
  ));
  const bad = all.filter(s => s.store === store && !s.parseOk && s.kind !== 'orphan');
  if (bad.length) { console.error(`${store}: ${bad.length} candidate source(s) failed integrity — refusing`); process.exit(4); }
  return chosen.sort((a, b) => a.at - b.at || a.sourceId.localeCompare(b.sourceId)).map(s => {
    const u = unwrap(s.parsed);
    let data = u.data;
    if (EXCLUDED.size) {
      const userOf = k => (k.startsWith('user:') ? k.slice(5) : null);
      data = Object.fromEntries(Object.entries(data).filter(([k, v]) => {
        if (store === HISTORY) return !EXCLUDED.has(String((Array.isArray(v) ? null : v?.meta?.userId) ?? ''));
        const owner = userOf(k) ?? (v?.adoptedInto ? userOf(String(v.adoptedInto)) : null);
        return !(owner && EXCLUDED.has(owner));
      }));
    }
    return { sourceId: s.sourceId, kind: s.kind, host: s.host, at: s.at, sha256: s.sha256, data,
      deletedOwners: u.envelope?.deletedOwners ?? {}, schema: u.schema };
  });
}

const histSrc = pick(HISTORY);
const mindSrc = pick(MIND);

// Mind first: its deletedOwners also govern history (account purge = deleteMind(user:<id>)).
const M = mergeMinds(mindSrc);
const H = mergeHistory(histSrc, { deletedOwners: M.deletedOwners });

// Deterministic envelopes: savedAt = newest source time, never the wall clock.
const savedAtH = Math.max(...histSrc.map(s => s.at));
const savedAtM = Math.max(...mindSrc.map(s => s.at));
const historyEnvelope = { __aqua: { schema: 1, savedAt: savedAtH, recoveredFrom: histSrc.map(s => s.sourceId) }, data: H.data };
const mindEnvelope = { __aqua: { schema: 1, savedAt: savedAtM, recoveredFrom: mindSrc.map(s => s.sourceId) }, data: M.data };
if (Object.keys(M.deletedOwners).length) mindEnvelope.__aqua.deletedOwners = M.deletedOwners;

// Validate: what we write parses, and matches the shapes the stores load.
const historyJson = JSON.stringify(historyEnvelope);
const mindJson = JSON.stringify(mindEnvelope);
const reH = JSON.parse(historyJson), reM = JSON.parse(mindJson);
const problems = [];
for (const [id, c] of Object.entries(reH.data)) {
  if (!Array.isArray(c.messages) || typeof c.meta !== 'object') problems.push(`history ${id}: shape`);
  for (let i = 1; i < c.messages.length; i++) if (Number(c.messages[i].ts ?? 0) < Number(c.messages[i - 1].ts ?? 0)) { problems.push(`history ${id}: order`); break; }
  if (c.messages.some(m => typeof m?.role !== 'string')) problems.push(`history ${id}: message role`);
}
for (const [o, m] of Object.entries(reM.data)) {
  if (!m || typeof m !== 'object' || typeof m.facts !== 'object' || typeof m.beliefs !== 'object') problems.push(`mind ${o}: shape`);
  if (m.ownerId && m.ownerId !== o) problems.push(`mind ${o}: ownerId mismatch`);
}
// Ownership isolation: every recovered conversation's owner equals its owner in every contributing source.
for (const [id, srcs] of Object.entries(H.provenance)) {
  const owners = new Set(srcs.map(sid => histSrc.find(s => s.sourceId === sid).data[id]).map(c => (Array.isArray(c) ? null : c?.meta?.userId ?? null)).filter(Boolean).map(String));
  if (owners.size > 1) problems.push(`history ${id}: multiple owners`);
}
// Nothing lost: every message of every chosen source is in the output (unless its owner was deleted or the version is unresolved).
const unresolvedIds = new Set(H.unresolved.map(u => `${u.sourceId}\u0000${u.conversationId}`));
let missing = 0;
for (const s of histSrc) for (const [id, c] of Object.entries(s.data)) {
  if (unresolvedIds.has(`${s.sourceId}\u0000${id}`) || !reH.data[id]) { if (!unresolvedIds.has(`${s.sourceId}\u0000${id}`) && H.stats.droppedForDeletedOwner === 0) missing++; continue; }
  const keys = new Set(reH.data[id].messages.map(m => JSON.stringify([m.role, m.ts, m.content])));
  for (const m of (Array.isArray(c) ? c : c.messages ?? [])) if (!keys.has(JSON.stringify([m.role, m.ts, m.content]))) missing++;
}
if (missing) problems.push(`${missing} source message(s) missing from output`);
// Every source mind owner is present (no deletions recorded → nothing may disappear),
// and every item key of every bag survives unless a tombstone in the output covers it.
let itemsLost = 0;
for (const s of mindSrc) for (const [o, m] of Object.entries(s.data)) {
  if (!reM.data[o]) { if (!M.deletedOwners[o]) problems.push(`mind owner ${o} missing`); continue; }
  for (const bag of ['facts', 'beliefs', 'goals', 'episodes', 'files']) for (const key of Object.keys(m?.[bag] ?? {})) {
    if (reM.data[o][bag]?.[key]) continue;
    if (Number(reM.data[o].tombstones?.[bag]?.[key] ?? 0) > 0) continue;
    itemsLost++;
  }
}
if (itemsLost) problems.push(`${itemsLost} mind item(s) lost without a tombstone`);
if (problems.length) { console.error(`VALIDATION FAILED (${problems.length}):\n  ${problems.slice(0, 20).join('\n  ')}`); process.exit(5); }

// ── write outputs ────────────────────────────────────────────────────────────
const w = (rel, body) => { const p = path.join(WORK, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return { file: rel, sha256: sha256(body), bytes: Buffer.byteLength(body) }; };
const outputs = [
  w('history.recovered.json', historyJson),
  w('mind.recovered.json', mindJson),
  w('mind.superseded.private.json', JSON.stringify(M.superseded, null, 1)),
  w('provenance.private.json', JSON.stringify({ history: H.provenance, mind: M.provenance, historyConflicts: H.conflicts }, null, 1)),
];
fs.rmSync(path.join(WORK, 'unresolved'), { recursive: true, force: true });
for (const u of H.unresolved) outputs.push(w(path.join('unresolved', `${u.conversationId}.${sha256(u.sourceId).slice(0, 8)}.json`), JSON.stringify(u)));

const beforeH = Object.fromEntries(histSrc.map(s => [s.sourceId, summarizeHistory(s.data, TARGETS)]));
const beforeM = Object.fromEntries(mindSrc.map(s => [s.sourceId, summarizeMind(s.data, { deletedOwners: s.deletedOwners }, TARGETS)]));
const manifest = {
  tool: 'audit/recovery/tools/recover.mjs', options: { includeDeveloperMachine: INCLUDE_DEV, excludedOwners: EXCLUDED.size },
  source: { file: 'source/aqua_kv.bson', sha256: sourceSha, bytes: sourceBytes.length, lossEvent: iso(lossAt) },
  history: {
    sources: histSrc.map(s => ({ sourceId: s.sourceId, kind: s.kind, host: s.host, stateAt: iso(s.at), sha256: s.sha256 })),
    before: beforeH, after: summarizeHistory(reH.data, TARGETS), mergeStats: H.stats,
    unresolvedConflicts: H.conflicts.map(c => ({ ...c })),
  },
  mind: {
    sources: mindSrc.map(s => ({ sourceId: s.sourceId, kind: s.kind, host: s.host, stateAt: iso(s.at), sha256: s.sha256 })),
    before: beforeM, after: summarizeMind(reM.data, { deletedOwners: M.deletedOwners }, TARGETS), mergeStats: M.stats,
    supersededByBag: M.superseded.reduce((acc, x) => { acc[x.bag] = (acc[x.bag] ?? 0) + 1; return acc; }, {}),
  },
  notRecovered: {
    '.aqua-ledger.json': 'global aggregates, no user content (Phase C §4)',
    '.aqua-cognition.json': 'global aggregates, no user content (Phase C §4)',
    '.aqua-ids.json': 'per-owner entity index; deferred, needs canonical-id reconciliation (Phase C §4)',
    '.aqua-reasoning-graph.json': 'per-owner entity index; deferred (Phase C §4)',
  },
  validation: { problems: 0, messagesMissing: 0, ownershipIsolation: 'every recovered conversation has one owner across all contributing sources' },
  outputs,
};
const manifestJson = JSON.stringify(manifest, null, 2);
fs.writeFileSync(path.join(WORK, 'recovery-manifest.json'), manifestJson);
fs.mkdirSync(path.dirname(REPORT), { recursive: true });
fs.writeFileSync(REPORT, manifestJson);   // counts, ids of sources, hashes only

console.log(`source ${sourceSha.slice(0, 16)}… loss ${iso(lossAt)}`);
console.log(`history: ${histSrc.length} sources → ${H.stats.conversations} conversations, ${H.stats.messages} messages, ${H.stats.distinctOwners} owners, intro ${H.stats.introMarked}; merged ${H.stats.mergedConversations}, owner conflicts ${H.stats.ownerConflicts}, dup collapsed ${H.stats.duplicateMessagesCollapsed}`);
console.log(`mind: ${mindSrc.length} sources → ${M.stats.minds} minds (${M.stats.userMinds} user), merged owners ${M.stats.mergedOwners}, turnCount summed ${M.stats.turnCountSummed}/max ${M.stats.turnCountMax}, superseded ${M.stats.supersededItems}, totals ${JSON.stringify(M.stats.totals)}`);
for (const t of TARGETS) console.log(`target ${t.slice(0, 8)}…: history ${JSON.stringify(manifest.history.after.targets[t])} mind ${JSON.stringify(manifest.mind.after.targets[t])}`);
for (const o of outputs) console.log(`  ${o.file} ${o.bytes} B sha256 ${o.sha256.slice(0, 16)}…`);
