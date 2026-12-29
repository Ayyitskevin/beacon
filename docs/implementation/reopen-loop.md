# One feature through the whole library path

`crates/beacond/tests/reopen_loop.rs` takes one real feature, reopening a completed task, from a
prepared change to a landed one: checked, proposed, shown, decided, landed, checked again where it
landed, and read back after a restart. It runs on disposable copies of the bundled Sample Project.

It adds no production code, command, screen, migration or model call. **Nothing here can be reached
from the desktop.** It shows that the existing services compose for a change that does something,
where the earlier loop in `tests/dispatch.rs` rewrote a README.

## Who did what

Read this before quoting the test as evidence of an agent building software.

- **Who wrote the change:** the author of the test, outside Beacon. That author was an AI coding
  agent working on this repository. No Resident wrote it; the Resident named in the Proposal is a
  fixture that the grammar requires.
- **Who chose the checks:** the same author. They are the Sample Project's own two commands, and
  the feature's tests are part of the change.
- **Who ran the checks:** Beacon, in its sandbox.
- **Who decided:** the test, acting as the Owner. No person looked at the change inside the loop.
- **Who reviewed it independently:** nobody, inside the loop. Beacon records no Evaluation of the
  Candidate.

## The order, and why

1. Commit the change in a check copy and run the checks there.
2. Bind a second, clean copy. Submit the Proposal, record the Candidate, present it, rule, dispatch.
3. Run the checks again at the landed revision.
4. Restart: run startup verification over the same store, sign in again, and read every record back.

The checks come first because they need the Project bound to the check copy, and binding another
repository after proposing makes the Proposal stale. They use their own copy because Cargo's build
output makes Beacon keep the worktree, which leaves a record in the repository it came from.
The test gives Git a clean environment so staging uses the copy's own index and commits use the
fixture identity regardless of the caller's Git settings.

## Acceptance rows

| Row | The test fails when |
|---|---|
| B1 | the checks accept a tracker without `reopen`, or with one that does nothing |
| B2 | any check of the real change exits non-zero, before the decision or where it landed |
| B3 | the landed commit's Git tree differs from the checked commit's tree |
| B4 | a refused change alters any path, mode or byte in the target copy, `.git` included |
| B5 | content that differs from the decided bytes by one byte is accepted or reaches the copy |
| B6 | after a restart, the Proposal, Candidate or Ruling does not read back by digest, or a Receipt by its Run |
| B7 | the installed Sample Project no longer verifies |
| B8 | the Sample Project's checks, as shipped, stop failing for the known reason |
| B9 | the checks accept a `reopen` that changes a neighbour's state or title, or the order |

B2 reads exit codes. In these v2 Receipts the summary is `Completed` when the checks ran, including when they
failed. B1 and B9 send wrong versions of the change through the same sandboxed commands and require
each to fail in the test that names its fault.

## What the checks need

The Sample Project's checks failed on both host configurations we tested. They name `cargo`,
Beacon clears the environment, and nothing says where the tools are. With no `PATH`, the C library
still tries `/bin` and `/usr/bin`. We observed two outcomes.

- Without `cargo` in either folder, neither check started.
- With the system `cargo` we tested, both checks started. Formatting could pass, but the test
  check failed to build. The linker's `PATH` contained only the Rust tools and excluded the
  system's `cc`.

Preflight reported `Verified` in both cases because it never looks for a command. Row B8 checks
these specific failure modes. Another toolchain may fail earlier, for example if its Cargo cannot
read the project's edition. B8 reports that difference for investigation.

The loop's checks run the same two commands through `/usr/bin/env` with these settings:

| Setting | Without it |
|---|---|
| `PATH` naming the real tool folder, then `/usr/bin` and `/bin` | the failures above |
| `TMPDIR=.` | the linker cannot write its temporary files; only the worktree is writable |
| one linker thread, only when lld links | lld can exhaust the default 2 GiB address space on a machine with many cores |

On one 32-thread machine the last case failed in 9 of 12 runs with lld's own thread count, and in
none of 12 with one thread. The default bounds are unchanged. GNU ld refuses the option, so the test
first links a small program the way a check would, reads from the result which linker made it, and
sets the option only for lld. After each run it also requires the first folder on the recorded
`PATH` to be the compiler's own home, which a wrapper or a rustup shim is not.

**This is an arrangement for a test, not an answer for the product.** The tool folder is a path on
the machine running the test. How a person's checks find their tools is a separate decision; see
[ADR 0035](../adr/0035-readable-filesystem-and-network-authority.md), which is still proposed.

The test does not skip. It fails, and names the reason, when a tool is missing or when the host
does not enforce the sandbox.

## What this does not establish

- **That Beacon knows the landed bytes were checked.** The test compares the two Git trees. Beacon
  stores no link between a check's Receipt and a Candidate, and the dispatch Receipt still lists
  `declared_checks_against_result` and `non_author_evaluation_of_candidate` as not verified.
- **That the Owner can see the change.** A presentation holds paths and digests. The content is
  supplied again at dispatch and is not stored. After restart a caller with both versions of
  `src/lib.rs` can use `compare_mutation` on a fresh presentation to check the exact path, kind
  and bytes. A match covers only that file. Each version is limited to 8 MiB for this inspection.
  Beacon cannot reconstruct either version from its digest.
- **Containment beyond the current sandbox.** Checks can read the whole filesystem, and UDP is not
  restricted.
- **Other toolchains and platforms.** The pinned toolchain links with lld. GNU ld was
  tried in its place on the same machine; other linkers were not.
