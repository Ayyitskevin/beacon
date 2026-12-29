---
status: proposed
---

# Explain the Team Lead requirements of one admitted Mission

## Context

A Mission retains the Charter revision and configurations its Team brought to
admission. The Project can revise its Charter and publish a new Policy. A
Resident may change configuration or lose an activation. Showing only the
latest facts could make a different Team appear to have been admitted, or
make an old Policy look applicable again. A completed Mission can still have
an admission whose lifecycle reads `Admitted`.

## Proposed decision

Add one authenticated Rust query to Work,
`MissionService::lead_requirements(mission_id)`. The service supplies the
Workspace. Run all owner proofs in one deferred transaction. A competing
publication becomes visible on the next read. The result has no lifetime
beyond that observation and conveys no permission.

1. Verify the selected Mission, its ordered admission and the full completion
   evidence. A closed Mission returns only its identity, completion ID and
   disposition. Neither disposition proves success.
2. For an open Mission, show the Charter's recorded budget boundary and
   compare both the admitted revision and the publication's cited revision
   with the current Charter. Only three matching revisions expose the rule.
   A missing publication is distinct from a broken proof.
3. Keep every admitted member in order. Show lifecycle, configuration
   changes and the configured and latest activation facts separately. A
   later activation can be inactive. A clear has no binding. Compare only
   the same configured ID against an aligned rule. An empty missing list
   says only that the configured capabilities cover the requirement.
4. Distinguish an unknown rule, an absent threshold and a positive minimum
   with unavailable history. A separate completion supplies no attributed
   Track Record count.

The existing owners verify records against Events. Also check relevant
Events against those records, selecting by either side's Resident ID or
current resource key. A final clear or deactivation must remain visible
even if its row disappears. A contradiction, an unreadable identity or a
limit failure withholds the whole result. Local absence without conflicting
evidence gives the same answer as an unknown foreign Mission.

## Limits and consequences

Apply the existing Mission, Project, lifecycle, configuration and activation
limits before reading their histories. Allow at most 256 Policy revisions
for this Project and 10,000 publication Events in this Workspace. Limit
each checked Policy list or payload to 65,536 bytes. Separately, bound the
eight lifecycle, configuration and activation Event kinds together before
loading payloads. The limits are 10,000 Events, 16 MiB total and 65,536
bytes each. An unrelated local history can therefore make this read
unavailable. These are scoped checks, without a whole-store guarantee.

The query performs no resource inspection and writes no domain facts.
An expired session can still lock and record its existing security event.
Activation records do not prove a running model. The query cannot establish
availability, independence, conflicts, eligibility, funding or a reservation
for review. Selection and appointment remain unevaluated. This proposal
adds no serialized contract, desktop action, migration or execution path.

Exercise the [public service cases](../../crates/beacond/tests/mission.rs)
and the [interleaved publication and read-only checks](../../crates/beacond/src/mission/lead_requirements.rs)
with disposable stores. Service reopen and a calibrated local connection
trace have separate evidence requirements. Packaged desktop qualification
and adoption of this decision remain separate reviews.
