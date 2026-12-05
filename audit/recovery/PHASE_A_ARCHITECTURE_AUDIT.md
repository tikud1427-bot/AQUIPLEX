# Phase A — Persistence architecture audit

**Date:** 2026-11-24
**Mode:** read-only; no file was edited during this phase.
**Code audited:** `0f4963e3` (deployed), compared against `d3e3d6bd` (serving production on 2026-11-16) and `412543d2` (adds the verified-initialization guard).
**Production evidence used:** the read-only census of `aqua_kv` (generations, writer hosts, preserved copies; no bodies printed). This phase corrects two statements in `audit/persistence-identity-2026-11-24` (§8).

---

## 1. Components

| Concern | File | Functions |
|---|---|---|
| Data dir and hydrate-before-load | `aqua/src/core/dataDir.js` | `resolveDataDir`, top-level `await hydrateFromMongo(DATA_DIR)`, `dataPath`, `migrateLegacyFile` |
| Mongo mirror | `aqua/src/core/mongoMirror.js` | `connect`, `verifyRoundTrip`, `heartbeatOnce`/`claimLease`/`releaseLease`, `hydrateFromMongo`, `streamChunksTo`, `listMirrorMeta`, `mirrorWrite`→`drive`→`upsertLoop`→`writeOne`→`casUpdate`, `preserveForeignGeneration`, `prunePreserved`, `preserveLocal`, `reconcileAfterOutage`, `enterUnverified`, `writeAllowed`, `recordLineage`, `drainMirror`, `getMirrorStatus` |
| Atomic store | `aqua/src/core/atomicStore.js` | `createDebouncedWriter` (`schedule`/`runFlush`/`flush`), `atomicWriteFile[Sync]`, `loadJsonFile`, `backupOnce`, `wrapStore`/`unwrapStore`, SIGTERM hook |
| Storage adapter (JSON / PG shadow) | `aqua/src/core/storage/index.js`, `dualWriteAdapter.js`, `ownerBinding.js` | `configureStorageFromEnv`, `bindOwnerStore` (`loadsJsonAtBoot`, `writesWholeJson`) |
| History | `aqua/src/memory/conversationStore.js` | `loadFromDisk`, `scheduleSave`, `getOrCreateConversation`, `addMessage`, `updateConversationMeta` (whitelist incl. `kind`, `introCompletedAt`), `clearConversation` (trash), `listConversationIdsForUser`, `canAccessConversation` |
| Mind | `aqua/src/mind/mindStore.js` | `loadFromDisk`, `scheduleSave` → `mergeForFlush` → `mergeConcurrent`, `markDeleted`/`deleteItem` (tombstones), `deleteMind` (`deletedOwners`), `adoptMind`, `getMind`/`peekMind` |
| Cognition | `aqua/src/cognition/cognitiveStore.js` | global aggregates (task × strategy EWMAs); no user content |
| Ledger | `aqua/src/intelligence/learningLedger.js` | global aggregates (task × provider); no user content |
| IDs | `aqua/src/brain/identity/idStore.js` | per-owner canonical entity ids |
| Reasoning graph | `aqua/src/reasoning/reasoningGraph.js` | per-owner nodes/edges (UUS "projects" reads `nodesByType`) |
| UUS gate | `aqua/src/understanding/understandingRoutes.js` | `accountHasIntro`, `GET /intro/state`, `POST /intro/complete` |
| Identity | `index.js` (`aquaAccess`, Google/native callbacks), `services/auth/identityPolicy.service.js`, `aqua/src/memory/ownerResolver.js` | `req.aquaUserId = String(req.session.userId)` → owner `user:<id>` |

## 2. Data flow: MongoDB → local stores (boot)

1. `index.js` starts `import("./aqua/router.js")` and listens concurrently. Until mount, `utils/engineGate.js` answers 503.
2. Every store module imports `dataDir.js`. Its **top-level await** runs `hydrateFromMongo` before any store module body executes (ESM guarantee). No store resolves paths outside `dataDir` (only `migrate.js` reads a legacy cwd file).
3. `hydrateFromMongo` (current) proceeds in these steps:
   - `connect()`: its own mongoose connection; writers also write a canary and claim the lease.
   - `listMirrorMeta`: metadata of every non-part doc, no bodies.
   - Skip canary, lock and `conflict/…` docs.
   - For each live doc, load the single body (`findOne`) or stream its chunk parts for the manifest's `gen` into `.<file>.hydrate.<pid>`. An incomplete chunk set leads to `sync.blocked`.
   - Lineage decision against `.mirror-sync.json`:
     - unknown lineage: `preserveLocal` (a write to Mongo, see R-A1), then restore;
     - known lineage and local copy newer: keep local;
     - otherwise: rename the temp file over the target and record the lineage.
   - `sync.status='verified'`.
   - Any thrown error: `enterUnverified('hydration-failed')`.
4. Each store's `loadFromDisk` then reads its file through `loadJsonFile`. On a parse failure the file is set aside and `.bak` is tried; when no `.bak` exists the store starts **empty**.
5. `router.js` runs `migrateLegacyMemory` (no-op without the legacy file) and `migrateIdentity` (per-mind flag; never removes owners), then `configureStorageFromEnv` (PG shadow; never a read source unless `AQUA_STORE_PG_READ` lists the store and drift is clean).

## 3. Data flow: local stores → MongoDB (runtime)

1. A store mutates its Map and calls `writer.schedule(serialize)`.
2. ~500 ms later `runFlush`: `serialize()` produces the WHOLE store, written atomically (temp + rename), then `mirrorWrite(file, json)`.
3. `mirrorWrite` returns immediately for readers (`role !== 'writer'`). Otherwise it coalesces per file and calls `drive` → `upsertLoop`.
4. `upsertLoop` checks, in order:
   - no collection: requeue;
   - not leader: requeue;
   - `sync.status !== 'verified'`: requeue + `reconcileAfterOutage`;
   - file blocked: `preserveLocal` (`conflict/<file>/local-<instance>`, overwritten per write by the same process);
   - otherwise: `writeOne`.
5. `writeOne` has two shapes:
   - **≤10 MB:** `casUpdate` with filter `{_id, gen: knownGen}` (or `{gen:$exists:false}`).
   - **>10 MB:** parts first (`<file>::part<gen>:<i>`), then the manifest via `casUpdate`, then GC of older parts (`gen < new`), **skipped** whenever any chunked conflict copy of the file exists.
6. CAS miss (E11000): `preserveForeignGeneration` copies the current doc to `conflict/<file>/<gen>` (chunked: manifest only; the parts stay under the live name), then `prunePreserved` and retry (3×).
7. `prunePreserved` keeps the newest 3 **non-local** preserved copies per file and deletes older ones, **including their chunk parts**. Local-recovery copies are exempt.
8. SIGTERM: sync flush of every writer → `drainMirror(5 s)` → `releaseLease`.

## 4. Failure behaviour: what happened in production

### 4.1 Loss #1: 2026-11-16, pre-guard mirror (`d3e3d6bd` and earlier)

| Fact | Source |
|---|---|
| `d3e3d6bd` hydration was `col.find({}).toArray()`. On a caught error it logged `hydration failed … continuing with local files only` and continued. There was no initialization state, so writes resumed as soon as `connect()` succeeded. | `git show d3e3d6bd:aqua/src/core/mongoMirror.js` (l. 430, 495) |
| Render instance `…-7fcd58fb75-ncrlt` preserved the live generations, then landed its own: ledger 09:23:49, ids 09:23:51, reasoning graph 09:23:49, cognition 09:23:47, **history 09:24:00 (gen 2026-11-14 08:15)**, **Mind 09:23:56 (gen 2026-11-15 13:47)** | census `preserved[]` |
| A CAS conflict on the very first write means `knownGen` was empty, i.e. hydration had failed. The instance served an empty-based store and overwrote six stores. | code + census |
| Reproduced by the existing control test | `aqua/src/core/tests/mongoMirrorStartup.test.js` "control: the same sequence WITHOUT the guard…" |

### 4.2 Loss #2: 2026-11-18 → 11-23, guard working as designed, data stranded

| Fact | Source |
|---|---|
| Render processes `…-77cc4db754-kwkjm` (local-recovery copies written 11-18 → 11-22) and `…-77cc4db754-dvdw9` (11-23) each wrote `conflict/<file>/local-<instance>` for **every** user store. | census |
| `preserveLocal` from `upsertLoop` runs only for **blocked** files. All files blocked means the process started **unverified** (hydration failed; the `find({}).toArray()` of `412543d2`…`48025adb`) and `reconcileAfterOutage` then blocked every store with unknown lineage. | code |
| Consequence: those processes served users from **empty** stores; their users were re-onboarded, and every turn went only into that process's local-recovery copy. The next boot restored the stale live backup, so the week's work vanished from the product while remaining preserved in Mongo. | code + census |
| The guard prevented loss #1 from repeating, but **nothing ever merged the stranded copies back**, and the product kept serving empty data the whole time. | — |

### 4.3 Loss #3 (minor): reader hosts write to production

The laptop `DESKTOP-R738ETQ`, a *reader* (no `AQUA_MIRROR_ROLE`), wrote `conflict/<file>/local-DESKTOP-…` docs on 2026-11-14, 11-15 and 11-23. `hydrateFromMongo` calls `preserveLocal` for unknown-lineage local files **regardless of role**. This is non-destructive, but it puts a developer machine's local stores into the production mirror, and readers are documented as never writing.

### 4.4 Current live state

On 2026-11-23 23:09, the bounded-hydration deploy (`…-565c9bfc9b-8bcbl`) hydrated **verified** and wrote the live docs on top of the 11-16 empty-based generation. The live history holds 2 conversations and 4 messages; the live Mind holds 2 user minds.

## 5. Conflict and chunk handling

- **Live chunk sets:** `.aqua-index.json` (10 parts) and `.aqua-vectors.json` (7). History and Mind are single documents (< 10 MB).
- **Preserved chunked copies:** reasoning graph (four copies, 6 parts each), vectors (one local, 7 parts).
- **Orphaned complete generations:** reasoning graph 11-13 (6 parts), vectors 11-15 (2) and 11-14 (7). These are inert; hydration ignores them.
- **Preserved copies per user store:** one non-local pre-wipe copy (history and Mind each), plus local copies from the Render instances `kwkjm` and `dvdw9` and from the desktop at three times.
- **139 docs** = 76 non-part + 63 parts. The parts break down as index 10 + vectors 7 + reasoning-graph copies 24 + vectors local 7 + orphans 15.

## 6. Remaining risks in the deployed code

| # | Risk | Path | Severity |
|---|---|---|---|
| R-A1 | A reader writes local-recovery docs to the shared mirror | `hydrateFromMongo` → `preserveLocal` (no role check) | Medium (non-destructive; violates the reader contract; pollutes the recovery space) |
| R-A2 | **The only pre-wipe copy can be pruned.** The non-local `conflict/.aqua-history.json/1794644118559006` and `conflict/.aqua-mind.json/1794750458653010` count toward the cap of 3; three more CAS conflicts on either file (deploy overlap) delete them | `prunePreserved` | **High** (mitigated now by the `mongodump`) |
| R-A3 | A restored store that fails to parse starts empty, and its next flush silently replaces the backup. The CAS matches, so nothing is preserved. | `loadJsonFile` → `null` → empty store → `writeOne` | High (no evidence it happened) |
| R-A4 | No shrink guard: an empty-based payload replaces a large remote whenever the state checks pass | `writeOne` | High (defence in depth for R-A3 and any future path) |
| R-A5 | **An unverified or recovery-required process serves users from empty stores** (re-onboarding, new data stranded in local copies) for its whole life | no gate on `sync.status` for engine routes | **High** (this is loss #2) |
| R-A6 | Recovery-required never resolves by itself. A restart on a fresh disk restores the stale backup, and the stranded local copies are never merged. | design gap | High (operational; needs a recovery tool) |
| R-A7 | Deploy overlap: the old instance's writes after the new one hydrated are moved to `conflict/` | `casUpdate` | Low (minutes; preserved) |
| R-A8 | `.aqua-history-trash.json` is never mirrored (`atomicWriteFileSync` has no `mirrorWrite`) | `clearConversation` | Low |
| R-A9 | Postgres `DATABASE_URL` points at localhost on Render | config | Low (shadow only) |

Items that are not risks (verified):
- Hydration restores only the manifest's current `gen`.
- An incomplete chunk set leads to blocked status.
- Torn writes are impossible (manifest last, temp + rename).
- Failed or partial hydration never authorizes writes (`sync.status`, per-file `blocked`, tests in `mongoMirrorStartup.test.js`).
- Concurrent writers are serialized by lease plus CAS.
- Identity is stable: `_id` is set at creation; `email` and `googleId` are unique; sessions are stored in Mongo.

## 7. Recommended recovery approach

1. **Sources are immutable.** Work from a local copy of `aqua-kv-backup-20261124-105334` only. The tool reads BSON with the `bson` package, never a database driver, and never imports app modules (importing any store module would run `hydrateFromMongo`).
2. **History:** per conversation id, union the pre-wipe preserved copy with every post-wipe Render source (`kwkjm`, `dvdw9`, live). The post-wipe stores started empty, so absence there is not deletion. Never join across differing `meta.userId`. Deduplicate messages by stable key; order by `ts`.
3. **Mind:** per owner key, fold snapshots chronologically with the app's own two-process merge rules (`mergeConcurrent`: per-item newer-wins, tombstones honoured, graph union, `deletedOwners` honoured), reimplemented in the tool and checked against `mindStore.mergeForFlush` by a parity test.
4. **Desktop copies** are not production state. They are reported, not merged by default.
5. **Cognition and ledger** are aggregates with no user content and cold-start safe: do not recover. **IDs and reasoning graph** are per-owner derived indexes: report them; recover in a later, separate step if wanted.
6. **Before any production apply:**
   - drop owners whose platform `User` no longer exists (account deletion leaves no other trace);
   - suspend the Render service so no writer holds the lease;
   - preserve the current live docs.

## 8. Corrections to the earlier audit (`audit/persistence-identity-2026-11-24`)

- "No production chat turn was mirrored for seven days" — the turns happened. They were stranded in local-recovery copies by unverified processes (§4.2), not missing.
- The laptop is described there as never writing the mirror. That holds for data writes, but not for `preserveLocal` during hydration (§4.3).
