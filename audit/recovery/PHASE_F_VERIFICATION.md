# Phase F — Verification

**Date:** 2026-11-24

**Environment:**
- Windows, Node 24.
- Every run used `MONGO_URI=` (blank).
- The aqua runner (`scripts/run-tests.mjs`) also sandboxes `AQUA_DATA_DIR`, blanks `DATABASE_URL` and sets `AQUA_DISABLE_MONGO_MIRROR=1`.
- **No production connection** was made by any test or tool.
- The original backup hash `c6bfbbb6…` was unchanged after all runs.

## 1. Results

| Suite | Pass | Fail | Notes |
|---|---|---|---|
| `aqua/eval/tests` | 560 | 0 | |
| `aqua/src/account/tests` | 17 | 0 | account purge / ownership |
| `aqua/src/artifacts/tests` | 88 | 0 | |
| `aqua/src/brain/tests` | 1,263 | 0 | |
| `aqua/src/cognition/tests` | 59 | 0 | |
| `aqua/src/connect/tests` | 425 | 0 | |
| `aqua/src/core/tests` | 1,114 | 1 | the 1 failure is repo hygiene (below). Includes all `mongoMirror*`, `atomicStore`, `durability`, flag registry and parity tests, and the **new** `mongoMirrorRecoveryGuards` (12/12). |
| `aqua/src/embeddings/tests` | 32 | 0 | |
| `aqua/src/files/tests` | 171 | 0 | |
| `aqua/src/identity/tests` | 45 | 0 | |
| `aqua/src/intelligence/tests` | 25 | 0 | |
| `aqua/src/memory/tests` | 523 | 0 | conversation store, ownership, forget/correct |
| `aqua/src/mind/tests` | 194 | 0 | Mind store and merge |
| `aqua/src/orchestrator/tests` | 42 | 0 | |
| `aqua/src/pic/tests` | 158 | 0 | |
| `aqua/src/project/tests` | 185 | 0 | |
| `aqua/src/providers/tests` | 199 | 0 | |
| `aqua/src/reasoning/tests` | 88 | 0 | |
| `aqua/src/routes/tests` | 385 | 0 | includes the conversation-recovery e2e and the API surface (the router now has the store gate) |
| `aqua/src/search/tests` | 63 | 0 | |
| `aqua/src/understanding/tests` | 146 | 0 | UUS intro gate |
| `aqua/src/upload/tests` | 101 | 0 | |
| Platform `tests/` (`npm run test:platform`) | 327 | 1 | the 1 failure is repo hygiene (below); covers `index.js` (`/ready`) |
| **Recovery tools** `audit/recovery/tools/tests` | 15 | 0 | new |
| **Total** | **6,225** | **2** | 39 skipped (live-database suites without a disposable DB), 7 todo (documented limitations) |

## 2. The two failures (environmental, not regressions)

1. `aqua/src/core/tests/repoHygiene.test.js`, "nothing is named *backup*". It flags two things:
   - **`aqua-kv-backup-20261124-105334`**, the production backup sitting in the repository root. The test is right: it should not be there.
   - two pre-existing `aqua/eval/out/*before-profile*` files, a known failure from earlier sessions.
2. `tests/platform/repoHygiene.test.js`, "build residue". It flags three pre-existing root `.patch` files, also a known failure.

Both disappear once the backup is moved out of the repository and the old residue is cleaned up. This mission did neither, because both are the founder's files.

## 3. Coverage of the required properties

| # | Property | Proved by |
|---|---|---|
| 1 | Failed hydration cannot authorize writes | `mongoMirrorStartup`: "Mongo unreachable at boot", "THE INCIDENT"; `mongoMirrorRecoveryGuards`: "THE 2026-11-16 SEQUENCE" (all six stores) |
| 2 | Partial hydration cannot authorize writes | `mongoMirrorStartup`: "interrupted initialization"; guards: "a read failure part-way through hydration" |
| 3 | Empty local state cannot replace non-empty remote | guards: shrink refused / preserved / normal / off |
| 4 | A read failure is not an empty collection | `mongoMirrorStartup`: "hydration that errors after connecting"; guards: "body read fails" |
| 5 | Missing chunk parts are never complete | `mongoMirrorStartup`: "torn remote chunk set"; `mongoMirrorBoundedHydration`; tool: `assembleSources` (count mismatch, gaps) |
| 6 | Conflict preservation precedes the destructive write | `mongoMirrorConcurrency`: "CAS: … PRESERVES the foreign version, then lands"; guards: shrink-preserve |
| 7 | Concurrent writers cannot overwrite a newer generation | `mongoMirrorConcurrency`: CAS and LEASE tests |
| 8 | Failed sync blocks unsafe writes | `mongoMirrorStartup` (recovery required); guards: unparseable restored store blocked |
| 9 | Startup cannot expose an unverified store | guards: store gate (`/chat` and `/understanding/intro/state` return 503; health stays open) |
| 10 | Recovery and sync are idempotent | guards: hydration twice; tool: history idempotence, end-to-end byte-identical; real data: two runs with the same hashes |
| 11 | Pruning cannot remove the only copy | guards: `prunableCopies`; "pre-loss copy survives six conflicts"; `mongoMirrorStartup`: local copies exempt |
| 12 | Ownership isolated across stores | tool: owner-mismatch never merged, Mind owners never mix; `recover.mjs` post-merge validation; account and memory ownership suites |
| — | Mind merge semantics equal the app's | tool: **parity with the real `mindStore.mergeForFlush`**, run in an isolated process |
| — | Recovered stores satisfy the real UUS gate | `tools/verify-uus-gate.mjs` (offline): both target accounts `hasIntro=true`, `offer=false` |

## 4. Untested

- **No end-to-end run against a real MongoDB.** The new guards are tested against the in-memory fake used by the existing mirror suites. `mongoMirrorHydration.mongo.live.test.js` exists but needs `MIRROR_DISPOSABLE_MONGO_URI` (Docker `aqua-test-mongo`), which was not started this session.
- **Render behaviour** with the store gate plus the `/ready` health check (restart on unverified) is reasoned about, not exercised.
- **The production apply procedure** (Final report §9) is designed but has no script yet, so nothing has been dry-run.
- **The deleted-account filter** needs a production `users` read and is not done.
- **The 512 MB Node 22 memory profile** is unchanged by these edits (no new whole-collection reads), but was not re-measured.

## 5. Files changed

**Modified (uncommitted):**

| File | Change |
|---|---|
| `aqua/src/core/mongoMirror.js` | shrink guard, `knownBytes`/`bytes`, `prunableCopies`, reader no-write, `blockMirrorFile`, status fields |
| `aqua/src/core/atomicStore.js` | a parse failure blocks the mirror file |
| `aqua/src/mind/mindStore.js` | tombstone-only deletion; episode `itemTime` |
| `aqua/router.js` | store gate |
| `index.js` | `/ready` `stores` check |
| `aqua/src/core/flags.js` | `AQUA_STORE_GATE`, `AQUA_MIRROR_SHRINK_GUARD`, `AQUA_MIRROR_SHRINK_FLOOR_BYTES` |
| `aqua/src/core/tests/flagRegistry.test.js`, `flagReadSiteParity.test.js` | registry counts and probes |

**Added:**
- `aqua/src/core/storeGate.js`
- `aqua/src/core/tests/mongoMirrorRecoveryGuards.test.js`
- `audit/recovery/`: reports, tools, tests

**Local only, never committed:**
- `.git/info/exclude` entries for the backup, `recovery-output/` and the census output.
- Private recovery data lives only in `recovery-output/`.

**Left untouched:** `atomicStore.js.txt`, `mindStore.js.txt`, `mongoMirror.js.txt` at the repo root. These are copies made outside this session.

## 6. Is the recovery safe to apply?

**The data is ready; production is not yet ready for it.** The recovered history and Mind are complete, validated, deterministic, traceable, and accepted by the real UUS gate. Before any production write:
1. Review and ship the prevention changes.
2. Unset `DATABASE_URL`/`AQUA_STORE_PG` on Render.
3. Take a fresh backup and re-run the tools on it.
4. Run the deleted-account check.
5. Write the apply script and dry-run it against a local Mongo restore.

The steps are in Final report §9.
