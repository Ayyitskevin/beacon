---
status: proposed
---

# Qualify the I1 pilot on disposable fixtures before adopting its contract

## Context

[PR #172](https://github.com/Ayyitskevin/beacon/pull/172) combines an I1 pilot
authority and store contract with the PBDEP qualification tools that inspect its
inputs and observations. The [I1 contract](../implementation/i1-pilot-contract.md)
uses disposable stores. An ordinary store retains its existing Charter and Policy
restrictions. Production Assignment and Invocation continuation still requires a
separate design decision. Adoption of this proposal would cover the fixture
contract only. A live migration, provider call, deployment, or change to operator
authority requires its own approval.

## Proposed decision

Use one trusted supervisor to run the original selectors in their declared order.
SQ3 selects 28 methods and SQ4 selects 65. The supervisor dispatches contiguous
ordinary methods to guarded suite processes. At each protected selector it
dispatches a guarded case process assigned to that one method. The case runs the
original assertions against observations from the supervisor's enrolled reader.
Only the filesystem case may consume the slot's single D21 hard-link allowance.
Install the guard and run its canaries before importing owners in each suite or
case process.

A slot has one schedule, elapsed-time limit and final result. A failed method or
unsettled worker stops further dispatch. Record what ran, its physical exit and
the unattempted suffix. A passing slot requires success from every selected
method and all its required workers. Bind the result to fresh successful SQ0
setup, the exact candidate, fixed inputs, execution environment and fixture
identities. Preserve earlier single-interpreter receipts under their original
qualification definition.

For each protected operation the trusted supervisor owns the case, disposable
fixture, expected phase and one-use enrollment. Verify the parent directory that
the operation actually uses. Refuse a read whose enrollment or case identity cannot
be established. For a two-phase observation, independently check the association
between each result channel and its assigned phase against the supervisor's
retained assignment before either worker starts. A mismatched assignment must
start zero workers. The guarded subject cannot select its own fixture or grant.

Prove interruption and recovery on the candidate that runs the official suite.
Retain enough durable evidence for a successor supervisor to identify the actors,
settle their resources and verify fixture cleanup. An interrupted operation whose
result was never observed retains an unknown result.

## Evidence and acceptance

The December 1 official SQ4 stopped after 46 successful methods. The 47th errored
and 18 were unattempted. On December 2 three protected methods passed in isolation
on Mickey. Those records cover their original subjects. A passing successor needs
a complete official run and same-candidate recovery evidence. Report failures,
skips, warnings and environment limits alongside successful checks.

Keep private launch packets, machine-specific custody records and raw captures on
the qualification host. Publish the reviewed source and a verification summary
identifying the exact candidate, method counts and recovery outcome. Before merge,
an independent reviewer must verify the final commit and Kevin, Beacon's Product
Steward, must explicitly sign off on that revision under
[Beacon governance](../../GOVERNANCE.md). The Product Steward approved this supervisor-worker design for qualification.
Merge sign-off applies separately to the verified revision.
