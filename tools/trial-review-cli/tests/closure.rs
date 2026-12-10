use std::collections::VecDeque;
use std::fs;
use std::io::{self, Cursor, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use beacon_trial_review_cli::{
    CLOSURE_ACK_STATEMENT, CLOSURE_NO_SIDE_EFFECT_NOTICE, ClientConfig, DELIVERY_SILENCE_NOTICE,
    EvaluationLossDto, LastVerifiedObservationDto, LossCauseDto, RequestErrorClass,
    SubmitSocketMode, SupervisorGateway, TrialGateway, classify_close_loss_error,
    format_last_observation, format_loss_cause, parse_args, run_interactive,
    validate_closure_reason, verify_closed_loss,
};
use beacond::{
    AccessOrigin, AutonomyProfile, EvaluationAttemptDto, EvaluationAttemptStateDto,
    EvaluationAttemptSummaryDto, LocalErrorCode, LocalModelEndpoint, LocalServerConfig,
    LocalSupervisorClient, LocalSupervisorServer, LocalTransportError, MissionAdmissionActor,
    MissionLifecycle, MissionMemberView, MissionView, OperatorSessionPhase, OperatorSessionStatus,
    OutcomeCandidateDocumentDto, OutcomeCandidatePageDto, PreparedOutcomeCandidateDto,
    ProjectSummary, ResidentAgentView, ResidentLifecycle, ReviewPreviewDto, SecretString,
    StarterRole, initialize_local_auth_token,
};
use serde_json::{Value, json};
use uuid::Uuid;

fn digest_hex(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .subsec_nanos();
    let dir = PathBuf::from(format!(
        "/tmp/btrc-cl-{label}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).expect("chmod temp dir");
    dir
}

fn make_candidate(
    mission_id: Uuid,
    manifest_id: Uuid,
    content: &str,
) -> PreparedOutcomeCandidateDto {
    serde_json::from_value(json!({
        "missionId": mission_id,
        "appendixRequest": "policy_default",
        "appendixMode": "policy_state_not_high_impact",
        "manifestId": manifest_id,
        "manifestDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.outcome.manifest.v2",
            "value": digest_hex('a')
        },
        "candidateArtifactDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.artifact.v1",
            "value": digest_hex('b')
        },
        "candidateContentDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.raw.v1",
            "value": digest_hex('c')
        },
        "candidateContentBytes": content.len() as u64,
        "mediaType": "text/markdown; charset=utf-8"
    }))
    .expect("valid candidate")
}

fn make_document(
    candidate: &PreparedOutcomeCandidateDto,
    content: &str,
) -> OutcomeCandidateDocumentDto {
    serde_json::from_value(json!({
        "missionId": candidate.mission_id,
        "manifestId": candidate.manifest_id,
        "manifestDigest": candidate.manifest_digest,
        "candidateArtifactDigest": candidate.candidate_artifact_digest,
        "candidateContentDigest": candidate.candidate_content_digest,
        "candidateContentBytes": candidate.candidate_content_bytes,
        "mediaType": candidate.media_type,
        "candidateContentBase64": data_encoding::BASE64.encode(content.as_bytes())
    }))
    .expect("valid document")
}

fn make_preview(
    candidate: &PreparedOutcomeCandidateDto,
    author_id: Uuid,
    reviewer_id: Uuid,
    reviewer_config_id: Uuid,
) -> ReviewPreviewDto {
    serde_json::from_value(json!({
        "missionId": candidate.mission_id,
        "manifestId": candidate.manifest_id,
        "manifestDigest": candidate.manifest_digest,
        "candidateArtifactDigest": candidate.candidate_artifact_digest,
        "candidateContentDigest": candidate.candidate_content_digest,
        "candidateContentBytes": candidate.candidate_content_bytes,
        "authorResidentId": author_id,
        "prospectiveReviewerId": null,
        "reviewers": [
            {
                "residentId": reviewer_id,
                "name": "Reviewer · North",
                "admittedConfigurationId": reviewer_config_id,
                "currentConfigurationId": reviewer_config_id,
                "gaps": []
            }
        ],
        "evidence": [
            {
                "kind": "candidate_content",
                "recordIdentity": candidate.candidate_content_digest.value,
                "sha256": candidate.candidate_content_digest.value,
                "byteCount": candidate.candidate_content_bytes
            }
        ],
        "evidenceDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.review_preview.v1",
            "value": digest_hex('e')
        },
        "rubric": {
            "id": "outcome_fidelity",
            "version": 1,
            "digest": {
                "algorithm": "sha256",
                "canonicalizer": "beacon.rubric.v1",
                "value": digest_hex('f')
            }
        },
        "authority": "missing",
        "eligibility": "not_measured",
        "remotePacket": "withheld",
        "requestHistory": "history_unavailable"
    }))
    .expect("valid preview")
}

fn make_attempt(
    attempt_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    reviewer_id: Uuid,
    reviewer_config_id: Uuid,
    state: EvaluationAttemptStateDto,
    accepted_unclosed: bool,
) -> EvaluationAttemptDto {
    serde_json::from_value(json!({
        "attemptId": attempt_id,
        "missionId": candidate.mission_id,
        "manifestDigest": candidate.manifest_digest,
        "state": state,
        "acceptedUnclosed": accepted_unclosed,
        "evaluatorResidentId": reviewer_id,
        "evaluatorConfigurationId": reviewer_config_id,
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
    }))
    .expect("valid attempt")
}

#[allow(clippy::too_many_arguments)]
fn make_loss(
    workspace_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    attempt_id: Uuid,
    reviewer_id: Uuid,
    reviewer_config_id: Uuid,
    state: EvaluationAttemptStateDto,
    accepted_unclosed: bool,
    can_accept: bool,
    loss_cause: Option<&str>,
    last_obs: Option<&str>,
    loss_digest: Option<String>,
    accepted_reason: Option<&str>,
) -> EvaluationLossDto {
    serde_json::from_value(json!({
        "workspaceId": workspace_id,
        "missionId": candidate.mission_id,
        "manifestDigest": candidate.manifest_digest.value,
        "artifactDigest": candidate.candidate_artifact_digest.value,
        "evaluatorResidentId": reviewer_id,
        "evaluatorConfigurationId": reviewer_config_id,
        "requestKey": digest_hex('7'),
        "attemptId": attempt_id,
        "runId": Uuid::from_u128(50),
        "invocationId": Uuid::from_u128(51),
        "generation": Uuid::from_u128(52),
        "packetDigest": digest_hex('9'),
        "state": state,
        "acceptedUnclosed": accepted_unclosed,
        "canAccept": can_accept,
        "requestedAtMs": 1_765_200_000_000u64,
        "lostAtMs": 1_765_200_005_000u64,
        "lossCause": loss_cause,
        "observedLossDigest": loss_digest,
        "lastVerifiedObservation": last_obs,
        "acceptedAtMs": if accepted_unclosed { Some(1_765_200_010_000u64) } else { None },
        "acceptedReason": accepted_reason
    }))
    .expect("valid EvaluationLossDto")
}

struct ClosureFakeGateway {
    project: ProjectSummary,
    mission: MissionView,
    residents: Vec<ResidentAgentView>,
    candidate: PreparedOutcomeCandidateDto,
    document: OutcomeCandidateDocumentDto,
    preview: ReviewPreviewDto,
    attempts: Vec<EvaluationAttemptDto>,
    inspect_results: VecDeque<Result<EvaluationLossDto, LocalTransportError>>,
    close_results: VecDeque<Result<EvaluationLossDto, LocalTransportError>>,
    inspect_calls: Vec<Uuid>,
    close_calls: Vec<(Uuid, String, String, bool)>,
    read_calls: Vec<Uuid>,
}

impl ClosureFakeGateway {
    fn new(
        attempt_id: Uuid,
        state: EvaluationAttemptStateDto,
        accepted_unclosed: bool,
    ) -> (Self, Uuid, Uuid, Uuid, PreparedOutcomeCandidateDto) {
        let workspace_id = Uuid::from_u128(1);
        let project_id = Uuid::from_u128(2);
        let team_id = Uuid::from_u128(3);
        let mission_id = Uuid::from_u128(4);
        let manifest_id = Uuid::from_u128(5);
        let author_id = Uuid::from_u128(6);
        let author_config_id = Uuid::from_u128(7);
        let reviewer_id = Uuid::from_u128(8);
        let reviewer_config_id = Uuid::from_u128(9);

        let content = "# East Policy Default Candidate\n\nVerified outcome body.\n";
        let candidate = make_candidate(mission_id, manifest_id, content);
        let document = make_document(&candidate, content);
        let preview = make_preview(&candidate, author_id, reviewer_id, reviewer_config_id);
        let attempt = make_attempt(
            attempt_id,
            &candidate,
            reviewer_id,
            reviewer_config_id,
            state,
            accepted_unclosed,
        );

        let gw = Self {
            project: ProjectSummary {
                id: project_id,
                name: "Sample Project".to_owned(),
                charter_revision: 1,
                autonomy_profile: AutonomyProfile::Supervised,
                created_at_ms: 1_765_000_000_000,
            },
            mission: MissionView {
                id: mission_id,
                workspace_id,
                project_id,
                charter_revision: 1,
                team_id,
                desired_outcome: "East Outcome Delivery".to_owned(),
                success_conditions: vec!["Document verified".to_owned()],
                constraints: vec![],
                prohibitions: vec![],
                lifecycle: MissionLifecycle::Admitted,
                admitted_by: MissionAdmissionActor::Operator,
                admitted_at_ms: 1_765_000_001_000,
                members: vec![
                    MissionMemberView {
                        resident_id: author_id,
                        admission_configuration_id: author_config_id,
                    },
                    MissionMemberView {
                        resident_id: reviewer_id,
                        admission_configuration_id: reviewer_config_id,
                    },
                ],
            },
            residents: vec![
                ResidentAgentView {
                    id: author_id,
                    workspace_id,
                    role: StarterRole::Builder,
                    display_name: Some("South".to_owned()),
                    lifecycle: ResidentLifecycle::Active,
                    latest_decision_id: None,
                    created_at_ms: 1_765_000_000_000,
                    updated_at_ms: 1_765_000_000_000,
                },
                ResidentAgentView {
                    id: reviewer_id,
                    workspace_id,
                    role: StarterRole::Reviewer,
                    display_name: Some("North".to_owned()),
                    lifecycle: ResidentLifecycle::Active,
                    latest_decision_id: None,
                    created_at_ms: 1_765_000_000_000,
                    updated_at_ms: 1_765_000_000_000,
                },
            ],
            candidate: candidate.clone(),
            document,
            preview,
            attempts: vec![attempt],
            inspect_results: VecDeque::new(),
            close_results: VecDeque::new(),
            inspect_calls: vec![],
            close_calls: vec![],
            read_calls: vec![],
        };
        (gw, workspace_id, reviewer_id, reviewer_config_id, candidate)
    }
}

impl TrialGateway for ClosureFakeGateway {
    fn status(&mut self) -> Result<OperatorSessionStatus, LocalTransportError> {
        Ok(OperatorSessionStatus {
            phase: OperatorSessionPhase::Unlocked,
            workspace_access: true,
            operator_commands: true,
        })
    }

    fn projects(&mut self) -> Result<Vec<ProjectSummary>, LocalTransportError> {
        Ok(vec![self.project.clone()])
    }

    fn missions(&mut self, _project_id: Uuid) -> Result<Vec<MissionView>, LocalTransportError> {
        Ok(vec![self.mission.clone()])
    }

    fn residents(&mut self) -> Result<Vec<ResidentAgentView>, LocalTransportError> {
        Ok(self.residents.clone())
    }

    fn list_outcome_candidates(
        &mut self,
        _mission_id: Uuid,
        _after: Option<String>,
    ) -> Result<OutcomeCandidatePageDto, LocalTransportError> {
        Ok(OutcomeCandidatePageDto {
            candidates: vec![self.candidate.clone()],
            next_after_manifest_digest: None,
        })
    }

    fn read_outcome_candidate_document(
        &mut self,
        _manifest_digest: &str,
    ) -> Result<OutcomeCandidateDocumentDto, LocalTransportError> {
        Ok(self.document.clone())
    }

    fn review_preview(
        &mut self,
        _mission_id: Uuid,
        _manifest_digest: &str,
        _reviewer_id: Option<Uuid>,
    ) -> Result<ReviewPreviewDto, LocalTransportError> {
        Ok(self.preview.clone())
    }

    fn prepare_candidate_evaluation(
        &mut self,
        _manifest_digest: &str,
        _evaluator_resident_id: Uuid,
        _evaluator_configuration_id: Uuid,
    ) -> Result<String, LocalTransportError> {
        Ok(digest_hex('7'))
    }

    fn request_candidate_evaluation(
        &mut self,
        _manifest_digest: &str,
        _evaluator_resident_id: Uuid,
        _evaluator_configuration_id: Uuid,
        _request_key: &str,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        Ok(self.attempts[0].clone())
    }

    fn list_candidate_evaluations(
        &mut self,
        _manifest_digest: &str,
    ) -> Result<Vec<EvaluationAttemptSummaryDto>, LocalTransportError> {
        Ok(self
            .attempts
            .iter()
            .map(|a| {
                serde_json::from_value(json!({
                    "attemptId": a.attempt_id,
                    "state": a.state,
                    "acceptedUnclosed": a.accepted_unclosed,
                    "evaluatorResidentId": a.evaluator_resident_id,
                    "requestedAtMs": a.requested_at_ms,
                    "evaluationDigest": a.evaluation_digest
                }))
                .unwrap()
            })
            .collect())
    }

    fn read_candidate_evaluation(
        &mut self,
        attempt_id: Uuid,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        self.read_calls.push(attempt_id);
        self.attempts
            .iter()
            .find(|a| a.attempt_id == attempt_id)
            .cloned()
            .ok_or(LocalTransportError::Remote {
                code: LocalErrorCode::EvaluationAttemptNotFound,
                retry_after_ms: None,
            })
    }

    fn inspect_candidate_evaluation_loss(
        &mut self,
        attempt_id: Uuid,
    ) -> Result<EvaluationLossDto, LocalTransportError> {
        self.inspect_calls.push(attempt_id);
        self.inspect_results
            .pop_front()
            .expect("queued inspect_candidate_evaluation_loss result")
    }

    fn close_candidate_evaluation_loss(
        &mut self,
        attempt_id: Uuid,
        observed_loss_digest: &str,
        reason: &str,
        confirmed: bool,
    ) -> Result<EvaluationLossDto, LocalTransportError> {
        self.close_calls.push((
            attempt_id,
            observed_loss_digest.to_owned(),
            reason.to_owned(),
            confirmed,
        ));
        let res = self
            .close_results
            .pop_front()
            .expect("queued close_candidate_evaluation_loss result");
        if let Ok(closed) = &res {
            for attempt in &mut self.attempts {
                if attempt.attempt_id == attempt_id {
                    attempt.state = closed.state;
                    attempt.accepted_unclosed = closed.accepted_unclosed;
                }
            }
        }
        res
    }
}

#[test]
fn inspect_and_leave_default_makes_zero_writes_and_shows_expandable_evidence() {
    let attempt_id = Uuid::from_u128(600);
    let loss_digest = digest_hex('d');
    let (mut gw, ws_id, reviewer_id, reviewer_cfg, candidate) =
        ClosureFakeGateway::new(attempt_id, EvaluationAttemptStateDto::Unconfirmed, false);
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(loss_digest.clone()),
        None,
    )));

    // Project 1 -> Mission 1 -> Candidate 1 -> Action 5 -> Attempt 1 ->
    // 'e' (expand evidence IDs) -> '' (blank Enter = Leave unconfirmed default) -> 'q'
    let mut input = Cursor::new(b"1\n1\n1\n5\n1\ne\n\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("inspect & leave succeeds");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains("Check Original Request"));
    assert!(text.contains("No observation retained"));
    assert!(text.contains(DELIVERY_SILENCE_NOTICE));
    assert!(text.contains("Supervisor lost before terminal retention"));
    assert!(
        !text.to_lowercase().contains("lease expired"),
        "supervisor_lost must never be labeled lease expired"
    );
    assert!(text.contains(&ws_id.to_string()));
    assert!(text.contains(&loss_digest));
    assert!(text.contains(&Uuid::from_u128(50).to_string())); // runId
    assert!(text.contains(&Uuid::from_u128(51).to_string())); // invocationId
    assert!(text.contains(&Uuid::from_u128(52).to_string())); // generation
    assert!(text.contains("Left attempt unchanged (no write performed)."));
    assert_eq!(gw.inspect_calls, vec![attempt_id]);
    assert!(
        gw.close_calls.is_empty(),
        "default Leave unconfirmed must make zero closure writes"
    );
}

#[test]
fn retained_false_policy_hides_accept_option_and_refuses_accept_input() {
    let attempt_id = Uuid::from_u128(601);
    let loss_digest = digest_hex('d');
    let (mut gw, ws_id, reviewer_id, reviewer_cfg, candidate) =
        ClosureFakeGateway::new(attempt_id, EvaluationAttemptStateDto::Unconfirmed, false);
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        false, // retained admission policy acceptUnclosed=false
        Some("supervisor_lost"),
        Some("headers_retained"),
        Some(loss_digest),
        None,
    )));

    // Project 1 -> Mission 1 -> Candidate 1 -> Action 5 -> Attempt 1 -> try 'a' -> 'l' -> 'q'
    let mut input = Cursor::new(b"1\n1\n1\n5\n1\na\nl\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("false policy handled");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains("Local closure is NOT permitted"));
    assert!(text.contains("Headers retained"));
    assert!(!text.contains("a. Accept uncertainty and close locally"));
    assert!(text.contains("Local closure is not permitted for this attempt"));
    assert!(
        gw.close_calls.is_empty(),
        "canAccept=false must never send close_candidate_evaluation_loss"
    );
}

#[test]
fn explicit_accept_validates_reason_requires_accept_keyword_and_closes_once() {
    let attempt_id = Uuid::from_u128(602);
    let loss_digest = digest_hex('d');
    let (mut gw, ws_id, reviewer_id, reviewer_cfg, candidate) =
        ClosureFakeGateway::new(attempt_id, EvaluationAttemptStateDto::Unconfirmed, false);
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        Some("task_lost"),
        Some("partial_body_retained"),
        Some(loss_digest.clone()),
        None,
    )));
    gw.close_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Interrupted,
        true,
        false,
        Some("task_lost"),
        Some("partial_body_retained"),
        Some(loss_digest.clone()),
        Some("Owner accepted local loss after crash"),
    )));

    // Try 1: 'a' + blank reason (cancels)
    // Try 2: 'a' + valid reason + 'yes' instead of 'ACCEPT' (cancels)
    // Try 3: 'a' + padded reason + 'ACCEPT' (succeeds) -> 'q'
    let mut input = Cursor::new(
        b"1\n1\n1\n5\n1\na\n   \na\nvalid reason\nyes\na\n  Owner accepted local loss after crash  \nACCEPT\nq\n"
            .as_slice(),
    );
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("explicit accept succeeds");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains(CLOSURE_ACK_STATEMENT));
    assert!(text.contains(CLOSURE_NO_SIDE_EFFECT_NOTICE));
    assert!(text.contains("Partial body retained"));
    assert!(text.contains("Closure cancelled (no reason entered)"));
    assert!(text.contains("Closure cancelled (not confirmed)"));
    assert!(text.contains("Closed Locally · Delivery Still Unknown"));
    assert!(text.contains("acceptedUnclosed=true, canAccept=false"));
    assert!(text.contains("Recorded acceptance reason: Owner accepted local loss after crash"));

    assert_eq!(gw.close_calls.len(), 1);
    assert_eq!(
        gw.close_calls[0],
        (
            attempt_id,
            loss_digest,
            "Owner accepted local loss after crash".to_owned(),
            true
        )
    );
}

#[test]
fn missing_reply_on_close_recovers_honestly_via_refetch_when_already_committed() {
    let attempt_id = Uuid::from_u128(603);
    let loss_digest = digest_hex('d');
    let (mut gw, ws_id, reviewer_id, reviewer_cfg, candidate) =
        ClosureFakeGateway::new(attempt_id, EvaluationAttemptStateDto::Unconfirmed, false);
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(loss_digest.clone()),
        None,
    )));
    // Close drops reply after commit (EOF).
    gw.close_results
        .push_back(Err(LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "suppressed close ack",
        ))));
    // Refetch sees the already-committed closure.
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Interrupted,
        true,
        false,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(loss_digest),
        Some("Accepted after lost reply"),
    )));

    // Action 5 -> Attempt 1 -> 'a' -> reason -> 'ACCEPT' -> EOF -> Recovery 1 (Refetch) -> 'q'
    let mut input =
        Cursor::new(b"1\n1\n1\n5\n1\na\nAccepted after lost reply\nACCEPT\n1\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("refetch recovery succeeds");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains("CLOSURE OUTCOME UNKNOWN — INCOMPLETE LOCAL REPLY"));
    assert!(text.contains("No automatic retry was made."));
    assert!(text.contains("Confirmed via readback: Closed locally · delivery still unknown"));
    assert_eq!(
        gw.close_calls.len(),
        1,
        "refetch recovery must not issue a second close write"
    );
}

#[test]
fn missing_reply_on_close_supports_idempotent_retry_when_still_unconfirmed() {
    let attempt_id = Uuid::from_u128(604);
    let loss_digest = digest_hex('d');
    let (mut gw, ws_id, reviewer_id, reviewer_cfg, candidate) =
        ClosureFakeGateway::new(attempt_id, EvaluationAttemptStateDto::Unconfirmed, false);
    let open_loss = make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(loss_digest.clone()),
        None,
    );
    gw.inspect_results.push_back(Ok(open_loss.clone()));
    gw.close_results
        .push_back(Err(LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "eof",
        ))));
    // Refetch still shows unconfirmed
    gw.inspect_results.push_back(Ok(open_loss));
    // Retry 2 succeeds with identical args
    gw.close_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Interrupted,
        true,
        false,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(loss_digest.clone()),
        Some("Retry identical closure"),
    )));

    // Action 5 -> Attempt 1 -> 'a' -> reason -> 'ACCEPT' -> Recovery 1 (still unconfirmed) ->
    // Recovery 2 (retry identical confirmation) -> 'q'
    let mut input =
        Cursor::new(b"1\n1\n1\n5\n1\na\nRetry identical closure\nACCEPT\n1\n2\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("retry recovery succeeds");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains(
        "Readback shows attempt is still unconfirmed (not closed) with the same loss digest and closure permission."
    ));
    assert!(text.contains("Closed Locally · Delivery Still Unknown"));
    assert_eq!(gw.close_calls.len(), 2);
    assert_eq!(gw.close_calls[0], gw.close_calls[1]);
    assert_eq!(gw.close_calls[0].1, loss_digest);
}

#[test]
fn stale_conflict_refetches_current_evidence_and_terminal_attempt_skips_closure() {
    // Part A: stale loss conflict refetches current evidence
    let attempt_id = Uuid::from_u128(605);
    let loss_digest = digest_hex('d');
    let (mut gw, ws_id, reviewer_id, reviewer_cfg, candidate) =
        ClosureFakeGateway::new(attempt_id, EvaluationAttemptStateDto::Unconfirmed, false);
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        None, // legacy attempt without concrete cause
        Some("none_observed"),
        Some(loss_digest.clone()),
        None,
    )));
    gw.close_results.push_back(Err(LocalTransportError::Remote {
        code: LocalErrorCode::EvaluationRequestKeyConflict,
        retry_after_ms: None,
    }));
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Interrupted,
        true,
        false,
        None,
        Some("none_observed"),
        Some(loss_digest),
        Some("Earlier accepted reason"),
    )));

    let mut input = Cursor::new(b"1\n1\n1\n5\n1\na\nConflicting reason\nACCEPT\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("stale conflict refetches");
    let text = String::from_utf8(output).expect("utf8");
    assert!(text.contains("Concrete loss cause not recorded"));
    assert!(text.contains("Refused [evaluation_request_key_conflict]"));
    assert!(text.contains("Recorded acceptance reason: Earlier accepted reason"));
    assert_eq!(gw.inspect_calls.len(), 2);

    // Part B: terminal response_retained attempt skips closure entirely
    let term_id = Uuid::from_u128(606);
    let (mut gw2, _, _, _, _) =
        ClosureFakeGateway::new(term_id, EvaluationAttemptStateDto::ResponseRetained, false);
    let mut input2 = Cursor::new(b"1\n1\n1\n5\n1\nq\n".as_slice());
    let mut output2 = Vec::new();
    run_interactive(&mut gw2, &mut input2, &mut output2).expect("terminal skips closure");
    let text2 = String::from_utf8(output2).expect("utf8");
    assert!(text2.contains("already has a verified terminal record"));
    assert!(gw2.inspect_calls.is_empty());
    assert!(gw2.close_calls.is_empty());
}

#[test]
fn reason_validation_error_classification_and_label_helpers_are_honest() {
    assert_eq!(
        validate_closure_reason("  Short operator note  ").unwrap(),
        "Short operator note"
    );
    assert!(validate_closure_reason("   ").is_err());
    assert!(validate_closure_reason(&"x".repeat(257)).is_err());
    assert!(validate_closure_reason("ok\nnewline").is_err());
    assert!(validate_closure_reason("ok\x00nul").is_err());
    assert!(validate_closure_reason(&"x".repeat(256)).is_ok());

    assert!(matches!(
        classify_close_loss_error(&LocalTransportError::Remote {
            code: LocalErrorCode::ReviewEvidenceUnavailable,
            retry_after_ms: None,
        }),
        RequestErrorClass::UnknownOutcome { .. }
    ));
    assert!(matches!(
        classify_close_loss_error(&LocalTransportError::Remote {
            code: LocalErrorCode::EvaluationRequestPolicyUnresolved,
            retry_after_ms: None,
        }),
        RequestErrorClass::DefiniteRefusal {
            code: "evaluation_request_policy_unresolved",
            ..
        }
    ));

    assert_eq!(
        format_last_observation(Some(LastVerifiedObservationDto::NoneObserved)),
        "No observation retained"
    );
    assert_eq!(
        format_last_observation(Some(LastVerifiedObservationDto::HeadersRetained)),
        "Headers retained"
    );
    assert_eq!(
        format_last_observation(Some(LastVerifiedObservationDto::PartialBodyRetained)),
        "Partial body retained"
    );
    assert!(!format_loss_cause(Some(LossCauseDto::SupervisorLost)).contains("lease expired"));
    assert!(!format_loss_cause(Some(LossCauseDto::TaskLost)).contains("lease expired"));
    assert!(!format_loss_cause(None).contains("lease expired"));
    assert!(format_loss_cause(Some(LossCauseDto::LeaseExpired)).contains("lease expired"));
}

#[test]
fn real_unix_socket_closure_wire_and_first_close_socket_and_ordinary_refusal() {
    // 1. Parse --first-close-socket
    let parsed = parse_args([
        "--runtime-dir".to_owned(),
        "/tmp/disp".to_owned(),
        "--first-close-socket".to_owned(),
        "/tmp/close-obs.sock".to_owned(),
    ])
    .expect("valid args")
    .expect("config");
    assert_eq!(
        parsed.first_close_socket,
        Some(PathBuf::from("/tmp/close-obs.sock"))
    );

    // 2. Real Unix socket wire parity & one-shot --first-close-socket ack drop + retry on primary
    let dir = temp_dir("wire");
    let token_path = dir.join("client.token");
    initialize_local_auth_token(&token_path).expect("write token");
    let primary_sock = dir.join("primary.sock");
    let observer_sock = dir.join("close-obs.sock");

    let primary_listener = UnixListener::bind(&primary_sock).expect("bind primary");
    fs::set_permissions(&primary_sock, fs::Permissions::from_mode(0o600)).expect("chmod primary");
    let observer_listener = UnixListener::bind(&observer_sock).expect("bind observer");
    fs::set_permissions(&observer_sock, fs::Permissions::from_mode(0o600)).expect("chmod obs");

    let attempt_id = Uuid::from_u128(700);
    let loss_digest = digest_hex('d');
    let base_loss = json!({
        "workspaceId": Uuid::from_u128(1),
        "missionId": Uuid::from_u128(4),
        "manifestDigest": digest_hex('a'),
        "artifactDigest": digest_hex('b'),
        "evaluatorResidentId": Uuid::from_u128(8),
        "evaluatorConfigurationId": Uuid::from_u128(9),
        "requestKey": digest_hex('7'),
        "attemptId": attempt_id,
        "runId": Uuid::from_u128(50),
        "invocationId": Uuid::from_u128(51),
        "generation": Uuid::from_u128(52),
        "packetDigest": digest_hex('9'),
        "state": "unconfirmed",
        "acceptedUnclosed": false,
        "canAccept": true,
        "requestedAtMs": 1_765_200_000_000u64,
        "lostAtMs": 1_765_200_005_000u64,
        "lossCause": "supervisor_lost",
        "observedLossDigest": loss_digest,
        "lastVerifiedObservation": "none_observed",
        "acceptedAtMs": null,
        "acceptedReason": null
    });
    let mut closed_loss = base_loss.clone();
    let seq2_acceptance_digest = digest_hex('c');
    closed_loss["state"] = json!("interrupted");
    closed_loss["acceptedUnclosed"] = json!(true);
    closed_loss["canAccept"] = json!(false);
    closed_loss["acceptanceDigest"] = json!(seq2_acceptance_digest);
    closed_loss["acceptedAtMs"] = json!(1_765_200_010_000u64);
    closed_loss["acceptedReason"] = json!("Operator confirmed local loss");

    let read_frame = |stream: &mut std::os::unix::net::UnixStream| -> Value {
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).expect("read");
        serde_json::from_slice(&buf).expect("json")
    };

    let obs_digest = loss_digest.clone();
    let obs_sock_rm = observer_sock.clone();
    let obs_thread = thread::spawn(move || {
        let (mut s, _) = observer_listener.accept().expect("obs accept");
        let env = read_frame(&mut s);
        assert_eq!(env["protocol"], 1);
        assert_eq!(env["command"]["name"], "close_candidate_evaluation_loss");
        assert_eq!(env["command"]["attemptId"], attempt_id.to_string());
        assert_eq!(env["command"]["observedLossDigest"], obs_digest);
        assert_eq!(env["command"]["reason"], "Operator confirmed local loss");
        assert_eq!(env["command"]["confirmed"], true);
        drop(s); // 0-byte EOF simulates suppressed close ack
        let _ = fs::remove_file(obs_sock_rm);
    });

    let prim_thread = thread::spawn(move || {
        // 1. inspect_candidate_evaluation_loss hits primary
        let (mut s1, _) = primary_listener.accept().expect("primary 1");
        let env1 = read_frame(&mut s1);
        assert_eq!(env1["command"]["name"], "inspect_candidate_evaluation_loss");
        assert_eq!(env1["command"]["attemptId"], attempt_id.to_string());
        let r1 = json!({
            "protocol": 1,
            "result": { "kind": "inspect_candidate_evaluation_loss", "loss": base_loss },
            "error": null
        });
        s1.write_all(&serde_json::to_vec(&r1).unwrap()).unwrap();
        drop(s1);

        // 2. retry close_candidate_evaluation_loss hits primary after observer EOF
        let (mut s2, _) = primary_listener.accept().expect("primary 2");
        let env2 = read_frame(&mut s2);
        assert_eq!(env2["command"]["name"], "close_candidate_evaluation_loss");
        assert_eq!(env2["command"]["confirmed"], true);
        let r2 = json!({
            "protocol": 1,
            "result": { "kind": "close_candidate_evaluation_loss", "loss": closed_loss },
            "error": null
        });
        s2.write_all(&serde_json::to_vec(&r2).unwrap()).unwrap();
        drop(s2);
    });

    let mut gw = SupervisorGateway::new(ClientConfig {
        socket_path: primary_sock.clone(),
        auth_token_path: token_path.clone(),
        submit_socket: SubmitSocketMode::Primary,
        first_close_socket: Some(observer_sock.clone()),
        first_successor_socket: None,
    });

    let inspected = gw
        .inspect_candidate_evaluation_loss(attempt_id)
        .expect("inspect succeeds");
    assert!(inspected.can_accept);
    assert_eq!(inspected.loss_cause, Some(LossCauseDto::SupervisorLost));
    assert_eq!(inspected.acceptance_digest, None);

    let first_close_err = gw
        .close_candidate_evaluation_loss(
            attempt_id,
            &loss_digest,
            "Operator confirmed local loss",
            true,
        )
        .expect_err("observer EOF must error");
    assert!(matches!(
        classify_close_loss_error(&first_close_err),
        RequestErrorClass::UnknownOutcome { .. }
    ));
    obs_thread.join().expect("obs done");

    let retried = gw
        .close_candidate_evaluation_loss(
            attempt_id,
            &loss_digest,
            "Operator confirmed local loss",
            true,
        )
        .expect("retry succeeds on primary socket");
    assert_eq!(retried.state, EvaluationAttemptStateDto::Interrupted);
    assert!(retried.accepted_unclosed);
    assert!(!retried.can_accept);
    assert_eq!(
        retried.acceptance_digest.as_deref(),
        Some(seq2_acceptance_digest.as_str())
    );
    prim_thread.join().expect("primary done");
    let _ = fs::remove_dir_all(&dir);

    // 3. Ordinary default LocalSupervisorServer keeps fixture closure commands closed.
    let ord_dir = temp_dir("ord-closed");
    let server = LocalSupervisorServer::bind(LocalServerConfig {
        store_path: ord_dir.join("beacon.sqlite3"),
        initial_workspace_name: "OrdinaryClosureClosed".to_owned(),
        socket_path: ord_dir.join("beacond.sock"),
        auth_token_path: ord_dir.join("client.token"),
        lock_path: ord_dir.join("beacond.lock"),
        local_model_endpoint: LocalModelEndpoint::ollama_default(),
    })
    .expect("bind ordinary");
    let running = Arc::new(AtomicBool::new(true));
    let r_srv = Arc::clone(&running);
    let srv_thread = thread::spawn(move || server.serve_until(r_srv));

    let client =
        LocalSupervisorClient::connect(ord_dir.join("beacond.sock"), ord_dir.join("client.token"))
            .expect("connect");
    let pw = "ordinary-closed-passphrase-2026";
    let _ = client
        .begin_password_setup(SecretString::new(pw.into()), SecretString::new(pw.into()))
        .expect("setup");
    client.complete_operator_setup(true).expect("complete");
    client
        .authenticate_password(SecretString::new(pw.into()), AccessOrigin::SameMachine)
        .expect("unlock");

    let mut ord_gw = SupervisorGateway::new(ClientConfig {
        socket_path: ord_dir.join("beacond.sock"),
        auth_token_path: ord_dir.join("client.token"),
        submit_socket: SubmitSocketMode::Primary,
        first_close_socket: None,
        first_successor_socket: None,
    });
    let inspect_err = ord_gw
        .inspect_candidate_evaluation_loss(attempt_id)
        .expect_err("ordinary server must refuse fixture inspect");
    assert!(matches!(
        inspect_err,
        LocalTransportError::Remote {
            code: LocalErrorCode::ProtocolError | LocalErrorCode::EvaluationRequestPolicyUnresolved,
            ..
        }
    ));
    let close_err = ord_gw
        .close_candidate_evaluation_loss(attempt_id, &loss_digest, "no-op", true)
        .expect_err("ordinary server must refuse fixture close");
    assert!(matches!(
        close_err,
        LocalTransportError::Remote {
            code: LocalErrorCode::ProtocolError | LocalErrorCode::EvaluationRequestPolicyUnresolved,
            ..
        }
    ));

    running.store(false, Ordering::SeqCst);
    let _ = ord_gw.status();
    thread::sleep(Duration::from_millis(50));
    let _ = srv_thread.join();
    let _ = fs::remove_dir_all(&ord_dir);
}

#[test]
fn immediate_close_rejects_mismatched_reason_and_missing_accepted_timestamp() {
    let attempt_id = Uuid::from_u128(610);
    let loss_digest = digest_hex('d');
    let (mut gw, ws_id, reviewer_id, reviewer_cfg, candidate) =
        ClosureFakeGateway::new(attempt_id, EvaluationAttemptStateDto::Unconfirmed, false);
    let open_loss = make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(loss_digest.clone()),
        None,
    );
    // Same attempt, same loss digest, but server returned a DIFFERENT acceptedReason.
    let mismatched_reason = make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Interrupted,
        true,
        false,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(loss_digest.clone()),
        Some("Different prior reason"),
    );
    // Missing acceptedAtMs even when acceptedReason matches.
    let mut missing_timestamp = make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Interrupted,
        true,
        false,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(loss_digest.clone()),
        Some("Confirmed operator reason"),
    );
    missing_timestamp.accepted_at_ms = None;

    assert!(
        verify_closed_loss(
            candidate.mission_id,
            &candidate,
            attempt_id,
            &loss_digest,
            "Confirmed operator reason",
            &mismatched_reason,
        )
        .is_err()
    );
    assert!(
        verify_closed_loss(
            candidate.mission_id,
            &candidate,
            attempt_id,
            &loss_digest,
            "Confirmed operator reason",
            &missing_timestamp,
        )
        .is_err()
    );

    gw.inspect_results.push_back(Ok(open_loss));
    gw.close_results.push_back(Ok(mismatched_reason));
    gw.close_results.push_back(Ok(missing_timestamp));

    let mut input = Cursor::new(
        b"1\n1\n1\n5\n1\na\nConfirmed operator reason\nACCEPT\na\nConfirmed operator reason\nACCEPT\nq\n"
            .as_slice(),
    );
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("interactive completes");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains(
        "Refused mismatched closure reply: closed loss reply acceptedReason disagreed with confirmed reason"
    ));
    assert!(
        text.contains(
            "Refused mismatched closure reply: closed loss reply is missing acceptedAtMs"
        )
    );
    assert!(!text.contains("Closed Locally · Delivery Still Unknown"));
}

#[test]
fn ambiguous_reply_readback_stops_old_retry_when_digest_or_permission_changes() {
    // Part A: refreshed loss digest changed -> stop old confirmation, do NOT offer retry.
    let attempt_id = Uuid::from_u128(611);
    let old_digest = digest_hex('a');
    let new_digest = digest_hex('b');
    let (mut gw, ws_id, reviewer_id, reviewer_cfg, candidate) =
        ClosureFakeGateway::new(attempt_id, EvaluationAttemptStateDto::Unconfirmed, false);
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(old_digest.clone()),
        None,
    )));
    gw.close_results
        .push_back(Err(LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "eof",
        ))));
    gw.inspect_results.push_back(Ok(make_loss(
        ws_id,
        &candidate,
        attempt_id,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        Some("supervisor_lost"),
        Some("none_observed"),
        Some(new_digest),
        None,
    )));

    // Action 5 -> Attempt 1 -> 'a' -> reason -> 'ACCEPT' -> Recovery 1 (refetch) -> immediately exits recovery -> 'q'
    let mut input = Cursor::new(b"1\n1\n1\n5\n1\na\nStale digest case\nACCEPT\n1\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("digest drift handled");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains("stopping prior confirmation without offering an old retry"));
    assert!(!text.contains("Choose 2 to retry the identical confirmation"));
    assert_eq!(gw.close_calls.len(), 1);

    // Part B: refreshed canAccept flipped to false -> stop old confirmation, hide 'a' afterwards.
    let attempt_id_b = Uuid::from_u128(612);
    let (mut gw_b, ws_id_b, reviewer_id_b, reviewer_cfg_b, candidate_b) =
        ClosureFakeGateway::new(attempt_id_b, EvaluationAttemptStateDto::Unconfirmed, false);
    gw_b.inspect_results.push_back(Ok(make_loss(
        ws_id_b,
        &candidate_b,
        attempt_id_b,
        reviewer_id_b,
        reviewer_cfg_b,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        true,
        Some("task_lost"),
        Some("none_observed"),
        Some(old_digest.clone()),
        None,
    )));
    gw_b.close_results
        .push_back(Err(LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "eof",
        ))));
    gw_b.inspect_results.push_back(Ok(make_loss(
        ws_id_b,
        &candidate_b,
        attempt_id_b,
        reviewer_id_b,
        reviewer_cfg_b,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
        false, // permission revoked / false
        Some("task_lost"),
        Some("none_observed"),
        Some(old_digest),
        None,
    )));

    let mut input_b =
        Cursor::new(b"1\n1\n1\n5\n1\na\nPermission revoked case\nACCEPT\n1\nq\n".as_slice());
    let mut output_b = Vec::new();
    run_interactive(&mut gw_b, &mut input_b, &mut output_b).expect("permission drift handled");
    let text_b = String::from_utf8(output_b).expect("utf8");

    assert!(text_b.contains("stopping prior confirmation without offering an old retry"));
    assert!(!text_b.contains("Choose 2 to retry the identical confirmation"));
    assert_eq!(gw_b.close_calls.len(), 1);
}
