/**
 * AQUA File Engine — File Intelligence V1
 *
 * THE universal lifecycle. Every uploaded digital artifact — any kind, any
 * future kind — flows through exactly this sequence:
 *
 *   buffers → detect (classifyUpload)
 *           → registry.claimBatch (batch-consuming parsers first: repository)
 *           → registry.resolveParser (per remaining file)
 *           → parser.parse → UKO core                (recordStage: parse)
 *           → validateUKO                            (contract gate)
 *           → knowledge enrichment                   (skipped on cache hit)
 *           → integration enrichment                 (always: embeddings, memory, search)
 *           → ukoStore (persist + content-hash cache)
 *           → attachmentStore (legacy-compatible attachment for prompt injection)
 *           → results (byte-compatible with the pre-V1 route contract, + ukoId)
 *
 * The engine contains ZERO file-type knowledge. Kinds, extensions, batch
 * semantics, extraction, limits — all live behind the parser interface.
 * Adding a file type = registerParser(). Nothing here changes.
 *
 * Failure model: per-file isolation. One file's parser throwing produces
 * one 'failed' result (same messages users see today) and records parser
 * health; the rest of the batch continues. Enrichment is fail-open inside
 * runEnrichment. The engine itself throws only on programmer error.
 *
 * Concurrency: individual files run through a small promise pool
 * (PARALLELISM) — media parsing is network-bound, documents are CPU-bound;
 * three in flight keeps large batches moving without stampeding providers.
 */
import crypto from 'crypto';
import path from 'path';
import { classifyUpload } from '../upload/uploadClassifier.js';
import { attachToConversation } from '../upload/attachmentStore.js';
import { createUKO, recordStage, finalizeUKO, validateUKO } from './uko.js';
import { resolveParser, claimBatch, recordParserOutcome } from './parserRegistry.js';
import { registerBuiltinParsers } from './parsers.js';
import { runEnrichment } from './enrichmentPipeline.js';
import { saveUKO, cacheKnowledge, getCachedKnowledge } from './ukoStore.js';
import { enqueueDocumentUnderstanding } from './documentUnderstanding.js';
import { textMeta, valueMeta, safeKey, fileMeta, stripQuoted } from '../core/logSafety.js';
import { externalIdentity } from './externalIdentity.js';
import { dataClassOfSource, isUnrestricted } from '../core/dataClass.js';

registerBuiltinParsers();

const PARALLELISM = 3;

const CACHED_FIELDS = [
  'metadata', 'rawContent', 'structuredContent',
  'entities', 'topics', 'keywords', 'timeline', 'facts', 'summaries', 'reasoningHints',
];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Ingest a batch of decoded files through the universal lifecycle.
 *
 * @param {object} args
 * @param {Array<{name:string, buffer:Buffer}>} args.files
 * @param {string|null} args.ownerId          - resolveOwner() output (memory scope)
 * @param {string|null} args.conversationId   - attachment scope (null = no attachments)
 * @param {string}      [args.workspaceName]
 * @param {string}      [args.traceId]
 * @param {object}      [args.deps]           - parser/enrichment dependency injection (tests)
 * @returns {Promise<{results: Array, workspace: object|null, ukoIds: string[], processing: object}>}
 */
export async function ingestFiles({ files, ownerId = null, conversationId = null, workspaceName = 'Uploaded project', traceId = null, deps = {} }) {
  const startedAt = Date.now();
  const results = [];
  const ukoIds  = [];
  let workspace = null;

  // ── 1. Detect ──
  // Phase 1a.2: a file may carry `external` = { sourceId, externalId, version?, sourceUpdatedAt?,
  // url?, title? } (files/externalSources.js). Absent for every upload — unchanged path.
  const classified = files.map(f => ({ name: f.name, buffer: f.buffer, cls: classifyUpload(f.name, f.buffer), external: f.external ?? null }));

  // ── 2. Batch claim (repository experience — engine knows only "a parser claimed these") ──
  // External resources never join a batch claim: each keeps its own source identity.
  const claim = claimBatch(classified.filter(c => !c.external));
  if (claim) {
    const batchFiles = classified.filter(c => claim.claimed.has(c.name));
    try {
      const parsed = await claim.parser.parseBatch({ files: batchFiles, ownerId, workspaceName, deps });
      results.push(...(parsed.workspaceResults ?? []));
      workspace = parsed.workspace ?? null;
      recordParserOutcome(claim.parser.id, true);

      // The batch becomes ONE UKO — the repository as a knowledge object.
      const batchHash = sha256(Buffer.concat(batchFiles.map(f => f.buffer)));
      const uko = buildUKOFromParse({
        parsed, parser: claim.parser, ownerId, conversationId: null, traceId,
        source: { name: workspaceName, ext: '', bytes: batchFiles.reduce((n, f) => n + f.buffer.length, 0), hash: batchHash },
        fileType: 'repository', mimeType: null,
      });
      if (workspace) uko.memoryLinks.workspaceId = workspace.id;
      await runEnrichment(uko, { deps });
      finalizeUKO(uko);
      saveUKO(uko);
      ukoIds.push(uko.id);
      if (workspace) workspace.ukoId = uko.id;
    } catch (err) {
      recordParserOutcome(claim.parser.id, false, err.message);
      for (const a of batchFiles.filter(f => f.cls.kind === 'repository')) {
        if (!results.some(r => r.name === a.name)) {
          results.push({ name: a.name, kind: 'repository', status: 'failed', error: err.message });
        }
      }
    }
  }

  // ── 3. Per-file lifecycle for everything unclaimed ──
  const claimed = claim?.claimed ?? new Set();
  const individual = classified.filter(c => c.external || !claimed.has(c.name));

  const documents = [];
  const restricted = new Set();   // Phase 4B: UKOs of a restricted class (e.g. Gmail)
  await promisePool(individual, PARALLELISM, async (item) => {
    const r = await ingestOne({ item, ownerId, conversationId, traceId, deps });
    results.push(r.result);
    if (r.ukoId) ukoIds.push(r.ukoId);
    if (r.ukoId && r.restricted) restricted.add(r.ukoId);
    if (r.document) documents.push(r.document);
  });
  // Phase 4B (2026-11-23): restricted objects never enter the graph / PIC bookkeeping. They
  // add no evidence (integration is skipped for them), PIC cannot read them, and registering
  // them only copied their identifiers into PIC and — 20,000-subject FIFO bound — could evict
  // the owner's own lifecycle records on a large mailbox (measured: 1,367 subjects for one import).
  const graphUkoIds = ukoIds.filter(id => !restricted.has(id));

  // ── Canonical World Model (2026-10-11) ──
  // Each document's text through the same understanding pipeline as a chat
  // turn, as durable jobs (files/documentUnderstanding.js). Fail-open; opt-out
  // via deps.skipUnderstanding (unit tests of the parse lifecycle).
  let understanding = null;
  if (ownerId && documents.length && !deps.skipUnderstanding) {
    understanding = await enqueueDocumentUnderstanding({ ownerId, documents, deps: deps.documentUnderstanding ?? {} });
  }

  // ── Cross-file reasoning graph (Phase 3) ──
  // Built ONCE per batch, after every file is enriched, so entity
  // resolution sees the whole batch at once (a file that shares an entity
  // with another in the same upload must merge). The graph is derived state
  // over the evidence store, so this is a re-derive over the compact
  // fact/mention set — not a text re-parse. Fail-open: a graph error never
  // sinks an otherwise-successful ingest. Opt-out via deps.skipGraph (batch
  // sub-ingests, tests that assert on raw results).
  let graph = null;
  if (ownerId && !deps.skipGraph && graphUkoIds.length) {
    try {
      const { rebuildOwnerGraph } = await import('../reasoning/graphBuilder.js');
      const es = deps.evidenceStore ?? await import('./evidenceStore.js');
      const us = deps.ukoStore ?? await import('./ukoStore.js');
      const built = rebuildOwnerGraph({ evidenceStore: es, ukoStore: us }, ownerId);
      graph = { stats: built.stats, entities: built.entities.length, ambiguousPairs: built.ambiguous.length, contradictions: built.contradictions.length };

      // ── Persistent Intelligence Core sync (Phase 4) ──
      // The PIC registers lifecycle for every new object/fact, versions the
      // entity merges this build performed, and schedules background
      // consolidation. Fail-open like the graph itself — intelligence
      // bookkeeping never sinks an ingest. Opt-out rides skipGraph (the PIC
      // has nothing to sync when the graph didn't build).
      try {
        const pic = deps.pic ?? await import('../pic/core.js');
        pic.onKnowledgeIngested({
          ownerId, ukoIds: graphUkoIds, traceId,
          entities: built.entities, contradictions: built.contradictions,
          deps: { evidenceStore: es, ukoStore: us },
        });
      } catch (err) {
        console.warn(`[FILES] PIC sync failed (non-fatal): ${err.message}`);
      }
    } catch (err) {
      console.warn(`[FILES] reasoning graph build failed (non-fatal): ${err.message}`);
    }
  }

  return {
    results, workspace, ukoIds, graph, understanding,
    processing: { traceId, durationMs: Date.now() - startedAt, files: files.length, cacheHits: results.filter(r => r.cacheHit).length },
  };
}

// ── Single-file lifecycle ─────────────────────────────────────────────────────

// Phase 4L: TESTS ONLY — an async hook run at the awaits of one file's ingest ('ingest:afterParse',
// 'ingest:afterKnowledge', 'ingest:beforeSave'): e.g. an account purge completing there. Null in
// production: no extra await.
let ingestAwaitHook = null;
export function __setIngestAwaitHookForTests(fn) { ingestAwaitHook = typeof fn === 'function' ? fn : null; }

async function ingestOne({ item, ownerId, conversationId, traceId, deps }) {
  const { name, buffer, cls, external } = item;

  // Phase 1a.2 — an archive from an external source would become a repository
  // workspace with no per-resource identity; not supported until a connector
  // phase defines it. Refused before anything is written.
  if (external && cls.kind === 'repository') {
    return { result: { name, kind: cls.kind, status: 'failed', error: 'External archives are not supported yet; import the resources individually.' } };
  }

  const parser = resolveParser({ name, buffer, classification: cls });
  if (!parser) {
    const ext = path.extname(name) || '(no extension)';
    return { result: {
      name, kind: 'unknown', status: 'failed',
      error: `Unsupported format ${ext}. Supported: repositories (zip/tar/tar.gz), documents (pdf/docx/pptx/xlsx/csv/odt/epub), images, audio, video, and source/text files.`,
    } };
  }

  const hash = sha256(buffer);
  // Phase 1a.2 — external resources get ids derived from (source, resource, version),
  // and their file-memory/chunk key is preset so no stage falls back to the NAME.
  const ext = external ? externalIdentity(external.sourceId, external.externalId, hash) : null;
  const uko = createUKO({
    ownerId, conversationId,
    sourceFile: { name, ext: cls.ext ?? path.extname(name).toLowerCase(), bytes: buffer.length, hash },
    fileType: cls.kind, mimeType: cls.mime ?? null, traceId,
    ...(ext ? {
      id: ext.ukoId,
      external: {
        sourceId: external.sourceId, externalId: external.externalId, itemTag: ext.itemTag,
        version: external.version ?? null, sourceUpdatedAt: external.sourceUpdatedAt ?? null,
        url: external.url ?? null, title: external.title ?? null, syncedAt: Date.now(),
      },
    } : {}),
  });
  if (ext) uko.memoryLinks.fileKey = ext.fileKey;
  // G1-2 — the content's data class travels with it (ukoStore.dataClassOfUko
  // re-derives and cross-checks it on every read). External: the connector
  // that fetched it; everything else entering here is the user's upload.
  uko.dataClass = ext ? dataClassOfSource(external.sourceId) : 'upload';
  const unrestricted = isUnrestricted(uko.dataClass);
  uko.provenance.parser        = parser.id;
  uko.provenance.parserVersion = parser.version;

  try {
    // ── Parse (or content-hash cache) ──
    // Gmail Phase 1 — the content-hash cache carries no data class (and with
    // partitions off it is shared by identical bytes across owners): restricted
    // content neither reads from it nor is copied into it. It is parsed afresh
    // and lives only in its own UKO.
    const cached = unrestricted ? getCachedKnowledge(hash, cls.kind, { ownerId }) : null;
    if (cached) {
      uko.processing.cacheHit = true;
      for (const f of CACHED_FIELDS) uko[f] = structuredClone(cached[f]);
      uko.provenance.analyzer = cached.analyzer ?? null;
      uko.processing.stages.push({ stage: 'parse', ok: true, durationMs: 0, cacheHit: true });
    } else {
      const parsed = await recordStage(uko, 'parse', () =>
        parser.parse({ name, buffer, classification: cls, deps, ownerId }));
      applyParseResult(uko, parsed);
    }
    if (ingestAwaitHook) await ingestAwaitHook('ingest:afterParse');
    recordParserOutcome(parser.id, true);

    // ── Contract gate ──
    const check = validateUKO(uko);
    if (!check.valid) throw new Error(`Parser output failed UKO validation: ${check.problems.join('; ')}`);

    // ── Enrichment: knowledge only on cache miss; integration always ──
    if (!uko.processing.cacheHit) {
      await runEnrichment(uko, { deps, only: 'knowledge' });
      if (unrestricted) cacheKnowledge(uko);
    }
    if (ingestAwaitHook) await ingestAwaitHook('ingest:afterKnowledge');
    // G1-2 — integration stages copy content into stores that carry no data
    // class and feed every prompt (file memory + its Gemini embeddings, the
    // memory engine, the search index, evidence/facts → Mind). Content a
    // provider may not receive is never copied there: it stays in the UKO
    // store, where normal readers cannot see it (ukoStore.getUKO).
    if (unrestricted) await runEnrichment(uko, { deps, only: 'integration' });
    else uko.processing.warnings.push(`integration skipped: data class ${uko.dataClass} is restricted`);

    finalizeUKO(uko);
    if (ingestAwaitHook) await ingestAwaitHook('ingest:beforeSave');
    saveUKO(uko);

    // ── Legacy-compatible attachment (prompt injection lane, unchanged) ──
    let attachmentId = null;
    if (conversationId) {
      const attach = deps?.attachToConversation ?? attachToConversation;
      attachmentId = attach(conversationId, toLegacyAttachment(uko)).id;
    }

    return { ukoId: uko.id, restricted: !unrestricted, result: legacyResult(uko, attachmentId),
      // Understanding (extraction by a provider + canonical claims) only for
      // unrestricted content (G1-2; external understanding is also gated off).
      document: unrestricted ? {
        ukoId: uko.id, name, kind: cls.kind, text: uko.rawContent, hash, dataClass: uko.dataClass,
        // D-1: when the sync saw the source (externalDeletionGuard.observeExternalSource).
        ...(external?.observedAt ? { observedAt: external.observedAt } : {}),
      } : null };
  } catch (err) {
    recordParserOutcome(parser.id, false, err.message);
    console.error(`[FILES] Ingest failed ${fileMeta(name)} parser=${parser.id}:`, stripQuoted(err.message));
    return { result: { name, kind: cls.kind, status: 'failed', error: err.message } };
  }
}

function applyParseResult(uko, parsed) {
  uko.metadata   = parsed.metadata ?? {};
  uko.rawContent = parsed.content ?? '';
  uko.structuredContent = {
    title:     parsed.title ?? uko.sourceFile.name,
    format:    parsed.format ?? null,
    sections:  parsed.sections ?? [],
    pages:     parsed.pages ?? null,
    language:  parsed.language ?? null,
    truncated: Boolean(parsed.truncated),
  };
  uko.provenance.analyzer = parsed.analyzer ?? null;
  if (Array.isArray(parsed.reasoningHints)) uko.reasoningHints.push(...parsed.reasoningHints);
}

function buildUKOFromParse({ parsed, parser, ownerId, conversationId, traceId, source, fileType, mimeType }) {
  const uko = createUKO({ ownerId, conversationId, sourceFile: source, fileType, mimeType, traceId });
  uko.provenance.parser        = parser.id;
  uko.provenance.parserVersion = parser.version;
  applyParseResult(uko, parsed);
  return uko;
}

// ── Legacy compatibility (attachmentStore + route results stay byte-stable) ──

/** UKO → the exact { name, kind, normalized } shape attachmentStore stores today. */
export function toLegacyAttachment(uko) {
  return {
    name: uko.sourceFile.name,
    kind: uko.fileType,
    normalized: {
      title:     uko.structuredContent.title,
      format:    uko.structuredContent.format,
      metadata:  { ...uko.metadata, ukoId: uko.id },   // additive — nothing reads unknown keys
      content:   uko.rawContent,
      pages:     uko.structuredContent.pages,
      sections:  uko.structuredContent.sections,
      language:  uko.structuredContent.language,
      truncated: uko.structuredContent.truncated,
    },
  };
}

/** UKO → the exact per-file result entry the pre-V1 route returned, + additive fields. */
function legacyResult(uko, attachmentId) {
  const base = {
    name: uko.sourceFile.name, kind: uko.fileType, status: 'ready',
    attachmentId, format: uko.structuredContent.format,
    contentChars: uko.rawContent.length,
    ukoId: uko.id,
    ...(uko.processing.cacheHit ? { cacheHit: true } : {}),
  };
  if (uko.fileType === 'document') {
    return { ...base, pages: uko.structuredContent.pages, truncated: uko.structuredContent.truncated };
  }
  if (uko.fileType === 'image' || uko.fileType === 'audio' || uko.fileType === 'video') {
    return { ...base, analyzed: uko.metadata.analyzed !== false };
  }
  if (uko.fileType === 'source') {
    return { ...base, truncated: uko.structuredContent.truncated };
  }
  return base;
}

// ── Utilities ─────────────────────────────────────────────────────────────────

async function promisePool(items, size, worker) {
  const queue = [...items];
  const lanes = Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      await worker(item);
    }
  });
  await Promise.all(lanes);
}
