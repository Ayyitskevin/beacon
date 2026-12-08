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

Use the original qualification roster, method bodies and assertions. Keep the
guard and its canaries ahead of owner imports. SQ4 runs its 65 selectors in the
original order in one guarded suite interpreter with the original resource bounds.
After a failed method, stop and record both its outcome and the unattempted suffix.
Bind the run to its own successful SQ0 and to the exact source, data and runtime
identities used for that candidate.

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
[Beacon governance](../../GOVERNANCE.md). This proposal is awaiting that decision.
