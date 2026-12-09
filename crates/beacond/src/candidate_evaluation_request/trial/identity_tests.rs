use super::*;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("beacon-identity-{}", Uuid::new_v4()));
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        Self(root)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
#[ignore = "run with scripts/synthetic-review test-no-filestat, not the FILESTAT build"]
fn missing_sqlite_identity_refuses_before_trial_initialization() {
    let probe = Connection::open_in_memory().unwrap();
    assert!(probe.prepare("SELECT sqlite_filestat('main')").is_err());
    let fixture = Fixture::new();
    let root = fixture.0.join("trial");
    let error = SyntheticReviewStore::open(&root, None).err().unwrap();
    assert_eq!(
        error.downcast_ref::<io::Error>().unwrap().kind(),
        io::ErrorKind::Unsupported
    );
    assert!(!root.exists());
}

fn start(store: &SyntheticReviewStore) -> crate::StartupReport {
    crate::Supervisor::bootstrap_synthetic_trial(
        crate::StartupConfig {
            store_path: store.path().to_owned(),
            initial_workspace_name: "Disposable identity check".into(),
        },
        store,
    )
    .unwrap()
}

#[test]
fn identity_is_held_through_startup_account_and_reopen() {
    let fixture = Fixture::new();
    let root = fixture.0.join("trial");
    let store = SyntheticReviewStore::open(&root, None).unwrap();
    let first = start(&store);
    let accounts = crate::OperatorAccountService::open_synthetic_trial(&store).unwrap();
    assert_eq!(
        accounts.status().unwrap().phase,
        crate::OperatorSessionPhase::OperatorSetupRequired
    );
    let mut connection = store.open_store_connection().unwrap();
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    store.verify_connection_identity(&tx).unwrap();
    assert_eq!(crate::declared_schema_version(&tx).unwrap(), 38);
    tx.rollback().unwrap();
    drop((connection, accounts, store));

    let reopened = SyntheticReviewStore::open(&root, None).unwrap();
    assert_eq!(start(&reopened).workspace.id, first.workspace.id);
}

#[test]
fn sibling_or_unsupported_main_handle_is_not_attested() {
    let fixture = Fixture::new();
    let target = SyntheticReviewStore::open(&fixture.0.join("target"), None).unwrap();
    let sibling = SyntheticReviewStore::open(&fixture.0.join("sibling"), None).unwrap();
    let sibling_connection = sibling.open_store_connection().unwrap();
    identity::verify_main_file(&sibling_connection, sibling.identity).unwrap();
    // Supply the wrong expected custody identity to the real check. Neither fixture's
    // path is changed or replaced, and their identities were derived independently.
    assert_eq!(
        target
            .verify_connection_identity(&sibling_connection)
            .unwrap_err()
            .kind(),
        io::ErrorKind::PermissionDenied
    );
    let memory = Connection::open_in_memory().unwrap();
    assert_eq!(
        identity::verify_main_file(&memory, target.identity)
            .unwrap_err()
            .kind(),
        io::ErrorKind::Unsupported
    );
    let other_vfs = Connection::open_with_flags_and_vfs(
        target.path(),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
        "unix-dotfile",
    )
    .unwrap();
    assert_eq!(
        identity::verify_main_file(&other_vfs, target.identity)
            .unwrap_err()
            .kind(),
        io::ErrorKind::Unsupported
    );
}

#[test]
fn mismatched_authenticated_account_refuses_request_before_admission() {
    let fixture = Fixture::new();
    let target = SyntheticReviewStore::open(&fixture.0.join("target"), None).unwrap();
    let sibling = SyntheticReviewStore::open(&fixture.0.join("sibling"), None).unwrap();
    start(&target);
    let sibling_workspace = start(&sibling).workspace.id;
    let account = Arc::new(crate::OperatorAccountService::open_synthetic_trial(&sibling).unwrap());
    let password = || crate::SecretString::new("disposable identity test password".into());
    account
        .begin_password_setup(password(), password())
        .unwrap();
    account.complete_operator_setup(true).unwrap();

    let counts = |store: &SyntheticReviewStore| {
        store
            .open_store_connection()
            .unwrap()
            .query_row(
                "SELECT (SELECT count(*) FROM evaluation_attempts), (SELECT count(*) FROM runs),
                    (SELECT count(*) FROM model_invocations), (SELECT count(*) FROM events)",
                [],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .unwrap()
    };
    let before = (counts(&target), counts(&sibling));
    let service = CandidateEvaluationService::new(account, sibling_workspace);
    assert!(matches!(
        service.request_evaluation(
            &"1".repeat(64),
            Uuid::new_v4(),
            Uuid::new_v4(),
            &"2".repeat(64),
            Some(&target),
        ),
        Err(Error::EvidenceUnavailable)
    ));
    assert_eq!((counts(&target), counts(&sibling)), before);
    assert_eq!(target.receipt.metadata().unwrap().len(), 0);
    assert_eq!(sibling.receipt.metadata().unwrap().len(), 0);
}
