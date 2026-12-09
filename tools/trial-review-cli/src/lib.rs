//! Disposable operator CLI for the offline synthetic Beacon review request trial.
//!
//! Non-shipping trial surface: talks exclusively to a running, authenticated Beacon
//! supervisor over its local Unix socket through `beacond::LocalSupervisorClient`.
//! Contains no store access, no grant flags, no network transport, and no shipping UI changes.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::io::{BufRead, Write};
use std::os::unix::fs::FileTypeExt;
use std::path::{Path, PathBuf};

use beacond::{
    AppendixRequestDto, AutonomyProfile, EvaluationAttemptDto, EvaluationAttemptStateDto,
    EvaluationAttemptSummaryDto, LocalErrorCode, LocalSupervisorClient, LocalTransportError,
    MissionLifecycle, MissionView, OperatorSessionPhase, OperatorSessionStatus,
    OutcomeCandidateDocumentDto, OutcomeCandidatePageDto, PreparedOutcomeCandidateDto,
    ProjectSummary, ResidentAgentView, ReviewPreviewDto, StarterRole,
};
use uuid::Uuid;

pub mod closure;
pub mod successor;
pub use closure::{
    CLOSURE_ACK_STATEMENT, CLOSURE_NO_SIDE_EFFECT_NOTICE, DELIVERY_SILENCE_NOTICE,
    EvaluationLossDto, LastVerifiedObservationDto, LossCauseDto, classify_close_loss_error,
    classify_inspect_loss_error, format_last_observation, format_loss_cause,
    validate_closure_reason, verify_closed_loss, verify_loss_for_candidate,
};
pub use successor::{
    EvaluationSuccessorDto, OLD_KEY_READBACK_NOTICE, SUCCESSOR_CONFIRM_KEYWORD,
    SUCCESSOR_DUPLICATE_RISK_NOTICE, classify_prepare_successor_error,
    classify_request_successor_error, format_changed_fields, verify_successor_dispatch_reply,
    verify_successor_view,
};

const MAX_CANDIDATE_PAGES: usize = 64;

pub const TRIAL_BANNER: &str = "Beacon Disposable Review Trial CLI (separate trial build — synthetic trial only; no live authority)";
pub const SYNTHETIC_ATTEMPT_NOTICE: &str =
    "Synthetic review (trial build) — no reviewer was contacted";
pub const NON_JUDGMENT_NOTICE: &str = "No Evaluation judgment or Outcome publication is created by a review request or retained response.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubmitSocketMode {
    Primary,
    FirstSubmitOnly(PathBuf),
    Always(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientConfig {
    pub socket_path: PathBuf,
    pub auth_token_path: PathBuf,
    pub submit_socket: SubmitSocketMode,
    pub first_close_socket: Option<PathBuf>,
    pub first_successor_socket: Option<PathBuf>,
}

pub const USAGE: &str = "\
Usage:
  beacon-trial-review-cli (--runtime-dir PATH | --socket PATH --auth-token PATH) [OPTIONS]

Disposable interactive operator CLI for the offline synthetic review request trial.
Connects only to a pre-unlocked, authenticated Beacon local supervisor at an explicit
disposable route (never defaults to the normal XDG Beacon runtime).

Required route (pass --runtime-dir OR both --socket and --auth-token):
  --runtime-dir PATH          Disposable runtime directory holding beacond.sock and client.token
  --socket PATH               Explicit disposable supervisor Unix socket path
  --auth-token PATH           Explicit disposable supervisor client.token path

Optional fault-observer socket routing:
  --first-submit-socket PATH  Route ONLY the first request_candidate_evaluation call to PATH
                              (for one-shot external acknowledgment observers); retries and
                              reads use --socket. Fails loudly if PATH is missing.
  --submit-socket PATH        Route all request_candidate_evaluation calls to PATH.
                              Mutually exclusive with --first-submit-socket.
  --first-close-socket PATH   Route ONLY the first close_candidate_evaluation_loss call to PATH
                              (for one-shot closure acknowledgment-loss testing); retries and
                              inspect/read calls use --socket. Fails loudly if PATH is missing.
  --first-successor-socket PATH
                              Route ONLY the first request_successor_candidate_evaluation call to
                              PATH (for one-shot successor acknowledgment-loss testing); retries and
                              prepare/read calls use --socket. Fails loudly if PATH is missing.
  -h, --help                  Show this help text
";

pub fn parse_args(args: impl IntoIterator<Item = String>) -> Result<Option<ClientConfig>, String> {
    let mut runtime_dir: Option<PathBuf> = None;
    let mut socket_path: Option<PathBuf> = None;
    let mut auth_token_path: Option<PathBuf> = None;
    let mut first_submit_socket: Option<PathBuf> = None;
    let mut submit_socket: Option<PathBuf> = None;
    let mut first_close_socket: Option<PathBuf> = None;
    let mut first_successor_socket: Option<PathBuf> = None;

    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-h" | "--help" => return Ok(None),
            "--runtime-dir" => {
                runtime_dir = Some(PathBuf::from(required_value(&mut iter, "--runtime-dir")?));
            }
            "--socket" => {
                socket_path = Some(PathBuf::from(required_value(&mut iter, "--socket")?));
            }
            "--auth-token" => {
                auth_token_path = Some(PathBuf::from(required_value(&mut iter, "--auth-token")?));
            }
            "--first-submit-socket" => {
                first_submit_socket = Some(PathBuf::from(required_value(
                    &mut iter,
                    "--first-submit-socket",
                )?));
            }
            "--submit-socket" => {
                submit_socket = Some(PathBuf::from(required_value(&mut iter, "--submit-socket")?));
            }
            "--first-close-socket" => {
                first_close_socket = Some(PathBuf::from(required_value(
                    &mut iter,
                    "--first-close-socket",
                )?));
            }
            "--first-successor-socket" => {
                first_successor_socket = Some(PathBuf::from(required_value(
                    &mut iter,
                    "--first-successor-socket",
                )?));
            }
            other => return Err(format!("unknown option: {other}")),
        }
    }

    if first_submit_socket.is_some() && submit_socket.is_some() {
        return Err("--first-submit-socket and --submit-socket are mutually exclusive".to_owned());
    }

    let resolved_socket = match (socket_path, &runtime_dir) {
        (Some(path), _) => path,
        (None, Some(dir)) => dir.join("beacond.sock"),
        (None, None) => {
            return Err(
                "an explicit disposable route is required: pass --runtime-dir PATH or both --socket PATH and --auth-token PATH"
                    .to_owned(),
            );
        }
    };
    let resolved_token = match (auth_token_path, &runtime_dir) {
        (Some(path), _) => path,
        (None, Some(dir)) => dir.join("client.token"),
        (None, None) => {
            return Err(
                "an explicit disposable auth token is required: pass --auth-token PATH or --runtime-dir PATH"
                    .to_owned(),
            );
        }
    };

    let submit_mode = match (first_submit_socket, submit_socket) {
        (Some(path), None) => SubmitSocketMode::FirstSubmitOnly(path),
        (None, Some(path)) => SubmitSocketMode::Always(path),
        (None, None) => SubmitSocketMode::Primary,
        (Some(_), Some(_)) => unreachable!(),
    };

    Ok(Some(ClientConfig {
        socket_path: resolved_socket,
        auth_token_path: resolved_token,
        submit_socket: submit_mode,
        first_close_socket,
        first_successor_socket,
    }))
}

fn required_value(iter: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    match iter.next() {
        Some(value) if !value.is_empty() => Ok(value),
        _ => Err(format!("{flag} requires a path value")),
    }
}

/// Narrow gateway over the authenticated supervisor socket. Production uses
/// `SupervisorGateway` (backed by `beacond::LocalSupervisorClient`); unit tests
/// substitute a deterministic in-memory double.
pub trait TrialGateway {
    fn status(&mut self) -> Result<OperatorSessionStatus, LocalTransportError>;
    fn projects(&mut self) -> Result<Vec<ProjectSummary>, LocalTransportError>;
    fn missions(&mut self, project_id: Uuid) -> Result<Vec<MissionView>, LocalTransportError>;
    fn residents(&mut self) -> Result<Vec<ResidentAgentView>, LocalTransportError>;
    fn list_outcome_candidates(
        &mut self,
        mission_id: Uuid,
        after_manifest_digest: Option<String>,
    ) -> Result<OutcomeCandidatePageDto, LocalTransportError>;
    fn read_outcome_candidate_document(
        &mut self,
        manifest_digest: &str,
    ) -> Result<OutcomeCandidateDocumentDto, LocalTransportError>;
    fn review_preview(
        &mut self,
        mission_id: Uuid,
        manifest_digest: &str,
        reviewer_id: Option<Uuid>,
    ) -> Result<ReviewPreviewDto, LocalTransportError>;
    fn prepare_candidate_evaluation(
        &mut self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
    ) -> Result<String, LocalTransportError>;
    fn request_candidate_evaluation(
        &mut self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        request_key: &str,
    ) -> Result<EvaluationAttemptDto, LocalTransportError>;
    fn list_candidate_evaluations(
        &mut self,
        manifest_digest: &str,
    ) -> Result<Vec<EvaluationAttemptSummaryDto>, LocalTransportError>;
    fn read_candidate_evaluation(
        &mut self,
        attempt_id: Uuid,
    ) -> Result<EvaluationAttemptDto, LocalTransportError>;
    fn inspect_candidate_evaluation_loss(
        &mut self,
        _attempt_id: Uuid,
    ) -> Result<EvaluationLossDto, LocalTransportError> {
        Err(LocalTransportError::Remote {
            code: LocalErrorCode::ProtocolError,
            retry_after_ms: None,
        })
    }
    fn close_candidate_evaluation_loss(
        &mut self,
        _attempt_id: Uuid,
        _observed_loss_digest: &str,
        _reason: &str,
        _confirmed: bool,
    ) -> Result<EvaluationLossDto, LocalTransportError> {
        Err(LocalTransportError::Remote {
            code: LocalErrorCode::ProtocolError,
            retry_after_ms: None,
        })
    }
    fn prepare_successor_candidate_evaluation(
        &mut self,
        _predecessor_attempt_id: Uuid,
        _predecessor_acceptance_digest: &str,
        _manifest_digest: &str,
        _evaluator_resident_id: Uuid,
        _evaluator_configuration_id: Uuid,
    ) -> Result<EvaluationSuccessorDto, LocalTransportError> {
        Err(LocalTransportError::Remote {
            code: LocalErrorCode::ProtocolError,
            retry_after_ms: None,
        })
    }
    #[allow(clippy::too_many_arguments)]
    fn request_successor_candidate_evaluation(
        &mut self,
        _predecessor_attempt_id: Uuid,
        _predecessor_acceptance_digest: &str,
        _manifest_digest: &str,
        _evaluator_resident_id: Uuid,
        _evaluator_configuration_id: Uuid,
        _request_key: &str,
        _duplicate_risk_confirmed: bool,
    ) -> Result<(EvaluationAttemptDto, EvaluationSuccessorDto), LocalTransportError> {
        Err(LocalTransportError::Remote {
            code: LocalErrorCode::ProtocolError,
            retry_after_ms: None,
        })
    }
}

pub struct SupervisorGateway {
    socket_path: PathBuf,
    auth_token_path: PathBuf,
    submit_socket: SubmitSocketMode,
    first_submit_consumed: bool,
    first_close_socket: Option<PathBuf>,
    first_close_consumed: bool,
    first_successor_socket: Option<PathBuf>,
    first_successor_consumed: bool,
}

impl SupervisorGateway {
    pub fn new(config: ClientConfig) -> Self {
        Self {
            socket_path: config.socket_path,
            auth_token_path: config.auth_token_path,
            submit_socket: config.submit_socket,
            first_submit_consumed: false,
            first_close_socket: config.first_close_socket,
            first_close_consumed: false,
            first_successor_socket: config.first_successor_socket,
            first_successor_consumed: false,
        }
    }

    fn connect_primary(&self) -> Result<LocalSupervisorClient, LocalTransportError> {
        LocalSupervisorClient::connect(&self.socket_path, &self.auth_token_path)
    }

    fn connect_for_submit(&mut self) -> Result<LocalSupervisorClient, LocalTransportError> {
        let target: &Path = match &self.submit_socket {
            SubmitSocketMode::Primary => &self.socket_path,
            SubmitSocketMode::FirstSubmitOnly(path) => {
                if !self.first_submit_consumed {
                    self.first_submit_consumed = true;
                    ensure_unix_socket(path)?;
                    path.as_path()
                } else {
                    &self.socket_path
                }
            }
            SubmitSocketMode::Always(path) => {
                ensure_unix_socket(path)?;
                path.as_path()
            }
        };
        LocalSupervisorClient::connect(target, &self.auth_token_path)
    }

    fn socket_for_close(&mut self) -> Result<PathBuf, LocalTransportError> {
        if let Some(path) = &self.first_close_socket
            && !self.first_close_consumed
        {
            self.first_close_consumed = true;
            ensure_unix_socket(path)?;
            return Ok(path.clone());
        }
        Ok(self.socket_path.clone())
    }

    fn socket_for_successor(&mut self) -> Result<PathBuf, LocalTransportError> {
        if let Some(path) = &self.first_successor_socket
            && !self.first_successor_consumed
        {
            self.first_successor_consumed = true;
            ensure_unix_socket(path)?;
            return Ok(path.clone());
        }
        Ok(self.socket_path.clone())
    }
}

fn ensure_unix_socket(path: &Path) -> Result<(), LocalTransportError> {
    let metadata = std::fs::symlink_metadata(path).map_err(LocalTransportError::Io)?;
    if !metadata.file_type().is_socket() {
        return Err(LocalTransportError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "submit socket path is not a Unix socket: {}",
                path.display()
            ),
        )));
    }
    Ok(())
}

impl TrialGateway for SupervisorGateway {
    fn status(&mut self) -> Result<OperatorSessionStatus, LocalTransportError> {
        self.connect_primary()?.status()
    }

    fn projects(&mut self) -> Result<Vec<ProjectSummary>, LocalTransportError> {
        self.connect_primary()?.projects()
    }

    fn missions(&mut self, project_id: Uuid) -> Result<Vec<MissionView>, LocalTransportError> {
        self.connect_primary()?.missions(project_id)
    }

    fn residents(&mut self) -> Result<Vec<ResidentAgentView>, LocalTransportError> {
        self.connect_primary()?.residents()
    }

    fn list_outcome_candidates(
        &mut self,
        mission_id: Uuid,
        after_manifest_digest: Option<String>,
    ) -> Result<OutcomeCandidatePageDto, LocalTransportError> {
        self.connect_primary()?
            .list_outcome_candidates(mission_id, after_manifest_digest)
    }

    fn read_outcome_candidate_document(
        &mut self,
        manifest_digest: &str,
    ) -> Result<OutcomeCandidateDocumentDto, LocalTransportError> {
        self.connect_primary()?
            .read_outcome_candidate_document(manifest_digest)
    }

    fn review_preview(
        &mut self,
        mission_id: Uuid,
        manifest_digest: &str,
        reviewer_id: Option<Uuid>,
    ) -> Result<ReviewPreviewDto, LocalTransportError> {
        self.connect_primary()?
            .review_preview(mission_id, manifest_digest, reviewer_id)
    }

    fn prepare_candidate_evaluation(
        &mut self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
    ) -> Result<String, LocalTransportError> {
        self.connect_primary()?.prepare_candidate_evaluation(
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
        )
    }

    fn request_candidate_evaluation(
        &mut self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        request_key: &str,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        self.connect_for_submit()?.request_candidate_evaluation(
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key,
        )
    }

    fn list_candidate_evaluations(
        &mut self,
        manifest_digest: &str,
    ) -> Result<Vec<EvaluationAttemptSummaryDto>, LocalTransportError> {
        self.connect_primary()?
            .list_candidate_evaluations(manifest_digest)
    }

    fn read_candidate_evaluation(
        &mut self,
        attempt_id: Uuid,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        self.connect_primary()?
            .read_candidate_evaluation(attempt_id)
    }

    fn inspect_candidate_evaluation_loss(
        &mut self,
        attempt_id: Uuid,
    ) -> Result<EvaluationLossDto, LocalTransportError> {
        closure::send_inspect_loss(&self.socket_path, &self.auth_token_path, attempt_id)
    }

    fn close_candidate_evaluation_loss(
        &mut self,
        attempt_id: Uuid,
        observed_loss_digest: &str,
        reason: &str,
        confirmed: bool,
    ) -> Result<EvaluationLossDto, LocalTransportError> {
        let target = self.socket_for_close()?;
        closure::send_close_loss(
            &target,
            &self.auth_token_path,
            attempt_id,
            observed_loss_digest,
            reason,
            confirmed,
        )
    }

    fn prepare_successor_candidate_evaluation(
        &mut self,
        predecessor_attempt_id: Uuid,
        predecessor_acceptance_digest: &str,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
    ) -> Result<EvaluationSuccessorDto, LocalTransportError> {
        successor::send_prepare_successor(
            &self.socket_path,
            &self.auth_token_path,
            predecessor_attempt_id,
            predecessor_acceptance_digest,
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
        )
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
        let target = self.socket_for_successor()?;
        successor::send_request_successor(
            &target,
            &self.auth_token_path,
            predecessor_attempt_id,
            predecessor_acceptance_digest,
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key,
            duplicate_risk_confirmed,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrozenReviewIntent {
    pub mission_id: Uuid,
    pub manifest_digest: String,
    pub evaluator_resident_id: Uuid,
    pub evaluator_configuration_id: Uuid,
    pub evaluator_label: String,
    pub request_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestErrorClass {
    DefiniteRefusal { code: &'static str, message: String },
    UnknownOutcome { detail: String },
}

pub fn verify_request_key(key: &str) -> Result<(), String> {
    if key.len() != 64
        || !key
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(
            "supervisor returned a malformed requestKey (expected 64 lowercase hex chars)"
                .to_owned(),
        );
    }
    Ok(())
}

pub fn verify_document_for_candidate(
    mission_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    document: &OutcomeCandidateDocumentDto,
) -> Result<String, String> {
    if document.mission_id != mission_id {
        return Err(format!(
            "candidate document Mission mismatch: expected {mission_id}, got {}",
            document.mission_id
        ));
    }
    if document.manifest_id != candidate.manifest_id {
        return Err(format!(
            "candidate document manifest ID mismatch: expected {}, got {}",
            candidate.manifest_id, document.manifest_id
        ));
    }
    if document.manifest_digest != candidate.manifest_digest {
        return Err("candidate document manifest digest disagreed with held candidate".to_owned());
    }
    if document.candidate_artifact_digest != candidate.candidate_artifact_digest {
        return Err("candidate document artifact digest disagreed with held candidate".to_owned());
    }
    if document.candidate_content_digest != candidate.candidate_content_digest {
        return Err("candidate document content digest disagreed with held candidate".to_owned());
    }
    if document.candidate_content_bytes != candidate.candidate_content_bytes {
        return Err(format!(
            "candidate document byte count disagreed: expected {}, got {}",
            candidate.candidate_content_bytes, document.candidate_content_bytes
        ));
    }
    let bytes = data_encoding::BASE64
        .decode(document.candidate_content_base64.as_bytes())
        .map_err(|_| "candidate document base64 content could not be decoded".to_owned())?;
    if bytes.len() as u64 != document.candidate_content_bytes {
        return Err(format!(
            "decoded candidate content length ({}) disagreed with declared candidateContentBytes ({})",
            bytes.len(),
            document.candidate_content_bytes
        ));
    }
    String::from_utf8(bytes)
        .map_err(|_| "decoded candidate document bytes were not valid UTF-8".to_owned())
}

pub fn verify_attempt_for_candidate(
    mission_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    attempt: &EvaluationAttemptDto,
) -> Result<(), String> {
    if attempt.mission_id != mission_id {
        return Err(format!(
            "attempt {} belongs to Mission {}, refusing to attach to held Mission {}",
            attempt.attempt_id, attempt.mission_id, mission_id
        ));
    }
    if attempt.manifest_digest != candidate.manifest_digest {
        return Err(format!(
            "attempt {} manifest digest disagreed with held candidate {}",
            attempt.attempt_id, candidate.manifest_digest.value
        ));
    }
    Ok(())
}

pub fn verify_submitted_attempt(
    mission_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    intent: &FrozenReviewIntent,
    attempt: &EvaluationAttemptDto,
) -> Result<(), String> {
    verify_attempt_for_candidate(mission_id, candidate, attempt)?;
    if attempt.evaluator_resident_id != intent.evaluator_resident_id {
        return Err(format!(
            "attempt {} evaluator resident disagreed with frozen selection",
            attempt.attempt_id
        ));
    }
    if attempt.evaluator_configuration_id != intent.evaluator_configuration_id {
        return Err(format!(
            "attempt {} evaluator configuration disagreed with frozen selection",
            attempt.attempt_id
        ));
    }
    Ok(())
}

/// Classify errors from read-only `prepare_candidate_evaluation`. Because preparation performs
/// zero durable writes, `review_evidence_unavailable` can honestly report that no review request
/// was submitted.
pub fn classify_prepare_error(error: &LocalTransportError) -> RequestErrorClass {
    match error {
        LocalTransportError::Remote {
            code: LocalErrorCode::ReviewEvidenceUnavailable,
            ..
        } => RequestErrorClass::DefiniteRefusal {
            code: "review_evidence_unavailable",
            message: "Required local evidence for this review could not be verified. No review request was submitted.".to_owned(),
        },
        other => classify_submit_error(other),
    }
}

/// Classify errors from mutating `request_candidate_evaluation`. Because the supervisor's
/// response encoder (`ResponseEnvelope::encode`) also projects post-commit over-ceiling responses
/// to `review_evidence_unavailable`, that code CANNOT prove no request committed and must be
/// treated as `UnknownOutcome` on submit.
pub fn classify_submit_error(error: &LocalTransportError) -> RequestErrorClass {
    match error {
        LocalTransportError::Remote { code, .. } => match code {
            LocalErrorCode::EvaluationRequestPolicyUnresolved => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_policy_unresolved",
                message: "No approved request/disclosure authority is established for this build or Workspace. No review request was created and no dispatch occurred.".to_owned(),
            },
            LocalErrorCode::EvaluationRequestKeyConflict => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_key_conflict",
                message: "The prepared request key conflicts with the verified candidate and reviewer tuple. No new review request was created.".to_owned(),
            },
            LocalErrorCode::EvaluationRequestPaused => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_paused",
                message: "Beacon Installation is paused. No new review request was created.".to_owned(),
            },
            LocalErrorCode::EvaluationRequestConcurrencyReached => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_concurrency_reached",
                message: "The evaluation concurrency ceiling is reached. No new review request was created.".to_owned(),
            },
            LocalErrorCode::EvaluationRequestUnresolvedAttempt => RequestErrorClass::DefiniteRefusal {
                code: "evaluation_request_unresolved_attempt",
                message: "An unresolved evaluation attempt blocks a new review request. No new review request was created.".to_owned(),
            },
            LocalErrorCode::ReviewSelfRefused => RequestErrorClass::DefiniteRefusal {
                code: "review_self_refused",
                message: "The candidate author cannot review their own candidate. No review request was created.".to_owned(),
            },
            LocalErrorCode::ReviewReviewerNotAdmitted => RequestErrorClass::DefiniteRefusal {
                code: "review_reviewer_not_admitted",
                message: "The selected reviewer or configuration is not admitted for this candidate's Mission. No review request was created.".to_owned(),
            },
            LocalErrorCode::ReviewMissionMismatch => RequestErrorClass::DefiniteRefusal {
                code: "review_mission_mismatch",
                message: "This candidate does not belong to the selected Mission. No review request was created.".to_owned(),
            },
            LocalErrorCode::ReviewEvidenceUnavailable => RequestErrorClass::UnknownOutcome {
                detail: "supervisor returned review_evidence_unavailable; because post-commit response encoding can also emit this code, Beacon cannot confirm whether the review request was recorded".to_owned(),
            },
            LocalErrorCode::OutcomeCandidateNotFound | LocalErrorCode::EvaluationAttemptNotFound => {
                RequestErrorClass::DefiniteRefusal {
                    code: "not_available_in_workspace",
                    message: "This candidate or review attempt is not available in this Workspace. No review request was created.".to_owned(),
                }
            }
            LocalErrorCode::NotAuthenticated => RequestErrorClass::DefiniteRefusal {
                code: "not_authenticated",
                message: "The Beacon session is locked or not authenticated. Unlock Beacon before retrying; no review request was created.".to_owned(),
            },
            LocalErrorCode::UnauthorizedClient => RequestErrorClass::DefiniteRefusal {
                code: "unauthorized_client",
                message: "This client token was rejected by the supervisor. No review request was created.".to_owned(),
            },
            LocalErrorCode::AccountServiceUnavailable => RequestErrorClass::DefiniteRefusal {
                code: "account_service_unavailable",
                message: "The local account service is unavailable. No review request was created.".to_owned(),
            },
            other => RequestErrorClass::UnknownOutcome {
                detail: format!("supervisor returned an unclassified error ({other:?})"),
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
                message: format!("Local supervisor credential check failed before sending ({error}). No review request was created."),
            }
        }
        other => RequestErrorClass::UnknownOutcome {
            detail: format!("local request did not complete ({other})"),
        },
    }
}

pub fn format_attempt_state(
    state: EvaluationAttemptStateDto,
    accepted_unclosed: bool,
) -> &'static str {
    match state {
        EvaluationAttemptStateDto::Requesting => "Requesting (in flight — delivery not confirmed)",
        EvaluationAttemptStateDto::ResponseRetained => {
            "Response retained (synthetic trial — not a recorded Evaluation)"
        }
        EvaluationAttemptStateDto::ResponseInvalid => {
            "Response invalid (retained evidence; no Evaluation recorded)"
        }
        EvaluationAttemptStateDto::Interrupted if accepted_unclosed => {
            "Interrupted (accepted unclosed local loss — no remote termination claimed)"
        }
        EvaluationAttemptStateDto::Interrupted => {
            "Interrupted (observed local interruption — no remote termination claimed)"
        }
        EvaluationAttemptStateDto::Unconfirmed => {
            "Unconfirmed — dispatch outcome is unconfirmed; no reviewer delivery is claimed, and no automatic resend will occur."
        }
    }
}

fn format_role(role: StarterRole) -> &'static str {
    match role {
        StarterRole::Lead => "Lead",
        StarterRole::Builder => "Builder",
        StarterRole::Reviewer => "Reviewer",
        StarterRole::Researcher => "Researcher",
    }
}

fn format_resident_label(resident: &ResidentAgentView) -> String {
    let role = format_role(resident.role);
    match resident.display_name.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => format!("{role} · {name}"),
        _ => role.to_owned(),
    }
}

fn format_autonomy(profile: AutonomyProfile) -> &'static str {
    match profile {
        AutonomyProfile::Observe => "Observe",
        AutonomyProfile::Supervised => "Supervised",
    }
}

fn format_mission_lifecycle(lifecycle: MissionLifecycle) -> &'static str {
    match lifecycle {
        MissionLifecycle::Admitted => "Admitted",
    }
}

pub(crate) fn format_appendix_request(request: AppendixRequestDto) -> &'static str {
    match request {
        AppendixRequestDto::PolicyDefault => "Policy default",
        AppendixRequestDto::Include => "Include appendix",
    }
}

fn short_digest(digest: &str) -> &str {
    digest.get(..12).unwrap_or(digest)
}

pub(crate) fn list_all_candidates(
    gateway: &mut impl TrialGateway,
    mission_id: Uuid,
) -> Result<Vec<PreparedOutcomeCandidateDto>, String> {
    let mut all = Vec::new();
    let mut seen_cursors = HashSet::new();
    let mut cursor: Option<String> = None;

    for _ in 0..MAX_CANDIDATE_PAGES {
        let page = gateway
            .list_outcome_candidates(mission_id, cursor.clone())
            .map_err(|error| format_read_error("load prepared candidates", &error))?;
        for candidate in page.candidates {
            if candidate.mission_id != mission_id {
                return Err(format!(
                    "candidate {} belonged to Mission {}, expected {mission_id}",
                    candidate.manifest_id, candidate.mission_id
                ));
            }
            all.push(candidate);
        }
        match page.next_after_manifest_digest {
            None => return Ok(all),
            Some(next) => {
                if !seen_cursors.insert(next.clone()) {
                    return Err("candidate pagination cursor repeated; refusing to loop".to_owned());
                }
                cursor = Some(next);
            }
        }
    }

    Err(format!(
        "candidate list exceeded {MAX_CANDIDATE_PAGES} pages; refusing unbounded pagination"
    ))
}

pub(crate) fn format_read_error(action: &str, error: &LocalTransportError) -> String {
    match classify_prepare_error(error) {
        RequestErrorClass::DefiniteRefusal { code, message } => {
            format!("Could not {action} [{code}]: {message}")
        }
        RequestErrorClass::UnknownOutcome { detail } => {
            format!("Could not {action}: {detail}")
        }
    }
}

pub(crate) struct SelectableReviewer {
    pub(crate) resident_id: Uuid,
    pub(crate) configuration_id: Uuid,
    pub(crate) label: String,
    pub(crate) is_author: bool,
    pub(crate) gaps_summary: String,
}

pub(crate) fn build_reviewer_choices(
    mission: &MissionView,
    preview: &ReviewPreviewDto,
    residents: &[ResidentAgentView],
) -> Vec<SelectableReviewer> {
    let resident_names: HashMap<Uuid, String> = residents
        .iter()
        .map(|resident| (resident.id, format_resident_label(resident)))
        .collect();

    let mut choices = Vec::new();
    let mut listed_ids = HashSet::new();

    for reviewer in &preview.reviewers {
        listed_ids.insert(reviewer.resident_id);
        let gaps_summary = if reviewer.gaps.is_empty() {
            "none".to_owned()
        } else {
            reviewer
                .gaps
                .iter()
                .map(|gap| format!("{gap:?}"))
                .collect::<Vec<_>>()
                .join(", ")
        };
        choices.push(SelectableReviewer {
            resident_id: reviewer.resident_id,
            configuration_id: reviewer.admitted_configuration_id,
            label: reviewer.name.clone(),
            is_author: reviewer.resident_id == preview.author_resident_id,
            gaps_summary,
        });
    }

    // Include the candidate author at the end (clearly labeled) so self-review refusal can be
    // exercised interactively without pasting UUIDs.
    if !listed_ids.contains(&preview.author_resident_id)
        && let Some(member) = mission
            .members
            .iter()
            .find(|member| member.resident_id == preview.author_resident_id)
    {
        let label = resident_names
            .get(&member.resident_id)
            .cloned()
            .unwrap_or_else(|| format!("Resident {}", member.resident_id));
        choices.push(SelectableReviewer {
            resident_id: member.resident_id,
            configuration_id: member.admission_configuration_id,
            label,
            is_author: true,
            gaps_summary: "candidate author (self-review will be refused)".to_owned(),
        });
    }

    choices
}

pub(crate) fn resolve_reviewer_names(
    preview: Option<&ReviewPreviewDto>,
    residents: &[ResidentAgentView],
) -> HashMap<Uuid, String> {
    let mut names = HashMap::new();
    for resident in residents {
        names.insert(resident.id, format_resident_label(resident));
    }
    if let Some(preview) = preview {
        for reviewer in &preview.reviewers {
            names.insert(reviewer.resident_id, reviewer.name.clone());
        }
    }
    names
}

pub(crate) fn write_attempt_details<W: Write>(
    out: &mut W,
    attempt: &EvaluationAttemptDto,
    reviewer_names: &HashMap<Uuid, String>,
    request_key: Option<&str>,
) -> std::io::Result<()> {
    let reviewer_label = reviewer_names
        .get(&attempt.evaluator_resident_id)
        .map(String::as_str)
        .unwrap_or("Resident");
    writeln!(out, "  Scope: {SYNTHETIC_ATTEMPT_NOTICE}")?;
    writeln!(out, "  Notice: {NON_JUDGMENT_NOTICE}")?;
    writeln!(out, "  Attempt ID: {}", attempt.attempt_id)?;
    if let Some(key) = request_key {
        writeln!(out, "  Request key: {key}")?;
    }
    writeln!(out, "  Mission ID: {}", attempt.mission_id)?;
    writeln!(
        out,
        "  Candidate manifest digest: {} ({})",
        attempt.manifest_digest.value, attempt.manifest_digest.canonicalizer
    )?;
    writeln!(
        out,
        "  Evaluator: {reviewer_label} ({})",
        attempt.evaluator_resident_id
    )?;
    writeln!(
        out,
        "  Admitted configuration: {}",
        attempt.evaluator_configuration_id
    )?;
    writeln!(
        out,
        "  Frozen packet digest: {} ({})",
        attempt.packet_digest.value, attempt.packet_digest.canonicalizer
    )?;
    writeln!(
        out,
        "  State: {}",
        format_attempt_state(attempt.state, attempt.accepted_unclosed)
    )?;
    writeln!(out, "  Requested at (ms): {}", attempt.requested_at_ms)?;
    if let Some(response) = &attempt.response_digest {
        writeln!(
            out,
            "  Retained response digest: {} ({})",
            response.value, response.canonicalizer
        )?;
    }
    if let Some(profile) = &attempt.parser_profile {
        writeln!(out, "  Parser profile: {profile}")?;
    }
    if let Some(cause) = &attempt.invalid_cause {
        writeln!(out, "  Invalid cause: {cause}")?;
    }
    if let Some(judgment) = &attempt.judgment {
        writeln!(
            out,
            "  Parsed draft verdict (unrecorded): {:?}",
            judgment.overall_verdict
        )?;
    }
    match &attempt.evaluation_digest {
        Some(digest) => writeln!(out, "  Evaluation digest: {}", digest.value)?,
        None => writeln!(out, "  Evaluation digest: None (no Evaluation recorded)")?,
    }
    Ok(())
}

#[derive(Debug)]
pub enum RunError {
    Io(std::io::Error),
    Session(String),
}

impl fmt::Display for RunError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "terminal I/O failed: {error}"),
            Self::Session(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for RunError {}

impl From<std::io::Error> for RunError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

pub(crate) fn read_prompt_line<R: BufRead, W: Write>(
    input: &mut R,
    out: &mut W,
    prompt: &str,
) -> std::io::Result<Option<String>> {
    write!(out, "{prompt}")?;
    out.flush()?;
    let mut line = String::new();
    let bytes = input.read_line(&mut line)?;
    if bytes == 0 {
        return Ok(None);
    }
    Ok(Some(line.trim().to_owned()))
}

fn ensure_authenticated<G: TrialGateway>(gateway: &mut G) -> Result<(), RunError> {
    let status = gateway
        .status()
        .map_err(|error| RunError::Session(format_read_error("check session status", &error)))?;
    match status.phase {
        OperatorSessionPhase::Unlocked => Ok(()),
        OperatorSessionPhase::Locked => Err(RunError::Session(
            "Beacon session is locked (not_authenticated). Pre-unlock the disposable supervisor before running this CLI."
                .to_owned(),
        )),
        other => Err(RunError::Session(format!(
            "Beacon session is not ready ({other:?}). Complete Owner setup and pre-unlock the disposable supervisor first."
        ))),
    }
}

pub(crate) fn load_and_print_attempts<G: TrialGateway, W: Write>(
    gateway: &mut G,
    out: &mut W,
    mission_id: Uuid,
    candidate: &PreparedOutcomeCandidateDto,
    reviewer_names: &HashMap<Uuid, String>,
) -> std::io::Result<Result<Vec<EvaluationAttemptDto>, String>> {
    let summaries = match gateway.list_candidate_evaluations(&candidate.manifest_digest.value) {
        Ok(items) => items,
        Err(error) => {
            return Ok(Err(format_read_error(
                "list recorded review requests",
                &error,
            )));
        }
    };

    if summaries.is_empty() {
        writeln!(
            out,
            "\nRecorded review requests: none recorded for this candidate."
        )?;
        return Ok(Ok(Vec::new()));
    }

    let mut verified = Vec::with_capacity(summaries.len());
    for summary in &summaries {
        let attempt = match gateway.read_candidate_evaluation(summary.attempt_id) {
            Ok(attempt) => attempt,
            Err(error) => {
                return Ok(Err(format_read_error(
                    &format!("read review attempt {}", summary.attempt_id),
                    &error,
                )));
            }
        };
        if let Err(mismatch) = verify_attempt_for_candidate(mission_id, candidate, &attempt) {
            return Ok(Err(mismatch));
        }
        verified.push(attempt);
    }

    writeln!(
        out,
        "\nRecorded review requests ({} found for this candidate):",
        verified.len()
    )?;
    for (idx, attempt) in verified.iter().enumerate() {
        writeln!(out, "--- Attempt #{} ---", idx + 1)?;
        write_attempt_details(out, attempt, reviewer_names, None)?;
    }

    Ok(Ok(verified))
}

fn run_candidate_screen<G: TrialGateway, R: BufRead, W: Write>(
    gateway: &mut G,
    input: &mut R,
    out: &mut W,
    mission: &MissionView,
    candidate: &PreparedOutcomeCandidateDto,
) -> Result<bool, RunError> {
    let document = match gateway.read_outcome_candidate_document(&candidate.manifest_digest.value) {
        Ok(doc) => doc,
        Err(error) => {
            writeln!(
                out,
                "{}",
                format_read_error("read candidate document", &error)
            )?;
            return Ok(true);
        }
    };
    let document_text = match verify_document_for_candidate(mission.id, candidate, &document) {
        Ok(text) => text,
        Err(mismatch) => {
            writeln!(out, "Refused mismatched candidate document: {mismatch}")?;
            return Ok(true);
        }
    };

    let residents = gateway.residents().unwrap_or_default();
    let initial_preview = gateway
        .review_preview(mission.id, &candidate.manifest_digest.value, None)
        .ok();
    let reviewer_names = resolve_reviewer_names(initial_preview.as_ref(), &residents);

    writeln!(out, "\n=== Candidate Document Verified ===")?;
    writeln!(out, "Mission: {} ({})", mission.desired_outcome, mission.id)?;
    writeln!(
        out,
        "Candidate: {} · {} bytes",
        format_appendix_request(candidate.appendix_request),
        candidate.candidate_content_bytes
    )?;
    writeln!(out, "Manifest ID: {}", candidate.manifest_id)?;
    writeln!(out, "Manifest digest: {}", candidate.manifest_digest.value)?;
    writeln!(
        out,
        "Artifact SHA-256: {}",
        candidate.candidate_artifact_digest.value
    )?;
    writeln!(
        out,
        "Content SHA-256: {}",
        candidate.candidate_content_digest.value
    )?;
    if let Some(first_line) = document_text.lines().find(|line| !line.trim().is_empty()) {
        writeln!(out, "Document excerpt: {}", first_line.trim())?;
    }

    if let Err(err) = load_and_print_attempts(gateway, out, mission.id, candidate, &reviewer_names)?
    {
        writeln!(out, "Warning: {err}")?;
    }

    // Held only while this exact candidate and reviewer remain selected.
    let mut frozen_intent: Option<FrozenReviewIntent> = None;

    loop {
        writeln!(out, "\nCandidate actions:")?;
        writeln!(
            out,
            "  1. Inspect read-only review preview (evidence & prospective reviewers)"
        )?;
        writeln!(
            out,
            "  2. Select reviewer & request synthetic independent review"
        )?;
        writeln!(out, "  3. Refresh recorded review requests (read-only)")?;
        writeln!(out, "  4. View full verified candidate document")?;
        writeln!(
            out,
            "  5. Inspect / resolve an unconfirmed review loss (fixture-only)"
        )?;
        writeln!(
            out,
            "  6. Request a linked successor review after accepted loss (optional, fixture-only)"
        )?;
        writeln!(out, "  b. Back to candidates (clears prepared request key)")?;
        writeln!(out, "  q. Quit")?;

        let Some(choice) = read_prompt_line(input, out, "Action [1-6/b/q]: ")? else {
            return Ok(false);
        };
        match choice.as_str() {
            "1" => match gateway.review_preview(mission.id, &candidate.manifest_digest.value, None)
            {
                Ok(preview) => {
                    writeln!(
                        out,
                        "\n--- Read-only Review Preview (grants no authority) ---"
                    )?;
                    writeln!(
                        out,
                        "Authority: missing (preview is display evidence only and is never an input to admission or requestKey)"
                    )?;
                    writeln!(
                        out,
                        "Preview evidence digest: {} ({})",
                        preview.evidence_digest.value, preview.evidence_digest.canonicalizer
                    )?;
                    writeln!(
                        out,
                        "Draft rubric: {} v{} ({})",
                        preview.rubric.id, preview.rubric.version, preview.rubric.digest.value
                    )?;
                    writeln!(out, "Selected local records ({}):", preview.evidence.len())?;
                    for source in &preview.evidence {
                        writeln!(
                            out,
                            "  - {:?} · {} bytes · sha256 {}",
                            source.kind,
                            source.byte_count,
                            short_digest(&source.sha256)
                        )?;
                    }
                    writeln!(out, "Prospective non-author reviewers:")?;
                    if preview.reviewers.is_empty() {
                        writeln!(out, "  (none)")?;
                    } else {
                        for reviewer in &preview.reviewers {
                            let gaps = if reviewer.gaps.is_empty() {
                                "none".to_owned()
                            } else {
                                reviewer
                                    .gaps
                                    .iter()
                                    .map(|gap| format!("{gap:?}"))
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            };
                            writeln!(
                                out,
                                "  - {} ({}) · config {} · gaps: {gaps}",
                                reviewer.name,
                                reviewer.resident_id,
                                reviewer.admitted_configuration_id
                            )?;
                        }
                    }
                }
                Err(error) => {
                    writeln!(
                        out,
                        "{}",
                        format_read_error("load read-only review preview", &error)
                    )?;
                }
            },
            "2" => {
                let preview = match gateway.review_preview(
                    mission.id,
                    &candidate.manifest_digest.value,
                    None,
                ) {
                    Ok(preview) => preview,
                    Err(error) => {
                        writeln!(
                            out,
                            "{}",
                            format_read_error("load prospective reviewers", &error)
                        )?;
                        continue;
                    }
                };
                let refreshed_residents = gateway.residents().unwrap_or_else(|_| residents.clone());
                let names = resolve_reviewer_names(Some(&preview), &refreshed_residents);
                let choices = build_reviewer_choices(mission, &preview, &refreshed_residents);
                if choices.is_empty() {
                    writeln!(out, "No reviewers available on this Mission roster.")?;
                    continue;
                }

                writeln!(
                    out,
                    "\nSelect prospective reviewer (by number, no pasted IDs):"
                )?;
                for (idx, reviewer) in choices.iter().enumerate() {
                    let author_tag = if reviewer.is_author {
                        " [candidate author — self-review refused]"
                    } else {
                        ""
                    };
                    writeln!(
                        out,
                        "  {}. {}{} · gaps: {}",
                        idx + 1,
                        reviewer.label,
                        author_tag,
                        reviewer.gaps_summary
                    )?;
                }
                writeln!(out, "  c. Cancel")?;

                let Some(sel) = read_prompt_line(input, out, "Reviewer number [1-N/c]: ")? else {
                    return Ok(false);
                };
                if sel.eq_ignore_ascii_case("c") {
                    continue;
                }
                let Ok(index) = sel.parse::<usize>() else {
                    writeln!(out, "Enter a valid reviewer number or 'c' to cancel.")?;
                    continue;
                };
                let Some(selected) = index.checked_sub(1).and_then(|idx| choices.get(idx)) else {
                    writeln!(out, "Reviewer number out of range.")?;
                    continue;
                };

                // Keep a prepared requestKey ONLY while the exact (candidate, reviewer, config)
                // tuple remains held. Changing reviewer immediately clears any previous key.
                let reuse_existing = frozen_intent.as_ref().is_some_and(|held| {
                    held.mission_id == mission.id
                        && held.manifest_digest == candidate.manifest_digest.value
                        && held.evaluator_resident_id == selected.resident_id
                        && held.evaluator_configuration_id == selected.configuration_id
                });

                if !reuse_existing {
                    frozen_intent = None;
                    match gateway.prepare_candidate_evaluation(
                        &candidate.manifest_digest.value,
                        selected.resident_id,
                        selected.configuration_id,
                    ) {
                        Ok(request_key) => {
                            if let Err(err) = verify_request_key(&request_key) {
                                writeln!(out, "Refused: {err}")?;
                                continue;
                            }
                            frozen_intent = Some(FrozenReviewIntent {
                                mission_id: mission.id,
                                manifest_digest: candidate.manifest_digest.value.clone(),
                                evaluator_resident_id: selected.resident_id,
                                evaluator_configuration_id: selected.configuration_id,
                                evaluator_label: selected.label.clone(),
                                request_key,
                            });
                        }
                        Err(error) => {
                            match classify_prepare_error(&error) {
                                RequestErrorClass::DefiniteRefusal { code, message } => {
                                    writeln!(out, "\nRefused [{code}]: {message}")?;
                                }
                                RequestErrorClass::UnknownOutcome { detail } => {
                                    writeln!(
                                        out,
                                        "\nCould not prepare canonical request key: {detail}. No review request was submitted."
                                    )?;
                                }
                            }
                            continue;
                        }
                    }
                }

                let intent = frozen_intent
                    .as_ref()
                    .expect("frozen intent populated above")
                    .clone();
                writeln!(out, "\n--- Prepared Synthetic Review Request ---")?;
                writeln!(out, "  Scope: {SYNTHETIC_ATTEMPT_NOTICE}")?;
                writeln!(
                    out,
                    "  Mission: {} ({})",
                    mission.desired_outcome, mission.id
                )?;
                writeln!(
                    out,
                    "  Candidate manifest digest: {}",
                    intent.manifest_digest
                )?;
                writeln!(
                    out,
                    "  Reviewer: {} ({})",
                    intent.evaluator_label, intent.evaluator_resident_id
                )?;
                writeln!(
                    out,
                    "  Admitted configuration: {}",
                    intent.evaluator_configuration_id
                )?;
                writeln!(out, "  Prepared request key: {}", intent.request_key)?;

                let Some(confirm) = read_prompt_line(
                    input,
                    out,
                    "Submit synthetic independent review request? [y/n]: ",
                )?
                else {
                    return Ok(false);
                };
                if !confirm.eq_ignore_ascii_case("y") {
                    writeln!(
                        out,
                        "Submission cancelled. No review request was submitted."
                    )?;
                    continue;
                }

                let keep_running =
                    submit_and_recover(gateway, input, out, mission, candidate, &intent, &names)?;
                if !keep_running {
                    return Ok(false);
                }
            }
            "3" => {
                if let Err(err) =
                    load_and_print_attempts(gateway, out, mission.id, candidate, &reviewer_names)?
                {
                    writeln!(out, "Error: {err}")?;
                }
            }
            "4" => {
                writeln!(out, "\n--- Verified Candidate Document ---")?;
                writeln!(out, "{document_text}")?;
                writeln!(out, "--- End of Candidate Document ---")?;
            }
            "5" => {
                let keep_running = closure::run_unconfirmed_closure_flow(
                    gateway,
                    input,
                    out,
                    mission,
                    candidate,
                    &reviewer_names,
                )?;
                if !keep_running {
                    return Ok(false);
                }
            }
            "6" => {
                let keep_running = successor::run_successor_flow(
                    gateway,
                    input,
                    out,
                    mission,
                    candidate,
                    &residents,
                    &reviewer_names,
                )?;
                if !keep_running {
                    return Ok(false);
                }
            }
            "b" | "B" => {
                // Explicitly drop held requestKey when leaving this candidate.
                drop(frozen_intent);
                return Ok(true);
            }
            "q" | "Q" => return Ok(false),
            _ => writeln!(out, "Enter 1-6, 'b', or 'q'.")?,
        }
    }
}

fn submit_and_recover<G: TrialGateway, R: BufRead, W: Write>(
    gateway: &mut G,
    input: &mut R,
    out: &mut W,
    mission: &MissionView,
    candidate: &PreparedOutcomeCandidateDto,
    intent: &FrozenReviewIntent,
    reviewer_names: &HashMap<Uuid, String>,
) -> Result<bool, RunError> {
    loop {
        match gateway.request_candidate_evaluation(
            &intent.manifest_digest,
            intent.evaluator_resident_id,
            intent.evaluator_configuration_id,
            &intent.request_key,
        ) {
            Ok(attempt) => {
                if let Err(mismatch) =
                    verify_submitted_attempt(mission.id, candidate, intent, &attempt)
                {
                    writeln!(out, "\nRefused mismatched supervisor reply: {mismatch}")?;
                    return Ok(true);
                }
                writeln!(out, "\n=== Review Request Recorded ===")?;
                write_attempt_details(out, &attempt, reviewer_names, Some(&intent.request_key))?;
                return Ok(true);
            }
            Err(error) => match classify_submit_error(&error) {
                RequestErrorClass::DefiniteRefusal { code, message } => {
                    writeln!(out, "\nRefused [{code}]: {message}")?;
                    return Ok(true);
                }
                RequestErrorClass::UnknownOutcome { detail } => {
                    writeln!(out, "\n=== OUTCOME UNKNOWN — INCOMPLETE LOCAL REPLY ===")?;
                    writeln!(out, "Detail: {detail}")?;
                    writeln!(
                        out,
                        "Outcome is unknown: Beacon could not confirm whether the review request was recorded."
                    )?;
                    writeln!(out, "No automatic retry was made.")?;
                    writeln!(
                        out,
                        "Held Mission: {} ({})",
                        mission.desired_outcome, mission.id
                    )?;
                    writeln!(
                        out,
                        "Held candidate manifest digest: {}",
                        intent.manifest_digest
                    )?;
                    writeln!(
                        out,
                        "Held reviewer: {} ({})",
                        intent.evaluator_label, intent.evaluator_resident_id
                    )?;
                    writeln!(out, "Held request key (frozen): {}", intent.request_key)?;

                    loop {
                        writeln!(out, "\nRecovery actions:")?;
                        writeln!(
                            out,
                            "  1. Inspect candidate history (read-only; cannot uniquely prove frozen requestKey)"
                        )?;
                        writeln!(
                            out,
                            "  2. Retry same review request (authoritative same-key recovery)"
                        )?;
                        writeln!(
                            out,
                            "  b. Return to candidate menu (outcome remains unknown)"
                        )?;
                        writeln!(out, "  q. Quit")?;

                        let Some(action) = read_prompt_line(input, out, "Recovery [1/2/b/q]: ")?
                        else {
                            return Ok(false);
                        };
                        match action.as_str() {
                            "1" => {
                                match load_and_print_attempts(
                                    gateway,
                                    out,
                                    mission.id,
                                    candidate,
                                    reviewer_names,
                                )? {
                                    Ok(attempts) => {
                                        let matching = attempts
                                            .iter()
                                            .filter(|attempt| {
                                                attempt.evaluator_resident_id
                                                    == intent.evaluator_resident_id
                                                    && attempt.evaluator_configuration_id
                                                        == intent.evaluator_configuration_id
                                            })
                                            .count();
                                        let unrelated = attempts.len().saturating_sub(matching);
                                        if matching == 0 {
                                            writeln!(
                                                out,
                                                "\nCandidate history has 0 attempts matching the held reviewer and configuration ({unrelated} unrelated history attempt(s) shown above)."
                                            )?;
                                        } else {
                                            writeln!(
                                                out,
                                                "\nCandidate history shows {matching} attempt(s) matching the held reviewer and configuration ({unrelated} unrelated), but candidate readback does not carry requestKey and cannot uniquely prove the frozen request."
                                            )?;
                                        }
                                        writeln!(
                                            out,
                                            "Outcome remains UNKNOWN. Choose 2 to resubmit the exact frozen request key for authoritative recovery, or 'b'/'q' to leave."
                                        )?;
                                    }
                                    Err(err) => {
                                        writeln!(out, "Read-only lookup failed: {err}")?;
                                    }
                                }
                            }
                            "2" => {
                                writeln!(
                                    out,
                                    "Retrying the same review request with frozen request key {}...",
                                    intent.request_key
                                )?;
                                break;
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

pub fn run_interactive<G: TrialGateway, R: BufRead, W: Write>(
    gateway: &mut G,
    input: &mut R,
    out: &mut W,
) -> Result<(), RunError> {
    writeln!(out, "{TRIAL_BANNER}")?;
    writeln!(out, "{NON_JUDGMENT_NOTICE}\n")?;

    ensure_authenticated(gateway)?;

    loop {
        let projects = match gateway.projects() {
            Ok(projects) => projects,
            Err(error) => {
                writeln!(out, "{}", format_read_error("list Projects", &error))?;
                return Err(RunError::Session(format_read_error(
                    "list Projects",
                    &error,
                )));
            }
        };

        writeln!(out, "\n=== Projects ===")?;
        if projects.is_empty() {
            writeln!(out, "No Projects recorded in this Workspace.")?;
        } else {
            for (idx, project) in projects.iter().enumerate() {
                writeln!(
                    out,
                    "  {}. {} · autonomy: {}",
                    idx + 1,
                    project.name,
                    format_autonomy(project.autonomy_profile)
                )?;
            }
        }
        writeln!(out, "  r. Refresh")?;
        writeln!(out, "  q. Quit")?;

        let Some(choice) = read_prompt_line(input, out, "Select Project [1-N/r/q]: ")? else {
            return Ok(());
        };
        if choice.eq_ignore_ascii_case("q") {
            return Ok(());
        }
        if choice.eq_ignore_ascii_case("r") {
            continue;
        }
        let Ok(index) = choice.parse::<usize>() else {
            writeln!(out, "Enter a Project number, 'r', or 'q'.")?;
            continue;
        };
        let Some(project) = index.checked_sub(1).and_then(|idx| projects.get(idx)) else {
            writeln!(out, "Project number out of range.")?;
            continue;
        };

        // Missions loop
        loop {
            let missions = match gateway.missions(project.id) {
                Ok(missions) => missions,
                Err(error) => {
                    writeln!(out, "{}", format_read_error("list Missions", &error))?;
                    break;
                }
            };

            writeln!(out, "\n=== Missions in {} ===", project.name)?;
            if missions.is_empty() {
                writeln!(out, "No Missions recorded in this Project.")?;
            } else {
                for (idx, mission) in missions.iter().enumerate() {
                    writeln!(
                        out,
                        "  {}. {} · {}",
                        idx + 1,
                        mission.desired_outcome,
                        format_mission_lifecycle(mission.lifecycle)
                    )?;
                }
            }
            writeln!(out, "  b. Back to Projects")?;
            writeln!(out, "  r. Refresh")?;
            writeln!(out, "  q. Quit")?;

            let Some(m_choice) = read_prompt_line(input, out, "Select Mission [1-N/b/r/q]: ")?
            else {
                return Ok(());
            };
            if m_choice.eq_ignore_ascii_case("q") {
                return Ok(());
            }
            if m_choice.eq_ignore_ascii_case("b") {
                break;
            }
            if m_choice.eq_ignore_ascii_case("r") {
                continue;
            }
            let Ok(m_idx) = m_choice.parse::<usize>() else {
                writeln!(out, "Enter a Mission number, 'b', 'r', or 'q'.")?;
                continue;
            };
            let Some(mission) = m_idx.checked_sub(1).and_then(|idx| missions.get(idx)) else {
                writeln!(out, "Mission number out of range.")?;
                continue;
            };

            // Candidates loop
            loop {
                let candidates = match list_all_candidates(gateway, mission.id) {
                    Ok(candidates) => candidates,
                    Err(err) => {
                        writeln!(out, "{err}")?;
                        break;
                    }
                };

                writeln!(
                    out,
                    "\n=== Prepared Candidates for {} ===",
                    mission.desired_outcome
                )?;
                if candidates.is_empty() {
                    writeln!(
                        out,
                        "No prepared Outcome candidates recorded for this Mission."
                    )?;
                } else {
                    for (idx, candidate) in candidates.iter().enumerate() {
                        writeln!(
                            out,
                            "  {}. {} · {} bytes · manifest {}…",
                            idx + 1,
                            format_appendix_request(candidate.appendix_request),
                            candidate.candidate_content_bytes,
                            short_digest(&candidate.manifest_digest.value)
                        )?;
                    }
                }
                writeln!(out, "  b. Back to Missions")?;
                writeln!(out, "  r. Refresh")?;
                writeln!(out, "  q. Quit")?;

                let Some(c_choice) =
                    read_prompt_line(input, out, "Select Candidate [1-N/b/r/q]: ")?
                else {
                    return Ok(());
                };
                if c_choice.eq_ignore_ascii_case("q") {
                    return Ok(());
                }
                if c_choice.eq_ignore_ascii_case("b") {
                    break;
                }
                if c_choice.eq_ignore_ascii_case("r") {
                    continue;
                }
                let Ok(c_idx) = c_choice.parse::<usize>() else {
                    writeln!(out, "Enter a Candidate number, 'b', 'r', or 'q'.")?;
                    continue;
                };
                let Some(candidate) = c_idx.checked_sub(1).and_then(|idx| candidates.get(idx))
                else {
                    writeln!(out, "Candidate number out of range.")?;
                    continue;
                };

                let keep_running = run_candidate_screen(gateway, input, out, mission, candidate)?;
                if !keep_running {
                    return Ok(());
                }
            }
        }
    }
}
