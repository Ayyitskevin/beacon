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
    authenticate(&account);

    let snapshot =
        |store: &SyntheticReviewStore| counts(&store.open_store_connection().unwrap()).unwrap();
    let before = (snapshot(&target), snapshot(&sibling));
    let service = CandidateEvaluationService::new(account, sibling_workspace);
    assert_request_refused(&service, &target);
    assert_eq!((snapshot(&target), snapshot(&sibling)), before);
    assert_eq!(target.receipt.metadata().unwrap().len(), 0);
    assert_eq!(sibling.receipt.metadata().unwrap().len(), 0);
}

#[test]
fn unavailable_identity_refuses_authenticated_request_on_the_correct_file() {
    let fixture = Fixture::new();
    let store = SyntheticReviewStore::open(&fixture.0.join("trial"), None).unwrap();
    let workspace = start(&store).workspace.id;
    // unix-excl can use WAL on this same main file, but it is not the attested unix VFS.
    let connection = Connection::open_with_flags_and_vfs(
        store.path(),
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        "unix-excl",
    )
    .unwrap();
    crate::configure_store_connection(&connection).unwrap();
    let account = Arc::new(
        crate::OperatorAccountService::from_synthetic_test_connection(connection).unwrap(),
    );
    authenticate(&account);
    let before = account
        .with_authenticated_store(|connection, _| -> Result<_, Error> {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            assert_eq!(tx.path().map(Path::new), Some(store.path()));
            store.verify_inode().unwrap();
            assert_eq!(
                store.verify_connection_identity(&tx).unwrap_err().kind(),
                io::ErrorKind::Unsupported
            );
            let observed = (counts(&tx)?, tx.total_changes());
            tx.rollback()?;
            Ok(observed)
        })
        .unwrap();
    let service = CandidateEvaluationService::new(Arc::clone(&account), workspace);
    assert_request_refused(&service, &store);
    let after = account
        .with_authenticated_store(|connection, _| -> Result<_, Error> {
            Ok((counts(connection)?, connection.total_changes()))
        })
        .unwrap();
    assert_eq!(after, before);
    assert_eq!(store.receipt.metadata().unwrap().len(), 0);
}

fn authenticate(account: &crate::OperatorAccountService) {
    let password = || crate::SecretString::new("disposable identity test password".into());
    account
        .begin_password_setup(password(), password())
        .unwrap();
    account.complete_operator_setup(true).unwrap();
}

fn counts(connection: &Connection) -> rusqlite::Result<(i64, i64, i64, i64)> {
    connection.query_row(
        "SELECT (SELECT count(*) FROM evaluation_attempts), (SELECT count(*) FROM runs),
                (SELECT count(*) FROM model_invocations), (SELECT count(*) FROM events)",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
}

fn assert_request_refused(service: &CandidateEvaluationService, target: &SyntheticReviewStore) {
    assert!(matches!(
        service.request_evaluation(
            &"1".repeat(64),
            Uuid::new_v4(),
            Uuid::new_v4(),
            &"2".repeat(64),
            Some(target),
        ),
        Err(Error::EvidenceUnavailable)
    ));
}

fn grant_for_root(path: &Path, accept_unclosed: bool) -> SyntheticGrant {
    let identity = FileIdentity::from_metadata(&fs::metadata(path).unwrap());
    SyntheticGrant {
        version: 1,
        grant_id: Uuid::new_v4(),
        store: identity,
        workspace_id: Uuid::new_v4(),
        mission_id: Uuid::new_v4(),
        manifest_digest: "1".repeat(64),
        artifact_digest: "2".repeat(64),
        author_resident_id: Uuid::new_v4(),
        evaluator_resident_id: Uuid::new_v4(),
        evaluator_configuration_id: Uuid::new_v4(),
        activation_id: Uuid::new_v4(),
        rubric_digest: "3".repeat(64),
        accept_unclosed,
    }
}

#[test]
fn closure_enrollment_never_upgrades_a_prior_root_or_default_build() {
    let fixture = Fixture::new();
    let old = fixture.0.join("old");
    let store = SyntheticReviewStore::open_enrollment(&old, None, false).unwrap();
    start(&store);
    let grant = std::str::from_utf8(&to_bytes(&grant_for_root(store.path(), true)).unwrap())
        .unwrap()
        .to_owned();
    drop(store);
    let old_reader = SyntheticReviewStore::open_enrollment(&old, None, true).unwrap();
    assert!(!old_reader.closure_enrolled);
    drop(old_reader);
    assert!(SyntheticReviewStore::open_enrollment(&old, Some(&grant), true).is_err());

    let fresh = fixture.0.join("fresh");
    let store = SyntheticReviewStore::open_enrollment(&fresh, None, true).unwrap();
    start(&store);
    let grant = std::str::from_utf8(&to_bytes(&grant_for_root(store.path(), true)).unwrap())
        .unwrap()
        .to_owned();
    drop(store);
    assert!(SyntheticReviewStore::open_enrollment(&fresh, Some(&grant), false).is_err());
    let reopened = SyntheticReviewStore::open_enrollment(&fresh, Some(&grant), true).unwrap();
    assert!(reopened.closure_enrolled && reopened.grant.unwrap().accept_unclosed);
}
