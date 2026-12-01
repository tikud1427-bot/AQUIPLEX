/**
 * AQUA Connect — Gmail RE-EXTRACTION (Phase 4C, 2026-11-24).
 *
 * Re-runs the CURRENT deterministic extractor (emailUnderstanding.understandEmail) over the
 * rendered messages already stored in a UKO store file — no Gmail request, no network, no
 * provider, no store module (pure; this file imports only the extractor and node:crypto).
 *
 *   reextractUko      one stored Gmail object → a fresh understanding record, or a refusal
 *                     (provenance must match exactly; the new record must validate). A refused
 *                     object KEEPS its previous record — nothing is ever lost.
 *   reextractStore    a whole store file (text) → new store object + per-object results.
 *                     Only objects of class external:gmail change, and only their
 *                     `emailUnderstanding`; every other byte of every other object is kept.
 *   compareStores     old vs new: language, items by type (per message and thread-reconciled),
 *                     added / removed items with their reason, people, projects, states.
 *   verifyScratch     integrity of a generated copy against its source.
 *   activate/rollback atomic, hash-guarded swap of a data directory's store file with a
 *                     backup — for DISPOSABLE copies (tests). There is deliberately no
 *                     production apply here.
 *
 * Idempotent: the same source + the same `at` produce byte-identical output (item ids are
 * derived from message id, type, field and span; `extractedAt` is the run's fixed `at`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { understandEmail, reconcileThread, validateUnderstanding, EXTRACTOR, EMAIL_UNDERSTANDING_SCHEMA } from './emailUnderstanding.js';

export const GMAIL_CLASS = 'external:gmail';
export const STATEMENT_TYPES = Object.freeze(['commitment', 'task', 'deadline', 'decision', 'event', 'date', 'project']);
export const REEXTRACTION = Object.freeze({ id: 'gmail-reextraction', version: '1.0.0' });
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;

export const ownersOf = store => (store?.data ?? store)?.owners ?? {};
export const isGmailUko = u => u?.dataClass === GMAIL_CLASS && (typeof u.rawContent === 'string' || u.rawRef?.v === 1) && u.emailUnderstanding?.schema === EMAIL_UNDERSTANDING_SCHEMA;
/** Every Gmail object of a parsed store: [{ owner, ukoId, uko }]. */
export function gmailObjects(store) {
  const out = [];
  for (const [owner, m] of Object.entries(ownersOf(store))) for (const [ukoId, uko] of Object.entries(m ?? {})) if (isGmailUko(uko)) out.push({ owner, ukoId, uko });
  return out;
}
/** A stored object minus its understanding — must be identical before and after. */
const restHash = uko => { const { emailUnderstanding, ...rest } = uko; void emailUnderstanding; return sha256(JSON.stringify(rest)); };

/** One stored Gmail object → { ok, record } or { ok: false, reason } (the old record stays). */
export function reextractUko(uko, { at } = {}) {
  if (!isGmailUko(uko)) return { ok: false, reason: 'not a stored Gmail object with an understanding record' };
  if (typeof at !== 'string' || !ISO.test(at)) throw new TypeError('reextractUko needs a fixed ISO `at` (idempotency)');
  const old = uko.emailUnderstanding;
  let fresh;
  try { fresh = understandEmail(uko.rawContent, { extractedAt: at }); }
  catch (err) { return { ok: false, reason: `extractor threw: ${String(err?.message ?? err).slice(0, 120)}` }; }
  if (!fresh) return { ok: false, reason: 'stored text is not a rendered Gmail message' };
  const a = old.source ?? {}, b = fresh.source;
  for (const k of ['gmailMessageId', 'threadId', 'rfcMessageId', 'sourceTimestamp']) {
    if ((a[k] ?? null) !== (b[k] ?? null)) return { ok: false, reason: `provenance mismatch: ${k}` };
  }
  const problems = validateUnderstanding(fresh);
  if (problems.length) return { ok: false, reason: `invalid record: ${problems[0]}` };
  fresh.reextraction = { by: { ...REEXTRACTION }, at, fromExtractor: old.extractor?.version ?? null, toExtractor: EXTRACTOR.version, firstExtractedAt: a.extractedAt ?? null };
  return { ok: true, record: fresh };
}

/** A whole store (text) → { store: new parsed store, results, counts }. The input text is not touched. */
export function reextractStore(text, { at } = {}) {
  const store = JSON.parse(text);
  const results = [];
  for (const { owner, ukoId, uko } of gmailObjects(store)) {
    const r = reextractUko(uko, { at });
    if (r.ok) uko.emailUnderstanding = r.record;
    results.push({ owner, ukoId, gmailMessageId: uko.emailUnderstanding.source.gmailMessageId, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) });
  }
  if (store.__aqua && typeof store.__aqua === 'object') store.__aqua = { ...store.__aqua, savedAt: Date.parse(at) };
  return { store, results, counts: { gmailObjects: results.length, reextracted: results.filter(r => r.ok).length, refused: results.filter(r => !r.ok).length } };
}

// ── comparison ────────────────────────────────────────────────────────────────
const langKey = l => (l?.supported === false ? `unsupported:${l.detected}` : `${l?.uncertain ? 'uncertain' : 'supported'}:${l?.detected ?? '?'}`);
const inc = (m, k, n = 1) => { m[k] = (m[k] ?? 0) + n; };

function summarize(store) {
  const objs = gmailObjects(store);
  const lang = {}, perType = {}, certainty = {}, threads = new Map();
  const people = new Set(), orgs = new Set();
  let automated = 0;
  for (const { owner, uko } of objs) {
    const r = uko.emailUnderstanding;
    inc(lang, langKey(r.language));
    if (r.automated) automated++;
    for (const p of r.people ?? []) people.add(`${owner}|${p.key}`);
    for (const o of r.organizations ?? []) orgs.add(`${owner}|${o.domain ?? o.key ?? JSON.stringify(o)}`);
    for (const it of r.items) { inc(perType, it.type); if (STATEMENT_TYPES.includes(it.type)) inc(certainty, `${it.type}:${it.certainty}/${it.explicit ? 'explicit' : 'inferred'}`); }
    const k = `${owner}|${r.source.threadId ?? r.source.gmailMessageId}`;
    if (!threads.has(k)) threads.set(k, []);
    threads.get(k).push(r);
  }
  // Thread-level (what the Email views show): reconciled states.
  const states = {}, projectNames = new Set();
  for (const recs of threads.values()) {
    for (const it of reconcileThread(recs)) {
      if (!STATEMENT_TYPES.includes(it.type)) continue;
      inc(states, `${it.type}:${it.status}`);
      if (it.type === 'project' && it.status === 'current') projectNames.add(String(it.name ?? '').toLowerCase());
    }
  }
  return { messages: objs.length, automated, languages: lang, itemsByType: perType, certainty, reconciledStates: states, people: people.size, organizations: orgs.size, distinctProjects: projectNames.size, threads: threads.size };
}

/**
 * Old vs new. Item identity = its deterministic id (message, type, field, span). Each added or
 * removed statement is attributed to a reason:
 *   language: unsupported→supported   the message was misclassified (Phase 4B detector)
 *   language: supported→uncertain     kept, but downgraded to an uncertain inference
 *   language: supported→unsupported   real other-language evidence
 *   extractor change, same language   a pattern change in the extractor itself
 */
export function compareStores(oldStore, newStore) {
  const before = summarize(oldStore), after = summarize(newStore);
  const newById = new Map(gmailObjects(newStore).map(o => [`${o.owner}|${o.ukoId}`, o.uko.emailUnderstanding]));
  const added = {}, removed = {}, recertified = {}, languageTransitions = {};
  let changedMessages = 0;
  for (const { owner, ukoId, uko } of gmailObjects(oldStore)) {
    const o = uko.emailUnderstanding, n = newById.get(`${owner}|${ukoId}`);
    if (!n) continue;
    const t = `${langKey(o.language)} → ${langKey(n.language)}`;
    inc(languageTransitions, t);
    const was = o.language?.supported === false ? 'unsupported' : 'supported';
    const now = n.language?.supported === false ? 'unsupported' : n.language?.uncertain ? 'uncertain' : 'supported';
    const reason = was === now ? 'extractor change, same language' : `language: ${was}→${now}`;
    const oi = new Map(o.items.filter(i => STATEMENT_TYPES.includes(i.type)).map(i => [i.id, i]));
    const ni = new Map(n.items.filter(i => STATEMENT_TYPES.includes(i.type)).map(i => [i.id, i]));
    let changed = false;
    for (const [id, i] of ni) if (!oi.has(id)) { inc(added, `${i.type} | ${reason}${o.automated || n.automated ? ' | automated' : ''}`); changed = true; }
    for (const [id, i] of oi) if (!ni.has(id)) { inc(removed, `${i.type} | ${reason}`); changed = true; }
    for (const [id, i] of ni) { const p = oi.get(id); if (p && (p.certainty !== i.certainty || p.explicit !== i.explicit)) { inc(recertified, `${i.type}: ${p.certainty}/${p.explicit ? 'explicit' : 'inferred'} → ${i.certainty}/${i.explicit ? 'explicit' : 'inferred'}`); changed = true; } }
    if (changed) changedMessages++;
  }
  return { before, after, languageTransitions, addedStatements: added, removedStatements: removed, recertified, changedMessages };
}

// ── integrity ─────────────────────────────────────────────────────────────────
/** A generated copy (text) checked against its source (text). Returns { ok, problems, checked }. */
export function verifyScratch(sourceText, outputText, { at, sample = Infinity } = {}) {
  const problems = [];
  const src = JSON.parse(sourceText), out = JSON.parse(outputText);
  const so = ownersOf(src), oo = ownersOf(out);
  if (JSON.stringify(Object.keys(so).sort()) !== JSON.stringify(Object.keys(oo).sort())) problems.push('owner set differs');
  let checked = 0, idem = 0;
  for (const [owner, m] of Object.entries(so)) {
    const n = oo[owner] ?? {};
    if (JSON.stringify(Object.keys(m).sort()) !== JSON.stringify(Object.keys(n).sort())) problems.push(`object set differs for an owner`);
    for (const [id, u] of Object.entries(m)) {
      const v = n[id];
      if (!v) continue;
      if (!isGmailUko(u)) { if (JSON.stringify(u) !== JSON.stringify(v)) problems.push(`non-Gmail object changed: ${id}`); continue; }
      checked++;
      if (restHash(u) !== restHash(v)) problems.push(`stored message or metadata changed: ${id}`);
      const r = v.emailUnderstanding;
      if (r.extractor?.version !== EXTRACTOR.version && !r.reextraction) continue;   // refused object: kept as it was
      for (const k of ['gmailMessageId', 'threadId', 'rfcMessageId', 'sourceTimestamp']) if ((u.emailUnderstanding.source[k] ?? null) !== (r.source[k] ?? null)) problems.push(`provenance changed (${k}): ${id}`);
      const bad = validateUnderstanding(r); if (bad.length) problems.push(`invalid record ${id}: ${bad[0]}`);
      if (idem < sample) {   // idempotency: re-extracting the SOURCE again gives the same record
        idem++;
        const again = reextractUko(u, { at });
        if (!again.ok || JSON.stringify(again.record) !== JSON.stringify(r)) problems.push(`not idempotent: ${id}`);
      }
    }
  }
  if (JSON.stringify(src.data?.cache ?? src.cache ?? null) !== JSON.stringify(out.data?.cache ?? out.cache ?? null)) problems.push('content cache changed');
  return { ok: problems.length === 0, problems: problems.slice(0, 50), problemCount: problems.length, checked, idempotencyChecked: idem };
}

// ── activation (DISPOSABLE copies only; no production apply exists) ──────────
const STORE = '.aqua-uko.json';
const fileHash = f => sha256(fs.readFileSync(f));
/**
 * Swap `dataDir/.aqua-uko.json` for the verified scratch output, atomically, keeping a backup.
 * Preconditions (all hash-checked): the live file is still EXACTLY the source the manifest was
 * built from; the scratch file is exactly the manifest's output. The owning process MUST be
 * stopped (it holds the store in memory and would overwrite the file) — the caller asserts it.
 * Idempotent: already active → no-op.
 */
export function activate({ dataDir, scratchFile, manifest, processStopped = false } = {}) {
  if (processStopped !== true) throw Object.assign(new Error('the process that owns the store must be stopped first'), { code: 'PROCESS_RUNNING' });
  const live = path.join(dataDir, STORE);
  const backup = path.join(dataDir, `${STORE}.pre-reextract-${manifest.sourceSha256.slice(0, 12)}`);
  const current = fileHash(live);
  if (current === manifest.outputSha256) return { activated: false, alreadyActive: true, backup };
  if (current !== manifest.sourceSha256) throw Object.assign(new Error('the live store changed since the re-extraction was built'), { code: 'SOURCE_CHANGED' });
  if (fileHash(scratchFile) !== manifest.outputSha256) throw Object.assign(new Error('the scratch output does not match its manifest'), { code: 'OUTPUT_CHANGED' });
  if (!fs.existsSync(backup)) fs.copyFileSync(live, backup, fs.constants.COPYFILE_EXCL);
  if (fileHash(backup) !== manifest.sourceSha256) throw Object.assign(new Error('backup verification failed'), { code: 'BACKUP_INVALID' });
  const tmp = `${live}.reextract.tmp`;
  fs.copyFileSync(scratchFile, tmp);
  if (fileHash(tmp) !== manifest.outputSha256) { fs.rmSync(tmp, { force: true }); throw Object.assign(new Error('staged copy verification failed'), { code: 'STAGE_INVALID' }); }
  fs.renameSync(tmp, live);   // atomic on the same volume
  if (fileHash(live) !== manifest.outputSha256) throw Object.assign(new Error('post-activation verification failed'), { code: 'ACTIVATION_INVALID' });
  return { activated: true, alreadyActive: false, backup };
}

/** Restore the pre-activation store from its backup (atomic). Idempotent. */
export function rollback({ dataDir, manifest, processStopped = false } = {}) {
  if (processStopped !== true) throw Object.assign(new Error('the process that owns the store must be stopped first'), { code: 'PROCESS_RUNNING' });
  const live = path.join(dataDir, STORE);
  const backup = path.join(dataDir, `${STORE}.pre-reextract-${manifest.sourceSha256.slice(0, 12)}`);
  if (fs.existsSync(live) && fileHash(live) === manifest.sourceSha256) return { rolledBack: false, alreadyOriginal: true };
  if (!fs.existsSync(backup) || fileHash(backup) !== manifest.sourceSha256) throw Object.assign(new Error('no verified backup to restore'), { code: 'NO_BACKUP' });
  const tmp = `${live}.rollback.tmp`;
  fs.copyFileSync(backup, tmp);
  fs.renameSync(tmp, live);
  if (fileHash(live) !== manifest.sourceSha256) throw Object.assign(new Error('post-rollback verification failed'), { code: 'ROLLBACK_INVALID' });
  return { rolledBack: true, alreadyOriginal: false };
}
