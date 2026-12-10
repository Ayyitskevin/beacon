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
    ClientConfig, EvaluationLossDto, EvaluationSuccessorDto, OLD_KEY_READBACK_NOTICE,
    RequestErrorClass, SUCCESSOR_CONFIRM_KEYWORD, SUCCESSOR_DUPLICATE_RISK_NOTICE,
    SubmitSocketMode, SupervisorGateway, TrialGateway, classify_prepare_successor_error,
    classify_request_successor_error, format_changed_fields, parse_args, run_interactive,
    verify_successor_dispatch_reply, verify_successor_view,
};
use beacond::{
    AccessOrigin, AutonomyProfile, EvaluationAttemptDto, EvaluationAttemptStateDto,
    EvaluationAttemptSummaryDto, LocalErrorCode, LocalModelEndpoint, LocalServerConfig,
    LocalSupervisorClient, LocalSupervisorServer, LocalTransportError, MissionAdmissionActor,
    MissionLifecycle, MissionMemberView, MissionView, OperatorSessionPhase, OperatorSessionStatus,
    OutcomeCandidateDocumentDto, OutcomeCandidatePageDto, PreparedOutcomeCandidateDto,
    ProjectSummary, ResidentAgentView, ResidentLifecycle, ReviewPreviewDto, SecretString,
    StarterRole,
};
use serde_json::{Value, json};
use uuid::Uuid;

fn digest_hex(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .subsec_nanos();
    let dir = PathBuf::from("/tmp").join(format!("b-succ-{label}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).expect("create temp dir");
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).expect("chmod 700");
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
    reviewer_a_id: Uuid,
    reviewer_a_cfg: Uuid,
    reviewer_b_id: Uuid,
    reviewer_b_cfg: Uuid,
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
                "residentId": reviewer_a_id,
                "name": "Reviewer · North",
                "admittedConfigurationId": reviewer_a_cfg,
                "currentConfigurationId": reviewer_a_cfg,
                "gaps": []
            },
            {
                "residentId": reviewer_b_id,
                "name": "Reviewer · West",
                "admittedConfigurationId": reviewer_b_cfg,
                "currentConfigurationId": reviewer_b_cfg,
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
fn make_accepted_loss(
    workspace_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    attempt_id: Uuid,
    reviewer_id: Uuid,
    reviewer_config_id: Uuid,
    request_key: &str,
    loss_digest: &str,
    acceptance_digest: Option<&str>,
    accepted_reason: &str,
) -> EvaluationLossDto {
    let mut value = json!({
        "workspaceId": workspace_id,
        "missionId": candidate.mission_id,
        "manifestDigest": candidate.manifest_digest.value,
        "artifactDigest": candidate.candidate_artifact_digest.value,
        "evaluatorResidentId": reviewer_id,
        "evaluatorConfigurationId": reviewer_config_id,
        "requestKey": request_key,
        "attemptId": attempt_id,
        "runId": Uuid::from_u128(50),
        "invocationId": Uuid::from_u128(51),
        "generation": Uuid::from_u128(52),
        "packetDigest": digest_hex('9'),
        "state": "interrupted",
        "acceptedUnclosed": true,
        "canAccept": false,
        "requestedAtMs": 1_765_200_000_000u64,
        "lostAtMs": 1_765_200_005_000u64,
        "lossCause": "supervisor_lost",
        "observedLossDigest": loss_digest,
        "lastVerifiedObservation": "none_observed",
        "acceptedAtMs": 1_765_200_010_000u64,
        "acceptedReason": accepted_reason
    });
    if let Some(digest) = acceptance_digest {
        value["acceptanceDigest"] = json!(digest);
    }
    serde_json::from_value(value).expect("valid EvaluationLossDto")
}

fn make_successor_view(
    predecessor_attempt_id: Uuid,
    predecessor_request_key: &str,
    predecessor_acceptance_digest: &str,
    new_request_key: &str,
    changed: &[&str],
) -> EvaluationSuccessorDto {
    EvaluationSuccessorDto {
        request_key: new_request_key.to_owned(),
        predecessor_attempt_id,
        predecessor_request_key: predecessor_request_key.to_owned(),
        predecessor_acceptance_digest: predecessor_acceptance_digest.to_owned(),
        changed: changed.iter().map(|s| (*s).to_owned()).collect(),
        duplicate_risk: true,
    }
}

struct SuccessorFakeGateway {
    project: ProjectSummary,
    mission: MissionView,
    residents: Vec<ResidentAgentView>,
    candidate: PreparedOutcomeCandidateDto,
    document: OutcomeCandidateDocumentDto,
    preview: ReviewPreviewDto,
    attempts: Vec<EvaluationAttemptDto>,
    prepare_original_result: Option<Result<String, LocalTransportError>>,
    request_original_result: Option<Result<EvaluationAttemptDto, LocalTransportError>>,
    inspect_results: VecDeque<Result<EvaluationLossDto, LocalTransportError>>,
    prepare_successor_results: VecDeque<Result<EvaluationSuccessorDto, LocalTransportError>>,
    request_successor_results:
        VecDeque<Result<(EvaluationAttemptDto, EvaluationSuccessorDto), LocalTransportError>>,
    inspect_calls: Vec<Uuid>,
    original_request_calls: Vec<(String, Uuid, Uuid, String)>,
    prepare_successor_calls: Vec<(Uuid, String, String, Uuid, Uuid)>,
    request_successor_calls: Vec<(Uuid, String, String, Uuid, Uuid, String, bool)>,
}

struct FixtureIds {
    workspace_id: Uuid,
    reviewer_a_id: Uuid,
    reviewer_a_cfg: Uuid,
    reviewer_b_id: Uuid,
    reviewer_b_cfg: Uuid,
    candidate: PreparedOutcomeCandidateDto,
}

impl SuccessorFakeGateway {
    fn new(
        pred_attempt_id: Uuid,
        pred_state: EvaluationAttemptStateDto,
        pred_accepted_unclosed: bool,
    ) -> (Self, FixtureIds) {
        let workspace_id = Uuid::from_u128(1);
        let project_id = Uuid::from_u128(2);
        let team_id = Uuid::from_u128(3);
        let mission_id = Uuid::from_u128(4);
        let manifest_id = Uuid::from_u128(5);
        let author_id = Uuid::from_u128(6);
        let author_cfg = Uuid::from_u128(7);
        let reviewer_a_id = Uuid::from_u128(8);
        let reviewer_a_cfg = Uuid::from_u128(9);
        let reviewer_b_id = Uuid::from_u128(10);
        let reviewer_b_cfg = Uuid::from_u128(11);

        let content = "# East Policy Default Candidate\n\nVerified outcome body.\n";
        let candidate = make_candidate(mission_id, manifest_id, content);
        let document = make_document(&candidate, content);
        let preview = make_preview(
            &candidate,
            author_id,
            reviewer_a_id,
            reviewer_a_cfg,
            reviewer_b_id,
            reviewer_b_cfg,
        );
        let pred_attempt = make_attempt(
            pred_attempt_id,
            &candidate,
            reviewer_a_id,
            reviewer_a_cfg,
            pred_state,
            pred_accepted_unclosed,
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
                        admission_configuration_id: author_cfg,
                    },
                    MissionMemberView {
                        resident_id: reviewer_a_id,
                        admission_configuration_id: reviewer_a_cfg,
                    },
                    MissionMemberView {
                        resident_id: reviewer_b_id,
                        admission_configuration_id: reviewer_b_cfg,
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
                    id: reviewer_a_id,
                    workspace_id,
                    role: StarterRole::Reviewer,
                    display_name: Some("North".to_owned()),
                    lifecycle: ResidentLifecycle::Active,
                    latest_decision_id: None,
                    created_at_ms: 1_765_000_000_000,
                    updated_at_ms: 1_765_000_000_000,
                },
                ResidentAgentView {
                    id: reviewer_b_id,
                    workspace_id,
                    role: StarterRole::Reviewer,
                    display_name: Some("West".to_owned()),
                    lifecycle: ResidentLifecycle::Active,
                    latest_decision_id: None,
                    created_at_ms: 1_765_000_000_000,
                    updated_at_ms: 1_765_000_000_000,
                },
            ],
            candidate: candidate.clone(),
            document,
            preview,
            attempts: vec![pred_attempt],
            prepare_original_result: None,
            request_original_result: None,
            inspect_results: VecDeque::new(),
            prepare_successor_results: VecDeque::new(),
            request_successor_results: VecDeque::new(),
            inspect_calls: Vec::new(),
            original_request_calls: Vec::new(),
            prepare_successor_calls: Vec::new(),
            request_successor_calls: Vec::new(),
        };

        (
            gw,
            FixtureIds {
                workspace_id,
                reviewer_a_id,
                reviewer_a_cfg,
                reviewer_b_id,
                reviewer_b_cfg,
                candidate,
            },
        )
    }
}

impl TrialGateway for SuccessorFakeGateway {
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
        _after_manifest_digest: Option<String>,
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
        self.prepare_original_result
            .take()
            .unwrap_or(Err(LocalTransportError::Remote {
                code: LocalErrorCode::EvaluationRequestPolicyUnresolved,
                retry_after_ms: None,
            }))
    }

    fn request_candidate_evaluation(
        &mut self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        request_key: &str,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        self.original_request_calls.push((
            manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key.to_owned(),
        ));
        self.request_original_result
            .take()
            .unwrap_or(Err(LocalTransportError::Remote {
                code: LocalErrorCode::EvaluationRequestPolicyUnresolved,
                retry_after_ms: None,
            }))
    }

    fn list_candidate_evaluations(
        &mut self,
        _manifest_digest: &str,
    ) -> Result<Vec<EvaluationAttemptSummaryDto>, LocalTransportError> {
        Ok(self
            .attempts
            .iter()
            .map(|a| EvaluationAttemptSummaryDto {
                attempt_id: a.attempt_id,
                state: a.state,
                accepted_unclosed: a.accepted_unclosed,
                evaluator_resident_id: a.evaluator_resident_id,
                requested_at_ms: a.requested_at_ms,
                evaluation_digest: a.evaluation_digest.clone(),
            })
            .collect())
    }

    fn read_candidate_evaluation(
        &mut self,
        attempt_id: Uuid,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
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
            .expect("queued inspect result")
    }

    fn prepare_successor_candidate_evaluation(
        &mut self,
        predecessor_attempt_id: Uuid,
        predecessor_acceptance_digest: &str,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
    ) -> Result<EvaluationSuccessorDto, LocalTransportError> {
        self.prepare_successor_calls.push((
            predecessor_attempt_id,
            predecessor_acceptance_digest.to_owned(),
            manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
        ));
        self.prepare_successor_results
            .pop_front()
            .expect("queued prepare_successor result")
    }

    fn request_successor_candidate_evaluation(
        &mut self,
        predecessor_attempt_id: Uuid,
        predecessor_acceptance_digest: &str,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        request_key: &str,
        duplicate_risk_confirmed: bool,
    ) -> Result<(EvaluationAttemptDto, EvaluationSuccessorDto), LocalTransportError> {
        self.request_successor_calls.push((
            predecessor_attempt_id,
            predecessor_acceptance_digest.to_owned(),
            manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key.to_owned(),
            duplicate_risk_confirmed,
        ));
        self.request_successor_results
            .pop_front()
            .expect("queued request_successor result")
    }
}

#[test]
fn omits_successor_when_no_accepted_unclosed_predecessor_exists() {
    let pred_id = Uuid::from_u128(701);
    let (mut gw, _) =
        SuccessorFakeGateway::new(pred_id, EvaluationAttemptStateDto::Unconfirmed, false);

    // Project 1 -> Mission 1 -> Candidate 1 -> Action 6 -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n6\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("interactive completes");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains("No accepted-unclosed predecessor review attempt exists"));
    assert!(text.contains("Linked successor admission is omitted"));
    assert!(!text.contains(SUCCESSOR_CONFIRM_KEYWORD));
    assert!(gw.inspect_calls.is_empty());
    assert!(gw.prepare_successor_calls.is_empty());
    assert!(gw.request_successor_calls.is_empty());
}

#[test]
fn refuses_and_omits_dispatch_when_no_scoped_successor_grant_or_identical_intent() {
    let pred_id = Uuid::from_u128(702);
    let pred_key = digest_hex('7');
    let loss_digest = digest_hex('d');
    let acceptance_digest = digest_hex('c');
    let (mut gw, ids) =
        SuccessorFakeGateway::new(pred_id, EvaluationAttemptStateDto::Interrupted, true);
    let loss = make_accepted_loss(
        ids.workspace_id,
        &ids.candidate,
        pred_id,
        ids.reviewer_a_id,
        ids.reviewer_a_cfg,
        &pred_key,
        &loss_digest,
        Some(&acceptance_digest),
        "Operator accepted local loss",
    );

    // 1) No scoped successor grant -> policy_unresolved
    gw.inspect_results.push_back(Ok(loss.clone()));
    gw.prepare_successor_results
        .push_back(Err(LocalTransportError::Remote {
            code: LocalErrorCode::EvaluationRequestPolicyUnresolved,
            retry_after_ms: None,
        }));
    // 2) Identical intent -> key_conflict
    gw.inspect_results.push_back(Ok(loss.clone()));
    gw.prepare_successor_results
        .push_back(Err(LocalTransportError::Remote {
            code: LocalErrorCode::EvaluationRequestKeyConflict,
            retry_after_ms: None,
        }));
    // 3) Ordinary build -> protocol_error
    gw.inspect_results.push_back(Ok(loss));
    gw.prepare_successor_results
        .push_back(Err(LocalTransportError::Remote {
            code: LocalErrorCode::ProtocolError,
            retry_after_ms: None,
        }));

    // Action 6 x3 (pick pred 1, pick reviewer 2 / 1 / 2) -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n6\n1\n2\n6\n1\n1\n6\n1\n2\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("interactive completes");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains("No scoped fixture successor grant authorizes this predecessor"));
    assert!(text.contains("Old-key retry remains readback-only"));
    assert!(text.contains("This supervisor build does not support fixture successor admission"));
    assert!(!text.contains(SUCCESSOR_CONFIRM_KEYWORD));
    assert_eq!(gw.prepare_successor_calls.len(), 3);
    assert!(gw.request_successor_calls.is_empty());
}

#[test]
fn displays_old_and_new_tuple_material_changes_duplicate_risk_and_requires_manual_confirmation() {
    let pred_id = Uuid::from_u128(703);
    let succ_id = Uuid::from_u128(704);
    let pred_key = digest_hex('7');
    let succ_key = digest_hex('8');
    let loss_digest = digest_hex('d');
    let acceptance_digest = digest_hex('c');
    let (mut gw, ids) =
        SuccessorFakeGateway::new(pred_id, EvaluationAttemptStateDto::Interrupted, true);
    let loss = make_accepted_loss(
        ids.workspace_id,
        &ids.candidate,
        pred_id,
        ids.reviewer_a_id,
        ids.reviewer_a_cfg,
        &pred_key,
        &loss_digest,
        Some(&acceptance_digest),
        "Operator accepted loss after supervisor SIGKILL",
    );
    let successor_view = make_successor_view(
        pred_id,
        &pred_key,
        &acceptance_digest,
        &succ_key,
        &["evaluator", "configuration"],
    );
    let successor_attempt = make_attempt(
        succ_id,
        &ids.candidate,
        ids.reviewer_b_id,
        ids.reviewer_b_cfg,
        EvaluationAttemptStateDto::Requesting,
        false,
    );

    // Run 1: blank Enter cancels; Run 2: "y" cancels; Run 3: exact "DISPATCH SUCCESSOR" succeeds.
    for _ in 0..3 {
        gw.inspect_results.push_back(Ok(loss.clone()));
        gw.prepare_successor_results
            .push_back(Ok(successor_view.clone()));
    }
    gw.request_successor_results
        .push_back(Ok((successor_attempt, successor_view)));

    let mut input =
        Cursor::new(b"1\n1\n1\n6\n1\n2\n\n6\n1\n2\ny\n6\n1\n2\nDISPATCH SUCCESSOR\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("successor flow succeeds");
    let text = String::from_utf8(output).expect("utf8");

    // Uses server-emitted acceptanceDigest directly with zero manual digest prompt
    assert!(!text.contains("Paste"));
    assert!(!text.contains("acceptanceDigest ["));
    // Old tuple shown
    assert!(text.contains("Old (Accepted-Unclosed Predecessor) Tuple"));
    assert!(text.contains(&format!("Predecessor Attempt ID: {pred_id}")));
    assert!(text.contains(&format!("Predecessor Request Key: {pred_key}")));
    assert!(text.contains(&format!(
        "Predecessor Acceptance Digest: {acceptance_digest}"
    )));
    assert!(text.contains("Reviewer · North"));
    assert!(text.contains("Operator accepted loss after supervisor SIGKILL"));
    // New tuple shown
    assert!(text.contains("New (Materially Different Successor) Tuple"));
    assert!(text.contains("Reviewer · West"));
    assert!(text.contains(&format!("New Successor Request Key: {succ_key}")));
    // Material changes + duplicate risk + old-key readback notice shown before dispatch
    assert!(text.contains("Reviewer (evaluator), Reviewer configuration (configuration)"));
    assert!(text.contains(SUCCESSOR_DUPLICATE_RISK_NOTICE));
    assert!(text.contains(OLD_KEY_READBACK_NOTICE));
    // First two cancelled, third dispatched once with duplicate_risk_confirmed=true
    assert!(text.contains("Successor dispatch cancelled (not confirmed). No request was sent."));
    assert!(text.contains("Linked Successor Review Request Recorded"));
    assert!(text.contains(&format!("Attempt ID: {succ_id}")));
    assert_eq!(gw.request_successor_calls.len(), 1);
    assert_eq!(
        gw.request_successor_calls[0],
        (
            pred_id,
            acceptance_digest,
            ids.candidate.manifest_digest.value,
            ids.reviewer_b_id,
            ids.reviewer_b_cfg,
            succ_key,
            true,
        )
    );
}

#[test]
fn old_key_retry_via_action_2_remains_readback_without_spawning_successor() {
    let pred_id = Uuid::from_u128(705);
    let pred_key = digest_hex('7');
    let (mut gw, ids) =
        SuccessorFakeGateway::new(pred_id, EvaluationAttemptStateDto::Interrupted, true);
    let held_pred = make_attempt(
        pred_id,
        &ids.candidate,
        ids.reviewer_a_id,
        ids.reviewer_a_cfg,
        EvaluationAttemptStateDto::Interrupted,
        true,
    );
    gw.prepare_original_result = Some(Ok(pred_key.clone()));
    gw.request_original_result = Some(Ok(held_pred));

    // Action 2 -> Reviewer 1 (original North) -> 'y' -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n2\n1\ny\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("old-key readback succeeds");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains(&format!("Attempt ID: {pred_id}")));
    assert!(
        text.contains("Interrupted (accepted unclosed local loss — no remote termination claimed)")
    );
    assert_eq!(gw.original_request_calls.len(), 1);
    assert_eq!(gw.original_request_calls[0].3, pred_key);
    assert!(gw.prepare_successor_calls.is_empty());
    assert!(gw.request_successor_calls.is_empty());
}

#[test]
fn missing_reply_on_successor_dispatch_shows_unknown_zero_auto_retry_and_same_key_replay_recovers()
{
    let pred_id = Uuid::from_u128(706);
    let succ_id = Uuid::from_u128(707);
    let pred_key = digest_hex('7');
    let succ_key = digest_hex('8');
    let loss_digest = digest_hex('d');
    let acceptance_digest = digest_hex('c');
    let (mut gw, ids) =
        SuccessorFakeGateway::new(pred_id, EvaluationAttemptStateDto::Interrupted, true);
    let loss = make_accepted_loss(
        ids.workspace_id,
        &ids.candidate,
        pred_id,
        ids.reviewer_a_id,
        ids.reviewer_a_cfg,
        &pred_key,
        &loss_digest,
        Some(&acceptance_digest),
        "Accepted before successor",
    );
    let successor_view = make_successor_view(
        pred_id,
        &pred_key,
        &acceptance_digest,
        &succ_key,
        &["evaluator"],
    );
    let successor_attempt = make_attempt(
        succ_id,
        &ids.candidate,
        ids.reviewer_b_id,
        ids.reviewer_b_cfg,
        EvaluationAttemptStateDto::Requesting,
        false,
    );

    gw.inspect_results.push_back(Ok(loss));
    gw.prepare_successor_results
        .push_back(Ok(successor_view.clone()));
    gw.request_successor_results
        .push_back(Err(LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "dropped successor ack",
        ))));
    gw.request_successor_results
        .push_back(Ok((successor_attempt, successor_view)));

    // Action 6 -> pred 1 -> rev 2 -> DISPATCH SUCCESSOR -> Recovery 2 (read-only list; still unknown)
    // -> Recovery 1 (same-key idempotent replay) -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n6\n1\n2\nDISPATCH SUCCESSOR\n2\n1\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("successor recovery succeeds");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains("SUCCESSOR OUTCOME UNKNOWN — INCOMPLETE LOCAL REPLY"));
    assert!(text.contains("No automatic retry was made."));
    assert!(text.contains(
        "recovers the existing successor if committed, or performs its first dispatch if the earlier call did not commit"
    ));
    assert!(text.contains("remains UNKNOWN until retried with the same key"));
    assert!(text.contains("Linked Successor Review Request Recorded"));
    assert_eq!(gw.request_successor_calls.len(), 2);
    assert_eq!(gw.request_successor_calls[0], gw.request_successor_calls[1]);
}

#[test]
fn missing_acceptance_digest_stops_cleanly_without_prompt_or_prepare_or_dispatch() {
    let pred_id = Uuid::from_u128(708);
    let pred_key = digest_hex('7');
    let loss_digest = digest_hex('d');
    let (mut gw, ids) =
        SuccessorFakeGateway::new(pred_id, EvaluationAttemptStateDto::Interrupted, true);
    // Simulate older supervisor response (or ineligible successor attempt) without acceptanceDigest.
    let loss_without_digest = make_accepted_loss(
        ids.workspace_id,
        &ids.candidate,
        pred_id,
        ids.reviewer_a_id,
        ids.reviewer_a_cfg,
        &pred_key,
        &loss_digest,
        None,
        "Accepted without wire acceptanceDigest",
    );
    // Also check a malformed/aliased acceptanceDigest equal to observedLossDigest is refused.
    let aliased_digest_loss = make_accepted_loss(
        ids.workspace_id,
        &ids.candidate,
        pred_id,
        ids.reviewer_a_id,
        ids.reviewer_a_cfg,
        &pred_key,
        &loss_digest,
        Some(&loss_digest),
        "Accepted with aliased digest",
    );

    gw.inspect_results.push_back(Ok(loss_without_digest));
    gw.inspect_results.push_back(Ok(aliased_digest_loss));

    // Action 6 -> pred 1 (missing acceptanceDigest -> stops immediately)
    // Action 6 -> pred 1 (aliased acceptanceDigest == observedLossDigest -> refused immediately) -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n6\n1\n6\n1\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("missing digest stops cleanly");
    let text = String::from_utf8(output).expect("utf8");

    assert!(text.contains("Successor preparation is unavailable on this supervisor build"));
    assert!(text.contains("No successor request was prepared or dispatched."));
    assert!(text.contains("acceptanceDigest matched observedLossDigest"));
    assert!(!text.contains("Paste"));
    assert!(!text.contains(SUCCESSOR_CONFIRM_KEYWORD));
    assert!(gw.prepare_successor_calls.is_empty());
    assert!(gw.request_successor_calls.is_empty());
}

#[test]
fn validator_and_error_classifier_reject_bad_replies_and_classify_honestly() {
    let pred_id = Uuid::from_u128(709);
    let succ_id = Uuid::from_u128(710);
    let mission_id = Uuid::from_u128(4);
    let candidate = make_candidate(mission_id, Uuid::from_u128(5), "# Candidate\n");
    let pred_key = digest_hex('7');
    let succ_key = digest_hex('8');
    let acceptance_digest = digest_hex('c');
    let reviewer_id = Uuid::from_u128(10);
    let reviewer_cfg = Uuid::from_u128(11);

    let mut bad_dup = make_successor_view(
        pred_id,
        &pred_key,
        &acceptance_digest,
        &succ_key,
        &["evaluator"],
    );
    bad_dup.duplicate_risk = false;
    assert!(verify_successor_view(pred_id, &acceptance_digest, &bad_dup).is_err());

    let same_key = make_successor_view(
        pred_id,
        &pred_key,
        &acceptance_digest,
        &pred_key,
        &["evaluator"],
    );
    assert!(verify_successor_view(pred_id, &acceptance_digest, &same_key).is_err());

    let empty_changed = make_successor_view(pred_id, &pred_key, &acceptance_digest, &succ_key, &[]);
    assert!(verify_successor_view(pred_id, &acceptance_digest, &empty_changed).is_err());

    let unknown_changed = make_successor_view(
        pred_id,
        &pred_key,
        &acceptance_digest,
        &succ_key,
        &["bogus"],
    );
    assert!(verify_successor_view(pred_id, &acceptance_digest, &unknown_changed).is_err());

    let dup_changed = make_successor_view(
        pred_id,
        &pred_key,
        &acceptance_digest,
        &succ_key,
        &["evaluator", "evaluator"],
    );
    assert!(verify_successor_view(pred_id, &acceptance_digest, &dup_changed).is_err());

    let good_view = make_successor_view(
        pred_id,
        &pred_key,
        &acceptance_digest,
        &succ_key,
        &["manifest", "evaluator"],
    );
    assert_eq!(
        format_changed_fields(&good_view.changed),
        "Candidate manifest (manifest), Reviewer (evaluator)"
    );

    let same_attempt = make_attempt(
        pred_id,
        &candidate,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Requesting,
        false,
    );
    assert!(
        verify_successor_dispatch_reply(
            mission_id,
            &candidate,
            reviewer_id,
            reviewer_cfg,
            pred_id,
            &pred_key,
            &acceptance_digest,
            &succ_key,
            &same_attempt,
            &good_view,
        )
        .is_err()
    );

    let good_attempt = make_attempt(
        succ_id,
        &candidate,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Requesting,
        false,
    );
    assert!(
        verify_successor_dispatch_reply(
            mission_id,
            &candidate,
            reviewer_id,
            reviewer_cfg,
            pred_id,
            &pred_key,
            &acceptance_digest,
            &succ_key,
            &good_attempt,
            &good_view,
        )
        .is_ok()
    );

    assert!(matches!(
        classify_prepare_successor_error(&LocalTransportError::Remote {
            code: LocalErrorCode::ReviewEvidenceUnavailable,
            retry_after_ms: None,
        }),
        RequestErrorClass::DefiniteRefusal { .. }
    ));
    assert!(matches!(
        classify_request_successor_error(&LocalTransportError::Remote {
            code: LocalErrorCode::ReviewEvidenceUnavailable,
            retry_after_ms: None,
        }),
        RequestErrorClass::UnknownOutcome { .. }
    ));
}

#[test]
fn real_unix_socket_successor_wire_first_successor_socket_and_ordinary_server_refusal() {
    let dir = temp_dir("wire");
    let primary_sock = dir.join("beacond.sock");
    let observer_sock = dir.join("observer-successor.sock");
    let token_path = dir.join("client.token");
    fs::write(&token_path, "test-secret-token-successor\n").expect("write token");
    fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).expect("chmod 600");

    // Verify parse_args accepts --first-successor-socket
    let parsed = parse_args([
        "--runtime-dir".to_owned(),
        dir.display().to_string(),
        "--first-successor-socket".to_owned(),
        observer_sock.display().to_string(),
    ])
    .expect("parse args")
    .expect("config");
    assert_eq!(parsed.first_successor_socket, Some(observer_sock.clone()));

    let pred_id = Uuid::from_u128(801);
    let succ_id = Uuid::from_u128(802);
    let mission_id = Uuid::from_u128(4);
    let candidate = make_candidate(mission_id, Uuid::from_u128(5), "# Wire Candidate\n");
    let reviewer_id = Uuid::from_u128(10);
    let reviewer_cfg = Uuid::from_u128(11);
    let pred_key = digest_hex('7');
    let succ_key = digest_hex('8');
    let acceptance_digest = digest_hex('c');

    let successor_json = json!({
        "requestKey": succ_key,
        "predecessorAttemptId": pred_id,
        "predecessorRequestKey": pred_key,
        "predecessorAcceptanceDigest": acceptance_digest,
        "changed": ["evaluator", "configuration"],
        "duplicateRisk": true
    });
    let attempt_dto = make_attempt(
        succ_id,
        &candidate,
        reviewer_id,
        reviewer_cfg,
        EvaluationAttemptStateDto::Requesting,
        false,
    );
    let attempt_json = serde_json::to_value(&attempt_dto).expect("attempt json");

    // Primary mock server handles 1 prepare + 1 retry request
    let primary_listener = UnixListener::bind(&primary_sock).expect("bind primary");
    let succ_clone = successor_json.clone();
    let att_clone = attempt_json.clone();
    let primary_thread = thread::spawn(move || {
        let mut seen = Vec::new();
        for _ in 0..2 {
            let (mut stream, _) = primary_listener.accept().expect("accept primary");
            let mut req_bytes = Vec::new();
            stream.read_to_end(&mut req_bytes).expect("read req");
            let req: Value = serde_json::from_slice(&req_bytes).expect("json req");
            let name = req["command"]["name"].as_str().unwrap().to_owned();
            seen.push((name.clone(), req["command"].clone()));
            let resp = if name == "prepare_successor_candidate_evaluation" {
                json!({
                    "protocol": 1,
                    "result": {
                        "kind": "prepare_successor_candidate_evaluation",
                        "successor": succ_clone
                    },
                    "error": null
                })
            } else {
                json!({
                    "protocol": 1,
                    "result": {
                        "kind": "request_successor_candidate_evaluation",
                        "attempt": att_clone,
                        "successor": succ_clone
                    },
                    "error": null
                })
            };
            stream
                .write_all(&serde_json::to_vec(&resp).unwrap())
                .expect("write resp");
        }
        seen
    });

    // Observer mock drops reply on the first request_successor_candidate_evaluation
    let observer_listener = UnixListener::bind(&observer_sock).expect("bind observer");
    let observer_thread = thread::spawn(move || {
        let (mut stream, _) = observer_listener.accept().expect("accept observer");
        let mut req_bytes = Vec::new();
        stream
            .read_to_end(&mut req_bytes)
            .expect("read observer req");
        let req: Value = serde_json::from_slice(&req_bytes).expect("observer json");
        // Drop reply without writing -> UnexpectedEof
        req["command"].clone()
    });

    let mut gw = SupervisorGateway::new(ClientConfig {
        socket_path: primary_sock.clone(),
        auth_token_path: token_path.clone(),
        submit_socket: SubmitSocketMode::Primary,
        first_close_socket: None,
        first_successor_socket: Some(observer_sock.clone()),
    });

    // 1. Prepare hits primary
    let prepared = gw
        .prepare_successor_candidate_evaluation(
            pred_id,
            &acceptance_digest,
            &candidate.manifest_digest.value,
            reviewer_id,
            reviewer_cfg,
        )
        .expect("prepare over real socket");
    assert_eq!(prepared.request_key, succ_key);
    assert!(prepared.duplicate_risk);

    // 2. First request hits observer and fails with EOF/JSON
    let first_err = gw
        .request_successor_candidate_evaluation(
            pred_id,
            &acceptance_digest,
            &candidate.manifest_digest.value,
            reviewer_id,
            reviewer_cfg,
            &succ_key,
            true,
        )
        .expect_err("observer drops reply");
    assert!(matches!(
        classify_request_successor_error(&first_err),
        RequestErrorClass::UnknownOutcome { .. }
    ));

    // 3. Second request hits primary and succeeds
    let (attempt, ret_succ) = gw
        .request_successor_candidate_evaluation(
            pred_id,
            &acceptance_digest,
            &candidate.manifest_digest.value,
            reviewer_id,
            reviewer_cfg,
            &succ_key,
            true,
        )
        .expect("retry hits primary");
    assert_eq!(attempt.attempt_id, succ_id);
    assert_eq!(ret_succ.request_key, succ_key);

    let obs_cmd = observer_thread.join().expect("observer join");
    assert_eq!(obs_cmd["name"], "request_successor_candidate_evaluation");
    assert_eq!(obs_cmd["predecessorAttemptId"], pred_id.to_string());
    assert_eq!(obs_cmd["predecessorAcceptanceDigest"], acceptance_digest);
    assert_eq!(obs_cmd["manifestDigest"], candidate.manifest_digest.value);
    assert_eq!(obs_cmd["evaluatorResidentId"], reviewer_id.to_string());
    assert_eq!(
        obs_cmd["evaluatorConfigurationId"],
        reviewer_cfg.to_string()
    );
    assert_eq!(obs_cmd["requestKey"], succ_key);
    assert_eq!(obs_cmd["duplicateRiskConfirmed"], true);

    let primary_seen = primary_thread.join().expect("primary join");
    assert_eq!(primary_seen.len(), 2);
    assert_eq!(primary_seen[0].0, "prepare_successor_candidate_evaluation");
    assert_eq!(primary_seen[1].0, "request_successor_candidate_evaluation");
    let _ = fs::remove_dir_all(&dir);

    // 4. Live ordinary default LocalSupervisorServer refuses both fixture successor commands
    let ord_dir = temp_dir("ordinary-refusal");
    let ord_sock = ord_dir.join("beacond.sock");
    let ord_token = ord_dir.join("client.token");
    let server = LocalSupervisorServer::bind(LocalServerConfig {
        store_path: ord_dir.join("beacon.sqlite3"),
        initial_workspace_name: "OrdinarySuccessorClosed".to_owned(),
        socket_path: ord_sock.clone(),
        auth_token_path: ord_token.clone(),
        lock_path: ord_dir.join("beacond.lock"),
        local_model_endpoint: LocalModelEndpoint::ollama_default(),
    })
    .expect("bind ordinary server");
    let running = Arc::new(AtomicBool::new(true));
    let running_flag = Arc::clone(&running);
    let srv_thread = thread::spawn(move || server.serve_until(running_flag));

    let client = LocalSupervisorClient::connect(&ord_sock, &ord_token).expect("connect");
    let pw = "Ordinary-Refusal-Pass-123!";
    let _ = client
        .begin_password_setup(SecretString::new(pw.into()), SecretString::new(pw.into()))
        .expect("begin setup");
    client
        .complete_operator_setup(true)
        .expect("complete setup");
    client
        .authenticate_password(SecretString::new(pw.into()), AccessOrigin::SameMachine)
        .expect("unlock");

    let mut ord_gw = SupervisorGateway::new(ClientConfig {
        socket_path: ord_sock.clone(),
        auth_token_path: ord_token.clone(),
        submit_socket: SubmitSocketMode::Primary,
        first_close_socket: None,
        first_successor_socket: None,
    });
    let prep_err = ord_gw
        .prepare_successor_candidate_evaluation(
            pred_id,
            &acceptance_digest,
            &candidate.manifest_digest.value,
            reviewer_id,
            reviewer_cfg,
        )
        .expect_err("ordinary server must refuse fixture prepare_successor");
    assert!(matches!(
        prep_err,
        LocalTransportError::Remote {
            code: LocalErrorCode::ProtocolError | LocalErrorCode::EvaluationRequestPolicyUnresolved,
            ..
        }
    ));
    let req_err = ord_gw
        .request_successor_candidate_evaluation(
            pred_id,
            &acceptance_digest,
            &candidate.manifest_digest.value,
            reviewer_id,
            reviewer_cfg,
            &succ_key,
            true,
        )
        .expect_err("ordinary server must refuse fixture request_successor");
    assert!(matches!(
        req_err,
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
