/**
 * Phase D merges — design: audit/recovery/PHASE_C_RECOVERY_DESIGN.md.
 * Pure, deterministic, offline. Imports only recoveryLib.mjs (node built-ins + bson).
 */
import {
  sha256, iso, messageKey, convMessages, convMeta, mergeConcurrent, upgradeMind, itemTime, tsOf, TOMBSTONE_BAGS,
} from './recoveryLib.mjs';

const clone = x => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const normConv = c => (Array.isArray(c) ? { messages: c, meta: {} } : { messages: convMessages(c), meta: { ...convMeta(c) } });
const ownerOfConv = c => (c.meta.userId != null ? String(c.meta.userId) : null);

/** Messages of one conversation, exact duplicates (same stable key) collapsed, first kept. */
function uniqueMessages(list) {
  const seen = new Set();
  const out = [];
  let dups = 0;
  for (const m of list) { const k = messageKey(m); if (seen.has(k)) { dups++; continue; } seen.add(k); out.push(m); }
  return { out, dups };
}

/**
 * Merge history snapshots. `sources` = [{ sourceId, data }] in fold order (chronological).
 * Owner deletions: `deletedOwners` = { 'user:<id>': at }.
 * Returns { data, provenance, conflicts, unresolved, stats }.
 */
export function mergeHistory(sources, { deletedOwners = {} } = {}) {
  const data = {};
  const provenance = {};
  const conflicts = [];
  const unresolved = [];
  let metaDiffs = 0, droppedDeleted = 0, dupCollapsed = 0;

  for (const src of sources) {
    for (const [id, raw] of Object.entries(src.data ?? {})) {
      const conv = normConv(clone(raw));
      const owner = ownerOfConv(conv);
      const delAt = owner ? Number(deletedOwners[`user:${owner}`] ?? 0) : 0;
      if (delAt && Number(conv.meta.updatedAt ?? conv.meta.createdAt ?? 0) <= delAt) { droppedDeleted++; continue; }

      if (!data[id]) {
        const u = uniqueMessages(conv.messages);
        dupCollapsed += u.dups;
        conv.messages = u.out;
        data[id] = conv;
        provenance[id] = [src.sourceId];
        continue;
      }

      const cur = data[id];
      const curOwner = ownerOfConv(cur);
      if (curOwner && owner && curOwner !== owner) {
        conflicts.push({ conversationId: id, kept: provenance[id][0], rejected: src.sourceId, reason: 'owner-mismatch' });
        unresolved.push({ conversationId: id, sourceId: src.sourceId, conversation: conv });
        continue;
      }

      // Messages: union by stable key; order by ts, ties keep fold order then original index.
      const rows = [];
      const seen = new Set();
      cur.messages.forEach((m, i) => { const k = messageKey(m); if (!seen.has(k)) { seen.add(k); rows.push({ m, s: 0, i }); } });
      conv.messages.forEach((m, i) => { const k = messageKey(m); if (seen.has(k)) { dupCollapsed++; return; } seen.add(k); rows.push({ m, s: 1, i }); });
      rows.sort((x, y) => (Number(x.m?.ts ?? 0) - Number(y.m?.ts ?? 0)) || (x.s - y.s) || (x.i - y.i));
      cur.messages = rows.map(r => r.m);

      // Meta.
      const a = cur.meta, b = conv.meta;
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (k in a && k in b && JSON.stringify(a[k]) !== JSON.stringify(b[k])) metaDiffs++;
      }
      const newerB = Number(b.updatedAt ?? 0) > Number(a.updatedAt ?? 0);
      const m = { ...b, ...a };                                    // other fields: first source that has them
      if (owner && !curOwner) m.userId = b.userId;
      const pick = (k, f) => { const v = [a[k], b[k]].filter(x => x !== undefined && x !== null).map(Number).filter(Number.isFinite); if (v.length) m[k] = f(...v); };
      pick('createdAt', Math.min); pick('updatedAt', Math.max); pick('introCompletedAt', Math.min);
      if (a.kind === 'understanding_intro' || b.kind === 'understanding_intro') m.kind = 'understanding_intro';
      if (a.title !== undefined) m.title = a.title; else if (b.title !== undefined) m.title = b.title;
      for (const k of ['pinned', 'archived']) {
        const v = newerB ? (b[k] ?? a[k]) : (a[k] ?? b[k]);
        if (v === undefined) delete m[k]; else m[k] = v;
      }
      cur.meta = m;
      provenance[id].push(src.sourceId);
    }
  }

  let messages = 0;
  const owners = new Set();
  let intro = 0;
  for (const c of Object.values(data)) {
    messages += c.messages.length;
    if (c.meta.userId) owners.add(String(c.meta.userId));
    if (c.meta.kind === 'understanding_intro') intro++;
  }
  return { data, provenance, conflicts, unresolved,
    stats: { conversations: Object.keys(data).length, messages, distinctOwners: owners.size, introMarked: intro,
      mergedConversations: Object.values(provenance).filter(p => p.length > 1).length,
      metaDifferences: metaDiffs, duplicateMessagesCollapsed: dupCollapsed, droppedForDeletedOwner: droppedDeleted,
      ownerConflicts: conflicts.length } };
}

const contentHash = x => sha256(JSON.stringify(x));
export const MIND_CAPS = Object.freeze({ TIMELINE: 300, REFLECTIONS: 40 });   // aqua/src/mind/mindSchema.js CAPS

/**
 * Merge Mind snapshots. `sources` = [{ sourceId, at, data, deletedOwners }] in chronological order
 * (`at` = the time the snapshot's state represents).
 * Returns { data, deletedOwners, provenance, superseded, stats }.
 */
export function mergeMinds(sources) {
  const deletedOwners = {};
  for (const s of sources) for (const [o, at] of Object.entries(s.deletedOwners ?? {})) {
    if (Number.isFinite(Number(at))) deletedOwners[o] = Math.max(deletedOwners[o] ?? 0, Number(at));
  }
  const order = [];
  const copies = new Map();
  for (const s of sources) for (const [owner, mind] of Object.entries(s.data ?? {})) {
    if (!copies.has(owner)) { copies.set(owner, []); order.push(owner); }
    copies.get(owner).push({ sourceId: s.sourceId, at: Number(s.at), mind });
  }

  const data = {};
  const provenance = {};
  const superseded = [];
  let droppedDeleted = 0, summed = 0, maxed = 0;

  for (const owner of order) {
    const delAt = deletedOwners[owner] ?? 0;
    const list = copies.get(owner).filter(c => {
      const keep = !(delAt && tsOf(c.mind) <= delAt);
      if (!keep) droppedDeleted++;
      return keep;
    });
    if (!list.length) continue;

    let acc = upgradeMind(clone(list[0].mind));
    let accAt = list[0].at;
    const used = [list[0].sourceId];

    for (const next of list.slice(1)) {
      const ours = upgradeMind(clone(next.mind));
      const theirs = acc;

      // Items the per-key rule will drop although neither side deleted them → sidecar.
      for (const bag of TOMBSTONE_BAGS) {
        const delOf = key => Math.max(Number(ours.tombstones?.[bag]?.[key] ?? 0), Number(theirs.tombstones?.[bag]?.[key] ?? 0));
        for (const [key, item] of Object.entries(theirs[bag] ?? {})) {
          const mine = ours[bag]?.[key];
          if (!mine || contentHash(mine) === contentHash(item)) continue;
          const theirsWins = itemTime(item) > itemTime(mine);       // mergeConcurrent: disk wins only if strictly newer
          const loser = theirsWins ? { item: mine, from: next.sourceId } : { item, from: used.join(' + ') };
          if (delOf(key) > 0 && itemTime(loser.item) <= delOf(key)) continue;   // a deletion, not a supersession: never retained
          superseded.push({ owner, bag, key, fromSource: loser.from, itemTime: iso(itemTime(loser.item)), item: loser.item });
        }
      }

      const disjoint = Number(ours.createdAt ?? 0) > accAt;
      const turns = disjoint ? Number(ours.turnCount ?? 0) + Number(theirs.turnCount ?? 0) : null;
      const created = [ours.createdAt, theirs.createdAt].map(Number).filter(x => Number.isFinite(x) && x > 0);
      const arrays = {};
      for (const [f, cap] of [['timeline', MIND_CAPS.TIMELINE], ['reflections', MIND_CAPS.REFLECTIONS]]) {
        const all = [...(Array.isArray(theirs[f]) ? theirs[f] : []), ...(Array.isArray(ours[f]) ? ours[f] : [])];
        if (!all.length) continue;
        const seen = new Set();
        const uniq = all.filter(x => { const h = contentHash(x); if (seen.has(h)) return false; seen.add(h); return true; });
        uniq.sort((x, y) => Number(x?.ts ?? 0) - Number(y?.ts ?? 0));
        arrays[f] = uniq.slice(-cap);
      }
      const oneWay = {};
      for (const f of ['adoptedInto', 'adoptedAt', '_identityMigrated']) if (theirs[f] !== undefined && ours[f] === undefined) oneWay[f] = theirs[f];

      mergeConcurrent(ours, theirs);
      if (turns !== null) { ours.turnCount = turns; summed++; } else maxed++;
      if (created.length) ours.createdAt = Math.min(...created);
      Object.assign(ours, arrays, oneWay);

      acc = ours;
      accAt = next.at;
      used.push(next.sourceId);
    }
    data[owner] = acc;
    provenance[owner] = used;
  }

  const totals = { beliefs: 0, goals: 0, facts: 0, episodes: 0, files: 0 };
  for (const m of Object.values(data)) for (const b of Object.keys(totals)) totals[b] += Object.keys(m?.[b] ?? {}).length;
  return { data, deletedOwners, provenance, superseded,
    stats: { minds: Object.keys(data).length, userMinds: Object.keys(data).filter(o => o.startsWith('user:')).length,
      mergedOwners: Object.values(provenance).filter(p => p.length > 1).length, turnCountSummed: summed, turnCountMax: maxed,
      supersededItems: superseded.length, droppedForDeletedOwner: droppedDeleted, totals } };
}
