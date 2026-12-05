# Phase C — Recovery design

**Date:** 2026-11-24
**Status:** design. The Phase D implementation follows it exactly. Nothing here touches production.

## 1. Principles

1. **Sources are immutable.** Recovery reads the verified working copy of the `mongodump` and writes only to `recovery-output/`.
2. **Deterministic and idempotent.** The same input produces byte-identical output:
   - no wall-clock values in the output; `savedAt` is the newest source time;
   - stable ordering;
   - re-running over an output that already contains a source changes nothing.
3. **Absence is not deletion.** Every post-loss source started from an empty store (Phase B §3.3). A deletion is honoured only where the data records one:
   - Mind item tombstones;
   - Mind `deletedOwners`;
   - the production `users` check at apply time.
4. **Never across owners.** History merges only conversations with the same ID and the same `meta.userId`. Mind merges only copies under the same owner key. An owner mismatch is never resolved by the tool; it is reported.
5. **Provenance for everything.** Each recovered conversation and Mind records the source IDs it came from, in the manifest (private). Each superseded Mind item is kept in a private sidecar, never discarded.
6. **Sources:** pre-loss baseline, stranded Render `kwkjm`, stranded Render `dvdw9`, current live. Each is folded in **chronological order of the state it represents**. Developer-machine copies are excluded by default (Phase B §3.5).

## 2. History (`.aqua-history.json`)

Envelope: `{ __aqua: { schema: 1, savedAt }, data: { <conversationId>: { messages, meta } } }`. This is the shape `conversationStore.loadFromDisk` reads. Legacy array-shaped conversations are normalised to `{ messages, meta: {} }`.

| Case | Rule |
|---|---|
| ID in one source | Copied verbatim (deep clone). |
| ID in several sources, same owner (or one side unowned) | **Messages:** union by stable key (`mid` if present, else role + ts + sha256(content)). Exact duplicates are dropped, never two different messages. Order by `ts` ascending; ties keep source order, then original index. **Meta:** `userId` must agree; `createdAt` = min; `updatedAt` = max; `kind='understanding_intro'` if any source has it; `introCompletedAt` = earliest present; `title` = earliest source that has one; `pinned`/`archived` = from the copy with the newest `meta.updatedAt`; any other field = first source that has it. Every differing meta value is counted in the manifest. |
| ID in several sources, **different non-null owners** | Not merged. The output keeps the **earliest** source's version, the one the ID was first issued with. The other version is written to `recovery-output/unresolved/` and listed as an unresolved conflict. Phase B found 0 such cases. |
| Owner listed in any source's `deletedOwners` (as `user:<id>`) at time T | Drop that owner's conversations whose `updatedAt ≤ T`. Phase B found 0. |
| Message trimming | None. Recovery never trims; the store's 5000-per-conversation safety valve is not reached (max observed is far below). |

Order of keys in `data`: baseline order first, then new IDs in fold order. That order is deterministic.

**Expected result:** 359 + 30 = **389 conversations, 1,618 + 142 = 1,760 messages**. The target accounts get 28 + 15 = 43 and 26 + 2 = 28 conversations, each with an intro marker.

## 3. Mind (`.aqua-mind.json`)

Envelope as `mindStore` writes it: `{ __aqua: { schema: 1, savedAt, deletedOwners? }, data: { <ownerId>: Mind } }`.

### 3.1 Per owner key

1. Collect the owner's copies from the sources in chronological order.
2. Union `deletedOwners` across envelopes (max time per owner). Drop any copy with `tsOf(copy) ≤ deletedAt`. This is the app's own rule from `mergeForFlush`.
3. **Fold:** `acc = clone(first)`; for each later copy `next`: `ours = clone(next)`, then `mergeConcurrent(ours, acc)`, then `acc = ours`.
   - `mergeConcurrent` is an exact port of `mindStore.mergeConcurrent`, the rule the app applies when two processes changed the same owner:
     - tombstones are unioned first (newest time wins);
     - in each bag (facts, beliefs, goals, episodes, files) an item survives only if it changed after its tombstone;
     - per key, the strictly newer item wins, and a tie keeps the later snapshot's;
     - graph nodes and edges are unioned, and an existing node wins;
     - `appliedTurns` are unioned and capped at 400;
     - `updatedAt` = max.
   - A parity test runs the real `mindStore.mergeForFlush` (in an isolated process with the mirror disabled and a temp data dir) against the port on fixtures, and asserts identical bags, tombstones and graph.
4. Recovery-specific rules, applied after each fold step, each because the app's two-process rule assumes two copies of the **same** history, which these are not:

   | Field | Rule | Why |
   |---|---|---|
   | `turnCount` | **Sum** when the later copy was created after the earlier copy's snapshot time (disjoint turn sets, as with every post-loss Mind); otherwise max (the app's rule) | max would undercount: 64 old + 28 new turns is 92, not 64 |
   | `createdAt` | min | the account's Mind began at the earliest copy |
   | `timeline`, `reflections` | union, deduplicated by content hash, sorted by `ts`, capped to `CAPS.TIMELINE` (300) / `CAPS.REFLECTIONS` (40), newest kept | the app's own caps; neither copy may erase the other's history |
   | `adoptedInto`, `adoptedAt`, `_identityMigrated` | kept if any copy has them | adoption and migration are one-way |
   | `state`, `predictions`, `version`, anything else | from the latest copy (the "ours" side) | ephemeral or rebuilt |

5. **Superseded items are never lost.** When a per-key merge keeps one item over a differing other (newer wins), the losing item goes to `recovery-output/mind.superseded.private.json` with owner, bag, key, source ID and times. Winners are not altered.

### 3.2 What is not unioned blindly

- Tombstoned items stay deleted.
- Beliefs keep one value per key, the newer one. The older value goes to the sidecar, not into the belief.
- No item ever moves between owners. `conv:` minds keep their `adoptedInto`, and recovery does **not** re-run adoption.

### 3.3 Expected result

The 133 baseline minds plus the post-loss minds of the same 12 owners make **≈ 138 minds**. The exact count comes from Phase D.

| Account | Result |
|---|---|
| `69b6c6d8…0cde` | 57 + 11 beliefs where keys differ, 2 goals, 10 + 5 facts where keys differ, 92 turns |
| `69b6c1b8…58ff` | ≈ 27 + 4 beliefs, 3 goals, ≈ 11 facts, 122 turns |

## 4. Related stores

| Store | Decision | Reason |
|---|---|---|
| `.aqua-ledger.json`, `.aqua-cognition.json` | **Not recovered** | Global routing and strategy aggregates (counters and EWMAs), no user content. Every read is sample-gated, so the post-loss values are cold-start-correct. |
| `.aqua-ids.json`, `.aqua-reasoning-graph.json` | **Not recovered in this step; reported** | Per-owner derived entity indexes. The UUS "projects" section reads the graph. Post-loss writes created fresh entity IDs, so merging needs canonical-ID reconciliation, a separate design. The pre-loss generations are preserved (`conflict/…/1794644119849008`, `conflict/…/1794644120459009`) and in the backup. |
| Evidence, reflection, projects, vectors, uko, pic, index, attachments, fileindex, brain | **Nothing to recover** | Never overwritten; their live docs descend from pre-loss generations. |

None of these is a precondition for restoring history and Mind. The app reads each store independently and fails open on missing entities.

## 5. Production apply (designed, NOT performed; requires explicit approval)

1. Fresh `mongodump --collection aqua_kv` (primary). Re-run `inventory.mjs` and `recover.mjs` on it, so live writes since this backup are included. The fold is idempotent.
2. **Owner check (read-only):** list the `_id`s of `users`. Drop recovered conversations and minds whose owner no longer exists, because they belong to deleted accounts. Also keep `conv:` minds whose `adoptedInto` user is gone out.
3. Suspend the Render service. Confirm the lock doc's `ts` is stale or 0, so no writer holds the lease.
4. For `.aqua-history.json` and `.aqua-mind.json`, in this order:
   - copy the current live doc to `conflict/<file>/pre-recovery-<ISO>` with `localRecovery: true` (exempt from pruning);
   - write the recovered JSON with a CAS on the current `gen`, a new `gen`, and `writer: 'recovery-<ISO>'`.

   Both are single documents (sizes in the Phase D manifest; well under 10 MB).
5. Resume the service. The boot log must show `[STORE] Loaded 389 conversations (1760 messages)` (or more, if step 1 found newer writes) and the expected Mind count.
6. `GET /understanding/intro/state` as each target account must return `hasIntro=true`, `offer=false`.
7. Rollback: write the `pre-recovery` copy back with the same CAS procedure.

An apply tool is **not** built in this mission (stopping condition).
