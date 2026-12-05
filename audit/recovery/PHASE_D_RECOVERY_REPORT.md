# Phase D — Local recovery report

**Date:** 2026-11-24
**Status:** generated and verified locally. **Not applied to production.**

**Tools** (`audit/recovery/tools/`):

| File | Purpose |
|---|---|
| `inventory.mjs` | working copy + inventory |
| `recover.mjs` | merge + validation + manifest |
| `recoveryLib.mjs`, `mergeLib.mjs` | shared library |
| `tests/` | 14 tests |

**Outputs** are in `recovery-output/` (Git-excluded): private user data, not for the repository. A sanitized copy of the manifest is in `audit/recovery/recovery-run-summary.json`.

## 1. Reproduce

```
node audit/recovery/tools/inventory.mjs --original aqua-kv-backup-20261124-105334/aidex/aqua_kv.bson \
  --work recovery-output --public audit/recovery/recovery-source-comparison.json \
  --targets 69b6c6d87c83e9504c4e0cde,69b6c1b8cd3038e700ab58ff
node audit/recovery/tools/recover.mjs --work recovery-output --report audit/recovery/recovery-run-summary.json \
  --targets 69b6c6d87c83e9504c4e0cde,69b6c1b8cd3038e700ab58ff
```

## 2. Safety properties (verified)

| Property | Evidence |
|---|---|
| Original backup unchanged | SHA-256 `c6bfbbb6…bda5818` before and after every run. The tools read only `recovery-output/source/aqua_kv.bson`, a copy whose hash is checked against the original. |
| No production connection possible | The tools import only `node:*`, `bson` and each other. They contain no driver and no app module, and never reference `MONGO_URI`. Enforced by a test that scans every tool file. |
| Repeatable and idempotent | Two consecutive runs produce byte-identical outputs: same SHA-256 for `history.recovered.json` and `mind.recovered.json`. `savedAt` is the newest source time, never the clock. Feeding the output back in as a source changes nothing (test). |
| Provenance | `provenance.private.json` lists every conversation ID and every Mind owner with its contributing source IDs. The envelope's `__aqua.recoveredFrom` lists the four sources. |
| User IDs preserved | Every conversation keeps its ID and `meta.userId`; every Mind keeps its owner key. There are 0 cross-owner merges (enforced in code and validated after the merge). |
| No user data in reports | The reports carry counts, IDs, hosts, timestamps and hashes only. A test asserts that no message text reaches the public comparison or the terminal. |
| Schema validity | Each output parses. Every conversation is `{messages[], meta{}}` with string roles and non-decreasing `ts`. Every Mind has `facts` and `beliefs` objects, and `ownerId` matches its key. The envelope (`__aqua.schema = 1`) is what `conversationStore` and `mindStore` load. |
| Nothing lost | **Validated after every run:** every message of every chosen source is in the output, and every Mind owner and every bag item key is in the output unless a tombstone covers it. There are none. |

## 3. Sources used (fold order)

| # | Source | State as of (UTC) | SHA-256 (body) |
|---|---|---|---|
| H1 | `conflict/.aqua-history.json/1794644118559006` (pre-loss baseline) | 2026-11-14 08:15 | `30bac949…` |
| H2 | `conflict/.aqua-history.json/local-srv-…-kwkjm:83:…` (stranded) | 2026-11-22 06:22 | `a5a1bf9f…` |
| H3 | `conflict/.aqua-history.json/local-srv-…-dvdw9:64:…` (stranded) | 2026-11-23 17:39 | `aa576e97…` |
| H4 | `.aqua-history.json` (live) | 2026-11-23 23:09 | `f7484055…` |
| M1 | `conflict/.aqua-mind.json/1794750458653010` (pre-loss baseline) | 2026-11-15 13:47 | `c1180316…` |
| M2 | `conflict/.aqua-mind.json/local-srv-…-kwkjm:83:…` (stranded) | 2026-11-22 06:22 | `c6381546…` |
| M3 | `conflict/.aqua-mind.json/local-srv-…-dvdw9:64:…` (stranded) | 2026-11-23 17:39 | `eb6193fa…` |
| M4 | `.aqua-mind.json` (live) | 2026-11-23 23:09 | `4b957f12…` |

Excluded by default: the three developer-machine copies (Phase B §3.5).

## 4. Before and after

### History

| | Conversations | Messages | Owners | Intro-marked |
|---|---|---|---|---|
| Live today (what users see) | 2 | 4 | 2 | 2 |
| H1 baseline | 359 | 1,618 | 128 | 108 |
| H2 + H3 + H4 (post-loss) | 25 + 3 + 2 | 112 + 26 + 4 | — | 7 + 1 + 2 |
| **Recovered** | **389** | **1,760** | **136** | **118** |

All four sources are disjoint, so 0 conversations needed a message-level merge, and 0 meta differences, duplicate collapses, owner conflicts or deleted-owner drops occurred. The newest message is 2026-11-23 23:09 and the oldest 2026-07-17.

### Mind

| | Minds | Beliefs | Goals | Facts | Episodes | Files |
|---|---|---|---|---|---|---|
| Live today | 2 | 3 | 0 | 0 | — | — |
| M1 baseline | 133 | 476 | 13 | 52 | — | — |
| **Recovered** | **141** (139 `user:`) | **503** | **17** | **65** | **124** | **69** |

- 5 owners had both a baseline Mind and a post-loss Mind. Each was merged; `turnCount` was **summed** in all 5 cases, because every post-loss Mind was created after its baseline snapshot.
- **12 items superseded** (11 beliefs, 1 fact): the same key held an older baseline value and a newer post-loss value. Under the app's newer-wins rule the newer value is in the Mind. The older value is kept in `mind.superseded.private.json` with owner, key, source and time.
- 0 tombstones exist in any source, so nothing was deleted by rule.

### Target accounts

| Account | History (conv / msg / intro) | Mind |
|---|---|---|
| `69b6c6d8…0cde` | live 0 / 0 / 0 → **43 / 199 / 1** | absent → **63 beliefs, 2 goals, 14 facts, 5 episodes, 10 files, 92 turns**; created 2026-07-28 |
| `69b6c1b8…58ff` | live 0 / 0 / 0 → **28 / 225 / 1** | absent → **27 beliefs, 3 goals, 11 facts, 7 episodes, 4 files, 122 turns**; created 2026-07-21 |

With these stores loaded, `GET /understanding/intro/state` returns `hasIntro=true` for both accounts. Each owns a conversation marked `understanding_intro`, and the gate's derivation is unchanged.

## 5. A defect found while building this (fixed)

The first run produced **0 episodes** for both target accounts. Root cause, in the application itself (`aqua/src/mind/mindStore.js`, `mergeConcurrent`):
- an item counted as deleted when `itemTime(item) <= (tombstone ?? 0)`;
- episodes carry only `startedAt`/`lastActivityAt`, so their `itemTime` was 0;
- `0 <= 0` is true, so **every two-way Mind merge deleted every episode on both sides.**

The app runs this merge when two processes change the same owner (server + worker, partition bindings).

The fix, applied identically in the tool and the app (Phase E):
- an item is deleted only when a tombstone exists;
- `itemTime` includes the episode time fields.

A recovery-time invariant ("every item key survives unless a tombstone covers it") now guards against this class of loss. A parity test pins the tool to the real implementation.

## 6. Output artifacts (`recovery-output/`)

| File | Bytes | SHA-256 |
|---|---|---|
| `history.recovered.json` | 1,582,522 | `0a48b8c3a2ddf7ad6595ab2ae0aeb8f2844b56889a68de909effcc257534c5d6` |
| `mind.recovered.json` | 793,872 | `767fb599fcb3423878e3e73396c5ee51e9293ce9c1d8e6193f67f566213ef65d` |
| `mind.superseded.private.json` | 23,322 | `a353ce16a3ca8c549001d89111389cd0cbb9e5f3896054b7e9e2ff4e5611c19c` |
| `provenance.private.json` | 53,199 | `feb89bef3df163d7b66b62a20dff49fd22d1006b34ee6983073a7494e5d3a433` |
| `recovery-manifest.json` | — | counts, sources, checksums |
| `inventory.private.json` | — | per-conversation index (IDs and counts, no text) |
| `source/aqua_kv.bson` | 172,121,437 | `c6bfbbb6b673fcd562074abf701ca74eb3c9f7bcc05409a3ebe99b170bda5818` (= original) |
| `variant-with-developer-machine/` | — | the alternative with the laptop copies, for comparison only |

Both store files are single documents of about 1.6 MB and 0.8 MB, well under the mirror's 10 MB chunk threshold.

## 7. Developer-machine variant (not recommended)

With `--include-developer-machine` the result is 394 conversations and 1,776 messages:
- **+5 conversations and +16 messages**, all created at this laptop's own boot times by one non-target owner;
- +1 belief and +1 goal;
- **198 supersessions**, because the laptop's copies disagree with production on many items.

Recommendation: leave these out. If the founder wants the five laptop conversations, add them as a separate, reviewed step.

## 8. Not recovered (by design; Phase C §4)

| Store | Reason |
|---|---|
| Ledger, cognition | Global aggregates; no user content |
| IDs, reasoning graph | Per-owner entity indexes. Deferred until canonical-ID reconciliation is designed. Their pre-loss generations are preserved in Mongo and in the backup. |
| Every other store | Never overwritten |
