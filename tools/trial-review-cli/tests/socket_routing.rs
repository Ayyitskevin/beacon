use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use beacon_trial_review_cli::{
    ClientConfig, RequestErrorClass, SubmitSocketMode, SupervisorGateway, TrialGateway,
    classify_prepare_error, classify_submit_error,
};
use beacond::{
    AccessOrigin, EvaluationAttemptStateDto, LocalErrorCode, LocalModelEndpoint, LocalServerConfig,
    LocalSupervisorClient, LocalSupervisorServer, LocalTransportError, SecretString,
    initialize_local_auth_token,
};
use serde_json::{Value, json};
use uuid::Uuid;

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .subsec_nanos();
    let dir = PathBuf::from(format!("/tmp/btrc-{label}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).expect("create temp dir");
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).expect("chmod temp dir");
    dir
}

fn digest_hex(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn read_frame(stream: &mut std::os::unix::net::UnixStream) -> Value {
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).expect("read request bytes");
    serde_json::from_slice(&bytes).expect("valid JSON request envelope")
}

#[test]
fn first_submit_socket_routes_only_first_request_and_retry_hits_primary_socket() {
    let dir = temp_dir("first-submit");
    let token_path = dir.join("client.token");
    initialize_local_auth_token(&token_path).expect("write client.token");

    let primary_sock = dir.join("primary.sock");
    let observer_sock = dir.join("observer.sock");

    let primary_listener = UnixListener::bind(&primary_sock).expect("bind primary socket");
    fs::set_permissions(&primary_sock, fs::Permissions::from_mode(0o600)).expect("chmod primary");
    let observer_listener = UnixListener::bind(&observer_sock).expect("bind observer socket");
    fs::set_permissions(&observer_sock, fs::Permissions::from_mode(0o600)).expect("chmod observer");

    let mission_id = Uuid::from_u128(10);
    let attempt_id = Uuid::from_u128(11);
    let reviewer_id = Uuid::from_u128(12);
    let config_id = Uuid::from_u128(13);
    let manifest_hex = digest_hex('a');
    let request_key = digest_hex('7');

    let attempt_json = json!({
        "attemptId": attempt_id,
        "missionId": mission_id,
        "manifestDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.outcome.manifest.v2",
            "value": manifest_hex
        },
        "state": "response_retained",
        "acceptedUnclosed": false,
        "evaluatorResidentId": reviewer_id,
        "evaluatorConfigurationId": config_id,
        "requestedAtMs": 1_765_200_000_000u64,
        "packetDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.evaluation_packet.v1",
            "value": digest_hex('9')
        },
        "responseDigest": null,
        "parserProfile": null,
        "invalidCause": null,
        "judgment": null,
        "evaluationDigest": null
    });

    // Observer thread: accepts ONE request_candidate_evaluation, verifies wire shape, then closes
    // with 0 bytes (exact ack_observer.py lost-acknowledgment behavior) and unlinks its socket.
    let observer_sock_cleanup = observer_sock.clone();
    let expected_manifest = manifest_hex.clone();
    let expected_key = request_key.clone();
    let observer_thread = thread::spawn(move || {
        let (mut stream, _) = observer_listener.accept().expect("observer accept");
        let envelope = read_frame(&mut stream);
        assert_eq!(envelope["protocol"], 1);
        assert_eq!(envelope["command"]["name"], "request_candidate_evaluation");
        assert_eq!(envelope["command"]["manifestDigest"], expected_manifest);
        assert_eq!(
            envelope["command"]["evaluatorResidentId"],
            reviewer_id.to_string()
        );
        assert_eq!(
            envelope["command"]["evaluatorConfigurationId"],
            config_id.to_string()
        );
        assert_eq!(envelope["command"]["requestKey"], expected_key);
        drop(stream);
        let _ = fs::remove_file(observer_sock_cleanup);
    });

    // Primary thread: serves (1) list_candidate_evaluations and (2) retry request_candidate_evaluation.
    let expected_key_primary = request_key.clone();
    let primary_thread = thread::spawn(move || {
        // Call 1: read-only list goes directly to primary socket, never observer.
        let (mut s1, _) = primary_listener.accept().expect("primary accept 1");
        let env1 = read_frame(&mut s1);
        assert_eq!(env1["command"]["name"], "list_candidate_evaluations");
        let resp1 = json!({
            "protocol": 1,
            "result": { "kind": "list_candidate_evaluations", "attempts": [] },
            "error": null
        });
        s1.write_all(&serde_json::to_vec(&resp1).unwrap())
            .expect("write list response");
        drop(s1);

        // Call 2: retry after lost ack hits primary socket with the exact same requestKey.
        let (mut s2, _) = primary_listener.accept().expect("primary accept 2");
        let env2 = read_frame(&mut s2);
        assert_eq!(env2["command"]["name"], "request_candidate_evaluation");
        assert_eq!(env2["command"]["requestKey"], expected_key_primary);
        let resp2 = json!({
            "protocol": 1,
            "result": { "kind": "request_candidate_evaluation", "attempt": attempt_json },
            "error": null
        });
        s2.write_all(&serde_json::to_vec(&resp2).unwrap())
            .expect("write retry response");
        drop(s2);
    });

    let mut gateway = SupervisorGateway::new(ClientConfig {
        socket_path: primary_sock.clone(),
        auth_token_path: token_path.clone(),
        submit_socket: SubmitSocketMode::FirstSubmitOnly(observer_sock.clone()),
        first_close_socket: None,
        first_successor_socket: None,
    });

    // 1. Read-only list hits primary socket.
    let listed = gateway
        .list_candidate_evaluations(&manifest_hex)
        .expect("list succeeds on primary socket");
    assert!(listed.is_empty());

    // 2. First submit hits observer socket -> suppressed reply -> classified as UnknownOutcome.
    let first_err = gateway
        .request_candidate_evaluation(&manifest_hex, reviewer_id, config_id, &request_key)
        .expect_err("observer suppressed reply must error");
    assert!(matches!(
        classify_submit_error(&first_err),
        RequestErrorClass::UnknownOutcome { .. }
    ));

    observer_thread.join().expect("observer thread finished");

    // 3. Retry with exact same requestKey routes to primary socket and recovers identical attempt.
    let recovered = gateway
        .request_candidate_evaluation(&manifest_hex, reviewer_id, config_id, &request_key)
        .expect("retry succeeds on primary socket");
    assert_eq!(recovered.attempt_id, attempt_id);
    assert_eq!(recovered.state, EvaluationAttemptStateDto::ResponseRetained);

    primary_thread.join().expect("primary thread finished");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ordinary_default_supervisor_refuses_prepare_and_request_with_policy_unresolved() {
    let dir = temp_dir("ordinary-refusal");
    let store_path = dir.join("beacon.sqlite3");
    let socket_path = dir.join("beacond.sock");
    let token_path = dir.join("client.token");
    let lock_path = dir.join("beacond.lock");

    let server = LocalSupervisorServer::bind(LocalServerConfig {
        store_path,
        initial_workspace_name: "DisposableOrdinaryTest".to_owned(),
        socket_path: socket_path.clone(),
        auth_token_path: token_path.clone(),
        lock_path,
        local_model_endpoint: LocalModelEndpoint::ollama_default(),
    })
    .expect("bind ordinary LocalSupervisorServer");

    let running = Arc::new(AtomicBool::new(true));
    let running_server = Arc::clone(&running);
    let server_thread = thread::spawn(move || server.serve_until(running_server));

    // Setup and unlock the ordinary supervisor via its public authenticated local client.
    let setup_client =
        LocalSupervisorClient::connect(&socket_path, &token_path).expect("connect setup client");
    let raw_password = "beacon-trial-passphrase-123";
    let _recovery = setup_client
        .begin_password_setup(
            SecretString::new(raw_password.to_owned()),
            SecretString::new(raw_password.to_owned()),
        )
        .expect("begin password setup");
    setup_client
        .complete_operator_setup(true)
        .expect("complete setup");
    let _status = setup_client
        .authenticate_password(
            SecretString::new(raw_password.to_owned()),
            AccessOrigin::SameMachine,
        )
        .expect("unlock ordinary supervisor");

    let mut gateway = SupervisorGateway::new(ClientConfig {
        socket_path: socket_path.clone(),
        auth_token_path: token_path.clone(),
        submit_socket: SubmitSocketMode::Primary,
        first_close_socket: None,
        first_successor_socket: None,
    });

    let manifest_hex = digest_hex('a');
    let reviewer_id = Uuid::from_u128(21);
    let config_id = Uuid::from_u128(22);
    let key = digest_hex('3');

    // Ordinary default build returns empty list and opaque absent attempt read.
    let listed = gateway
        .list_candidate_evaluations(&manifest_hex)
        .expect("list succeeds on ordinary build");
    assert!(listed.is_empty());

    let read_err = gateway
        .read_candidate_evaluation(Uuid::from_u128(99))
        .expect_err("absent attempt read must refuse");
    assert!(matches!(
        read_err,
        LocalTransportError::Remote {
            code: LocalErrorCode::EvaluationAttemptNotFound,
            ..
        }
    ));

    // Ordinary default build MUST refuse both prepare and request with PolicyUnresolved.
    let prep_err = gateway
        .prepare_candidate_evaluation(&manifest_hex, reviewer_id, config_id)
        .expect_err("ordinary build must refuse prepare");
    assert!(matches!(
        prep_err,
        LocalTransportError::Remote {
            code: LocalErrorCode::EvaluationRequestPolicyUnresolved,
            ..
        }
    ));
    assert!(matches!(
        classify_prepare_error(&prep_err),
        RequestErrorClass::DefiniteRefusal {
            code: "evaluation_request_policy_unresolved",
            ..
        }
    ));

    let req_err = gateway
        .request_candidate_evaluation(&manifest_hex, reviewer_id, config_id, &key)
        .expect_err("ordinary build must refuse request");
    assert!(matches!(
        req_err,
        LocalTransportError::Remote {
            code: LocalErrorCode::EvaluationRequestPolicyUnresolved,
            ..
        }
    ));

    running.store(false, Ordering::SeqCst);
    let _ = gateway.status();
    thread::sleep(Duration::from_millis(50));
    let _ = server_thread.join();
    let _ = fs::remove_dir_all(&dir);
}
