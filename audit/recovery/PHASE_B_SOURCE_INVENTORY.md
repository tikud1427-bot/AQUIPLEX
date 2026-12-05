# Phase B — Recovery source inventory

**Date:** 2026-11-24
**Tool:** `audit/recovery/tools/inventory.mjs` (library `recoveryLib.mjs`).
**Machine-readable output:** `audit/recovery/recovery-source-comparison.json` (counts, hashes, roles; no user content).
**Private index:** conversation IDs, owner IDs and per-conversation counts only, no text. Written to `recovery-output/inventory.private.json`, which is Git-excluded.

## 1. Method and safety

- **Input.** The original `aqua-kv-backup-20261124-105334/aidex/aqua_kv.bson` was copied once to `recovery-output/source/aqua_kv.bson`. The copy's SHA-256 is verified equal to the original's before anything is read. Only the copy is parsed.
  - SHA-256: `c6bfbbb6b673fcd562074abf701ca74eb3c9f7bcc05409a3ebe99b170bda5818`
  - Documents: 139
- **Parsing.** The tool parses BSON with the `bson` codec only. It has no database driver, no mongoose and no application module, so no code path can reach MongoDB. A test asserts this.
- **Assembly.** Every generation is reassembled:
  - live docs;
  - CAS-preserved generations (parts kept under the live name);
  - local-recovery copies (parts under their own ID);
  - complete orphaned chunk generations.
- **Integrity checks per source:** chunk completeness (count, contiguous indices, string bodies), JSON parse, and envelope schema.
- **Git protection.** The backup folder had been **untracked but not ignored** in the repo. `aqua-kv-backup-*/`, `recovery-output/` and `forensic-census-result.json` were added to `.git/info/exclude`, a local-only file that is never committed.

## 2. All history and Mind generations

Every source assembled completely and parsed. There are no torn chunk sets, no malformed messages, and no duplicate messages within any conversation.

### History (`.aqua-history.json`)

| Source | Host | State as of (UTC) | Conversations | Messages | Owners | Intro-marked | Role |
|---|---|---|---|---|---|---|---|
| `conflict/…/1794644118559006` | Render `…7fcd58fb75-ncrlt` (preserved at 2026-11-16 09:24:00) | 2026-11-14 08:15 | **359** | **1,618** | **128** | 108 | **pre-loss baseline** |
| `conflict/…/local-srv-…-kwkjm:83:…` | Render `…77cc4db754-kwkjm` | 2026-11-22 06:22 | 25 | 112 | 8 | 7 | **stranded production writes** |
| `conflict/…/local-srv-…-dvdw9:64:…` | Render `…77cc4db754-dvdw9` | 2026-11-23 17:39 | 3 | 26 | 2 | 1 | **stranded production writes** |
| `.aqua-history.json` (live) | Render `…565c9bfc9b-8bcbl` | 2026-11-23 23:09 | 2 | 4 | 2 | 2 | **current live** |
| `conflict/…/local-DESKTOP-…:6404` | developer laptop | 2026-11-14 07:55 | 351 | 1,605 | 122 | 102 | developer machine (excluded) |
| `conflict/…/local-DESKTOP-…:14496` | developer laptop | 2026-11-15 11:49 | 359 | 1,620 | 127 | 107 | developer machine (excluded) |
| `conflict/…/local-DESKTOP-…:16716` | developer laptop | 2026-11-23 17:18 | 362 | 1,628 | 128 | 108 | developer machine (excluded) |

### Mind (`.aqua-mind.json`)

| Source | State as of | Minds (user) | Beliefs | Goals | Facts | `deletedOwners` | Role |
|---|---|---|---|---|---|---|---|
| `conflict/…/1794750458653010` (preserved 2026-11-16 09:23:56) | 2026-11-15 13:47 | **133 (131)** | 476 | 13 | 52 | 0 | **pre-loss baseline** |
| local `…kwkjm` | 2026-11-22 06:22 | 9 (9) | 26 | 4 | 12 | 0 | **stranded production writes** |
| local `…dvdw9` | 2026-11-23 17:39 | 2 (2) | 9 | 0 | 2 | 0 | **stranded production writes** |
| live | 2026-11-23 23:09 | 2 (2) | 3 | 0 | 0 | 0 | **current live** |
| desktop ×3 | 11-14, 11-15, 11-23 | 127–133 | 470–477 | 12–14 | 51–52 | 0 | developer machine (excluded) |

### Target accounts

| Source | `69b6c6d8…0cde` | `69b6c1b8…58ff` |
|---|---|---|
| History baseline | 28 conv / 143 msg / intro 0 | 26 conv / 195 msg / intro 0 |
| History stranded `kwkjm` | 15 conv / 56 msg / **intro 1** | 2 conv / 30 msg / **intro 1** |
| History stranded `dvdw9`, live | 0 | 0 |
| Mind baseline | 57 beliefs, 0 goals, 10 facts, 2 episodes, 9 files, 64 turns; created 2026-07-28 | 27 beliefs, 2 goals, 7 facts, 5 episodes, 4 files, 107 turns; created 2026-07-21 |
| Mind stranded `kwkjm` | 11 beliefs, 2 goals, 5 facts, 3 episodes, 1 file, 28 turns; **created 2026-11-16 15:30** | 4 beliefs, 1 goal, 4 facts, 2 episodes, 0 files, 15 turns; **created 2026-11-18 15:13** |
| Mind `dvdw9`, live | absent | absent |

## 3. Cross-source findings

1. **The post-loss sources are disjoint from the baseline and from each other.**
   - The stranded and live sources share **0** conversation IDs with the baseline, and 0 with each other.
   - Every post-loss conversation is new: 25 + 3 + 2 = **30 conversations, 142 messages**, across 12 owners. 4 of those owners also have baseline data.
2. **No conversation ID is claimed by two owners in any pair of sources** (0 conflicts across all 7 history sources).
3. **The post-loss Minds were created after the loss** (`createdAt` 11-16 15:30 and 11-18 15:13, both later than the loss at 11-16 09:24). They started empty. A baseline item missing from them is therefore *not* a deletion, and their `turnCount` counts disjoint turns.
4. **Neither target account had an intro marker before the loss.** Both did the intro after it, in the `kwkjm` process. The recovered history keeps those markers, so the UUS gate will answer `hasIntro=true` for both.
5. **The developer-machine copies are a production hydration plus local activity.**
   - The 11-23 desktop copy equals the baseline for all 359 conversations and adds 3 conversations. All 3 belong to one non-target owner, and their creation times (11-15 11:50, 11-16 05:03, 11-16 14:16 UTC) match laptop boots.
   - The 11-14 and 11-15 copies add one similar local conversation each.
   - The 11-14 copy lacks 9 baseline conversations and is 2 messages behind on 1.
   - **None of these is production data.** They are excluded and reported for an explicit decision (§4).
6. **No source carries `deletedOwners`.** Account deletions after 2026-11-14 would leave no trace in these stores: the platform deletes the `User` document. Any production apply must first check every recovered owner against `users` (Phase C §5).
7. **Related stores.**

   | Store | Preserved pre-loss generation | Recovery need |
   |---|---|---|
   | ledger | 11-14 08:15 | none (global aggregates) |
   | cognition | 11-15 13:47 | none (global aggregates) |
   | ids | 11-14 08:15 | per-owner entity indexes; optional, deferred |
   | reasoning graph | 11-14 08:15, 6 parts, 14.4 MB | per-owner entity indexes; optional, deferred |

   Evidence, reflection, projects, uko, index and the others were never overwritten. Their live docs are pre-loss generations.

## 4. Candidates

| Store | Use | Exclude (reported) |
|---|---|---|
| History | baseline + stranded `kwkjm` + stranded `dvdw9` + live | desktop ×3: the founder decides whether to add the 3–5 laptop-only conversations |
| Mind | baseline + stranded `kwkjm` + stranded `dvdw9` + live | desktop ×3 |

The reason for each source's role is in `recovery-source-comparison.json` → `candidates`.
