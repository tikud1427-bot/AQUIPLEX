/**
 * AQUIPLEX production data recovery — shared library (2026-11-24).
 *
 * OFFLINE BY CONSTRUCTION
 *   · Imports only node built-ins and `bson` (a pure BSON codec). No MongoDB
 *     driver, no mongoose, no application module: importing any AQUA store
 *     would run hydrateFromMongo() at import time. A test (recoveryTool.test.mjs)
 *     asserts this file and the CLIs import nothing else.
 *   · Reads a mongodump `.bson` file; never writes anywhere except where the
 *     CLI explicitly asks (and the CLI refuses to write inside the source).
 *   · Every summary is counts, ids, timestamps, hashes. Message text, facts and
 *     belief values are never returned by a summarizer.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { deserialize } = require('bson');

export const CANARY_ID = '.aqua-mirror-canary';
export const LOCK_ID = '.aqua-mirror-writer';
export const CONFLICT_PREFIX = 'conflict/';
export const HISTORY = '.aqua-history.json';
export const MIND = '.aqua-mind.json';

export const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
export const iso = ms => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null);
export const genMs = g => (Number.isFinite(Number(g)) ? Math.floor(Number(g) / 1000) : null);
export const hostOf = id => (id ? String(id).split(':')[0] : null);

// ── BSON dump ────────────────────────────────────────────────────────────────

/** Parse a mongodump .bson buffer (concatenated documents). Throws on a torn file. */
export function parseBsonDump(buf) {
  const docs = [];
  let off = 0;
  while (off < buf.length) {
    if (off + 4 > buf.length) throw new Error(`torn BSON at offset ${off}`);
    const len = buf.readInt32LE(off);
    if (len < 5 || off + len > buf.length) throw new Error(`invalid BSON length ${len} at offset ${off}`);
    docs.push(deserialize(buf.subarray(off, off + len), { promoteLongs: true, promoteValues: true }));
    off += len;
  }
  return docs;
}

export function readBsonDump(file) { return parseBsonDump(fs.readFileSync(file)); }

// ── Sources (every generation of every store that can be assembled) ─────────

const isConflict = d => !!d.conflict || String(d._id ?? '').startsWith(CONFLICT_PREFIX);

/**
 * Assemble every store generation the dump holds.
 * kind: 'live' | 'preserved' (CAS-preserved foreign generation) | 'local' (local-recovery copy) | 'orphan'
 * Returns [{ sourceId, store, kind, host, gen, genAt, at, json|null, integrity }]
 */
export function assembleSources(docs) {
  const parts = docs.filter(d => d.part === true);
  const partsBy = new Map();
  for (const p of parts) {
    const k = `${p.of}\u0000${p.gen}`;
    if (!partsBy.has(k)) partsBy.set(k, []);
    partsBy.get(k).push(p);
  }
  const used = new Set();
  const join = (of, gen, expected) => {
    const k = `${of}\u0000${gen}`;
    const ps = (partsBy.get(k) ?? []).slice().sort((a, b) => a.i - b.i);
    used.add(k);
    if (!ps.length) return { json: null, integrity: 'parts-missing', partsFound: 0 };
    if (expected && ps.length !== expected) return { json: null, integrity: `parts-count-mismatch ${ps.length}/${expected}`, partsFound: ps.length };
    if (ps.some((p, i) => p.i !== i || typeof p.json !== 'string')) return { json: null, integrity: 'parts-gap-or-invalid', partsFound: ps.length };
    return { json: ps.map(p => p.json).join(''), integrity: 'complete', partsFound: ps.length };
  };

  const out = [];
  for (const d of docs) {
    if (d.part === true || d._id === CANARY_ID || d._id === LOCK_ID) continue;
    const conflict = isConflict(d);
    const store = conflict ? String(d.of ?? '') : String(d._id);
    const kind = !conflict ? 'live' : (d.localRecovery ? 'local' : 'preserved');
    let body;
    if (d.chunked) {
      // preserveForeignGeneration keeps parts under the LIVE name; preserveLocal under its own id.
      const partsOwner = kind === 'local' ? d._id : (kind === 'preserved' ? d.of : d._id);
      body = join(partsOwner, d.gen, d.parts);
    } else {
      body = typeof d.json === 'string' ? { json: d.json, integrity: 'complete', partsFound: 0 } : { json: null, integrity: 'body-missing', partsFound: 0 };
    }
    const writer = kind === 'live' ? d.writer : (d.preservedBy ?? d.writer);
    const at = kind === 'live' ? Number(d.updatedAt ?? genMs(d.gen) ?? 0)
      : kind === 'local' ? Number(d.preservedAt ?? d.updatedAt ?? 0)
      : Number(genMs(d.gen) ?? d.updatedAt ?? 0);   // a preserved generation's state is as of its gen
    out.push({
      sourceId: String(d._id), store, kind, host: hostOf(writer), gen: d.gen ?? null, genAt: iso(genMs(d.gen)),
      at, atIso: iso(at), preservedAt: iso(d.preservedAt), chunked: !!d.chunked, ...body,
    });
  }
  // Complete orphaned generations (no manifest references them).
  for (const [k, ps] of partsBy) {
    if (used.has(k)) continue;
    const [of, genStr] = k.split('\u0000');
    const gen = Number(genStr);
    const body = join(of, gen, 0);
    out.push({ sourceId: `orphan:${of}@${gen}`, store: of, kind: 'orphan', host: null, gen, genAt: iso(genMs(gen)),
      at: genMs(gen), atIso: iso(genMs(gen)), preservedAt: null, chunked: true, ...body });
  }
  for (const s of out) {
    s.bytes = s.json == null ? null : Buffer.byteLength(s.json, 'utf8');
    s.sha256 = s.json == null ? null : sha256(s.json);
    s.parsed = undefined;
    if (s.json != null) {
      try { s.parsed = JSON.parse(s.json); s.parseOk = true; } catch { s.parseOk = false; s.integrity = 'json-unparseable'; }
    } else s.parseOk = false;
  }
  return out;
}

/** Envelope-tolerant unwrap (same contract as atomicStore.unwrapStore). */
export function unwrap(parsed) {
  const isEnv = parsed && typeof parsed === 'object' && parsed.__aqua && 'data' in parsed;
  return { schema: isEnv ? (parsed.__aqua.schema ?? 0) : 0, data: isEnv ? parsed.data : parsed, envelope: isEnv ? parsed.__aqua : null };
}

// ── History ──────────────────────────────────────────────────────────────────

export const convMessages = c => (Array.isArray(c) ? c : (Array.isArray(c?.messages) ? c.messages : []));
export const convMeta = c => (Array.isArray(c) ? {} : (c?.meta && typeof c.meta === 'object' ? c.meta : {}));

/**
 * Stable identity of a message across snapshots. A `mid` (partition mode) is
 * authoritative; otherwise role + ts + content hash. The index-based legacy key
 * is NOT stable across snapshots and is never used.
 */
export function messageKey(m) {
  if (m && typeof m.mid === 'string' && m.mid) return `mid:${m.mid}`;
  const content = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? null);
  return `h:${m?.role ?? '?'}:${Number(m?.ts ?? 0)}:${sha256(content).slice(0, 32)}`;
}

export function summarizeHistory(data, targets = []) {
  const convs = Object.entries(data ?? {});
  const owners = new Set();
  let messages = 0, unowned = 0, intro = 0, dupMsgs = 0, badMsgs = 0, minTs = Infinity, maxTs = -Infinity;
  for (const [, c] of convs) {
    const meta = convMeta(c), msgs = convMessages(c);
    if (meta.userId) owners.add(String(meta.userId)); else unowned++;
    if (meta.kind === 'understanding_intro') intro++;
    messages += msgs.length;
    const seen = new Set();
    for (const m of msgs) {
      if (!m || typeof m !== 'object' || typeof m.role !== 'string') badMsgs++;
      const k = messageKey(m); if (seen.has(k)) dupMsgs++; seen.add(k);
      const t = Number(m?.ts); if (Number.isFinite(t) && t > 0) { minTs = Math.min(minTs, t); maxTs = Math.max(maxTs, t); }
    }
    for (const t of [meta.createdAt, meta.updatedAt].map(Number)) if (Number.isFinite(t) && t > 0) { minTs = Math.min(minTs, t); maxTs = Math.max(maxTs, t); }
  }
  return {
    conversations: convs.length, messages, distinctOwners: owners.size, unownedConversations: unowned,
    introMarked: intro, duplicateMessagesWithinConversation: dupMsgs, malformedMessages: badMsgs,
    oldest: iso(minTs === Infinity ? null : minTs), newest: iso(maxTs === -Infinity ? null : maxTs),
    targets: Object.fromEntries(targets.map(id => {
      const mine = convs.filter(([, c]) => String(convMeta(c).userId ?? '') === id);
      return [id, { conversations: mine.length, messages: mine.reduce((s, [, c]) => s + convMessages(c).length, 0),
        introMarked: mine.filter(([, c]) => convMeta(c).kind === 'understanding_intro').length }];
    })),
  };
}

/** Sanitized comparison of history snapshot B against base A (counts only). */
export function compareHistory(a, b) {
  const A = a ?? {}, B = b ?? {};
  let onlyA = 0, onlyB = 0, both = 0, ownerMismatch = 0, sameMessages = 0, bExtendsA = 0, diverged = 0, newMsgsInB = 0, msgsOnlyInA = 0;
  for (const id of new Set([...Object.keys(A), ...Object.keys(B)])) {
    const ca = A[id], cb = B[id];
    if (ca && !cb) { onlyA++; continue; }
    if (!ca && cb) { onlyB++; continue; }
    both++;
    const oa = convMeta(ca).userId ?? null, ob = convMeta(cb).userId ?? null;
    if (oa && ob && String(oa) !== String(ob)) { ownerMismatch++; continue; }
    const ka = new Set(convMessages(ca).map(messageKey)), kb = new Set(convMessages(cb).map(messageKey));
    const inBnotA = [...kb].filter(k => !ka.has(k)).length, inAnotB = [...ka].filter(k => !kb.has(k)).length;
    newMsgsInB += inBnotA; msgsOnlyInA += inAnotB;
    if (!inBnotA && !inAnotB) sameMessages++; else if (!inAnotB) bExtendsA++; else diverged++;
  }
  return { conversationsOnlyInBase: onlyA, conversationsOnlyInOther: onlyB, conversationsInBoth: both,
    ownerMismatches: ownerMismatch, identical: sameMessages, otherExtendsBase: bExtendsA, diverged,
    messagesOnlyInOther: newMsgsInB, messagesOnlyInBase: msgsOnlyInA };
}

// ── Mind ─────────────────────────────────────────────────────────────────────

export const TOMBSTONE_BAGS = Object.freeze(['facts', 'beliefs', 'goals', 'episodes', 'files']);
// Same definition as aqua/src/mind/mindStore.js itemTime AFTER the Phase E fix:
// episodes carry startedAt/lastActivityAt (mindSchema.createEpisode) and had itemTime 0.
const n = v => { const x = Number(v ?? 0); return Number.isFinite(x) ? x : 0; };
export const itemTime = x => Math.max(n(x?.updatedAt), n(x?.ts), n(x?.createdAt), n(x?.lastReferencedAt), n(x?.lastActivityAt), n(x?.startedAt));
export const tsOf = x => Number(x?.ts ?? x?.updatedAt ?? 0);
const count = o => (o && typeof o === 'object' ? Object.keys(o).length : 0);

export function summarizeMind(data, envelope, targets = []) {
  const owners = Object.keys(data ?? {});
  const tot = { beliefs: 0, goals: 0, facts: 0, episodes: 0, files: 0, tombstones: 0 };
  for (const m of Object.values(data ?? {})) {
    for (const b of ['beliefs', 'goals', 'facts', 'episodes', 'files']) tot[b] += count(m?.[b]);
    for (const b of TOMBSTONE_BAGS) tot.tombstones += count(m?.tombstones?.[b]);
  }
  return {
    minds: owners.length, userMinds: owners.filter(o => o.startsWith('user:')).length,
    convMinds: owners.filter(o => o.startsWith('conv:')).length,
    adoptedConvMinds: Object.values(data ?? {}).filter(m => m?.adoptedInto).length,
    deletedOwners: count(envelope?.deletedOwners), totals: tot,
    targets: Object.fromEntries(targets.map(id => {
      const m = data?.[`user:${id}`];
      return [id, m ? { present: true, beliefs: count(m.beliefs), goals: count(m.goals), facts: count(m.facts),
        episodes: count(m.episodes), files: count(m.files), turnCount: m.turnCount ?? 0,
        createdAt: iso(m.createdAt), updatedAt: iso(tsOf(m)) } : { present: false }];
    })),
  };
}

function upgradeMind(m) {
  if (!m) return m;
  m.facts ??= {}; m.files ??= {};
  if (!m.version || m.version < 2) m.version = 2;
  return m;
}

/**
 * Port of mindStore.mergeConcurrent (aqua/src/mind/mindStore.js), the rule the
 * app applies when two processes changed the same owner — as FIXED in Phase E:
 * an item is deleted only when a tombstone exists for it (the original
 * `itemTime <= (tombstone ?? 0)` deleted every item whose itemTime was 0, i.e.
 * every episode). `ours` is mutated. Parity with the real implementation is
 * asserted by tools/tests/mindMergeParity.test.mjs.
 */
export function mergeConcurrent(ours, disk) {
  ours.tombstones ??= {};
  for (const bag of TOMBSTONE_BAGS) {
    const t = (ours.tombstones[bag] ??= {});
    for (const [k, at] of Object.entries(disk.tombstones?.[bag] ?? {})) t[k] = Math.max(t[k] ?? 0, at);
  }
  const deletedAt = (bag, key) => ours.tombstones[bag]?.[key] ?? 0;
  const isDeleted = (bag, key, item) => { const at = deletedAt(bag, key); return at > 0 && itemTime(item) <= at; };
  for (const bag of TOMBSTONE_BAGS) {
    ours[bag] ??= {};
    for (const [key, item] of Object.entries(disk[bag] ?? {})) {
      if (isDeleted(bag, key, item)) continue;
      const mine = ours[bag][key];
      if (!mine || itemTime(item) > itemTime(mine)) ours[bag][key] = item;
    }
    for (const [key, item] of Object.entries(ours[bag])) {
      if (isDeleted(bag, key, item)) delete ours[bag][key];
    }
  }
  for (const part of ['nodes', 'edges']) {
    ours.graph ??= { nodes: {}, edges: {} };
    ours.graph[part] ??= {};
    for (const [k, v] of Object.entries(disk.graph?.[part] ?? {})) if (!ours.graph[part][k]) ours.graph[part][k] = v;
  }
  ours.turnCount = Math.max(ours.turnCount ?? 0, disk.turnCount ?? 0);
  if (disk.appliedTurns || ours.appliedTurns) {
    const entries = Object.entries({ ...(disk.appliedTurns ?? {}), ...(ours.appliedTurns ?? {}) });
    ours.appliedTurns = entries.length <= 400 ? Object.fromEntries(entries)
      : Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, 400));   // trimApplied (APPLIED_MAX)
  }
  ours.updatedAt = Math.max(tsOf(ours), tsOf(disk));
  return ours;
}

export { upgradeMind };
