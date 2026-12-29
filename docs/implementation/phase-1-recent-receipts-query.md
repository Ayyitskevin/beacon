# Recent Receipts: one Workspace-scoped, bounded, cross-kind Query

BLUEPRINT:171 gives Briefing "recent receipts". Until this slice the only Receipt Query was
Project-scoped, so the desktop fanned out over `projects` and chose which Projects to open, in what
order, how many rows to hold, and how to merge them. AGENTS.md:173 is explicit that a UI app does
not join module tables, rebuild domain objects, or encode domain policy; that fan-out did all three.
This module owns the join, the order, the bound, and the per-kind vocabulary.

The panel reads this Query and nothing else. The Project-scoped `preflight_receipts` path is
**retired end to end** — service method, transport command/result/client helper, Tauri command,
capability entry, generated permission file, `build.rs` command list, the TypeScript adapter and its
validator, and the tests of each. Nothing else read it: the only production consumer was Briefing's
fan-out, and every other reference was a test of the path itself.

The panel adds nothing to the reading. No sort (the daemon defines the order and the adapter refuses
a page that is not in it), no cap of its own beyond the five rows it draws, and no count it computed
— every number it shows is a number the page carries.

## What the window counts

The daemon selects Runs for the signed-in Workspace before it partitions the result. It orders
them by start time and Run ID, both descending. `runWindowApplied` is the requested limit clamped
to 1–200. A limit of 50 can cover just three Runs.

| Selected record | Contribution to the page |
| --- | --- |
| Preflight or declared checks with a consistent Receipt | One entry in `receipts` |
| Run recorded as open | One in `runsInFlightInWindow` |
| Run that ended unconfirmed without a Receipt | One in `runsUnconfirmedInWindow` |
| Terminal software dispatch with verified records | One in `runsVerifiedExcludedInWindow` |

The page includes all three counts even when zero. The number of receipt rows plus these counts
equals the number of selected Runs. A single extra row only sets `moreRunsExist`. Both adapters
reject a missing count, totals above the limit and a short window claiming an older Run.

Ship the supervisor and desktop together. This pre-alpha reading requires a matching pair.
The desktop can reconnect to a supervisor left running by an earlier build. The old reader
rejects the extra field and the new reader rejects a missing field, even for an empty window.
Briefing then clears the reading. Refreshing or reopening the window alone cannot fix a
version mismatch. Once active work has finished, restart the supervisor and desktop from the
same build and refresh Briefing. The stored Receipts need no conversion.

Briefing asks for 50 Runs and shows up to five check rows at a time. Older Receipts and Newer
Receipts move through that same reading in the order returned. Neither button reads the Workspace
again. The range counts check Receipts only. A sixth check row contributes to the Receipt total
and never to the verified exclusion count. An exclusion-only window has no check rows to display.
Only an empty history earns “No Receipts yet.”

A new reading starts at the newest rows. Run labels use the full ID if a prefix is shared anywhere
in the reading, including on another page. Reaching the last Receipt says nothing about outcomes
of older Runs outside the window.

Recorded open describes a stored state. This read neither observes process liveness nor reconciles
leases. Resume Work needs every unresolved Run, including any outside the window.

## What the daemon verifies

The daemon reads the window and its supporting evidence in one transaction. The check owners
decode the selected Receipt bodies and compare the typed results with the stored Run, Project,
version and times. A preflight reports admissibility. A completed v1 execution Receipt can include
a command that never started. Only a completed v2 Receipt establishes that every check ran
([ADR 0031](../adr/0031-execution-receipt-v2.md)). Individual results tell you which checks passed.

The dispatch owner checks the actual terminal Event, Receipt and Run together using the same
version 3 and 4 replay rules as startup. Selected dispatch Run and Project keys must match the
lowercase hyphenated UUIDs the writer stores. This keeps the evidence lookup on the exact
keys the window selected. The owner checks the Project, stored timestamps and whether
there is exactly one matching terminal Event. Open and unconfirmed dispatches require the
corresponding receiptless state and no terminal Event. An inconsistent selected record makes the
reading unavailable. Briefing clears any stale page and offers a refresh.

Both an application and a refusal add one verified exclusion. The count tells the operator that
the record was verified and omitted. It says nothing about the outcome. Only the two check
outcome kinds appear in the response. No dispatch details, body bytes or command cross this
interface.

## The index, and what "no migration" means here

Migration `0020_recent_receipts_index.sql` adds one index:

```sql
CREATE INDEX runs_workspace_started ON runs (workspace_id, started_at_ms DESC, id DESC);
```

It is required. The shipped `runs_project_started(workspace_id, project_id, started_at_ms DESC)`
puts `project_id` between the Workspace and the order key, so SQLite satisfies the `WHERE` from it and
must still sort every matching Run before `LIMIT` helps (`USE TEMP B-TREE FOR ORDER BY`). A Query
whose cost grows with the Workspace is not bounded; it merely returns a bounded answer.

What is **not** required is a migration in the sense this repository usually means one: no table is
renamed, no row copied, no trigger dropped, and no Receipt byte rewritten. `runs`/`receipts` columns,
versions and triggers are untouched, so nothing conflicts with #33.

`the_reading_walks_the_workspace_index_and_sorts_nothing` asserts the plan names the index and
contains no `TEMP B-TREE`; it fails if the index is dropped or the `ORDER BY` drifts. No row
assertion can see that difference.

## Cost of verification

The reader steps the Run iterator at most `window + 1` times and retains compact metadata for
selected dispatches. With no such Runs it skips the Event lookup. Otherwise it checks matching
terminal Events for the selected IDs in one pass in the same Workspace. The current schema has no
index on the Run ID inside the Event JSON. The amount of history scanned can therefore grow even
though the returned page is bounded. Receipt and preparation checks use their existing keys.
No migration or background operation accompanies this change.

## Ordering

`runs.started_at_ms DESC, runs.id DESC` — unchanged from the Project-scoped Query and total within a
Workspace, because `(workspace_id, id)` is the primary key. **The UUID tie-break is not causal:**
with pin-at-open landed, an execution Run and its pinned preflight can open in the same millisecond,
so no copy may imply sequence within a tie, and a TypeScript order validator must compare canonical
lowercase UUIDs by code point to match SQLite `BINARY` rather than by locale.

The key is also a cursor key, so paging can be added later without changing the order or the index.

## Errors

No new `LocalErrorCode`. A cross-kind read fails for the same two reasons a preflight read does — a
closed session, or a store it cannot trust — and reuses `preflight_unavailable`. The desktop must
translate that code at the recent-Receipts seam, because "Beacon could not record the preflight" is
false for a Query that records nothing.
