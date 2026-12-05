# AQUIPLEX — Production data recovery: final report

**Date:** 2026-11-24
**Status:** local recovery generated and verified. **Nothing has been applied to production, committed, pushed, deployed or restarted.** Waiting for explicit approval.

**Detailed reports** (all in `audit/recovery/`):

| File | Contents |
|---|---|
| `PHASE_A_ARCHITECTURE_AUDIT.md` | Persistence architecture and remaining risks |
| `PHASE_B_SOURCE_INVENTORY.md` | Every history and Mind generation |
| `recovery-source-comparison.json` | Machine-readable inventory |
| `PHASE_C_RECOVERY_DESIGN.md` | Merge design |
| `PHASE_D_RECOVERY_REPORT.md` | Recovery run |
| `recovery-run-summary.json` | Sanitized manifest |
| `PHASE_F_VERIFICATION.md` | Tests |

---

## 1. What caused the original data loss?

There were two distinct losses. Both are proven from the `aqua_kv` backup (generations, writer hosts, preserved copies) and the code at each commit.

### Loss 1 — 2026-11-16 09:23–09:24 UTC: data overwritten

- **What happened.** Render instance `…7fcd58fb75-ncrlt` ran the pre-`412543d2` mirror. Its boot hydration failed: the old `find({}).toArray()` loaded the whole collection, and the failure was caught with `continuing with local files only`. The instance then served users from **empty** stores.
- **What it overwrote.** Its first chat turn wrote six stores: history, Mind, ledger, IDs, reasoning graph and cognition. Each write met a CAS conflict, because the instance had no known generation. The mirror preserved the live generation under `conflict/<file>/<gen>` and then landed the empty-based store as live.
- **The fix already deployed.** `412543d2` (committed 14:21 UTC that day) blocks exactly this path.
- **Reproduction.** The existing control test reproduces it, and a new end-to-end test proves the fixed path for all six stores.

### Loss 2 — 2026-11-18 → 11-23: data stranded, not overwritten

- **What happened.** Two Render processes (`…77cc4db754-kwkjm`, `…-dvdw9`) also failed hydration. The new guard worked: nothing replaced the backup. But the engine **kept serving users from empty stores**.
- **The effect.** Users were sent back through the User Understanding intro, and everything they did went only into those processes' `conflict/<file>/local-<instance>` copies. The next restart restored the stale backup, so the week's activity disappeared from the product.
- **Why it persisted.** Nothing merged those copies back, and nothing stopped an unverified process from serving.

**Not causes (verified):**
- Identity changes: `_id` is set once at creation, `email` and `googleId` are unique, and sessions are stored in Mongo.
- Hydration of the current deploy: it restores exactly the live generation.
- PostgreSQL: shadow only, and never read.
- Startup migrations.

## 2. Which user data is recoverable?

**All production history and Mind data in the backup is recoverable.** Every relevant generation assembled completely and parsed: no torn chunk sets, no malformed messages, no duplicates.

| Generation | What it holds |
|---|---|
| Pre-loss baseline (preserved by the instance that caused loss 1) | 359 conversations / 1,618 messages / 128 owners; 133 minds |
| Post-loss stranded copies (`kwkjm`, `dvdw9`) and the current live docs | the 30 conversations / 142 messages and 13 minds users created after the loss |

No conversation ID is claimed by two owners anywhere.

**Not production data, excluded by default:** the three local copies the developer laptop wrote into the mirror. Including them would add 5 laptop-only conversations and cause 198 conflicting supersessions.

## 3. Recommended generation per store

| Store | Recommendation |
|---|---|
| `.aqua-history.json` | **Recovered merge** = baseline ∪ stranded `kwkjm` ∪ stranded `dvdw9` ∪ live (`recovery-output/history.recovered.json`, sha256 `0a48b8c3…34c5d6`) |
| `.aqua-mind.json` | **Recovered merge** of the same four generations under the app's own merge rule (fixed, see §7) (`recovery-output/mind.recovered.json`, sha256 `767fb599…3ef65d`) |
| `.aqua-ledger.json`, `.aqua-cognition.json` | **Keep live.** Global aggregates with no user content; cold-start-safe. |
| `.aqua-ids.json`, `.aqua-reasoning-graph.json` | **Keep live for now.** Per-owner entity indexes; merging needs canonical-ID reconciliation (separate design). Pre-loss generations remain preserved. |
| All other stores | **Keep live.** Never overwritten. |

## 4. Conversations and messages recoverable

**389 conversations, 1,760 messages, 136 owners, 118 intro markers.** Users see 2 conversations and 4 messages today.

| Account | Conversations | Messages | Intro conversations |
|---|---|---|---|
| `69b6c6d87c83e9504c4e0cde` | 0 → 43 | 199 | 1 |
| `69b6c1b8cd3038e700ab58ff` | 0 → 28 | 225 | 1 |

## 5. Mind records recoverable

**141 minds (139 user minds)**, down to 2 today. Totals: 503 beliefs, 17 goals, 65 facts, 124 episodes, 69 files.

| Account | Mind |
|---|---|
| `69b6c6d8…0cde` | 63 beliefs, 2 goals, 14 facts, 5 episodes, 10 files, 92 turns |
| `69b6c1b8…58ff` | 27 beliefs, 3 goals, 11 facts, 7 episodes, 4 files, 122 turns |

**Verified against the real `/understanding/intro/state` route, offline:**

| Account | hasIntro | score | offer |
|---|---|---|---|
| `69b6c6d8…0cde` | true | 60 | false |
| `69b6c1b8…58ff` | true | 52 | false |

## 6. Unresolved conflicts

- **Cross-owner conversation conflicts: none** (0 across all sources).
- **12 superseded Mind items** (11 beliefs, 1 fact) across the 5 owners present both before and after the loss. The post-loss value is newer, and the app's rule keeps it. The older value is preserved in `mind.superseded.private.json`. **Decision for the founder:** accept newer-wins (recommended; this matches what the app does), or review the 12 individually.
- **5 developer-machine conversations.** Excluded; include only by explicit decision.
- **IDs and reasoning graph** not merged (deferred design).
- **Deleted accounts.** Account deletion leaves no trace in these stores, so production `users` must be checked before apply (§9 step 2).

## 7. Code changes that prevent recurrence

Each change is the smallest that closes a demonstrated path. Each is on by default with an `=off` rollback where it changes behaviour.

| Change | File | Closes |
|---|---|---|
| **Store gate**: engine routes return `503 STORE_NOT_VERIFIED` while the mirror is unverified or recovery is required. `/ready` reports `stores:false`. Flag `AQUA_STORE_GATE`. | `aqua/src/core/storeGate.js` (new), `aqua/router.js`, `index.js` | Loss 2 (serving empty stores) |
| **Shrink guard**: a payload under 5% of the last-known remote size (above 64 KB) is refused, preserved as a local-recovery copy, and the file is blocked. Under 50%, the previous generation is preserved (protected) before landing. Flag `AQUA_MIRROR_SHRINK_GUARD`. | `aqua/src/core/mongoMirror.js` | Any path where an empty store replaces a large backup |
| **Unparseable restored store**: the file is blocked instead of mirrored | `aqua/src/core/atomicStore.js` → `mongoMirror.blockMirrorFile` | Silent overwrite after a corrupt load (R-A3) |
| **Pruning**: never deletes protected, local-recovery, largest, larger-than-live, or unknown-size copies | `mongoMirror.prunableCopies` | The pre-loss copies being deleted by three more conflicts (R-A2) |
| **Readers never write the shared mirror**: an unknown-lineage local file is kept on the reader's own disk | `mongoMirror.hydrateFromMongo` | The laptop writing into production (R-A1) |
| **Mind merge**: an item is deleted only when a tombstone exists; `itemTime` includes the episode time fields | `aqua/src/mind/mindStore.js` | **Every two-process merge deleted every episode** (found during recovery) |
| Sizes recorded for every generation (`bytes` on single docs; `knownBytes`) | `mongoMirror.js` | Enables the two guards above |

## 8. Tests that prove the fix

**Full battery: 6,225 passed, 2 failed, 39 skipped, 7 todo.** Both failures are repo-hygiene checks: the production backup folder inside the repository, and pre-existing `before-profile`/`.patch` residue. No functional test failed. Full table in `PHASE_F_VERIFICATION.md`.

**New: `aqua/src/core/tests/mongoMirrorRecoveryGuards.test.js` (12 tests)**
- the 2026-11-16 sequence over all six stores;
- a body-read failure mid-hydration stays unverified;
- shrink refused, shrink preserved, small and normal writes, guard off;
- an unparseable restored store is blocked;
- `blockMirrorFile` ignores local-only files;
- `prunableCopies`;
- the pre-loss copy survives six conflicts;
- a reader writes nothing;
- hydration is idempotent;
- the store gate.

**New: `audit/recovery/tools/tests/recoveryTool.test.mjs` (15 tests)**
- tool import safety;
- BSON and chunk assembly;
- history union, merge, ordering, same-ts retention, owner-mismatch isolation, deleted owner, idempotence;
- Mind episodes, tombstones and sidecar, turnCount and owner isolation;
- **parity with the real `mindStore.mergeForFlush`**;
- end to end (original untouched, deterministic, desktop excluded, no text in reports).

**Existing, still green:**
- `mongoMirrorStartup.test.js`, including "THE INCIDENT" and the control test;
- `mongoMirrorConcurrency.test.js` (CAS, lease, prune cap);
- `mongoMirrorBoundedHydration.test.js`;
- `mongoMirror.test.js`, `atomicStore.test.js`, `durability.test.js`;
- the Mind, memory, understanding and ownership suites.

## 9. Exact steps to apply the recovery to production

**Not performed. Each step needs explicit approval.**

1. **Fresh backup.** `mongodump --collection aqua_kv` (primary). Keep it outside the repository.
2. **Re-generate on the fresh backup.** Run `inventory.mjs` and then `recover.mjs` on it; live writes since 2026-11-24 10:53 are then included, since the fold is idempotent. Run `verify-uus-gate.mjs`. Compare the counts with this report.
3. **Deleted-account check (production read).** List the `_id`s of the platform `users` collection. Remove recovered conversations and minds whose owner no longer exists, by re-running `recover.mjs` with those owners added to `deletedOwners` (a small `--exclude-owners` option needs to be added for this). Record the count.
4. **Ship the prevention code first** (this change set, reviewed and committed). Otherwise an unverified boot during the apply window could strand data again. Before switching Render's health check to `/ready`, **remove `DATABASE_URL`/`AQUA_STORE_PG` from Render**: `/ready` already fails whenever `DATABASE_URL` is set but unreachable.
5. **Suspend the Render service.** Confirm in `aqua_kv` that the lock doc's `ts` is stale or 0, so no writer holds the lease.
6. For `.aqua-history.json`, then `.aqua-mind.json`:
   - read the current live doc;
   - copy it to `conflict/<file>/pre-recovery-<ISO>` with `localRecovery: true` (exempt from pruning);
   - `updateOne({_id: file, gen: <current gen>}, {$set: {json, bytes, chunked:false, parts:0, gen: <new>, updatedAt, writer:'recovery-<ISO>'}})`;
   - verify `matchedCount === 1`.

   An apply script for this is **not** written yet (stopping condition). It should be written, reviewed and dry-run against a local Mongo restored from the fresh backup first.
7. **Resume the service.** The boot log must show `[STORE] Loaded 389 conversations (1760 messages)` (or more if step 2 found newer data) and `[MIND] Loaded 141 cognitive models` (or more). Mirror health must show `verified`, `recoveryRequired=false`.
8. **Verify** `/understanding/intro/state` for both target accounts (`offer=false`) and spot-check one conversation list each.
9. **Rollback**, if needed: suspend, then write the `pre-recovery` copies back with the same CAS procedure.

## 10. Remaining risks

| Risk | Mitigation / status |
|---|---|
| **The root trigger is not fixed:** Render boots whose hydration fails (old whole-collection read until `4ff73255`; network). The bounded hydration (`4ff73255`, deployed) removes the memory cause. A network failure still leaves the instance unverified. | The store gate now refuses to serve instead of serving empty stores; `/ready` lets Render restart it. Configure Render's health check to `/ready` (after unsetting `DATABASE_URL`). |
| The store gate makes the product unavailable (503) while unverified | Deliberate: unavailable beats re-onboarding users on empty stores. `AQUA_STORE_GATE=off` is the rollback. |
| The shrink guard could block a legitimate mass deletion (a store dropping below 5%) | Never expected at production scale. It shows as RECOVERY REQUIRED with the payload preserved. `AQUA_MIRROR_SHRINK_GUARD=off` is the rollback. |
| Stranded local-recovery copies still need a manual merge whenever recovery-required happens | The recovery tool now exists and is idempotent; automating it is a separate decision. |
| Account deletions after 2026-11-14 are invisible to the stores | Apply-time `users` check (§9 step 3) |
| IDs and reasoning graph diverged after the loss (post-loss entity IDs) | Separate reconciliation design; pre-loss copies preserved |
| **The backup and recovery output sit inside the repo working tree** | Excluded via `.git/info/exclude` (local only). The repo-hygiene test flags the folder. **Move the backup and `recovery-output/` out of the repository** to an encrypted, non-synced location. |
| `.aqua-history-trash.json` is not mirrored | Low; unchanged |
| The 12 superseded Mind values and 5 laptop conversations | Founder decision (§6) |
