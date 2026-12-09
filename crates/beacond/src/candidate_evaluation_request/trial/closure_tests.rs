use super::*;
use crate::model_invocation::{Appended, InvocationObservationV1, TransportObservation};
use crate::model_invocation_store::append_observation_within;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("closure-owner-{}", Uuid::new_v4()));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn bootstrap(store: &SyntheticReviewStore) -> Uuid {
    crate::Supervisor::bootstrap_synthetic_trial(
        crate::StartupConfig {
            store_path: store.path.clone(),
            initial_workspace_name: "Private closure control".into(),
        },
        store,
    )
    .unwrap()
    .workspace
    .id
}

fn open(root: &Path, grant: Option<&str>) -> SyntheticReviewStore {
    SyntheticReviewStore::open_enrollment(root, grant, true).unwrap()
}

fn unlocked(store: &SyntheticReviewStore) -> Arc<crate::OperatorAccountService> {
    let account = Arc::new(crate::OperatorAccountService::open_synthetic_trial(store).unwrap());
    unlock(&account);
    account
}

fn unlock(account: &crate::OperatorAccountService) {
    let password = crate::SecretString::new("a long local passphrase".into());
    assert_eq!(
        account
            .authenticate_password(password, crate::AccessOrigin::SameMachine)
            .unwrap()
            .phase,
        crate::OperatorSessionPhase::Unlocked
    );
}

fn output(reply: closure::EvaluationLossView) -> Value {
    serde_json::to_value(reply).unwrap()
}

fn counts(account: &crate::OperatorAccountService) -> [i64; 9] {
    account.with_authenticated_store::<_, Error>(|connection, _| Ok(connection.query_row(
        "SELECT (SELECT count(*) FROM evaluation_attempts), (SELECT count(*) FROM runs),
                (SELECT count(*) FROM model_invocations), (SELECT count(*) FROM model_invocation_observations),
                (SELECT count(*) FROM evaluation_attempt_transitions), (SELECT count(*) FROM receipts),
                (SELECT count(*) FROM events), (SELECT count(*) FROM evaluations),
                (SELECT count(*) FROM evaluation_producers)", [],
        |row| Ok([row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?,
            row.get(6)?, row.get(7)?, row.get(8)?]),
    )?)).unwrap()
}

fn grant_for(store: &SyntheticReviewStore, accept_unclosed: bool) -> SyntheticGrant {
    let selectors = std::env::var_os("BEACON_CLOSURE_TEST_SELECTORS")
        .expect("the pinned synthetic donor selectors");
    let mut fields: Value = serde_json::from_slice(&fs::read(selectors).unwrap()).unwrap();
    let obj = fields.as_object_mut().unwrap();
    assert!(obj.remove("siblingManifestDigest").is_some());
    obj.insert("version".into(), json!(1));
    obj.insert("grantId".into(), json!(Uuid::new_v4()));
    obj.insert("store".into(), json!(store.identity));
    obj.insert("acceptUnclosed".into(), json!(accept_unclosed));
    serde_json::from_value(fields).unwrap()
}

/// Deterministic owner-shutdown control. Admission and optional peer call are real. For the C1
/// partial-history controls the test deliberately retains only the known fixture response head or
/// head plus prefix through the real C1 owner, and stops before terminal accounting.
fn run_loss_case(accept: bool, dispatch: bool, observation_count: u32) {
    let fixture = Fixture::new();
    let root = fixture.0.join("trial");
    let first = open(&root, None);
    let workspace = bootstrap(&first);
    let grant = grant_for(&first, accept);
    let grant_json = serde_json::to_string(&grant).unwrap();
    drop(first);
    let store = open(&root, Some(&grant_json));
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), workspace);
    let prepare = |service: &CandidateEvaluationService, store: &SyntheticReviewStore| {
        service
            .prepare_evaluation_request(
                &grant.manifest_digest,
                grant.evaluator_resident_id,
                grant.evaluator_configuration_id,
                Some(store),
            )
            .unwrap()
    };
    let key = prepare(&service, &store);
    let (attempt, task) = admit(
        &service,
        &store,
        &grant.manifest_digest,
        grant.evaluator_resident_id,
        grant.evaluator_configuration_id,
        &key,
    )
    .unwrap();
    let task = task.unwrap();
    let pending = output(
        service
            .inspect_evaluation_loss(Some(&store), attempt.attempt_id)
            .unwrap(),
    );
    assert_eq!(pending["state"], "requesting");
    assert_eq!(pending["canAccept"], false);
    assert!(matches!(
        service.close_evaluation_loss(
            Some(&store),
            attempt.attempt_id,
            &"7".repeat(64),
            "explicit review",
            true
        ),
        Err(Error::PolicyUnresolved | Error::UnresolvedAttempt)
    ));
    if dispatch {
        let bytes = account
            .dispatch_synthetic_evaluation(
                &task.permit,
                &mut store.receipt.try_clone().unwrap(),
                &task.request,
            )
            .unwrap();
        if observation_count > 0 {
            account
                .with_authenticated_store::<_, Error>(|connection, now| {
                    let tx =
                        connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    task.permit.verify_on_connection(&account, &tx)?;
                    let details = [
                        TransportObservation::Headers {
                            status: 200,
                            headers: Vec::new(),
                        },
                        TransportObservation::BodyPrefix {
                            bytes: bytes[..16].to_vec(),
                        },
                    ];
                    for (index, observation) in details
                        .into_iter()
                        .take(observation_count as usize)
                        .enumerate()
                    {
                        let sequence = index as u32 + 1;
                        assert_eq!(
                            append_observation_within(
                                &tx,
                                workspace,
                                InvocationObservationV1 {
                                    invocation_id: task.permit.admission.invocation,
                                    sequence,
                                    observation,
                                },
                                now
                            )
                            .unwrap(),
                            Appended::Recorded { sequence }
                        );
                    }
                    tx.commit()?;
                    Ok(())
                })
                .unwrap();
        }
    }
    let peer = root.join("synthetic-dispatch.jsonl");
    let seen = fs::read_to_string(&peer).unwrap();
    assert_eq!(seen.lines().count(), usize::from(dispatch));
    drop((task, service, account, store));

    let store = open(&root, Some(&grant_json));
    assert_eq!(bootstrap(&store), workspace);
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), workspace);
    let inspect = || {
        output(
            service
                .inspect_evaluation_loss(Some(&store), attempt.attempt_id)
                .unwrap(),
        )
    };
    let before = inspect();
    assert_eq!(before["state"], "unconfirmed");
    assert_eq!(before["canAccept"], accept);
    assert_eq!(before["lossCause"], "supervisor_lost");
    assert_eq!(
        before["lastVerifiedObservation"],
        ["none_observed", "headers_retained", "partial_body_retained"][observation_count as usize]
    );
    let digest = before["observedLossDigest"].as_str().unwrap();
    let close = |digest, reason, confirmed| {
        service
            .close_evaluation_loss(Some(&store), attempt.attempt_id, digest, reason, confirmed)
            .map(output)
    };
    let baseline = counts(&account);
    assert_eq!(
        &baseline[..6],
        &[1, 1, 1, i64::from(observation_count), 1, 0]
    );
    assert_eq!(&baseline[7..], &[0, 0]);
    if !accept {
        assert!(matches!(
            close(digest, "explicit review", true),
            Err(Error::PolicyUnresolved)
        ));
        assert_eq!(counts(&account), baseline);
        assert_eq!(fs::read_to_string(&peer).unwrap(), seen);
        return;
    }
    let wrong_digest = "f".repeat(64);
    for (offered, reason, confirmed) in [
        (digest, "", true),
        (digest, "explicit review", false),
        (digest, "line\nfeed", true),
        (wrong_digest.as_str(), "explicit review", true),
    ] {
        assert!(matches!(
            close(offered, reason, confirmed),
            Err(Error::KeyConflict)
        ));
    }
    assert!(matches!(
        service.inspect_evaluation_loss(Some(&store), Uuid::new_v4()),
        Err(Error::AttemptNotFound)
    ));
    account.lock().unwrap();
    assert!(matches!(
        close(digest, "explicit review", true),
        Err(Error::Account(_))
    ));
    unlock(&account);
    assert_eq!(counts(&account), baseline);
    assert_eq!(inspect(), before);
    let pause = crate::PauseService::new(Arc::clone(&account));
    pause.pause().unwrap();
    assert!(pause.resume().is_err());
    assert!(
        pause
            .resume_accepting_unresolved("do not bypass closure")
            .is_err()
    );
    let paused = counts(&account);
    let closed = std::thread::scope(|scope| {
        let contenders = (0..4)
            .map(|_| scope.spawn(|| close(digest, " explicit review ", true).unwrap()))
            .collect::<Vec<_>>();
        let replies = contenders
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect::<Vec<_>>();
        assert!(replies.iter().all(|reply| reply == &replies[0]));
        replies.into_iter().next().unwrap()
    });
    assert!(pause.is_paused().unwrap());
    assert_eq!(closed["state"], "interrupted");
    assert_eq!(closed["acceptedUnclosed"], true);
    assert_eq!(closed["canAccept"], false);
    assert_eq!(closed["acceptedReason"], "explicit review");
    assert_eq!(closed["observedLossDigest"], digest);
    assert!(matches!(
        close(digest, "different confirmation", true),
        Err(Error::KeyConflict)
    ));
    let after = counts(&account);
    assert_eq!(
        std::array::from_fn::<_, 9, _>(|i| after[i] - paused[i]),
        [0, 0, 0, 0, 1, 1, 1, 0, 0]
    );
    assert_eq!(fs::read_to_string(&peer).unwrap(), seen);
    drop((pause, service, account, store));

    let store = open(&root, Some(&grant_json));
    assert_eq!(bootstrap(&store), workspace);
    let account = unlocked(&store);
    let service = CandidateEvaluationService::new(Arc::clone(&account), workspace);
    assert_eq!(prepare(&service, &store), key);
    let recovered = service
        .request_evaluation(
            &grant.manifest_digest,
            grant.evaluator_resident_id,
            grant.evaluator_configuration_id,
            &key,
            Some(&store),
        )
        .unwrap();
    assert_eq!(recovered.attempt_id, attempt.attempt_id);
    assert!(recovered.accepted_unclosed);
    assert_eq!(recovered.state, State::Interrupted);
    assert_eq!(
        output(
            service
                .close_evaluation_loss(
                    Some(&store),
                    attempt.attempt_id,
                    digest,
                    "explicit review",
                    true
                )
                .unwrap()
        ),
        closed
    );
    assert_eq!(counts(&account), after);
    assert_eq!(fs::read_to_string(&peer).unwrap(), seen);
    println!(
        "accept={accept} pre_peer={} post_peer={} observations={observation_count} counts={after:?}",
        seen.lines().count(),
        fs::read_to_string(peer).unwrap().lines().count()
    );
}

#[test]
#[ignore = "requires the pinned offline donor build and selectors; see owner/result.md"]
fn keeps_one_decision_and_never_dispatches_on_closure() {
    for (accept, dispatch, observations) in [
        (true, false, 0),
        (true, true, 0),
        (true, true, 1),
        (true, true, 2),
        (false, false, 0),
    ] {
        run_loss_case(accept, dispatch, observations);
    }
}
