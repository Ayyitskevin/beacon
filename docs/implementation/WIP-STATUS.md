# I1 and PBDEP verification status

## Current clearance review

This draft includes the reviewed B05 aggregate fixture and owner-loader repairs,
the two B03 fixture corrections, and the December 7 main branch through the
packaged Sample Project trial. The earlier records below describe the
revisions on which those checks originally ran.

The last official combined run completed 46 of 65 methods successfully, errored
on method 47, and stopped with 18 methods unattempted. Three protected methods
subsequently passed in isolated fixtures. The remaining acceptance work includes
both supervised qualification stages and interruption recovery on the same
revision. The PR verification summary records run-specific results. The [proposed qualification boundary](../adr/0047-pr172-qualification-boundary.md)
documents what those results must establish. The pilot remains fixture-only.

## November 26 local candidate

The B05 aggregate controls passed in the guarded runner. SQ1 ran all 31
selected test methods, including the 972-row positive case, 14 rejection cases
and 16 family-cardinality cases. Restoring the original aggregate fixture in an
isolated copy reproduced the evidence-pin failure.

The fixture now uses the reader's control-document and text-file classes.
The runner imports only the owner sources pinned in the profile and verifies
their bytes at import. Its filesystem, process, network and native-library
restrictions remain active.

Repository-wide Ruff lint and formatting passed. The full product gate
completed all 12 checks. Python passed 495 tests and skipped five host-dependent
checks. Desktop passed 352 tests. Rust passed 1,692 tests and ignored five
explicit fixture-generation jobs.

Keep the candidate in draft. The A2 check now expects the framing rejection
for malformed assertion text. The environment-refresh fixture supplies the
decoded reservation, matching the discovery entry point. The capture-overlap
fixture reads the timestamp from the start record identified by its pin.

Each control allocates a private directory under the bound ordinary root. The
parent launcher owns cleanup after its children exit. It must verify the root
receipt against its own allocated paths and use descriptor-relative, symlink-safe
removal. A failed control leaves its exception available for diagnosis.

SQ1 passed all 31 methods and SQ2 passed all six. SQ3 stopped at method 19 of
28 and the official combined SQ4 stopped at method 47 of 65. The dependency
walk opens a component relative to a held directory descriptor. The Python
audit event supplies only the relative filename and the guard refuses the open.

A separate diagnostic exercised all 65 methods under the guard, with 60 passes
and five errors. Three filesystem methods reached the refused dependency open.
Two raw-capture controls failed during fixture setup or execution. One exhausted
its mock clock and one constructed a session without its binary fact.
The official runner still stops at its first failure.

## October 27 publication record

The following records the original draft at `140400b0` and its verification
status on the publication date.

This branch preserves source preparation and qualification work for review. It is
not a release, a passing integrated product gate, or a ready-to-merge candidate.
The base is sanitized main `4e05784f8dd3fa6017cf42df5a47b612265c3f07`.
No pre-cleanup ancestry or private report corpus is imported.

### Included work

| Area | Source | Current evidence and limits |
|---|---|---|
| I1 pilot contract | `crates/beacond/src/pilot_{admission,authority,store}.rs`, dispatch/project/lib joins, pilot tests and disposable SQL fixtures | Sanitized source preparation reviewed. Not a new live migration or product acceptance. |
| PBDEP raw/canonical identity | `scripts/qualification/pbdep/contract.py`, `policy.py`, `whole_program.py` | Preserve compiler spellings separately from verified canonical identities. Source review is not a new compiler run. |
| Observation and custody | `runtime.py`, `supervise.py` | Bounded capture, observation and refusal machinery; real-provider and whole-program qualification remain separate. |
| Discovery | `entry.py`, `discovery.py`, `qualify_whole_program.py` | Reviewed discovery source preparation; no authorization or host qualification follows from this branch. |
| Controls | `tests/checks.py`, `controls.json`, `fixture-files.json`, `replay-map.json` | Current held control definitions, including aggregate-family cases. Known defect below; the complete suite has not been credited as passing. |
| Contracts | `i1-pilot-contract.md`, `pbdep-interface.md`, `pbdep-discovery.md` | Design and interface records, with their own qualifications and limits. |

The latest source snapshot preserves 75 global control IDs and 65 selectors.
The aggregate test method contains a 972-row positive, 14 original negatives and
16 cardinality definitions: 31 trial shapes, not 31 passing tests.

### Known blocking fixture defect

`test_b05_q_aggregate02_full_synthetic_chain_and_isolated_join_guards` is held.
Its generic oracle filename selects a smaller retention cap before the later
control-sized read. Merely changing the oracle/results names is insufficient:
producer `.source` names reach a JSON-only fallback filename grammar before the
family guard, and `row-input.bin` reaches it later on row-consuming paths.

These additional observations are source-derived conditional refusals, not newly
executed failing cases. The latest repair pass stopped before editing. Reader
caps, expected outcomes and assertions have not been weakened to conceal them.
The next proposed work is a method-local fixture artifact-class and join repair,
with independent review before any separately admitted synthetic qualification.

### Qualification evidence kept separate

A separate, host-bound A2 consumer exercise completed one preflight and one
eight-case synthetic run. All eight expected outcomes matched, two 736-record
native inventories passed, and six newly reserved capture handles were observed
closed. Independent source, filled-packet and retained-result reviews found no
new findings at those narrow scopes.

That exercise is not the aggregate control suite, authentic product provenance,
host descendant containment or a complete I1/product test. Its positive case
classifies a supplied synthetic witness; it does not represent newly executing
the underlying product tests. Original-domain custody remained unproven.

The host-specific `probe_a2_receipt.py`, its absolute private evidence bindings,
raw runtime captures, launch packets, private reports and historical recovery
repositories are deliberately excluded from this public snapshot. No included
module references that omitted probe by name. Reconstructing a portable probe
would require a separately reviewed change; this branch does not claim one.

### Publication verification versus product readiness

Publication checks cover source-byte conservation, Python AST parsing without
imports, diff whitespace, a bounded private-reference/credential pattern screen
(including six compressed literal fixtures), and independent publication review.
They do not run candidate code or transfer historical test results to this branch.
The full product gate and current aggregate controls are **UNRUN** for this snapshot.

Whole-program binding, integrated qualification, real-subject execution, live
migrations, deployment and landing remain pending. Dependency remediation is also
pending: prior triage found three development packages associated with six high
advisories, without an identified shipped exploit path; that is a dated triage,
not a fresh dependency scan. Operator CI configuration remains separately needed.
No dependency, workflow, runner, credential or service setting changes are included.

Keep this PR in draft until the blocking source work and required verification
are completed and independently reviewed. Main remains the accepted product state.
