#!/usr/bin/env node
/**
 * AQUIPLEX — persistence/identity forensic census (READ-ONLY). 2026-11-24.
 *
 *   MONGO_URI="<cluster uri>" node audit/persistence-identity-2026-11-24/forensic-census.mjs \
 *       [--owners 69b6c6d87c83e9504c4e0cde,69b6c1b8cd3038e700ab58ff] [--bodies] [--json]
 *
 * WHAT IT ANSWERS
 *   · Who last wrote each live store (writer HOST only), when, how big.
 *   · Which preserved copies (conflict/…, local-recovery) and orphaned chunk
 *     generations exist for each store — i.e. what pre-loss versions survive.
 *   · With --bodies: for history and mind (live, every preserved copy, every
 *     complete orphaned generation) — conversation / owner / intro-marker COUNTS,
 *     and whether each --owners id is present. Other stores: owner-key count and
 *     whether `user:<id>` occurs. No message, memory or belief text is printed
 *     or written anywhere; bodies are parsed in memory and discarded.
 *
 * READ-ONLY BY CONSTRUCTION
 *   · find()/findOne() only. No insert/update/delete/aggregate-$out, no canary,
 *     no lease. Does NOT import any app module (the app's mongoMirror connect()
 *     writes a canary and stamps the lock).
 *   · Writes nothing to disk.
 */
import mongoose from 'mongoose';

const uri = process.env.MONGO_URI;
if (!uri) { console.error('MONGO_URI is not set.'); process.exit(2); }
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const WANT_BODIES = argv.includes('--bodies');
const AS_JSON = argv.includes('--json');
const OWNERS = String(arg('--owners') ?? '').split(',').map(s => s.trim()).filter(Boolean);

const CANARY = '.aqua-mirror-canary', LOCK = '.aqua-mirror-writer';
const META = { projection: { json: 0 } };
const iso = ms => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null);
const genIso = g => (Number.isFinite(Number(g)) ? iso(Math.floor(Number(g) / 1000)) : null);
const hostOf = id => (id ? String(id).split(':')[0] : null);
const MB = n => (n == null ? null : +(n / 1e6).toFixed(3));

const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 10_000, readPreference: 'secondaryPreferred' }).asPromise();
const col = conn.db.collection('aqua_kv');

try {
  const metas = await col.find({}, META).toArray();
  const parts = metas.filter(d => d.part === true);
  const nonParts = metas.filter(d => d.part !== true);
  const lock = nonParts.find(d => d._id === LOCK) ?? null;
  const isConflict = d => d.conflict || String(d._id).startsWith('conflict/');
  const conflicts = nonParts.filter(isConflict);
  const live = nonParts.filter(d => !isConflict(d) && d._id !== CANARY && d._id !== LOCK);

  const k = (of, gen) => `${of}\u0000${gen}`;
  const referenced = new Set([
    ...live.filter(d => d.chunked).map(d => k(d._id, d.gen)),
    ...conflicts.filter(d => d.chunked).flatMap(d => [k(d.of, d.gen), k(d._id, d.gen)]),
  ]);
  const orphanGroups = new Map();
  for (const p of parts) {
    const key = k(p.of, p.gen);
    if (referenced.has(key)) continue;
    if (!orphanGroups.has(key)) orphanGroups.set(key, { of: p.of, gen: p.gen, idx: [] });
    orphanGroups.get(key).idx.push(p.i);
  }
  const orphans = [...orphanGroups.values()].map(g => {
    g.idx.sort((a, b) => a - b);
    const contiguousFrom0 = g.idx.every((v, i) => v === i);
    return { of: g.of, gen: g.gen, genAt: genIso(g.gen), parts: g.idx.length, contiguousFrom0 };
  }).sort((a, b) => String(a.of).localeCompare(String(b.of)) || b.gen - a.gen);

  // ── bodies (optional) ──────────────────────────────────────────────────────
  async function bodyOf(doc, partsOwnerId = doc._id) {
    if (!doc.chunked) {
      const full = await col.findOne({ _id: doc._id });
      return typeof full?.json === 'string' ? full.json : null;
    }
    const ps = (await col.find({ part: true, of: partsOwnerId, gen: doc.gen }).toArray()).sort((a, b) => a.i - b.i);
    if (!ps.length || (doc.parts && ps.length !== doc.parts) || ps.some((p, i) => p.i !== i || typeof p.json !== 'string')) return null;
    return ps.map(p => p.json).join('');
  }
  async function orphanBody(g) {
    const ps = (await col.find({ part: true, of: g.of, gen: g.gen }).toArray()).sort((a, b) => a.i - b.i);
    if (ps.some((p, i) => p.i !== i || typeof p.json !== 'string')) return null;
    return ps.map(p => p.json).join('');
  }
  const unwrap = parsed => (parsed && typeof parsed === 'object' && parsed.__aqua && 'data' in parsed ? parsed.data : parsed);

  function summarize(store, json) {
    if (json == null) return { readable: false, reason: 'body missing or chunk set incomplete' };
    let data;
    try { data = unwrap(JSON.parse(json)); } catch { return { readable: false, reason: 'JSON does not parse', bytes: Buffer.byteLength(json) }; }
    const out = { readable: true, bytes: Buffer.byteLength(json) };
    if (!data || typeof data !== 'object') return { ...out, shape: typeof data };
    if (store === '.aqua-history.json') {
      const convs = Object.values(data);
      const msgs = c => (Array.isArray(c) ? c : c?.messages ?? []);
      const meta = c => (Array.isArray(c) ? {} : c?.meta ?? {});
      out.conversations = convs.length;
      out.messages = convs.reduce((s, c) => s + msgs(c).length, 0);
      out.distinctOwners = new Set(convs.map(c => meta(c).userId).filter(Boolean).map(String)).size;
      out.unownedConversations = convs.filter(c => !meta(c).userId).length;
      out.introMarked = convs.filter(c => meta(c).kind === 'understanding_intro').length;
      const times = convs.flatMap(c => [meta(c).createdAt, meta(c).updatedAt, ...msgs(c).map(m => m?.ts)]).map(Number).filter(Number.isFinite);
      out.oldest = iso(Math.min(...times)); out.newest = iso(Math.max(...times));
      out.owners = Object.fromEntries(OWNERS.map(id => {
        const mine = convs.filter(c => String(meta(c).userId ?? '') === id);
        return [id, { conversations: mine.length, messages: mine.reduce((s, c) => s + msgs(c).length, 0), introMarked: mine.filter(c => meta(c).kind === 'understanding_intro').length }];
      }));
    } else if (store === '.aqua-mind.json') {
      const owners = Object.keys(data);
      out.minds = owners.length;
      out.userMinds = owners.filter(o => o.startsWith('user:')).length;
      out.convMinds = owners.filter(o => o.startsWith('conv:')).length;
      out.owners = Object.fromEntries(OWNERS.map(id => {
        const m = data[`user:${id}`];
        return [id, m ? { present: true, beliefs: Object.keys(m.beliefs ?? {}).length, goals: Object.keys(m.goals ?? {}).length,
          facts: Object.keys(m.facts ?? {}).length, turnCount: m.turnCount ?? 0, updatedAt: iso(m.updatedAt) } : { present: false }];
      }));
    } else {
      out.topLevelKeys = Object.keys(data).length;
      out.owners = Object.fromEntries(OWNERS.map(id => [id, { mentionsUserOwner: json.includes(`user:${id}`), mentionsBareId: json.includes(id) }]));
    }
    return out;
  }

  const report = {
    readAt: new Date().toISOString(),
    collection: { docs: metas.length, nonParts: nonParts.length, parts: parts.length },
    lock: lock ? { host: hostOf(lock.instanceId), ts: iso(lock.ts), render: lock.render ?? null, leaseOf: hostOf(lock.leaseOf) } : null,
    live: live.map(d => ({ store: String(d._id), gen: d.gen ?? null, genAt: genIso(d.gen), updatedAt: iso(d.updatedAt),
      writerHost: hostOf(d.writer), chunked: !!d.chunked, parts: d.parts ?? 0, bytesMB: MB(d.bytes) }))
      .sort((a, b) => a.store.localeCompare(b.store)),
    preserved: conflicts.map(d => ({ id: String(d._id), of: d.of ?? null, gen: d.gen ?? null, genAt: genIso(d.gen),
      updatedAt: iso(d.updatedAt), preservedAt: iso(d.preservedAt), preservedByHost: hostOf(d.preservedBy ?? d.writer),
      writerHost: hostOf(d.writer), localRecovery: !!d.localRecovery, chunked: !!d.chunked, parts: d.parts ?? 0, bytesMB: MB(d.bytes) }))
      .sort((a, b) => String(a.of).localeCompare(String(b.of)) || String(b.preservedAt).localeCompare(String(a.preservedAt))),
    orphanedChunkGenerations: orphans,
  };

  if (WANT_BODIES) {
    const FOCUS = new Set(['.aqua-history.json', '.aqua-mind.json']);
    report.bodies = { live: {}, preserved: {}, orphaned: {} };
    for (const d of live) {
      const store = String(d._id);
      if (!FOCUS.has(store) && !OWNERS.length) continue;
      report.bodies.live[store] = summarize(store, await bodyOf(d));
    }
    for (const d of conflicts) {
      if (!FOCUS.has(d.of)) continue;
      // preserveForeignGeneration keeps parts under the LIVE name; preserveLocal under its own id.
      const json = d.chunked ? (await bodyOf(d, d.localRecovery ? d._id : d.of)) : await bodyOf(d);
      report.bodies.preserved[String(d._id)] = summarize(d.of, json);
    }
    for (const g of orphans) {
      if (!FOCUS.has(g.of) || !g.contiguousFrom0) continue;
      report.bodies.orphaned[`${g.of}@${g.genAt}`] = summarize(g.of, await orphanBody(g));
    }
  }

  if (AS_JSON) { console.log(JSON.stringify(report, null, 2)); }
  else {
    console.log(`\nAQUIPLEX forensic census (read-only) — ${report.readAt}`);
    console.log(`aqua_kv: ${report.collection.docs} docs (${report.collection.nonParts} non-part, ${report.collection.parts} parts)`);
    console.log(`lease: ${JSON.stringify(report.lock)}`);
    console.log('\nLIVE STORES');
    for (const r of report.live) console.log(`  ${r.store.padEnd(30)} gen@${r.genAt}  writer=${r.writerHost}  ${r.chunked ? `${r.parts} parts ${r.bytesMB} MB` : 'single doc'}`);
    console.log('\nPRESERVED COPIES');
    for (const r of report.preserved) console.log(`  ${String(r.of).padEnd(30)} gen@${r.genAt} preserved@${r.preservedAt} by=${r.preservedByHost}${r.localRecovery ? ' LOCAL-RECOVERY' : ''} ${r.chunked ? `${r.parts} parts ${r.bytesMB} MB` : ''}`);
    console.log('\nORPHANED CHUNK GENERATIONS');
    for (const r of report.orphanedChunkGenerations) console.log(`  ${String(r.of).padEnd(30)} gen@${r.genAt} parts=${r.parts}${r.contiguousFrom0 ? '' : ' (gaps)'}`);
    if (report.bodies) { console.log('\nBODY SUMMARIES (counts only)'); console.log(JSON.stringify(report.bodies, null, 2)); }
  }
} finally {
  await conn.close();
}
