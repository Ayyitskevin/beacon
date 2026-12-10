use std::collections::VecDeque;
use std::io::{self, Cursor};
use std::path::PathBuf;

use beacon_trial_review_cli::{
    ClientConfig, NON_JUDGMENT_NOTICE, RequestErrorClass, SYNTHETIC_ATTEMPT_NOTICE,
    SubmitSocketMode, SupervisorGateway, TRIAL_BANNER, TrialGateway, classify_prepare_error,
    classify_submit_error, format_attempt_state, parse_args, run_interactive,
    verify_attempt_for_candidate, verify_document_for_candidate, verify_request_key,
};
use beacond::{
    AutonomyProfile, EvaluationAttemptDto, EvaluationAttemptStateDto, EvaluationAttemptSummaryDto,
    LocalErrorCode, LocalTransportError, MissionAdmissionActor, MissionLifecycle,
    MissionMemberView, MissionView, OperatorSessionPhase, OperatorSessionStatus,
    OutcomeCandidateDocumentDto, OutcomeCandidatePageDto, PreparedOutcomeCandidateDto,
    ProjectSummary, ResidentAgentView, ResidentLifecycle, ReviewPreviewDto, StarterRole,
};
use serde_json::json;
use uuid::Uuid;

fn digest_hex(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn make_candidate(
    mission_id: Uuid,
    manifest_id: Uuid,
    digest_char: char,
    content: &str,
) -> PreparedOutcomeCandidateDto {
    let manifest_hex = digest_hex(digest_char);
    let artifact_hex = digest_hex('b');
    let content_hex = digest_hex('c');
    serde_json::from_value(json!({
        "missionId": mission_id,
        "appendixRequest": "policy_default",
        "appendixMode": "policy_state_not_high_impact",
        "manifestId": manifest_id,
        "manifestDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.outcome.manifest.v2",
            "value": manifest_hex
        },
        "candidateArtifactDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.artifact.v1",
            "value": artifact_hex
        },
        "candidateContentDigest": {
            "algorithm": "sha256",
            "canonicalizer": "beacon.outcome_content.v1",
            "value": content_hex
        },
        "candidateContentBytes": content.len() as u64,
        "mediaType": "text/markdown; charset=utf-8"
    }))
    .expect("valid PreparedOutcomeCandidateDto fixture")
}

fn make_document(
    candidate: &PreparedOutcomeCandidateDto,
    content: &str,
) -> OutcomeCandidateDocumentDto {
    let encoded = data_encoding::BASE64.encode(content.as_bytes());
    serde_json::from_value(json!({
        "missionId": candidate.mission_id,
        "manifestId": candidate.manifest_id,
        "manifestDigest": candidate.manifest_digest,
        "candidateArtifactDigest": candidate.candidate_artifact_digest,
        "candidateContentDigest": candidate.candidate_content_digest,
        "candidateContentBytes": candidate.candidate_content_bytes,
        "mediaType": candidate.media_type,
        "candidateContentBase64": encoded
    }))
    .expect("valid OutcomeCandidateDocumentDto fixture")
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
    .expect("valid ReviewPreviewDto fixture")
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
    .expect("valid EvaluationAttemptDto fixture")
}

fn make_summary(attempt: &EvaluationAttemptDto) -> EvaluationAttemptSummaryDto {
    serde_json::from_value(json!({
        "attemptId": attempt.attempt_id,
        "state": attempt.state,
        "acceptedUnclosed": attempt.accepted_unclosed,
        "evaluatorResidentId": attempt.evaluator_resident_id,
        "requestedAtMs": attempt.requested_at_ms,
        "evaluationDigest": attempt.evaluation_digest
    }))
    .expect("valid EvaluationAttemptSummaryDto fixture")
}

struct FakeGateway {
    status_phase: OperatorSessionPhase,
    projects: Vec<ProjectSummary>,
    missions: Vec<MissionView>,
    residents: Vec<ResidentAgentView>,
    candidates: Vec<PreparedOutcomeCandidateDto>,
    documents: Vec<(String, OutcomeCandidateDocumentDto)>,
    previews: Vec<(String, ReviewPreviewDto)>,
    prepare_results: VecDeque<Result<String, LocalTransportError>>,
    request_results: VecDeque<Result<EvaluationAttemptDto, LocalTransportError>>,
    attempts: Vec<EvaluationAttemptDto>,
    prepare_calls: Vec<(String, Uuid, Uuid)>,
    request_calls: Vec<(String, Uuid, Uuid, String)>,
}

impl FakeGateway {
    fn sample() -> (
        Self,
        Uuid,
        Uuid,
        Uuid,
        Uuid,
        Uuid,
        PreparedOutcomeCandidateDto,
    ) {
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
        let candidate = make_candidate(mission_id, manifest_id, 'a', content);
        let document = make_document(&candidate, content);
        let preview = make_preview(&candidate, author_id, reviewer_id, reviewer_config_id);

        let gateway = Self {
            status_phase: OperatorSessionPhase::Unlocked,
            projects: vec![ProjectSummary {
                id: project_id,
                name: "Sample Project".to_owned(),
                charter_revision: 1,
                autonomy_profile: AutonomyProfile::Supervised,
                created_at_ms: 1_765_000_000_000,
            }],
            missions: vec![MissionView {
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
            }],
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
            candidates: vec![candidate.clone()],
            documents: vec![(candidate.manifest_digest.value.clone(), document)],
            previews: vec![(candidate.manifest_digest.value.clone(), preview)],
            prepare_results: VecDeque::new(),
            request_results: VecDeque::new(),
            attempts: vec![],
            prepare_calls: vec![],
            request_calls: vec![],
        };

        (
            gateway,
            mission_id,
            author_id,
            reviewer_id,
            reviewer_config_id,
            manifest_id,
            candidate,
        )
    }
}

impl TrialGateway for FakeGateway {
    fn status(&mut self) -> Result<OperatorSessionStatus, LocalTransportError> {
        Ok(OperatorSessionStatus {
            phase: self.status_phase,
            workspace_access: self.status_phase == OperatorSessionPhase::Unlocked,
            operator_commands: self.status_phase == OperatorSessionPhase::Unlocked,
        })
    }

    fn projects(&mut self) -> Result<Vec<ProjectSummary>, LocalTransportError> {
        Ok(self.projects.clone())
    }

    fn missions(&mut self, project_id: Uuid) -> Result<Vec<MissionView>, LocalTransportError> {
        Ok(self
            .missions
            .iter()
            .filter(|m| m.project_id == project_id)
            .cloned()
            .collect())
    }

    fn residents(&mut self) -> Result<Vec<ResidentAgentView>, LocalTransportError> {
        Ok(self.residents.clone())
    }

    fn list_outcome_candidates(
        &mut self,
        mission_id: Uuid,
        _after_manifest_digest: Option<String>,
    ) -> Result<OutcomeCandidatePageDto, LocalTransportError> {
        Ok(OutcomeCandidatePageDto {
            candidates: self
                .candidates
                .iter()
                .filter(|c| c.mission_id == mission_id)
                .cloned()
                .collect(),
            next_after_manifest_digest: None,
        })
    }

    fn read_outcome_candidate_document(
        &mut self,
        manifest_digest: &str,
    ) -> Result<OutcomeCandidateDocumentDto, LocalTransportError> {
        self.documents
            .iter()
            .find(|(digest, _)| digest == manifest_digest)
            .map(|(_, doc)| doc.clone())
            .ok_or(LocalTransportError::Remote {
                code: LocalErrorCode::OutcomeCandidateNotFound,
                retry_after_ms: None,
            })
    }

    fn review_preview(
        &mut self,
        _mission_id: Uuid,
        manifest_digest: &str,
        _reviewer_id: Option<Uuid>,
    ) -> Result<ReviewPreviewDto, LocalTransportError> {
        self.previews
            .iter()
            .find(|(digest, _)| digest == manifest_digest)
            .map(|(_, preview)| preview.clone())
            .ok_or(LocalTransportError::Remote {
                code: LocalErrorCode::OutcomeCandidateNotFound,
                retry_after_ms: None,
            })
    }

    fn prepare_candidate_evaluation(
        &mut self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
    ) -> Result<String, LocalTransportError> {
        self.prepare_calls.push((
            manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
        ));
        self.prepare_results
            .pop_front()
            .unwrap_or_else(|| Ok(digest_hex('1')))
    }

    fn request_candidate_evaluation(
        &mut self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        request_key: &str,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        self.request_calls.push((
            manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key.to_owned(),
        ));
        let result = self
            .request_results
            .pop_front()
            .expect("queued request_candidate_evaluation result");
        if let Ok(attempt) = &result
            && !self
                .attempts
                .iter()
                .any(|existing| existing.attempt_id == attempt.attempt_id)
        {
            self.attempts.push(attempt.clone());
        }
        result
    }

    fn list_candidate_evaluations(
        &mut self,
        manifest_digest: &str,
    ) -> Result<Vec<EvaluationAttemptSummaryDto>, LocalTransportError> {
        Ok(self
            .attempts
            .iter()
            .filter(|attempt| attempt.manifest_digest.value == manifest_digest)
            .map(make_summary)
            .collect())
    }

    fn read_candidate_evaluation(
        &mut self,
        attempt_id: Uuid,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        self.attempts
            .iter()
            .find(|attempt| attempt.attempt_id == attempt_id)
            .cloned()
            .ok_or(LocalTransportError::Remote {
                code: LocalErrorCode::EvaluationAttemptNotFound,
                retry_after_ms: None,
            })
    }
}

#[test]
fn zero_hint_journey_prepares_submits_and_displays_trial_scope() {
    let (mut gw, _, _, reviewer_id, reviewer_config_id, _, candidate) = FakeGateway::sample();
    let attempt_id = Uuid::from_u128(100);
    let key = digest_hex('7');
    gw.prepare_results.push_back(Ok(key.clone()));
    gw.request_results.push_back(Ok(make_attempt(
        attempt_id,
        &candidate,
        reviewer_id,
        reviewer_config_id,
        EvaluationAttemptStateDto::ResponseRetained,
        false,
    )));

    // Project 1 -> Mission 1 -> Candidate 1 -> Preview (1) -> Request (2) -> Reviewer 1 -> Confirm y -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n1\n2\n1\ny\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("journey succeeds");
    let text = String::from_utf8(output).expect("utf8 output");

    assert!(text.contains(TRIAL_BANNER));
    assert!(text.contains(SYNTHETIC_ATTEMPT_NOTICE));
    assert!(text.contains(NON_JUDGMENT_NOTICE));
    assert!(text.contains(&attempt_id.to_string()));
    assert!(text.contains(&key));
    assert!(text.contains("Evaluation digest: None (no Evaluation recorded)"));
    assert!(!text.contains("Approved"));
    assert!(!text.contains("Published"));

    assert_eq!(gw.prepare_calls.len(), 1);
    assert_eq!(gw.request_calls.len(), 1);
    assert_eq!(gw.request_calls[0].3, key);
}

#[test]
fn lost_ack_renders_unknown_zero_auto_retry_and_same_key_retry_recovers_attempt() {
    let (mut gw, _, _, reviewer_id, reviewer_config_id, _, candidate) = FakeGateway::sample();
    let attempt_id = Uuid::from_u128(200);
    let key = digest_hex('4');
    gw.prepare_results.push_back(Ok(key.clone()));
    // First reply dropped after commit (simulates ack_observer.py closing socket with 0 bytes).
    gw.request_results
        .push_back(Err(LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "connection closed without reply",
        ))));
    // Idempotent retry with exact same key returns the identical committed attempt.
    gw.request_results.push_back(Ok(make_attempt(
        attempt_id,
        &candidate,
        reviewer_id,
        reviewer_config_id,
        EvaluationAttemptStateDto::ResponseRetained,
        false,
    )));

    // Project 1 -> Mission 1 -> Candidate 1 -> Request (2) -> Reviewer 1 -> Confirm y ->
    // Lost ack -> Recovery 2 (Retry same review request) -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n2\n1\ny\n2\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("lost-ack recovery succeeds");
    let text = String::from_utf8(output).expect("utf8 output");

    assert!(text.contains("OUTCOME UNKNOWN — INCOMPLETE LOCAL REPLY"));
    assert!(text.contains("No automatic retry was made."));
    assert!(!text.contains("No review request was created"));
    assert!(text.contains(&attempt_id.to_string()));

    // Key was prepared ONCE and retried with the exact same frozen key.
    assert_eq!(gw.prepare_calls.len(), 1);
    assert_eq!(gw.request_calls.len(), 2);
    assert_eq!(gw.request_calls[0].3, key);
    assert_eq!(gw.request_calls[1].3, key);
}

#[test]
fn lost_ack_read_only_history_with_other_reviewer_keeps_outcome_unknown_until_same_key_retry() {
    let (mut gw, _, _, reviewer_id, reviewer_config_id, _, candidate) = FakeGateway::sample();
    let unrelated_attempt_id = Uuid::from_u128(301);
    let other_resident_id = Uuid::from_u128(888);
    let other_config_id = Uuid::from_u128(889);
    // Pre-existing valid attempt on the SAME candidate, but for a DIFFERENT reviewer and config.
    gw.attempts.push(make_attempt(
        unrelated_attempt_id,
        &candidate,
        other_resident_id,
        other_config_id,
        EvaluationAttemptStateDto::ResponseRetained,
        false,
    ));

    let true_attempt_id = Uuid::from_u128(302);
    let key = digest_hex('5');
    gw.prepare_results.push_back(Ok(key.clone()));
    gw.request_results
        .push_back(Err(LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "suppressed ack",
        ))));
    gw.request_results.push_back(Ok(make_attempt(
        true_attempt_id,
        &candidate,
        reviewer_id,
        reviewer_config_id,
        EvaluationAttemptStateDto::ResponseRetained,
        false,
    )));

    // Project 1 -> Mission 1 -> Candidate 1 -> Request (2) -> Reviewer 1 -> Confirm y ->
    // Lost ack -> Recovery 1 (read-only history must NOT end recovery!) ->
    // Recovery 2 (authoritative same-key retry) -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n2\n1\ny\n1\n2\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("recovery completes cleanly");
    let text = String::from_utf8(output).expect("utf8 output");

    assert!(text.contains("OUTCOME UNKNOWN — INCOMPLETE LOCAL REPLY"));
    assert!(text.contains(&unrelated_attempt_id.to_string()));
    assert!(
        text.contains(
            "Candidate history has 0 attempts matching the held reviewer and configuration (1 unrelated history attempt(s) shown above)."
        )
    );
    assert!(text.contains("Outcome remains UNKNOWN."));
    assert_eq!(
        text.matches("Recovery [1/2/b/q]:").count(),
        2,
        "unrelated history attempt must not dismiss the recovery prompt"
    );
    assert!(text.contains(&true_attempt_id.to_string()));
    assert_eq!(gw.prepare_calls.len(), 1);
    assert_eq!(gw.request_calls.len(), 2);
    assert_eq!(gw.request_calls[0].3, key);
    assert_eq!(gw.request_calls[1].3, key);
}

#[test]
fn lost_ack_read_only_history_with_matching_reviewer_still_stays_unknown_without_request_key() {
    let (mut gw, _, _, reviewer_id, reviewer_config_id, _, candidate) = FakeGateway::sample();
    let attempt_id = Uuid::from_u128(305);
    let key = digest_hex('6');
    gw.prepare_results.push_back(Ok(key));
    gw.request_results
        .push_back(Err(LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "suppressed ack",
        ))));
    gw.attempts.push(make_attempt(
        attempt_id,
        &candidate,
        reviewer_id,
        reviewer_config_id,
        EvaluationAttemptStateDto::ResponseRetained,
        false,
    ));

    // Project 1 -> Mission 1 -> Candidate 1 -> Request (2) -> Reviewer 1 -> Confirm y ->
    // Lost ack -> Recovery 1 (inspect history) -> second recovery prompt still shown -> Quit (q)
    let mut input = Cursor::new(b"1\n1\n1\n2\n1\ny\n1\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("inspection exits cleanly");
    let text = String::from_utf8(output).expect("utf8 output");

    assert!(text.contains(&attempt_id.to_string()));
    assert!(
        text.contains("does not carry requestKey and cannot uniquely prove the frozen request")
    );
    assert_eq!(
        text.matches("Recovery [1/2/b/q]:").count(),
        2,
        "candidate readback lacks requestKey so recovery prompt must remain active"
    );
    assert_eq!(
        gw.request_calls.len(),
        1,
        "read-only history inspection must not issue a second write"
    );
}

#[test]
fn submit_review_evidence_unavailable_is_unknown_while_prepare_refuses_definitely() {
    let (mut gw, _, _, reviewer_id, reviewer_config_id, _, candidate) = FakeGateway::sample();
    let attempt_id = Uuid::from_u128(310);
    let key = digest_hex('8');

    // First attempt: prepare returns ReviewEvidenceUnavailable -> definite pre-submit refusal.
    gw.prepare_results
        .push_back(Err(LocalTransportError::Remote {
            code: LocalErrorCode::ReviewEvidenceUnavailable,
            retry_after_ms: None,
        }));
    // Second attempt: prepare succeeds, submit returns ReviewEvidenceUnavailable (which the
    // supervisor response encoder can emit AFTER commit on over-ceiling projection) -> must be
    // treated as UNKNOWN outcome with exact same-key retry recovery.
    gw.prepare_results.push_back(Ok(key.clone()));
    gw.request_results
        .push_back(Err(LocalTransportError::Remote {
            code: LocalErrorCode::ReviewEvidenceUnavailable,
            retry_after_ms: None,
        }));
    gw.request_results.push_back(Ok(make_attempt(
        attempt_id,
        &candidate,
        reviewer_id,
        reviewer_config_id,
        EvaluationAttemptStateDto::ResponseRetained,
        false,
    )));

    // Project 1 -> Mission 1 -> Candidate 1 ->
    // Action 2 -> Reviewer 1 (prepare fails definitely) ->
    // Action 2 -> Reviewer 1 -> Confirm y (submit returns ReviewEvidenceUnavailable -> UNKNOWN) ->
    // Recovery 2 (retry exact same key) -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n2\n1\n2\n1\ny\n2\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("ambiguous submit recovers");
    let text = String::from_utf8(output).expect("utf8 output");

    assert!(text.contains("Refused [review_evidence_unavailable]: Required local evidence for this review could not be verified. No review request was submitted."));
    assert!(text.contains("OUTCOME UNKNOWN — INCOMPLETE LOCAL REPLY"));
    assert!(text.contains("post-commit response encoding can also emit this code"));
    assert!(!text.contains("No review request was created"));
    assert!(text.contains(&attempt_id.to_string()));
    assert_eq!(gw.request_calls.len(), 2);
    assert_eq!(gw.request_calls[0].3, key);
    assert_eq!(gw.request_calls[1].3, key);
}

#[test]
fn restart_recovery_automatically_reads_persisted_attempt_and_honest_unconfirmed_copy() {
    let (mut gw, _, _, reviewer_id, reviewer_config_id, _, candidate) = FakeGateway::sample();
    let attempt_id = Uuid::from_u128(400);
    gw.attempts.push(make_attempt(
        attempt_id,
        &candidate,
        reviewer_id,
        reviewer_config_id,
        EvaluationAttemptStateDto::Unconfirmed,
        false,
    ));

    // Fresh session after restart: Project 1 -> Mission 1 -> Candidate 1 -> Quit
    let mut input = Cursor::new(b"1\n1\n1\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("restart readback succeeds");
    let text = String::from_utf8(output).expect("utf8 output");

    assert!(text.contains("Recorded review requests (1 found for this candidate):"));
    assert!(text.contains(&attempt_id.to_string()));
    assert!(text.contains(SYNTHETIC_ATTEMPT_NOTICE));
    assert!(text.contains("dispatch outcome is unconfirmed; no reviewer delivery is claimed"));
    assert!(!text.to_lowercase().contains("requested from"));
    assert_eq!(gw.request_calls.len(), 0);
}

#[test]
fn leaving_candidate_clears_prepared_request_key() {
    let (mut gw, _, _, _, _, _, _) = FakeGateway::sample();
    let key1 = digest_hex('2');
    let key2 = digest_hex('3');
    gw.prepare_results.push_back(Ok(key1.clone()));
    gw.prepare_results.push_back(Ok(key2.clone()));

    // Enter candidate -> Prepare reviewer 1 -> cancel (n) -> back (b) -> re-enter candidate 1 ->
    // Prepare reviewer 1 again -> cancel (n) -> quit
    let mut input = Cursor::new(b"1\n1\n1\n2\n1\nn\nb\n1\n2\n1\nn\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("navigation succeeds");

    assert_eq!(
        gw.prepare_calls.len(),
        2,
        "leaving candidate must discard held requestKey so re-entry re-prepares cleanly"
    );
}

#[test]
fn default_build_policy_unresolved_and_self_review_refuse_before_submit() {
    let (mut gw, _, author_id, _, _, _, _) = FakeGateway::sample();
    // Attempt 1: default shipping build refuses policy unresolved at preparation.
    gw.prepare_results
        .push_back(Err(LocalTransportError::Remote {
            code: LocalErrorCode::EvaluationRequestPolicyUnresolved,
            retry_after_ms: None,
        }));
    // Attempt 2: operator picks the candidate author (choice 2) -> self-review refused.
    gw.prepare_results
        .push_back(Err(LocalTransportError::Remote {
            code: LocalErrorCode::ReviewSelfRefused,
            retry_after_ms: None,
        }));

    // Project 1 -> Mission 1 -> Candidate 1 ->
    // Action 2 -> Reviewer 1 (unresolved policy) ->
    // Action 2 -> Reviewer 2 (author self-review) -> Quit
    let mut input = Cursor::new(b"1\n1\n1\n2\n1\n2\n2\nq\n".as_slice());
    let mut output = Vec::new();
    run_interactive(&mut gw, &mut input, &mut output).expect("refusals handled cleanly");
    let text = String::from_utf8(output).expect("utf8 output");

    assert!(text.contains("evaluation_request_policy_unresolved"));
    assert!(text.contains("No review request was created and no dispatch occurred."));
    assert!(text.contains("review_self_refused"));
    assert!(text.contains("candidate author cannot review their own candidate"));
    assert_eq!(gw.prepare_calls[1].1, author_id);
    assert_eq!(
        gw.request_calls.len(),
        0,
        "refused preparation must never invoke request_candidate_evaluation"
    );
}

#[test]
fn locked_session_refuses_without_prompting_for_password() {
    let (mut gw, _, _, _, _, _, _) = FakeGateway::sample();
    gw.status_phase = OperatorSessionPhase::Locked;

    let mut input = Cursor::new(b"".as_slice());
    let mut output = Vec::new();
    let err = run_interactive(&mut gw, &mut input, &mut output)
        .expect_err("locked session must refuse and require pre-unlock");
    let text = String::from_utf8(output).expect("utf8 output");

    assert!(err.to_string().contains("not_authenticated"));
    assert!(err.to_string().contains("Pre-unlock"));
    assert!(!text.contains("Owner password:"));
    assert!(!text.contains("Sample Project"));
}

#[test]
fn identity_validators_refuse_cross_mission_and_malformed_keys() {
    let (_, mission_a, _, reviewer_id, reviewer_config_id, _, candidate_a) = FakeGateway::sample();
    let mission_b = Uuid::from_u128(999);

    let mut wrong_doc = make_document(
        &candidate_a,
        "# East Policy Default Candidate\n\nVerified outcome body.\n",
    );
    wrong_doc.mission_id = mission_b;
    assert!(verify_document_for_candidate(mission_a, &candidate_a, &wrong_doc).is_err());

    let mut wrong_attempt = make_attempt(
        Uuid::from_u128(500),
        &candidate_a,
        reviewer_id,
        reviewer_config_id,
        EvaluationAttemptStateDto::Requesting,
        false,
    );
    wrong_attempt.mission_id = mission_b;
    assert!(verify_attempt_for_candidate(mission_a, &candidate_a, &wrong_attempt).is_err());

    assert!(verify_request_key(&digest_hex('a')).is_ok());
    assert!(verify_request_key(&digest_hex('A')).is_err());
    assert!(verify_request_key("short").is_err());
}

#[test]
fn refusal_classifier_keeps_absent_opaque_and_unknown_neutral() {
    let absent_candidate = classify_submit_error(&LocalTransportError::Remote {
        code: LocalErrorCode::OutcomeCandidateNotFound,
        retry_after_ms: None,
    });
    let absent_attempt = classify_submit_error(&LocalTransportError::Remote {
        code: LocalErrorCode::EvaluationAttemptNotFound,
        retry_after_ms: None,
    });
    assert_eq!(absent_candidate, absent_attempt);

    for code in [
        LocalErrorCode::EvaluationRequestPolicyUnresolved,
        LocalErrorCode::EvaluationRequestKeyConflict,
        LocalErrorCode::EvaluationRequestPaused,
        LocalErrorCode::EvaluationRequestConcurrencyReached,
        LocalErrorCode::EvaluationRequestUnresolvedAttempt,
        LocalErrorCode::ReviewSelfRefused,
        LocalErrorCode::ReviewReviewerNotAdmitted,
        LocalErrorCode::ReviewMissionMismatch,
        LocalErrorCode::NotAuthenticated,
    ] {
        assert!(matches!(
            classify_submit_error(&LocalTransportError::Remote {
                code,
                retry_after_ms: None
            }),
            RequestErrorClass::DefiniteRefusal { .. }
        ));
    }

    // ReviewEvidenceUnavailable is definite on read-only prepare, unknown on mutating submit.
    assert!(matches!(
        classify_prepare_error(&LocalTransportError::Remote {
            code: LocalErrorCode::ReviewEvidenceUnavailable,
            retry_after_ms: None,
        }),
        RequestErrorClass::DefiniteRefusal {
            code: "review_evidence_unavailable",
            ..
        }
    ));
    assert!(matches!(
        classify_submit_error(&LocalTransportError::Remote {
            code: LocalErrorCode::ReviewEvidenceUnavailable,
            retry_after_ms: None,
        }),
        RequestErrorClass::UnknownOutcome { .. }
    ));

    assert!(matches!(
        classify_submit_error(&LocalTransportError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "eof"
        ))),
        RequestErrorClass::UnknownOutcome { .. }
    ));
    assert!(matches!(
        classify_submit_error(&LocalTransportError::Protocol),
        RequestErrorClass::UnknownOutcome { .. }
    ));

    let observed = format_attempt_state(EvaluationAttemptStateDto::Interrupted, false);
    let accepted = format_attempt_state(EvaluationAttemptStateDto::Interrupted, true);
    assert_ne!(observed, accepted);
    assert!(observed.contains("observed local interruption"));
    assert!(accepted.contains("accepted unclosed local loss"));
}

#[test]
fn parse_args_requires_explicit_disposable_route_and_rejects_defaults() {
    // No arguments must fail (never fall back to the normal XDG Beacon runtime).
    assert!(parse_args(std::iter::empty::<String>()).is_err());

    // Partial explicit routes must fail.
    assert!(parse_args(["--socket".to_owned(), "/tmp/real.sock".to_owned()]).is_err());
    assert!(parse_args(["--auth-token".to_owned(), "/tmp/client.token".to_owned()]).is_err());

    // Explicit --runtime-dir succeeds and resolves both paths under it.
    let from_dir = parse_args(["--runtime-dir".to_owned(), "/tmp/disposable".to_owned()])
        .expect("runtime-dir valid")
        .expect("config");
    assert_eq!(
        from_dir.socket_path,
        PathBuf::from("/tmp/disposable/beacond.sock")
    );
    assert_eq!(
        from_dir.auth_token_path,
        PathBuf::from("/tmp/disposable/client.token")
    );
    assert_eq!(from_dir.submit_socket, SubmitSocketMode::Primary);

    // Explicit --socket + --auth-token + --first-submit-socket succeeds.
    let parsed = parse_args([
        "--socket".to_owned(),
        "/tmp/real.sock".to_owned(),
        "--auth-token".to_owned(),
        "/tmp/client.token".to_owned(),
        "--first-submit-socket".to_owned(),
        "/tmp/observer.sock".to_owned(),
    ])
    .expect("valid args")
    .expect("config");
    assert_eq!(parsed.socket_path, PathBuf::from("/tmp/real.sock"));
    assert_eq!(parsed.auth_token_path, PathBuf::from("/tmp/client.token"));
    assert_eq!(
        parsed.submit_socket,
        SubmitSocketMode::FirstSubmitOnly(PathBuf::from("/tmp/observer.sock"))
    );

    let conflict = parse_args([
        "--runtime-dir".to_owned(),
        "/tmp/disposable".to_owned(),
        "--first-submit-socket".to_owned(),
        "/tmp/a.sock".to_owned(),
        "--submit-socket".to_owned(),
        "/tmp/b.sock".to_owned(),
    ]);
    assert!(conflict.is_err());

    let mut gateway = SupervisorGateway::new(ClientConfig {
        socket_path: PathBuf::from("/tmp/does-not-exist-real.sock"),
        auth_token_path: PathBuf::from("/tmp/does-not-exist.token"),
        submit_socket: SubmitSocketMode::FirstSubmitOnly(PathBuf::from(
            "/tmp/beacon-definitely-missing-observer.sock",
        )),
        first_close_socket: None,
        first_successor_socket: None,
    });
    let err = gateway
        .request_candidate_evaluation(
            &digest_hex('a'),
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            &digest_hex('b'),
        )
        .expect_err("missing --first-submit-socket must fail loudly without silent fallback");
    assert!(matches!(err, LocalTransportError::Io(_)));
}
