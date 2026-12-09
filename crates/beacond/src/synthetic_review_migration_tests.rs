use super::*;

use rusqlite::types::Value;

const POPULATED_V37: &str = r#"
INSERT INTO workspaces (id, name, created_at_ms)
VALUES ('workspace', 'History', 5);
INSERT INTO projects (id, workspace_id, name, current_charter_revision, created_at_ms, updated_at_ms)
VALUES ('project', 'workspace', 'History project', 1, 5, 5);
INSERT INTO project_charter_revisions VALUES
    ('workspace', 'project', 1, 'Keep history', '[]', '[]', '[]', 'observe',
     'no_spend', 'prohibited', 'owner', 5);
INSERT INTO project_repository_revisions VALUES
    ('workspace', 'project', 1, 1, 'local_path', '/synthetic-source', printf('%040x', 31),
     '["check"]', 'operator', 5);
INSERT INTO runs VALUES
    ('workspace', 'predecessor', 'project', 'declared_checks', 1, 1, 'verified', 100, 5, 7),
    ('workspace', 'prepared', 'project', 'proposal_dispatch', 1, 1, 'dispatching', 100, 6, NULL);
INSERT INTO receipts VALUES
    ('workspace', 'predecessor', 4, 'checks_passed', ' { "source" : "old bytes" } ', 7);
INSERT INTO dispatch_preparations VALUES
    ('workspace', 'prepared', printf('%064x', 31), '/synthetic-source', 2, 3, 'main',
     printf('%040x', 31), printf('%040x', 32), 6);
INSERT INTO agents VALUES
    ('author', 'workspace', 'resident', 'starter_organization', 'builder', 'absent', '', 'active', 5, 5),
    ('reviewer', 'workspace', 'resident', 'starter_organization', 'reviewer', 'absent', '', 'active', 5, 5);
INSERT INTO resident_configuration_decisions
    (id, workspace_id, resident_id, state, predecessor_id, decided_by, decided_at_ms)
VALUES
    (printf('%036d', 1), 'workspace', 'author', 'configured', NULL, 'operator', 5),
    (printf('%036d', 2), 'workspace', 'reviewer', 'configured', NULL, 'operator', 5);
INSERT INTO teams VALUES
    (printf('%036d', 3), 'workspace', 'project', 'History team', 'operator', 5);
INSERT INTO team_formation_members VALUES
    ('workspace', printf('%036d', 3), 0, 'author', printf('%036d', 1)),
    ('workspace', printf('%036d', 3), 1, 'reviewer', printf('%036d', 2));
INSERT INTO missions VALUES
    (printf('%036d', 4), 'workspace', 'project', 1, printf('%036d', 3),
     'Preserve prior bytes', '[]', '[]', '[]', 'admitted', 'operator', 6);
INSERT INTO mission_admission_members VALUES
    ('workspace', printf('%036d', 4), printf('%036d', 3), 0, 'author', printf('%036d', 1)),
    ('workspace', printf('%036d', 4), printf('%036d', 3), 1, 'reviewer', printf('%036d', 2));
INSERT INTO artifacts VALUES
    ('workspace', 'sha256', 'beacon.artifact.v1', printf('%064x', 33), zeroblob(19),
     x'61', 'outcome_document', 'text/markdown; charset=utf-8', 1, 'author',
     printf('%036d', 1), 'mission', 'project', printf('%036d', 4), 0, NULL, 7, 2);
INSERT INTO evaluations (
    workspace_id, digest_algorithm, digest_canonicalizer, digest_value, canonical_bytes,
    subject_kind, subject_digest, artifact_digest, artifact_digest_algorithm,
    artifact_digest_canonicalizer, artifact_project_id, mission_id, evaluator_resident_id,
    evaluator_configuration_id, rubric_id, rubric_version, rubric_canonicalizer, rubric_sha256,
    verdict, conflicts_declared, rationale, evaluated_at_ms
) VALUES (
    'workspace', 'sha256', 'beacon.evaluation.v1', printf('%064x', 34), zeroblob(21),
    'artifact', printf('%064x', 33), printf('%064x', 33), 'sha256', 'beacon.artifact.v1',
    'project', printf('%036d', 4), 'reviewer', printf('%036d', 2), 'history', 1,
    'beacon.raw.v1', printf('%064x', 35), 'meets', 0, 'Migration witness', 8
);
INSERT INTO evaluation_cited_runs VALUES ('workspace', printf('%064x', 34), 'predecessor');
"#;

const OLD_CONTENT: &[&str] = &[
    "SELECT workspace_id, id, project_id, kind, repository_revision, charter_revision,
            state, lease_expires_at_ms, started_at_ms, ended_at_ms FROM runs ORDER BY id",
    "SELECT * FROM receipts ORDER BY run_id",
    "SELECT * FROM dispatch_preparations ORDER BY run_id",
    "SELECT * FROM evaluation_cited_runs ORDER BY evaluation_digest, run_id",
    "SELECT * FROM events ORDER BY sequence",
    "SELECT * FROM event_chain_state ORDER BY id",
    "SELECT seq FROM sqlite_sequence WHERE name = 'events'",
];

fn prior_content(connection: &Connection) -> Vec<Vec<Vec<Value>>> {
    OLD_CONTENT
        .iter()
        .map(|sql| {
            let mut statement = connection.prepare(sql).unwrap();
            let columns = statement.column_count();
            statement
                .query_map([], |row| (0..columns).map(|index| row.get(index)).collect())
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        })
        .collect()
}

#[test]
fn trial_migration_preserves_populated_v37_rows_and_replays_after_rollback() {
    // This isolates SQL migration. Appended Events use the actual chain writer. The other
    // rows are structural donors, so this test claims preservation and not owner verification.
    let mut connection = Connection::open_in_memory().unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    apply_migrations_through(&connection, SCHEMA_VERSION).unwrap();
    connection.execute_batch(POPULATED_V37).unwrap();
    event_chain::append_event(&connection, "workspace", "workspace.created", " {}", 5).unwrap();
    event_chain::append_event(&connection, "workspace", "run.executed", "{}", 7).unwrap();
    assert!(event_chain::verify_chain(&connection).unwrap().is_none());
    connection
        .execute(
            "UPDATE sqlite_sequence SET seq = 99 WHERE name = 'events'",
            [],
        )
        .unwrap();

    let before = prior_content(&connection);
    assert_eq!(before[0].len(), 2);
    assert_eq!(before[3].len(), 1);
    assert_eq!(before[4].len(), 2);
    assert_eq!(before[6], [[Value::Integer(99)]]);

    let transaction = connection.transaction().unwrap();
    transaction.execute_batch(MIGRATION_V38).unwrap();
    assert_eq!(declared_schema_version(&transaction).unwrap(), 38);
    // Rolled back after all table rebuilds and the schema version write.
    transaction.rollback().unwrap();
    assert_eq!(
        declared_schema_version(&connection).unwrap(),
        SCHEMA_VERSION
    );
    verify_schema(&connection, SCHEMA_VERSION).unwrap();
    assert_eq!(prior_content(&connection), before);

    let transaction = connection.transaction().unwrap();
    transaction.execute_batch(MIGRATION_V38).unwrap();
    transaction.commit().unwrap();
    assert_eq!(declared_schema_version(&connection).unwrap(), 38);
    verify_schema(&connection, 38).unwrap();
    assert_eq!(prior_content(&connection), before);
    assert!(event_chain::verify_chain(&connection).unwrap().is_none());
    let violations = connection
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
            row.get::<_, u32>(0)
        })
        .unwrap();
    assert_eq!(violations, 0);
    let trial_rows = connection
        .query_row(
            "SELECT (SELECT count(*) FROM evaluation_attempts),
                (SELECT count(*) FROM evaluation_attempt_transitions),
                (SELECT count(*) FROM evaluation_producers)",
            [],
            |row| {
                Ok((
                    row.get::<_, u32>(0)?,
                    row.get::<_, u32>(1)?,
                    row.get::<_, u32>(2)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(trial_rows, (0, 0, 0));
    let applicability = connection
        .query_row(
            "SELECT count(*) FROM runs WHERE repository_applicability = 'bound'",
            [],
            |row| row.get::<_, u32>(0),
        )
        .unwrap();
    assert_eq!(applicability, 2);

    let new_sequence =
        event_chain::append_event(&connection, "workspace", "run.executed", "{}", 9).unwrap();
    assert_eq!(
        new_sequence, 100,
        "allocation uses the prior high-water mark"
    );
}

#[test]
fn ordinary_bootstrap_refuses_an_actual_trial_schema_even_with_feature_compiled() {
    let path = std::env::temp_dir().join(format!("beacon-schema38-{}.sqlite3", Uuid::new_v4()));
    let setup = || StartupConfig {
        store_path: path.clone(),
        initial_workspace_name: "Schema boundary".to_owned(),
    };
    let connection = open_store_connection(&path).unwrap();
    let first = Supervisor::bootstrap(setup()).unwrap();
    assert_eq!(first.diagnostics.schema_version, 37);
    let before = prior_content(&connection);
    let trial = Supervisor::bootstrap_version(setup(), 38, open_startup_store, |_| Ok(())).unwrap();
    assert_eq!(trial.diagnostics.schema_version, 38);
    assert_eq!(trial.workspace.id, first.workspace.id);
    let reopened =
        Supervisor::bootstrap_version(setup(), 38, open_startup_store, |_| Ok(())).unwrap();
    assert_eq!(reopened.workspace.id, first.workspace.id);
    assert!(matches!(
        Supervisor::bootstrap(setup()),
        Err(SupervisorError::UnsupportedSchemaVersion(38))
    ));
    assert!(matches!(
        OperatorAccountService::open(&path),
        Err(OperatorAccountError::InvalidStore)
    ));
    assert_eq!(prior_content(&connection), before);
    drop(connection);
    fs::remove_file(path).unwrap();
}
