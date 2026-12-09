//! Fixture-only linked successor review workflow after an explicitly accepted local loss.
//!
//! Implements the wire contract in `closure-fixture/successor/interface.md` and operator rules in
//! `unconfirmed-policy/POLICY.md` (`g5ceeaeac4eb`).
//!
//! Design invariants:
//! - Optional and separate from local closure (closing an unconfirmed attempt never schedules or
//!   prompts for a successor).
//! - Refuses and omits dispatch whenever there is no accepted-unclosed predecessor or no scoped
//!   compiled successor grant (`evaluation_request_policy_unresolved` / `protocol_error`).
//! - Preserves old-key retry as readback-only; identical intent refuses with `key_conflict`.
//! - Before dispatch, displays both the old (predecessor) tuple and the new (materially different)
//!   tuple, exact server-verified material changes, and explicit duplicate-risk disclosure.
//! - Requires explicit manual confirmation (`DISPATCH SUCCESSOR`); default is Cancel (zero writes).

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::path::Path;

use beacond::{
    EvaluationAttemptDto, EvaluationAttemptStateDto, LocalErrorCode, LocalTransportError,
    MissionView, PreparedOutcomeCandidateDto, ResidentAgentView,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::closure::{
    EvaluationLossDto, send_fixture_command, verify_hex_sha256, verify_loss_for_candidate,
};
use crate::{
    NON_JUDGMENT_NOTICE, RequestErrorClass, RunError, SYNTHETIC_ATTEMPT_NOTICE, TrialGateway,
    build_reviewer_choices, format_appendix_request, format_attempt_state, format_read_error,
    list_all_candidates, load_and_print_attempts, read_prompt_line, resolve_reviewer_names,
    verify_attempt_for_candidate, write_attempt_details,
};

/// Matches `beacond::local_transport::MAX_MESSAGE_BYTES` for `prepare_successor_candidate_evaluation`.
const MAX_SUCCESSOR_PREPARE_RESPONSE_BYTES: u64 = 64 * 1024;
/// Matches `beacond::local_transport::MAX_EVALUATION_ATTEMPT_RESPONSE_BYTES`
/// (`2 * 64 KiB + 4 KiB`) for `request_successor_candidate_evaluation`.
const MAX_SUCCESSOR_REQUEST_RESPONSE_BYTES: u64 = 2 * 64 * 1024 + 4 * 1024;

const ALLOWED_CHANGED_FIELDS: &[&str] = &[
    "mission",
    "manifest",
    "artifact",
    "evaluator",
    "configuration",
    "rubric",
];

pub const SUCCESSOR_CONFIRM_KEYWORD: &str = "DISPATCH SUCCESSOR";
pub const SUCCESSOR_DUPLICATE_RISK_NOTICE: &str = "DUPLICATE RISK (duplicateRisk=true): The predecessor's delivery, completion, and usage remain UNKNOWN. The earlier call may already have run, disclosed content, or incurred cost. Dispatching this separate successor may duplicate work, disclosure, and cost.";
pub const OLD_KEY_READBACK_NOTICE: &str = "Old-key retry remains readback-only and will never resend the predecessor. This action dispatches a distinct, separately granted successor attempt.";

/// Wire DTO matching `beacond::local_transport::EvaluationSuccessorDto` and `successor/interface.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationSuccessorDto {
    pub request_key: String,
    pub predecessor_attempt_id: Uuid,
    pub predecessor_request_key: String,
    pub predecessor_acceptance_digest: String,
    pub changed: Vec<String>,
    pub duplicate_risk: bool,
}

#[derive(Serialize)]
#[serde(tag = "name", rename_all = "snake_case")]
enum SuccessorCommand<'a> {
    #[serde(rename_all = "camelCase")]
    PrepareSuccessorCandidateEvaluation {
        predecessor_attempt_id: Uuid,
        predecessor_acceptance_digest: &'a str,
        manifest_digest: &'a str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
    },
    #[serde(rename_all = "camelCase")]
    RequestSuccessorCandidateEvaluation {
        predecessor_attempt_id: Uuid,
        predecessor_acceptance_digest: &'a str,
        manifest_digest: &'a str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        request_key: &'a str,
        duplicate_risk_confirmed: bool,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum SuccessorResult {
    PrepareSuccessorCandidateEvaluation {
        successor: EvaluationSuccessorDto,
    },
    RequestSuccessorCandidateEvaluation {
        attempt: Box<EvaluationAttemptDto>,
        successor: EvaluationSuccessorDto,
    },
}

#[allow(clippy::too_many_arguments)]
pub fn send_prepare_successor(
    socket_path: &Path,
    token_path: &Path,
    predecessor_attempt_id: Uuid,
    predecessor_acceptance_digest: &str,
    manifest_digest: &str,
    evaluator_resident_id: Uuid,
    evaluator_configuration_id: Uuid,
) -> Result<EvaluationSuccessorDto, LocalTransportError> {
    match send_fixture_command::<_, SuccessorResult>(
        socket_path,
        token_path,
        SuccessorCommand::PrepareSuccessorCandidateEvaluation {
            predecessor_attempt_id,
            predecessor_acceptance_digest,
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
        },
        MAX_SUCCESSOR_PREPARE_RESPONSE_BYTES,
    )? {
        SuccessorResult::PrepareSuccessorCandidateEvaluation { successor } => {
            verify_successor_view(
                predecessor_attempt_id,
                predecessor_acceptance_digest,
                &successor,
            )
            .map_err(|_| LocalTransportError::Protocol)?;
            Ok(successor)
        }
        _ => Err(LocalTransportError::Protocol),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn send_request_successor(
    socket_path: &Path,
    token_path: &Path,
    predecessor_attempt_id: Uuid,
    predecessor_acceptance_digest: &str,
    manifest_digest: &str,
    evaluator_resident_id: Uuid,
    evaluator_configuration_id: Uuid,
    request_key: &str,
    duplicate_risk_confirmed: bool,
) -> Result<(EvaluationAttemptDto, EvaluationSuccessorDto), LocalTransportError> {
    match send_fixture_command::<_, SuccessorResult>(
        socket_path,
        token_path,
        SuccessorCommand::RequestSuccessorCandidateEvaluation {
            predecessor_attempt_id,
            predecessor_acceptance_digest,
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key,
            duplicate_risk_confirmed,
        },
        MAX_SUCCESSOR_REQUEST_RESPONSE_BYTES,
    )? {
        SuccessorResult::RequestSuccessorCandidateEvaluation { attempt, successor } => {
            verify_successor_view(
                predecessor_attempt_id,
                predecessor_acceptance_digest,
                &successor,
            )
            .map_err(|_| LocalTransportError::Protocol)?;
            if successor.request_key != request_key
                || attempt.attempt_id == predecessor_attempt_id
                || attempt.manifest_digest.value != manifest_digest
                || attempt.manifest_digest.algorithm != "sha256"
                || attempt.evaluator_resident_id != evaluator_resident_id
                || attempt.evaluator_configuration_id != evaluator_configuration_id
            {
                return Err(LocalTransportError::Protocol);
            }
            Ok((*attempt, successor))
        }
        _ => Err(LocalTransportError::Protocol),
    }
}

pub fn verify_successor_view(
    expected_predecessor_attempt: Uuid,
    expected_acceptance_digest: &str,
    successor: &EvaluationSuccessorDto,
) -> Result<(), String> {
    if successor.predecessor_attempt_id != expected_predecessor_attempt {
        return Err(format!(
            "successor predecessorAttemptId {} disagreed with selected predecessor {expected_predecessor_attempt}",
            successor.predecessor_attempt_id
        ));
    }
    if successor.predecessor_acceptance_digest != expected_acceptance_digest {
        return Err(
            "successor predecessorAcceptanceDigest disagreed with verified acceptance digest"
                .to_owned(),
        );
    }
    if !successor.duplicate_risk {
        return Err(
            "successor reply reported duplicateRisk=false (must always be true)".to_owned(),
        );
    }
    verify_hex_sha256("requestKey", &successor.request_key)?;
    verify_hex_sha256("predecessorRequestKey", &successor.predecessor_request_key)?;
    verify_hex_sha256(
        "predecessorAcceptanceDigest",
        &successor.predecessor_acceptance_digest,
    )?;
    if successor.request_key == successor.predecessor_request_key {
        return Err(
            "successor requestKey matched predecessorRequestKey; identical intent cannot spawn a successor"
                .to_owned(),
        );
    }
    if successor.changed.is_empty() || successor.changed.len() > ALLOWED_CHANGED_FIELDS.len() {
        return Err(format!(
            "successor changed list must contain 1..={} material fields (got {})",
            ALLOWED_CHANGED_FIELDS.len(),
            successor.changed.len()
        ));
    }
    let mut seen = HashSet::new();
    for field in &successor.changed {
        if !ALLOWED_CHANGED_FIELDS.contains(&field.as_str()) {
            return Err(format!(
                "successor changed list contained unrecognized field '{field}'"
            ));
        }
        if !seen.insert(field.as_str()) {
            return Err(format!(
                "successor changed list contained duplicate field '{field}'"
            ));
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn verify_successor_dispatch_reply(
    mission_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    expected_reviewer_id: Uuid,
    expected_configuration_id: Uuid,
    expected_predecessor_attempt: Uuid,
    expected_predecessor_request_key: &str,
    expected_acceptance_digest: &str,
    expected_request_key: &str,
    attempt: &EvaluationAttemptDto,
    successor: &EvaluationSuccessorDto,
) -> Result<(), String> {
    verify_successor_view(
        expected_predecessor_attempt,
        expected_acceptance_digest,
        successor,
    )?;
    if successor.predecessor_request_key != expected_predecessor_request_key {
        return Err(
            "successor reply predecessorRequestKey disagreed with inspected predecessor requestKey"
                .to_owned(),
        );
    }
    if successor.request_key != expected_request_key {
        return Err(
            "successor reply requestKey disagreed with prepared successor requestKey".to_owned(),
        );
    }
    if attempt.attempt_id == expected_predecessor_attempt {
        return Err("successor reply returned the predecessor attempt ID".to_owned());
    }
    verify_attempt_for_candidate(mission_id, candidate, attempt)?;
    if attempt.evaluator_resident_id != expected_reviewer_id {
        return Err(format!(
            "successor attempt evaluator {} disagreed with selected reviewer {expected_reviewer_id}",
            attempt.evaluator_resident_id
        ));
    }
    if attempt.evaluator_configuration_id != expected_configuration_id {
        return Err(format!(
            "successor attempt configuration {} disagreed with selected configuration {expected_configuration_id}",
            attempt.evaluator_configuration_id
        ));
    }
    Ok(())
}

pub fn format_changed_fields(changed: &[String]) -> String {
    changed
        .iter()
        .map(|field| match field.as_str() {
            "mission" => "Mission (mission)",
            "manifest" => "Candidate manifest (manifest)",
            "artifact" => "Candidate artifact (artifact)",
            "evaluator" => "Reviewer (evaluator)",
            "configuration" => "Reviewer configuration (configuration)",
            "rubric" => "Rubric (rubric)",
            other => other,
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Classify errors from read-only `prepare_successor_candidate_evaluation`.
/// Refuses cleanly and omits dispatch whenever no scoped successor grant exists or intent is
/// invalid.
pub fn classify_prepare_successor_error(error: &LocalTransportError) -> RequestErrorClass {
    match error {
        LocalTransportError::Remote { code, .. } => match code {
            LocalErrorCode::EvaluationRequestPolicyUnresolved => {
                RequestErrorClass::DefiniteRefusal {
                    code: "evaluation_request_policy_unresolved",
                    message: "No scoped fixture successor grant authorizes this predecessor and target tuple. Successor dispatch is omitted; no request was sent."
                        .to_owned(),
                }
            }
            LocalErrorCode::EvaluationRequestKeyConflict => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_key_conflict",
                message: "Refused: identical intent, stale acceptance digest, or an existing linked successor conflict. Old-key retry remains readback-only, and at most one successor is permitted per accepted predecessor."
                    .to_owned(),
            },
            LocalErrorCode::EvaluationRequestUnresolvedAttempt => {
                RequestErrorClass::DefiniteRefusal {
                    code: "evaluation_request_unresolved_attempt",
                    message: "Predecessor attempt is still unconfirmed. Inspect and explicitly close it before requesting a linked successor."
                        .to_owned(),
                }
            }
            LocalErrorCode::EvaluationAttemptNotFound => RequestErrorClass::DefiniteRefusal {
                code: "not_available_in_workspace",
                message: "Predecessor attempt is not available in this Workspace. No successor was dispatched."
                    .to_owned(),
            },
            LocalErrorCode::ReviewSelfRefused => RequestErrorClass::DefiniteRefusal {
                code: "review_self_refused",
                message: "Selected reviewer is the candidate author (self-review is refused). No successor was dispatched."
                    .to_owned(),
            },
            LocalErrorCode::ReviewReviewerNotAdmitted => {
                RequestErrorClass::DefiniteRefusal {
                    code: "review_reviewer_not_admitted",
                    message: "Selected reviewer or configuration is not admitted for this Mission. No successor was dispatched."
                        .to_owned(),
                }
            }
            LocalErrorCode::ReviewMissionMismatch => RequestErrorClass::DefiniteRefusal {
                code: "review_mission_mismatch",
                message: "Selected candidate does not belong to this Mission. No successor was dispatched."
                    .to_owned(),
            },
            LocalErrorCode::OutcomeCandidateNotFound => RequestErrorClass::DefiniteRefusal {
                code: "not_available_in_workspace",
                message: "Selected candidate is not available in this Workspace. No successor was dispatched."
                    .to_owned(),
            },
            LocalErrorCode::ReviewEvidenceUnavailable => RequestErrorClass::DefiniteRefusal {
                code: "review_evidence_unavailable",
                message: "Predecessor acceptance or local store evidence could not be verified (predecessor must be an original accepted-unclosed attempt). No successor was dispatched."
                    .to_owned(),
            },
            LocalErrorCode::ProtocolError => RequestErrorClass::DefiniteRefusal {
                code: "protocol_error",
                message: "This supervisor build does not support fixture successor admission. Successor dispatch is omitted."
                    .to_owned(),
            },
            LocalErrorCode::NotAuthenticated => RequestErrorClass::DefiniteRefusal {
                code: "not_authenticated",
                message: "The Beacon session is locked or not authenticated. No successor was dispatched."
                    .to_owned(),
            },
            LocalErrorCode::UnauthorizedClient => RequestErrorClass::DefiniteRefusal {
                code: "unauthorized_client",
                message: "This client token was rejected by the supervisor. No successor was dispatched."
                    .to_owned(),
            },
            other => RequestErrorClass::UnknownOutcome {
                detail: format!(
                    "supervisor returned an error while preparing successor ({other:?})"
                ),
            },
        },
        LocalTransportError::InvalidTokenFile | LocalTransportError::InsecurePermissions => {
            RequestErrorClass::DefiniteRefusal {
                code: "local_credential_error",
                message: format!("Local supervisor credential check failed ({error})."),
            }
        }
        LocalTransportError::Io(cause) => RequestErrorClass::UnknownOutcome {
            detail: format!("local socket I/O did not complete ({})", cause.kind()),
        },
        LocalTransportError::Json(_) => RequestErrorClass::UnknownOutcome {
            detail: "incomplete or unreadable JSON reply from local supervisor".to_owned(),
        },
        LocalTransportError::Protocol => RequestErrorClass::UnknownOutcome {
            detail: "unexpected or mismatched protocol reply from local supervisor".to_owned(),
        },
        other => RequestErrorClass::UnknownOutcome {
            detail: format!("local successor preparation did not complete ({other})"),
        },
    }
}

/// Classify errors from mutating `request_successor_candidate_evaluation`.
/// Transport/JSON/Protocol errors and `review_evidence_unavailable` are `UnknownOutcome` (zero
/// automatic retry; operator must choose idempotent same-key replay or leave unknown).
pub fn classify_request_successor_error(error: &LocalTransportError) -> RequestErrorClass {
    match error {
        LocalTransportError::Remote { code, .. } => match code {
            LocalErrorCode::ReviewEvidenceUnavailable => RequestErrorClass::UnknownOutcome {
                detail: "supervisor returned review_evidence_unavailable after successor submission — admission state is unknown; inspect recorded attempts or retry the same successor request key"
                    .to_owned(),
            },
            LocalErrorCode::EvaluationRequestPolicyUnresolved => {
                RequestErrorClass::DefiniteRefusal {
                    code: "evaluation_request_policy_unresolved",
                    message: "No scoped fixture successor grant or duplicate-risk confirmation authorized this successor. No successor was dispatched."
                        .to_owned(),
                }
            }
            LocalErrorCode::EvaluationRequestKeyConflict => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_key_conflict",
                message: "Successor request conflicted with the prepared key, identical intent, or an existing linked successor. Old-key retry remains readback-only."
                    .to_owned(),
            },
            LocalErrorCode::EvaluationRequestUnresolvedAttempt => {
                RequestErrorClass::DefiniteRefusal {
                    code: "evaluation_request_unresolved_attempt",
                    message: "An unconfirmed attempt blocks successor admission. Resolve or leave it unconfirmed first."
                        .to_owned(),
                }
            }
            LocalErrorCode::EvaluationRequestConcurrencyReached => {
                RequestErrorClass::DefiniteRefusal {
                    code: "evaluation_request_concurrency_reached",
                    message: "The evaluation concurrency ceiling is reached; successor admission was refused."
                        .to_owned(),
                }
            }
            LocalErrorCode::ReviewSelfRefused => RequestErrorClass::DefiniteRefusal {
                code: "review_self_refused",
                message: "Selected reviewer is the candidate author (self-review refused)."
                    .to_owned(),
            },
            LocalErrorCode::ReviewReviewerNotAdmitted => {
                RequestErrorClass::DefiniteRefusal {
                    code: "review_reviewer_not_admitted",
                    message: "Selected reviewer or configuration is not admitted for this Mission."
                        .to_owned(),
                }
            }
            LocalErrorCode::ReviewMissionMismatch => RequestErrorClass::DefiniteRefusal {
                code: "review_mission_mismatch",
                message: "Selected candidate does not belong to this Mission.".to_owned(),
            },
            LocalErrorCode::OutcomeCandidateNotFound => RequestErrorClass::DefiniteRefusal {
                code: "not_available_in_workspace",
                message: "Selected candidate is not available in this Workspace.".to_owned(),
            },
            LocalErrorCode::EvaluationRequestPaused => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_paused",
                message: "Workspace is paused; successor admission was refused.".to_owned(),
            },
            LocalErrorCode::EvaluationAttemptNotFound => RequestErrorClass::DefiniteRefusal {
                code: "not_available_in_workspace",
                message: "Predecessor attempt is not available in this Workspace.".to_owned(),
            },
            LocalErrorCode::ProtocolError => RequestErrorClass::DefiniteRefusal {
                code: "protocol_error",
                message: "This supervisor build does not support fixture successor admission."
                    .to_owned(),
            },
            LocalErrorCode::NotAuthenticated => RequestErrorClass::DefiniteRefusal {
                code: "not_authenticated",
                message: "The Beacon session is locked or not authenticated.".to_owned(),
            },
            LocalErrorCode::UnauthorizedClient => RequestErrorClass::DefiniteRefusal {
                code: "unauthorized_client",
                message: "This client token was rejected by the supervisor.".to_owned(),
            },
            other => RequestErrorClass::UnknownOutcome {
                detail: format!(
                    "supervisor returned an error after successor submission ({other:?})"
                ),
            },
        },
        LocalTransportError::InvalidTokenFile | LocalTransportError::InsecurePermissions => {
            RequestErrorClass::DefiniteRefusal {
                code: "local_credential_error",
                message: format!("Local supervisor credential check failed ({error})."),
            }
        }
        LocalTransportError::Io(cause) => RequestErrorClass::UnknownOutcome {
            detail: format!("local socket I/O did not complete ({})", cause.kind()),
        },
        LocalTransportError::Json(_) => RequestErrorClass::UnknownOutcome {
            detail: "incomplete or unreadable JSON reply from local supervisor".to_owned(),
        },
        LocalTransportError::Protocol => RequestErrorClass::UnknownOutcome {
            detail: "unexpected or incomplete protocol reply from local supervisor".to_owned(),
        },
        other => RequestErrorClass::UnknownOutcome {
            detail: format!("local successor request did not complete ({other})"),
        },
    }
}

struct AcceptedPredecessorOption {
    mission: MissionView,
    candidate: PreparedOutcomeCandidateDto,
    attempt_id: Uuid,
    evaluator_resident_id: Uuid,
}

fn collect_accepted_predecessors<G: TrialGateway>(
    gateway: &mut G,
    current_mission: &MissionView,
    current_candidate: &PreparedOutcomeCandidateDto,
) -> Result<Vec<AcceptedPredecessorOption>, String> {
    let mut options = Vec::new();
    let mut seen_attempts = HashSet::new();

    // Always inspect the current candidate first so same-candidate successors (e.g., new reviewer
    // or configuration) work even in minimal single-candidate setups.
    let current_summaries = gateway
        .list_candidate_evaluations(&current_candidate.manifest_digest.value)
        .map_err(|err| format_read_error("list candidate attempts for successor", &err))?;
    for summary in current_summaries {
        if summary.state == EvaluationAttemptStateDto::Interrupted
            && summary.accepted_unclosed
            && seen_attempts.insert(summary.attempt_id)
        {
            options.push(AcceptedPredecessorOption {
                mission: current_mission.clone(),
                candidate: current_candidate.clone(),
                attempt_id: summary.attempt_id,
                evaluator_resident_id: summary.evaluator_resident_id,
            });
        }
    }

    // Also scan other candidates/missions in the workspace so cross-candidate or cross-mission
    // successors can bind to an accepted predecessor from another candidate.
    if let Ok(projects) = gateway.projects() {
        for project in projects {
            if let Ok(missions) = gateway.missions(project.id) {
                for mission in missions {
                    if let Ok(candidates) = list_all_candidates(gateway, mission.id) {
                        for cand in candidates {
                            if cand.manifest_digest.value == current_candidate.manifest_digest.value
                                && mission.id == current_mission.id
                            {
                                continue;
                            }
                            if let Ok(summaries) =
                                gateway.list_candidate_evaluations(&cand.manifest_digest.value)
                            {
                                for summary in summaries {
                                    if summary.state == EvaluationAttemptStateDto::Interrupted
                                        && summary.accepted_unclosed
                                        && seen_attempts.insert(summary.attempt_id)
                                    {
                                        options.push(AcceptedPredecessorOption {
                                            mission: mission.clone(),
                                            candidate: cand.clone(),
                                            attempt_id: summary.attempt_id,
                                            evaluator_resident_id: summary.evaluator_resident_id,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(options)
}

#[allow(clippy::too_many_arguments)]
fn write_successor_comparison<W: Write>(
    out: &mut W,
    pred_mission: &MissionView,
    pred_candidate: &PreparedOutcomeCandidateDto,
    pred_loss: &EvaluationLossDto,
    target_mission: &MissionView,
    target_candidate: &PreparedOutcomeCandidateDto,
    new_reviewer_label: &str,
    new_reviewer_id: Uuid,
    new_configuration_id: Uuid,
    successor: &EvaluationSuccessorDto,
    reviewer_names: &HashMap<Uuid, String>,
) -> std::io::Result<()> {
    let pred_reviewer_label = reviewer_names
        .get(&pred_loss.evaluator_resident_id)
        .map(String::as_str)
        .unwrap_or("Resident");

    writeln!(
        out,
        "\n=== Prepare Linked Successor Review (Manual Confirmation Required) ==="
    )?;
    writeln!(out, "  Scope: {SYNTHETIC_ATTEMPT_NOTICE}")?;
    writeln!(out, "  Notice: {NON_JUDGMENT_NOTICE}")?;
    writeln!(out, "\n--- Old (Accepted-Unclosed Predecessor) Tuple ---")?;
    writeln!(out, "  Predecessor Attempt ID: {}", pred_loss.attempt_id)?;
    writeln!(
        out,
        "  Predecessor State: {}",
        format_attempt_state(pred_loss.state, pred_loss.accepted_unclosed)
    )?;
    writeln!(
        out,
        "  Predecessor Mission: {} ({})",
        pred_mission.desired_outcome, pred_mission.id
    )?;
    writeln!(
        out,
        "  Predecessor Candidate: {} · {} bytes",
        format_appendix_request(pred_candidate.appendix_request),
        pred_candidate.candidate_content_bytes
    )?;
    writeln!(
        out,
        "  Predecessor Manifest Digest: {}",
        pred_loss.manifest_digest
    )?;
    writeln!(
        out,
        "  Predecessor Artifact Digest: {}",
        pred_loss.artifact_digest
    )?;
    writeln!(
        out,
        "  Predecessor Reviewer: {pred_reviewer_label} ({})",
        pred_loss.evaluator_resident_id
    )?;
    writeln!(
        out,
        "  Predecessor Configuration: {}",
        pred_loss.evaluator_configuration_id
    )?;
    writeln!(
        out,
        "  Predecessor Request Key: {}",
        successor.predecessor_request_key
    )?;
    writeln!(
        out,
        "  Predecessor Acceptance Digest: {}",
        successor.predecessor_acceptance_digest
    )?;
    if let Some(reason) = &pred_loss.accepted_reason {
        writeln!(out, "  Predecessor Acceptance Reason: {reason}")?;
    }

    writeln!(out, "\n--- New (Materially Different Successor) Tuple ---")?;
    writeln!(
        out,
        "  Target Mission: {} ({})",
        target_mission.desired_outcome, target_mission.id
    )?;
    writeln!(
        out,
        "  Target Candidate: {} · {} bytes",
        format_appendix_request(target_candidate.appendix_request),
        target_candidate.candidate_content_bytes
    )?;
    writeln!(
        out,
        "  Target Manifest Digest: {}",
        target_candidate.manifest_digest.value
    )?;
    writeln!(
        out,
        "  Target Artifact Digest: {}",
        target_candidate.candidate_artifact_digest.value
    )?;
    writeln!(
        out,
        "  Target Reviewer: {new_reviewer_label} ({new_reviewer_id})"
    )?;
    writeln!(out, "  Target Configuration: {new_configuration_id}")?;
    writeln!(
        out,
        "  New Successor Request Key: {}",
        successor.request_key
    )?;

    writeln!(out, "\n--- Material Differences & Duplicate Risk ---")?;
    writeln!(
        out,
        "  Materially changed tuple fields: {}",
        format_changed_fields(&successor.changed)
    )?;
    writeln!(out, "  {SUCCESSOR_DUPLICATE_RISK_NOTICE}")?;
    writeln!(out, "  {OLD_KEY_READBACK_NOTICE}")?;
    Ok(())
}

pub fn run_successor_flow<G: TrialGateway, R: BufRead, W: Write>(
    gateway: &mut G,
    input: &mut R,
    out: &mut W,
    target_mission: &MissionView,
    target_candidate: &PreparedOutcomeCandidateDto,
    residents: &[ResidentAgentView],
    reviewer_names: &HashMap<Uuid, String>,
) -> Result<bool, RunError> {
    let accepted = match collect_accepted_predecessors(gateway, target_mission, target_candidate) {
        Ok(items) => items,
        Err(message) => {
            writeln!(out, "\n{message}")?;
            return Ok(true);
        }
    };

    if accepted.is_empty() {
        writeln!(
            out,
            "\nNo accepted-unclosed predecessor review attempt exists in this Workspace."
        )?;
        writeln!(
            out,
            "Linked successor admission is omitted: an unconfirmed loss must be explicitly closed first (Action 5), and a scoped fixture successor grant must exist. Old-key retry remains readback-only."
        )?;
        return Ok(true);
    }

    writeln!(
        out,
        "\nSelect accepted-unclosed predecessor attempt to link (by number, no pasted IDs):"
    )?;
    for (idx, item) in accepted.iter().enumerate() {
        let reviewer_label = reviewer_names
            .get(&item.evaluator_resident_id)
            .map(String::as_str)
            .unwrap_or("Resident");
        let short_id = &item.attempt_id.to_string()[..8];
        writeln!(
            out,
            "  {}. {} · {} · {} · attempt {}…",
            idx + 1,
            item.mission.desired_outcome,
            format_appendix_request(item.candidate.appendix_request),
            reviewer_label,
            short_id
        )?;
    }
    writeln!(out, "  c. Cancel (default — makes no write)")?;

    let Some(sel) = read_prompt_line(input, out, "Predecessor number [1-N/c] (default c): ")?
    else {
        return Ok(false);
    };
    if sel.is_empty() || sel.eq_ignore_ascii_case("c") {
        writeln!(out, "Successor flow cancelled (no write performed).")?;
        return Ok(true);
    }
    let Ok(index) = sel.parse::<usize>() else {
        writeln!(out, "Enter a valid predecessor number or 'c' to cancel.")?;
        return Ok(true);
    };
    let Some(chosen_pred) = index.checked_sub(1).and_then(|idx| accepted.get(idx)) else {
        writeln!(out, "Predecessor number out of range.")?;
        return Ok(true);
    };

    // Inspect predecessor (read-only) to verify accepted-unclosed state and read its tuple/digest.
    let pred_loss = match gateway.inspect_candidate_evaluation_loss(chosen_pred.attempt_id) {
        Ok(loss) => loss,
        Err(error) => {
            match classify_prepare_successor_error(&error) {
                RequestErrorClass::DefiniteRefusal { code, message } => {
                    writeln!(out, "\nRefused [{code}]: {message}")?;
                }
                RequestErrorClass::UnknownOutcome { detail } => {
                    writeln!(
                        out,
                        "\nCould not inspect predecessor acceptance evidence: {detail}. Successor dispatch is omitted."
                    )?;
                }
            }
            return Ok(true);
        }
    };
    if let Err(mismatch) = verify_loss_for_candidate(
        chosen_pred.mission.id,
        &chosen_pred.candidate,
        chosen_pred.attempt_id,
        &pred_loss,
    ) {
        writeln!(
            out,
            "\nRefused mismatched predecessor loss view: {mismatch}"
        )?;
        return Ok(true);
    }
    if pred_loss.state != EvaluationAttemptStateDto::Interrupted
        || !pred_loss.accepted_unclosed
        || pred_loss.can_accept
        || pred_loss.accepted_at_ms.is_none()
    {
        writeln!(
            out,
            "\nRefused: predecessor attempt {} is not a verified accepted-unclosed loss (state={:?}, acceptedUnclosed={}, canAccept={}). Successor dispatch is omitted.",
            pred_loss.attempt_id,
            pred_loss.state,
            pred_loss.accepted_unclosed,
            pred_loss.can_accept
        )?;
        return Ok(true);
    }

    let acceptance_digest = match &pred_loss.acceptance_digest {
        Some(digest) => digest.clone(),
        None => {
            writeln!(
                out,
                "\nNote: inspect_candidate_evaluation_loss did not expose acceptanceDigest on this supervisor revision."
            )?;
            writeln!(
                out,
                "Paste the verified 64-hex sequence-2 acceptance digest from the closure receipt (do NOT paste observedLossDigest; blank cancels):"
            )?;
            let Some(entered) =
                read_prompt_line(input, out, "Predecessor acceptanceDigest [64-hex/blank]: ")?
            else {
                return Ok(false);
            };
            let trimmed = entered.trim();
            if trimmed.is_empty() {
                writeln!(out, "Successor flow cancelled (no write performed).")?;
                return Ok(true);
            }
            if let Err(err) = verify_hex_sha256("predecessorAcceptanceDigest", trimmed) {
                writeln!(out, "Refused: {err}. Successor dispatch is omitted.")?;
                return Ok(true);
            }
            if pred_loss.observed_loss_digest.as_deref() == Some(trimmed) {
                writeln!(
                    out,
                    "Refused: entered digest matches observedLossDigest (seq-1 loss) rather than the sequence-2 acceptanceDigest. Successor dispatch is omitted."
                )?;
                return Ok(true);
            }
            trimmed.to_owned()
        }
    };

    // Select target reviewer & configuration for the target candidate via read-only review preview.
    let preview = match gateway.review_preview(
        target_mission.id,
        &target_candidate.manifest_digest.value,
        None,
    ) {
        Ok(preview) => preview,
        Err(error) => {
            writeln!(
                out,
                "{}",
                format_read_error("load prospective reviewers for successor", &error)
            )?;
            return Ok(true);
        }
    };
    let refreshed_residents = gateway.residents().unwrap_or_else(|_| residents.to_vec());
    let names = resolve_reviewer_names(Some(&preview), &refreshed_residents);
    let choices = build_reviewer_choices(target_mission, &preview, &refreshed_residents);
    if choices.is_empty() {
        writeln!(out, "No reviewers available on this Mission roster.")?;
        return Ok(true);
    }

    writeln!(
        out,
        "\nSelect target reviewer for the new successor tuple (by number, no pasted IDs):"
    )?;
    for (idx, reviewer) in choices.iter().enumerate() {
        let author_tag = if reviewer.is_author {
            " [candidate author — self-review refused]"
        } else {
            ""
        };
        writeln!(
            out,
            "  {}. {}{} · config {} · gaps: {}",
            idx + 1,
            reviewer.label,
            author_tag,
            reviewer.configuration_id,
            reviewer.gaps_summary
        )?;
    }
    writeln!(out, "  c. Cancel (default — makes no write)")?;

    let Some(rev_sel) =
        read_prompt_line(input, out, "Target reviewer number [1-N/c] (default c): ")?
    else {
        return Ok(false);
    };
    if rev_sel.is_empty() || rev_sel.eq_ignore_ascii_case("c") {
        writeln!(out, "Successor flow cancelled (no write performed).")?;
        return Ok(true);
    }
    let Ok(rev_idx) = rev_sel.parse::<usize>() else {
        writeln!(out, "Enter a valid reviewer number or 'c' to cancel.")?;
        return Ok(true);
    };
    let Some(selected_reviewer) = rev_idx.checked_sub(1).and_then(|idx| choices.get(idx)) else {
        writeln!(out, "Reviewer number out of range.")?;
        return Ok(true);
    };

    // Read-only prepare check: enforces scoped successor grant, non-identical tuple, and
    // predecessor linkage BEFORE showing the dispatch confirmation prompt.
    let prepared = match gateway.prepare_successor_candidate_evaluation(
        chosen_pred.attempt_id,
        &acceptance_digest,
        &target_candidate.manifest_digest.value,
        selected_reviewer.resident_id,
        selected_reviewer.configuration_id,
    ) {
        Ok(view) => view,
        Err(error) => {
            match classify_prepare_successor_error(&error) {
                RequestErrorClass::DefiniteRefusal { code, message } => {
                    writeln!(out, "\nRefused [{code}]: {message}")?;
                }
                RequestErrorClass::UnknownOutcome { detail } => {
                    writeln!(
                        out,
                        "\nCould not prepare linked successor request: {detail}. No successor request was dispatched."
                    )?;
                }
            }
            return Ok(true);
        }
    };

    if let Err(mismatch) =
        verify_successor_view(chosen_pred.attempt_id, &acceptance_digest, &prepared)
    {
        writeln!(
            out,
            "\nRefused mismatched successor prepare reply: {mismatch}"
        )?;
        return Ok(true);
    }
    if prepared.predecessor_request_key != pred_loss.request_key {
        writeln!(
            out,
            "\nRefused mismatched successor prepare reply: predecessorRequestKey disagreed with inspected predecessor requestKey."
        )?;
        return Ok(true);
    }

    write_successor_comparison(
        out,
        &chosen_pred.mission,
        &chosen_pred.candidate,
        &pred_loss,
        target_mission,
        target_candidate,
        &selected_reviewer.label,
        selected_reviewer.resident_id,
        selected_reviewer.configuration_id,
        &prepared,
        &names,
    )?;

    let prompt = format!(
        "Type '{SUCCESSOR_CONFIRM_KEYWORD}' to confirm duplicate risk and request this successor (blank or anything else cancels): "
    );
    let Some(confirm) = read_prompt_line(input, out, &prompt)? else {
        return Ok(false);
    };
    if confirm != SUCCESSOR_CONFIRM_KEYWORD {
        writeln!(
            out,
            "Successor dispatch cancelled (not confirmed). No request was sent."
        )?;
        return Ok(true);
    }

    dispatch_successor_and_recover(
        gateway,
        input,
        out,
        target_mission,
        target_candidate,
        chosen_pred.attempt_id,
        &pred_loss.request_key,
        &acceptance_digest,
        selected_reviewer.resident_id,
        selected_reviewer.configuration_id,
        &prepared,
        &names,
    )
}

#[allow(clippy::too_many_arguments)]
fn dispatch_successor_and_recover<G: TrialGateway, R: BufRead, W: Write>(
    gateway: &mut G,
    input: &mut R,
    out: &mut W,
    target_mission: &MissionView,
    target_candidate: &PreparedOutcomeCandidateDto,
    predecessor_attempt_id: Uuid,
    predecessor_request_key: &str,
    predecessor_acceptance_digest: &str,
    reviewer_id: Uuid,
    configuration_id: Uuid,
    prepared: &EvaluationSuccessorDto,
    reviewer_names: &HashMap<Uuid, String>,
) -> Result<bool, RunError> {
    loop {
        match gateway.request_successor_candidate_evaluation(
            predecessor_attempt_id,
            predecessor_acceptance_digest,
            &target_candidate.manifest_digest.value,
            reviewer_id,
            configuration_id,
            &prepared.request_key,
            true,
        ) {
            Ok((attempt, returned_successor)) => {
                if let Err(mismatch) = verify_successor_dispatch_reply(
                    target_mission.id,
                    target_candidate,
                    reviewer_id,
                    configuration_id,
                    predecessor_attempt_id,
                    predecessor_request_key,
                    predecessor_acceptance_digest,
                    &prepared.request_key,
                    &attempt,
                    &returned_successor,
                ) {
                    writeln!(out, "\nRefused mismatched successor reply: {mismatch}")?;
                    return Ok(true);
                }
                writeln!(out, "\n=== Linked Successor Review Request Recorded ===")?;
                writeln!(
                    out,
                    "  Predecessor Attempt ID: {}",
                    returned_successor.predecessor_attempt_id
                )?;
                writeln!(
                    out,
                    "  Predecessor Request Key: {}",
                    returned_successor.predecessor_request_key
                )?;
                writeln!(
                    out,
                    "  Predecessor Acceptance Digest: {}",
                    returned_successor.predecessor_acceptance_digest
                )?;
                writeln!(
                    out,
                    "  Materially changed tuple fields: {}",
                    format_changed_fields(&returned_successor.changed)
                )?;
                writeln!(
                    out,
                    "  Duplicate risk acknowledged: duplicateRisk={}",
                    returned_successor.duplicate_risk
                )?;
                write_attempt_details(
                    out,
                    &attempt,
                    reviewer_names,
                    Some(&returned_successor.request_key),
                )?;
                return Ok(true);
            }
            Err(error) => match classify_request_successor_error(&error) {
                RequestErrorClass::DefiniteRefusal { code, message } => {
                    writeln!(out, "\nRefused [{code}]: {message}")?;
                    return Ok(true);
                }
                RequestErrorClass::UnknownOutcome { detail } => {
                    writeln!(
                        out,
                        "\n=== SUCCESSOR OUTCOME UNKNOWN — INCOMPLETE LOCAL REPLY ==="
                    )?;
                    writeln!(out, "Detail: {detail}")?;
                    writeln!(
                        out,
                        "Outcome is unknown: Beacon could not confirm whether the linked successor request was recorded."
                    )?;
                    writeln!(out, "No automatic retry was made.")?;
                    writeln!(out, "Held Predecessor Attempt ID: {predecessor_attempt_id}")?;
                    writeln!(
                        out,
                        "Held Predecessor Acceptance Digest: {predecessor_acceptance_digest}"
                    )?;
                    writeln!(out, "Held Successor Request Key: {}", prepared.request_key)?;
                    writeln!(out, "Held Target Reviewer: {reviewer_id}")?;
                    writeln!(out, "Held Target Configuration: {configuration_id}")?;

                    loop {
                        writeln!(out, "\nSuccessor recovery actions:")?;
                        writeln!(
                            out,
                            "  1. Retry the SAME successor request key (idempotent replay / readback)"
                        )?;
                        writeln!(
                            out,
                            "  2. Inspect recorded attempts for this candidate (read-only; keeps outcome unknown)"
                        )?;
                        writeln!(out, "  b. Return to candidate menu (keep outcome unknown)")?;
                        writeln!(out, "  q. Quit")?;

                        let Some(action) =
                            read_prompt_line(input, out, "Successor recovery [1/2/b/q]: ")?
                        else {
                            return Ok(false);
                        };
                        match action.as_str() {
                            "1" => {
                                writeln!(
                                    out,
                                    "Retrying same successor request key {}...",
                                    prepared.request_key
                                )?;
                                break;
                            }
                            "2" => {
                                if let Err(err) = load_and_print_attempts(
                                    gateway,
                                    out,
                                    target_mission.id,
                                    target_candidate,
                                    reviewer_names,
                                )? {
                                    writeln!(out, "Readback error: {err}")?;
                                }
                                writeln!(
                                    out,
                                    "\nOutcome for held successor request key {} remains UNKNOWN until retried with the same key.",
                                    prepared.request_key
                                )?;
                            }
                            "b" | "B" => return Ok(true),
                            "q" | "Q" => return Ok(false),
                            _ => writeln!(out, "Enter 1, 2, 'b', or 'q'.")?,
                        }
                    }
                }
            },
        }
    }
}
