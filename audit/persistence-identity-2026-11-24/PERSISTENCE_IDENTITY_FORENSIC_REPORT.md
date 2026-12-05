# AQUIPLEX — Production persistence and identity forensic audit

**Date:** 2026-11-24
**Mode:** read-only. No code, environment variable, database, collection or deployment was changed. The only additions are this report and a read-only census script beside it.
**Inputs:**
- the supplied Render logs and mirror health;
- the source at `0f4963e3` (deployed), plus the mirror code of every earlier production commit;
- the production generation stamps recorded on this machine by its read-only hydration (see §1.2).

---

## 0. Answer in one paragraph

Users are not re-onboarded because of identity changes or a hydration defect in the code now running. Restoration today is correct: Render restores exactly what MongoDB holds.

What MongoDB holds for two stores is the problem. The **conversation history** (`.aqua-history.json`) and the **Mind** (`.aqua-mind.json`) were overwritten on **2026-11-16 between 09:23:47 and 09:25:02 UTC**. The overwrite came from a process whose in-memory stores were empty and which then handled about one chat turn. Four sibling stores were overwritten in the same 75-second window: ledger, ids, reasoning graph and cognition. These six are exactly the stores a single chat turn writes. Every other store kept its older generation, which is why evidence (735 facts / 78 owners), reflection (29 owners), projects (131) and vectors (81 namespaces) came back intact.

The code serving production at that moment was the pre-`412543d2` mirror. On a boot where hydration failed it loaded empty stores, and once MongoDB answered again it mirrored them over the backup. `412543d2`, committed that evening at 14:21 UTC, added the guard against exactly this, and its header calls it "THE INCIDENT THIS PREVENTS".

The UUS gate then reads correctly from the shrunken stores:
- no conversation of the user's carries the `understanding_intro` marker, so `hasIntro=false`;
- `peekMind(user:<id>)` is empty, so `score=0`;
- therefore `offer=true`.

Whether the pre-overwrite history and Mind still exist in MongoDB, as preserved `conflict/…` copies or orphaned chunk generations, is **likely but not yet verified**. It needs one read-only query against the production cluster (§6). That copy is also at risk: the mirror's automatic pruning can delete it (§6.3).

---

## 1. Confirmed root cause

### 1.1 Mechanism (code)

| Step | Code at the time (`d3e3d6bd` and earlier; the mirror from `9eaaf7b0`) | Effect |
|---|---|---|
| 1 | `hydrateFromMongo`: `col.find({}).toArray()` downloads the whole `aqua_kv` collection, every chunk part of every generation included. | On a growing collection this can time out, reset or fail. |
| 2 | `catch (err) { warn('hydration failed … continuing with local files only') }` | Render's fresh disk has no local files, so every store loads empty. |
| 3 | The mirror has no initialization state: `mirrorWrite` → `upsertLoop` → `connect()` retries on each write. | When MongoDB answers again, writes resume. |
| 4 | First write: `knownGen` is empty, so the CAS filter is `{gen:{$exists:false}}`. That misses, and E11000 triggers `preserveForeignGeneration`. | The good backup is copied to `conflict/<file>/<gen>`, then the **empty-based store lands as live**. |
| 5 | Only stores that are written get replaced. | One chat turn writes history, mind, ledger, ids, reasoning graph and cognition. Nothing else changes. |

The test suite already reproduces this sequence: `aqua/src/core/tests/mongoMirrorStartup.test.js`, *"control: the same sequence WITHOUT the guard is what overwrote the backup"*. The guard (`sync.status`, `.mirror-sync.json` lineage, `writeAllowed`) exists only from `412543d2`. Confirmed with `git show d3e3d6bd:aqua/src/core/mongoMirror.js`, which has no `sync.status`, no marker, and `find({}).toArray()` at line 430.

### 1.2 Evidence that this happened in production, and when

This laptop hydrates from the production cluster as a **reader**: it never writes the mirror, because `AQUA_MIRROR_ROLE` is unset and `RENDER` is unset. Its lineage marker `~/.aquiplex/.mirror-sync.json` records the **remote** generation of every live doc it saw. Each generation is a millisecond timestamp × 1000 taken at write time. Read on 2026-11-23 19:46 UTC:

| Live store in production | Last written (UTC) |
|---|---|
| `.aqua-history.json` | **2026-11-16 09:25:02** |
| `.aqua-mind.json` | **2026-11-16 09:24:29** |
| `.aqua-cognition.json` | **2026-11-16 09:23:49** |
| `.aqua-ids.json` | **2026-11-16 09:23:47** |
| `.aqua-reasoning-graph.json` | **2026-11-16 09:23:47** |
| `.aqua-ledger.json` | **2026-11-16 09:23:47** |
| `.aqua-pic.json` | 2026-11-14 04:30 |
| `.aqua-vectors.json` | 2026-11-14 04:30 |
| `.aqua-attachments.json`, `.aqua-fileindex.json` | 2026-11-14 04:22 |
| `.aqua-reflection.json`, `.aqua-evidence.json` | 2026-11-13 21:21 |
| `.aqua-uko.json` | 2026-11-13 11:59 |
| `.aqua-projects.json` | 2026-11-06 16:09 |
| `.aqua-index.json` | 2026-11-04 07:54 |
| `.aqua-brain.json` | 2026-10-23 18:47 |
| `.index.json` | 2026-10-22 08:30 |

These are the same **17** files Render restores ("17 restored").

- **The write set is the signature of one chat turn.** All six stores were written within 75 s, and no store outside that set was touched.
- **The size matches.** Today's Render boot loads 1 conversation with 2 messages (one user turn plus one reply) and 1 cognitive model. The other stores still hold 78, 29 and 131 owners and workspaces. No identity change can make the Mind drop to one owner while evidence keeps 78.
- **The timing matches.** 09:23 UTC is 14:53 IST. The newest commit then was `d3e3d6bd`, committed 04:25 UTC that morning; the guard (`412543d2`) was committed 14:21 UTC. Every production build before `412543d2` carries the unguarded mirror, so whichever of them was serving, the hazard was live.
- **Nothing on this machine wrote it.** This laptop's boot log (`~/.aquiplex/.aqua-boot-log.json`) shows boots on 11-16 at 05:03 and 14:12 UTC, none at 09:23. Since 2026-10-12 a non-Render host is a reader unless `AQUA_MIRROR_ROLE=writer`, and the repo `.env` does not set it.

### 1.3 What is still unverified

These two facts close the case. Both sit in `aqua_kv` metadata and both come out of the read-only census (§6):

1. The `writer` host of the live history and Mind docs. Expected: a Render host (`srv-…`) from a boot on 11-16 around 09:2x UTC.
2. Whether `conflict/.aqua-history.json/<gen>` and `conflict/.aqua-mind.json/<gen>` exist with `preservedAt` ≈ 2026-11-16 09:23–09:25 UTC. These are the pre-overwrite data.

The Render event log for 2026-11-16 can corroborate. Look for a deploy around 09:15–09:25 UTC, and in that boot's log for `[MIRROR] hydration failed` or `connect failed`, followed by `WRITE CONFLICT on .aqua-history.json`.

### 1.4 Why no newer history exists between 11-16 and 11-23

No production chat turn was mirrored for seven days: the history generation is unchanged from 11-16 09:25 to 11-23 19:46. Either production chat was unused in that week, or turns were not reaching MongoDB. Render's request logs for that week will say which. Today's mirror health (`durable=true`, `pending=0`, `verified`) shows that writes made **from now on** do land.

---

## 2. Alternative hypotheses

| # | Hypothesis | Verdict | Evidence |
|---|---|---|---|
| H1 | Pre-guard unverified boot mirrored empty stores (§1) | **Confirmed mechanism, strongly supported in production; writer host pending census** | Write-set signature, timing, code, existing control test |
| H2 | A second writer (laptop or script with the prod `MONGO_URI`) overwrote the stores | Unlikely | Readers cannot write since 2026-10-12; `.env` has no `AQUA_MIRROR_ROLE`; no laptop boot at 09:23. Not excluded for a process started with `RENDER=true` or `AQUA_MIRROR_ROLE=writer` and its own data dir. The census `writerHost` settles it. |
| H3 | Identity drift: same person, new user id after deploy or OAuth renewal | **Ruled out** | §3. Ids are MongoDB `_id`s assigned once; `email` and `googleId` are unique; sessions are MongoDB-backed. A store-wide drop from N minds to 1 cannot come from re-keying one user. |
| H4 | Hydration restores the wrong or old generation today | Ruled out | Bounded hydration restores the manifest's `gen` only, and today's log has 0 blocked and 0 kept. Restored generations equal the production live generations. |
| H5 | A startup migration overwrites restored data | Ruled out | `migrateLegacyMemory`: no-op without `.aqua-memory.json`. `migrateIdentity`: per-mind flag, never removes owners. `migrateLegacyFile`: copies only when the target is absent. |
| H6 | PostgreSQL replaces JSON reads | Ruled out | §5.6 |
| H7 | A restored store failed to parse → started empty → overwrote the backup | Not what happened (no evidence), **but still possible in today's code** | `loadJsonFile` returns `null` after a failed parse when there is no `.bak`, which is always the case on a fresh Render disk. The store runs empty, `sync.status` is `verified` and the CAS matches, so the next flush silently replaces the backup **without preserving it**. Would log `[STORE] <label>: file is corrupt`. See R2. |
| H8 | UUS gate logic bug | Ruled out as cause | The gate is a pure function of history meta and Mind beliefs. With those intact it returns `offer=false`. |
| H9 | Account deletion or purge | Ruled out | Per-user only; cannot shrink the Mind to one owner. |

---

## 3. Identity consistency matrix

| Stage | Code | Identity produced | Can a deploy or session renewal change it? |
|---|---|---|---|
| Google OAuth verify | `index.js` GoogleStrategy → `identityPolicy.resolveGoogleLogin` | Looks up by `googleId`. Otherwise looks up by verified email: legacy Google accounts are migrated, password accounts get `link-required`. Otherwise `User.create`. | No. `googleId` has a unique partial index and `email` is unique, so one Google identity maps to at most one User. |
| Callback | `/auth/google/callback` → `req.logIn` then `req.session.userId = req.user._id` | MongoDB `ObjectId` of the User | No. |
| Session | `express-session` + `connect-mongo` (production refuses to start without it) | Session in MongoDB, rolling TTL | Survives deploys. Expiry means a fresh login, which resolves the **same** User. |
| Native (Android) | `/auth/native/complete` → `redeemNativeCode` → `User.findById` → `req.login` | Same `_id` | No. |
| Auth version | `identityPolicy.enforceAuthVersion` | Ends stale sessions | Logs out; never re-keys. |
| Engine bridge | `index.js` `aquaAccess`: `req.aquaUserId = String(req.session.userId)` | Same string | No. |
| Memory owner | `ownerResolver.resolveOwner` / `mindStore.resolveMindOwner` | `user:<userId>` (or `conv:<id>` only without a session) | No. |
| UUS owner | `understandingRoutes.ownerOf` → `resolveMindOwner` | `user:<userId>` | No. |
| Conversation owner | `chat.js` `getOrCreateConversation(…, { userId })` → `meta.userId` | `userId` | No. |
| Intro marker | `/intro/complete` → `updateConversationMeta(kind, introCompletedAt)`, guarded by `canAccessConversation` | On the conversation | Lost whenever the **history store** is lost. |

**The two ids in the logs are two different accounts.** Their `ObjectId` timestamps decode to:
- `69b6c1b8cd3038e700ab58ff` → created 2026-03-15 14:27:04 UTC
- `69b6c6d87c83e9504c4e0cde` → created 2026-03-15 14:48:56 UTC

Two User documents mean two distinct emails, because of the unique index. Both see `offer=true` because both lost their history and Mind entries, not because either was re-keyed. With `--owners`, the census reports whether each id still appears in the intact stores (evidence, reflection, projects) and in the preserved copies. That proves the owner key is unchanged.

---

## 4. Persistence and hydration matrix

| Store file | Writer path | Mirrored | Loaded at import after hydration | Restored today | State in production |
|---|---|---|---|---|---|
| `.aqua-history.json` | `conversationStore` debounced writer | yes | yes (`dataDir` top-level await) | yes | **Overwritten 2026-11-16 09:25** |
| `.aqua-mind.json` | `mindStore` (dirty-owner merge against local disk) | yes | yes | yes | **Overwritten 2026-11-16 09:24** |
| `.aqua-ledger.json`, `.aqua-ids.json`, `.aqua-reasoning-graph.json`, `.aqua-cognition.json` | debounced writers | yes | yes | yes | **Overwritten 2026-11-16 09:23** |
| `.aqua-evidence.json`, `.aqua-reflection.json`, `.aqua-projects.json`, `.aqua-vectors.json`, `.aqua-uko.json`, `.aqua-pic.json`, `.aqua-index.json`, `.aqua-fileindex.json`, `.aqua-attachments.json`, `.aqua-brain.json`, `.index.json` | debounced writers | yes | yes | yes | Intact (older generations) |
| `.aqua-history-trash.json` | `atomicWriteFileSync` (no `mirrorWrite`) | **no** | on demand | — | Lost on every deploy. Minor: deleted-conversation snapshots only. |
| `.mirror-sync.json`, `.aqua-boot-log.json`, ledger sidecars | plain `fs` | no, by design | — | — | Local only |

Answers to task 2:

- **All expected stores mirrored?** Yes, except the trash file.
- **Restored before dependent modules load?** Yes. ESM top-level `await hydrateFromMongo(DATA_DIR)` in `dataDir.js`, and every store imports `dataDir`. No store resolves a path with `homedir()` or `cwd()` outside `dataDir.js` and `migrate.js`.
- **Migrations overwrite restored data?** No (H5).
- **Correct historical versions restored?** Yes: the manifest's current `gen`, never conflict copies. Correct, but it faithfully restores the overwritten version.
- **Any store initialized empty after hydration?** Not today. In today's code it can still happen through a parse failure (H7/R2).
- **Can concurrent processes overwrite restored state?** Only a writer-role instance holding the lease. During a deploy overlap the old instance's last writes, made after the new instance hydrated, are moved to `conflict/` when the new instance's first write lands (R3). That loses minutes of data, not whole stores.

---

## 5. PostgreSQL

5.1 **Why localhost:5432 on Render.** The code has no localhost default: `db/pool.js` `isConfigured()` is just "`DATABASE_URL` is set". The repo `.env` contains `DATABASE_URL=postgresql://…@localhost:5432/…` together with `AQUA_STORE_PG=shadow`, and the Render service evidently carries the same values (most likely copied from `.env`).

5.2 **Shadow only.** `storage/index.js configureStorageFromEnv`: `readFrom` is populated only when `AQUA_STORE_PG_READ` lists a store **and** a live drift check against Postgres passes. That needs `shadow.hydrate()` to succeed. Against an unreachable host it throws, the `catch` sets `mode='off'`, and the plain JSON adapter is kept.

5.3 **The dual-write adapter never reads the shadow** unless the store is in `readFrom`, and shadow write failures are swallowed and counted.

5.4 Partition bindings (`AQUA_STORE_PARTITIONS`) do not apply here. Today's log prints `[STORE] Loaded … conversations` and `[MIND] Loaded …`, and those lines run only when `loadsJsonAtBoot()` is true, i.e. mode `off` or `shadow`.

5.5 Side effects of the unreachable URL:
- connection attempts and log noise;
- the canonical world-model read path probes reachability and degrades to legacy (`Brain.resolveReadMode`);
- the UUS gate does not touch Postgres.

5.6 **Verdict:** PostgreSQL cannot replace JSON reads or writes in this configuration. **Recommendation (config, not done):** remove `DATABASE_URL` and `AQUA_STORE_PG` from the Render service, or point them at a real database.

---

## 6. Is historical user data recoverable?

### 6.1 Candidate sources, most to least likely

| # | Source | Expected? | How to know |
|---|---|---|---|
| 1 | `conflict/.aqua-history.json/<gen>` and `conflict/.aqua-mind.json/<gen>`, preserved by step 4 of §1.1 at ≈ 2026-11-16 09:23–09:25 UTC | **Likely.** The H1 path always preserves first, and history and Mind were not rewritten between 11-16 and 11-23, so no newer conflicts pruned them. | Census |
| 2 | Orphaned chunk generations of history or Mind, if either was over 10 MB at the time (an unchunked write never GCs old parts) | Possible | Census (`orphanedChunkGenerations`) |
| 3 | MongoDB Atlas backups / point-in-time restore | Only on paid cluster tiers | Atlas console |
| 4 | Render disk | **No.** Wiped on every deploy. | — |
| 5 | This laptop's `~/.aquiplex` | **No** for history and Mind. Its files are its own newer local writes, kept by the "local newer" hydration branch, not production copies. | mtimes, marker |
| 6 | Intact stores (evidence, reflection, projects, vectors, uko, pic, index) | **Yes**, still present | Today's log |

Live counts in the intact stores:
- evidence: 735 facts across 78 owners
- reflection: 29 owners
- projects: 131 workspaces
- vectors: 81 namespaces / 1,525 vectors

### 6.2 The read-only check

```
MONGO_URI="<production uri>" node audit/persistence-identity-2026-11-24/forensic-census.mjs \
  --owners 69b6c6d87c83e9504c4e0cde,69b6c1b8cd3038e700ab58ff --bodies
```

It uses `find`/`findOne` only. It imports no app module, so it writes no canary and stamps no lease, and it writes nothing to disk. It prints host names, generations, timestamps, sizes and counts: conversations, messages, owners, intro markers, beliefs and goals per listed owner. It never prints message, memory or belief text.

### 6.3 Urgent: the recovery copy can be deleted automatically

`prunePreserved` keeps only the newest 3 non-local `conflict/` copies per file and deletes older ones, with their chunk parts. It runs on every CAS conflict, and every deploy overlap in which the old instance writes after the new one hydrated produces a conflict. Three such conflicts on history or Mind would delete the pre-overwrite copy.

The supplied log lists 76 non-part docs against 17 live stores, so roughly 57 preserved copies exist and many files are probably already at the cap. **Before the next deploy:** run the census, and export `aqua_kv` to offline storage (`mongodump --collection aqua_kv`, a read of production). Until that export exists, avoid deploys that overlap with live traffic.

---

## 7. Recommended minimal repair (not performed — each step needs approval)

**Stage A — preserve (operations, read-only toward production)**
1. Run the census (§6.2) and `mongodump` `aqua_kv`.
2. Confirm the writer host and the preserved copies; check the Render events for 2026-11-16 09:15–09:25 UTC.

**Stage B — restore (one controlled write, after review)**

3. Offline: rebuild history as preserved copy ∪ live. The live side is the one conversation since 11-16 plus anything written today; keep each conversation's `meta.userId` and `kind`. Rebuild the Mind with the existing `mindStore.mergeForFlush` / `mergeConcurrent` (union with tombstones), so post-overwrite learning is kept. Ledger, ids, reasoning graph and cognition the same way, or accept their loss: they are derived.
4. With the Render service suspended (no lease holder), write the merged stores as new live generations. Preserve the current live docs under `conflict/…` first. Resume, and verify through `/understanding/intro/state` for both ids.

**Stage C — code hardening.** These are the smallest changes that close the remaining paths to this outcome.

| Ref | Change | File | Closes |
|---|---|---|---|
| R1 | Never auto-prune the largest preserved copy of a file. Better: prune by age (e.g. older than 30 days), never by count alone. | `core/mongoMirror.js` `prunePreserved` | Loss of the only good copy |
| R2 | A restored store that fails to parse is **blocked** in the mirror (`sync.blocked`, reason `restore-unparseable`) instead of starting empty and overwriting. | `core/atomicStore.js` `loadJsonFile` → mirror hook | H7 |
| R3 | Shrink guard: when an outgoing payload is under 50% of the remote manifest's `bytes`, and the remote exceeds a floor (e.g. 64 KB), preserve the remote as `conflict/…` before landing and log `SHRINK`. Cheap: `bytes` is already in chunked manifests; add it to single docs. | `core/mongoMirror.js` `writeOne` | Any future "empty store replaces backup" path, whatever the cause |
| R4 | Mirror `.aqua-history-trash.json`: call `mirrorWrite` from `atomicWriteFileSync`, or use the debounced writer. | `memory/conversationStore.js` | Trash lost on deploy |
| R5 (optional, product decision) | Durable account-level intro marker, e.g. `introCompletedAt` on the platform `User` document, read as a second signal by `/intro/state`. The design avoids a stored flag on purpose; this trades that for robustness against store loss. | `understandingRoutes.js`, `models/User.js` | Re-onboarding after any history loss |
| R6 (config) | Render: unset `DATABASE_URL` and `AQUA_STORE_PG`, keep one instance, set the health check path to `/ready`. | Render dashboard | §5; deploy overlap |

---

## 8. Regression test plan

| # | Test | Level | Asserts |
|---|---|---|---|
| T1 | **Fresh-deploy acceptance.** Extend `aqua/scripts/e2e-product-journey.mjs` `after-restart`: seed a user, then wipe `AQUA_DATA_DIR` entirely and reboot against the same disposable MongoDB (`aqua-test-mongo`). Seed contents: 3 conversations, the intro completed, Mind beliefs, a project, a memory fact. | e2e, real launcher | Same conversation list and messages; `/intro/state` returns `hasIntro=true, offer=false`; Mind beliefs, project and memory all present |
| T2 | Unverified boot never overwrites (exists: `mongoMirrorStartup.test.js`) | unit | Keep green; add the 6-store chat-turn write set |
| T3 | Restored-but-unparseable store is blocked, not mirrored (R2) | unit | Live doc unchanged; status `RECOVERY REQUIRED` |
| T4 | Shrink guard (R3) | unit | Writing 1 KB over a 5 MB remote preserves the remote first |
| T5 | Pruning keeps the largest preserved copy (R1) | unit | After 5 small conflicts, the large pre-shrink copy survives |
| T6 | Deploy overlap: old instance writes after the new one hydrated | unit (two fake instances) or live Mongo | Old writes preserved and counted, never silently dropped |
| T7 | Identity stability: Google login twice, session expiry, native completion, password account with same email | platform | Same `_id`, or `link-required`; never a second User for one `googleId` |
| T8 | Postgres configured but unreachable (`AQUA_STORE_PG=shadow`, `DATABASE_URL` → closed port) | unit | `mode=off`, all reads from JSON, boot not delayed beyond the probe timeout |
| T9 | Trash file mirrored (R4) | unit | `mirrorWrite` called for `.aqua-history-trash.json` |

Run T1 in `node:22-slim` with `--memory=512m` (see `audit/render-heap-oom/`) so the deploy shape matches Render.

---

## 9. Files and functions responsible

- `aqua/src/core/mongoMirror.js` as of `d3e3d6bd` and earlier (mirror from `9eaaf7b0`): `hydrateFromMongo` (the `catch` continued with empty stores), `upsertLoop`/`connect` (writes resumed without an initialization check), `preserveForeignGeneration` (preserved the backup, then landed the empty store). **Root cause.** Fixed by `412543d2` (`sync.status`, `writeAllowed`, `.mirror-sync.json`).
- `aqua/src/core/mongoMirror.js` (current): `prunePreserved` (R1), `writeOne` (no shrink guard, R3).
- `aqua/src/core/atomicStore.js` `loadJsonFile`: empty start on a parse failure with no `.bak` (R2).
- `aqua/src/understanding/understandingRoutes.js` `accountHasIntro`, `GET /intro/state`: correct, but entirely derived from the two lost stores (R5).
- `aqua/src/memory/conversationStore.js` `clearConversation`/`purgeTrashForUser`: trash not mirrored (R4).
- Render configuration: `DATABASE_URL` / `AQUA_STORE_PG` (§5).
