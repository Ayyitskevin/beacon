-- The numbered S3/S5 trial migration. Only the isolated synthetic supervisor applies it.
-- Storage records inputs and their custody and conveys no authority to request or disclose.
-- Rebuild the Run/Receipt dependency chain and retain every old row and exact Event link.
-- The producer relation is reserved here so later recording shares this reviewed schema.

-- Execute inside the owning migration transaction; never disable foreign keys.
DROP TRIGGER runs_no_delete;
DROP TRIGGER runs_single_terminal_transition;
DROP TRIGGER receipts_no_update;
DROP TRIGGER receipts_no_delete;
DROP TRIGGER dispatch_preparations_no_update;
DROP TRIGGER dispatch_preparations_no_delete;
DROP TRIGGER evaluation_cited_runs_no_update;
DROP TRIGGER evaluation_cited_runs_no_delete;
DROP TRIGGER team_formation_members_no_insert_after_formation;
DROP TRIGGER mission_admission_members_no_insert_after_admission;
DROP INDEX runs_project_started;
DROP INDEX runs_open_lease;
DROP INDEX runs_workspace_started;
DROP INDEX dispatch_preparations_one_per_ruling;
ALTER TABLE evaluation_cited_runs RENAME TO evaluation_cited_runs_v37;
ALTER TABLE dispatch_preparations RENAME TO dispatch_preparations_v37;
ALTER TABLE receipts RENAME TO receipts_v37;
ALTER TABLE runs RENAME TO runs_v37;
-- AUTOINCREMENT can be ahead of the last retained Event. Preserve that position too.
CREATE TEMP TABLE migration_0038_event_sequence AS
SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) AS seq;
ALTER TABLE events RENAME TO events_v37;

CREATE TABLE runs (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
    id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
        'check_preflight', 'declared_checks', 'proposal_dispatch', 'model_evaluation'
    )),
    repository_applicability TEXT NOT NULL
        CHECK (repository_applicability IN ('bound', 'not_applicable')),
    repository_revision INTEGER,
    charter_revision INTEGER NOT NULL CHECK (charter_revision >= 1),
    state TEXT NOT NULL CHECK (state IN (
        'preflighting', 'dispatching', 'refused', 'verified', 'incomplete', 'applied',
        'unconfirmed', 'requesting', 'response_retained', 'response_invalid', 'interrupted'
    )),
    lease_expires_at_ms INTEGER NOT NULL CHECK (lease_expires_at_ms >= 0),
    started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
    ended_at_ms INTEGER CHECK (ended_at_ms IS NULL OR ended_at_ms >= started_at_ms),
    CHECK (
        (kind = 'model_evaluation' AND repository_applicability = 'not_applicable'
            AND repository_revision IS NULL)
        OR (kind <> 'model_evaluation' AND repository_applicability = 'bound'
            AND repository_revision IS NOT NULL AND repository_revision >= 1)
    ),
    CHECK (
        (kind = 'model_evaluation'
            AND state IN ('requesting', 'response_retained', 'response_invalid', 'interrupted', 'unconfirmed'))
        OR (kind <> 'model_evaluation'
            AND state IN ('preflighting', 'dispatching', 'refused', 'verified', 'incomplete', 'applied', 'unconfirmed'))
    ),
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, project_id)
        REFERENCES projects(workspace_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, project_id, repository_revision)
        REFERENCES project_repository_revisions(workspace_id, project_id, revision) ON DELETE RESTRICT
) STRICT;

INSERT INTO runs (
    workspace_id, id, project_id, kind, repository_applicability, repository_revision,
    charter_revision, state, lease_expires_at_ms, started_at_ms, ended_at_ms
)
SELECT workspace_id, id, project_id, kind, 'bound', repository_revision,
       charter_revision, state, lease_expires_at_ms, started_at_ms, ended_at_ms
FROM runs_v37;

CREATE TABLE receipts (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
    run_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version IN (1, 2, 3, 4)),
    outcome TEXT NOT NULL,
    receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json)),
    recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
    PRIMARY KEY (workspace_id, run_id),
    FOREIGN KEY (workspace_id, run_id) REFERENCES runs(workspace_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO receipts (workspace_id, run_id, version, outcome, receipt_json, recorded_at_ms)
SELECT workspace_id, run_id, version, outcome, receipt_json, recorded_at_ms
FROM receipts_v37;

CREATE TABLE dispatch_preparations (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
    run_id TEXT NOT NULL,
    ruling_digest TEXT NOT NULL CHECK (length(ruling_digest) = 64 AND ruling_digest NOT GLOB '*[^0-9a-f]*'),
    source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 4096),
    source_device INTEGER NOT NULL,
    source_inode INTEGER NOT NULL,
    branch TEXT NOT NULL CHECK (length(branch) BETWEEN 1 AND 512),
    pinned_base_revision TEXT NOT NULL CHECK (
        length(pinned_base_revision) = 40 AND pinned_base_revision NOT GLOB '*[^0-9a-f]*'),
    prepared_commit TEXT NOT NULL CHECK (
        length(prepared_commit) = 40 AND prepared_commit NOT GLOB '*[^0-9a-f]*'),
    prepared_at_ms INTEGER NOT NULL CHECK (prepared_at_ms >= 0),
    PRIMARY KEY (workspace_id, run_id),
    FOREIGN KEY (workspace_id, run_id) REFERENCES runs(workspace_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO dispatch_preparations (
    workspace_id, run_id, ruling_digest, source, source_device, source_inode, branch,
    pinned_base_revision, prepared_commit, prepared_at_ms
)
SELECT workspace_id, run_id, ruling_digest, source, source_device, source_inode, branch,
       pinned_base_revision, prepared_commit, prepared_at_ms
FROM dispatch_preparations_v37;

CREATE TABLE evaluation_cited_runs (
    workspace_id TEXT NOT NULL,
    evaluation_digest TEXT NOT NULL,
    run_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, evaluation_digest, run_id),
    FOREIGN KEY (workspace_id, evaluation_digest)
        REFERENCES evaluations(workspace_id, digest_value) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, run_id)
        REFERENCES receipts(workspace_id, run_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO evaluation_cited_runs (workspace_id, evaluation_digest, run_id)
SELECT workspace_id, evaluation_digest, run_id FROM evaluation_cited_runs_v37;

DROP TABLE evaluation_cited_runs_v37;
DROP TABLE dispatch_preparations_v37;
DROP TABLE receipts_v37;
DROP TABLE runs_v37;

CREATE TABLE events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK (kind IN (
        'workspace.created',
        'starter_organization.accepted',
        'starter_organization.discarded',
        'project.created',
        'project.charter_revised',
        'project.policy_published',
        'project.repository_bound',
        'local_model.activated',
        'local_model.deactivated',
        'resident.activated',
        'resident.suspended',
        'resident.reactivated',
        'resident.retired',
        'resident.configuration_set',
        'resident.configuration_cleared',
        'team.formed',
        'mission.admitted',
        'run.preflighted',
        'run.executed',
        'sample_project.installed',
        'proposal.submitted',
        'ruling.recorded',
        'proposal.candidate_recorded',
        'proposal.dispatched',
        'installation.paused',
        'installation.resumed',
        'evaluation.recorded',
        'spend.measured',
        'mission.impact_classified',
        'mission.completed',
        'artifact.recorded',
        'invocation.admitted',
        'invocation.observed',
        'evaluation.request.admitted',
        'evaluation.request.unconfirmed',
        'evaluation.request.finished'
    )),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms >= 0),
    predecessor_kind TEXT NOT NULL CHECK (predecessor_kind IN ('genesis', 'linked', 'unchained')),
    predecessor_digest BLOB CHECK (predecessor_digest IS NULL OR length(predecessor_digest) = 32),
    link_digest BLOB CHECK (link_digest IS NULL OR length(link_digest) = 32),
    CHECK ((predecessor_kind = 'linked') = (predecessor_digest IS NOT NULL)),
    CHECK ((predecessor_kind = 'unchained') = (link_digest IS NULL))
) STRICT;

INSERT INTO events (
    sequence, workspace_id, kind, payload_json, occurred_at_ms,
    predecessor_kind, predecessor_digest, link_digest
)
SELECT sequence, workspace_id, kind, payload_json, occurred_at_ms,
       predecessor_kind, predecessor_digest, link_digest
FROM events_v37
ORDER BY sequence;

DROP TABLE events_v37;

UPDATE sqlite_sequence
SET seq = max(seq, (SELECT seq FROM migration_0038_event_sequence))
WHERE name = 'events';
INSERT INTO sqlite_sequence (name, seq)
SELECT 'events', seq FROM migration_0038_event_sequence
WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'events');
DROP TABLE migration_0038_event_sequence;

CREATE TABLE evaluation_attempts (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
    id TEXT NOT NULL CHECK (length(id) = 36),
    request_key TEXT NOT NULL CHECK (length(request_key) = 64 AND request_key NOT GLOB '*[^0-9a-f]*'),
    run_id TEXT NOT NULL,
    invocation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    mission_id TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose = 'outcome_fidelity_evaluation'),
    task_generation TEXT NOT NULL CHECK (length(task_generation) = 36),
    admitted_at_ms INTEGER NOT NULL CHECK (admitted_at_ms >= 0),
    hard_deadline_at_ms INTEGER NOT NULL CHECK (hard_deadline_at_ms > admitted_at_ms),
    accept_unclosed INTEGER NOT NULL CHECK (accept_unclosed IN (0, 1)),
    canonicalizer TEXT NOT NULL CHECK (canonicalizer = 'beacon.evaluation_request.admission.v1'),
    sha256 BLOB NOT NULL CHECK (length(sha256) = 32),
    canonical_bytes BLOB NOT NULL CHECK (length(canonical_bytes) > 0),
    input_bytes BLOB NOT NULL CHECK (length(input_bytes) > 0),
    admission_event_seq INTEGER NOT NULL CHECK (admission_event_seq >= 1),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, request_key),
    UNIQUE (workspace_id, run_id),
    UNIQUE (workspace_id, invocation_id),
    UNIQUE (admission_event_seq),
    FOREIGN KEY (workspace_id, project_id)
        REFERENCES projects(workspace_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, mission_id)
        REFERENCES missions(workspace_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, run_id)
        REFERENCES runs(workspace_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, invocation_id)
        REFERENCES model_invocations(workspace_id, invocation_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE evaluation_attempt_transitions (
    workspace_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence IN (1, 2)),
    state TEXT NOT NULL CHECK (state IN ('unconfirmed', 'response_retained', 'response_invalid', 'interrupted')),
    canonicalizer TEXT NOT NULL CHECK (canonicalizer = 'beacon.evaluation_request.transition.v1'),
    sha256 BLOB NOT NULL CHECK (length(sha256) = 32),
    canonical_bytes BLOB NOT NULL CHECK (length(canonical_bytes) > 0),
    event_seq INTEGER NOT NULL CHECK (event_seq >= 1),
    recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
    PRIMARY KEY (workspace_id, attempt_id, sequence),
    UNIQUE (workspace_id, attempt_id, state),
    UNIQUE (event_seq),
    FOREIGN KEY (workspace_id, attempt_id)
        REFERENCES evaluation_attempts(workspace_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE evaluation_producers (
    workspace_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    evaluation_digest TEXT NOT NULL CHECK (
        length(evaluation_digest) = 64 AND evaluation_digest NOT GLOB '*[^0-9a-f]*'),
    recorded_event_seq INTEGER NOT NULL CHECK (recorded_event_seq >= 1),
    PRIMARY KEY (workspace_id, attempt_id),
    UNIQUE (workspace_id, evaluation_digest),
    UNIQUE (recorded_event_seq),
    FOREIGN KEY (workspace_id, attempt_id)
        REFERENCES evaluation_attempts(workspace_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, evaluation_digest)
        REFERENCES evaluations(workspace_id, digest_value) ON DELETE RESTRICT
) STRICT;

CREATE INDEX evaluation_attempts_by_mission ON evaluation_attempts(workspace_id, mission_id, admitted_at_ms, id);
CREATE INDEX runs_project_started ON runs(workspace_id, project_id, started_at_ms DESC);
CREATE INDEX runs_workspace_started ON runs(workspace_id, started_at_ms DESC, id DESC);
CREATE INDEX runs_open_lease ON runs(state, lease_expires_at_ms)
WHERE state IN ('preflighting', 'dispatching', 'requesting');
CREATE UNIQUE INDEX dispatch_preparations_one_per_ruling ON dispatch_preparations(workspace_id, ruling_digest);

CREATE TRIGGER runs_no_delete BEFORE DELETE ON runs
BEGIN
    SELECT RAISE(ABORT, 'Runs are immutable once opened');
END;
CREATE TRIGGER dispatch_preparations_no_update BEFORE UPDATE ON dispatch_preparations
BEGIN
    SELECT RAISE(ABORT, 'Dispatch preparations are immutable');
END;
CREATE TRIGGER dispatch_preparations_no_delete BEFORE DELETE ON dispatch_preparations
BEGIN
    SELECT RAISE(ABORT, 'Dispatch preparations are immutable');
END;
CREATE TRIGGER receipts_no_update BEFORE UPDATE ON receipts
BEGIN
    SELECT RAISE(ABORT, 'Receipts are immutable');
END;
CREATE TRIGGER receipts_no_delete BEFORE DELETE ON receipts
BEGIN
    SELECT RAISE(ABORT, 'Receipts are immutable');
END;
CREATE TRIGGER evaluation_cited_runs_no_update BEFORE UPDATE ON evaluation_cited_runs
BEGIN
    SELECT RAISE(ABORT, 'Evaluation cited Runs are immutable');
END;
CREATE TRIGGER evaluation_cited_runs_no_delete BEFORE DELETE ON evaluation_cited_runs
BEGIN
    SELECT RAISE(ABORT, 'Evaluation cited Runs are immutable');
END;

CREATE TRIGGER team_formation_members_no_insert_after_formation
BEFORE INSERT ON team_formation_members
WHEN EXISTS (
    SELECT 1 FROM events
    WHERE workspace_id = NEW.workspace_id AND kind = 'team.formed'
      AND json_extract(payload_json, '$.team.id') = NEW.team_id
)
BEGIN
    SELECT RAISE(ABORT, 'Team formation roster is closed');
END;

CREATE TRIGGER mission_admission_members_no_insert_after_admission
BEFORE INSERT ON mission_admission_members
WHEN EXISTS (
    SELECT 1 FROM events
    WHERE workspace_id = NEW.workspace_id AND kind = 'mission.admitted'
      AND json_extract(payload_json, '$.mission.id') = NEW.mission_id
)
BEGIN
    SELECT RAISE(ABORT, 'Mission admission roster is closed');
END;

CREATE TRIGGER evaluation_attempts_no_update BEFORE UPDATE ON evaluation_attempts
BEGIN
    SELECT RAISE(ABORT, 'Evaluation producer records are immutable');
END;
CREATE TRIGGER evaluation_attempts_no_delete BEFORE DELETE ON evaluation_attempts
BEGIN
    SELECT RAISE(ABORT, 'Evaluation producer records are immutable');
END;
CREATE TRIGGER evaluation_attempt_transitions_no_update BEFORE UPDATE ON evaluation_attempt_transitions
BEGIN
    SELECT RAISE(ABORT, 'Evaluation producer records are immutable');
END;
CREATE TRIGGER evaluation_attempt_transitions_no_delete BEFORE DELETE ON evaluation_attempt_transitions
BEGIN
    SELECT RAISE(ABORT, 'Evaluation producer records are immutable');
END;
CREATE TRIGGER evaluation_producers_no_update BEFORE UPDATE ON evaluation_producers
BEGIN
    SELECT RAISE(ABORT, 'Evaluation producer records are immutable');
END;
CREATE TRIGGER evaluation_producers_no_delete BEFORE DELETE ON evaluation_producers
BEGIN
    SELECT RAISE(ABORT, 'Evaluation producer records are immutable');
END;

CREATE TRIGGER runs_single_terminal_transition
BEFORE UPDATE ON runs
WHEN NEW.id IS NOT OLD.id
   OR NEW.workspace_id IS NOT OLD.workspace_id
   OR NEW.project_id IS NOT OLD.project_id
   OR NEW.kind IS NOT OLD.kind
   OR NEW.repository_applicability IS NOT OLD.repository_applicability
   OR NEW.repository_revision IS NOT OLD.repository_revision
   OR NEW.charter_revision IS NOT OLD.charter_revision
   OR NEW.started_at_ms IS NOT OLD.started_at_ms
   OR (OLD.kind <> 'model_evaluation' AND (
       OLD.state NOT IN ('preflighting', 'dispatching')
       OR NEW.state NOT IN ('refused', 'verified', 'incomplete', 'applied', 'unconfirmed')
       OR OLD.ended_at_ms IS NOT NULL
       OR NEW.ended_at_ms IS NULL
       OR NEW.lease_expires_at_ms IS NOT OLD.lease_expires_at_ms
   ))
   OR (OLD.kind = 'model_evaluation' AND NOT (
       -- Renew an outstanding request only up to its original hard deadline.
       (OLD.state = 'requesting' AND NEW.state = 'requesting'
        AND OLD.ended_at_ms IS NULL AND NEW.ended_at_ms IS NULL
        AND NEW.lease_expires_at_ms > OLD.lease_expires_at_ms
        AND EXISTS (
            SELECT 1 FROM evaluation_attempts AS a
            WHERE a.workspace_id = OLD.workspace_id AND a.run_id = OLD.id
              AND NEW.lease_expires_at_ms <= a.hard_deadline_at_ms
        ))
       OR (OLD.state = 'requesting'
           AND NEW.state IN ('response_retained', 'response_invalid', 'interrupted', 'unconfirmed')
           AND OLD.ended_at_ms IS NULL AND NEW.ended_at_ms IS NOT NULL
           AND NEW.lease_expires_at_ms IS OLD.lease_expires_at_ms)
       -- Only the original admission can make an unconfirmed loss eligible for acceptance.
       OR (OLD.state = 'unconfirmed' AND NEW.state = 'interrupted'
           AND OLD.ended_at_ms IS NOT NULL AND NEW.ended_at_ms IS NOT NULL
           AND NEW.ended_at_ms >= OLD.ended_at_ms
           AND NEW.lease_expires_at_ms IS OLD.lease_expires_at_ms
           AND EXISTS (
               SELECT 1 FROM evaluation_attempts AS a
               WHERE a.workspace_id = OLD.workspace_id AND a.run_id = OLD.id
                 AND a.accept_unclosed = 1
           ))
   ))
BEGIN
    SELECT RAISE(ABORT, 'Run transition is outside its kind contract');
END;

CREATE TEMP TABLE migration_0038_foreign_key_guard (
    dangling INTEGER NOT NULL CHECK (dangling = 0)
);
INSERT INTO migration_0038_foreign_key_guard SELECT count(*) FROM pragma_foreign_key_check;
DROP TABLE migration_0038_foreign_key_guard;

UPDATE schema_meta SET version = 38 WHERE singleton = 1 AND version = 37;
