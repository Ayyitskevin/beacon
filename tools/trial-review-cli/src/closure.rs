//! Fixture-only unconfirmed review inspection and explicit local closure workflow.
//!
//! Implements the wire contract in `closure-fixture/owner/interface.md` and operator rules in
//! `unconfirmed-policy/POLICY.md` (`g5ceeaeac4eb`). All decisions are explicit; leaving an
//! attempt unconfirmed is always the default and makes zero writes.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use beacond::{
    EvaluationAttemptDto, EvaluationAttemptStateDto, LocalErrorCode, LocalTransportError,
    MissionView, PreparedOutcomeCandidateDto,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    NON_JUDGMENT_NOTICE, RequestErrorClass, RunError, SYNTHETIC_ATTEMPT_NOTICE, TrialGateway,
    format_appendix_request, format_attempt_state, read_prompt_line, verify_attempt_for_candidate,
    write_attempt_details,
};

const PROTOCOL_VERSION: u16 = 1;
const MAX_CLOSURE_RESPONSE_BYTES: u64 = 64 * 1024;
const CLIENT_TIMEOUT: Duration = Duration::from_secs(7);
const MAX_REASON_UTF8_BYTES: usize = 256;

pub const CLOSURE_ACK_STATEMENT: &str = "The reviewer may already have received this request. Closing it records my decision. It sends nothing.";
pub const CLOSURE_NO_SIDE_EFFECT_NOTICE: &str = "This decision records local closure only. It produces no review judgment, Evaluation, publication, provider call, or installation Resume.";
pub const DELIVERY_SILENCE_NOTICE: &str = "Delivery, remote completion, and usage remain UNKNOWN wherever local evidence is silent. An empty log, elapsed deadline, or dead local owner cannot establish that remote work never ran or stopped.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LossCauseDto {
    SupervisorLost,
    TaskLost,
    LeaseExpired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LastVerifiedObservationDto {
    NoneObserved,
    HeadersRetained,
    PartialBodyRetained,
}

/// Closed loss-inspection and closure view matching `owner/interface.md`.
/// Every field is required on the wire; nullable fields must be present as `null`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationLossDto {
    pub workspace_id: Uuid,
    pub mission_id: Uuid,
    pub manifest_digest: String,
    pub artifact_digest: String,
    pub evaluator_resident_id: Uuid,
    pub evaluator_configuration_id: Uuid,
    pub request_key: String,
    pub attempt_id: Uuid,
    pub run_id: Uuid,
    pub invocation_id: Uuid,
    pub generation: Uuid,
    pub packet_digest: String,
    pub state: EvaluationAttemptStateDto,
    pub accepted_unclosed: bool,
    pub can_accept: bool,
    pub requested_at_ms: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub lost_at_ms: Option<u64>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub loss_cause: Option<LossCauseDto>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub observed_loss_digest: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub last_verified_observation: Option<LastVerifiedObservationDto>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub accepted_at_ms: Option<u64>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub accepted_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_digest: Option<String>,
}

#[derive(Serialize)]
#[serde(deny_unknown_fields)]
struct WireRequest<'a, C: Serialize> {
    protocol: u16,
    token: &'a str,
    command: C,
}

#[derive(Serialize)]
#[serde(tag = "name", rename_all = "snake_case")]
enum ClosureCommand<'a> {
    #[serde(rename_all = "camelCase")]
    InspectCandidateEvaluationLoss { attempt_id: Uuid },
    #[serde(rename_all = "camelCase")]
    CloseCandidateEvaluationLoss {
        attempt_id: Uuid,
        observed_loss_digest: &'a str,
        reason: &'a str,
        confirmed: bool,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireResponse<R> {
    protocol: u16,
    result: Option<R>,
    error: Option<ClosureWireError>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ClosureResult {
    InspectCandidateEvaluationLoss { loss: EvaluationLossDto },
    CloseCandidateEvaluationLoss { loss: EvaluationLossDto },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClosureWireError {
    code: LocalErrorCode,
    retry_after_ms: Option<u64>,
}

fn read_private_token(token_path: &Path) -> Result<Zeroizing<String>, LocalTransportError> {
    let meta = fs::symlink_metadata(token_path).map_err(LocalTransportError::Io)?;
    if !meta.is_file() || meta.nlink() != 1 || meta.mode() & 0o077 != 0 {
        return Err(LocalTransportError::InsecurePermissions);
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(token_path)
        .map_err(LocalTransportError::Io)?;
    let opened_meta = file.metadata().map_err(LocalTransportError::Io)?;
    if !opened_meta.is_file() || opened_meta.nlink() != 1 || opened_meta.mode() & 0o077 != 0 {
        return Err(LocalTransportError::InsecurePermissions);
    }
    let mut raw = Zeroizing::new(String::new());
    Read::by_ref(&mut file)
        .take(512)
        .read_to_string(&mut raw)
        .map_err(LocalTransportError::Io)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw.len() >= 512 {
        return Err(LocalTransportError::InvalidTokenFile);
    }
    Ok(Zeroizing::new(trimmed.to_owned()))
}

pub(crate) fn send_fixture_command<C: Serialize, R: for<'de> Deserialize<'de>>(
    socket_path: &Path,
    token_path: &Path,
    command: C,
    max_response_bytes: u64,
) -> Result<R, LocalTransportError> {
    let token = read_private_token(token_path)?;
    let envelope = WireRequest {
        protocol: PROTOCOL_VERSION,
        token: token.as_str(),
        command,
    };
    let serialized =
        Zeroizing::new(serde_json::to_vec(&envelope).map_err(LocalTransportError::Json)?);
    let mut stream = UnixStream::connect(socket_path).map_err(LocalTransportError::Io)?;
    stream
        .set_read_timeout(Some(CLIENT_TIMEOUT))
        .map_err(LocalTransportError::Io)?;
    stream
        .set_write_timeout(Some(CLIENT_TIMEOUT))
        .map_err(LocalTransportError::Io)?;
    stream
        .write_all(&serialized)
        .map_err(LocalTransportError::Io)?;
    stream
        .shutdown(Shutdown::Write)
        .map_err(LocalTransportError::Io)?;
    let mut bytes = Zeroizing::new(Vec::new());
    stream
        .take(max_response_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(LocalTransportError::Io)?;
    if bytes.len() as u64 > max_response_bytes {
        return Err(LocalTransportError::Protocol);
    }
    let response: WireResponse<R> =
        serde_json::from_slice(&bytes).map_err(LocalTransportError::Json)?;
    if response.protocol != PROTOCOL_VERSION {
        return Err(LocalTransportError::Protocol);
    }
    match (response.result, response.error) {
        (Some(result), None) => Ok(result),
        (None, Some(error)) => Err(LocalTransportError::Remote {
            code: error.code,
            retry_after_ms: error.retry_after_ms,
        }),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn send_closure_command(
    socket_path: &Path,
    token_path: &Path,
    command: ClosureCommand<'_>,
) -> Result<ClosureResult, LocalTransportError> {
    send_fixture_command(socket_path, token_path, command, MAX_CLOSURE_RESPONSE_BYTES)
}

pub fn send_inspect_loss(
    socket_path: &Path,
    token_path: &Path,
    attempt_id: Uuid,
) -> Result<EvaluationLossDto, LocalTransportError> {
    match send_closure_command(
        socket_path,
        token_path,
        ClosureCommand::InspectCandidateEvaluationLoss { attempt_id },
    )? {
        ClosureResult::InspectCandidateEvaluationLoss { loss } if loss.attempt_id == attempt_id => {
            Ok(loss)
        }
        _ => Err(LocalTransportError::Protocol),
    }
}

pub fn send_close_loss(
    socket_path: &Path,
    token_path: &Path,
    attempt_id: Uuid,
    observed_loss_digest: &str,
    reason: &str,
    confirmed: bool,
) -> Result<EvaluationLossDto, LocalTransportError> {
    match send_closure_command(
        socket_path,
        token_path,
        ClosureCommand::CloseCandidateEvaluationLoss {
            attempt_id,
            observed_loss_digest,
            reason,
            confirmed,
        },
    )? {
        ClosureResult::CloseCandidateEvaluationLoss { loss } if loss.attempt_id == attempt_id => {
            Ok(loss)
        }
        _ => Err(LocalTransportError::Protocol),
    }
}

pub fn verify_hex_sha256(field: &str, value: &str) -> Result<(), String> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(format!(
            "supervisor returned malformed {field} (expected 64 lowercase hex chars)"
        ));
    }
    Ok(())
}

pub fn validate_closure_reason(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("reason must be non-blank".to_owned());
    }
    if trimmed.len() > MAX_REASON_UTF8_BYTES {
        return Err(format!(
            "reason must be at most {MAX_REASON_UTF8_BYTES} UTF-8 bytes (got {})",
            trimmed.len()
        ));
    }
    if trimmed.chars().any(|ch| ch.is_control()) {
        return Err("reason must not contain control characters".to_owned());
    }
    Ok(trimmed.to_owned())
}

pub fn verify_loss_for_candidate(
    mission_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    expected_attempt_id: Uuid,
    loss: &EvaluationLossDto,
) -> Result<(), String> {
    if loss.attempt_id != expected_attempt_id {
        return Err(format!(
            "loss view attempt {} disagreed with expected attempt {expected_attempt_id}",
            loss.attempt_id
        ));
    }
    if loss.mission_id != mission_id {
        return Err(format!(
            "loss view attempt {} belongs to Mission {}, refusing to attach to held Mission {mission_id}",
            loss.attempt_id, loss.mission_id
        ));
    }
    if loss.manifest_digest != candidate.manifest_digest.value {
        return Err(format!(
            "loss view manifest digest disagreed with held candidate {}",
            candidate.manifest_digest.value
        ));
    }
    if loss.artifact_digest != candidate.candidate_artifact_digest.value {
        return Err("loss view artifact digest disagreed with held candidate".to_owned());
    }
    verify_hex_sha256("manifestDigest", &loss.manifest_digest)?;
    verify_hex_sha256("artifactDigest", &loss.artifact_digest)?;
    verify_hex_sha256("requestKey", &loss.request_key)?;
    verify_hex_sha256("packetDigest", &loss.packet_digest)?;
    if let Some(digest) = &loss.observed_loss_digest {
        verify_hex_sha256("observedLossDigest", digest)?;
    }
    if let Some(digest) = &loss.acceptance_digest {
        verify_hex_sha256("acceptanceDigest", digest)?;
    }
    Ok(())
}

pub fn verify_closed_loss(
    mission_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    expected_attempt_id: Uuid,
    expected_loss_digest: &str,
    expected_reason: &str,
    loss: &EvaluationLossDto,
) -> Result<(), String> {
    verify_loss_for_candidate(mission_id, candidate, expected_attempt_id, loss)?;
    if loss.observed_loss_digest.as_deref() != Some(expected_loss_digest) {
        return Err(
            "closed loss reply observedLossDigest disagreed with confirmed loss digest".to_owned(),
        );
    }
    if loss.state != EvaluationAttemptStateDto::Interrupted || !loss.accepted_unclosed {
        return Err(format!(
            "closed loss reply did not report interrupted with acceptedUnclosed=true (got {:?}, acceptedUnclosed={})",
            loss.state, loss.accepted_unclosed
        ));
    }
    if loss.can_accept {
        return Err("closed loss reply still reported canAccept=true".to_owned());
    }
    if loss.accepted_at_ms.is_none() {
        return Err("closed loss reply is missing acceptedAtMs".to_owned());
    }
    if loss.accepted_reason.as_deref() != Some(expected_reason) {
        return Err(format!(
            "closed loss reply acceptedReason disagreed with confirmed reason (got {:?})",
            loss.accepted_reason
        ));
    }
    Ok(())
}

pub fn format_loss_cause(cause: Option<LossCauseDto>) -> &'static str {
    match cause {
        Some(LossCauseDto::SupervisorLost) => {
            "Supervisor lost before terminal retention (local loss only; remote status unknown)"
        }
        Some(LossCauseDto::TaskLost) => {
            "Local review task lost before terminal retention (local loss only; remote status unknown)"
        }
        Some(LossCauseDto::LeaseExpired) => {
            "Local lease expired before terminal retention (local loss only; remote status unknown)"
        }
        None => "Concrete loss cause not recorded (local loss only; remote status unknown)",
    }
}

pub fn format_last_observation(obs: Option<LastVerifiedObservationDto>) -> &'static str {
    match obs {
        Some(LastVerifiedObservationDto::NoneObserved) | None => "No observation retained",
        Some(LastVerifiedObservationDto::HeadersRetained) => "Headers retained",
        Some(LastVerifiedObservationDto::PartialBodyRetained) => "Partial body retained",
    }
}

pub fn classify_inspect_loss_error(error: &LocalTransportError) -> RequestErrorClass {
    match error {
        LocalTransportError::Remote { code, .. } => match code {
            LocalErrorCode::EvaluationAttemptNotFound => RequestErrorClass::DefiniteRefusal {
                code: "not_available_in_workspace",
                message: "This review attempt is not available in this Workspace.".to_owned(),
            },
            LocalErrorCode::EvaluationRequestPolicyUnresolved => {
                RequestErrorClass::DefiniteRefusal {
                    code: "evaluation_request_policy_unresolved",
                    message: "Unconfirmed loss inspection is unavailable for this build or Workspace."
                        .to_owned(),
                }
            }
            LocalErrorCode::NotAuthenticated => RequestErrorClass::DefiniteRefusal {
                code: "not_authenticated",
                message: "The Beacon session is locked or not authenticated.".to_owned(),
            },
            LocalErrorCode::UnauthorizedClient => RequestErrorClass::DefiniteRefusal {
                code: "unauthorized_client",
                message: "This client token was rejected by the supervisor.".to_owned(),
            },
            LocalErrorCode::ReviewEvidenceUnavailable => RequestErrorClass::DefiniteRefusal {
                code: "review_evidence_unavailable",
                message:
                    "Local store or loss evidence could not be verified; attempt held for reconciliation."
                        .to_owned(),
            },
            LocalErrorCode::ProtocolError => RequestErrorClass::DefiniteRefusal {
                code: "protocol_error",
                message:
                    "This supervisor build does not support fixture unconfirmed-loss commands."
                        .to_owned(),
            },
            other => RequestErrorClass::UnknownOutcome {
                detail: format!("supervisor returned an error while inspecting loss ({other:?})"),
            },
        },
        LocalTransportError::Io(cause) => RequestErrorClass::UnknownOutcome {
            detail: format!("local socket I/O did not complete ({})", cause.kind()),
        },
        LocalTransportError::Json(_) => RequestErrorClass::UnknownOutcome {
            detail: "incomplete or unreadable JSON reply from local supervisor".to_owned(),
        },
        LocalTransportError::Protocol => RequestErrorClass::UnknownOutcome {
            detail: "unexpected or incomplete protocol reply from local supervisor".to_owned(),
        },
        LocalTransportError::InvalidTokenFile | LocalTransportError::InsecurePermissions => {
            RequestErrorClass::DefiniteRefusal {
                code: "local_credential_error",
                message: format!("Local supervisor credential check failed ({error})."),
            }
        }
        other => RequestErrorClass::UnknownOutcome {
            detail: format!("local inspection did not complete ({other})"),
        },
    }
}

/// Classify errors from mutating `close_candidate_evaluation_loss`.
/// Transport truncation/EOF, JSON/protocol errors, and `review_evidence_unavailable` are treated
/// as `UnknownOutcome` so the CLI never claims closure succeeded or failed when commit status is
/// uncertain.
pub fn classify_close_loss_error(error: &LocalTransportError) -> RequestErrorClass {
    match error {
        LocalTransportError::Remote { code, .. } => match code {
            LocalErrorCode::EvaluationRequestPolicyUnresolved => {
                RequestErrorClass::DefiniteRefusal {
                    code: "evaluation_request_policy_unresolved",
                    message: "Retained admission policy or fixture configuration does not allow local closure. Attempt was not closed."
                        .to_owned(),
                }
            }
            LocalErrorCode::EvaluationRequestKeyConflict => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_key_conflict",
                message: "Closure confirmation conflicted with the recorded immutable loss digest or prior acceptance reason. Refetching current evidence."
                    .to_owned(),
            },
            LocalErrorCode::EvaluationRequestUnresolvedAttempt => {
                RequestErrorClass::DefiniteRefusal {
                    code: "evaluation_request_unresolved_attempt",
                    message: "Attempt is not in an eligible unconfirmed state for this closure (for example, a terminal response, live task, or state change exists). Refetching current evidence."
                        .to_owned(),
                }
            }
            LocalErrorCode::EvaluationAttemptNotFound => RequestErrorClass::DefiniteRefusal {
                code: "not_available_in_workspace",
                message:
                    "This review attempt is not available in this Workspace. No closure was recorded."
                        .to_owned(),
            },
            LocalErrorCode::NotAuthenticated => RequestErrorClass::DefiniteRefusal {
                code: "not_authenticated",
                message: "The Beacon session is locked or not authenticated. No closure was recorded."
                    .to_owned(),
            },
            LocalErrorCode::UnauthorizedClient => RequestErrorClass::DefiniteRefusal {
                code: "unauthorized_client",
                message: "This client token was rejected by the supervisor. No closure was recorded."
                    .to_owned(),
            },
            LocalErrorCode::ProtocolError => RequestErrorClass::DefiniteRefusal {
                code: "protocol_error",
                message:
                    "This supervisor build does not support fixture unconfirmed-loss closure. No closure was recorded."
                        .to_owned(),
            },
            LocalErrorCode::ReviewEvidenceUnavailable => RequestErrorClass::UnknownOutcome {
                detail: "supervisor returned review_evidence_unavailable; Beacon cannot confirm whether closure committed — refetch current evidence"
                    .to_owned(),
            },
            other => RequestErrorClass::UnknownOutcome {
                detail: format!("supervisor returned an unclassified closure error ({other:?})"),
            },
        },
        LocalTransportError::Io(cause) => RequestErrorClass::UnknownOutcome {
            detail: format!("local socket I/O did not complete ({})", cause.kind()),
        },
        LocalTransportError::Json(_) => RequestErrorClass::UnknownOutcome {
            detail: "incomplete or unreadable JSON reply from local supervisor".to_owned(),
        },
        LocalTransportError::Protocol => RequestErrorClass::UnknownOutcome {
            detail: "unexpected or incomplete protocol reply from local supervisor".to_owned(),
        },
        LocalTransportError::InvalidTokenFile | LocalTransportError::InsecurePermissions => {
            RequestErrorClass::DefiniteRefusal {
                code: "local_credential_error",
                message: format!(
                    "Local supervisor credential check failed before sending ({error}). No closure was recorded."
                ),
            }
        }
        other => RequestErrorClass::UnknownOutcome {
            detail: format!("local closure request did not complete ({other})"),
        },
    }
}

fn write_loss_summary<W: Write>(
    out: &mut W,
    mission: &MissionView,
    candidate: &PreparedOutcomeCandidateDto,
    loss: &EvaluationLossDto,
    reviewer_names: &HashMap<Uuid, String>,
) -> std::io::Result<()> {
    let reviewer_label = reviewer_names
        .get(&loss.evaluator_resident_id)
        .map(String::as_str)
        .unwrap_or("Resident");
    writeln!(
        out,
        "\n=== Unconfirmed Review Loss Inspection (Fixture-Only) ==="
    )?;
    writeln!(out, "  Scope: {SYNTHETIC_ATTEMPT_NOTICE}")?;
    writeln!(out, "  Notice: {NON_JUDGMENT_NOTICE}")?;
    writeln!(out, "  Mission: {}", mission.desired_outcome)?;
    writeln!(
        out,
        "  Candidate: {} · {} bytes",
        format_appendix_request(candidate.appendix_request),
        candidate.candidate_content_bytes
    )?;
    writeln!(
        out,
        "  Reviewer: {reviewer_label} ({})",
        loss.evaluator_resident_id
    )?;
    writeln!(
        out,
        "  Admitted configuration: {}",
        loss.evaluator_configuration_id
    )?;
    writeln!(out, "  Requested at (ms): {}", loss.requested_at_ms)?;
    writeln!(
        out,
        "  Last verified local observation: {}",
        format_last_observation(loss.last_verified_observation)
    )?;
    writeln!(out, "  {DELIVERY_SILENCE_NOTICE}")?;
    match loss.lost_at_ms {
        Some(ts) => writeln!(out, "  Loss recorded at (ms): {ts}")?,
        None => writeln!(out, "  Loss recorded at (ms): None")?,
    }
    writeln!(out, "  Loss cause: {}", format_loss_cause(loss.loss_cause))?;
    writeln!(
        out,
        "  State: {}",
        format_attempt_state(loss.state, loss.accepted_unclosed)
    )?;

    if loss.state == EvaluationAttemptStateDto::Interrupted && loss.accepted_unclosed {
        writeln!(
            out,
            "  Disposition: Closed locally · delivery still unknown (acceptedUnclosed=true, canAccept=false)"
        )?;
        if let Some(ts) = loss.accepted_at_ms {
            writeln!(out, "  Accepted at (ms): {ts}")?;
        }
        if let Some(reason) = &loss.accepted_reason {
            writeln!(out, "  Recorded acceptance reason: {reason}")?;
        }
    } else if loss.state == EvaluationAttemptStateDto::Unconfirmed && !loss.can_accept {
        writeln!(
            out,
            "  Disposition: Local closure is NOT permitted (retained admission policy sets acceptUnclosed=false or eligibility failed). Attempt remains unconfirmed."
        )?;
    } else if loss.state == EvaluationAttemptStateDto::Unconfirmed && loss.can_accept {
        writeln!(
            out,
            "  Disposition: Unconfirmed — eligible for explicit local closure (retained admission policy permits acceptance). Default action is Leave unconfirmed."
        )?;
    }
    Ok(())
}

fn write_loss_evidence_ids<W: Write>(out: &mut W, loss: &EvaluationLossDto) -> std::io::Result<()> {
    writeln!(out, "\n--- Verified Evidence Identifiers ---")?;
    writeln!(out, "  Workspace ID: {}", loss.workspace_id)?;
    writeln!(out, "  Mission ID: {}", loss.mission_id)?;
    writeln!(out, "  Candidate manifest digest: {}", loss.manifest_digest)?;
    writeln!(out, "  Candidate artifact digest: {}", loss.artifact_digest)?;
    writeln!(out, "  Original request key: {}", loss.request_key)?;
    writeln!(out, "  Attempt ID: {}", loss.attempt_id)?;
    writeln!(out, "  Run ID: {}", loss.run_id)?;
    writeln!(out, "  Invocation ID: {}", loss.invocation_id)?;
    writeln!(out, "  Generation: {}", loss.generation)?;
    writeln!(out, "  Frozen packet digest: {}", loss.packet_digest)?;
    match &loss.observed_loss_digest {
        Some(digest) => writeln!(out, "  Observed loss digest: {digest}")?,
        None => writeln!(out, "  Observed loss digest: None")?,
    }
    if let Some(digest) = &loss.acceptance_digest {
        writeln!(out, "  Acceptance digest: {digest}")?;
    }
    writeln!(out, "  canAccept: {}", loss.can_accept)?;
    writeln!(out, "  acceptedUnclosed: {}", loss.accepted_unclosed)?;
    Ok(())
}

fn check_original_and_inspect<G: TrialGateway, W: Write>(
    gateway: &mut G,
    out: &mut W,
    mission: &MissionView,
    candidate: &PreparedOutcomeCandidateDto,
    attempt_id: Uuid,
    reviewer_names: &HashMap<Uuid, String>,
) -> std::io::Result<Option<(EvaluationAttemptDto, Option<EvaluationLossDto>)>> {
    let attempt = match gateway.read_candidate_evaluation(attempt_id) {
        Ok(attempt) => attempt,
        Err(error) => {
            match classify_inspect_loss_error(&error) {
                RequestErrorClass::DefiniteRefusal { code, message } => {
                    writeln!(
                        out,
                        "\nCould not check original request [{code}]: {message}"
                    )?;
                }
                RequestErrorClass::UnknownOutcome { detail } => {
                    writeln!(out, "\nCould not check original request: {detail}")?;
                }
            }
            return Ok(None);
        }
    };
    if let Err(mismatch) = verify_attempt_for_candidate(mission.id, candidate, &attempt) {
        writeln!(out, "\nRefused mismatched attempt readback: {mismatch}")?;
        return Ok(None);
    }

    writeln!(out, "\n--- Check Original Request ---")?;
    write_attempt_details(out, &attempt, reviewer_names, None)?;

    if matches!(
        attempt.state,
        EvaluationAttemptStateDto::ResponseRetained | EvaluationAttemptStateDto::ResponseInvalid
    ) {
        writeln!(
            out,
            "\nThis attempt already has a verified terminal record ({:?}); no unconfirmed-loss closure applies.",
            attempt.state
        )?;
        return Ok(Some((attempt, None)));
    }
    if attempt.state == EvaluationAttemptStateDto::Requesting {
        writeln!(
            out,
            "\nThis attempt is still requesting (in flight); no local loss is recorded and closure is unavailable."
        )?;
        return Ok(Some((attempt, None)));
    }

    match gateway.inspect_candidate_evaluation_loss(attempt_id) {
        Ok(loss) => {
            if let Err(mismatch) =
                verify_loss_for_candidate(mission.id, candidate, attempt_id, &loss)
            {
                writeln!(
                    out,
                    "\nRefused mismatched loss inspection reply: {mismatch}"
                )?;
                return Ok(None);
            }
            write_loss_summary(out, mission, candidate, &loss, reviewer_names)?;
            Ok(Some((attempt, Some(loss))))
        }
        Err(error) => {
            match classify_inspect_loss_error(&error) {
                RequestErrorClass::DefiniteRefusal { code, message } => {
                    writeln!(
                        out,
                        "\nCould not inspect unconfirmed loss [{code}]: {message}"
                    )?;
                }
                RequestErrorClass::UnknownOutcome { detail } => {
                    writeln!(out, "\nCould not inspect unconfirmed loss: {detail}")?;
                }
            }
            Ok(None)
        }
    }
}

pub fn run_unconfirmed_closure_flow<G: TrialGateway, R: BufRead, W: Write>(
    gateway: &mut G,
    input: &mut R,
    out: &mut W,
    mission: &MissionView,
    candidate: &PreparedOutcomeCandidateDto,
    reviewer_names: &HashMap<Uuid, String>,
) -> Result<bool, RunError> {
    let summaries = match gateway.list_candidate_evaluations(&candidate.manifest_digest.value) {
        Ok(list) => list,
        Err(error) => {
            match classify_inspect_loss_error(&error) {
                RequestErrorClass::DefiniteRefusal { code, message } => {
                    writeln!(out, "Could not list recorded attempts [{code}]: {message}")?;
                }
                RequestErrorClass::UnknownOutcome { detail } => {
                    writeln!(out, "Could not list recorded attempts: {detail}")?;
                }
            }
            return Ok(true);
        }
    };

    if summaries.is_empty() {
        writeln!(
            out,
            "\nNo recorded review requests found for this candidate."
        )?;
        return Ok(true);
    }

    writeln!(
        out,
        "\nSelect recorded review attempt to check (by number, no pasted IDs):"
    )?;
    for (idx, summary) in summaries.iter().enumerate() {
        let reviewer_label = reviewer_names
            .get(&summary.evaluator_resident_id)
            .map(String::as_str)
            .unwrap_or("Resident");
        let short_id = &summary.attempt_id.to_string()[..8];
        writeln!(
            out,
            "  {}. {} · {} · attempt {}…",
            idx + 1,
            format_attempt_state(summary.state, summary.accepted_unclosed),
            reviewer_label,
            short_id
        )?;
    }
    writeln!(out, "  c. Cancel")?;

    let Some(sel) = read_prompt_line(input, out, "Attempt number [1-N/c]: ")? else {
        return Ok(false);
    };
    if sel.eq_ignore_ascii_case("c") || sel.is_empty() {
        return Ok(true);
    }
    let Ok(index) = sel.parse::<usize>() else {
        writeln!(out, "Enter a valid attempt number or 'c' to cancel.")?;
        return Ok(true);
    };
    let Some(selected) = index.checked_sub(1).and_then(|idx| summaries.get(idx)) else {
        writeln!(out, "Attempt number out of range.")?;
        return Ok(true);
    };

    let attempt_id = selected.attempt_id;
    let Some((_attempt, Some(mut current_loss))) =
        check_original_and_inspect(gateway, out, mission, candidate, attempt_id, reviewer_names)?
    else {
        return Ok(true);
    };

    loop {
        let eligible = current_loss.state == EvaluationAttemptStateDto::Unconfirmed
            && current_loss.can_accept
            && current_loss.observed_loss_digest.is_some();

        writeln!(
            out,
            "\nUnconfirmed review actions (default: Leave unconfirmed):"
        )?;
        writeln!(out, "  1. Check original request (read-only refresh)")?;
        writeln!(out, "  e. Expand full verified evidence identifiers")?;
        writeln!(out, "  l. Leave unconfirmed (default — makes no write)")?;
        if eligible {
            writeln!(
                out,
                "  a. Accept uncertainty and close locally (requires reason + explicit confirmation)"
            )?;
        }
        writeln!(out, "  q. Quit")?;

        let prompt = if eligible {
            "Disposition [1/e/l/a/q] (default l): "
        } else {
            "Disposition [1/e/l/q] (default l): "
        };
        let Some(action) = read_prompt_line(input, out, prompt)? else {
            return Ok(false);
        };

        match action.as_str() {
            "" | "l" | "L" | "b" | "B" => {
                writeln!(out, "Left attempt unchanged (no write performed).")?;
                return Ok(true);
            }
            "q" | "Q" => return Ok(false),
            "e" | "E" => {
                write_loss_evidence_ids(out, &current_loss)?;
            }
            "1" => {
                match check_original_and_inspect(
                    gateway,
                    out,
                    mission,
                    candidate,
                    attempt_id,
                    reviewer_names,
                )? {
                    Some((_attempt, Some(updated))) => current_loss = updated,
                    Some((_attempt, None)) => return Ok(true),
                    None => {}
                }
            }
            "a" | "A" if eligible => {
                let loss_digest = current_loss
                    .observed_loss_digest
                    .clone()
                    .expect("eligible requires observed_loss_digest");
                writeln!(out, "\n=== Confirm Local Closure With Delivery Unknown ===")?;
                writeln!(out, "  Acknowledgment: \"{CLOSURE_ACK_STATEMENT}\"")?;
                writeln!(out, "  Notice: {CLOSURE_NO_SIDE_EFFECT_NOTICE}")?;
                writeln!(out, "  Attempt ID: {}", current_loss.attempt_id)?;
                writeln!(out, "  Exact observed loss digest: {loss_digest}")?;
                writeln!(
                    out,
                    "  Last verified local observation: {}",
                    format_last_observation(current_loss.last_verified_observation)
                )?;

                let Some(raw_reason) = read_prompt_line(
                    input,
                    out,
                    "Short reason (non-blank, <= 256 UTF-8 bytes, no control chars; blank cancels): ",
                )?
                else {
                    return Ok(false);
                };
                if raw_reason.trim().is_empty() {
                    writeln!(
                        out,
                        "Closure cancelled (no reason entered). Attempt remains unconfirmed."
                    )?;
                    continue;
                }
                let reason = match validate_closure_reason(&raw_reason) {
                    Ok(valid) => valid,
                    Err(err) => {
                        writeln!(out, "Invalid reason: {err}. Attempt remains unconfirmed.")?;
                        continue;
                    }
                };

                let Some(confirm) = read_prompt_line(
                    input,
                    out,
                    "Type 'ACCEPT' to confirm local closure with delivery unknown (anything else cancels): ",
                )?
                else {
                    return Ok(false);
                };
                if confirm != "ACCEPT" {
                    writeln!(
                        out,
                        "Closure cancelled (not confirmed). Attempt remains unconfirmed."
                    )?;
                    continue;
                }

                let (keep_running, maybe_updated) = close_and_recover(
                    gateway,
                    input,
                    out,
                    mission,
                    candidate,
                    attempt_id,
                    &loss_digest,
                    &reason,
                    reviewer_names,
                )?;
                if !keep_running {
                    return Ok(false);
                }
                if let Some(updated) = maybe_updated {
                    current_loss = updated;
                }
            }
            "a" | "A" => {
                writeln!(
                    out,
                    "Local closure is not permitted for this attempt (canAccept=false or attempt is not unconfirmed). No write was made."
                )?;
            }
            _ => {
                writeln!(out, "Unrecognized option. Enter 1, e, l (default), or q.")?;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn close_and_recover<G: TrialGateway, R: BufRead, W: Write>(
    gateway: &mut G,
    input: &mut R,
    out: &mut W,
    mission: &MissionView,
    candidate: &PreparedOutcomeCandidateDto,
    attempt_id: Uuid,
    loss_digest: &str,
    reason: &str,
    reviewer_names: &HashMap<Uuid, String>,
) -> Result<(bool, Option<EvaluationLossDto>), RunError> {
    loop {
        match gateway.close_candidate_evaluation_loss(attempt_id, loss_digest, reason, true) {
            Ok(closed) => {
                if let Err(mismatch) = verify_closed_loss(
                    mission.id,
                    candidate,
                    attempt_id,
                    loss_digest,
                    reason,
                    &closed,
                ) {
                    writeln!(out, "\nRefused mismatched closure reply: {mismatch}")?;
                    return Ok((true, None));
                }
                writeln!(out, "\n=== Closed Locally · Delivery Still Unknown ===")?;
                writeln!(out, "  {CLOSURE_NO_SIDE_EFFECT_NOTICE}")?;
                write_loss_summary(out, mission, candidate, &closed, reviewer_names)?;
                return Ok((true, Some(closed)));
            }
            Err(error) => match classify_close_loss_error(&error) {
                RequestErrorClass::DefiniteRefusal { code, message } => {
                    writeln!(out, "\nRefused [{code}]: {message}")?;
                    if matches!(
                        code,
                        "evaluation_request_key_conflict" | "evaluation_request_unresolved_attempt"
                    ) && let Some((_attempt, Some(refreshed))) = check_original_and_inspect(
                        gateway,
                        out,
                        mission,
                        candidate,
                        attempt_id,
                        reviewer_names,
                    )? {
                        return Ok((true, Some(refreshed)));
                    }
                    return Ok((true, None));
                }
                RequestErrorClass::UnknownOutcome { detail } => {
                    writeln!(
                        out,
                        "\n=== CLOSURE OUTCOME UNKNOWN — INCOMPLETE LOCAL REPLY ==="
                    )?;
                    writeln!(out, "Detail: {detail}")?;
                    writeln!(
                        out,
                        "Outcome is unknown: Beacon could not confirm whether local closure committed."
                    )?;
                    writeln!(out, "No automatic retry was made.")?;
                    writeln!(out, "Held Attempt ID: {attempt_id}")?;
                    writeln!(out, "Held observed loss digest: {loss_digest}")?;
                    writeln!(out, "Held normalized reason: {reason}")?;

                    loop {
                        writeln!(out, "\nClosure recovery actions:")?;
                        writeln!(
                            out,
                            "  1. Refetch current evidence (read-only check original request & loss)"
                        )?;
                        writeln!(
                            out,
                            "  2. Retry identical closure confirmation (same loss digest & reason)"
                        )?;
                        writeln!(
                            out,
                            "  b. Return to loss inspection (outcome remains unknown)"
                        )?;
                        writeln!(out, "  q. Quit")?;

                        let Some(action) =
                            read_prompt_line(input, out, "Closure recovery [1/2/b/q]: ")?
                        else {
                            return Ok((false, None));
                        };
                        match action.as_str() {
                            "1" => {
                                match check_original_and_inspect(
                                    gateway,
                                    out,
                                    mission,
                                    candidate,
                                    attempt_id,
                                    reviewer_names,
                                )? {
                                    Some((_attempt, Some(refreshed))) => {
                                        if verify_closed_loss(
                                            mission.id,
                                            candidate,
                                            attempt_id,
                                            loss_digest,
                                            reason,
                                            &refreshed,
                                        )
                                        .is_ok()
                                        {
                                            writeln!(
                                                out,
                                                "\nConfirmed via readback: Closed locally · delivery still unknown (acceptedUnclosed=true, canAccept=false)."
                                            )?;
                                            return Ok((true, Some(refreshed)));
                                        }
                                        if refreshed.state == EvaluationAttemptStateDto::Unconfirmed
                                        {
                                            if refreshed.observed_loss_digest.as_deref()
                                                == Some(loss_digest)
                                                && refreshed.can_accept
                                            {
                                                writeln!(
                                                    out,
                                                    "\nReadback shows attempt is still unconfirmed (not closed) with the same loss digest and closure permission. Choose 2 to retry the identical confirmation or 'b' to leave unconfirmed."
                                                )?;
                                            } else {
                                                writeln!(
                                                    out,
                                                    "\nCurrent evidence changed (recorded loss digest or closure permission no longer matches) — stopping prior confirmation without offering an old retry."
                                                )?;
                                                return Ok((true, Some(refreshed)));
                                            }
                                        } else {
                                            writeln!(
                                                out,
                                                "\nCurrent evidence changed or did not match the confirmed closure — stopping prior confirmation and returning refreshed state."
                                            )?;
                                            return Ok((true, Some(refreshed)));
                                        }
                                    }
                                    Some((_attempt, None)) => return Ok((true, None)),
                                    None => {
                                        writeln!(
                                            out,
                                            "Outcome remains UNKNOWN. Choose 2 to retry or 'b'/'q' to leave."
                                        )?;
                                    }
                                }
                            }
                            "2" => {
                                writeln!(
                                    out,
                                    "Retrying identical closure confirmation for attempt {attempt_id}..."
                                )?;
                                break;
                            }
                            "b" | "B" => return Ok((true, None)),
                            "q" | "Q" => return Ok((false, None)),
                            _ => writeln!(out, "Enter 1, 2, 'b', or 'q'.")?,
                        }
                    }
                }
            },
        }
    }
}
