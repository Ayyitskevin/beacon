//! Successor admission controls. The donor-backed cases need the pinned synthetic seed compiled in
//! (`BEACON_SYNTHETIC_REVIEW_SEED`, `_SHA256`) and its selectors at runtime
//! (`BEACON_SUCCESSOR_TEST_SELECTORS`); they are ignored in the ordinary feature suite.
use std::sync::Barrier;
use std::sync::atomic::{AtomicBool, Ordering};
use std::{
    io::{Read, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
};

use super::successor::{SuccessorGrant, SuccessorLink, changed, verify_link};
use super::*;
use crate::{AccessOrigin, LocalErrorCode, LocalTransportError, SecretString};

const PASSWORD: &str = "a long local passphrase";
const REASON: &str = "explicit successor fixture";

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("succ-{}", Uuid::new_v4().simple()));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn identity_for_test() -> RequestIdentity {
    RequestIdentity {
        workspace: Uuid::from_u128(1),
        mission: Uuid::from_u128(2),
        project: Uuid::from_u128(3),
        manifest: Digest::of(crate::outcome::CANONICALIZER, b"manifest"),
        artifact: Digest::of(crate::artifact::CANONICALIZER, b"artifact"),
        content: Digest::of(RAW, b"content"),
        author: Uuid::from_u128(4),
        evaluator: Uuid::from_u128(5),
        configuration: Uuid::from_u128(6),
        rubric: Digest::of(RAW, b"rubric"),
    }
}

fn grant_text(store: FileIdentity, grant_id: Uuid, overrides: Value) -> String {
    let identity = identity_for_test();
    let mut grant = json!({
        "version": 1, "grantId": grant_id, "store": store,
        "predecessor": {"attemptId": Uuid::from_u128(9), "requestKey": "a".repeat(64),
                        "acceptanceDigest": "b".repeat(64)},
        "workspaceId": identity.workspace, "missionId": identity.mission,
        "manifestDigest": identity.manifest.value, "artifactDigest": identity.artifact.value,
        "authorResidentId": identity.author, "evaluatorResidentId": identity.evaluator,
        "evaluatorConfigurationId": identity.configuration, "activationId": Uuid::from_u128(7),
        "rubricDigest": identity.rubric.value,
    });
    let fields = grant.as_object_mut().unwrap();
    for (name, value) in overrides.as_object().unwrap() {
        if value.is_null() {
            fields.remove(name);
        } else {
            fields.insert(name.clone(), value.clone());
        }
    }
    grant.to_string()
}

#[test]
fn successor_grant_is_bound_to_one_store_and_a_distinct_grant() {
    let store = FileIdentity {
        device: 1,
        inode: 2,
    };
    let id = Uuid::from_u128(77);
    assert!(SuccessorGrant::parse(&grant_text(store, id, json!({})), store, None).is_ok());
    let other_store = FileIdentity {
        device: 1,
        inode: 3,
    };
    let original = SyntheticGrant {
        version: 1,
        grant_id: id,
        store,
        workspace_id: Uuid::from_u128(1),
        mission_id: Uuid::from_u128(2),
        manifest_digest: "c".repeat(64),
        artifact_digest: "c".repeat(64),
        author_resident_id: Uuid::from_u128(4),
        evaluator_resident_id: Uuid::from_u128(5),
        evaluator_configuration_id: Uuid::from_u128(6),
        activation_id: Uuid::from_u128(7),
        rubric_digest: "c".repeat(64),
        accept_unclosed: true,
    };
    let refused = [
        (grant_text(other_store, id, json!({})), None),
        (grant_text(store, id, json!({})), Some(&original)),
        (grant_text(store, Uuid::nil(), json!({})), None),
        (grant_text(store, id, json!({"version": 2})), None),
        (
            grant_text(store, id, json!({"manifestDigest": "A".repeat(64)})),
            None,
        ),
        (
            grant_text(
                store,
                id,
                json!({"predecessor": {"attemptId": Uuid::nil(), "requestKey": "a".repeat(64),
                                    "acceptanceDigest": "b".repeat(64)}}),
            ),
            None,
        ),
        (
            grant_text(
                store,
                id,
                json!({"predecessor": {"attemptId": Uuid::from_u128(9),
                                    "requestKey": "a".repeat(64)}}),
            ),
            None,
        ),
        (
            grant_text(
                store,
                id,
                json!({"evaluatorResidentId": Uuid::from_u128(4)}),
            ),
            None,
        ),
        (
            grant_text(store, id, json!({"acceptUnclosed": false})),
            None,
        ),
        (grant_text(store, id, json!({"activationId": null})), None),
    ];
    for (text, original) in refused {
        assert!(
            SuccessorGrant::parse(&text, store, original).is_err(),
            "accepted {text}"
        );
    }
}

#[test]
fn original_admission_bytes_are_unchanged_and_the_link_is_frozen_when_present() {
    let identity = identity_for_test();
    let grant = SyntheticGrant {
        version: 1,
        grant_id: Uuid::from_u128(10),
        store: FileIdentity {
            device: 1,
            inode: 2,
        },
        workspace_id: identity.workspace,
        mission_id: identity.mission,
        manifest_digest: identity.manifest.value.clone(),
        artifact_digest: identity.artifact.value.clone(),
        author_resident_id: identity.author,
        evaluator_resident_id: identity.evaluator,
        evaluator_configuration_id: identity.configuration,
        activation_id: Uuid::from_u128(11),
        rubric_digest: identity.rubric.value.clone(),
        accept_unclosed: false,
    };
    let mut admission = Admission {
        grant_kind: GRANT_LABEL.to_owned(),
        grant,
        request_key: identity.key().unwrap(),
        identity,
        attempt: Uuid::from_u128(12),
        run: Uuid::from_u128(13),
        invocation: Uuid::from_u128(14),
        generation: Uuid::from_u128(15),
        purpose: PURPOSE.to_owned(),
        packet: Digest::of(RAW, b"packet"),
        request_digest: Digest::of(RAW, b"request"),
        binding_digest: Digest::of(RAW, b"binding"),
        charter_revision: 1,
        pause_generation: 0,
        requested_at_ms: 42,
        deadline_at_ms: 42 + DEADLINE_MS,
        successor: None,
    };
    let original = to_bytes(&admission).unwrap();
    let text = String::from_utf8(original.clone()).unwrap();
    assert!(text.ends_with(r#""deadlineAtMs":600042}"#), "{text}");
    assert!(!text.contains("successor"));
    let reparsed: Admission = serde_json::from_slice(&original).unwrap();
    assert_eq!(to_bytes(&reparsed).unwrap(), original);

    let link = SuccessorLink {
        predecessor_attempt: Uuid::from_u128(99),
        predecessor_request_key: "a".repeat(64),
        predecessor_admission_digest: "b".repeat(64),
        acceptance_digest: "c".repeat(64),
        changed: vec!["manifest".into()],
        duplicate_risk_confirmed: true,
    };
    assert!(link.well_formed(admission.attempt));
    admission.successor = Some(link.clone());
    let linked = to_bytes(&admission).unwrap();
    assert_ne!(
        digest_bytes(ADMISSION_CODEC, &linked),
        digest_bytes(ADMISSION_CODEC, &original)
    );
    let reparsed: Admission = serde_json::from_slice(&linked).unwrap();
    assert_eq!(reparsed.successor.as_ref(), Some(&link));
    for broken in [
        SuccessorLink {
            changed: Vec::new(),
            ..link.clone()
        },
        SuccessorLink {
            duplicate_risk_confirmed: false,
            ..link.clone()
        },
        SuccessorLink {
            predecessor_attempt: admission.attempt,
            ..link.clone()
        },
        SuccessorLink {
            acceptance_digest: "C".repeat(64),
            ..link.clone()
        },
    ] {
        assert!(!broken.well_formed(admission.attempt));
    }
}

#[test]
fn material_changes_are_named_in_a_fixed_order() {
    let before = identity_for_test();
    assert!(changed(&before, &before).is_empty());
    let after = RequestIdentity {
        mission: Uuid::from_u128(20),
        manifest: Digest::of(crate::outcome::CANONICALIZER, b"other manifest"),
        configuration: Uuid::from_u128(21),
        ..before.clone()
    };
    assert_eq!(
        changed(&before, &after),
        ["mission", "manifest", "configuration"]
    );
}

#[test]
fn a_successor_grant_cannot_open_a_root_without_closure_enrollment() {
    let fixture = Fixture::new();
    let root = fixture.0.join("trial");
    let store = SyntheticReviewStore::open_with(&root, None, false, None).unwrap();
    let identity = store.identity;
    drop(store);
    let text = grant_text(identity, Uuid::new_v4(), json!({}));
    let refused = SyntheticReviewStore::open_with(&root, None, false, Some(&text));
    assert!(refused.is_err());
    // A closure build cannot re-enroll the legacy root either; enrollment is fixed at creation.
    assert!(SyntheticReviewStore::open_with(&root, None, true, Some(&text)).is_err());
}

// ---- donor-backed controls: real owner, real scripted peer, measured counters ----

fn selectors() -> Value {
    let path = std::env::var_os("BEACON_SUCCESSOR_TEST_SELECTORS")
        .expect("BEACON_SUCCESSOR_TEST_SELECTORS names the pinned donor selectors");
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn uuid_of(value: &Value, name: &str) -> Uuid {
    value[name].as_str().unwrap().parse().unwrap()
}

fn bootstrap(store: &SyntheticReviewStore) -> Uuid {
    crate::Supervisor::bootstrap_synthetic_trial(
        crate::StartupConfig {
            store_path: store.path.clone(),
            initial_workspace_name: "Disposable synthetic review".into(),
        },
        store,
    )
    .unwrap()
    .workspace
    .id
}

fn unlocked(store: &SyntheticReviewStore) -> Arc<crate::OperatorAccountService> {
    let account = Arc::new(crate::OperatorAccountService::open_synthetic_trial(store).unwrap());
    unlock(&account);
    account
}

fn unlock(account: &crate::OperatorAccountService) {
    account
        .authenticate_password(
            SecretString::new(PASSWORD.into()),
            AccessOrigin::SameMachine,
        )
        .unwrap();
}

/// attempts, runs, invocations, transitions, receipts, events, evaluations, producers
fn counts(store: &SyntheticReviewStore) -> [i64; 8] {
    store
        .open_store_connection()
        .unwrap()
        .query_row(
            "SELECT (SELECT count(*) FROM evaluation_attempts), (SELECT count(*) FROM runs),
                    (SELECT count(*) FROM model_invocations),
                    (SELECT count(*) FROM evaluation_attempt_transitions),
                    (SELECT count(*) FROM receipts), (SELECT count(*) FROM events),
                    (SELECT count(*) FROM evaluations), (SELECT count(*) FROM evaluation_producers)",
            [],
            |row| {
                Ok([
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                ])
            },
        )
        .unwrap()
}

/// The independent peer witness: one JSON line per scripted peer acceptance.
fn peer_attempts(root: &Path) -> Vec<String> {
    fs::read_to_string(root.join("synthetic-dispatch.jsonl"))
        .unwrap_or_default()
        .lines()
        .map(|line| {
            let value: Value = serde_json::from_str(line).unwrap();
            value["attemptId"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| line.to_owned())
        })
        .collect()
}

struct Accepted {
    root: PathBuf,
    workspace: Uuid,
    grant: SyntheticGrant,
    grant_json: String,
    predecessor: Uuid,
    key: String,
    acceptance: String,
    sibling: RequestIdentity,
}

/// Real admission, a real owner loss on restart (optionally after one real peer acceptance), and
/// the owner's real explicit closure. Returns the acceptance digest read independently by SQL.
fn accepted_predecessor(fixture: &Fixture, dispatch: bool) -> Accepted {
    let picks = selectors();
    let root = fixture.0.join("trial");
    let first = SyntheticReviewStore::open_with(&root, None, true, None).unwrap();
    let workspace = bootstrap(&first);
    assert_eq!(workspace, uuid_of(&picks, "workspaceId"));
    let mut fields = picks.clone();
    let object = fields.as_object_mut().unwrap();
    object.remove("siblingManifestDigest").unwrap();
    object.insert("version".into(), json!(1));
    object.insert("grantId".into(), json!(Uuid::new_v4()));
    object.insert("store".into(), json!(first.identity));
    object.insert("acceptUnclosed".into(), json!(true));
    let grant: SyntheticGrant = serde_json::from_value(fields).unwrap();
    let grant_json = serde_json::to_string(&grant).unwrap();
    drop(first);

    let store = SyntheticReviewStore::open_with(&root, Some(&grant_json), true, None).unwrap();
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), workspace);
    let (ev, cfg) = (
        grant.evaluator_resident_id,
        grant.evaluator_configuration_id,
    );
    let key = service
        .prepare_evaluation_request(&grant.manifest_digest, ev, cfg, Some(&store))
        .unwrap();
    let (attempt, task) = admit(&service, &store, &grant.manifest_digest, ev, cfg, &key).unwrap();
    let task = task.unwrap();
    if dispatch {
        account
            .dispatch_synthetic_evaluation(
                &task.permit,
                &mut store.receipt.try_clone().unwrap(),
                &task.request,
            )
            .unwrap();
    }
    let sibling_manifest = picks["siblingManifestDigest"].as_str().unwrap().to_owned();
    let sibling = account
        .with_authenticated_store::<_, Error>(|connection, _| {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
            Ok(selected(&service, &tx, &sibling_manifest, ev, cfg)?.1)
        })
        .unwrap();
    drop((task, service, account, store));
    assert_eq!(peer_attempts(&root).len(), usize::from(dispatch));

    // Owner loss is recovered at restart; Kevin's stand-in accepts it explicitly.
    let store = SyntheticReviewStore::open_with(&root, Some(&grant_json), true, None).unwrap();
    assert_eq!(bootstrap(&store), workspace);
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), workspace);
    let loss = serde_json::to_value(
        service
            .inspect_evaluation_loss(Some(&store), attempt.attempt_id)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(loss["state"], "unconfirmed");
    assert_eq!(loss["canAccept"], true);
    assert!(loss.get("acceptanceDigest").is_none());
    let closed = service
        .close_evaluation_loss(
            Some(&store),
            attempt.attempt_id,
            loss["observedLossDigest"].as_str().unwrap(),
            REASON,
            true,
        )
        .unwrap();
    let closed = serde_json::to_value(closed).unwrap();
    assert_eq!(closed["acceptedUnclosed"], true);
    let acceptance: String = store
        .open_store_connection()
        .unwrap()
        .query_row(
            "SELECT lower(hex(sha256)) FROM evaluation_attempt_transitions
             WHERE attempt_id=?1 AND sequence=2 AND state='interrupted'",
            [attempt.attempt_id.to_string()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(closed["acceptanceDigest"], acceptance);
    assert_ne!(closed["acceptanceDigest"], loss["observedLossDigest"]);
    assert_eq!(peer_attempts(&root).len(), usize::from(dispatch));
    Accepted {
        root,
        workspace,
        grant,
        grant_json,
        predecessor: attempt.attempt_id,
        key,
        acceptance,
        sibling,
    }
}

fn successor_json(store: FileIdentity, accepted: &Accepted, acceptance: &str) -> String {
    let tuple = &accepted.sibling;
    json!({
        "version": 1, "grantId": Uuid::new_v4(), "store": store,
        "predecessor": {"attemptId": accepted.predecessor, "requestKey": accepted.key,
                        "acceptanceDigest": acceptance},
        "workspaceId": tuple.workspace, "missionId": tuple.mission,
        "manifestDigest": tuple.manifest.value, "artifactDigest": tuple.artifact.value,
        "authorResidentId": tuple.author, "evaluatorResidentId": tuple.evaluator,
        "evaluatorConfigurationId": tuple.configuration,
        "activationId": accepted.grant.activation_id, "rubricDigest": tuple.rubric.value,
    })
    .to_string()
}

fn reopen(accepted: &Accepted, successor: Option<&str>) -> SyntheticReviewStore {
    SyntheticReviewStore::open_with(&accepted.root, Some(&accepted.grant_json), true, successor)
        .unwrap()
}

#[test]
#[ignore = "needs the pinned donor seed compiled in and BEACON_SUCCESSOR_TEST_SELECTORS"]
fn successor_refusals_write_nothing_and_send_nothing() {
    let fixture = Fixture::new();
    let accepted = accepted_predecessor(&fixture, true);
    let a = &accepted;
    let (ev, cfg) = (a.sibling.evaluator, a.sibling.configuration);
    let sibling = a.sibling.manifest.value.clone();
    let primary = a.grant.manifest_digest.clone();

    // No successor grant compiled: neither prepare nor request has authority.
    let store = reopen(a, None);
    bootstrap(&store);
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), a.workspace);
    let before = counts(&store);
    let peer = peer_attempts(&a.root);
    assert!(matches!(
        service.prepare_successor_evaluation_request(
            a.predecessor,
            &a.acceptance,
            &sibling,
            ev,
            cfg,
            Some(&store)
        ),
        Err(Error::PolicyUnresolved)
    ));
    // The ordinary path never admits the successor tuple: the original grant does not name it.
    assert!(matches!(
        service.prepare_evaluation_request(&sibling, ev, cfg, Some(&store)),
        Err(Error::PolicyUnresolved)
    ));
    drop((service, account, store));

    // A grant naming a different acceptance digest is not this consent.
    let stale = successor_json(
        FileIdentity {
            ..reopen_identity(a)
        },
        a,
        &"e".repeat(64),
    );
    let store = reopen(a, Some(&stale));
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), a.workspace);
    assert!(matches!(
        service.prepare_successor_evaluation_request(
            a.predecessor,
            &a.acceptance,
            &sibling,
            ev,
            cfg,
            Some(&store)
        ),
        Err(Error::PolicyUnresolved)
    ));
    drop((service, account, store));

    let grant = successor_json(reopen_identity(a), a, &a.acceptance);
    let store = reopen(a, Some(&grant));
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), a.workspace);
    let prepared = service
        .prepare_successor_evaluation_request(
            a.predecessor,
            &a.acceptance,
            &sibling,
            ev,
            cfg,
            Some(&store),
        )
        .unwrap();
    assert_eq!(prepared.changed, ["mission", "manifest", "artifact"]);
    assert_ne!(prepared.request_key, a.key);
    let key = prepared.request_key.clone();
    let request =
        |predecessor: Uuid, acceptance: &str, manifest: &str, key: &str, confirmed: bool| {
            service.request_successor_evaluation(
                predecessor,
                acceptance,
                manifest,
                ev,
                cfg,
                key,
                confirmed,
                Some(&store),
            )
        };
    let refusals: [(&str, Result<_, Error>); 7] = [
        (
            "no duplicate-risk consent",
            request(a.predecessor, &a.acceptance, &sibling, &key, false),
        ),
        (
            "stale acceptance digest",
            request(a.predecessor, &"f".repeat(64), &sibling, &key, true),
        ),
        (
            "unknown predecessor",
            request(Uuid::new_v4(), &a.acceptance, &sibling, &key, true),
        ),
        (
            "offered key differs",
            request(a.predecessor, &a.acceptance, &sibling, &a.key, true),
        ),
        (
            "identical intent",
            request(a.predecessor, &a.acceptance, &primary, &a.key, true),
        ),
        (
            "ordinary path without predecessor",
            service
                .request_evaluation(&sibling, ev, cfg, &key, Some(&store))
                .map(|attempt| (attempt, prepared.clone())),
        ),
        (
            "forced different key",
            request(
                a.predecessor,
                &a.acceptance,
                &sibling,
                &"0".repeat(64),
                true,
            ),
        ),
    ];
    let expected = [
        "PolicyUnresolved",
        "KeyConflict",
        "AttemptNotFound",
        "KeyConflict",
        "KeyConflict",
        "PolicyUnresolved",
        "KeyConflict",
    ];
    for ((label, result), expected) in refusals.into_iter().zip(expected) {
        assert_eq!(
            result.err().map(|error| error.to_string()).as_deref(),
            Some(expected),
            "{label}"
        );
    }
    account.lock().unwrap();
    assert!(matches!(
        request(a.predecessor, &a.acceptance, &sibling, &key, true),
        Err(Error::Account(_))
    ));
    unlock(&account);
    let pause = crate::PauseService::new(Arc::clone(&account));
    pause.pause().unwrap();
    assert!(matches!(
        request(a.predecessor, &a.acceptance, &sibling, &key, true),
        Err(Error::Paused)
    ));
    // Pause itself is an Event; nothing else changed and the peer saw nothing new.
    let after = counts(&store);
    assert_eq!(&after[..5], &before[..5]);
    assert_eq!(&after[6..], &[0, 0]);
    assert_eq!(peer_attempts(&a.root), peer);
    println!(
        "refusals: before={before:?} after={after:?} peer_lines={}",
        peer.len()
    );
}

fn reopen_identity(accepted: &Accepted) -> FileIdentity {
    let store = SyntheticReviewStore::open_with(&accepted.root, None, true, None).unwrap();
    store.identity
}

#[test]
#[ignore = "needs the pinned donor seed compiled in and BEACON_SUCCESSOR_TEST_SELECTORS"]
fn successor_before_acceptance_is_an_unresolved_attempt() {
    let fixture = Fixture::new();
    let picks = selectors();
    let root = fixture.0.join("trial");
    let first = SyntheticReviewStore::open_with(&root, None, true, None).unwrap();
    let workspace = bootstrap(&first);
    let mut fields = picks.clone();
    let object = fields.as_object_mut().unwrap();
    object.remove("siblingManifestDigest").unwrap();
    object.insert("version".into(), json!(1));
    object.insert("grantId".into(), json!(Uuid::new_v4()));
    object.insert("store".into(), json!(first.identity));
    object.insert("acceptUnclosed".into(), json!(true));
    let grant: SyntheticGrant = serde_json::from_value(fields).unwrap();
    let grant_json = serde_json::to_string(&grant).unwrap();
    let identity = first.identity;
    drop(first);
    let store = SyntheticReviewStore::open_with(&root, Some(&grant_json), true, None).unwrap();
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), workspace);
    let (ev, cfg) = (
        grant.evaluator_resident_id,
        grant.evaluator_configuration_id,
    );
    let key = service
        .prepare_evaluation_request(&grant.manifest_digest, ev, cfg, Some(&store))
        .unwrap();
    let (attempt, task) = admit(&service, &store, &grant.manifest_digest, ev, cfg, &key).unwrap();
    drop((task, service, account, store));
    let sibling = picks["siblingManifestDigest"].as_str().unwrap();
    let consent = json!({
        "version": 1, "grantId": Uuid::new_v4(), "store": identity,
        "predecessor": {"attemptId": attempt.attempt_id, "requestKey": key,
                        "acceptanceDigest": "d".repeat(64)},
        "workspaceId": workspace, "missionId": Uuid::new_v4(), "manifestDigest": sibling,
        "artifactDigest": "d".repeat(64), "authorResidentId": grant.author_resident_id,
        "evaluatorResidentId": ev, "evaluatorConfigurationId": cfg,
        "activationId": grant.activation_id, "rubricDigest": grant.rubric_digest,
    })
    .to_string();
    let store =
        SyntheticReviewStore::open_with(&root, Some(&grant_json), true, Some(&consent)).unwrap();
    bootstrap(&store);
    let before = counts(&store);
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), workspace);
    assert!(matches!(
        service.request_successor_evaluation(
            attempt.attempt_id,
            &"d".repeat(64),
            sibling,
            ev,
            cfg,
            &"d".repeat(64),
            true,
            Some(&store)
        ),
        Err(Error::UnresolvedAttempt)
    ));
    assert_eq!(counts(&store), before);
    assert!(peer_attempts(&root).is_empty());
}

fn serve(
    store: Arc<SyntheticReviewStore>,
) -> (
    Arc<AtomicBool>,
    std::thread::JoinHandle<()>,
    PathBuf,
    PathBuf,
) {
    let root = store.path.parent().unwrap().to_owned();
    let (socket, token) = (root.join("beacond.sock"), root.join("client.token"));
    let config = crate::LocalServerConfig {
        store_path: store.path.clone(),
        initial_workspace_name: "Disposable synthetic review".to_owned(),
        socket_path: socket.clone(),
        auth_token_path: token.clone(),
        lock_path: root.join("control.lock"),
        local_model_endpoint: crate::LocalModelEndpoint::new("127.0.0.1:1".parse().unwrap())
            .unwrap(),
    };
    let server = crate::LocalSupervisorServer::bind_synthetic_trial(config, store).unwrap();
    let running = Arc::new(AtomicBool::new(true));
    let flag = Arc::clone(&running);
    let handle = std::thread::spawn(move || server.serve_until(flag).unwrap());
    (running, handle, socket, token)
}

fn stop(running: Arc<AtomicBool>, handle: std::thread::JoinHandle<()>, socket: &Path) {
    running.store(false, Ordering::Release);
    let _ = std::os::unix::net::UnixStream::connect(socket);
    handle.join().unwrap();
}

fn remote_code<T: std::fmt::Debug>(result: Result<T, LocalTransportError>) -> LocalErrorCode {
    match result {
        Err(LocalTransportError::Remote { code, .. }) => code,
        other => panic!("expected a remote refusal, got {other:?}"),
    }
}

fn loss_over_socket(socket: &Path, token: &Path, kind: &str, command: Value) -> Value {
    let mut stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let request =
        json!({"protocol": 1, "token": fs::read_to_string(token).unwrap(), "command": command});
    stream
        .write_all(&serde_json::to_vec(&request).unwrap())
        .unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).unwrap();
    let reply: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(reply["error"].is_null(), "{reply}");
    assert_eq!(reply["result"]["kind"], kind);
    reply["result"]["loss"].clone()
}

/// Two tuples submitted at once over the real socket: the accepted predecessor's stable key and the
/// separately granted successor, plus an identical-intent successor and the ordinary path for the
/// successor tuple. The peer witness and owner rows must show exactly one new linked admission and
/// one new peer acceptance, across overlap, restart and replay.
fn overlap_case(dispatched_before_loss: bool) {
    let fixture = Fixture::new();
    let accepted = accepted_predecessor(&fixture, dispatched_before_loss);
    let a = &accepted;
    let (ev, cfg) = (a.sibling.evaluator, a.sibling.configuration);
    let sibling = a.sibling.manifest.value.clone();
    let primary = a.grant.manifest_digest.clone();
    let grant = successor_json(reopen_identity(a), a, &a.acceptance);
    let store = Arc::new(reopen(a, Some(&grant)));
    let before = counts(&store);
    let peer_before = peer_attempts(&a.root);
    let (running, handle, socket, token) = serve(Arc::clone(&store));
    let client = crate::LocalSupervisorClient::connect(&socket, &token).unwrap();
    client
        .authenticate_password(
            SecretString::new(PASSWORD.into()),
            AccessOrigin::SameMachine,
        )
        .unwrap();
    let prepared = client
        .prepare_successor_candidate_evaluation(a.predecessor, &a.acceptance, &sibling, ev, cfg)
        .unwrap();
    assert_eq!(prepared.changed, ["mission", "manifest", "artifact"]);
    let key = prepared.request_key.clone();

    let barrier = Barrier::new(8);
    let (successors, replays, identical, ordinary) = std::thread::scope(|scope| {
        let successors = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    let client = crate::LocalSupervisorClient::connect(&socket, &token).unwrap();
                    barrier.wait();
                    client.request_successor_candidate_evaluation(
                        a.predecessor,
                        &a.acceptance,
                        &sibling,
                        ev,
                        cfg,
                        &key,
                        true,
                    )
                })
            })
            .collect::<Vec<_>>();
        let replays = (0..2)
            .map(|_| {
                scope.spawn(|| {
                    let client = crate::LocalSupervisorClient::connect(&socket, &token).unwrap();
                    barrier.wait();
                    client.request_candidate_evaluation(&primary, ev, cfg, &a.key)
                })
            })
            .collect::<Vec<_>>();
        let identical = scope.spawn(|| {
            let client = crate::LocalSupervisorClient::connect(&socket, &token).unwrap();
            barrier.wait();
            client.request_successor_candidate_evaluation(
                a.predecessor,
                &a.acceptance,
                &primary,
                ev,
                cfg,
                &a.key,
                true,
            )
        });
        let ordinary = scope.spawn(|| {
            let client = crate::LocalSupervisorClient::connect(&socket, &token).unwrap();
            barrier.wait();
            client.request_candidate_evaluation(&sibling, ev, cfg, &key)
        });
        (
            successors
                .into_iter()
                .map(|t| t.join().unwrap())
                .collect::<Vec<_>>(),
            replays
                .into_iter()
                .map(|t| t.join().unwrap())
                .collect::<Vec<_>>(),
            identical.join().unwrap(),
            ordinary.join().unwrap(),
        )
    });
    let successors = successors
        .into_iter()
        .map(Result::unwrap)
        .collect::<Vec<_>>();
    let successor_id = successors[0].0.attempt_id;
    assert_ne!(successor_id, a.predecessor);
    for (attempt, link) in &successors {
        assert_eq!(attempt.attempt_id, successor_id);
        assert_eq!(link, &prepared);
    }
    for replay in replays {
        let replay = replay.unwrap();
        assert_eq!(replay.attempt_id, a.predecessor);
        assert!(replay.accepted_unclosed);
        assert_eq!(replay.state, crate::EvaluationAttemptStateDto::Interrupted);
    }
    assert_eq!(
        remote_code(identical),
        LocalErrorCode::EvaluationRequestKeyConflict
    );
    match ordinary {
        Ok(replay) => assert_eq!(replay.attempt_id, successor_id),
        Err(error) => assert_eq!(
            remote_code::<()>(Err(error)),
            LocalErrorCode::EvaluationRequestPolicyUnresolved
        ),
    }

    let deadline = Instant::now() + Duration::from_secs(20);
    let finished = loop {
        let read = client.read_candidate_evaluation(successor_id).unwrap();
        if read.state != crate::EvaluationAttemptStateDto::Requesting {
            break read;
        }
        assert!(
            Instant::now() < deadline,
            "successor never reached a terminal state"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(
        finished.state,
        crate::EvaluationAttemptStateDto::ResponseRetained
    );
    let after = counts(&store);
    let delta: Vec<i64> = (0..8).map(|i| after[i] - before[i]).collect();
    assert_eq!(
        &delta[..5],
        &[1, 1, 1, 1, 1],
        "one linked attempt, Run, Invocation, finish, Receipt"
    );
    assert_eq!(&after[6..], &[0, 0], "no Evaluation or producer link");
    let peer_after = peer_attempts(&a.root);
    assert_eq!(peer_after.len(), peer_before.len() + 1);
    assert_eq!(peer_after.last().unwrap(), &successor_id.to_string());
    let frozen: (String, String, String) = store
        .open_store_connection()
        .unwrap()
        .query_row(
            "SELECT json_extract(CAST(canonical_bytes AS TEXT),'$.successor.predecessorAttempt'),
                    json_extract(CAST(canonical_bytes AS TEXT),'$.successor.acceptanceDigest'),
                    json_extract(CAST(canonical_bytes AS TEXT),'$.successor.predecessorRequestKey')
             FROM evaluation_attempts WHERE id=?1",
            [successor_id.to_string()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        frozen,
        (
            a.predecessor.to_string(),
            a.acceptance.clone(),
            a.key.clone()
        )
    );
    stop(running, handle, &socket);
    drop(store);

    // Restart: startup re-verifies every attempt including the link; replays send nothing.
    let store = Arc::new(reopen(a, Some(&grant)));
    let settled = counts(&store);
    let (running, handle, socket, token) = serve(Arc::clone(&store));
    let client = crate::LocalSupervisorClient::connect(&socket, &token).unwrap();
    client
        .authenticate_password(
            SecretString::new(PASSWORD.into()),
            AccessOrigin::SameMachine,
        )
        .unwrap();
    let (again, link) = client
        .request_successor_candidate_evaluation(
            a.predecessor,
            &a.acceptance,
            &sibling,
            ev,
            cfg,
            &key,
            true,
        )
        .unwrap();
    assert_eq!((again.attempt_id, link), (successor_id, prepared.clone()));
    let inspected = loss_over_socket(
        &socket,
        &token,
        "inspect_candidate_evaluation_loss",
        json!({"name": "inspect_candidate_evaluation_loss", "attemptId": a.predecessor}),
    );
    assert_eq!(inspected["attemptId"], json!(a.predecessor));
    assert_eq!(inspected["acceptanceDigest"], a.acceptance);
    assert_ne!(
        inspected["acceptanceDigest"],
        inspected["observedLossDigest"]
    );
    let closed = loss_over_socket(
        &socket,
        &token,
        "close_candidate_evaluation_loss",
        json!({"name": "close_candidate_evaluation_loss", "attemptId": a.predecessor,
          "observedLossDigest": inspected["observedLossDigest"], "reason": REASON, "confirmed": true}),
    );
    assert_eq!(closed, inspected);
    let other = loss_over_socket(
        &socket,
        &token,
        "inspect_candidate_evaluation_loss",
        json!({"name": "inspect_candidate_evaluation_loss", "attemptId": successor_id}),
    );
    assert_eq!(other["state"], "response_retained");
    assert!(other.get("acceptanceDigest").is_none());
    assert_eq!(
        client
            .prepare_successor_candidate_evaluation(a.predecessor, &a.acceptance, &sibling, ev, cfg)
            .unwrap(),
        prepared
    );
    assert_eq!(
        client
            .request_candidate_evaluation(&primary, ev, cfg, &a.key)
            .unwrap()
            .attempt_id,
        a.predecessor
    );
    stop(running, handle, &socket);
    let final_counts = counts(&store);
    assert_eq!(&final_counts[..5], &settled[..5]);
    assert_eq!(peer_attempts(&a.root), peer_after);

    // The existing successor is a valid record, but not an original predecessor. Refusal must
    // occur on that record, before another admission is read. No retained rows are fabricated.
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(account, a.workspace);
    let (refused, reads) = super::reader::observe_admission_reads(|| {
        service.prepare_successor_evaluation_request(
            successor_id,
            &a.acceptance,
            &primary,
            ev,
            cfg,
            Some(&store),
        )
    });
    assert!(matches!(refused, Err(Error::EvidenceUnavailable)));
    assert_eq!(
        reads,
        [successor_id],
        "refusal followed another predecessor link"
    );
    assert_eq!(counts(&store), final_counts);
    assert_eq!(peer_attempts(&a.root), peer_after);

    // The frozen link is re-proved on every load: any divergence from the predecessor refuses.
    let mut connection = store.open_store_connection().unwrap();
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .unwrap();
    let (held, reads) =
        super::reader::observe_admission_reads(|| load(&tx, a.workspace, successor_id));
    let held = held.unwrap().unwrap();
    assert_eq!(reads, [successor_id, a.predecessor]);
    verify_link(&tx, &held.admission).unwrap();
    let link = held.admission.successor.clone().unwrap();
    for tampered in [
        SuccessorLink {
            changed: vec!["rubric".into()],
            ..link.clone()
        },
        SuccessorLink {
            acceptance_digest: "f".repeat(64),
            ..link.clone()
        },
        SuccessorLink {
            predecessor_admission_digest: "f".repeat(64),
            ..link.clone()
        },
        SuccessorLink {
            predecessor_attempt: Uuid::new_v4(),
            ..link.clone()
        },
    ] {
        let mut admission = held.admission.clone();
        admission.successor = Some(tampered);
        assert!(matches!(
            verify_link(&tx, &admission),
            Err(Error::EvidenceUnavailable)
        ));
    }
    println!(
        "overlap(dispatched_before_loss={dispatched_before_loss}): before={before:?} after={after:?} \
         peer_before={} peer_after={} successor={successor_id} predecessor={}",
        peer_before.len(),
        peer_after.len(),
        a.predecessor
    );
}

#[test]
#[ignore = "needs the pinned donor seed compiled in and BEACON_SUCCESSOR_TEST_SELECTORS"]
fn overlapping_two_tuple_submissions_admit_one_linked_successor_after_pre_peer_loss() {
    overlap_case(false);
}

#[test]
#[ignore = "needs the pinned donor seed compiled in and BEACON_SUCCESSOR_TEST_SELECTORS"]
fn overlapping_two_tuple_submissions_admit_one_linked_successor_after_post_peer_loss() {
    overlap_case(true);
}
