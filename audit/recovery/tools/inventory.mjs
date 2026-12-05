#!/usr/bin/env node
/**
 * Phase B — recovery source inventory (READ-ONLY, OFFLINE).
 *
 *   node audit/recovery/tools/inventory.mjs \
 *     --original aqua-kv-backup-20261124-105334/aidex/aqua_kv.bson \
 *     --work recovery-output \
 *     --public audit/recovery/recovery-source-comparison.json \
 *     --targets 69b6c6d87c83e9504c4e0cde,69b6c1b8cd3038e700ab58ff
 *
 * 1. Copies the original dump to <work>/source/aqua_kv.bson (once), verifies the
 *    SHA-256 of the copy equals the original, and reads ONLY the copy.
 * 2. Assembles every generation of every store (live, preserved, local-recovery,
 *    orphaned chunk sets), checks integrity and JSON parsing.
 * 3. Writes a SANITIZED comparison (counts only) to --public and a private
 *    per-conversation index (ids + counts, no text) to <work>/inventory.private.json.
 * Prints counts only. No network, no database driver.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  readBsonDump, assembleSources, unwrap, sha256, summarizeHistory, summarizeMind, compareHistory,
  HISTORY, MIND, convMeta, convMessages, iso,
} from './recoveryLib.mjs';

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const ORIGINAL = arg('--original');
const WORK = arg('--work', 'recovery-output');
const PUBLIC = arg('--public', 'audit/recovery/recovery-source-comparison.json');
const TARGETS = String(arg('--targets', '')).split(',').map(s => s.trim()).filter(Boolean);
if (!ORIGINAL) { console.error('--original <aqua_kv.bson> is required'); process.exit(2); }

// ── 1. working copy ──────────────────────────────────────────────────────────
const srcDir = path.join(WORK, 'source');
const copy = path.join(srcDir, 'aqua_kv.bson');
fs.mkdirSync(srcDir, { recursive: true });
const origHash = sha256(fs.readFileSync(ORIGINAL));
if (!fs.existsSync(copy)) fs.copyFileSync(ORIGINAL, copy, fs.constants.COPYFILE_EXCL);
const copyHash = sha256(fs.readFileSync(copy));
if (copyHash !== origHash) { console.error('working copy hash differs from the original — refusing to continue'); process.exit(3); }

// ── 2. sources ───────────────────────────────────────────────────────────────
const docs = readBsonDump(copy);
const sources = assembleSources(docs);

/** Role of a source for recovery, and why. */
function classify(s, lossAt) {
  const render = /^srv-/.test(s.host ?? '');
  if (s.kind === 'live') return { role: 'current-live', candidate: true, why: 'Current production state (post-loss writes). Never discarded.' };
  if (s.kind === 'preserved' && render && lossAt && Math.abs(Date.parse(s.preservedAt) - lossAt) < 5 * 60_000)
    return { role: 'pre-loss-baseline', candidate: true, why: 'Generation the 2026-11-16 instance preserved immediately before landing its empty-based store: the last complete production state.' };
  if (s.kind === 'preserved') return { role: 'preserved-generation', candidate: true, why: 'CAS-preserved production generation.' };
  if (s.kind === 'local' && render) return { role: 'stranded-production-writes', candidate: true,
    why: 'Local copy of a Render process that ran unverified: its users\' writes never reached the live doc. Started from an empty store, so absence is not deletion.' };
  if (s.kind === 'local') return { role: 'developer-machine', candidate: false,
    why: 'Local copy from a non-Render host (developer machine). Mixes hydrated production data with local activity; excluded by default, reported for decision.' };
  return { role: 'orphan', candidate: false, why: 'Orphaned chunk generation; not referenced by any manifest.' };
}

// The loss instant: the Render-preserved history generation on 2026-11-16.
const lossSrc = sources.find(s => s.store === HISTORY && s.kind === 'preserved' && /^srv-/.test(s.host ?? ''));
const lossAt = lossSrc ? Date.parse(lossSrc.preservedAt) : null;

const pub = {
  generatedAt: new Date().toISOString(),
  input: { original: path.basename(ORIGINAL), originalSha256: origHash, workingCopySha256: copyHash, documents: docs.length },
  lossEvent: lossSrc ? { preservedAt: lossSrc.preservedAt, byHost: lossSrc.host } : null,
  storesOverview: [],
  history: { sources: [], comparisonsAgainstBaseline: {} },
  mind: { sources: [] },
  candidates: {},
};
const priv = { generatedAt: pub.generatedAt, history: {}, mind: {} };

for (const s of sources) {
  const c = classify(s, lossAt);
  pub.storesOverview.push({ store: s.store, sourceId: s.sourceId, kind: s.kind, host: s.host, at: s.atIso, genAt: s.genAt,
    bytes: s.bytes, sha256: s.sha256, integrity: s.integrity, parseOk: s.parseOk, role: c.role });
}
pub.storesOverview.sort((a, b) => a.store.localeCompare(b.store) || String(a.at).localeCompare(String(b.at)));

const hist = sources.filter(s => s.store === HISTORY).sort((a, b) => a.at - b.at);
const baseline = hist.find(s => classify(s, lossAt).role === 'pre-loss-baseline');
const baseData = baseline?.parseOk ? unwrap(baseline.parsed).data : null;
for (const s of hist) {
  const c = classify(s, lossAt);
  const u = s.parseOk ? unwrap(s.parsed) : null;
  pub.history.sources.push({ sourceId: s.sourceId, kind: s.kind, host: s.host, at: s.atIso, bytes: s.bytes, sha256: s.sha256,
    integrity: s.integrity, parseOk: s.parseOk, schema: u?.schema ?? null, ...c,
    summary: u ? summarizeHistory(u.data, TARGETS) : null });
  if (u && baseData && s !== baseline) pub.history.comparisonsAgainstBaseline[s.sourceId] = compareHistory(baseData, u.data);
  if (u) priv.history[s.sourceId] = Object.fromEntries(Object.entries(u.data).map(([id, conv]) => [id, {
    userId: convMeta(conv).userId ?? null, kind: convMeta(conv).kind ?? null, messages: convMessages(conv).length,
    createdAt: iso(convMeta(conv).createdAt), updatedAt: iso(convMeta(conv).updatedAt),
  }]));
}

const minds = sources.filter(s => s.store === MIND).sort((a, b) => a.at - b.at);
for (const s of minds) {
  const c = classify(s, lossAt);
  const u = s.parseOk ? unwrap(s.parsed) : null;
  pub.mind.sources.push({ sourceId: s.sourceId, kind: s.kind, host: s.host, at: s.atIso, bytes: s.bytes, sha256: s.sha256,
    integrity: s.integrity, parseOk: s.parseOk, schema: u?.schema ?? null, ...c,
    summary: u ? summarizeMind(u.data, u.envelope, TARGETS) : null });
  if (u) priv.mind[s.sourceId] = Object.fromEntries(Object.entries(u.data).map(([o, m]) => [o, {
    beliefs: Object.keys(m?.beliefs ?? {}).length, goals: Object.keys(m?.goals ?? {}).length, facts: Object.keys(m?.facts ?? {}).length,
    createdAt: iso(m?.createdAt), updatedAt: iso(m?.updatedAt ?? m?.ts), adoptedInto: m?.adoptedInto ?? null,
  }]));
}

// Cross-source owner integrity: one conversation id must belong to one user everywhere.
const ownerOf = new Map(); let crossOwner = 0; let multiSource = 0;
for (const [sid, convs] of Object.entries(priv.history)) for (const [id, c] of Object.entries(convs)) {
  if (!ownerOf.has(id)) { ownerOf.set(id, { owner: c.userId, n: 1 }); continue; }
  const e = ownerOf.get(id); e.n++; if (e.n === 2) multiSource++;
  if (e.owner && c.userId && String(e.owner) !== String(c.userId)) crossOwner++;
}
pub.history.conversationIdsInMoreThanOneSource = multiSource;
pub.history.conversationIdsWithConflictingOwner = crossOwner;

const pick = list => list.filter(x => x.candidate).map(x => ({ sourceId: x.sourceId, role: x.role, why: x.why }));
pub.candidates = { history: pick(pub.history.sources), mind: pick(pub.mind.sources),
  excluded: [...pub.history.sources, ...pub.mind.sources].filter(x => !x.candidate).map(x => ({ sourceId: x.sourceId, role: x.role, why: x.why })) };

fs.mkdirSync(path.dirname(PUBLIC), { recursive: true });
fs.writeFileSync(PUBLIC, JSON.stringify(pub, null, 2));
fs.writeFileSync(path.join(WORK, 'inventory.private.json'), JSON.stringify(priv, null, 2));

// ── terminal: counts only ────────────────────────────────────────────────────
console.log(`dump: ${docs.length} docs, original sha256 ${origHash.slice(0, 16)}…, copy verified`);
console.log(`loss event: ${pub.lossEvent?.preservedAt ?? 'not found'}`);
for (const [label, list] of [['HISTORY', pub.history.sources], ['MIND', pub.mind.sources]]) {
  console.log(`\n${label}`);
  for (const s of list) {
    const x = s.summary ?? {};
    const counts = label === 'HISTORY' ? `conv=${x.conversations} msg=${x.messages} owners=${x.distinctOwners} intro=${x.introMarked}`
      : `minds=${x.minds} user=${x.userMinds} beliefs=${x.totals?.beliefs} goals=${x.totals?.goals} facts=${x.totals?.facts} delOwners=${x.deletedOwners}`;
    console.log(`  ${s.role.padEnd(26)} ${String(s.host).slice(0, 40).padEnd(40)} ${String(s.at).slice(0, 19)} ${s.integrity}${s.parseOk ? '' : ' UNPARSEABLE'}  ${counts}`);
  }
}
console.log(`\nconversation ids in >1 source: ${multiSource}; with conflicting owner: ${crossOwner}`);
