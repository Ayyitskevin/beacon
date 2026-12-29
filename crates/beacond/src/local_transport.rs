#![cfg(unix)]

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use data_encoding::BASE32_NOPAD;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::candidate_evaluation_request::{
    EvaluationAttempt, EvaluationAttemptState, EvaluationRequestError, SyntheticReviewStore,
};
use crate::candidate_evaluation_result as result_profile;
use crate::outcome_store::{CandidateRecallRefusal, OutcomeCandidateSummary};
use crate::{
    AccessOrigin, BeaconCapability, BeaconCapabilityDescriptor, CheckPreflightError,
    CheckPreflightService, DiskEncryptionService, ExportedOutcome, LiveDataEncryptionReport,
    MissionDraft, MissionError, MissionService, MissionView, OperatorAccountError,
    OperatorAccountService, OperatorSessionPolicy, OperatorSessionStatus, OutcomeService,
    PlatformSessionMonitor, PlatformSessionMonitorStatus, PreflightReceipt, ProjectCharter,
    ProjectCharterDraft, ProjectDraft, ProjectError, ProjectPolicy, ProjectPolicyDraft,
    ProjectPolicyError, ProjectPolicyService, ProjectRepository, ProjectRepositoryError,
    ProjectRepositoryService, ProjectService, ProjectSummary, ProjectView, PublicationSummary,
    PublishRefusal, RecoveryKey, RepositoryDraft, ResidentAgentView, ResidentConfiguration,
    ResidentConfigurationError, ResidentConfigurationService, ResidentLifecycleError,
    ResidentLifecycleService, ResourceDiscoveryError, ResourceDiscoveryService, SampleProjectError,
    SampleProjectInstallResult, SampleProjectService, SampleProjectStatus, SecretString,
    StarterOrganizationError, StarterOrganizationService, StarterOrganizationView,
    StarterResidentDraft, StartupConfig, Supervisor, TeamDraft, TeamError, TeamService, TeamView,
};

mod mission_lead;
pub use mission_lead::MissionLeadRequirementsDto;

// The Mission owner admits up to 256 members to this read. Only this response
// needs room for the full roster. Requests keep the ordinary message ceiling.
const MAX_MISSION_LEAD_RESPONSE_BYTES: u64 = 192 * 1024;

const PROTOCOL_VERSION: u16 = 1;
const AUTH_TOKEN_BYTES: usize = 32;
const MAX_MESSAGE_BYTES: u64 = 64 * 1024;
/// The completion family's REQUEST parser ceiling (`C4-transport-decision.md` 2-3).
///
/// A finite parser ceiling, not a resource grant: the only two commands that may use it are
/// `PreviewMissionCompletion` and `RecordMissionCompletion`, whose argument is one
/// `CompletionIntentRequest`. A conservative upper bound on that request's compact JSON --
/// `J <= 2*C + (J - 2*C)`, since permitted escaping at most doubles a scalar's UTF-8 bytes and the
/// owner caps `C` at 65,536 canonical bytes -- is 147,094 plus independently counted envelope
/// overhead; this constant covers that with margin, and `completion_ceiling_covers_the_grammar`
/// fails if the grammar ever outgrows it.
///
/// Nothing else moves: `MAX_MESSAGE_BYTES` remains every other command's accepted domain, its
/// refusal, and its refusal ORDER.
const MAX_COMPLETION_REQUEST_BYTES: u64 = 160 * 1024;
/// The completion family's RESPONSE parser ceiling, for `PreviewMissionCompletion` ALONE.
///
/// `RecordMissionCompletion` answers with one token and `GetMissionCompletionIntent` with a token or
/// null, so both keep the 64 KiB domain. Only the preview echoes the whole normalized request, plus
/// its bindings and the Mission's declared condition texts.
const MAX_COMPLETION_PREVIEW_RESPONSE_BYTES: u64 = 192 * 1024;
/// A detail may carry the closed, parsed result profile. Allow JSON escaping of the existing
/// 64 KiB profile plus four KiB for the digest envelopes and attempt metadata. List and key
/// preparation remain at 64 KiB.
const MAX_EVALUATION_ATTEMPT_RESPONSE_BYTES: u64 =
    2 * result_profile::RESPONSE_CEILING as u64 + 4 * 1024;
/// The three domains are ordered, and a violation cannot compile: the old domain is the smallest, a
/// completion request may exceed it, and only a preview response may exceed that.
const _: () = assert!(MAX_MESSAGE_BYTES < MAX_COMPLETION_REQUEST_BYTES);
const _: () = assert!(MAX_COMPLETION_REQUEST_BYTES < MAX_COMPLETION_PREVIEW_RESPONSE_BYTES);

/// C7's candidate DOCUMENT response -- the one family that carries stored BYTES.
///
/// `4 * ceil(MAX_CONTENT_BYTES / 3)` is 1,398,104 bytes of base64 body for a maximal 1 MiB content,
/// plus the envelope and the eight keys' own identities, rounded up to a whole KiB. base64 is chosen
/// because its size is a pure function of the byte count with NO data dependence, so this ceiling is
/// arithmetic rather than a worst case an adversarial document could approach.
///
/// A RESPONSE ceiling only. The request stays in the default domain -- it is one digest -- and no
/// other family's limit, refusal order or deadline moves.
const MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES: u64 = 1_403_904;
const _: () =
    assert!(MAX_COMPLETION_PREVIEW_RESPONSE_BYTES < MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES);

/// The client's response ceiling for `OutcomeDocument` ALONE. Requests, and every other command's
/// response, keep `MAX_MESSAGE_BYTES`.
///
/// Derived from the CLOSED value domain, not from generic token maxima:
///
/// * `bytes: Vec<u8>` serialises as a JSON number array, so a nonempty body of `N` bytes costs at most
///   `2` brackets + `3N` digits + `N - 1` commas = **`4N + 1`**.
/// * the remaining fields add at most **342** bytes at the maximum version widths:
///   `protocol` is the literal `1`, the tag is the fixed ASCII `outcome_document`, `error` is
///   `null`, both versions are `u32` (<= 10 digits), and the exported digest is built by
///   `digest_envelope` (`artifact.rs:250-256`) as `sha256` / `beacon.artifact.v1` / 64 lowercase
///   hex, copied unchanged into the export (`outcome_publication.rs:234-242`). `mediaType` is
///   `kind.media_type()` (`artifact.rs:498`), and the sole v1 kind returns
///   `text/markdown; charset=utf-8` (`:124-128`). The 64-byte `MAX_TOKEN_BYTES` limits are about
///   the INNER raw-content digest, which is itself fixed to `beacon.raw.v1`
///   (`artifact.rs:484-495`) and is not exported here -- a generic bound is not this domain.
/// * `N` is the owner's own Markdown ceiling, imported rather than copied.
const OUTCOME_DOCUMENT_RESPONSE_BYTES: u64 =
    4 * crate::outcome::MAX_EMITTED_MARKDOWN_BYTES + 1 + 342;
const SERVER_REQUEST_TIMEOUT: Duration = Duration::from_millis(500);
// Exact activation review makes three independently bounded provider reads (tags, show, tags).
// Keep transport overhead outside that six-second worst case so a provider error is returned as
// a domain result rather than being mistaken for a broken supervisor socket.
const CLIENT_RESPONSE_TIMEOUT: Duration = Duration::from_secs(7);
/// The deadline for commands that materialize a tree or run a subprocess.
///
/// `CLIENT_RESPONSE_TIMEOUT` above is a **socket read timeout**, so when it expires the client gets
/// `EAGAIN` -- `Io(WouldBlock)` -- while the supervisor is still working. Sized for the provider
/// reads, it is the wrong budget for `InstallSampleProject`, which copies a bundle and runs `git`:
/// that command's wall time scales with disk and process-spawn contention rather than with CPU, so
/// under a full parallel gate it inflates far past a budget a six-second worst case justified. Four
/// recorded flakes, all on that one command, all `Io(Os { code: 11, kind: WouldBlock })`.
///
/// A retry on `WouldBlock` would be the wrong shape here, and the distinction is the whole
/// diagnosis: `SO_RCVTIMEO` IS the bounded wait, so retrying only re-expresses a longer deadline in
/// a second place that can disagree with this one. (TF-1's ETXTBSY retry was the opposite case --
/// there the kernel refused an operation that would later succeed, and waiting was the only way to
/// make progress.)
const CLIENT_SLOW_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
pub struct LocalServerConfig {
    pub store_path: PathBuf,
    pub initial_workspace_name: String,
    pub socket_path: PathBuf,
    pub auth_token_path: PathBuf,
    pub lock_path: PathBuf,
    pub local_model_endpoint: crate::LocalModelEndpoint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalErrorCode {
    PasswordTooShort,
    PasswordTooLong,
    PasswordConfirmationMismatch,
    RecoveryNotConfirmed,
    SetupNotStarted,
    AccountAlreadyExists,
    AccountMissing,
    AuthenticationFailed,
    AuthenticationThrottled,
    CredentialDisabled,
    RemotePasswordNotAllowed,
    NotAuthenticated,
    InvalidSessionTimeout,
    UnsupportedStarterProposal,
    InvalidStarterRoster,
    StarterDecisionRecorded,
    StarterOrganizationUnavailable,
    ResidentNotFound,
    InvalidResidentTransition,
    StaleResidentDecision,
    ResidentLifecycleUnavailable,
    InvalidResidentConfiguration,
    StaleResidentConfiguration,
    ResidentConfigurationUnavailable,
    InvalidProject,
    ProjectNotFound,
    StaleCharterRevision,
    UnchangedCharter,
    ProjectUnavailable,
    InvalidProjectPolicy,
    StaleProjectPolicy,
    UnchangedProjectPolicy,
    ProjectPolicyUnavailable,
    InvalidProjectRepository,
    StaleProjectRepository,
    UnchangedProjectRepository,
    ProjectRepositoryUnavailable,
    RepositoryNotBound,
    PreflightUnavailable,
    SampleProjectUnavailable,
    InvalidTeam,
    TeamNotFound,
    StaleTeamMemberConfiguration,
    TeamMemberIneligible,
    TeamUnavailable,
    InvalidMission,
    MissionNotFound,
    StaleMissionTeam,
    MissionMemberIneligible,
    MissionUnavailable,
    MissionCompletionUnavailable,
    CompletionIntentChanged,
    CompletionAlreadyRecorded,
    CompletionResidentNotInAdmissionRoster,
    CompletionConditionCoverageIncomplete,
    CompletionSupportOverLimit,
    CompletionTextOverLimit,
    CompletionSpendReasonRequired,
    CompletionClassificationRequired,
    CompletionInvalidDetails,
    ClassificationStalePolicyRevision,
    ClassificationNoPolicyPublished,
    ClassificationAlreadyClassified,
    ClassificationPredecessorNotLatest,
    ClassificationPredecessorUnproven,
    ClassificationVersionCeilingReached,
    ClassificationTextOverLimit,
    ClassificationInvalidDetails,
    MissionClassificationUnavailable,
    OutcomeNotCompleted,
    OutcomeNotClassified,
    OutcomeNoClassificationAtCompletion,
    OutcomePreparationUnavailable,
    OutcomeCandidateNotFound,
    ReviewMissionMismatch,
    ReviewSelfRefused,
    ReviewReviewerNotAdmitted,
    ReviewEvidenceUnavailable,
    EvaluationRequestPolicyUnresolved,
    EvaluationRequestKeyConflict,
    EvaluationRequestPaused,
    EvaluationRequestConcurrencyReached,
    EvaluationRequestUnresolvedAttempt,
    EvaluationAttemptNotFound,
    OutcomeCandidateUnavailable,
    OutcomeAbsent,
    OutcomeUnavailable,
    LocalModelUnavailable,
    LocalModelNotFound,
    LocalModelChanged,
    InvalidLocalModelApproval,
    LocalModelAlreadyActive,
    StaleLocalModelDecision,
    LocalModelActivationUnavailable,
    AccountServiceUnavailable,
    UnauthorizedClient,
    ProtocolError,
}

#[derive(Debug)]
pub enum LocalTransportError {
    Io(std::io::Error),
    Json(serde_json::Error),
    InvalidTokenFile,
    InsecurePermissions,
    Protocol,
    Remote {
        code: LocalErrorCode,
        retry_after_ms: Option<u64>,
    },
    Supervisor(crate::SupervisorError),
    Account(OperatorAccountError),
    StarterOrganization(StarterOrganizationError),
    ResidentLifecycle(ResidentLifecycleError),
    ResidentConfiguration(ResidentConfigurationError),
    Project(ProjectError),
    ProjectPolicy(ProjectPolicyError),
    ProjectRepository(ProjectRepositoryError),
    CheckPreflight(CheckPreflightError),
    RecentReceipt(crate::RecentReceiptError),
    SampleProject(SampleProjectError),
    Team(TeamError),
    Mission(MissionError),
    MissionCompletionRead(crate::MissionCompletionReadError),
    MissionCompletionCommand(crate::CompletionCommandError),
    MissionImpactClassification(crate::ClassificationCommandError),
    /// A preparation refusal from BEFORE the owner committed. Nothing was written, so the three
    /// absence/cut codes and the account recursion are all truthful.
    OutcomePreparation(crate::PrepareRefusal),
    /// A failure from AFTER `prepare_for_mission` returned. The candidate may already exist, so every
    /// arm here -- `Account` included -- is `outcome_preparation_unavailable`.
    OutcomePreparationAfterCommit(PostPreparationFault),
    /// A refusal from the READ-ONLY candidate document read. Two stages, named rather than merged:
    /// see `CandidateDocumentFault`. A read has no post-write uncertainty phase, so account refusals
    /// keep their own codes at either stage.
    OutcomeCandidateDocument(CandidateDocumentFault),
    ResourceDiscovery(ResourceDiscoveryError),
    LocalModelActivation(crate::LocalModelActivationError),
    Outcome(PublishRefusal),
}

/// The account fault's NAME, for a caller of the local transport (R42).
///
/// A third caller-owned copy of this projection, beside `mission_impact.rs`'s and
/// `outcome_publication.rs`'s. Deliberate: each caller owns the text it emits, and this one's
/// audience -- an in-process transport caller who may not own the row at all -- is the narrowest
/// of the three. `OperatorAccountError` has no `name()` of its own and this slice's fence forbids
/// adding one to `operator_account.rs`, so the match lives here and is exhaustive: a new account
/// fault is a compile error at this caller, not a new sentence nobody read.
fn account_tag(error: &OperatorAccountError) -> &'static str {
    match error {
        OperatorAccountError::PasswordTooShort => "PasswordTooShort",
        OperatorAccountError::PasswordTooLong => "PasswordTooLong",
        OperatorAccountError::PasswordConfirmationMismatch => "PasswordConfirmationMismatch",
        OperatorAccountError::RecoveryNotConfirmed => "RecoveryNotConfirmed",
        OperatorAccountError::SetupNotStarted => "SetupNotStarted",
        OperatorAccountError::AccountAlreadyExists => "AccountAlreadyExists",
        OperatorAccountError::AccountMissing => "AccountMissing",
        OperatorAccountError::AuthenticationFailed => "AuthenticationFailed",
        OperatorAccountError::AuthenticationThrottled { .. } => "AuthenticationThrottled",
        OperatorAccountError::CredentialDisabled => "CredentialDisabled",
        OperatorAccountError::RemotePasswordNotAllowed => "RemotePasswordNotAllowed",
        OperatorAccountError::NotAuthenticated => "NotAuthenticated",
        OperatorAccountError::InvalidSessionTimeout => "InvalidSessionTimeout",
        OperatorAccountError::CredentialProcessing => "CredentialProcessing",
        OperatorAccountError::InvalidStore => "InvalidStore",
        OperatorAccountError::ClockBeforeUnixEpoch => "ClockBeforeUnixEpoch",
        OperatorAccountError::Store(_) => "Store",
        OperatorAccountError::StateUnavailable => "StateUnavailable",
    }
}

/// Which part of a repository draft was refused. A closed three-name vocabulary; the draft's own
/// content -- source URL, revision, declared checks -- never reaches the caller line.
fn invalid_draft_tag(reason: &crate::InvalidRepositoryDraft) -> &'static str {
    match reason {
        crate::InvalidRepositoryDraft::Source => "Source",
        crate::InvalidRepositoryDraft::BaseRevision => "BaseRevision",
        crate::InvalidRepositoryDraft::DeclaredChecks => "DeclaredChecks",
    }
}

/// `MissionCompletionReadError::name()` is a closed TWO-token vocabulary -- `Account` and
/// `Unavailable` -- so the account child it wraps never reached this caller line, while
/// `expected_completion_read` has always said `Account.<child>`. Projected here, in the same shape
/// as `recent_receipt_tag` below, so the owner keeps its own closed name and the wire mapping in
/// `wire_error_from_mission_completion` is untouched.
fn completion_read_tag(error: &crate::MissionCompletionReadError) -> String {
    match error {
        crate::MissionCompletionReadError::Account(cause) => {
            format!("Account.{}", account_tag(cause))
        }
        crate::MissionCompletionReadError::Unavailable(_) => "Unavailable".to_owned(),
    }
}

/// The preparation refusal's NAME for a transport caller, account child included.
///
/// Same shape and same reason as its siblings: the owner's `PrepareRefusal` has no `name()`, and its
/// `Display` is written for whoever owns that row. Every payload -- driver text, paths, digests, the
/// assembler's and collector's own sentences -- stays in `Debug` and `source`.
fn prepare_refusal_tag(error: &crate::PrepareRefusal) -> String {
    match error {
        crate::PrepareRefusal::Account(cause) => format!("Account.{}", account_tag(cause)),
        crate::PrepareRefusal::CrossWorkspace => "CrossWorkspace".to_owned(),
        crate::PrepareRefusal::Manifest(_) => "Manifest".to_owned(),
        crate::PrepareRefusal::Completion(_) => "Completion".to_owned(),
        crate::PrepareRefusal::Classification(_) => "Classification".to_owned(),
        crate::PrepareRefusal::ClassificationAbsent => "ClassificationAbsent".to_owned(),
        crate::PrepareRefusal::Irreconcilable { .. } => "Irreconcilable".to_owned(),
        crate::PrepareRefusal::Render(_) => "Render".to_owned(),
        crate::PrepareRefusal::Artifact(_) => "Artifact".to_owned(),
        crate::PrepareRefusal::MissionNotCompleted { .. } => "MissionNotCompleted".to_owned(),
        crate::PrepareRefusal::MissionNotClassified { .. } => "MissionNotClassified".to_owned(),
        crate::PrepareRefusal::MissionNotClassifiedAtBoundary { .. } => {
            "MissionNotClassifiedAtBoundary".to_owned()
        }
        crate::PrepareRefusal::Collector(_) => "Collector".to_owned(),
        crate::PrepareRefusal::Assembly(_) => "Assembly".to_owned(),
        crate::PrepareRefusal::Sources(_) => "Sources".to_owned(),
    }
}

/// The identity labels this transport's own re-read supplies, and the whole outward vocabulary of
/// `PostPreparationFault::Identity`.
///
/// `Identity.field` is a public `&'static str`, so the type permits a construction carrying any
/// static text at all -- a path, a column name, a CR/LF. An outward line must never interpolate
/// what it has not named, so the projection below is closed against THIS list and falls back to the
/// bare arm. R42's static-field lesson: a `&'static str` is still caller-supplied.
const IDENTITY_FIELD_LABELS: [&str; 5] = [
    "manifestId",
    "manifestDigest",
    "candidateArtifactDigest",
    "missionId",
    "appendixRequest",
];

/// The post-commit fault's NAME. The phase is part of the name, because the phase is the fact that
/// decides what a caller may conclude.
fn post_preparation_tag(fault: &PostPreparationFault) -> String {
    match fault {
        PostPreparationFault::Read(refusal) => format!("Read.{}", prepare_refusal_tag(refusal)),
        PostPreparationFault::Identity { field, .. } => {
            match IDENTITY_FIELD_LABELS.iter().find(|named| *named == field) {
                Some(named) => format!("Identity.{named}"),
                None => "Identity".to_owned(),
            }
        }
    }
}

/// The classification command fault's NAME for a transport caller, account child included.
///
/// Same shape and same reason as `completion_command_tag`: the owner's `name()` answers a bare
/// `"Account"`, which is right for its own closed vocabulary and too coarse for this line. The
/// field inside `MalformedRequest` and every string inside `ClassificationCommandUnavailable` stay
/// in `Debug` and `source`.
fn classification_command_tag(error: &crate::ClassificationCommandError) -> String {
    match error {
        crate::ClassificationCommandError::Account(cause) => {
            format!("Account.{}", account_tag(cause))
        }
        named => named.name().to_owned(),
    }
}

/// The completion command fault's NAME for a transport caller, with its account child named too.
///
/// `CompletionCommandError::name()` answers a bare `"Account"`, which is right for the owner's own
/// closed vocabulary and wrong for this line: every other wrapper here -- `recent_receipt_tag`,
/// `resource_discovery_tag`, `starter_organization_tag` -- names the account fault beneath it, and a
/// transport line that says only "Account" cannot tell a reader whether the session was locked or
/// the store was unreadable. Recursing HERE keeps the owner's vocabulary untouched (its file is not
/// this slice's to edit) while this caller's line stays as specific as its siblings'.
///
/// `MalformedRequest` and `DuplicateSetEntry` carry the refused FIELD; it stays in `Debug` and
/// `source` and never reaches this line.
fn completion_command_tag(error: &crate::CompletionCommandError) -> String {
    match error {
        crate::CompletionCommandError::Account(cause) => {
            format!("Account.{}", account_tag(cause))
        }
        named => named.name().to_owned(),
    }
}

/// `RecentReceiptError` has no `name()` and its file is outside this slice's fence, so the three
/// names are written here.
fn recent_receipt_tag(error: &crate::RecentReceiptError) -> String {
    match error {
        crate::RecentReceiptError::Account(cause) => format!("Account.{}", account_tag(cause)),
        crate::RecentReceiptError::InvalidStore => "InvalidStore".to_owned(),
        crate::RecentReceiptError::Store(_) => "Store".to_owned(),
    }
}

/// `ResourceDiscoveryError` likewise. `EndpointNotLoopback` carries the endpoint it refused; the
/// name says which check failed without repeating the address.
fn resource_discovery_tag(error: &ResourceDiscoveryError) -> String {
    match error {
        ResourceDiscoveryError::Account(cause) => format!("Account.{}", account_tag(cause)),
        ResourceDiscoveryError::EndpointNotLoopback => "EndpointNotLoopback".to_owned(),
    }
}

fn starter_organization_tag(error: &StarterOrganizationError) -> String {
    match error {
        StarterOrganizationError::Account(cause) => format!("Account.{}", account_tag(cause)),
        named @ (StarterOrganizationError::UnsupportedProposalVersion
        | StarterOrganizationError::EmptyRoster
        | StarterOrganizationError::DuplicateRole
        | StarterOrganizationError::InvalidDisplayName
        | StarterOrganizationError::DecisionAlreadyRecorded
        | StarterOrganizationError::InvalidStore
        | StarterOrganizationError::Store(_)
        | StarterOrganizationError::Json(_)) => named.name().to_owned(),
    }
}

fn resident_lifecycle_tag(error: &ResidentLifecycleError) -> String {
    match error {
        ResidentLifecycleError::Account(cause) => format!("Account.{}", account_tag(cause)),
        named @ (ResidentLifecycleError::NotFound
        | ResidentLifecycleError::InvalidTransition
        | ResidentLifecycleError::StaleDecision
        | ResidentLifecycleError::InvalidStore
        | ResidentLifecycleError::Store(_)
        | ResidentLifecycleError::Json(_)) => named.name().to_owned(),
    }
}

fn resident_configuration_tag(error: &ResidentConfigurationError) -> String {
    match error {
        ResidentConfigurationError::Account(cause) => format!("Account.{}", account_tag(cause)),
        named @ (ResidentConfigurationError::ResidentNotFound
        | ResidentConfigurationError::ResidentRetired
        | ResidentConfigurationError::ModelActivationUnavailable
        | ResidentConfigurationError::ModelMissingCompletion
        | ResidentConfigurationError::InvalidCapabilities
        | ResidentConfigurationError::StaleDecision
        | ResidentConfigurationError::AlreadyCleared
        | ResidentConfigurationError::InvalidStore
        | ResidentConfigurationError::Store(_)
        | ResidentConfigurationError::Json(_)) => named.name().to_owned(),
    }
}

fn project_tag(error: &ProjectError) -> String {
    match error {
        ProjectError::Account(cause) => format!("Account.{}", account_tag(cause)),
        ProjectError::StaleCharterRevision { expected, current } => {
            format!("StaleCharterRevision(expected={expected},current={current})")
        }
        named @ (ProjectError::InvalidName
        | ProjectError::InvalidPurpose
        | ProjectError::InvalidDesiredOutcomes
        | ProjectError::InvalidConstraint
        | ProjectError::InvalidProhibition
        | ProjectError::DuplicateCharterEntry
        | ProjectError::UnchangedCharter
        | ProjectError::NotFound
        | ProjectError::InvalidStore
        | ProjectError::Store(_)
        | ProjectError::Json(_)) => named.name().to_owned(),
    }
}

fn project_policy_tag(error: &ProjectPolicyError) -> String {
    match error {
        ProjectPolicyError::Account(cause) => format!("Account.{}", account_tag(cause)),
        ProjectPolicyError::StaleCharterRevision { expected, current } => {
            format!("StaleCharterRevision(expected={expected},current={current})")
        }
        named @ (ProjectPolicyError::ProjectNotFound
        | ProjectPolicyError::StalePolicyRevision
        | ProjectPolicyError::InvalidRequiredCapabilities
        | ProjectPolicyError::InvalidTrackRecordRequirements
        | ProjectPolicyError::UnchangedPolicy
        | ProjectPolicyError::InvalidStore
        | ProjectPolicyError::Store(_)
        | ProjectPolicyError::Json(_)) => named.name().to_owned(),
    }
}

fn project_repository_tag(error: &ProjectRepositoryError) -> String {
    match error {
        ProjectRepositoryError::Account(cause) => format!("Account.{}", account_tag(cause)),
        ProjectRepositoryError::StaleCharterRevision { expected, current } => {
            format!("StaleCharterRevision(expected={expected},current={current})")
        }
        ProjectRepositoryError::InvalidDraft(reason) => {
            format!("InvalidDraft.{}", invalid_draft_tag(reason))
        }
        named @ (ProjectRepositoryError::ProjectNotFound
        | ProjectRepositoryError::StaleRepositoryRevision
        | ProjectRepositoryError::UnchangedRepository
        | ProjectRepositoryError::InvalidStore
        | ProjectRepositoryError::Store(_)
        | ProjectRepositoryError::Json(_)) => named.name().to_owned(),
    }
}

fn check_preflight_tag(error: &CheckPreflightError) -> String {
    match error {
        CheckPreflightError::Account(cause) => format!("Account.{}", account_tag(cause)),
        named @ (CheckPreflightError::ProjectNotFound
        | CheckPreflightError::RepositoryNotBound
        | CheckPreflightError::InvalidStore
        | CheckPreflightError::Store(_)
        | CheckPreflightError::Json(_)) => named.name().to_owned(),
    }
}

fn sample_project_tag(error: &SampleProjectError) -> String {
    match error {
        SampleProjectError::Account(cause) => format!("Account.{}", account_tag(cause)),
        named @ (SampleProjectError::NotInstalled
        | SampleProjectError::UnsafeDestination
        | SampleProjectError::BundleMismatch
        | SampleProjectError::MaterializationFailed
        | SampleProjectError::TamperedInstallation
        | SampleProjectError::InvalidStore
        | SampleProjectError::Store(_)
        | SampleProjectError::Io(_)
        | SampleProjectError::Json(_)) => named.name().to_owned(),
    }
}

fn team_tag(error: &TeamError) -> String {
    match error {
        TeamError::Account(cause) => format!("Account.{}", account_tag(cause)),
        named @ (TeamError::ProjectNotFound
        | TeamError::TeamNotFound
        | TeamError::InvalidName
        | TeamError::InvalidMembers
        | TeamError::ResidentConfigurationUnavailable
        | TeamError::StaleResidentConfiguration
        | TeamError::ResidentIneligible(_)
        | TeamError::InvalidStore
        | TeamError::Store(_)
        | TeamError::Json(_)) => named.name().to_owned(),
    }
}

fn mission_tag(error: &MissionError) -> String {
    match error {
        MissionError::Account(cause) => format!("Account.{}", account_tag(cause)),
        MissionError::StaleCharterRevision { expected, current } => {
            format!("StaleCharterRevision(expected={expected},current={current})")
        }
        named @ (MissionError::ProjectNotFound
        | MissionError::TeamNotFound
        | MissionError::MissionNotFound
        | MissionError::InvalidDesiredOutcome
        | MissionError::InvalidSuccessConditions
        | MissionError::InvalidConstraint
        | MissionError::InvalidProhibition
        | MissionError::DuplicateMissionEntry
        | MissionError::InvalidMembers
        | MissionError::StaleTeamEligibility
        | MissionError::ResidentIneligible(_)
        | MissionError::InvalidStore
        | MissionError::Store(_)
        | MissionError::Json(_)) => named.name().to_owned(),
    }
}

fn local_model_activation_tag(error: &crate::LocalModelActivationError) -> String {
    match error {
        crate::LocalModelActivationError::Account(cause) => {
            format!("Account.{}", account_tag(cause))
        }
        named @ (crate::LocalModelActivationError::ResourceUnavailable
        | crate::LocalModelActivationError::InvalidProviderResponse
        | crate::LocalModelActivationError::ModelNotFound
        | crate::LocalModelActivationError::ModelDrift
        | crate::LocalModelActivationError::InvalidApproval
        | crate::LocalModelActivationError::AlreadyActive
        | crate::LocalModelActivationError::StaleDecision
        | crate::LocalModelActivationError::InvalidStore
        | crate::LocalModelActivationError::Store(_)
        | crate::LocalModelActivationError::Json(_)) => named.name().to_owned(),
    }
}

impl fmt::Display for LocalTransportError {
    /// R42: one closed line per arm. The child's own `Display` is the child's business -- it is
    /// written for whoever owns that row -- and a transport caller may own none of it. Every arm
    /// that used to interpolate `{error}` now interpolates a NAME through a private borrowed
    /// selector, and every original value stays in the derived `Debug`.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(_) => write!(formatter, "local transport I/O failed: Io"),
            Self::Json(_) => write!(formatter, "local transport message was invalid: Json"),
            Self::InvalidTokenFile => write!(formatter, "local transport token is invalid"),
            Self::InsecurePermissions => {
                write!(
                    formatter,
                    "local transport path permissions are not private"
                )
            }
            Self::Protocol => write!(formatter, "local transport protocol mismatch"),
            // Reviewed: `LocalErrorCode` is 62 unit variants with no payload, so its `Debug` is a
            // closed name vocabulary. Pinned by the code table in the wire witness -- a
            // payload-bearing code would break that table before it could reach this line.
            Self::Remote { code, .. } => write!(formatter, "local supervisor refused: {code:?}"),
            Self::Supervisor(error) => {
                write!(
                    formatter,
                    "supervisor startup failed: {}",
                    crate::supervisor_caller_tag(error)
                )
            }
            Self::Account(error) => {
                write!(formatter, "account service failed: {}", account_tag(error))
            }
            Self::StarterOrganization(error) => {
                write!(
                    formatter,
                    "starter organization failed: {}",
                    starter_organization_tag(error)
                )
            }
            Self::ResidentLifecycle(error) => {
                write!(
                    formatter,
                    "Resident lifecycle failed: {}",
                    resident_lifecycle_tag(error)
                )
            }
            Self::ResidentConfiguration(error) => {
                write!(
                    formatter,
                    "Resident configuration failed: {}",
                    resident_configuration_tag(error)
                )
            }
            Self::Project(error) => {
                write!(
                    formatter,
                    "Project operation failed: {}",
                    project_tag(error)
                )
            }
            Self::ProjectPolicy(error) => {
                write!(
                    formatter,
                    "Project Policy failed: {}",
                    project_policy_tag(error)
                )
            }
            // Already closed by slice 1: the publisher's own line is the reviewed closed
            // projection, so forwarding it is R37.4 delegation, not disclosure.
            Self::Outcome(error) => write!(formatter, "Outcome failed: {error}"),
            Self::ProjectRepository(error) => {
                write!(
                    formatter,
                    "Project Repository failed: {}",
                    project_repository_tag(error)
                )
            }
            Self::CheckPreflight(error) => {
                write!(
                    formatter,
                    "check preflight failed: {}",
                    check_preflight_tag(error)
                )
            }
            Self::RecentReceipt(error) => {
                write!(
                    formatter,
                    "recent Receipts failed: {}",
                    recent_receipt_tag(error)
                )
            }
            Self::SampleProject(error) => {
                write!(
                    formatter,
                    "Sample Project failed: {}",
                    sample_project_tag(error)
                )
            }
            Self::Team(error) => write!(formatter, "Team operation failed: {}", team_tag(error)),
            // ONE closed literal, and the account child is part of it: nothing beneath the
            // child -- driver text, a path, a note an operator wrote -- is allowed onto this line.
            Self::MissionCompletionRead(error) => {
                write!(
                    formatter,
                    "Mission completion read failed: {}",
                    completion_read_tag(error)
                )
            }
            // ONE closed literal, the owner's own outward token. `MalformedRequest` and
            // `DuplicateSetEntry` each carry the field they refused; that field stays in the derived
            // `Debug`, never on this line and never in the wire code.
            Self::MissionCompletionCommand(error) => {
                write!(
                    formatter,
                    "Mission completion command failed: {}",
                    completion_command_tag(error)
                )
            }
            Self::MissionImpactClassification(error) => {
                write!(
                    formatter,
                    "Mission impact classification failed: {}",
                    classification_command_tag(error)
                )
            }
            Self::OutcomePreparation(error) => {
                write!(
                    formatter,
                    "Outcome preparation failed: {}",
                    prepare_refusal_tag(error)
                )
            }
            Self::OutcomePreparationAfterCommit(fault) => {
                write!(
                    formatter,
                    "Outcome preparation failed after the candidate was written: {}",
                    post_preparation_tag(fault)
                )
            }
            Self::OutcomeCandidateDocument(fault) => {
                write!(
                    formatter,
                    "Outcome candidate document read failed: {}",
                    candidate_document_tag(fault)
                )
            }
            Self::Mission(error) => {
                write!(
                    formatter,
                    "Mission operation failed: {}",
                    mission_tag(error)
                )
            }
            Self::ResourceDiscovery(error) => {
                write!(
                    formatter,
                    "resource discovery failed: {}",
                    resource_discovery_tag(error)
                )
            }
            Self::LocalModelActivation(error) => {
                write!(
                    formatter,
                    "local model activation failed: {}",
                    local_model_activation_tag(error)
                )
            }
        }
    }
}
impl std::error::Error for LocalTransportError {}

impl From<std::io::Error> for LocalTransportError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<serde_json::Error> for LocalTransportError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

impl From<crate::SupervisorError> for LocalTransportError {
    fn from(error: crate::SupervisorError) -> Self {
        Self::Supervisor(error)
    }
}

impl From<OperatorAccountError> for LocalTransportError {
    fn from(error: OperatorAccountError) -> Self {
        Self::Account(error)
    }
}

impl From<StarterOrganizationError> for LocalTransportError {
    fn from(error: StarterOrganizationError) -> Self {
        Self::StarterOrganization(error)
    }
}

impl From<ResidentLifecycleError> for LocalTransportError {
    fn from(error: ResidentLifecycleError) -> Self {
        Self::ResidentLifecycle(error)
    }
}

impl From<ResidentConfigurationError> for LocalTransportError {
    fn from(error: ResidentConfigurationError) -> Self {
        Self::ResidentConfiguration(error)
    }
}

impl From<ProjectError> for LocalTransportError {
    fn from(error: ProjectError) -> Self {
        Self::Project(error)
    }
}

impl From<ProjectPolicyError> for LocalTransportError {
    fn from(error: ProjectPolicyError) -> Self {
        Self::ProjectPolicy(error)
    }
}

impl From<PublishRefusal> for LocalTransportError {
    fn from(error: PublishRefusal) -> Self {
        Self::Outcome(error)
    }
}

impl From<ProjectRepositoryError> for LocalTransportError {
    fn from(error: ProjectRepositoryError) -> Self {
        Self::ProjectRepository(error)
    }
}

impl From<CheckPreflightError> for LocalTransportError {
    fn from(error: CheckPreflightError) -> Self {
        Self::CheckPreflight(error)
    }
}

impl From<crate::RecentReceiptError> for LocalTransportError {
    fn from(error: crate::RecentReceiptError) -> Self {
        Self::RecentReceipt(error)
    }
}

impl From<SampleProjectError> for LocalTransportError {
    fn from(error: SampleProjectError) -> Self {
        Self::SampleProject(error)
    }
}

impl From<TeamError> for LocalTransportError {
    fn from(error: TeamError) -> Self {
        Self::Team(error)
    }
}

impl From<crate::MissionCompletionReadError> for LocalTransportError {
    fn from(error: crate::MissionCompletionReadError) -> Self {
        Self::MissionCompletionRead(error)
    }
}

impl From<crate::CompletionCommandError> for LocalTransportError {
    fn from(error: crate::CompletionCommandError) -> Self {
        Self::MissionCompletionCommand(error)
    }
}

impl From<crate::ClassificationCommandError> for LocalTransportError {
    fn from(error: crate::ClassificationCommandError) -> Self {
        Self::MissionImpactClassification(error)
    }
}

impl From<crate::MissionLeadRequirementsError> for LocalTransportError {
    fn from(error: crate::MissionLeadRequirementsError) -> Self {
        use crate::MissionLeadRequirementsError::*;
        Self::Remote {
            code: match error {
                SessionRequired => LocalErrorCode::NotAuthenticated,
                MissionNotFound => LocalErrorCode::MissionNotFound,
                EvidenceUnavailable => LocalErrorCode::MissionUnavailable,
            },
            retry_after_ms: None,
        }
    }
}

impl From<MissionError> for LocalTransportError {
    fn from(error: MissionError) -> Self {
        Self::Mission(error)
    }
}

impl From<ResourceDiscoveryError> for LocalTransportError {
    fn from(error: ResourceDiscoveryError) -> Self {
        Self::ResourceDiscovery(error)
    }
}

impl From<crate::LocalModelActivationError> for LocalTransportError {
    fn from(error: crate::LocalModelActivationError) -> Self {
        Self::LocalModelActivation(error)
    }
}

struct LocalAuthToken(Zeroizing<[u8; AUTH_TOKEN_BYTES]>);

impl LocalAuthToken {
    fn generate() -> Result<Self, LocalTransportError> {
        let mut value = Zeroizing::new([0_u8; AUTH_TOKEN_BYTES]);
        getrandom::fill(value.as_mut()).map_err(|_| LocalTransportError::InvalidTokenFile)?;
        Ok(Self(value))
    }

    fn encode(&self) -> Zeroizing<String> {
        Zeroizing::new(BASE32_NOPAD.encode(self.0.as_ref()))
    }

    fn decode(value: &str) -> Result<Self, LocalTransportError> {
        let decoded = BASE32_NOPAD
            .decode(value.as_bytes())
            .map_err(|_| LocalTransportError::InvalidTokenFile)?;
        let token: [u8; AUTH_TOKEN_BYTES] = decoded
            .try_into()
            .map_err(|_| LocalTransportError::InvalidTokenFile)?;
        Ok(Self(Zeroizing::new(token)))
    }

    fn matches_encoded(&self, candidate: &str) -> bool {
        Self::decode(candidate)
            .map(|candidate| bool::from(self.0.ct_eq(candidate.0.as_ref())))
            .unwrap_or(false)
    }
}

pub fn initialize_local_auth_token(path: impl AsRef<Path>) -> Result<(), LocalTransportError> {
    let path = path.as_ref();
    verify_private_parent(path)?;
    if path.exists() {
        load_local_auth_token(path)?;
        return Ok(());
    }

    let token = LocalAuthToken::generate()?;
    let encoded = token.encode();
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW);
    match options.open(path) {
        Ok(mut file) => {
            file.write_all(encoded.as_bytes())?;
            file.sync_all()?;
            ensure_private_regular_file(&file)?;
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            load_local_auth_token(path).map(|_| ())
        }
        Err(error) => Err(error.into()),
    }
}

fn load_local_auth_token(path: &Path) -> Result<LocalAuthToken, LocalTransportError> {
    verify_private_parent(path)?;
    let mut options = OpenOptions::new();
    options.read(true).custom_flags(libc::O_NOFOLLOW);
    let file = options.open(path)?;
    ensure_private_regular_file(&file)?;
    let mut encoded = Zeroizing::new(String::new());
    file.take(128).read_to_string(&mut encoded)?;
    if encoded.len() != 52 {
        return Err(LocalTransportError::InvalidTokenFile);
    }
    LocalAuthToken::decode(&encoded)
}

fn verify_private_parent(path: &Path) -> Result<(), LocalTransportError> {
    let parent = path
        .parent()
        .ok_or(LocalTransportError::InsecurePermissions)?;
    let metadata = fs::metadata(parent)?;
    if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
        return Err(LocalTransportError::InsecurePermissions);
    }
    Ok(())
}

fn ensure_private_regular_file(file: &File) -> Result<(), LocalTransportError> {
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 {
        return Err(LocalTransportError::InsecurePermissions);
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct WireSecret(#[serde(with = "zeroizing_string")] Zeroizing<String>);

impl WireSecret {
    fn from_secret(value: SecretString) -> Self {
        Self(value.into_inner())
    }

    fn into_secret(self) -> SecretString {
        SecretString::from_inner(self.0)
    }

    fn from_recovery(value: RecoveryKey) -> Self {
        Self(value.into_inner())
    }

    fn into_recovery(self) -> RecoveryKey {
        RecoveryKey::from_inner(self.0)
    }

    fn expose(&self) -> &str {
        self.0.as_str()
    }
}

mod zeroizing_string {
    use super::*;

    pub fn serialize<S>(value: &Zeroizing<String>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(value.as_str())
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Zeroizing<String>, D::Error>
    where
        D: Deserializer<'de>,
    {
        String::deserialize(deserializer).map(Zeroizing::new)
    }
}

/// Which commands may exceed `MAX_MESSAGE_BYTES` as a REQUEST.
///
/// Exactly the two that carry a `CompletionIntentRequest`. `GetMissionCompletionIntent` is
/// deliberately absent: its argument is one UUID, so granting it the larger domain would widen a
/// parser ceiling for a command that cannot need it.
fn accepts_completion_sized_request(command: &LocalCommand) -> bool {
    matches!(
        command,
        LocalCommand::PreviewMissionCompletion { .. }
            | LocalCommand::RecordMissionCompletion { .. }
    )
}

/// The Operator's appendix choice, as a closed pair. There is deliberately no `omit`, no `default`
/// and no third arm: the owner's `AppendixRequest` has exactly two (`outcome.rs:541-544`), and a wire
/// vocabulary that admitted more would be offering a choice nothing can honour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum AppendixRequestDto {
    PolicyDefault,
    Include,
}

impl AppendixRequestDto {
    fn into_owner(self) -> crate::AppendixRequest {
        match self {
            Self::PolicyDefault => crate::AppendixRequest::PolicyDefault,
            Self::Include => crate::AppendixRequest::Include,
        }
    }

    /// The OTHER direction, read from the verified manifest rather than echoed from the request: the
    /// receipt says what the stored manifest holds, not what the caller asked for.
    fn from_owner(value: crate::AppendixRequest) -> Self {
        match value {
            crate::AppendixRequest::PolicyDefault => Self::PolicyDefault,
            crate::AppendixRequest::Include => Self::Include,
        }
    }
}

/// The resolved appendix mode, derived by the verified manifest's own `appendix_mode()`
/// (`outcome.rs:640-646`) and never stored. Mapped explicitly in both directions, so a new owner arm
/// is a compile error here rather than a silent gap.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum AppendixModeDto {
    Included,
    PolicyStateNotHighImpact,
}

impl AppendixModeDto {
    fn from_owner(value: crate::AppendixMode) -> Self {
        match value {
            crate::AppendixMode::Included => Self::Included,
            crate::AppendixMode::PolicyStateNotHighImpact => Self::PolicyStateNotHighImpact,
        }
    }
}

/// A digest envelope, whole. Never a bare hex string: a value without its algorithm and canonicalizer
/// is not an identity, and the two digests in this receipt are under DIFFERENT canonicalizers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DigestEnvelopeDto {
    pub algorithm: String,
    pub canonicalizer: String,
    pub value: String,
}

impl From<crate::SourceDigest> for DigestEnvelopeDto {
    fn from(digest: crate::SourceDigest) -> Self {
        Self {
            algorithm: digest.algorithm,
            canonicalizer: digest.canonicalizer,
            value: digest.value,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvaluationAttemptStateDto {
    Requesting,
    ResponseRetained,
    ResponseInvalid,
    Interrupted,
    Unconfirmed,
}

impl From<EvaluationAttemptState> for EvaluationAttemptStateDto {
    fn from(state: EvaluationAttemptState) -> Self {
        match state {
            EvaluationAttemptState::Requesting => Self::Requesting,
            EvaluationAttemptState::ResponseRetained => Self::ResponseRetained,
            EvaluationAttemptState::ResponseInvalid => Self::ResponseInvalid,
            EvaluationAttemptState::Interrupted => Self::Interrupted,
            EvaluationAttemptState::Unconfirmed => Self::Unconfirmed,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationAttemptDto {
    pub attempt_id: uuid::Uuid,
    pub mission_id: uuid::Uuid,
    pub manifest_digest: DigestEnvelopeDto,
    pub state: EvaluationAttemptStateDto,
    pub accepted_unclosed: bool,
    pub evaluator_resident_id: uuid::Uuid,
    pub evaluator_configuration_id: uuid::Uuid,
    pub requested_at_ms: u64,
    pub packet_digest: DigestEnvelopeDto,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub response_digest: Option<DigestEnvelopeDto>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub parser_profile: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub invalid_cause: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub judgment: Option<EvaluationAttemptJudgmentDto>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub evaluation_digest: Option<DigestEnvelopeDto>,
}

impl From<EvaluationAttempt> for EvaluationAttemptDto {
    fn from(attempt: EvaluationAttempt) -> Self {
        Self {
            attempt_id: attempt.attempt_id,
            mission_id: attempt.mission_id,
            manifest_digest: attempt.manifest_digest.into(),
            state: attempt.state.into(),
            accepted_unclosed: attempt.accepted_unclosed,
            evaluator_resident_id: attempt.evaluator_resident_id,
            evaluator_configuration_id: attempt.evaluator_configuration_id,
            requested_at_ms: attempt.requested_at_ms,
            packet_digest: attempt.packet_digest.into(),
            response_digest: attempt.response_digest.map(Into::into),
            parser_profile: attempt.parser_profile,
            invalid_cause: attempt.invalid_cause,
            judgment: attempt.judgment.map(Into::into),
            evaluation_digest: attempt.evaluation_digest.map(Into::into),
        }
    }
}

/// Fixture only. `duplicateRisk` is always true: the predecessor's delivery is unknown, so the
/// earlier call may have run and this one may repeat its work, disclosure and cost.
#[cfg(feature = "synthetic-evaluation-trial")]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationSuccessorDto {
    pub request_key: String,
    pub predecessor_attempt_id: uuid::Uuid,
    pub predecessor_request_key: String,
    pub predecessor_acceptance_digest: String,
    pub changed: Vec<String>,
    pub duplicate_risk: bool,
}

#[cfg(feature = "synthetic-evaluation-trial")]
impl From<crate::candidate_evaluation_request::EvaluationSuccessor> for EvaluationSuccessorDto {
    fn from(value: crate::candidate_evaluation_request::EvaluationSuccessor) -> Self {
        Self {
            request_key: value.request_key,
            predecessor_attempt_id: value.predecessor_attempt_id,
            predecessor_request_key: value.predecessor_request_key,
            predecessor_acceptance_digest: value.predecessor_acceptance_digest,
            changed: value.changed,
            duplicate_risk: true,
        }
    }
}

#[cfg(feature = "synthetic-evaluation-trial")]
impl EvaluationSuccessorDto {
    fn answers(&self, predecessor: uuid::Uuid, acceptance: &str) -> bool {
        let hex = |value: &str| {
            value.len() == 64 && data_encoding::HEXLOWER.decode(value.as_bytes()).is_ok()
        };
        self.predecessor_attempt_id == predecessor
            && self.predecessor_acceptance_digest == acceptance
            && self.duplicate_risk
            && hex(&self.request_key)
            && hex(&self.predecessor_request_key)
            && self.request_key != self.predecessor_request_key
            && (1..=6).contains(&self.changed.len())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationAttemptSummaryDto {
    pub attempt_id: uuid::Uuid,
    pub state: EvaluationAttemptStateDto,
    pub accepted_unclosed: bool,
    pub evaluator_resident_id: uuid::Uuid,
    pub requested_at_ms: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub evaluation_digest: Option<DigestEnvelopeDto>,
}

impl From<EvaluationAttempt> for EvaluationAttemptSummaryDto {
    fn from(attempt: EvaluationAttempt) -> Self {
        Self {
            attempt_id: attempt.attempt_id,
            state: attempt.state.into(),
            accepted_unclosed: attempt.accepted_unclosed,
            evaluator_resident_id: attempt.evaluator_resident_id,
            requested_at_ms: attempt.requested_at_ms,
            evaluation_digest: attempt.evaluation_digest.map(Into::into),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationAttemptJudgmentDto {
    pub criteria: Vec<EvaluationCriterionDto>,
    pub overall_verdict: EvaluationVerdictDto,
    pub findings: Vec<EvaluationFindingDto>,
    pub conflicts: EvaluationConflictsDto,
    pub rationale: String,
}

impl From<result_profile::Judgment> for EvaluationAttemptJudgmentDto {
    fn from(judgment: result_profile::Judgment) -> Self {
        Self {
            criteria: judgment
                .criteria
                .into_iter()
                .map(|criterion| EvaluationCriterionDto {
                    id: criterion.id,
                    verdict: criterion.verdict.into(),
                })
                .collect(),
            overall_verdict: judgment.overall_verdict.into(),
            findings: judgment
                .findings
                .into_iter()
                .map(|finding| EvaluationFindingDto {
                    criterion: finding.criterion,
                    severity: match finding.severity {
                        result_profile::FindingSeverity::Blocking => {
                            EvaluationFindingSeverityDto::Blocking
                        }
                        result_profile::FindingSeverity::Concern => {
                            EvaluationFindingSeverityDto::Concern
                        }
                        result_profile::FindingSeverity::Note => EvaluationFindingSeverityDto::Note,
                    },
                    summary: finding.summary,
                    evidence: finding.evidence,
                })
                .collect(),
            conflicts: match judgment.conflicts {
                result_profile::Conflicts::None => EvaluationConflictsDto::None {},
                result_profile::Conflicts::Declared(text) => {
                    EvaluationConflictsDto::Declared { text }
                }
            },
            rationale: judgment.rationale,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationCriterionDto {
    pub id: String,
    pub verdict: EvaluationVerdictDto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvaluationVerdictDto {
    Meets,
    RevisionRequested,
    DoesNotMeet,
    Uncertain,
}

impl From<result_profile::Verdict> for EvaluationVerdictDto {
    fn from(verdict: result_profile::Verdict) -> Self {
        match verdict {
            result_profile::Verdict::Meets => Self::Meets,
            result_profile::Verdict::RevisionRequested => Self::RevisionRequested,
            result_profile::Verdict::DoesNotMeet => Self::DoesNotMeet,
            result_profile::Verdict::Uncertain => Self::Uncertain,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationFindingDto {
    pub criterion: String,
    pub severity: EvaluationFindingSeverityDto,
    pub summary: String,
    pub evidence: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvaluationFindingSeverityDto {
    Blocking,
    Concern,
    Note,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
pub enum EvaluationConflictsDto {
    None {},
    Declared { text: String },
}

/// Verified metadata for one prepared candidate, whether returned on preparation or recalled.
///
/// Nine fields and nothing else: no bytes, no status, no evaluation or publication flag, no authority
/// and no generated support. These fields say nothing about whether anything later evaluated or
/// published the candidate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreparedOutcomeCandidateDto {
    pub mission_id: uuid::Uuid,
    pub appendix_request: AppendixRequestDto,
    pub appendix_mode: AppendixModeDto,
    pub manifest_id: uuid::Uuid,
    pub manifest_digest: DigestEnvelopeDto,
    pub candidate_artifact_digest: DigestEnvelopeDto,
    pub candidate_content_digest: DigestEnvelopeDto,
    pub candidate_content_bytes: u64,
    pub media_type: String,
}

impl From<OutcomeCandidateSummary> for PreparedOutcomeCandidateDto {
    fn from(summary: OutcomeCandidateSummary) -> Self {
        let envelope = |algorithm, canonicalizer, value| DigestEnvelopeDto {
            algorithm,
            canonicalizer,
            value,
        };
        let manifest = summary.manifest_digest;
        let record = summary.candidate_artifact_digest;
        let content = summary.candidate_content_digest;
        Self {
            mission_id: summary.mission_id,
            appendix_request: AppendixRequestDto::from_owner(summary.appendix_request),
            appendix_mode: AppendixModeDto::from_owner(summary.appendix_mode),
            manifest_id: summary.manifest_id,
            manifest_digest: envelope(manifest.algorithm, manifest.canonicalizer, manifest.value),
            candidate_artifact_digest: envelope(
                record.algorithm,
                record.canonicalizer,
                record.value,
            ),
            candidate_content_digest: envelope(
                content.algorithm,
                content.canonicalizer,
                content.value,
            ),
            candidate_content_bytes: summary.candidate_content_bytes,
            media_type: summary.media_type,
        }
    }
}

/// Local evidence metadata. The owner supplies each identity from one authenticated snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewPreviewDto {
    pub mission_id: uuid::Uuid,
    pub manifest_id: uuid::Uuid,
    pub manifest_digest: DigestEnvelopeDto,
    pub candidate_artifact_digest: crate::ArtifactDigest,
    pub candidate_content_digest: crate::ArtifactDigest,
    pub candidate_content_bytes: u64,
    pub author_resident_id: uuid::Uuid,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub prospective_reviewer_id: Option<uuid::Uuid>,
    pub reviewers: Vec<ReviewPreviewReviewerDto>,
    pub evidence: Vec<ReviewPreviewSourceDto>,
    pub evidence_digest: DigestEnvelopeDto,
    pub rubric: ReviewPreviewRubricDto,
    pub authority: ReviewAuthorityDto,
    pub eligibility: ReviewEligibilityDto,
    pub remote_packet: RemotePacketDto,
    pub request_history: ReviewRequestHistoryDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewPreviewReviewerDto {
    pub resident_id: uuid::Uuid,
    pub name: String,
    pub admitted_configuration_id: uuid::Uuid,
    pub current_configuration_id: uuid::Uuid,
    pub gaps: Vec<ReviewerGapDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewerGapDto {
    ResidentNotActive,
    ConfigurationCleared,
    ConfigurationChanged,
    MissingArtifactEvaluate,
    ActivationSuperseded,
    ActivationInactive,
}

impl From<crate::CurrentEvaluatorGap> for ReviewerGapDto {
    fn from(gap: crate::CurrentEvaluatorGap) -> Self {
        use crate::CurrentEvaluatorGap as G;
        match gap {
            G::ResidentNotActive => Self::ResidentNotActive,
            G::ConfigurationCleared => Self::ConfigurationCleared,
            G::ConfigurationChanged => Self::ConfigurationChanged,
            G::MissingArtifactEvaluate => Self::MissingArtifactEvaluate,
            G::ActivationSuperseded => Self::ActivationSuperseded,
            G::ActivationInactive => Self::ActivationInactive,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewAuthorityDto {
    Missing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewEligibilityDto {
    NotMeasured,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemotePacketDto {
    Withheld,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewRequestHistoryDto {
    NoneRecordedSendingUnavailable,
    HistoryUnavailableSendingUnavailable,
    HistoryUnavailable,
}

impl From<crate::ReviewRequestHistory> for ReviewRequestHistoryDto {
    fn from(history: crate::ReviewRequestHistory) -> Self {
        match history {
            crate::ReviewRequestHistory::NoneRecordedSendingUnavailable => {
                Self::NoneRecordedSendingUnavailable
            }
            crate::ReviewRequestHistory::HistoryUnavailableSendingUnavailable => {
                Self::HistoryUnavailableSendingUnavailable
            }
            crate::ReviewRequestHistory::HistoryUnavailable => Self::HistoryUnavailable,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewPreviewSourceDto {
    pub kind: ReviewPreviewSourceKindDto,
    pub record_identity: String,
    pub sha256: String,
    pub byte_count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewPreviewSourceKindDto {
    CandidateArtifact,
    CandidateContent,
    Completion,
    Manifest,
    Mission,
    Policy,
}

impl TryFrom<&str> for ReviewPreviewSourceKindDto {
    type Error = LocalTransportError;

    fn try_from(kind: &str) -> Result<Self, Self::Error> {
        match kind {
            "candidate_artifact" => Ok(Self::CandidateArtifact),
            "candidate_content" => Ok(Self::CandidateContent),
            "completion" => Ok(Self::Completion),
            "manifest" => Ok(Self::Manifest),
            "mission" => Ok(Self::Mission),
            "policy" => Ok(Self::Policy),
            _ => Err(review_refusal(LocalErrorCode::ReviewEvidenceUnavailable)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewPreviewRubricDto {
    pub id: String,
    pub version: u32,
    pub digest: DigestEnvelopeDto,
}

impl TryFrom<crate::CandidateReviewPreview> for ReviewPreviewDto {
    type Error = LocalTransportError;

    fn try_from(value: crate::CandidateReviewPreview) -> Result<Self, Self::Error> {
        let envelope = |digest: crate::outcome::SourceDigest| DigestEnvelopeDto {
            algorithm: digest.algorithm,
            canonicalizer: digest.canonicalizer,
            value: digest.value,
        };
        Ok(Self {
            mission_id: value.mission_id,
            manifest_id: value.manifest_id,
            manifest_digest: envelope(value.manifest_digest),
            candidate_artifact_digest: value.candidate_artifact_digest,
            candidate_content_digest: value.candidate_content_digest,
            candidate_content_bytes: value.candidate_content_bytes,
            author_resident_id: value.author_resident_id,
            prospective_reviewer_id: value.prospective_reviewer_id,
            reviewers: value
                .reviewers
                .into_iter()
                .map(|reviewer| ReviewPreviewReviewerDto {
                    resident_id: reviewer.resident_id,
                    name: reviewer.name,
                    admitted_configuration_id: reviewer.admitted_configuration_id,
                    current_configuration_id: reviewer.current_configuration_id,
                    gaps: reviewer.gaps.into_iter().map(Into::into).collect(),
                })
                .collect(),
            evidence: value
                .evidence
                .into_iter()
                .map(|source| {
                    Ok(ReviewPreviewSourceDto {
                        kind: source.kind.try_into()?,
                        record_identity: source.record_identity,
                        sha256: source.sha256,
                        byte_count: source.byte_count,
                    })
                })
                .collect::<Result<_, LocalTransportError>>()?,
            evidence_digest: envelope(value.evidence_digest),
            rubric: ReviewPreviewRubricDto {
                id: value.rubric.id().to_owned(),
                version: value.rubric.version(),
                digest: envelope(value.rubric.digest().clone()),
            },
            authority: ReviewAuthorityDto::Missing,
            eligibility: ReviewEligibilityDto::NotMeasured,
            remote_packet: RemotePacketDto::Withheld,
            request_history: value.request_history.into(),
        })
    }
}

/// One verified Mission page. The continuation is the last displayed digest, and is absent on the
/// final page. No page contains document bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutcomeCandidatePageDto {
    pub candidates: Vec<PreparedOutcomeCandidateDto>,
    pub next_after_manifest_digest: Option<String>,
}

/// Why a preparation failed AFTER `prepare_for_mission` returned.
///
/// A phase marker, not a second owner. Both arms retain the real cause for `Debug` and `source`, and
/// both project to one outward code: once the owner has committed, nothing this transport learns
/// afterwards can say whether the candidate exists.
#[derive(Debug)]
pub enum PostPreparationFault {
    /// One of the two verified re-reads refused. Its own refusal, carried whole -- including an
    /// `Account` refusal, which is NOT definite at this phase even though it is before the commit.
    Read(PublishOrPrepare),
    /// A re-read succeeded and disagreed with what `prepare_for_mission` returned. Not an owner
    /// refusal at all, so it gets its own value rather than borrowing one that never happened.
    Identity {
        field: &'static str,
        expected: String,
        observed: String,
    },
}

/// The owner refusal type the preparation readers answer with, named here so
/// `PostPreparationFault::Read` reads as what it is.
pub type PublishOrPrepare = crate::PrepareRefusal;

/// Why reading one candidate's document failed, WITH the stage it failed at.
///
/// The stage is the fact that decides what the caller may conclude, because the two owner calls are
/// independent: `OutcomeService::manifest` verifies the manifest once (`outcome_store.rs:1078-1086`),
/// and `OutcomeService::candidate` verifies it AGAIN before following its Artifact
/// (`:1089-1101`). They do not share a transaction or a snapshot, and nothing here claims they do.
///
/// So "this Workspace holds no such manifest" is answerable ONLY at the first read. Once a manifest
/// has been held, a later absence -- of the manifest or of the Artifact behind it -- means the store
/// disagreed with itself between two reads, which is not an absence a caller may act on.
#[derive(Debug)]
pub enum CandidateDocumentFault {
    /// The INITIAL manifest read. `Absent` and `CrossWorkspace` here are the only absence this
    /// command reports, and they report it as the SAME answer.
    Manifest(crate::PrepareRefusal),
    /// `candidate()`, including its own repeated manifest verification and the Artifact behind it.
    /// Every non-account refusal here is unavailable, absence-shaped ones included.
    Candidate(crate::PrepareRefusal),
    /// Both reads succeeded and disagreed about the binding between them. Not an owner refusal at
    /// all, so it gets its own value rather than borrowing one that never happened.
    Identity {
        field: &'static str,
        expected: String,
        observed: String,
    },
    /// The verified content bytes are not UTF-8. The write path can only store a rendered `String`,
    /// so reaching this is a corruption signal -- and it must never be silently repaired.
    Content {
        bytes: u64,
        error: std::str::Utf8Error,
    },
}

/// The identity labels this command's binding comparison supplies, and the whole outward vocabulary
/// of `CandidateDocumentFault::Identity`.
///
/// Closed from the start, for the reason C6 learned the hard way: `field` is a public `&'static str`,
/// so the type permits any static text at all, and an outward line must never interpolate what it has
/// not named.
const CANDIDATE_DOCUMENT_FIELD_LABELS: [&str; 3] = [
    "manifestDigest",
    "candidateArtifactDigest",
    "candidateContentBytes",
];

/// The candidate-read fault's NAME, stage first. The stage is part of the name because it is the
/// fact that decides what a caller may conclude.
fn candidate_document_tag(fault: &CandidateDocumentFault) -> String {
    match fault {
        CandidateDocumentFault::Manifest(refusal) => {
            format!("Manifest.{}", prepare_refusal_tag(refusal))
        }
        CandidateDocumentFault::Candidate(refusal) => {
            format!("Candidate.{}", prepare_refusal_tag(refusal))
        }
        CandidateDocumentFault::Identity { field, .. } => {
            match CANDIDATE_DOCUMENT_FIELD_LABELS
                .iter()
                .find(|named| *named == field)
            {
                Some(named) => format!("Identity.{named}"),
                None => "Identity".to_owned(),
            }
        }
        CandidateDocumentFault::Content { .. } => "Content".to_owned(),
    }
}

/// One candidate's stored document, read back through the owner's own verified readers.
///
/// Eight fields and nothing else: no evaluation, no publication, no "current" flag, no summary and no
/// status. The bytes travel as base64 of the EXACT retained content -- never a re-rendered string --
/// because the document's identity is its byte sequence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutcomeCandidateDocumentDto {
    pub mission_id: uuid::Uuid,
    pub manifest_id: uuid::Uuid,
    pub manifest_digest: DigestEnvelopeDto,
    pub candidate_artifact_digest: DigestEnvelopeDto,
    pub candidate_content_digest: DigestEnvelopeDto,
    pub candidate_content_bytes: u64,
    pub media_type: String,
    pub candidate_content_base64: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestEnvelope {
    protocol: u16,
    token: WireSecret,
    command: LocalCommand,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "name", rename_all = "snake_case", deny_unknown_fields)]
enum LocalCommand {
    Status,
    SessionPolicy,
    SetSessionTimeout {
        inactivity_timeout_minutes: u16,
    },
    PlatformSessionMonitorStatus,
    BeginPasswordSetup {
        password: WireSecret,
        confirmation: WireSecret,
    },
    CompleteOperatorSetup {
        recovery_saved: bool,
    },
    AuthenticatePassword {
        password: WireSecret,
        origin: AccessOrigin,
    },
    RecoverWithKey {
        recovery_key: WireSecret,
        new_password: WireSecret,
        confirmation: WireSecret,
        origin: AccessOrigin,
    },
    Lock,
    RecordOperatorActivity,
    StarterOrganization,
    AcceptStarterOrganization {
        proposal_version: u16,
        residents: Vec<StarterResidentDraft>,
    },
    DiscardStarterOrganization {
        proposal_version: u16,
    },
    Residents,
    ActivateResident {
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
    },
    SuspendResident {
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
    },
    ReactivateResident {
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
    },
    RetireResident {
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
    },
    ResidentCapabilityCatalog,
    ResidentConfigurations,
    ConfigureResident {
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
        activation_id: uuid::Uuid,
        capabilities: Vec<BeaconCapability>,
    },
    ClearResidentConfiguration {
        resident_id: uuid::Uuid,
        expected_decision_id: uuid::Uuid,
    },
    Projects,
    SampleProjectStatus,
    InstallSampleProject,
    Project {
        project_id: uuid::Uuid,
    },
    ProjectCharterHistory {
        project_id: uuid::Uuid,
    },
    CreateProject {
        draft: ProjectDraft,
    },
    ReviseProjectCharter {
        project_id: uuid::Uuid,
        expected_current_revision: u32,
        draft: ProjectCharterDraft,
    },
    ProjectPolicy {
        project_id: uuid::Uuid,
    },
    ProjectPolicyHistory {
        project_id: uuid::Uuid,
    },
    MissionPublications {
        mission_id: uuid::Uuid,
    },
    OutcomeDocument {
        mission_id: uuid::Uuid,
        publication_version: Option<u32>,
    },
    PublishProjectPolicy {
        project_id: uuid::Uuid,
        expected_charter_revision: u32,
        expected_policy_revision: Option<u32>,
        draft: ProjectPolicyDraft,
    },
    CurrentProjectRepository {
        project_id: uuid::Uuid,
    },
    ProjectRepositoryHistory {
        project_id: uuid::Uuid,
    },
    BindProjectRepository {
        project_id: uuid::Uuid,
        expected_charter_revision: u32,
        expected_prior_repository_revision: Option<u32>,
        draft: RepositoryDraft,
    },
    PreflightProjectChecks {
        project_id: uuid::Uuid,
    },
    RecentReceipts {
        window: u32,
    },
    Teams {
        project_id: uuid::Uuid,
    },
    Team {
        team_id: uuid::Uuid,
    },
    FormTeam {
        draft: TeamDraft,
    },
    Missions {
        project_id: uuid::Uuid,
    },
    Mission {
        mission_id: uuid::Uuid,
    },
    MissionLeadRequirements {
        mission_id: uuid::Uuid,
    },
    InspectMissionLeadEvidence {
        mission_id: uuid::Uuid,
        resident_id: uuid::Uuid,
        source_mission_id: uuid::Uuid,
    },
    MissionCompletion {
        mission_id: uuid::Uuid,
    },
    /// Derive the whole intended record and its reviewed-intent token. Writes nothing.
    PreviewMissionCompletion {
        request: crate::CompletionIntentRequest,
    },
    /// Record the reviewed completion. The token is what the Operator reviewed, not a fresh one.
    RecordMissionCompletion {
        request: crate::CompletionIntentRequest,
        reviewed_intent_sha256: String,
    },
    /// The token of the completion visible for this Mission in one snapshot, or null.
    GetMissionCompletionIntent {
        mission_id: uuid::Uuid,
    },
    /// Record one Mission impact classification. The Operator's five keys, and nothing derived.
    ClassifyMissionImpact {
        request: crate::ClassificationIntentRequest,
    },
    /// One bounded snapshot of a Mission's classification state: cursor, published Policy, latest.
    GetMissionClassification {
        mission_id: uuid::Uuid,
    },
    /// Prepare one Outcome candidate from a Mission's recorded completion and evidence. A mutating
    /// owner action; it does not evaluate and does not publish.
    PrepareOutcomeCandidate {
        mission_id: uuid::Uuid,
        appendix_request: AppendixRequestDto,
    },
    /// Read one prepared candidate's stored document. READ-ONLY: it writes nothing, prepares nothing
    /// and evaluates nothing. Keyed by the manifest digest the caller already holds.
    ReadOutcomeCandidateDocument {
        manifest_digest: String,
    },
    ReviewPreview {
        mission_id: uuid::Uuid,
        manifest_digest: String,
        reviewer_id: Option<uuid::Uuid>,
    },
    #[serde(rename_all = "camelCase")]
    PrepareCandidateEvaluation {
        manifest_digest: String,
        evaluator_resident_id: uuid::Uuid,
        evaluator_configuration_id: uuid::Uuid,
    },
    #[serde(rename_all = "camelCase")]
    RequestCandidateEvaluation {
        manifest_digest: String,
        evaluator_resident_id: uuid::Uuid,
        evaluator_configuration_id: uuid::Uuid,
        request_key: String,
    },
    #[serde(rename_all = "camelCase")]
    ReadCandidateEvaluation {
        attempt_id: uuid::Uuid,
    },
    #[cfg(feature = "synthetic-evaluation-trial")]
    #[serde(rename_all = "camelCase")]
    InspectCandidateEvaluationLoss {
        attempt_id: uuid::Uuid,
    },
    #[cfg(feature = "synthetic-evaluation-trial")]
    #[serde(rename_all = "camelCase")]
    CloseCandidateEvaluationLoss {
        attempt_id: uuid::Uuid,
        observed_loss_digest: String,
        reason: String,
        confirmed: bool,
    },
    #[serde(rename_all = "camelCase")]
    ListCandidateEvaluations {
        manifest_digest: String,
    },
    /// Fixture only: a separately granted successor of one exact accepted predecessor.
    #[cfg(feature = "synthetic-evaluation-trial")]
    #[serde(rename_all = "camelCase")]
    PrepareSuccessorCandidateEvaluation {
        predecessor_attempt_id: uuid::Uuid,
        predecessor_acceptance_digest: String,
        manifest_digest: String,
        evaluator_resident_id: uuid::Uuid,
        evaluator_configuration_id: uuid::Uuid,
    },
    #[cfg(feature = "synthetic-evaluation-trial")]
    #[serde(rename_all = "camelCase")]
    RequestSuccessorCandidateEvaluation {
        predecessor_attempt_id: uuid::Uuid,
        predecessor_acceptance_digest: String,
        manifest_digest: String,
        evaluator_resident_id: uuid::Uuid,
        evaluator_configuration_id: uuid::Uuid,
        request_key: String,
        duplicate_risk_confirmed: bool,
    },
    /// Verified metadata only, for one Mission in the authenticated Workspace.
    ListOutcomeCandidates {
        mission_id: uuid::Uuid,
        after_manifest_digest: Option<String>,
    },
    AdmitMission {
        draft: MissionDraft,
    },
    DiscoverLocalModels,
    LiveDataEncryptionStatus,
    InspectLocalModel {
        model_name: String,
        expected_digest: String,
    },
    ActivateLocalModel {
        review: crate::LocalModelActivationReview,
        approved_features: Vec<crate::ProviderFeature>,
    },
    LocalModelActivations,
    DeactivateLocalModel {
        expected_activation_id: uuid::Uuid,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ResponseEnvelope {
    protocol: u16,
    result: Option<LocalResult>,
    error: Option<WireError>,
}

impl ResponseEnvelope {
    fn encode(&self) -> Result<Zeroizing<Vec<u8>>, serde_json::Error> {
        let bytes = Zeroizing::new(serde_json::to_vec(self)?);
        let max = match self.result {
            Some(LocalResult::MissionLeadRequirements { .. }) => MAX_MISSION_LEAD_RESPONSE_BYTES,
            Some(LocalResult::InspectMissionLeadEvidence { .. }) => MAX_MESSAGE_BYTES,
            Some(LocalResult::RequestCandidateEvaluation { .. })
            | Some(LocalResult::ReadCandidateEvaluation { .. }) => {
                MAX_EVALUATION_ATTEMPT_RESPONSE_BYTES
            }
            #[cfg(feature = "synthetic-evaluation-trial")]
            Some(LocalResult::RequestSuccessorCandidateEvaluation { .. }) => {
                MAX_EVALUATION_ATTEMPT_RESPONSE_BYTES
            }
            #[cfg(feature = "synthetic-evaluation-trial")]
            Some(LocalResult::PrepareSuccessorCandidateEvaluation { .. }) => MAX_MESSAGE_BYTES,
            Some(LocalResult::ReviewPreview { .. })
            | Some(LocalResult::PrepareCandidateEvaluation { .. })
            | Some(LocalResult::ListCandidateEvaluations { .. }) => MAX_MESSAGE_BYTES,
            _ => return Ok(bytes),
        };
        if bytes.len() as u64 > max {
            // Refuse the complete projection; a partial attempt or list is not recoverable.
            let code = match self.result {
                Some(LocalResult::MissionLeadRequirements { .. })
                | Some(LocalResult::InspectMissionLeadEvidence { .. }) => {
                    LocalErrorCode::MissionUnavailable
                }
                _ => LocalErrorCode::ReviewEvidenceUnavailable,
            };
            let refusal = response_from_transport_error(LocalTransportError::Remote {
                code,
                retry_after_ms: None,
            });
            return serde_json::to_vec(&refusal).map(Zeroizing::new);
        }
        Ok(bytes)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum LocalResult {
    SessionStatus {
        status: OperatorSessionStatus,
    },
    SessionPolicy {
        policy: OperatorSessionPolicy,
    },
    PlatformSessionMonitorStatus {
        status: PlatformSessionMonitorStatus,
    },
    RecoveryKey {
        recovery_key: WireSecret,
    },
    StarterOrganization {
        organization: StarterOrganizationView,
    },
    Residents {
        residents: Vec<ResidentAgentView>,
    },
    Resident {
        resident: ResidentAgentView,
    },
    ResidentCapabilityCatalog {
        capabilities: Vec<BeaconCapabilityDescriptor>,
    },
    ResidentConfigurations {
        configurations: Vec<ResidentConfiguration>,
    },
    ResidentConfiguration {
        configuration: ResidentConfiguration,
    },
    Projects {
        projects: Vec<ProjectSummary>,
    },
    SampleProjectStatus {
        status: SampleProjectStatus,
    },
    SampleProjectInstallResult {
        result: SampleProjectInstallResult,
    },
    Project {
        project: ProjectView,
    },
    ProjectCharterHistory {
        charters: Vec<ProjectCharter>,
    },
    ProjectPolicy {
        policy: Option<ProjectPolicy>,
    },
    ProjectPolicyHistory {
        policies: Vec<ProjectPolicy>,
    },
    MissionPublications {
        publications: Vec<PublicationSummary>,
    },
    OutcomeDocument {
        document: ExportedOutcome,
    },
    ProjectRepository {
        repository: Option<ProjectRepository>,
    },
    ProjectRepositoryHistory {
        repositories: Vec<ProjectRepository>,
    },
    PreflightReceipt {
        receipt: PreflightReceipt,
    },
    RecentReceipts {
        page: crate::RecentReceiptPage,
    },
    Teams {
        teams: Vec<TeamView>,
    },
    Team {
        team: TeamView,
    },
    Missions {
        missions: Vec<MissionView>,
    },
    MissionLeadRequirements {
        requirements: MissionLeadRequirementsDto,
    },
    InspectMissionLeadEvidence {
        evidence: crate::MissionLeadEvidence,
    },
    MissionCompletion {
        completion: Option<crate::CompletionView>,
    },
    MissionCompletionPreview {
        preview: crate::CompletionPreview,
    },
    MissionCompletionAcknowledgement {
        intent: crate::ReviewedIntent,
    },
    MissionCompletionIntent {
        intent: Option<crate::ReviewedIntent>,
    },
    MissionClassification {
        classification: crate::ClassificationView,
    },
    MissionClassificationObservation {
        observation: crate::ClassificationObservation,
    },
    PreparedOutcomeCandidate {
        candidate: PreparedOutcomeCandidateDto,
    },
    OutcomeCandidateDocument {
        document: OutcomeCandidateDocumentDto,
    },
    ReviewPreview {
        preview: ReviewPreviewDto,
    },
    #[serde(rename_all = "camelCase")]
    PrepareCandidateEvaluation {
        request_key: String,
    },
    RequestCandidateEvaluation {
        attempt: EvaluationAttemptDto,
    },
    ReadCandidateEvaluation {
        attempt: EvaluationAttemptDto,
    },
    #[cfg(feature = "synthetic-evaluation-trial")]
    InspectCandidateEvaluationLoss {
        loss: crate::candidate_evaluation_request::EvaluationLossView,
    },
    #[cfg(feature = "synthetic-evaluation-trial")]
    CloseCandidateEvaluationLoss {
        loss: crate::candidate_evaluation_request::EvaluationLossView,
    },
    ListCandidateEvaluations {
        attempts: Vec<EvaluationAttemptSummaryDto>,
    },
    #[cfg(feature = "synthetic-evaluation-trial")]
    PrepareSuccessorCandidateEvaluation {
        successor: EvaluationSuccessorDto,
    },
    #[cfg(feature = "synthetic-evaluation-trial")]
    RequestSuccessorCandidateEvaluation {
        attempt: EvaluationAttemptDto,
        successor: EvaluationSuccessorDto,
    },
    OutcomeCandidates {
        page: OutcomeCandidatePageDto,
    },
    Mission {
        mission: MissionView,
    },
    LocalModelDiscovery {
        report: crate::LocalModelDiscoveryReport,
    },
    LiveDataEncryption {
        report: LiveDataEncryptionReport,
    },
    LocalModelActivationReview {
        review: crate::LocalModelActivationReview,
    },
    LocalModelActivation {
        activation: crate::LocalModelActivation,
    },
    LocalModelActivations {
        activations: Vec<crate::LocalModelActivation>,
    },
    Empty,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct WireError {
    code: LocalErrorCode,
    retry_after_ms: Option<u64>,
}

pub struct LocalSupervisorServer {
    listener: UnixListener,
    socket_path: PathBuf,
    _lock_file: File,
    token: LocalAuthToken,
    accounts: Arc<OperatorAccountService>,
    starter_organization: StarterOrganizationService,
    resident_lifecycle: ResidentLifecycleService,
    resident_configuration: ResidentConfigurationService,
    projects: ProjectService,
    sample_projects: SampleProjectService,
    project_policies: ProjectPolicyService,
    project_repositories: ProjectRepositoryService,
    check_preflights: CheckPreflightService,
    recent_receipts: crate::RecentReceiptService,
    teams: TeamService,
    missions: MissionService,
    mission_completions: crate::MissionCompletionReadService,
    completion_commands: crate::MissionCompletionCommandService,
    impact_classifications: crate::MissionImpactCommandService,
    candidate_evaluations: crate::CandidateEvaluationService,
    synthetic_review_store: Option<Arc<SyntheticReviewStore>>,
    outcomes: OutcomeService,
    resource_discovery: ResourceDiscoveryService,
    disk_encryption: DiskEncryptionService,
    local_model_activation: crate::LocalModelActivationService,
    platform_monitor: PlatformSessionMonitor,
}

impl LocalSupervisorServer {
    pub fn bind(config: LocalServerConfig) -> Result<Self, LocalTransportError> {
        Self::bind_with_evaluation_store(config, None)
    }

    #[cfg(feature = "synthetic-evaluation-trial")]
    pub(crate) fn bind_synthetic_trial(
        config: LocalServerConfig,
        store: Arc<SyntheticReviewStore>,
    ) -> Result<Self, LocalTransportError> {
        if config.store_path != store.path() {
            return Err(LocalTransportError::Protocol);
        }
        store.verify_inode()?;
        Self::bind_with_evaluation_store(config, Some(store))
    }

    fn bind_with_evaluation_store(
        config: LocalServerConfig,
        synthetic_review_store: Option<Arc<SyntheticReviewStore>>,
    ) -> Result<Self, LocalTransportError> {
        verify_private_parent(&config.socket_path)?;
        initialize_local_auth_token(&config.auth_token_path)?;
        let lock_file = acquire_supervisor_lock(&config.lock_path)?;
        if config.socket_path.exists() {
            let metadata = fs::symlink_metadata(&config.socket_path)?;
            if !metadata.file_type().is_socket() {
                return Err(LocalTransportError::Protocol);
            }
            fs::remove_file(&config.socket_path)?;
        }
        let startup = StartupConfig {
            store_path: config.store_path.clone(),
            initial_workspace_name: config.initial_workspace_name,
        };
        let report = match &synthetic_review_store {
            #[cfg(feature = "synthetic-evaluation-trial")]
            Some(store) => Supervisor::bootstrap_synthetic_trial(startup, store),
            _ => Supervisor::bootstrap(startup),
        }?;
        let accounts = Arc::new(match &synthetic_review_store {
            #[cfg(feature = "synthetic-evaluation-trial")]
            Some(store) => OperatorAccountService::open_synthetic_trial(store),
            _ => OperatorAccountService::open(&config.store_path),
        }?);
        let starter_organization =
            StarterOrganizationService::new(Arc::clone(&accounts), report.workspace.id);
        let resident_lifecycle =
            ResidentLifecycleService::new(Arc::clone(&accounts), report.workspace.id);
        let resident_configuration =
            ResidentConfigurationService::new(Arc::clone(&accounts), report.workspace.id);
        let projects = ProjectService::new(Arc::clone(&accounts), report.workspace.id);
        let sample_projects = SampleProjectService::new(
            Arc::clone(&accounts),
            report.workspace.id,
            &config.store_path,
        )?;
        let project_policies =
            ProjectPolicyService::new(Arc::clone(&accounts), report.workspace.id);
        let project_repositories =
            ProjectRepositoryService::new(Arc::clone(&accounts), report.workspace.id);
        let check_preflights =
            CheckPreflightService::new(Arc::clone(&accounts), report.workspace.id);
        let recent_receipts =
            crate::RecentReceiptService::new(Arc::clone(&accounts), report.workspace.id);
        let teams = TeamService::new(Arc::clone(&accounts), report.workspace.id);
        let missions = MissionService::new(Arc::clone(&accounts), report.workspace.id);
        let mission_completions =
            crate::MissionCompletionReadService::new(Arc::clone(&accounts), report.workspace.id);
        let completion_commands =
            crate::MissionCompletionCommandService::new(Arc::clone(&accounts), report.workspace.id);
        let impact_classifications =
            crate::MissionImpactCommandService::new(Arc::clone(&accounts), report.workspace.id);
        let candidate_evaluations =
            crate::CandidateEvaluationService::new(Arc::clone(&accounts), report.workspace.id);
        let outcomes = OutcomeService::new(Arc::clone(&accounts), report.workspace.id);
        let resource_discovery =
            ResourceDiscoveryService::new(Arc::clone(&accounts), config.local_model_endpoint);
        let disk_encryption =
            DiskEncryptionService::new(Arc::clone(&accounts), config.store_path.clone());
        let local_model_activation = crate::LocalModelActivationService::new(
            Arc::clone(&accounts),
            report.workspace.id,
            config.local_model_endpoint,
        );
        let token = load_local_auth_token(&config.auth_token_path)?;
        let listener = UnixListener::bind(&config.socket_path)?;
        fs::set_permissions(&config.socket_path, fs::Permissions::from_mode(0o600))?;
        let metadata = fs::symlink_metadata(&config.socket_path)?;
        if !metadata.file_type().is_socket() || metadata.permissions().mode() & 0o077 != 0 {
            return Err(LocalTransportError::InsecurePermissions);
        }
        Ok(Self {
            listener,
            socket_path: config.socket_path,
            _lock_file: lock_file,
            token,
            accounts,
            starter_organization,
            resident_lifecycle,
            resident_configuration,
            projects,
            sample_projects,
            project_policies,
            project_repositories,
            check_preflights,
            recent_receipts,
            teams,
            missions,
            mission_completions,
            completion_commands,
            impact_classifications,
            candidate_evaluations,
            synthetic_review_store,
            outcomes,
            resource_discovery,
            disk_encryption,
            local_model_activation,
            platform_monitor: PlatformSessionMonitor::new(),
        })
    }

    pub fn serve(self) -> Result<(), LocalTransportError> {
        self.platform_monitor.start(Arc::clone(&self.accounts));
        loop {
            let (stream, _) = self.listener.accept()?;
            self.handle_connection(stream);
        }
    }

    pub fn serve_until(self, running: Arc<AtomicBool>) -> Result<(), LocalTransportError> {
        self.listener.set_nonblocking(true)?;
        while running.load(Ordering::Acquire) {
            match self.listener.accept() {
                Ok((stream, _)) => self.handle_connection(stream),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }

    fn handle_connection(&self, mut stream: UnixStream) {
        let response = configure_stream_deadlines(&stream, SERVER_REQUEST_TIMEOUT)
            .and_then(|()| self.read_request(&mut stream))
            .and_then(|request| self.dispatch(request))
            .unwrap_or_else(response_from_transport_error);
        if let Ok(serialized) = response.encode() {
            let _ = stream.write_all(&serialized);
        }
    }

    /// Read one request, refusing by SIZE before anything else and by FAMILY before anything but the
    /// parse.
    ///
    /// The command name lives inside the JSON (`RequestEnvelope` is parsed as a whole), so the size
    /// decision cannot be made per command before reading. The order below is what keeps every old
    /// command's behaviour identical anyway:
    ///
    /// 1. over the completion ceiling -> `Protocol`, before any parse, as today;
    /// 2. parse ONCE; a parse failure on a body over the OLD ceiling is `Protocol` -- that body
    ///    could not be read at all before, so its refusal must not become `Json`; an old-size parse
    ///    failure stays `Json`;
    /// 3. a successfully parsed NON-completion command over the old ceiling -> `Protocol`, BEFORE
    ///    the protocol-version and token checks, which is exactly where it was refused before;
    /// 4. then the original checks, unchanged.
    ///
    /// Disclosed consequence (`C4-transport-decision.md` 2, 4): an oversized valid old body now
    /// costs one parse, and an unauthenticated peer can make this read up to
    /// `MAX_COMPLETION_REQUEST_BYTES + 1` bytes and parse up to `MAX_COMPLETION_REQUEST_BYTES` of
    /// them before the token check, where the old ceiling was 65,537/65,536. Kevin gates that before
    /// publication.
    fn read_request(&self, stream: &mut UnixStream) -> Result<LocalCommand, LocalTransportError> {
        let mut bytes = Zeroizing::new(Vec::new());
        stream
            .take(MAX_COMPLETION_REQUEST_BYTES + 1)
            .read_to_end(&mut bytes)?;
        let received = bytes.len() as u64;
        if received > MAX_COMPLETION_REQUEST_BYTES {
            return Err(LocalTransportError::Protocol);
        }
        let request: RequestEnvelope = match serde_json::from_slice(&bytes) {
            Ok(request) => request,
            Err(_) if received > MAX_MESSAGE_BYTES => {
                return Err(LocalTransportError::Protocol);
            }
            Err(error) => return Err(LocalTransportError::Json(error)),
        };
        if received > MAX_MESSAGE_BYTES && !accepts_completion_sized_request(&request.command) {
            return Err(LocalTransportError::Protocol);
        }
        if request.protocol != PROTOCOL_VERSION {
            return Err(LocalTransportError::Protocol);
        }
        if !self.token.matches_encoded(request.token.expose()) {
            return Err(LocalTransportError::Remote {
                code: LocalErrorCode::UnauthorizedClient,
                retry_after_ms: None,
            });
        }
        Ok(request.command)
    }

    /// Read one prepared candidate's document through the owner's two verified readers.
    ///
    /// READ-ONLY, and literally so: neither `prepare_for_mission` nor `prepare_outcome_candidate` is
    /// called here, not even through a shared helper. A write command used as a lookup would make
    /// "show me what was prepared" capable of preparing.
    ///
    /// The two owner calls authenticate and verify INDEPENDENTLY -- `candidate` repeats the manifest
    /// verification internally (`outcome_store.rs:1089-1101`) -- so there is no shared transaction to
    /// claim. What makes the pair coherent is not a snapshot but immutable content addressing plus one
    /// explicit comparison: the record this manifest binds is identified by a digest, and a digest
    /// names the same bytes in both reads or the comparison fails.
    ///
    /// Every field comes from the verified records. Nothing comes from the request except the digest
    /// that selects them, and on any failure the answer is a refusal rather than a partial document.
    fn read_outcome_candidate_document(
        &self,
        manifest_digest: &str,
    ) -> Result<OutcomeCandidateDocumentDto, LocalTransportError> {
        let fault =
            |fault: CandidateDocumentFault| LocalTransportError::OutcomeCandidateDocument(fault);
        // STAGE 1. The only stage at which "this Workspace holds no such manifest" is answerable.
        let stored = self
            .outcomes
            .manifest(manifest_digest)
            .map_err(|refusal| fault(CandidateDocumentFault::Manifest(refusal)))?;
        // STAGE 2. A separate authenticated read, with its own repeated manifest verification. `?` is
        // deliberately not shared with stage 1: the same refusal means different things here.
        let record = self
            .outcomes
            .candidate(manifest_digest)
            .map_err(|refusal| fault(CandidateDocumentFault::Candidate(refusal)))?;

        let mismatch = |field: &'static str, expected: String, observed: String| {
            fault(CandidateDocumentFault::Identity {
                field,
                expected,
                observed,
            })
        };
        // The manifest answered for the digest that was asked for.
        if stored.digest().value != manifest_digest {
            return Err(mismatch(
                "manifestDigest",
                manifest_digest.to_owned(),
                stored.digest().value.clone(),
            ));
        }
        // And the record returned is the one THIS manifest binds. Immutable content addressing makes
        // this comparison sufficient; it is not a substitute for a transaction, it is a different
        // guarantee.
        if record.digest().value != stored.candidate_artifact_digest() {
            return Err(mismatch(
                "candidateArtifactDigest",
                stored.candidate_artifact_digest().to_owned(),
                record.digest().value.clone(),
            ));
        }

        let payload = record.payload();
        let content = record.content();
        // The declared count and the bytes actually returned. The owner proves the stored blob's
        // length against its record; this compares what crossed into this function.
        let observed_bytes = u64::try_from(content.len()).unwrap_or(u64::MAX);
        if payload.content_bytes != observed_bytes {
            return Err(mismatch(
                "candidateContentBytes",
                payload.content_bytes.to_string(),
                observed_bytes.to_string(),
            ));
        }
        // DEFENSIVE, and named as defensive rather than as the only proof. The owner already decodes
        // this content: `candidate_proves_manifest` calls `std::str::from_utf8` and returns false when
        // it fails (`outcome_store.rs:529-537`), and `verified_manifest_within` calls that as part of
        // accounting the manifest against its candidate -- so content that is not UTF-8 makes the
        // FIRST read refuse, before this line is ever reached. An earlier version of this comment said
        // no reader proves UTF-8, which was false.
        //
        // The check stays because this transport must not depend on a proof it does not perform for a
        // guarantee it states in its own DTO, and because the two could drift apart. It is never a
        // repair: a replacement character would be a byte this transport invented.
        if let Err(error) = std::str::from_utf8(content) {
            return Err(fault(CandidateDocumentFault::Content {
                bytes: observed_bytes,
                error,
            }));
        }

        let envelope = |algorithm: &str, canonicalizer: &str, value: &str| DigestEnvelopeDto {
            algorithm: algorithm.to_owned(),
            canonicalizer: canonicalizer.to_owned(),
            value: value.to_owned(),
        };
        Ok(OutcomeCandidateDocumentDto {
            mission_id: stored.manifest().mission_id,
            manifest_id: stored.manifest_id(),
            manifest_digest: envelope(
                &stored.digest().algorithm,
                &stored.digest().canonicalizer,
                &stored.digest().value,
            ),
            // The RECORD's identity, under the record canonicalizer.
            candidate_artifact_digest: envelope(
                &record.digest().algorithm,
                &record.digest().canonicalizer,
                &record.digest().value,
            ),
            // And the CONTENT's digest, under the raw canonicalizer. Two envelopes over two different
            // things; confusing them would make a caller verify the wrong bytes.
            candidate_content_digest: envelope(
                &payload.content_digest.algorithm,
                &payload.content_digest.canonicalizer,
                &payload.content_digest.value,
            ),
            candidate_content_bytes: payload.content_bytes,
            media_type: payload.media_type.clone(),
            // base64 of the ORIGINAL byte slice -- not of the decoded string, and with no
            // normalisation, newline translation or BOM handling of any kind.
            candidate_content_base64: data_encoding::BASE64.encode(content),
        })
    }

    /// Prepare one candidate, then PROVE the receipt against the owner's own verified readers.
    ///
    /// `prepare_for_mission` is called exactly ONCE, with the values the caller supplied. Its three
    /// identities are then re-read through `manifest` and `candidate`, and every field of the receipt
    /// is taken from those verified reads -- never from the request, never from a column, never from a
    /// constant assembled around an unverified string.
    ///
    /// The phase distinction is the point of the two error arms. Before the commit, a refusal is
    /// definite and keeps its own meaning, account refusals included. After it, NOTHING is definite:
    /// the candidate may already exist, so a failed re-read or a disagreeing identity both answer
    /// `outcome_preparation_unavailable` with the cause retained in `Debug`. No receipt, no rollback
    /// claim, no automatic repeat -- the owner's own idempotence is the only repeat mechanism.
    fn prepare_outcome_candidate(
        &self,
        mission_id: uuid::Uuid,
        appendix_request: AppendixRequestDto,
    ) -> Result<PreparedOutcomeCandidateDto, LocalTransportError> {
        let prepared = self
            .outcomes
            .prepare_for_mission(mission_id, appendix_request.into_owner())
            .map_err(LocalTransportError::OutcomePreparation)?;

        // Everything below is AFTER the commit. `?` is deliberately not used on these reads.
        let after =
            |fault: PostPreparationFault| LocalTransportError::OutcomePreparationAfterCommit(fault);
        let stored = self
            .outcomes
            .manifest(&prepared.manifest_digest)
            .map_err(|refusal| after(PostPreparationFault::Read(refusal)))?;
        let record = self
            .outcomes
            .candidate(&prepared.manifest_digest)
            .map_err(|refusal| after(PostPreparationFault::Read(refusal)))?;

        let mismatch = |field: &'static str, expected: String, observed: String| {
            after(PostPreparationFault::Identity {
                field,
                expected,
                observed,
            })
        };
        if stored.manifest_id() != prepared.manifest_id {
            return Err(mismatch(
                "manifestId",
                prepared.manifest_id.to_string(),
                stored.manifest_id().to_string(),
            ));
        }
        if stored.digest().value != prepared.manifest_digest {
            return Err(mismatch(
                "manifestDigest",
                prepared.manifest_digest.clone(),
                stored.digest().value.clone(),
            ));
        }
        if stored.candidate_artifact_digest() != prepared.candidate_artifact_digest
            || record.digest().value != prepared.candidate_artifact_digest
        {
            return Err(mismatch(
                "candidateArtifactDigest",
                prepared.candidate_artifact_digest.clone(),
                record.digest().value.clone(),
            ));
        }
        let manifest = stored.manifest();
        if manifest.mission_id != mission_id {
            return Err(mismatch(
                "missionId",
                mission_id.to_string(),
                manifest.mission_id.to_string(),
            ));
        }
        if manifest.appendix_request != appendix_request.into_owner() {
            return Err(mismatch(
                "appendixRequest",
                format!("{:?}", appendix_request.into_owner()),
                format!("{:?}", manifest.appendix_request),
            ));
        }

        Ok(OutcomeCandidateSummary::from_verified(&stored, &record).into())
    }

    fn dispatch(&self, command: LocalCommand) -> Result<ResponseEnvelope, LocalTransportError> {
        if self.synthetic_review_store.is_some()
            && matches!(
                command,
                LocalCommand::DiscoverLocalModels
                    | LocalCommand::InspectLocalModel { .. }
                    | LocalCommand::ActivateLocalModel { .. }
            )
        {
            self.accounts.require_authenticated()?;
            return Err(review_refusal(LocalErrorCode::LocalModelUnavailable));
        }
        let result = match command {
            LocalCommand::Status => LocalResult::SessionStatus {
                status: self.accounts.status()?,
            },
            LocalCommand::SessionPolicy => LocalResult::SessionPolicy {
                policy: self.accounts.session_policy()?,
            },
            LocalCommand::SetSessionTimeout {
                inactivity_timeout_minutes,
            } => LocalResult::SessionPolicy {
                policy: self
                    .accounts
                    .set_session_timeout_minutes(inactivity_timeout_minutes)?,
            },
            LocalCommand::PlatformSessionMonitorStatus => {
                LocalResult::PlatformSessionMonitorStatus {
                    status: self.platform_monitor.status(),
                }
            }
            LocalCommand::BeginPasswordSetup {
                password,
                confirmation,
            } => LocalResult::RecoveryKey {
                recovery_key: WireSecret::from_recovery(
                    self.accounts
                        .begin_password_setup(password.into_secret(), confirmation.into_secret())?,
                ),
            },
            LocalCommand::CompleteOperatorSetup { recovery_saved } => LocalResult::SessionStatus {
                status: self.accounts.complete_operator_setup(recovery_saved)?,
            },
            LocalCommand::AuthenticatePassword { password, origin } => LocalResult::SessionStatus {
                status: self
                    .accounts
                    .authenticate_password(password.into_secret(), origin)?,
            },
            LocalCommand::RecoverWithKey {
                recovery_key,
                new_password,
                confirmation,
                origin,
            } => LocalResult::RecoveryKey {
                recovery_key: WireSecret::from_recovery(self.accounts.recover_with_key(
                    recovery_key.into_secret(),
                    new_password.into_secret(),
                    confirmation.into_secret(),
                    origin,
                )?),
            },
            LocalCommand::Lock => LocalResult::SessionStatus {
                status: self.accounts.lock()?,
            },
            LocalCommand::RecordOperatorActivity => {
                self.accounts.record_operator_activity()?;
                LocalResult::Empty
            }
            LocalCommand::StarterOrganization => LocalResult::StarterOrganization {
                organization: self.starter_organization.view()?,
            },
            LocalCommand::AcceptStarterOrganization {
                proposal_version,
                residents,
            } => LocalResult::StarterOrganization {
                organization: self
                    .starter_organization
                    .accept(proposal_version, residents)?,
            },
            LocalCommand::DiscardStarterOrganization { proposal_version } => {
                LocalResult::StarterOrganization {
                    organization: self.starter_organization.discard(proposal_version)?,
                }
            }
            LocalCommand::Residents => LocalResult::Residents {
                residents: self.resident_lifecycle.list()?,
            },
            LocalCommand::ActivateResident {
                resident_id,
                expected_decision_id,
            } => LocalResult::Resident {
                resident: self
                    .resident_lifecycle
                    .activate(resident_id, expected_decision_id)?,
            },
            LocalCommand::SuspendResident {
                resident_id,
                expected_decision_id,
            } => LocalResult::Resident {
                resident: self
                    .resident_lifecycle
                    .suspend(resident_id, expected_decision_id)?,
            },
            LocalCommand::ReactivateResident {
                resident_id,
                expected_decision_id,
            } => LocalResult::Resident {
                resident: self
                    .resident_lifecycle
                    .reactivate(resident_id, expected_decision_id)?,
            },
            LocalCommand::RetireResident {
                resident_id,
                expected_decision_id,
            } => LocalResult::Resident {
                resident: self
                    .resident_lifecycle
                    .retire(resident_id, expected_decision_id)?,
            },
            LocalCommand::ResidentCapabilityCatalog => LocalResult::ResidentCapabilityCatalog {
                capabilities: self.resident_configuration.catalog()?,
            },
            LocalCommand::ResidentConfigurations => LocalResult::ResidentConfigurations {
                configurations: self.resident_configuration.list()?,
            },
            LocalCommand::ConfigureResident {
                resident_id,
                expected_decision_id,
                activation_id,
                capabilities,
            } => LocalResult::ResidentConfiguration {
                configuration: self.resident_configuration.configure(
                    resident_id,
                    expected_decision_id,
                    activation_id,
                    capabilities,
                )?,
            },
            LocalCommand::ClearResidentConfiguration {
                resident_id,
                expected_decision_id,
            } => LocalResult::ResidentConfiguration {
                configuration: self
                    .resident_configuration
                    .clear(resident_id, expected_decision_id)?,
            },
            LocalCommand::Projects => LocalResult::Projects {
                projects: self.projects.list()?,
            },
            LocalCommand::SampleProjectStatus => LocalResult::SampleProjectStatus {
                status: self.sample_projects.status()?,
            },
            LocalCommand::InstallSampleProject => LocalResult::SampleProjectInstallResult {
                result: self.sample_projects.install()?,
            },
            LocalCommand::Project { project_id } => LocalResult::Project {
                project: self.projects.get(project_id)?,
            },
            LocalCommand::ProjectCharterHistory { project_id } => {
                LocalResult::ProjectCharterHistory {
                    charters: self.projects.charter_history(project_id)?,
                }
            }
            LocalCommand::CreateProject { draft } => LocalResult::Project {
                project: self.projects.create(draft)?,
            },
            LocalCommand::ReviseProjectCharter {
                project_id,
                expected_current_revision,
                draft,
            } => LocalResult::Project {
                project: self.projects.revise_charter(
                    project_id,
                    expected_current_revision,
                    draft,
                )?,
            },
            LocalCommand::ProjectPolicy { project_id } => LocalResult::ProjectPolicy {
                policy: self.project_policies.current(project_id)?,
            },
            LocalCommand::ProjectPolicyHistory { project_id } => {
                LocalResult::ProjectPolicyHistory {
                    policies: self.project_policies.history(project_id)?,
                }
            }
            LocalCommand::MissionPublications { mission_id } => LocalResult::MissionPublications {
                publications: self.outcomes.publication_history(mission_id)?,
            },
            LocalCommand::OutcomeDocument {
                mission_id,
                publication_version,
            } => LocalResult::OutcomeDocument {
                document: match publication_version {
                    // The bytes come through export, so the surface and any other caller read the
                    // document by one path rather than two.
                    None => self.outcomes.export_markdown(mission_id)?,
                    Some(version) => self.outcomes.export_markdown_version(mission_id, version)?,
                },
            },
            LocalCommand::PublishProjectPolicy {
                project_id,
                expected_charter_revision,
                expected_policy_revision,
                draft,
            } => LocalResult::ProjectPolicy {
                policy: Some(self.project_policies.publish(
                    project_id,
                    expected_charter_revision,
                    expected_policy_revision,
                    draft,
                )?),
            },
            LocalCommand::CurrentProjectRepository { project_id } => {
                LocalResult::ProjectRepository {
                    repository: self.project_repositories.current(project_id)?,
                }
            }
            LocalCommand::PreflightProjectChecks { project_id } => LocalResult::PreflightReceipt {
                receipt: self.check_preflights.preflight(project_id)?,
            },
            LocalCommand::RecentReceipts { window } => {
                if self.synthetic_review_store.is_some() {
                    self.accounts.require_authenticated()?;
                    // This trial does not project its new run kind into the Briefing feed.
                    return Err(review_refusal(LocalErrorCode::PreflightUnavailable));
                }
                LocalResult::RecentReceipts {
                    page: self.recent_receipts.recent(window)?,
                }
            }
            LocalCommand::ProjectRepositoryHistory { project_id } => {
                LocalResult::ProjectRepositoryHistory {
                    repositories: self.project_repositories.history(project_id)?,
                }
            }
            LocalCommand::BindProjectRepository {
                project_id,
                expected_charter_revision,
                expected_prior_repository_revision,
                draft,
            } => LocalResult::ProjectRepository {
                repository: Some(self.project_repositories.bind(
                    project_id,
                    expected_charter_revision,
                    expected_prior_repository_revision,
                    draft,
                )?),
            },
            LocalCommand::Teams { project_id } => LocalResult::Teams {
                teams: self.teams.list(project_id)?,
            },
            LocalCommand::Team { team_id } => LocalResult::Team {
                team: self.teams.get(team_id)?,
            },
            LocalCommand::FormTeam { draft } => LocalResult::Team {
                team: self.teams.form(draft)?,
            },
            LocalCommand::Missions { project_id } => LocalResult::Missions {
                missions: self.missions.list(project_id)?,
            },
            LocalCommand::Mission { mission_id } => LocalResult::Mission {
                mission: self.missions.get(mission_id)?,
            },
            LocalCommand::MissionLeadRequirements { mission_id } => {
                LocalResult::MissionLeadRequirements {
                    requirements: self.missions.lead_requirements(mission_id)?.into(),
                }
            }
            LocalCommand::InspectMissionLeadEvidence {
                mission_id,
                resident_id,
                source_mission_id,
            } => LocalResult::InspectMissionLeadEvidence {
                evidence: self.missions.inspect_lead_evidence(
                    mission_id,
                    resident_id,
                    source_mission_id,
                )?,
            },
            LocalCommand::MissionCompletion { mission_id } => LocalResult::MissionCompletion {
                completion: self.mission_completions.get(mission_id)?,
            },
            LocalCommand::PreviewMissionCompletion { request } => {
                LocalResult::MissionCompletionPreview {
                    preview: self.completion_commands.preview(request)?,
                }
            }
            LocalCommand::RecordMissionCompletion {
                request,
                reviewed_intent_sha256,
            } => LocalResult::MissionCompletionAcknowledgement {
                intent: self
                    .completion_commands
                    .record(request, &reviewed_intent_sha256)?,
            },
            LocalCommand::GetMissionCompletionIntent { mission_id } => {
                LocalResult::MissionCompletionIntent {
                    intent: self.completion_commands.get_intent(mission_id)?,
                }
            }
            LocalCommand::ClassifyMissionImpact { request } => LocalResult::MissionClassification {
                classification: self.impact_classifications.classify(request)?,
            },
            LocalCommand::GetMissionClassification { mission_id } => {
                LocalResult::MissionClassificationObservation {
                    observation: self.impact_classifications.observe(mission_id)?,
                }
            }
            LocalCommand::PrepareOutcomeCandidate {
                mission_id,
                appendix_request,
            } => LocalResult::PreparedOutcomeCandidate {
                candidate: self.prepare_outcome_candidate(mission_id, appendix_request)?,
            },
            LocalCommand::ReadOutcomeCandidateDocument { manifest_digest } => {
                LocalResult::OutcomeCandidateDocument {
                    document: self.read_outcome_candidate_document(&manifest_digest)?,
                }
            }
            LocalCommand::ReviewPreview {
                mission_id,
                manifest_digest,
                reviewer_id,
            } => {
                let verified = self
                    .candidate_evaluations
                    .preview(mission_id, &manifest_digest, reviewer_id)
                    .map_err(review_preview_error)?
                    .ok_or_else(|| review_refusal(LocalErrorCode::OutcomeCandidateNotFound))?;
                LocalResult::ReviewPreview {
                    preview: verified.try_into()?,
                }
            }
            LocalCommand::PrepareCandidateEvaluation {
                manifest_digest,
                evaluator_resident_id,
                evaluator_configuration_id,
            } => LocalResult::PrepareCandidateEvaluation {
                request_key: self
                    .candidate_evaluations
                    .prepare_evaluation_request(
                        &manifest_digest,
                        evaluator_resident_id,
                        evaluator_configuration_id,
                        self.synthetic_review_store.as_deref(),
                    )
                    .map_err(evaluation_request_error)?,
            },
            LocalCommand::RequestCandidateEvaluation {
                manifest_digest,
                evaluator_resident_id,
                evaluator_configuration_id,
                request_key,
            } => LocalResult::RequestCandidateEvaluation {
                attempt: self
                    .candidate_evaluations
                    .request_evaluation(
                        &manifest_digest,
                        evaluator_resident_id,
                        evaluator_configuration_id,
                        &request_key,
                        self.synthetic_review_store.as_deref(),
                    )
                    .map_err(evaluation_request_error)?
                    .into(),
            },
            LocalCommand::ReadCandidateEvaluation { attempt_id } => {
                LocalResult::ReadCandidateEvaluation {
                    attempt: self
                        .candidate_evaluations
                        .read_evaluation_attempt(attempt_id, self.synthetic_review_store.as_deref())
                        .map_err(evaluation_request_error)?
                        .into(),
                }
            }
            #[cfg(feature = "synthetic-evaluation-trial")]
            LocalCommand::InspectCandidateEvaluationLoss { attempt_id } => {
                LocalResult::InspectCandidateEvaluationLoss {
                    loss: self
                        .candidate_evaluations
                        .inspect_evaluation_loss(self.synthetic_review_store.as_deref(), attempt_id)
                        .map_err(evaluation_request_error)?,
                }
            }
            #[cfg(feature = "synthetic-evaluation-trial")]
            LocalCommand::CloseCandidateEvaluationLoss {
                attempt_id,
                observed_loss_digest,
                reason,
                confirmed,
            } => LocalResult::CloseCandidateEvaluationLoss {
                loss: self
                    .candidate_evaluations
                    .close_evaluation_loss(
                        self.synthetic_review_store.as_deref(),
                        attempt_id,
                        &observed_loss_digest,
                        &reason,
                        confirmed,
                    )
                    .map_err(evaluation_request_error)?,
            },
            #[cfg(feature = "synthetic-evaluation-trial")]
            LocalCommand::PrepareSuccessorCandidateEvaluation {
                predecessor_attempt_id,
                predecessor_acceptance_digest,
                manifest_digest,
                evaluator_resident_id,
                evaluator_configuration_id,
            } => LocalResult::PrepareSuccessorCandidateEvaluation {
                successor: self
                    .candidate_evaluations
                    .prepare_successor_evaluation_request(
                        predecessor_attempt_id,
                        &predecessor_acceptance_digest,
                        &manifest_digest,
                        evaluator_resident_id,
                        evaluator_configuration_id,
                        self.synthetic_review_store.as_deref(),
                    )
                    .map_err(evaluation_request_error)?
                    .into(),
            },
            #[cfg(feature = "synthetic-evaluation-trial")]
            LocalCommand::RequestSuccessorCandidateEvaluation {
                predecessor_attempt_id,
                predecessor_acceptance_digest,
                manifest_digest,
                evaluator_resident_id,
                evaluator_configuration_id,
                request_key,
                duplicate_risk_confirmed,
            } => {
                let (attempt, successor) = self
                    .candidate_evaluations
                    .request_successor_evaluation(
                        predecessor_attempt_id,
                        &predecessor_acceptance_digest,
                        &manifest_digest,
                        evaluator_resident_id,
                        evaluator_configuration_id,
                        &request_key,
                        duplicate_risk_confirmed,
                        self.synthetic_review_store.as_deref(),
                    )
                    .map_err(evaluation_request_error)?;
                LocalResult::RequestSuccessorCandidateEvaluation {
                    attempt: attempt.into(),
                    successor: successor.into(),
                }
            }
            LocalCommand::ListCandidateEvaluations { manifest_digest } => {
                LocalResult::ListCandidateEvaluations {
                    attempts: self
                        .candidate_evaluations
                        .list_evaluation_attempts(
                            &manifest_digest,
                            self.synthetic_review_store.as_deref(),
                        )
                        .map_err(evaluation_request_error)?
                        .into_iter()
                        .map(Into::into)
                        .collect(),
                }
            }
            LocalCommand::ListOutcomeCandidates {
                mission_id,
                after_manifest_digest,
            } => {
                let page = self
                    .outcomes
                    .list_candidates_for_mission(mission_id, after_manifest_digest.as_deref())
                    .map_err(candidate_recall_transport_error)?
                    .ok_or(LocalTransportError::Mission(MissionError::MissionNotFound))?;
                LocalResult::OutcomeCandidates {
                    page: OutcomeCandidatePageDto {
                        candidates: page.candidates.into_iter().map(Into::into).collect(),
                        next_after_manifest_digest: page.next_after_manifest_digest,
                    },
                }
            }
            LocalCommand::AdmitMission { draft } => LocalResult::Mission {
                mission: self.missions.admit(draft)?,
            },
            LocalCommand::DiscoverLocalModels => LocalResult::LocalModelDiscovery {
                report: self.resource_discovery.discover_local_models()?,
            },
            LocalCommand::LiveDataEncryptionStatus => LocalResult::LiveDataEncryption {
                report: self.disk_encryption.status()?,
            },
            LocalCommand::InspectLocalModel {
                model_name,
                expected_digest,
            } => LocalResult::LocalModelActivationReview {
                review: self
                    .local_model_activation
                    .inspect(&model_name, &expected_digest)?,
            },
            LocalCommand::ActivateLocalModel {
                review,
                approved_features,
            } => LocalResult::LocalModelActivation {
                activation: self
                    .local_model_activation
                    .activate(review, approved_features)?,
            },
            LocalCommand::LocalModelActivations => LocalResult::LocalModelActivations {
                activations: self.local_model_activation.list()?,
            },
            LocalCommand::DeactivateLocalModel {
                expected_activation_id,
            } => LocalResult::LocalModelActivation {
                activation: self
                    .local_model_activation
                    .deactivate(expected_activation_id)?,
            },
        };
        Ok(ResponseEnvelope {
            protocol: PROTOCOL_VERSION,
            result: Some(result),
            error: None,
        })
    }
}

fn acquire_supervisor_lock(path: &Path) -> Result<File, LocalTransportError> {
    verify_private_parent(path)?;
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW);
    let file = options.open(path)?;
    ensure_private_regular_file(&file)?;
    use std::os::fd::AsRawFd;
    // The lock is held for the server lifetime. A replacement process can only remove a stale
    // socket after the kernel releases this lock, so two supervisors cannot unlink each other.
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(file)
}

impl Drop for LocalSupervisorServer {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.socket_path);
    }
}

#[derive(Clone)]
pub struct LocalSupervisorClient {
    socket_path: PathBuf,
    token_path: PathBuf,
}

impl LocalSupervisorClient {
    pub fn connect(
        socket_path: impl AsRef<Path>,
        auth_token_path: impl AsRef<Path>,
    ) -> Result<Self, LocalTransportError> {
        load_local_auth_token(auth_token_path.as_ref())?;
        Ok(Self {
            socket_path: socket_path.as_ref().to_owned(),
            token_path: auth_token_path.as_ref().to_owned(),
        })
    }

    pub fn status(&self) -> Result<OperatorSessionStatus, LocalTransportError> {
        expect_status(self.send(LocalCommand::Status)?)
    }

    pub fn session_policy(&self) -> Result<OperatorSessionPolicy, LocalTransportError> {
        expect_policy(self.send(LocalCommand::SessionPolicy)?)
    }

    pub fn set_session_timeout_minutes(
        &self,
        inactivity_timeout_minutes: u16,
    ) -> Result<OperatorSessionPolicy, LocalTransportError> {
        expect_policy(self.send(LocalCommand::SetSessionTimeout {
            inactivity_timeout_minutes,
        })?)
    }

    pub fn platform_session_monitor_status(
        &self,
    ) -> Result<PlatformSessionMonitorStatus, LocalTransportError> {
        match self.send(LocalCommand::PlatformSessionMonitorStatus)? {
            LocalResult::PlatformSessionMonitorStatus { status } => Ok(status),
            _ => Err(LocalTransportError::Protocol),
        }
    }

    pub fn begin_password_setup(
        &self,
        password: SecretString,
        confirmation: SecretString,
    ) -> Result<RecoveryKey, LocalTransportError> {
        expect_recovery(self.send(LocalCommand::BeginPasswordSetup {
            password: WireSecret::from_secret(password),
            confirmation: WireSecret::from_secret(confirmation),
        })?)
    }

    pub fn complete_operator_setup(
        &self,
        recovery_saved: bool,
    ) -> Result<OperatorSessionStatus, LocalTransportError> {
        expect_status(self.send(LocalCommand::CompleteOperatorSetup { recovery_saved })?)
    }

    pub fn authenticate_password(
        &self,
        password: SecretString,
        origin: AccessOrigin,
    ) -> Result<OperatorSessionStatus, LocalTransportError> {
        expect_status(self.send(LocalCommand::AuthenticatePassword {
            password: WireSecret::from_secret(password),
            origin,
        })?)
    }

    pub fn recover_with_key(
        &self,
        recovery_key: SecretString,
        new_password: SecretString,
        confirmation: SecretString,
        origin: AccessOrigin,
    ) -> Result<RecoveryKey, LocalTransportError> {
        expect_recovery(self.send(LocalCommand::RecoverWithKey {
            recovery_key: WireSecret::from_secret(recovery_key),
            new_password: WireSecret::from_secret(new_password),
            confirmation: WireSecret::from_secret(confirmation),
            origin,
        })?)
    }

    pub fn lock(&self) -> Result<OperatorSessionStatus, LocalTransportError> {
        expect_status(self.send(LocalCommand::Lock)?)
    }

    pub fn record_operator_activity(&self) -> Result<(), LocalTransportError> {
        match self.send(LocalCommand::RecordOperatorActivity)? {
            LocalResult::Empty => Ok(()),
            _ => Err(LocalTransportError::Protocol),
        }
    }

    pub fn starter_organization(&self) -> Result<StarterOrganizationView, LocalTransportError> {
        expect_starter_organization(self.send(LocalCommand::StarterOrganization)?)
    }

    pub fn accept_starter_organization(
        &self,
        proposal_version: u16,
        residents: Vec<StarterResidentDraft>,
    ) -> Result<StarterOrganizationView, LocalTransportError> {
        expect_starter_organization(self.send(LocalCommand::AcceptStarterOrganization {
            proposal_version,
            residents,
        })?)
    }

    pub fn discard_starter_organization(
        &self,
        proposal_version: u16,
    ) -> Result<StarterOrganizationView, LocalTransportError> {
        expect_starter_organization(
            self.send(LocalCommand::DiscardStarterOrganization { proposal_version })?,
        )
    }

    pub fn residents(&self) -> Result<Vec<ResidentAgentView>, LocalTransportError> {
        expect_residents(self.send(LocalCommand::Residents)?)
    }

    pub fn activate_resident(
        &self,
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
    ) -> Result<ResidentAgentView, LocalTransportError> {
        expect_resident(self.send(LocalCommand::ActivateResident {
            resident_id,
            expected_decision_id,
        })?)
    }

    pub fn suspend_resident(
        &self,
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
    ) -> Result<ResidentAgentView, LocalTransportError> {
        expect_resident(self.send(LocalCommand::SuspendResident {
            resident_id,
            expected_decision_id,
        })?)
    }

    pub fn reactivate_resident(
        &self,
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
    ) -> Result<ResidentAgentView, LocalTransportError> {
        expect_resident(self.send(LocalCommand::ReactivateResident {
            resident_id,
            expected_decision_id,
        })?)
    }

    pub fn retire_resident(
        &self,
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
    ) -> Result<ResidentAgentView, LocalTransportError> {
        expect_resident(self.send(LocalCommand::RetireResident {
            resident_id,
            expected_decision_id,
        })?)
    }

    pub fn resident_capability_catalog(
        &self,
    ) -> Result<Vec<BeaconCapabilityDescriptor>, LocalTransportError> {
        expect_resident_capability_catalog(self.send(LocalCommand::ResidentCapabilityCatalog)?)
    }

    pub fn resident_configurations(
        &self,
    ) -> Result<Vec<ResidentConfiguration>, LocalTransportError> {
        expect_resident_configurations(self.send(LocalCommand::ResidentConfigurations)?)
    }

    pub fn configure_resident(
        &self,
        resident_id: uuid::Uuid,
        expected_decision_id: Option<uuid::Uuid>,
        activation_id: uuid::Uuid,
        capabilities: Vec<BeaconCapability>,
    ) -> Result<ResidentConfiguration, LocalTransportError> {
        expect_resident_configuration(self.send(LocalCommand::ConfigureResident {
            resident_id,
            expected_decision_id,
            activation_id,
            capabilities,
        })?)
    }

    pub fn clear_resident_configuration(
        &self,
        resident_id: uuid::Uuid,
        expected_decision_id: uuid::Uuid,
    ) -> Result<ResidentConfiguration, LocalTransportError> {
        expect_resident_configuration(self.send(LocalCommand::ClearResidentConfiguration {
            resident_id,
            expected_decision_id,
        })?)
    }

    pub fn projects(&self) -> Result<Vec<ProjectSummary>, LocalTransportError> {
        expect_projects(self.send(LocalCommand::Projects)?)
    }

    pub fn sample_project_status(&self) -> Result<SampleProjectStatus, LocalTransportError> {
        expect_sample_project_status(self.send(LocalCommand::SampleProjectStatus)?)
    }

    pub fn install_sample_project(
        &self,
    ) -> Result<SampleProjectInstallResult, LocalTransportError> {
        expect_sample_project_install_result(self.send_within(
            LocalCommand::InstallSampleProject,
            CLIENT_SLOW_COMMAND_TIMEOUT,
        )?)
    }

    pub fn project(&self, project_id: uuid::Uuid) -> Result<ProjectView, LocalTransportError> {
        expect_project(self.send(LocalCommand::Project { project_id })?)
    }

    pub fn project_charter_history(
        &self,
        project_id: uuid::Uuid,
    ) -> Result<Vec<ProjectCharter>, LocalTransportError> {
        expect_project_charter_history(
            self.send(LocalCommand::ProjectCharterHistory { project_id })?,
        )
    }

    pub fn create_project(&self, draft: ProjectDraft) -> Result<ProjectView, LocalTransportError> {
        expect_project(self.send(LocalCommand::CreateProject { draft })?)
    }

    pub fn revise_project_charter(
        &self,
        project_id: uuid::Uuid,
        expected_current_revision: u32,
        draft: ProjectCharterDraft,
    ) -> Result<ProjectView, LocalTransportError> {
        expect_project(self.send(LocalCommand::ReviseProjectCharter {
            project_id,
            expected_current_revision,
            draft,
        })?)
    }

    pub fn project_policy(
        &self,
        project_id: uuid::Uuid,
    ) -> Result<Option<ProjectPolicy>, LocalTransportError> {
        expect_project_policy(self.send(LocalCommand::ProjectPolicy { project_id })?)
    }

    pub fn project_policy_history(
        &self,
        project_id: uuid::Uuid,
    ) -> Result<Vec<ProjectPolicy>, LocalTransportError> {
        expect_project_policy_history(self.send(LocalCommand::ProjectPolicyHistory { project_id })?)
    }

    pub fn mission_publications(
        &self,
        mission_id: uuid::Uuid,
    ) -> Result<Vec<PublicationSummary>, LocalTransportError> {
        expect_mission_publications(self.send(LocalCommand::MissionPublications { mission_id })?)
    }

    pub fn outcome_document(
        &self,
        mission_id: uuid::Uuid,
        publication_version: Option<u32>,
    ) -> Result<ExportedOutcome, LocalTransportError> {
        expect_outcome_document(self.send(LocalCommand::OutcomeDocument {
            mission_id,
            publication_version,
        })?)
    }

    pub fn publish_project_policy(
        &self,
        project_id: uuid::Uuid,
        expected_charter_revision: u32,
        expected_policy_revision: Option<u32>,
        draft: ProjectPolicyDraft,
    ) -> Result<ProjectPolicy, LocalTransportError> {
        expect_project_policy(self.send(LocalCommand::PublishProjectPolicy {
            project_id,
            expected_charter_revision,
            expected_policy_revision,
            draft,
        })?)?
        .ok_or(LocalTransportError::Protocol)
    }

    pub fn current_project_repository(
        &self,
        project_id: uuid::Uuid,
    ) -> Result<Option<ProjectRepository>, LocalTransportError> {
        expect_project_repository(self.send(LocalCommand::CurrentProjectRepository { project_id })?)
    }

    pub fn preflight_project_checks(
        &self,
        project_id: uuid::Uuid,
    ) -> Result<PreflightReceipt, LocalTransportError> {
        expect_preflight_receipt(self.send(LocalCommand::PreflightProjectChecks { project_id })?)
    }

    pub fn recent_receipts(
        &self,
        window: u32,
    ) -> Result<crate::RecentReceiptPage, LocalTransportError> {
        expect_recent_receipts(self.send(LocalCommand::RecentReceipts { window })?)
    }

    pub fn project_repository_history(
        &self,
        project_id: uuid::Uuid,
    ) -> Result<Vec<ProjectRepository>, LocalTransportError> {
        expect_project_repository_history(
            self.send(LocalCommand::ProjectRepositoryHistory { project_id })?,
        )
    }

    pub fn bind_project_repository(
        &self,
        project_id: uuid::Uuid,
        expected_charter_revision: u32,
        expected_prior_repository_revision: Option<u32>,
        draft: RepositoryDraft,
    ) -> Result<ProjectRepository, LocalTransportError> {
        expect_project_repository(self.send(LocalCommand::BindProjectRepository {
            project_id,
            expected_charter_revision,
            expected_prior_repository_revision,
            draft,
        })?)?
        .ok_or(LocalTransportError::Protocol)
    }

    pub fn teams(&self, project_id: uuid::Uuid) -> Result<Vec<TeamView>, LocalTransportError> {
        expect_teams(self.send(LocalCommand::Teams { project_id })?)
    }

    pub fn team(&self, team_id: uuid::Uuid) -> Result<TeamView, LocalTransportError> {
        expect_team(self.send(LocalCommand::Team { team_id })?)
    }

    pub fn form_team(&self, draft: TeamDraft) -> Result<TeamView, LocalTransportError> {
        expect_team(self.send(LocalCommand::FormTeam { draft })?)
    }

    pub fn missions(
        &self,
        project_id: uuid::Uuid,
    ) -> Result<Vec<MissionView>, LocalTransportError> {
        expect_missions(self.send(LocalCommand::Missions { project_id })?)
    }

    /// Read a fresh, complete snapshot for one admitted Mission without selecting a Lead.
    pub fn mission_lead_requirements(
        &self,
        mission_id: uuid::Uuid,
    ) -> Result<MissionLeadRequirementsDto, LocalTransportError> {
        match self.send(LocalCommand::MissionLeadRequirements { mission_id })? {
            LocalResult::MissionLeadRequirements { requirements }
                if requirements.mission_id() == mission_id =>
            {
                Ok(requirements)
            }
            _ => Err(LocalTransportError::Protocol),
        }
    }

    /// Compare one admitted Resident with one named source in the same Project.
    pub fn inspect_mission_lead_evidence(
        &self,
        mission_id: uuid::Uuid,
        resident_id: uuid::Uuid,
        source_mission_id: uuid::Uuid,
    ) -> Result<crate::MissionLeadEvidence, LocalTransportError> {
        match self.send(LocalCommand::InspectMissionLeadEvidence {
            mission_id,
            resident_id,
            source_mission_id,
        })? {
            LocalResult::InspectMissionLeadEvidence { evidence }
                if evidence.target.mission_id == mission_id
                    && evidence.source.mission_id == source_mission_id
                    && mission_id != source_mission_id
                    && evidence.resident_id == resident_id
                    && evidence.target.workspace_id == evidence.source.workspace_id
                    && evidence.target.project_id == evidence.source.project_id =>
            {
                Ok(evidence)
            }
            _ => Err(LocalTransportError::Protocol),
        }
    }

    /// The verified completion of one Mission, or an honest absence. Absence is `None`; a read that
    /// could not be verified is an error and is never converted into `None`.
    pub fn mission_completion(
        &self,
        mission_id: uuid::Uuid,
    ) -> Result<Option<crate::CompletionView>, LocalTransportError> {
        expect_mission_completion(self.send(LocalCommand::MissionCompletion { mission_id })?)
    }

    /// Derive the completion the Operator would record, and its reviewed-intent token.
    ///
    /// The EXACT owner DTO crosses the socket in both directions: this method builds no record,
    /// re-validates no field the owner owns, and reads nothing back out of the preview.
    pub fn preview_mission_completion(
        &self,
        request: crate::CompletionIntentRequest,
    ) -> Result<crate::CompletionPreview, LocalTransportError> {
        expect_mission_completion_preview(
            self.send(LocalCommand::PreviewMissionCompletion { request })?,
        )
    }

    /// Record the reviewed completion. `reviewed_intent_sha256` is the token the Operator reviewed;
    /// it is forwarded unchanged, never recomputed here.
    pub fn record_mission_completion(
        &self,
        request: crate::CompletionIntentRequest,
        reviewed_intent_sha256: String,
    ) -> Result<crate::ReviewedIntent, LocalTransportError> {
        expect_mission_completion_acknowledgement(self.send(
            LocalCommand::RecordMissionCompletion {
                request,
                reviewed_intent_sha256,
            },
        )?)
    }

    /// The token of the completion visible for this Mission in one snapshot, or `None`.
    pub fn get_mission_completion_intent(
        &self,
        mission_id: uuid::Uuid,
    ) -> Result<Option<crate::ReviewedIntent>, LocalTransportError> {
        expect_mission_completion_intent(
            self.send(LocalCommand::GetMissionCompletionIntent { mission_id })?,
        )
    }

    /// Prepare one Outcome candidate. A mutating owner action: it does not evaluate and does not
    /// publish, and the receipt it returns says nothing about whether anything later did.
    pub fn prepare_outcome_candidate(
        &self,
        mission_id: uuid::Uuid,
        appendix_request: AppendixRequestDto,
    ) -> Result<PreparedOutcomeCandidateDto, LocalTransportError> {
        expect_prepared_outcome_candidate(self.send(LocalCommand::PrepareOutcomeCandidate {
            mission_id,
            appendix_request,
        })?)
    }

    /// Read one prepared candidate's stored document. A READ: it writes nothing and evaluates
    /// nothing, and the bytes it returns are the exact stored content, base64-encoded.
    /// Recall verified existing candidate metadata from a Mission without preparing anything.
    pub fn list_outcome_candidates(
        &self,
        mission_id: uuid::Uuid,
        after_manifest_digest: Option<String>,
    ) -> Result<OutcomeCandidatePageDto, LocalTransportError> {
        match self.send(LocalCommand::ListOutcomeCandidates {
            mission_id,
            after_manifest_digest,
        })? {
            LocalResult::OutcomeCandidates { page } => Ok(page),
            _ => Err(LocalTransportError::Protocol),
        }
    }

    pub fn review_preview(
        &self,
        mission_id: uuid::Uuid,
        manifest_digest: &str,
        reviewer_id: Option<uuid::Uuid>,
    ) -> Result<ReviewPreviewDto, LocalTransportError> {
        match self.send(LocalCommand::ReviewPreview {
            mission_id,
            manifest_digest: manifest_digest.to_owned(),
            reviewer_id,
        })? {
            LocalResult::ReviewPreview { preview }
                if preview.mission_id == mission_id
                    && preview.manifest_digest.value == manifest_digest
                    && preview.prospective_reviewer_id == reviewer_id =>
            {
                Ok(preview)
            }
            _ => Err(LocalTransportError::Protocol),
        }
    }

    pub fn prepare_candidate_evaluation(
        &self,
        manifest_digest: &str,
        evaluator_resident_id: uuid::Uuid,
        evaluator_configuration_id: uuid::Uuid,
    ) -> Result<String, LocalTransportError> {
        match self.send(LocalCommand::PrepareCandidateEvaluation {
            manifest_digest: manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
        })? {
            LocalResult::PrepareCandidateEvaluation { request_key }
                if request_key.len() == 64
                    && data_encoding::HEXLOWER
                        .decode(request_key.as_bytes())
                        .is_ok() =>
            {
                Ok(request_key)
            }
            _ => Err(LocalTransportError::Protocol),
        }
    }

    pub fn request_candidate_evaluation(
        &self,
        manifest_digest: &str,
        evaluator_resident_id: uuid::Uuid,
        evaluator_configuration_id: uuid::Uuid,
        request_key: &str,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        match self.send(LocalCommand::RequestCandidateEvaluation {
            manifest_digest: manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key: request_key.to_owned(),
        })? {
            LocalResult::RequestCandidateEvaluation { attempt }
                if attempt.manifest_digest.value == manifest_digest
                    && attempt.manifest_digest.algorithm == "sha256"
                    && attempt.manifest_digest.canonicalizer == crate::outcome::CANONICALIZER
                    && attempt.evaluator_resident_id == evaluator_resident_id
                    && attempt.evaluator_configuration_id == evaluator_configuration_id =>
            {
                Ok(attempt)
            }
            _ => Err(LocalTransportError::Protocol),
        }
    }

    /// Fixture only.
    #[cfg(feature = "synthetic-evaluation-trial")]
    pub fn prepare_successor_candidate_evaluation(
        &self,
        predecessor_attempt_id: uuid::Uuid,
        predecessor_acceptance_digest: &str,
        manifest_digest: &str,
        evaluator_resident_id: uuid::Uuid,
        evaluator_configuration_id: uuid::Uuid,
    ) -> Result<EvaluationSuccessorDto, LocalTransportError> {
        match self.send(LocalCommand::PrepareSuccessorCandidateEvaluation {
            predecessor_attempt_id,
            predecessor_acceptance_digest: predecessor_acceptance_digest.to_owned(),
            manifest_digest: manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
        })? {
            LocalResult::PrepareSuccessorCandidateEvaluation { successor }
                if successor.answers(predecessor_attempt_id, predecessor_acceptance_digest) =>
            {
                Ok(successor)
            }
            _ => Err(LocalTransportError::Protocol),
        }
    }

    /// Fixture only. A transport failure is not a refusal: re-read before deciding anything.
    #[cfg(feature = "synthetic-evaluation-trial")]
    #[allow(clippy::too_many_arguments)]
    pub fn request_successor_candidate_evaluation(
        &self,
        predecessor_attempt_id: uuid::Uuid,
        predecessor_acceptance_digest: &str,
        manifest_digest: &str,
        evaluator_resident_id: uuid::Uuid,
        evaluator_configuration_id: uuid::Uuid,
        request_key: &str,
        duplicate_risk_confirmed: bool,
    ) -> Result<(EvaluationAttemptDto, EvaluationSuccessorDto), LocalTransportError> {
        match self.send(LocalCommand::RequestSuccessorCandidateEvaluation {
            predecessor_attempt_id,
            predecessor_acceptance_digest: predecessor_acceptance_digest.to_owned(),
            manifest_digest: manifest_digest.to_owned(),
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key: request_key.to_owned(),
            duplicate_risk_confirmed,
        })? {
            LocalResult::RequestSuccessorCandidateEvaluation { attempt, successor }
                if successor.answers(predecessor_attempt_id, predecessor_acceptance_digest)
                    && successor.request_key == request_key
                    && attempt.attempt_id != predecessor_attempt_id
                    && attempt.manifest_digest.value == manifest_digest
                    && attempt.manifest_digest.algorithm == "sha256"
                    && attempt.manifest_digest.canonicalizer == crate::outcome::CANONICALIZER
                    && attempt.evaluator_resident_id == evaluator_resident_id
                    && attempt.evaluator_configuration_id == evaluator_configuration_id =>
            {
                Ok((attempt, successor))
            }
            _ => Err(LocalTransportError::Protocol),
        }
    }

    pub fn read_candidate_evaluation(
        &self,
        attempt_id: uuid::Uuid,
    ) -> Result<EvaluationAttemptDto, LocalTransportError> {
        match self.send(LocalCommand::ReadCandidateEvaluation { attempt_id })? {
            LocalResult::ReadCandidateEvaluation { attempt }
                if attempt.attempt_id == attempt_id =>
            {
                Ok(attempt)
            }
            _ => Err(LocalTransportError::Protocol),
        }
    }

    pub fn list_candidate_evaluations(
        &self,
        manifest_digest: &str,
    ) -> Result<Vec<EvaluationAttemptSummaryDto>, LocalTransportError> {
        match self.send(LocalCommand::ListCandidateEvaluations {
            manifest_digest: manifest_digest.to_owned(),
        })? {
            LocalResult::ListCandidateEvaluations { attempts } => Ok(attempts),
            _ => Err(LocalTransportError::Protocol),
        }
    }

    pub fn read_outcome_candidate_document(
        &self,
        manifest_digest: &str,
    ) -> Result<OutcomeCandidateDocumentDto, LocalTransportError> {
        expect_outcome_candidate_document(self.send(
            LocalCommand::ReadOutcomeCandidateDocument {
                manifest_digest: manifest_digest.to_owned(),
            },
        )?)
    }

    /// Record one Mission impact classification. The Operator's five keys cross unchanged; the owner
    /// derives identity, version, the Policy citation, the actor and the clock.
    pub fn classify_mission_impact(
        &self,
        request: crate::ClassificationIntentRequest,
    ) -> Result<crate::ClassificationView, LocalTransportError> {
        expect_mission_classification(self.send(LocalCommand::ClassifyMissionImpact { request })?)
    }

    /// One bounded snapshot: the cursor it was taken at, the Policy a new classification would cite,
    /// and the highest proven record. Never a history and never a "current impact" verdict.
    pub fn get_mission_classification(
        &self,
        mission_id: uuid::Uuid,
    ) -> Result<crate::ClassificationObservation, LocalTransportError> {
        expect_mission_classification_observation(
            self.send(LocalCommand::GetMissionClassification { mission_id })?,
        )
    }

    pub fn mission(&self, mission_id: uuid::Uuid) -> Result<MissionView, LocalTransportError> {
        expect_mission(self.send(LocalCommand::Mission { mission_id })?)
    }

    pub fn admit_mission(&self, draft: MissionDraft) -> Result<MissionView, LocalTransportError> {
        expect_mission(self.send(LocalCommand::AdmitMission { draft })?)
    }

    pub fn discover_local_models(
        &self,
    ) -> Result<crate::LocalModelDiscoveryReport, LocalTransportError> {
        expect_local_model_discovery(self.send(LocalCommand::DiscoverLocalModels)?)
    }

    pub fn live_data_encryption_status(
        &self,
    ) -> Result<LiveDataEncryptionReport, LocalTransportError> {
        expect_live_data_encryption(self.send(LocalCommand::LiveDataEncryptionStatus)?)
    }

    pub fn inspect_local_model(
        &self,
        model_name: String,
        expected_digest: String,
    ) -> Result<crate::LocalModelActivationReview, LocalTransportError> {
        expect_local_model_activation_review(self.send(LocalCommand::InspectLocalModel {
            model_name,
            expected_digest,
        })?)
    }

    pub fn activate_local_model(
        &self,
        review: crate::LocalModelActivationReview,
        approved_features: Vec<crate::ProviderFeature>,
    ) -> Result<crate::LocalModelActivation, LocalTransportError> {
        expect_local_model_activation(self.send(LocalCommand::ActivateLocalModel {
            review,
            approved_features,
        })?)
    }

    pub fn local_model_activations(
        &self,
    ) -> Result<Vec<crate::LocalModelActivation>, LocalTransportError> {
        expect_local_model_activations(self.send(LocalCommand::LocalModelActivations)?)
    }

    pub fn deactivate_local_model(
        &self,
        expected_activation_id: uuid::Uuid,
    ) -> Result<crate::LocalModelActivation, LocalTransportError> {
        expect_local_model_activation(self.send(LocalCommand::DeactivateLocalModel {
            expected_activation_id,
        })?)
    }

    fn send(&self, command: LocalCommand) -> Result<LocalResult, LocalTransportError> {
        self.send_within(command, CLIENT_RESPONSE_TIMEOUT)
    }

    fn send_within(
        &self,
        command: LocalCommand,
        response_timeout: Duration,
    ) -> Result<LocalResult, LocalTransportError> {
        let token = load_local_auth_token(&self.token_path)?;
        // Chosen from the command while it is still ours to read; moving it into the envelope first
        // would leave the ceiling to be guessed from something else.
        let response_ceiling = response_max(&command);
        let request = RequestEnvelope {
            protocol: PROTOCOL_VERSION,
            token: WireSecret(token.encode()),
            command,
        };
        let serialized = Zeroizing::new(serde_json::to_vec(&request)?);
        let mut stream = UnixStream::connect(&self.socket_path)?;
        configure_stream_deadlines(&stream, response_timeout)?;
        stream.write_all(&serialized)?;
        stream.shutdown(std::net::Shutdown::Write)?;
        let mut bytes = Zeroizing::new(Vec::new());
        stream.take(response_ceiling + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > response_ceiling {
            return Err(LocalTransportError::Protocol);
        }
        let response: ResponseEnvelope = serde_json::from_slice(&bytes)?;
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
}

/// The RESPONSE ceiling for one outgoing command, chosen from the command BEFORE it is moved into
/// the envelope.
///
/// Exhaustive and named, with no catch-all: a new `LocalCommand` arm does not compile until someone
/// states its response domain, so a command cannot inherit a widened ceiling by being forgotten.
/// Only the preview echoes a whole normalized request; `RecordMissionCompletion` answers with one
/// token and `GetMissionCompletionIntent` with a token or null, so both stay at the old domain.
fn response_max(command: &LocalCommand) -> u64 {
    match command {
        LocalCommand::PreviewMissionCompletion { .. } => MAX_COMPLETION_PREVIEW_RESPONSE_BYTES,
        LocalCommand::MissionLeadRequirements { .. } => MAX_MISSION_LEAD_RESPONSE_BYTES,
        LocalCommand::RequestCandidateEvaluation { .. }
        | LocalCommand::ReadCandidateEvaluation { .. } => MAX_EVALUATION_ATTEMPT_RESPONSE_BYTES,
        #[cfg(feature = "synthetic-evaluation-trial")]
        LocalCommand::InspectCandidateEvaluationLoss { .. }
        | LocalCommand::CloseCandidateEvaluationLoss { .. } => MAX_MESSAGE_BYTES,
        #[cfg(feature = "synthetic-evaluation-trial")]
        LocalCommand::RequestSuccessorCandidateEvaluation { .. } => {
            MAX_EVALUATION_ATTEMPT_RESPONSE_BYTES
        }
        #[cfg(feature = "synthetic-evaluation-trial")]
        LocalCommand::PrepareSuccessorCandidateEvaluation { .. } => MAX_MESSAGE_BYTES,
        // The ONE family that carries stored bytes, and the only reason this ceiling exists.
        LocalCommand::ReadOutcomeCandidateDocument { .. } => MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES,
        LocalCommand::OutcomeDocument { .. } => OUTCOME_DOCUMENT_RESPONSE_BYTES,
        // Both C5 commands stay in the OLD domain: the widest classification view is ~8.7 KB and the
        // widest observation ~9.0 KB (measured, tools/c5/opus2/transport/c5-wire-bytes.json), so
        // neither needs a larger frame and neither widens one.
        LocalCommand::ClassifyMissionImpact { .. }
        | LocalCommand::GetMissionClassification { .. }
        // Fixed-size metadata (including three digest envelopes), no document bytes. Recall bounds
        // the list in the owner so it, too, stays within the ordinary frame.
        | LocalCommand::PrepareOutcomeCandidate { .. }
        | LocalCommand::ReviewPreview { .. }
        | LocalCommand::PrepareCandidateEvaluation { .. }
        | LocalCommand::ListCandidateEvaluations { .. }
        | LocalCommand::ListOutcomeCandidates { .. }
        | LocalCommand::Status
        | LocalCommand::SessionPolicy
        | LocalCommand::SetSessionTimeout { .. }
        | LocalCommand::PlatformSessionMonitorStatus
        | LocalCommand::BeginPasswordSetup { .. }
        | LocalCommand::CompleteOperatorSetup { .. }
        | LocalCommand::AuthenticatePassword { .. }
        | LocalCommand::RecoverWithKey { .. }
        | LocalCommand::Lock
        | LocalCommand::RecordOperatorActivity
        | LocalCommand::StarterOrganization
        | LocalCommand::AcceptStarterOrganization { .. }
        | LocalCommand::DiscardStarterOrganization { .. }
        | LocalCommand::Residents
        | LocalCommand::ActivateResident { .. }
        | LocalCommand::SuspendResident { .. }
        | LocalCommand::ReactivateResident { .. }
        | LocalCommand::RetireResident { .. }
        | LocalCommand::ResidentCapabilityCatalog
        | LocalCommand::ResidentConfigurations
        | LocalCommand::ConfigureResident { .. }
        | LocalCommand::ClearResidentConfiguration { .. }
        | LocalCommand::Projects
        | LocalCommand::SampleProjectStatus
        | LocalCommand::InstallSampleProject
        | LocalCommand::Project { .. }
        | LocalCommand::ProjectCharterHistory { .. }
        | LocalCommand::CreateProject { .. }
        | LocalCommand::ReviseProjectCharter { .. }
        | LocalCommand::ProjectPolicy { .. }
        | LocalCommand::ProjectPolicyHistory { .. }
        | LocalCommand::MissionPublications { .. }
        | LocalCommand::PublishProjectPolicy { .. }
        | LocalCommand::CurrentProjectRepository { .. }
        | LocalCommand::ProjectRepositoryHistory { .. }
        | LocalCommand::BindProjectRepository { .. }
        | LocalCommand::PreflightProjectChecks { .. }
        | LocalCommand::RecentReceipts { .. }
        | LocalCommand::Teams { .. }
        | LocalCommand::Team { .. }
        | LocalCommand::FormTeam { .. }
        | LocalCommand::Missions { .. }
        | LocalCommand::Mission { .. }
        | LocalCommand::InspectMissionLeadEvidence { .. }
        | LocalCommand::MissionCompletion { .. }
        | LocalCommand::RecordMissionCompletion { .. }
        | LocalCommand::GetMissionCompletionIntent { .. }
        | LocalCommand::AdmitMission { .. }
        | LocalCommand::DiscoverLocalModels
        | LocalCommand::LiveDataEncryptionStatus
        | LocalCommand::InspectLocalModel { .. }
        | LocalCommand::ActivateLocalModel { .. }
        | LocalCommand::LocalModelActivations
        | LocalCommand::DeactivateLocalModel { .. } => MAX_MESSAGE_BYTES,
    }
}

fn configure_stream_deadlines(
    stream: &UnixStream,
    timeout: Duration,
) -> Result<(), LocalTransportError> {
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    Ok(())
}

fn expect_status(result: LocalResult) -> Result<OperatorSessionStatus, LocalTransportError> {
    match result {
        LocalResult::SessionStatus { status } => Ok(status),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_policy(result: LocalResult) -> Result<OperatorSessionPolicy, LocalTransportError> {
    match result {
        LocalResult::SessionPolicy { policy } => Ok(policy),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_recovery(result: LocalResult) -> Result<RecoveryKey, LocalTransportError> {
    match result {
        LocalResult::RecoveryKey { recovery_key } => Ok(recovery_key.into_recovery()),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_starter_organization(
    result: LocalResult,
) -> Result<StarterOrganizationView, LocalTransportError> {
    match result {
        LocalResult::StarterOrganization { organization } => Ok(organization),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_residents(result: LocalResult) -> Result<Vec<ResidentAgentView>, LocalTransportError> {
    match result {
        LocalResult::Residents { residents } => Ok(residents),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_resident(result: LocalResult) -> Result<ResidentAgentView, LocalTransportError> {
    match result {
        LocalResult::Resident { resident } => Ok(resident),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_resident_capability_catalog(
    result: LocalResult,
) -> Result<Vec<BeaconCapabilityDescriptor>, LocalTransportError> {
    match result {
        LocalResult::ResidentCapabilityCatalog { capabilities } => Ok(capabilities),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_resident_configurations(
    result: LocalResult,
) -> Result<Vec<ResidentConfiguration>, LocalTransportError> {
    match result {
        LocalResult::ResidentConfigurations { configurations } => Ok(configurations),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_resident_configuration(
    result: LocalResult,
) -> Result<ResidentConfiguration, LocalTransportError> {
    match result {
        LocalResult::ResidentConfiguration { configuration } => Ok(configuration),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_projects(result: LocalResult) -> Result<Vec<ProjectSummary>, LocalTransportError> {
    match result {
        LocalResult::Projects { projects } => Ok(projects),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_sample_project_status(
    result: LocalResult,
) -> Result<SampleProjectStatus, LocalTransportError> {
    match result {
        LocalResult::SampleProjectStatus { status } => Ok(status),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_sample_project_install_result(
    result: LocalResult,
) -> Result<SampleProjectInstallResult, LocalTransportError> {
    match result {
        LocalResult::SampleProjectInstallResult { result } => Ok(result),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_project(result: LocalResult) -> Result<ProjectView, LocalTransportError> {
    match result {
        LocalResult::Project { project } => Ok(project),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_project_charter_history(
    result: LocalResult,
) -> Result<Vec<ProjectCharter>, LocalTransportError> {
    match result {
        LocalResult::ProjectCharterHistory { charters } => Ok(charters),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_project_policy(
    result: LocalResult,
) -> Result<Option<ProjectPolicy>, LocalTransportError> {
    match result {
        LocalResult::ProjectPolicy { policy } => Ok(policy),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_project_policy_history(
    result: LocalResult,
) -> Result<Vec<ProjectPolicy>, LocalTransportError> {
    match result {
        LocalResult::ProjectPolicyHistory { policies } => Ok(policies),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_mission_publications(
    result: LocalResult,
) -> Result<Vec<PublicationSummary>, LocalTransportError> {
    match result {
        LocalResult::MissionPublications { publications } => Ok(publications),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_outcome_document(result: LocalResult) -> Result<ExportedOutcome, LocalTransportError> {
    match result {
        LocalResult::OutcomeDocument { document } => Ok(document),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_project_repository(
    result: LocalResult,
) -> Result<Option<ProjectRepository>, LocalTransportError> {
    match result {
        LocalResult::ProjectRepository { repository } => Ok(repository),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_preflight_receipt(result: LocalResult) -> Result<PreflightReceipt, LocalTransportError> {
    match result {
        LocalResult::PreflightReceipt { receipt } => Ok(receipt),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_recent_receipts(
    result: LocalResult,
) -> Result<crate::RecentReceiptPage, LocalTransportError> {
    match result {
        LocalResult::RecentReceipts { page } => Ok(page),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_project_repository_history(
    result: LocalResult,
) -> Result<Vec<ProjectRepository>, LocalTransportError> {
    match result {
        LocalResult::ProjectRepositoryHistory { repositories } => Ok(repositories),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_teams(result: LocalResult) -> Result<Vec<TeamView>, LocalTransportError> {
    match result {
        LocalResult::Teams { teams } => Ok(teams),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_team(result: LocalResult) -> Result<TeamView, LocalTransportError> {
    match result {
        LocalResult::Team { team } => Ok(team),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_mission_completion(
    result: LocalResult,
) -> Result<Option<crate::CompletionView>, LocalTransportError> {
    match result {
        LocalResult::MissionCompletion { completion } => Ok(completion),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_prepared_outcome_candidate(
    result: LocalResult,
) -> Result<PreparedOutcomeCandidateDto, LocalTransportError> {
    match result {
        LocalResult::PreparedOutcomeCandidate { candidate } => Ok(candidate),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_outcome_candidate_document(
    result: LocalResult,
) -> Result<OutcomeCandidateDocumentDto, LocalTransportError> {
    match result {
        LocalResult::OutcomeCandidateDocument { document } => Ok(document),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_mission_classification(
    result: LocalResult,
) -> Result<crate::ClassificationView, LocalTransportError> {
    match result {
        LocalResult::MissionClassification { classification } => Ok(classification),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_mission_classification_observation(
    result: LocalResult,
) -> Result<crate::ClassificationObservation, LocalTransportError> {
    match result {
        LocalResult::MissionClassificationObservation { observation } => Ok(observation),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_mission_completion_preview(
    result: LocalResult,
) -> Result<crate::CompletionPreview, LocalTransportError> {
    match result {
        LocalResult::MissionCompletionPreview { preview } => Ok(preview),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_mission_completion_acknowledgement(
    result: LocalResult,
) -> Result<crate::ReviewedIntent, LocalTransportError> {
    match result {
        LocalResult::MissionCompletionAcknowledgement { intent } => Ok(intent),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_mission_completion_intent(
    result: LocalResult,
) -> Result<Option<crate::ReviewedIntent>, LocalTransportError> {
    match result {
        LocalResult::MissionCompletionIntent { intent } => Ok(intent),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_missions(result: LocalResult) -> Result<Vec<MissionView>, LocalTransportError> {
    match result {
        LocalResult::Missions { missions } => Ok(missions),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_mission(result: LocalResult) -> Result<MissionView, LocalTransportError> {
    match result {
        LocalResult::Mission { mission } => Ok(mission),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_local_model_discovery(
    result: LocalResult,
) -> Result<crate::LocalModelDiscoveryReport, LocalTransportError> {
    match result {
        LocalResult::LocalModelDiscovery { report } => Ok(report),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_live_data_encryption(
    result: LocalResult,
) -> Result<LiveDataEncryptionReport, LocalTransportError> {
    match result {
        LocalResult::LiveDataEncryption { report } => Ok(report),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_local_model_activation_review(
    result: LocalResult,
) -> Result<crate::LocalModelActivationReview, LocalTransportError> {
    match result {
        LocalResult::LocalModelActivationReview { review } => Ok(review),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_local_model_activation(
    result: LocalResult,
) -> Result<crate::LocalModelActivation, LocalTransportError> {
    match result {
        LocalResult::LocalModelActivation { activation } => Ok(activation),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn expect_local_model_activations(
    result: LocalResult,
) -> Result<Vec<crate::LocalModelActivation>, LocalTransportError> {
    match result {
        LocalResult::LocalModelActivations { activations } => Ok(activations),
        _ => Err(LocalTransportError::Protocol),
    }
}

fn response_from_transport_error(error: LocalTransportError) -> ResponseEnvelope {
    let wire_error = match error {
        LocalTransportError::Account(error) => wire_error_from_account(error),
        LocalTransportError::StarterOrganization(error) => wire_error_from_starter(error),
        LocalTransportError::ResidentLifecycle(error) => wire_error_from_resident(error),
        LocalTransportError::ResidentConfiguration(error) => {
            wire_error_from_resident_configuration(error)
        }
        LocalTransportError::Project(error) => wire_error_from_project(error),
        LocalTransportError::ProjectPolicy(error) => wire_error_from_project_policy(error),
        LocalTransportError::Outcome(error) => wire_error_from_outcome(error),
        LocalTransportError::ProjectRepository(error) => wire_error_from_project_repository(error),
        LocalTransportError::Team(error) => wire_error_from_team(error),
        LocalTransportError::CheckPreflight(error) => wire_error_from_check_preflight(error),
        LocalTransportError::RecentReceipt(error) => wire_error_from_recent_receipt(error),
        LocalTransportError::SampleProject(error) => wire_error_from_sample_project(error),
        LocalTransportError::Mission(error) => wire_error_from_mission(error),
        LocalTransportError::MissionCompletionRead(error) => {
            wire_error_from_mission_completion(error)
        }
        LocalTransportError::MissionCompletionCommand(error) => {
            wire_error_from_completion_command(error)
        }
        LocalTransportError::MissionImpactClassification(error) => {
            wire_error_from_classification(error)
        }
        LocalTransportError::OutcomePreparation(error) => wire_error_from_preparation(error),
        LocalTransportError::OutcomePreparationAfterCommit(fault) => {
            wire_error_from_post_preparation(fault)
        }
        LocalTransportError::OutcomeCandidateDocument(fault) => {
            wire_error_from_candidate_document(fault)
        }
        LocalTransportError::ResourceDiscovery(ResourceDiscoveryError::Account(error)) => {
            wire_error_from_account(error)
        }
        LocalTransportError::ResourceDiscovery(ResourceDiscoveryError::EndpointNotLoopback) => {
            WireError {
                code: LocalErrorCode::ProtocolError,
                retry_after_ms: None,
            }
        }
        LocalTransportError::LocalModelActivation(error) => {
            wire_error_from_local_model_activation(error)
        }
        LocalTransportError::Remote {
            code,
            retry_after_ms,
        } => WireError {
            code,
            retry_after_ms,
        },
        // Was `_`. Same six inputs, same result -- named so that a NEW transport variant is a
        // compile error here instead of silently joining the coarsest wire code the protocol has
        // (R42). Deliberately NOT a finer diagnosis: changing what these six report would change
        // wire semantics, which is outside this slice.
        LocalTransportError::Io(_)
        | LocalTransportError::Json(_)
        | LocalTransportError::InvalidTokenFile
        | LocalTransportError::InsecurePermissions
        | LocalTransportError::Protocol
        | LocalTransportError::Supervisor(_) => WireError {
            code: LocalErrorCode::ProtocolError,
            retry_after_ms: None,
        },
    };
    ResponseEnvelope {
        protocol: PROTOCOL_VERSION,
        result: None,
        error: Some(wire_error),
    }
}

fn wire_error_from_resident(error: ResidentLifecycleError) -> WireError {
    let code = match error {
        ResidentLifecycleError::Account(error) => return wire_error_from_account(error),
        ResidentLifecycleError::NotFound => LocalErrorCode::ResidentNotFound,
        ResidentLifecycleError::InvalidTransition => LocalErrorCode::InvalidResidentTransition,
        ResidentLifecycleError::StaleDecision => LocalErrorCode::StaleResidentDecision,
        ResidentLifecycleError::InvalidStore
        | ResidentLifecycleError::Store(_)
        | ResidentLifecycleError::Json(_) => LocalErrorCode::ResidentLifecycleUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_resident_configuration(error: ResidentConfigurationError) -> WireError {
    let code = match error {
        ResidentConfigurationError::Account(error) => return wire_error_from_account(error),
        ResidentConfigurationError::ResidentNotFound => LocalErrorCode::ResidentNotFound,
        ResidentConfigurationError::ResidentRetired
        | ResidentConfigurationError::ModelActivationUnavailable
        | ResidentConfigurationError::ModelMissingCompletion
        | ResidentConfigurationError::InvalidCapabilities
        | ResidentConfigurationError::AlreadyCleared => {
            LocalErrorCode::InvalidResidentConfiguration
        }
        ResidentConfigurationError::StaleDecision => LocalErrorCode::StaleResidentConfiguration,
        ResidentConfigurationError::InvalidStore
        | ResidentConfigurationError::Store(_)
        | ResidentConfigurationError::Json(_) => LocalErrorCode::ResidentConfigurationUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_local_model_activation(error: crate::LocalModelActivationError) -> WireError {
    use crate::LocalModelActivationError;

    let code = match error {
        LocalModelActivationError::Account(error) => return wire_error_from_account(error),
        LocalModelActivationError::ResourceUnavailable
        | LocalModelActivationError::InvalidProviderResponse => {
            LocalErrorCode::LocalModelUnavailable
        }
        LocalModelActivationError::ModelNotFound => LocalErrorCode::LocalModelNotFound,
        LocalModelActivationError::ModelDrift => LocalErrorCode::LocalModelChanged,
        LocalModelActivationError::InvalidApproval => LocalErrorCode::InvalidLocalModelApproval,
        LocalModelActivationError::AlreadyActive => LocalErrorCode::LocalModelAlreadyActive,
        LocalModelActivationError::StaleDecision => LocalErrorCode::StaleLocalModelDecision,
        LocalModelActivationError::InvalidStore
        | LocalModelActivationError::Store(_)
        | LocalModelActivationError::Json(_) => LocalErrorCode::LocalModelActivationUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_project(error: ProjectError) -> WireError {
    let code = match error {
        ProjectError::Account(error) => return wire_error_from_account(error),
        ProjectError::InvalidName
        | ProjectError::InvalidPurpose
        | ProjectError::InvalidDesiredOutcomes
        | ProjectError::InvalidConstraint
        | ProjectError::InvalidProhibition
        | ProjectError::DuplicateCharterEntry => LocalErrorCode::InvalidProject,
        ProjectError::NotFound => LocalErrorCode::ProjectNotFound,
        ProjectError::StaleCharterRevision { .. } => LocalErrorCode::StaleCharterRevision,
        ProjectError::UnchangedCharter => LocalErrorCode::UnchangedCharter,
        ProjectError::InvalidStore | ProjectError::Store(_) | ProjectError::Json(_) => {
            LocalErrorCode::ProjectUnavailable
        }
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_project_repository(error: ProjectRepositoryError) -> WireError {
    let code = match error {
        ProjectRepositoryError::Account(error) => return wire_error_from_account(error),
        ProjectRepositoryError::ProjectNotFound => LocalErrorCode::ProjectNotFound,
        ProjectRepositoryError::StaleCharterRevision { .. } => LocalErrorCode::StaleCharterRevision,
        ProjectRepositoryError::StaleRepositoryRevision => LocalErrorCode::StaleProjectRepository,
        ProjectRepositoryError::InvalidDraft(_) => LocalErrorCode::InvalidProjectRepository,
        ProjectRepositoryError::UnchangedRepository => LocalErrorCode::UnchangedProjectRepository,
        ProjectRepositoryError::InvalidStore
        | ProjectRepositoryError::Store(_)
        | ProjectRepositoryError::Json(_) => LocalErrorCode::ProjectRepositoryUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

/// A preflight that produced a Receipt is a success, whatever its outcome: the
/// operator asked whether execution would be admissible and got an answer.
/// These codes are only for the cases where no preflight could be attempted.
/// No new `LocalErrorCode`: a cross-kind read fails for the same two reasons a
/// preflight read does -- a closed session, or a store it cannot trust. The
/// desktop translates `preflight_unavailable` at the recent-Receipts seam,
/// because "Beacon could not record the preflight" is false for a Query that
/// records nothing.
fn wire_error_from_recent_receipt(error: crate::RecentReceiptError) -> WireError {
    let code = match error {
        crate::RecentReceiptError::Account(error) => return wire_error_from_account(error),
        crate::RecentReceiptError::InvalidStore | crate::RecentReceiptError::Store(_) => {
            LocalErrorCode::PreflightUnavailable
        }
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_check_preflight(error: CheckPreflightError) -> WireError {
    let code = match error {
        CheckPreflightError::Account(error) => return wire_error_from_account(error),
        CheckPreflightError::ProjectNotFound => LocalErrorCode::ProjectNotFound,
        CheckPreflightError::RepositoryNotBound => LocalErrorCode::RepositoryNotBound,
        CheckPreflightError::InvalidStore
        | CheckPreflightError::Store(_)
        | CheckPreflightError::Json(_) => LocalErrorCode::PreflightUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_sample_project(error: SampleProjectError) -> WireError {
    let code = match error {
        SampleProjectError::Account(error) => return wire_error_from_account(error),
        SampleProjectError::NotInstalled
        | SampleProjectError::UnsafeDestination
        | SampleProjectError::BundleMismatch
        | SampleProjectError::MaterializationFailed
        | SampleProjectError::TamperedInstallation
        | SampleProjectError::InvalidStore
        | SampleProjectError::Store(_)
        | SampleProjectError::Io(_)
        | SampleProjectError::Json(_) => LocalErrorCode::SampleProjectUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

/// An Outcome refusal on the wire, EXHAUSTIVELY -- no wildcard, so a new refusal is a compile error
/// here rather than a silent fall into "unavailable" (blue's P1, and the rule the Policy and Mission
/// arms already carry: each refusal must arrive with its own code).
///
/// `OutcomeAbsent` covers a Mission with no publication AND a Mission in another Workspace, with one
/// code for both (R29.6): a distinct code would confirm to a caller who may not read the Workspace
/// that the record exists.
fn wire_error_from_outcome(error: PublishRefusal) -> WireError {
    let code = match error {
        // An account refusal is the account module's to report, exactly as every other wire
        // mapping does.
        PublishRefusal::Account(error) => return wire_error_from_account(error),
        PublishRefusal::Absent => LocalErrorCode::OutcomeAbsent,
        // Everything below means a stored record did not prove, or a pairing was refused. They are
        // one code on the wire because they are one thing to an operator -- this document cannot be
        // served -- and the detail belongs in the log, not in a renderer string.
        // A document that will not render is the same sentence to an operator: this document
        // cannot be served. The renderer's own refusal is named in the log, not on the wire.
        PublishRefusal::Pdf(_)
        | PublishRefusal::Seam(_)
        | PublishRefusal::NoManifestForCandidate
        | PublishRefusal::Manifest(_)
        | PublishRefusal::ManifestMissionDiffers { .. }
        | PublishRefusal::Completion(_)
        | PublishRefusal::AppendixRequired
        | PublishRefusal::VersionGap { .. }
        | PublishRefusal::AlreadyPublished
        | PublishRefusal::MissionBindingBroken { .. }
        | PublishRefusal::CandidateIsNotMissionScoped { .. }
        | PublishRefusal::QualifyingVerdictNotMeets
        | PublishRefusal::HistoryNotContiguous { .. }
        | PublishRefusal::Unverified(_)
        | PublishRefusal::Store(_) => LocalErrorCode::OutcomeUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_project_policy(error: ProjectPolicyError) -> WireError {
    let code = match error {
        ProjectPolicyError::Account(error) => return wire_error_from_account(error),
        ProjectPolicyError::ProjectNotFound => LocalErrorCode::ProjectNotFound,
        ProjectPolicyError::StaleCharterRevision { .. } => LocalErrorCode::StaleCharterRevision,
        ProjectPolicyError::StalePolicyRevision => LocalErrorCode::StaleProjectPolicy,
        ProjectPolicyError::InvalidRequiredCapabilities
        | ProjectPolicyError::InvalidTrackRecordRequirements => {
            LocalErrorCode::InvalidProjectPolicy
        }
        ProjectPolicyError::UnchangedPolicy => LocalErrorCode::UnchangedProjectPolicy,
        ProjectPolicyError::InvalidStore
        | ProjectPolicyError::Store(_)
        | ProjectPolicyError::Json(_) => LocalErrorCode::ProjectPolicyUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_team(error: TeamError) -> WireError {
    let code = match error {
        TeamError::Account(error) => return wire_error_from_account(error),
        TeamError::ProjectNotFound => LocalErrorCode::ProjectNotFound,
        TeamError::TeamNotFound => LocalErrorCode::TeamNotFound,
        TeamError::InvalidName
        | TeamError::InvalidMembers
        | TeamError::ResidentConfigurationUnavailable => LocalErrorCode::InvalidTeam,
        TeamError::StaleResidentConfiguration => LocalErrorCode::StaleTeamMemberConfiguration,
        TeamError::ResidentIneligible(_) => LocalErrorCode::TeamMemberIneligible,
        TeamError::InvalidStore | TeamError::Store(_) | TeamError::Json(_) => {
            LocalErrorCode::TeamUnavailable
        }
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

/// One closed outward answer for every verification failure, and the account's own semantics kept.
///
/// The real cause never reaches this projection: it stays in the error's `Debug` and `source`, which
/// is where R42 puts driver text, paths and user data.
fn wire_error_from_mission_completion(error: crate::MissionCompletionReadError) -> WireError {
    match error {
        crate::MissionCompletionReadError::Account(error) => wire_error_from_account(error),
        crate::MissionCompletionReadError::Unavailable(_) => WireError {
            code: LocalErrorCode::MissionCompletionUnavailable,
            retry_after_ms: None,
        },
    }
}

/// The completion family's closed outward answer.
///
/// Every arm names a code the caller already has fixed copy for. Two things this deliberately does
/// NOT do: it never forwards the field name inside `MalformedRequest`/`DuplicateSetEntry` (that
/// stays in `Debug` and `source`, R42), and it never calls a malformed identity, digest, tag,
/// integer or duplicated set entry "text over limit" -- a grammar failure disguised as a length
/// failure would send the Operator to shorten text that was never the problem.
fn wire_error_from_completion_command(error: crate::CompletionCommandError) -> WireError {
    let code = match error {
        crate::CompletionCommandError::Account(error) => return wire_error_from_account(error),
        crate::CompletionCommandError::IntentChanged => LocalErrorCode::CompletionIntentChanged,
        crate::CompletionCommandError::AlreadyRecorded => LocalErrorCode::CompletionAlreadyRecorded,
        // B15 F1: its own closed code. Not `CompletionInvalidDetails` -- nothing about the request
        // is invalid, and the caller's next action is a different screen.
        crate::CompletionCommandError::ClassificationRequired => {
            LocalErrorCode::CompletionClassificationRequired
        }
        crate::CompletionCommandError::ResidentNotInAdmissionRoster => {
            LocalErrorCode::CompletionResidentNotInAdmissionRoster
        }
        crate::CompletionCommandError::ConditionCoverageIncomplete => {
            LocalErrorCode::CompletionConditionCoverageIncomplete
        }
        crate::CompletionCommandError::SupportOverLimit => {
            LocalErrorCode::CompletionSupportOverLimit
        }
        crate::CompletionCommandError::TextOverLimit => LocalErrorCode::CompletionTextOverLimit,
        crate::CompletionCommandError::SpendReasonRequired => {
            LocalErrorCode::CompletionSpendReasonRequired
        }
        crate::CompletionCommandError::MalformedRequest(_)
        | crate::CompletionCommandError::DuplicateSetEntry(_) => {
            LocalErrorCode::CompletionInvalidDetails
        }
        // The same code C3's read already uses, with C3's exact sentence: an unverifiable Mission
        // completion is one condition, and the caller knows which operation it asked for.
        crate::CompletionCommandError::Unavailable(_) => {
            LocalErrorCode::MissionCompletionUnavailable
        }
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

/// The classification family's closed outward answer.
///
/// Nine codes plus the account recursion. `MalformedRequest` carries the refused FIELD and
/// `Unavailable` carries the store's own words; neither reaches a caller, and an unreadable ladder is
/// never projected as an absence.
fn wire_error_from_classification(error: crate::ClassificationCommandError) -> WireError {
    let code = match error {
        crate::ClassificationCommandError::Account(error) => return wire_error_from_account(error),
        crate::ClassificationCommandError::StalePolicyRevision => {
            LocalErrorCode::ClassificationStalePolicyRevision
        }
        crate::ClassificationCommandError::NoPolicyPublished => {
            LocalErrorCode::ClassificationNoPolicyPublished
        }
        crate::ClassificationCommandError::AlreadyClassified => {
            LocalErrorCode::ClassificationAlreadyClassified
        }
        crate::ClassificationCommandError::PredecessorNotLatest => {
            LocalErrorCode::ClassificationPredecessorNotLatest
        }
        crate::ClassificationCommandError::PredecessorUnproven => {
            LocalErrorCode::ClassificationPredecessorUnproven
        }
        crate::ClassificationCommandError::VersionCeilingReached => {
            LocalErrorCode::ClassificationVersionCeilingReached
        }
        crate::ClassificationCommandError::TextOverLimit => {
            LocalErrorCode::ClassificationTextOverLimit
        }
        crate::ClassificationCommandError::MalformedRequest(_) => {
            LocalErrorCode::ClassificationInvalidDetails
        }
        crate::ClassificationCommandError::Unavailable(_) => {
            LocalErrorCode::MissionClassificationUnavailable
        }
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

/// The preparation family's closed outward answer, BEFORE the commit.
///
/// Only the three actual owner variants reach a definite code. Everything else -- broken, unverified,
/// irreconcilable, render, store, Artifact, collector, assembler, sources -- is unavailable, because
/// broken evidence is not absence. A cross-Workspace or absent Mission is opaque: it reaches
/// `MissionNotCompleted` at the owner's own query and gets that code, which confirms nothing about
/// existence.
fn wire_error_from_preparation(error: crate::PrepareRefusal) -> WireError {
    let code = match error {
        crate::PrepareRefusal::Account(error) => return wire_error_from_account(error),
        crate::PrepareRefusal::MissionNotCompleted { .. } => LocalErrorCode::OutcomeNotCompleted,
        crate::PrepareRefusal::MissionNotClassified { .. } => LocalErrorCode::OutcomeNotClassified,
        crate::PrepareRefusal::MissionNotClassifiedAtBoundary { .. } => {
            LocalErrorCode::OutcomeNoClassificationAtCompletion
        }
        crate::PrepareRefusal::CrossWorkspace
        | crate::PrepareRefusal::Manifest(_)
        | crate::PrepareRefusal::Completion(_)
        | crate::PrepareRefusal::Classification(_)
        | crate::PrepareRefusal::ClassificationAbsent
        | crate::PrepareRefusal::Irreconcilable { .. }
        | crate::PrepareRefusal::Render(_)
        | crate::PrepareRefusal::Artifact(_)
        | crate::PrepareRefusal::Collector(_)
        | crate::PrepareRefusal::Assembly(_)
        | crate::PrepareRefusal::Sources(_) => LocalErrorCode::OutcomePreparationUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

/// And AFTER the commit: one code for everything, including an account refusal.
///
/// The account recursion is deliberately NOT taken here. A session refusal before the owner ran is a
/// definite answer a caller may act on; the same refusal from a re-read, after the candidate may
/// already have been written, is not. Collapsing it is the honest projection, and the cause survives
/// in the retained fault's `Debug`.
fn wire_error_from_post_preparation(_fault: PostPreparationFault) -> WireError {
    WireError {
        code: LocalErrorCode::OutcomePreparationUnavailable,
        retry_after_ms: None,
    }
}

fn review_refusal(code: LocalErrorCode) -> LocalTransportError {
    LocalTransportError::Remote {
        code,
        retry_after_ms: None,
    }
}

fn review_preview_error(error: crate::CandidateReviewPreviewError) -> LocalTransportError {
    use crate::CandidateReviewPreviewError as E;
    match error {
        E::Context(crate::CandidateEvaluationError::Account(error)) => {
            LocalTransportError::Account(error)
        }
        E::MissionMismatch => review_refusal(LocalErrorCode::ReviewMissionMismatch),
        E::SelfReview => review_refusal(LocalErrorCode::ReviewSelfRefused),
        E::ReviewerNotAdmitted => review_refusal(LocalErrorCode::ReviewReviewerNotAdmitted),
        E::EvidenceUnavailable | E::Context(_) => {
            review_refusal(LocalErrorCode::ReviewEvidenceUnavailable)
        }
    }
}

fn evaluation_request_error(error: EvaluationRequestError) -> LocalTransportError {
    use EvaluationRequestError as E;
    review_refusal(match error {
        E::Account(error) => return LocalTransportError::Account(error),
        E::PolicyUnresolved => LocalErrorCode::EvaluationRequestPolicyUnresolved,
        E::CandidateNotFound => LocalErrorCode::OutcomeCandidateNotFound,
        E::SelfReview => LocalErrorCode::ReviewSelfRefused,
        E::ReviewerNotAdmitted => LocalErrorCode::ReviewReviewerNotAdmitted,
        E::KeyConflict => LocalErrorCode::EvaluationRequestKeyConflict,
        E::Paused => LocalErrorCode::EvaluationRequestPaused,
        E::ConcurrencyReached => LocalErrorCode::EvaluationRequestConcurrencyReached,
        E::UnresolvedAttempt => LocalErrorCode::EvaluationRequestUnresolvedAttempt,
        E::AttemptNotFound => LocalErrorCode::EvaluationAttemptNotFound,
        E::EvidenceUnavailable => LocalErrorCode::ReviewEvidenceUnavailable,
        #[cfg(feature = "synthetic-evaluation-trial")]
        E::TrialLeaseExpired => LocalErrorCode::ReviewEvidenceUnavailable,
    })
}

/// The candidate document read: absence is answerable at the FIRST manifest read and nowhere else.
///
/// `Absent` and `CrossWorkspace` at that first read are ONE answer, deliberately. The owner's
/// `verified_manifest_within` selects on the digest alone and only then compares the stored Workspace
/// (`outcome_store.rs:549-584`), so it returns two DISTINCT refusals -- opacity here is NOT a property
/// of the SQL, and an implementation that let `CrossWorkspace` fall through to `unavailable` would
/// answer a different code for a foreign Workspace's real manifest than for a digest that never
/// existed. That difference is a probeable disclosure that a manifest exists somewhere in this
/// installation, so this transport collapses it. Which one actually happened survives in `Debug`.
///
/// Everything at the `candidate()` stage is unavailable, absence-shaped refusals included: a manifest
/// that vanished between two independent reads, or an Artifact missing behind a verified manifest, is
/// a store disagreeing with itself rather than an absence a caller may act on.
///
/// Account refusals keep their own codes at EITHER stage. This is a read: nothing was written, so
/// there is no post-write uncertainty to collapse them into.
fn candidate_recall_transport_error(error: CandidateRecallRefusal) -> LocalTransportError {
    match error {
        CandidateRecallRefusal::CursorNotFound => LocalTransportError::Remote {
            code: LocalErrorCode::OutcomeCandidateNotFound,
            retry_after_ms: None,
        },
        CandidateRecallRefusal::Account(error) => LocalTransportError::Account(error),
        CandidateRecallRefusal::Mission(error) => LocalTransportError::Mission(error),
        // Once scoped enumeration selected a row, absence in the owning reader is a proof
        // failure (unavailable), not a standalone manifest lookup that can answer not found.
        CandidateRecallRefusal::Evidence(error) => {
            LocalTransportError::OutcomeCandidateDocument(CandidateDocumentFault::Candidate(error))
        }
        CandidateRecallRefusal::ReadLimit | CandidateRecallRefusal::ScopeMismatch => {
            LocalTransportError::Remote {
                code: LocalErrorCode::OutcomeCandidateUnavailable,
                retry_after_ms: None,
            }
        }
    }
}

fn wire_error_from_candidate_document(fault: CandidateDocumentFault) -> WireError {
    let code = match fault {
        CandidateDocumentFault::Manifest(crate::PrepareRefusal::Account(error))
        | CandidateDocumentFault::Candidate(crate::PrepareRefusal::Account(error)) => {
            return wire_error_from_account(error);
        }
        CandidateDocumentFault::Manifest(crate::PrepareRefusal::Manifest(
            crate::ManifestStoreRefusal::Absent | crate::ManifestStoreRefusal::CrossWorkspace,
        )) => LocalErrorCode::OutcomeCandidateNotFound,
        CandidateDocumentFault::Manifest(_)
        | CandidateDocumentFault::Candidate(_)
        | CandidateDocumentFault::Identity { .. }
        | CandidateDocumentFault::Content { .. } => LocalErrorCode::OutcomeCandidateUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_mission(error: MissionError) -> WireError {
    let code = match error {
        MissionError::Account(error) => return wire_error_from_account(error),
        MissionError::ProjectNotFound => LocalErrorCode::ProjectNotFound,
        MissionError::TeamNotFound => LocalErrorCode::TeamNotFound,
        MissionError::MissionNotFound => LocalErrorCode::MissionNotFound,
        MissionError::StaleCharterRevision { .. } => LocalErrorCode::StaleCharterRevision,
        MissionError::InvalidDesiredOutcome
        | MissionError::InvalidSuccessConditions
        | MissionError::InvalidConstraint
        | MissionError::InvalidProhibition
        | MissionError::DuplicateMissionEntry
        | MissionError::InvalidMembers => LocalErrorCode::InvalidMission,
        MissionError::StaleTeamEligibility => LocalErrorCode::StaleMissionTeam,
        MissionError::ResidentIneligible(_) => LocalErrorCode::MissionMemberIneligible,
        MissionError::InvalidStore | MissionError::Store(_) | MissionError::Json(_) => {
            LocalErrorCode::MissionUnavailable
        }
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_starter(error: StarterOrganizationError) -> WireError {
    let code = match error {
        StarterOrganizationError::Account(error) => return wire_error_from_account(error),
        StarterOrganizationError::UnsupportedProposalVersion => {
            LocalErrorCode::UnsupportedStarterProposal
        }
        StarterOrganizationError::EmptyRoster
        | StarterOrganizationError::DuplicateRole
        | StarterOrganizationError::InvalidDisplayName => LocalErrorCode::InvalidStarterRoster,
        StarterOrganizationError::DecisionAlreadyRecorded => {
            LocalErrorCode::StarterDecisionRecorded
        }
        StarterOrganizationError::InvalidStore
        | StarterOrganizationError::Store(_)
        | StarterOrganizationError::Json(_) => LocalErrorCode::StarterOrganizationUnavailable,
    };
    WireError {
        code,
        retry_after_ms: None,
    }
}

fn wire_error_from_account(error: OperatorAccountError) -> WireError {
    let (code, retry_after_ms) = match error {
        OperatorAccountError::PasswordTooShort => (LocalErrorCode::PasswordTooShort, None),
        OperatorAccountError::PasswordTooLong => (LocalErrorCode::PasswordTooLong, None),
        OperatorAccountError::PasswordConfirmationMismatch => {
            (LocalErrorCode::PasswordConfirmationMismatch, None)
        }
        OperatorAccountError::RecoveryNotConfirmed => (LocalErrorCode::RecoveryNotConfirmed, None),
        OperatorAccountError::SetupNotStarted => (LocalErrorCode::SetupNotStarted, None),
        OperatorAccountError::AccountAlreadyExists => (LocalErrorCode::AccountAlreadyExists, None),
        OperatorAccountError::AccountMissing => (LocalErrorCode::AccountMissing, None),
        OperatorAccountError::AuthenticationFailed => (LocalErrorCode::AuthenticationFailed, None),
        OperatorAccountError::AuthenticationThrottled { retry_after_ms } => (
            LocalErrorCode::AuthenticationThrottled,
            Some(retry_after_ms),
        ),
        OperatorAccountError::CredentialDisabled => (LocalErrorCode::CredentialDisabled, None),
        OperatorAccountError::RemotePasswordNotAllowed => {
            (LocalErrorCode::RemotePasswordNotAllowed, None)
        }
        OperatorAccountError::NotAuthenticated => (LocalErrorCode::NotAuthenticated, None),
        OperatorAccountError::InvalidSessionTimeout => {
            (LocalErrorCode::InvalidSessionTimeout, None)
        }
        // Was `_`. Same five inputs, same result; a new account fault now has to be classified
        // here rather than inheriting "the account service is unavailable" by default.
        OperatorAccountError::CredentialProcessing
        | OperatorAccountError::InvalidStore
        | OperatorAccountError::ClockBeforeUnixEpoch
        | OperatorAccountError::Store(_)
        | OperatorAccountError::StateUnavailable => {
            (LocalErrorCode::AccountServiceUnavailable, None)
        }
    };
    WireError {
        code,
        retry_after_ms,
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;

    use uuid::Uuid;

    use super::{
        CandidateDocumentFault, DigestEnvelopeDto, ExportedOutcome, LocalCommand, LocalErrorCode,
        LocalResult, LocalServerConfig, LocalSupervisorClient, LocalSupervisorServer,
        LocalTransportError, MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES,
        MAX_COMPLETION_PREVIEW_RESPONSE_BYTES, MAX_COMPLETION_REQUEST_BYTES, MAX_MESSAGE_BYTES,
        OUTCOME_DOCUMENT_RESPONSE_BYTES, OutcomeCandidateDocumentDto, PROTOCOL_VERSION,
        PostPreparationFault, PreparedOutcomeCandidateDto, RequestEnvelope, ResponseEnvelope,
        WireError, WireSecret, accepts_completion_sized_request, initialize_local_auth_token,
        load_local_auth_token, response_from_transport_error, response_max,
    };
    use crate::outcome::MalformedOutcome;
    use crate::outcome_assembler::{AssemblyRefusal, SourcesRefusal};
    use crate::outcome_collector::CollectorRefusal;
    use crate::outcome_pdf::PdfRefusal;
    use crate::outcome_store::ManifestStoreRefusal;
    use crate::outcome_typst::TypstRefusal;
    use crate::publication_seam::PublicationSeamRefusal;
    use crate::{
        ArtifactError, CandidateError, ClassificationEventError, ClassificationEventField,
        ClassificationStoreError, CompletionReadRefusal, EvaluationError,
        LocalModelActivationError, MalformedClassification, PredecessorFault, ProposalError,
        RulingError, StartupPass, SupervisorError, TotalsMismatch,
    };
    use crate::{
        CheckPreflightError, LocalModelEndpoint, MissionError, OperatorAccountError, ProjectError,
        ProjectPolicyError, ProjectRepositoryError, PublishRefusal, ResidentConfigurationError,
        ResidentLifecycleError, ResourceDiscoveryError, SampleProjectError,
        SampleProjectInstallOutcome, SampleProjectStatus, SecretString, StarterOrganizationError,
        TeamError,
    };

    // ---------------------------------------------------------------------------------------
    // B16 -- the two boundaries, measured on the ACTUAL types and the ACTUAL server read.
    // ---------------------------------------------------------------------------------------

    #[test]
    fn review_preview_closes_the_dto_and_refuses_a_frame_that_cannot_fit() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/review-preview.json");
        let fixture: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        let raw = &fixture["selected"]["response"];
        let preview: super::ReviewPreviewDto = serde_json::from_value(raw.clone()).unwrap();
        let encode = |preview| {
            ResponseEnvelope {
                protocol: PROTOCOL_VERSION,
                result: Some(LocalResult::ReviewPreview { preview }),
                error: None,
            }
            .encode()
            .unwrap()
        };
        let valid: serde_json::Value = serde_json::from_slice(&encode(preview.clone())).unwrap();
        assert_eq!(&valid["result"]["preview"], raw);
        let mut widened = raw.clone();
        widened["reviewers"][0]["endpoint"] = serde_json::json!("private");
        assert!(serde_json::from_value::<super::ReviewPreviewDto>(widened).is_err());
        let mut missing = raw.clone();
        missing
            .as_object_mut()
            .unwrap()
            .remove("prospectiveReviewerId");
        assert!(serde_json::from_value::<super::ReviewPreviewDto>(missing).is_err());
        let mut unknown = raw.clone();
        unknown["eligibility"] = serde_json::json!("eligible");
        assert!(serde_json::from_value::<super::ReviewPreviewDto>(unknown).is_err());
        let mut misleading_history = raw.clone();
        misleading_history["requestHistory"] = serde_json::json!("delivered");
        assert!(serde_json::from_value::<super::ReviewPreviewDto>(misleading_history).is_err());
        let mut missing_history = raw.clone();
        missing_history
            .as_object_mut()
            .unwrap()
            .remove("requestHistory");
        assert!(serde_json::from_value::<super::ReviewPreviewDto>(missing_history).is_err());

        let mut too_large = preview;
        too_large.evidence[0].record_identity = "x".repeat(MAX_MESSAGE_BYTES as usize);
        let refusal: serde_json::Value = serde_json::from_slice(&encode(too_large)).unwrap();
        assert_eq!(
            refusal,
            serde_json::json!({"protocol":1,"result":null,"error":{"code":"review_evidence_unavailable","retry_after_ms":null}})
        );
    }

    /// The owner's closed value domain, written here as independent literals.
    ///
    /// Not imported from `artifact.rs`: if a future change moves any of these, this test must
    /// raise the contract question rather than silently agree with the new value.
    const B16_ALGORITHM: &str = "sha256";
    const B16_CANONICALIZER: &str = "beacon.artifact.v1";
    const B16_MEDIA_TYPE: &str = "text/markdown; charset=utf-8";

    /// A maximum-domain response built through the REAL `ResponseEnvelope` / `LocalResult` /
    /// `ExportedOutcome`, so changing their serializer cannot leave a copied JSON fixture green.
    ///
    /// `ExportedOutcome` has private fields and gains no test constructor: it is produced through
    /// its own `Deserialize`. The body is `body_len` bytes of `255` -- **synthetic**, chosen to be
    /// the widest each element can serialise, and NOT owner-minted Markdown.
    fn b16_max_domain_response(body_len: usize) -> Vec<u8> {
        let mut document = String::from("{\"bytes\":[");
        for index in 0..body_len {
            if index > 0 {
                document.push(',');
            }
            document.push_str("255");
        }
        document.push_str(&format!(
            "],\"digest\":{{\"algorithm\":\"{B16_ALGORITHM}\",\"canonicalizer\":\"{B16_CANONICALIZER}\",\"value\":\"{}\"}},\"publicationVersion\":{},\"publicationVersionCount\":{},\"mediaType\":\"{B16_MEDIA_TYPE}\"}}",
            "0".repeat(64),
            u32::MAX,
            u32::MAX,
        ));
        let document: ExportedOutcome =
            serde_json::from_str(&document).expect("B16.UNIT: the real ExportedOutcome decodes");
        let envelope = ResponseEnvelope {
            protocol: PROTOCOL_VERSION,
            result: Some(LocalResult::OutcomeDocument { document }),
            error: None,
        };
        serde_json::to_vec(&envelope).expect("B16.UNIT: the real envelope serialises")
    }

    #[test]
    fn b16_the_real_maximum_domain_response_is_exactly_the_outcome_ceiling() {
        let at_bound = b16_max_domain_response(1024 * 1024);
        // Independent literal: not recomputed from the constant the source uses.
        assert_eq!(
            at_bound.len(),
            4_194_647,
            "B16.OUTCOME.MAX_DOMAIN_FITS: the real types' maximum-domain size"
        );
        assert_eq!(
            OUTCOME_DOCUMENT_RESPONSE_BYTES, 4_194_647,
            "B16.OUTCOME.MAX_DOMAIN_FITS: the ceiling admits exactly that"
        );
    }

    #[test]
    fn b16_one_byte_over_the_ceiling_remains_valid_json() {
        // Exactly one byte over, and still valid JSON: one trailing ASCII space, which serde
        // accepts. A malformed suffix would refuse for parsing, proving nothing about the bound.
        let mut over = b16_max_domain_response(1024 * 1024);
        over.push(b' ');
        assert_eq!(
            over.len(),
            4_194_648,
            "B16.OUTCOME.RESPONSE_REMAINS_BOUNDED: exactly +1"
        );
        assert!(
            serde_json::from_slice::<ResponseEnvelope>(&over).is_ok(),
            "B16.OUTCOME.RESPONSE_REMAINS_BOUNDED: the +1 body must be valid JSON"
        );
        // This proves fixture validity. The integration test sends this shape through the
        // actual client and requires its Protocol refusal; arithmetic alone cannot prove that.
    }

    /// The decisive incoming-bound bar: the ACTUAL `read_request`, over a real socket.
    ///
    /// The public client can only observe `BrokenPipe` here, which an unrelated IO failure would
    /// also produce -- that is why this calls the server's own read directly and names its cause.
    #[test]
    fn b16_the_server_request_bound_refuses_an_oversized_valid_request() {
        use std::io::Write;
        use std::os::unix::net::UnixStream;

        let root = std::env::temp_dir().join(format!("b16-req-{}", Uuid::new_v4().simple()));
        fs::create_dir(&root).unwrap();
        struct Scratch(std::path::PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                if let Err(error) = fs::remove_dir_all(&self.0) {
                    if !std::thread::panicking() {
                        panic!("B16.REQUEST.SCRATCH_REMOVED: {error}");
                    }
                    eprintln!("B16.REQUEST.SCRATCH_REMOVED during unwind: {error}");
                }
            }
        }
        let _scratch = Scratch(root.clone());
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let token_path = root.join("beacond.token");
        initialize_local_auth_token(&token_path).unwrap();
        let server = LocalSupervisorServer::bind(LocalServerConfig {
            store_path: root.join("beacon.sqlite3"),
            initial_workspace_name: "Personal".to_owned(),
            socket_path: root.join("beacond.sock"),
            auth_token_path: token_path.clone(),
            lock_path: root.join("beacond.lock"),
            local_model_endpoint: LocalModelEndpoint::ollama_default(),
        })
        .unwrap();

        let request_of = |residents: usize| {
            let token = load_local_auth_token(&token_path).unwrap();
            serde_json::to_vec(&RequestEnvelope {
                protocol: PROTOCOL_VERSION,
                token: WireSecret(token.encode()),
                command: LocalCommand::AcceptStarterOrganization {
                    proposal_version: 1,
                    residents: (0..residents)
                        .map(|index| crate::StarterResidentDraft {
                            role: crate::StarterRole::Builder,
                            display_name: Some(format!("Resident {index} {}", "n".repeat(24))),
                        })
                        .collect(),
                },
            })
            .unwrap()
        };

        let read_back = |payload: Vec<u8>| {
            let (mut writer, mut reader) = UnixStream::pair().unwrap();
            let sent = std::thread::spawn(move || {
                let outcome = writer.write_all(&payload);
                let _ = writer.shutdown(std::net::Shutdown::Write);
                outcome
            });
            let read = server.read_request(&mut reader);
            // `read_request` stops at `MAX_MESSAGE_BYTES + 1`, so an oversized payload leaves the
            // writer blocked with nobody draining. Dropping the reader breaks the pipe and lets it
            // wake with EPIPE; without this the join never returns -- the first version hung here.
            drop(reader);
            // The writer's own result is reported, never swallowed: a large payload legitimately
            // ends in BrokenPipe once the reader stops, and that is the WRITER's verdict.
            let write_result = sent.join().unwrap();
            (read, write_result)
        };

        // Control: a small, valid request of the same shape decodes.
        let small = request_of(1);
        assert!(small.len() as u64 <= MAX_MESSAGE_BYTES);
        let (control, control_write) = read_back(small);
        // `LocalCommand` has no `Debug`, so the message reports the shape rather than the value.
        println!("B16.REQUEST.control_writer_verdict = {control_write:?}");
        assert!(
            matches!(control, Ok(LocalCommand::AcceptStarterOrganization { .. })),
            "B16.REQUEST.BOUND_UNCHANGED: the small control request must decode"
        );

        // The same valid shape, over the bound: refused by the request bound itself.
        let large = request_of(4_000);
        assert!(
            large.len() as u64 > MAX_MESSAGE_BYTES,
            "the fixture must exceed the request bound, got {}",
            large.len()
        );
        let (refused, large_write) = read_back(large);
        println!("B16.REQUEST.writer_verdict = {large_write:?}");
        assert!(
            matches!(refused, Err(LocalTransportError::Protocol)),
            "B16.REQUEST.BOUND_UNCHANGED: an oversized valid request must be refused as Protocol"
        );
    }

    #[test]
    fn sample_project_query_and_command_are_authenticated_over_local_transport() {
        let root =
            std::env::temp_dir().join(format!("beacond-sample-transport-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let store_path = root.join("beacon.sqlite3");
        let socket_path = root.join("beacond.sock");
        let token_path = root.join("beacond.token");
        let lock_path = root.join("beacond.lock");
        initialize_local_auth_token(&token_path).unwrap();
        let server = LocalSupervisorServer::bind(LocalServerConfig {
            store_path,
            initial_workspace_name: "Personal".to_owned(),
            socket_path: socket_path.clone(),
            auth_token_path: token_path.clone(),
            lock_path,
            local_model_endpoint: LocalModelEndpoint::ollama_default(),
        })
        .unwrap();
        let running = Arc::new(AtomicBool::new(true));
        let thread_running = Arc::clone(&running);
        let server_thread = thread::spawn(move || server.serve_until(thread_running).unwrap());
        let client = LocalSupervisorClient::connect(&socket_path, &token_path).unwrap();

        assert!(matches!(
            client.sample_project_status(),
            Err(LocalTransportError::Remote {
                code: LocalErrorCode::NotAuthenticated,
                ..
            })
        ));
        assert!(matches!(
            client.install_sample_project(),
            Err(LocalTransportError::Remote {
                code: LocalErrorCode::NotAuthenticated,
                ..
            })
        ));
        client
            .begin_password_setup(
                SecretString::new("a long local passphrase".to_owned()),
                SecretString::new("a long local passphrase".to_owned()),
            )
            .unwrap();
        client.complete_operator_setup(true).unwrap();
        assert!(matches!(
            client.sample_project_status().unwrap(),
            SampleProjectStatus::Available { .. }
        ));
        let installed = client.install_sample_project().unwrap();
        assert_eq!(installed.outcome, SampleProjectInstallOutcome::Installed);

        running.store(false, Ordering::Release);
        server_thread.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    /// A command slower than the default deadline is ANSWERED, not reported as a broken socket.
    ///
    /// R41.4. `CLIENT_RESPONSE_TIMEOUT` is a socket read timeout, so when it expires the client
    /// gets `EAGAIN` -- `Io(WouldBlock)` -- while the supervisor is still working, and the desktop
    /// flattens that to `account_service_unavailable`. Four recorded flakes, all on
    /// `InstallSampleProject`, the one command that copies a tree and runs `git`.
    ///
    /// # Two peers, because the two arms need different things
    ///
    /// The install arm needs an answer that arrives late: the stub waits 7.5 s, past the default
    /// deadline and far inside the slow one, then replies.
    ///
    /// The ordinary arm needs the client's read to end for exactly one reason, and astra's cold
    /// read caught the first version measuring the wrong interval. A stub that replies on a timer
    /// starts that timer when it finishes READING the request, while the client's budget starts at
    /// its own blocking read -- so any pause between the two (astra's probe uses 700 ms) leaves the
    /// answer arriving INSIDE the budget and flips "it still times out" into a pass for the wrong
    /// reason. The second peer therefore never replies at all. It holds the connection open, so the
    /// read can only end by `SO_RCVTIMEO`, and the assertion holds however the scheduler behaves.
    #[test]
    fn a_command_slower_than_the_default_deadline_is_answered_not_refused() {
        use std::io::{Read as _, Write as _};
        use std::os::unix::net::{UnixListener, UnixStream};

        /// Cleans up even when an assertion unwinds -- a failing run used to leave its socket
        /// directory behind (astra's note).
        struct Scratch(std::path::PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let root = std::env::temp_dir().join(format!("beacond-slow-command-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let scratch = Scratch(root.clone());
        let socket_path = root.join("supervisor.sock");
        let token_path = root.join("auth.token");
        super::initialize_local_auth_token(&token_path).unwrap();

        // The constant reaches the socket as a READ timeout. Everything below rests on that, so it
        // is read back from the kernel rather than assumed (astra's probe does the same).
        let (probe, _probe_peer) = UnixStream::pair().unwrap();
        super::configure_stream_deadlines(&probe, super::CLIENT_RESPONSE_TIMEOUT).unwrap();
        assert_eq!(
            probe.read_timeout().unwrap(),
            Some(super::CLIENT_RESPONSE_TIMEOUT),
            "the default deadline is not the socket's read timeout"
        );

        let listener = UnixListener::bind(&socket_path).unwrap();
        let holding = Arc::new(AtomicBool::new(true));
        let stub_holding = Arc::clone(&holding);
        let stub = thread::spawn(move || {
            // First connection: the install. Answer late, but answer.
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            stream.read_to_end(&mut request).unwrap();
            thread::sleep(std::time::Duration::from_millis(7_500));
            let response = super::ResponseEnvelope {
                protocol: super::PROTOCOL_VERSION,
                result: None,
                error: Some(super::WireError {
                    code: LocalErrorCode::AccountMissing,
                    retry_after_ms: None,
                }),
            };
            let _ = stream.write_all(&serde_json::to_vec(&response).unwrap());
            drop(stream);

            // Second connection: read the request and NEVER reply, holding it open so the client's
            // read can end only by its own deadline.
            let (held, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            (&held).read_to_end(&mut request).unwrap();
            while stub_holding.load(Ordering::Acquire) {
                thread::sleep(std::time::Duration::from_millis(25));
            }
            drop(held);
        });

        let client = LocalSupervisorClient::connect(&socket_path, &token_path).unwrap();

        // The slow command waits, and comes back with the server's own answer.
        assert!(
            matches!(
                client.install_sample_project(),
                Err(LocalTransportError::Remote {
                    code: LocalErrorCode::AccountMissing,
                    ..
                })
            ),
            "the install did not survive its own deadline"
        );

        // The ordinary command against a peer that never answers gives up on its own deadline --
        // which is what says the longer budget is scoped to the slow command rather than relaxing
        // every deadline.
        let ordinary = client.sample_project_status();
        holding.store(false, Ordering::Release);
        assert!(
            matches!(
                ordinary,
                Err(LocalTransportError::Io(ref error)) if error.kind() == std::io::ErrorKind::WouldBlock
            ),
            "the default deadline was relaxed for every command, not just the slow one: \
             {ordinary:?}"
        );

        stub.join().unwrap();
        drop(scratch);
    }

    /// Every arm of the wire vocabulary, read out of this file's own source.
    fn command_vocabulary(source: &str) -> Vec<&str> {
        source
            .split("enum LocalCommand {")
            .nth(1)
            .expect("the wire vocabulary is an enum in this file")
            .split("\n}")
            .next()
            .expect("the enum closes")
            .lines()
            .map(str::trim)
            .filter(|line| line.ends_with(',') || line.ends_with(" {"))
            .collect()
    }

    /// Is any arm a way to reach dispatch, Pause or Resume?
    fn reaches_dispatch(arms: &[&str]) -> Option<String> {
        arms.iter()
            .find(|arm| {
                let lowered = arm.to_lowercase();
                lowered.contains("dispatch")
                    || lowered.contains("pause")
                    || lowered.contains("resume")
            })
            .map(|arm| (*arm).to_owned())
    }

    #[test]
    fn no_transport_command_can_reach_dispatch_or_pause() {
        // ADR 0039 requires dispatch to be reachable only from one named Operator surface, and this
        // build exposes none. The executable inventory is the wire vocabulary itself: without it,
        // adding a `Dispatch` arm would be a silent widening of what can mutate a repository -- the
        // absence is true today and would be unguarded tomorrow (gpt1). Pause is included because
        // it gates dispatch, and a remote Resume would be a remote way past that gate.
        let arms = command_vocabulary(include_str!("local_transport.rs"));
        assert!(arms.len() > 20, "the inventory did not find the vocabulary");
        assert_eq!(reaches_dispatch(&arms), None);
    }

    #[test]
    fn fixture_closure_wire_is_feature_closed_and_requires_explicit_confirmation_field() {
        let attempt = "d247eafe-04b9-43b2-bbf5-7718edb97f6e";
        let inspect = serde_json::json!({
            "name": "inspect_candidate_evaluation_loss", "attemptId": attempt,
        });
        let close = serde_json::json!({
            "name": "close_candidate_evaluation_loss", "attemptId": attempt,
            "observedLossDigest": "1".repeat(64), "reason": "I accept uncertainty", "confirmed": true,
        });
        assert_eq!(
            serde_json::from_value::<LocalCommand>(inspect).is_ok(),
            cfg!(feature = "synthetic-evaluation-trial")
        );
        assert_eq!(
            serde_json::from_value::<LocalCommand>(close.clone()).is_ok(),
            cfg!(feature = "synthetic-evaluation-trial")
        );
        let mut implicit = close;
        implicit.as_object_mut().unwrap().remove("confirmed");
        assert!(serde_json::from_value::<LocalCommand>(implicit).is_err());
    }

    #[test]
    fn the_surface_inventory_would_notice_a_dispatch_arm() {
        // The inventory's own control. Mutating the real enum cannot demonstrate this -- every
        // exhaustive match in the crate would stop compiling first -- so the predicate is exercised
        // against a synthetic vocabulary instead.
        let synthetic =
            "enum LocalCommand {\n    Status,\n    DispatchProposal { ruling: String },\n}\n";
        let arms = command_vocabulary(synthetic);
        assert_eq!(arms.len(), 2);
        assert_eq!(
            reaches_dispatch(&arms).as_deref(),
            Some("DispatchProposal { ruling: String },")
        );

        // And Resume, for the same reason.
        let synthetic = "enum LocalCommand {\n    Status,\n    ResumeWork,\n}\n";
        assert_eq!(
            reaches_dispatch(&command_vocabulary(synthetic)).as_deref(),
            Some("ResumeWork,")
        );
    }

    // -------------------------------------------------------------------------------------
    // R42 slice 2, commit 2: the transport's caller-facing text is closed.
    // -------------------------------------------------------------------------------------

    /// Two fixed synthetic markers, each placed before any newline so that "is it in the line"
    /// is a substring question and never an escaping question.
    const NEEDLE_A: &str = "R42S2_PRIVATE_A";
    /// The field name a malformed/duplicate completion refusal carries. A needle, not a message: an
    /// outward line or wire code containing it would be the owner's private diagnostic escaping.
    const NEEDLE_FIELD: &str = "R42S2_PRIVATE_FIELD";

    /// A real `Utf8Error` from a real failed decode. The bytes are assembled at run time because an
    /// invalid literal is a clippy error -- and because a literal would read as a constant rather than
    /// as what this is: the outcome of actually trying to decode something that is not text.
    fn not_utf8() -> std::str::Utf8Error {
        let bytes = vec![0x66_u8, 0xff];
        std::str::from_utf8(&bytes).expect_err("the fixture bytes are not UTF-8")
    }

    /// A post-commit read that refused on the ACCOUNT. Test scaffolding: the closed tables use it so
    /// the eighteen account children are exercised THROUGH the post-commit arm rather than asserted
    /// once, and production has no reason to construct one.
    fn post_read_account(cause: OperatorAccountError) -> PostPreparationFault {
        PostPreparationFault::Read(crate::PrepareRefusal::Account(cause))
    }
    const NEEDLE_B: &str = "R42S2_PRIVATE_B";

    /// Approved numeric context, chosen here before any error is built and pairwise distinct so a
    /// swapped pair cannot pass.
    const FIRST_EXPECTED: u32 = 7;
    const FIRST_CURRENT: u32 = 11;
    const SECOND_EXPECTED: u32 = 13;
    const SECOND_CURRENT: u32 = 17;
    const THROTTLE_MS: u64 = 4242;

    fn payload_a() -> String {
        format!("{NEEDLE_A} /home/example/private.txt column=private_column\r\nsecond-line")
    }

    fn payload_b() -> String {
        format!("{NEEDLE_B} /home/example/other.txt column=other_column\r\nsecond-line")
    }

    fn driver_error(needle: &str) -> rusqlite::Error {
        rusqlite::Error::InvalidParameterName(format!("{needle} :private_binding"))
    }

    fn io_error(needle: &str) -> std::io::Error {
        std::io::Error::other(format!("{needle} /home/example/private.txt"))
    }

    fn json_error(needle: &str) -> serde_json::Error {
        serde::de::Error::custom(format!("{needle} /home/example/private.txt"))
    }

    /// One declarative row table per vocabulary, expanded into BOTH the exhaustive expected match
    /// and the constructed fixtures. Wildcard-free: a new variant anywhere in this tree fails to
    /// compile here until its row supplies a constructor, an independently written expected
    /// literal, and its declared markers. No table reads a production `Display` or `name()`.
    macro_rules! closed_table {
        (
            $expected_fn:ident / $rows_fn:ident : $ty:path,
            $( $case:literal | $pattern:pat => $line:expr , $build:expr , $markers:expr ; )+
        ) => {
            fn $expected_fn(value: &$ty) -> (&'static str, String) {
                match value {
                    $( $pattern => ($case, String::from($line)), )+
                }
            }

            #[allow(dead_code)]
            fn $rows_fn() -> Vec<(&'static str, $ty, &'static [&'static str])> {
                vec![$(($case, $build, $markers)),+]
            }
        };
    }

    // ---- generated child tables ----
    closed_table! {
        expected_account / account_rows: OperatorAccountError,
        "PasswordTooShort" | OperatorAccountError::PasswordTooShort
            => "PasswordTooShort",
            OperatorAccountError::PasswordTooShort, &[];
        "PasswordTooLong" | OperatorAccountError::PasswordTooLong
            => "PasswordTooLong",
            OperatorAccountError::PasswordTooLong, &[];
        "PasswordConfirmationMismatch" | OperatorAccountError::PasswordConfirmationMismatch
            => "PasswordConfirmationMismatch",
            OperatorAccountError::PasswordConfirmationMismatch, &[];
        "RecoveryNotConfirmed" | OperatorAccountError::RecoveryNotConfirmed
            => "RecoveryNotConfirmed",
            OperatorAccountError::RecoveryNotConfirmed, &[];
        "SetupNotStarted" | OperatorAccountError::SetupNotStarted
            => "SetupNotStarted",
            OperatorAccountError::SetupNotStarted, &[];
        "AccountAlreadyExists" | OperatorAccountError::AccountAlreadyExists
            => "AccountAlreadyExists",
            OperatorAccountError::AccountAlreadyExists, &[];
        "AccountMissing" | OperatorAccountError::AccountMissing
            => "AccountMissing",
            OperatorAccountError::AccountMissing, &[];
        "AuthenticationFailed" | OperatorAccountError::AuthenticationFailed
            => "AuthenticationFailed",
            OperatorAccountError::AuthenticationFailed, &[];
        "AuthenticationThrottled" | OperatorAccountError::AuthenticationThrottled { .. }
            => "AuthenticationThrottled",
            OperatorAccountError::AuthenticationThrottled { retry_after_ms: THROTTLE_MS }, &[];
        "CredentialDisabled" | OperatorAccountError::CredentialDisabled
            => "CredentialDisabled",
            OperatorAccountError::CredentialDisabled, &[];
        "RemotePasswordNotAllowed" | OperatorAccountError::RemotePasswordNotAllowed
            => "RemotePasswordNotAllowed",
            OperatorAccountError::RemotePasswordNotAllowed, &[];
        "NotAuthenticated" | OperatorAccountError::NotAuthenticated
            => "NotAuthenticated",
            OperatorAccountError::NotAuthenticated, &[];
        "InvalidSessionTimeout" | OperatorAccountError::InvalidSessionTimeout
            => "InvalidSessionTimeout",
            OperatorAccountError::InvalidSessionTimeout, &[];
        "CredentialProcessing" | OperatorAccountError::CredentialProcessing
            => "CredentialProcessing",
            OperatorAccountError::CredentialProcessing, &[];
        "InvalidStore" | OperatorAccountError::InvalidStore
            => "InvalidStore",
            OperatorAccountError::InvalidStore, &[];
        "ClockBeforeUnixEpoch" | OperatorAccountError::ClockBeforeUnixEpoch
            => "ClockBeforeUnixEpoch",
            OperatorAccountError::ClockBeforeUnixEpoch, &[];
        "Store" | OperatorAccountError::Store(_)
            => "Store",
            OperatorAccountError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "StateUnavailable" | OperatorAccountError::StateUnavailable
            => "StateUnavailable",
            OperatorAccountError::StateUnavailable, &[];
    }

    closed_table! {
        expected_draft / draft_rows: crate::InvalidRepositoryDraft,
        "Source" | crate::InvalidRepositoryDraft::Source
            => "Source", crate::InvalidRepositoryDraft::Source, &[];
        "BaseRevision" | crate::InvalidRepositoryDraft::BaseRevision
            => "BaseRevision", crate::InvalidRepositoryDraft::BaseRevision, &[];
        "DeclaredChecks" | crate::InvalidRepositoryDraft::DeclaredChecks
            => "DeclaredChecks", crate::InvalidRepositoryDraft::DeclaredChecks, &[];
    }

    closed_table! {
        expected_starter / starter_rows: StarterOrganizationError,
        "Account" | StarterOrganizationError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            StarterOrganizationError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "UnsupportedProposalVersion" | StarterOrganizationError::UnsupportedProposalVersion
            => "UnsupportedProposalVersion",
            StarterOrganizationError::UnsupportedProposalVersion, &[];
        "EmptyRoster" | StarterOrganizationError::EmptyRoster
            => "EmptyRoster",
            StarterOrganizationError::EmptyRoster, &[];
        "DuplicateRole" | StarterOrganizationError::DuplicateRole
            => "DuplicateRole",
            StarterOrganizationError::DuplicateRole, &[];
        "InvalidDisplayName" | StarterOrganizationError::InvalidDisplayName
            => "InvalidDisplayName",
            StarterOrganizationError::InvalidDisplayName, &[];
        "DecisionAlreadyRecorded" | StarterOrganizationError::DecisionAlreadyRecorded
            => "DecisionAlreadyRecorded",
            StarterOrganizationError::DecisionAlreadyRecorded, &[];
        "InvalidStore" | StarterOrganizationError::InvalidStore
            => "InvalidStore",
            StarterOrganizationError::InvalidStore, &[];
        "Store" | StarterOrganizationError::Store(_)
            => "Store",
            StarterOrganizationError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | StarterOrganizationError::Json(_)
            => "Json",
            StarterOrganizationError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_lifecycle / lifecycle_rows: ResidentLifecycleError,
        "Account" | ResidentLifecycleError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            ResidentLifecycleError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "NotFound" | ResidentLifecycleError::NotFound
            => "NotFound",
            ResidentLifecycleError::NotFound, &[];
        "InvalidTransition" | ResidentLifecycleError::InvalidTransition
            => "InvalidTransition",
            ResidentLifecycleError::InvalidTransition, &[];
        "StaleDecision" | ResidentLifecycleError::StaleDecision
            => "StaleDecision",
            ResidentLifecycleError::StaleDecision, &[];
        "InvalidStore" | ResidentLifecycleError::InvalidStore
            => "InvalidStore",
            ResidentLifecycleError::InvalidStore, &[];
        "Store" | ResidentLifecycleError::Store(_)
            => "Store",
            ResidentLifecycleError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | ResidentLifecycleError::Json(_)
            => "Json",
            ResidentLifecycleError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_configuration / configuration_rows: ResidentConfigurationError,
        "Account" | ResidentConfigurationError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            ResidentConfigurationError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "ResidentNotFound" | ResidentConfigurationError::ResidentNotFound
            => "ResidentNotFound",
            ResidentConfigurationError::ResidentNotFound, &[];
        "ResidentRetired" | ResidentConfigurationError::ResidentRetired
            => "ResidentRetired",
            ResidentConfigurationError::ResidentRetired, &[];
        "ModelActivationUnavailable" | ResidentConfigurationError::ModelActivationUnavailable
            => "ModelActivationUnavailable",
            ResidentConfigurationError::ModelActivationUnavailable, &[];
        "ModelMissingCompletion" | ResidentConfigurationError::ModelMissingCompletion
            => "ModelMissingCompletion",
            ResidentConfigurationError::ModelMissingCompletion, &[];
        "InvalidCapabilities" | ResidentConfigurationError::InvalidCapabilities
            => "InvalidCapabilities",
            ResidentConfigurationError::InvalidCapabilities, &[];
        "StaleDecision" | ResidentConfigurationError::StaleDecision
            => "StaleDecision",
            ResidentConfigurationError::StaleDecision, &[];
        "AlreadyCleared" | ResidentConfigurationError::AlreadyCleared
            => "AlreadyCleared",
            ResidentConfigurationError::AlreadyCleared, &[];
        "InvalidStore" | ResidentConfigurationError::InvalidStore
            => "InvalidStore",
            ResidentConfigurationError::InvalidStore, &[];
        "Store" | ResidentConfigurationError::Store(_)
            => "Store",
            ResidentConfigurationError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | ResidentConfigurationError::Json(_)
            => "Json",
            ResidentConfigurationError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_project / project_rows: ProjectError,
        "Account" | ProjectError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            ProjectError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "InvalidName" | ProjectError::InvalidName
            => "InvalidName",
            ProjectError::InvalidName, &[];
        "InvalidPurpose" | ProjectError::InvalidPurpose
            => "InvalidPurpose",
            ProjectError::InvalidPurpose, &[];
        "InvalidDesiredOutcomes" | ProjectError::InvalidDesiredOutcomes
            => "InvalidDesiredOutcomes",
            ProjectError::InvalidDesiredOutcomes, &[];
        "InvalidConstraint" | ProjectError::InvalidConstraint
            => "InvalidConstraint",
            ProjectError::InvalidConstraint, &[];
        "InvalidProhibition" | ProjectError::InvalidProhibition
            => "InvalidProhibition",
            ProjectError::InvalidProhibition, &[];
        "DuplicateCharterEntry" | ProjectError::DuplicateCharterEntry
            => "DuplicateCharterEntry",
            ProjectError::DuplicateCharterEntry, &[];
        "StaleCharterRevision" | ProjectError::StaleCharterRevision { expected, current }
            => format!("StaleCharterRevision(expected={expected},current={current})"),
            ProjectError::StaleCharterRevision { expected: FIRST_EXPECTED, current: FIRST_CURRENT }, &[];
        "UnchangedCharter" | ProjectError::UnchangedCharter
            => "UnchangedCharter",
            ProjectError::UnchangedCharter, &[];
        "NotFound" | ProjectError::NotFound
            => "NotFound",
            ProjectError::NotFound, &[];
        "InvalidStore" | ProjectError::InvalidStore
            => "InvalidStore",
            ProjectError::InvalidStore, &[];
        "Store" | ProjectError::Store(_)
            => "Store",
            ProjectError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | ProjectError::Json(_)
            => "Json",
            ProjectError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_policy / policy_rows: ProjectPolicyError,
        "Account" | ProjectPolicyError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            ProjectPolicyError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "ProjectNotFound" | ProjectPolicyError::ProjectNotFound
            => "ProjectNotFound",
            ProjectPolicyError::ProjectNotFound, &[];
        "StaleCharterRevision" | ProjectPolicyError::StaleCharterRevision { expected, current }
            => format!("StaleCharterRevision(expected={expected},current={current})"),
            ProjectPolicyError::StaleCharterRevision { expected: FIRST_EXPECTED, current: FIRST_CURRENT }, &[];
        "StalePolicyRevision" | ProjectPolicyError::StalePolicyRevision
            => "StalePolicyRevision",
            ProjectPolicyError::StalePolicyRevision, &[];
        "InvalidRequiredCapabilities" | ProjectPolicyError::InvalidRequiredCapabilities
            => "InvalidRequiredCapabilities",
            ProjectPolicyError::InvalidRequiredCapabilities, &[];
        "InvalidTrackRecordRequirements" | ProjectPolicyError::InvalidTrackRecordRequirements
            => "InvalidTrackRecordRequirements",
            ProjectPolicyError::InvalidTrackRecordRequirements, &[];
        "UnchangedPolicy" | ProjectPolicyError::UnchangedPolicy
            => "UnchangedPolicy",
            ProjectPolicyError::UnchangedPolicy, &[];
        "InvalidStore" | ProjectPolicyError::InvalidStore
            => "InvalidStore",
            ProjectPolicyError::InvalidStore, &[];
        "Store" | ProjectPolicyError::Store(_)
            => "Store",
            ProjectPolicyError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | ProjectPolicyError::Json(_)
            => "Json",
            ProjectPolicyError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_repository / repository_rows: ProjectRepositoryError,
        "Account" | ProjectRepositoryError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            ProjectRepositoryError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "ProjectNotFound" | ProjectRepositoryError::ProjectNotFound
            => "ProjectNotFound",
            ProjectRepositoryError::ProjectNotFound, &[];
        "StaleCharterRevision" | ProjectRepositoryError::StaleCharterRevision { expected, current }
            => format!("StaleCharterRevision(expected={expected},current={current})"),
            ProjectRepositoryError::StaleCharterRevision { expected: FIRST_EXPECTED, current: FIRST_CURRENT }, &[];
        "StaleRepositoryRevision" | ProjectRepositoryError::StaleRepositoryRevision
            => "StaleRepositoryRevision",
            ProjectRepositoryError::StaleRepositoryRevision, &[];
        "InvalidDraft" | ProjectRepositoryError::InvalidDraft(reason)
            => format!("InvalidDraft.{}", expected_draft(reason).1),
            ProjectRepositoryError::InvalidDraft(crate::InvalidRepositoryDraft::Source), &[];
        "UnchangedRepository" | ProjectRepositoryError::UnchangedRepository
            => "UnchangedRepository",
            ProjectRepositoryError::UnchangedRepository, &[];
        "InvalidStore" | ProjectRepositoryError::InvalidStore
            => "InvalidStore",
            ProjectRepositoryError::InvalidStore, &[];
        "Store" | ProjectRepositoryError::Store(_)
            => "Store",
            ProjectRepositoryError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | ProjectRepositoryError::Json(_)
            => "Json",
            ProjectRepositoryError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_preflight / preflight_rows: CheckPreflightError,
        "Account" | CheckPreflightError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            CheckPreflightError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "ProjectNotFound" | CheckPreflightError::ProjectNotFound
            => "ProjectNotFound",
            CheckPreflightError::ProjectNotFound, &[];
        "RepositoryNotBound" | CheckPreflightError::RepositoryNotBound
            => "RepositoryNotBound",
            CheckPreflightError::RepositoryNotBound, &[];
        "InvalidStore" | CheckPreflightError::InvalidStore
            => "InvalidStore",
            CheckPreflightError::InvalidStore, &[];
        "Store" | CheckPreflightError::Store(_)
            => "Store",
            CheckPreflightError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | CheckPreflightError::Json(_)
            => "Json",
            CheckPreflightError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_receipt / receipt_rows: crate::RecentReceiptError,
        "Account" | crate::RecentReceiptError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            crate::RecentReceiptError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "InvalidStore" | crate::RecentReceiptError::InvalidStore
            => "InvalidStore",
            crate::RecentReceiptError::InvalidStore, &[];
        "Store" | crate::RecentReceiptError::Store(_)
            => "Store",
            crate::RecentReceiptError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_sample / sample_rows: SampleProjectError,
        "Account" | SampleProjectError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            SampleProjectError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "NotInstalled" | SampleProjectError::NotInstalled
            => "NotInstalled",
            SampleProjectError::NotInstalled, &[];
        "UnsafeDestination" | SampleProjectError::UnsafeDestination
            => "UnsafeDestination",
            SampleProjectError::UnsafeDestination, &[];
        "BundleMismatch" | SampleProjectError::BundleMismatch
            => "BundleMismatch",
            SampleProjectError::BundleMismatch, &[];
        "MaterializationFailed" | SampleProjectError::MaterializationFailed
            => "MaterializationFailed",
            SampleProjectError::MaterializationFailed, &[];
        "TamperedInstallation" | SampleProjectError::TamperedInstallation
            => "TamperedInstallation",
            SampleProjectError::TamperedInstallation, &[];
        "InvalidStore" | SampleProjectError::InvalidStore
            => "InvalidStore",
            SampleProjectError::InvalidStore, &[];
        "Store" | SampleProjectError::Store(_)
            => "Store",
            SampleProjectError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Io" | SampleProjectError::Io(_)
            => "Io",
            SampleProjectError::Io(io_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | SampleProjectError::Json(_)
            => "Json",
            SampleProjectError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_team / team_rows: TeamError,
        "Account" | TeamError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            TeamError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "ProjectNotFound" | TeamError::ProjectNotFound
            => "ProjectNotFound",
            TeamError::ProjectNotFound, &[];
        "TeamNotFound" | TeamError::TeamNotFound
            => "TeamNotFound",
            TeamError::TeamNotFound, &[];
        "InvalidName" | TeamError::InvalidName
            => "InvalidName",
            TeamError::InvalidName, &[];
        "InvalidMembers" | TeamError::InvalidMembers
            => "InvalidMembers",
            TeamError::InvalidMembers, &[];
        "ResidentConfigurationUnavailable" | TeamError::ResidentConfigurationUnavailable
            => "ResidentConfigurationUnavailable",
            TeamError::ResidentConfigurationUnavailable, &[];
        "StaleResidentConfiguration" | TeamError::StaleResidentConfiguration
            => "StaleResidentConfiguration",
            TeamError::StaleResidentConfiguration, &[];
        "ResidentIneligible" | TeamError::ResidentIneligible(_)
            => "ResidentIneligible",
            TeamError::ResidentIneligible(first_uuid()), &[];
        "InvalidStore" | TeamError::InvalidStore
            => "InvalidStore",
            TeamError::InvalidStore, &[];
        "Store" | TeamError::Store(_)
            => "Store",
            TeamError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | TeamError::Json(_)
            => "Json",
            TeamError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_completion_read / completion_read_rows: crate::MissionCompletionReadError,
        "Account" | crate::MissionCompletionReadError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            crate::MissionCompletionReadError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "Unavailable" | crate::MissionCompletionReadError::Unavailable(_)
            => "Unavailable",
            crate::MissionCompletionReadError::Unavailable(crate::CompletionUnavailable::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
    }

    closed_table! {
        expected_preparation / preparation_rows: crate::PrepareRefusal,
        "Account" | crate::PrepareRefusal::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            crate::PrepareRefusal::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "CrossWorkspace" | crate::PrepareRefusal::CrossWorkspace
            => "CrossWorkspace", crate::PrepareRefusal::CrossWorkspace, &[];
        "Manifest" | crate::PrepareRefusal::Manifest(_)
            => "Manifest",
            crate::PrepareRefusal::Manifest(ManifestStoreRefusal::Store(payload_a())), &[NEEDLE_A];
        "Completion" | crate::PrepareRefusal::Completion(_)
            => "Completion",
            crate::PrepareRefusal::Completion(CompletionReadRefusal::Store(payload_a())), &[NEEDLE_A];
        "Classification" | crate::PrepareRefusal::Classification(_)
            => "Classification",
            crate::PrepareRefusal::Classification(ClassificationStoreError::Store(payload_a())), &[NEEDLE_A];
        "ClassificationAbsent" | crate::PrepareRefusal::ClassificationAbsent
            => "ClassificationAbsent", crate::PrepareRefusal::ClassificationAbsent, &[];
        "Irreconcilable" | crate::PrepareRefusal::Irreconcilable { .. }
            => "Irreconcilable",
            crate::PrepareRefusal::Irreconcilable { detail: payload_a() }, &[NEEDLE_A];
        "Render" | crate::PrepareRefusal::Render(_)
            => "Render", crate::PrepareRefusal::Render(payload_a()), &[NEEDLE_A];
        "Artifact" | crate::PrepareRefusal::Artifact(_)
            => "Artifact",
            crate::PrepareRefusal::Artifact(ArtifactError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "MissionNotCompleted" | crate::PrepareRefusal::MissionNotCompleted { .. }
            => "MissionNotCompleted",
            crate::PrepareRefusal::MissionNotCompleted { mission_id: Uuid::nil() }, &[];
        "MissionNotClassified" | crate::PrepareRefusal::MissionNotClassified { .. }
            => "MissionNotClassified",
            crate::PrepareRefusal::MissionNotClassified { mission_id: Uuid::nil() }, &[];
        "MissionNotClassifiedAtBoundary" | crate::PrepareRefusal::MissionNotClassifiedAtBoundary { .. }
            => "MissionNotClassifiedAtBoundary",
            crate::PrepareRefusal::MissionNotClassifiedAtBoundary {
                mission_id: Uuid::nil(),
                boundary_event_seq: 7,
                classifications_after: 1,
            }, &[];
        "Collector" | crate::PrepareRefusal::Collector(_)
            => "Collector",
            crate::PrepareRefusal::Collector(CollectorRefusal::Absent {
                kind: "classification",
                id: payload_a(),
            }), &[NEEDLE_A];
        "Assembly" | crate::PrepareRefusal::Assembly(_)
            => "Assembly",
            crate::PrepareRefusal::Assembly(AssemblyRefusal::NoCompletion), &[];
        "Sources" | crate::PrepareRefusal::Sources(_)
            => "Sources",
            crate::PrepareRefusal::Sources(SourcesRefusal::MissionNotAdmitted), &[];
    }

    // The post-commit vocabulary. `Read.*` repeats the whole pre-commit set under a phase prefix, and
    // `Identity` is the transport's own: a re-read that disagreed is not an owner refusal.
    closed_table! {
        expected_post_preparation / post_preparation_rows: PostPreparationFault,
        "Account" | PostPreparationFault::Read(crate::PrepareRefusal::Account(cause))
            => format!("Read.Account.{}", expected_account(cause).1),
            post_read_account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "Read" | PostPreparationFault::Read(refusal)
            => format!("Read.{}", expected_preparation(refusal).1),
            PostPreparationFault::Read(crate::PrepareRefusal::ClassificationAbsent), &[];
        // Each label spelled out, and a closed fallback -- NOT a repeat of the production
        // interpolation. The five are transcribed from the dispatch at `prepare_outcome_candidate`;
        // anything else is the bare arm, so an unnamed static label can never reach a line.
        // `the_identity_label_is_a_closed_vocabulary_on_the_line` drives every one of these.
        "Identity" | PostPreparationFault::Identity { field, .. }
            => match *field {
                "manifestId" => "Identity.manifestId",
                "manifestDigest" => "Identity.manifestDigest",
                "candidateArtifactDigest" => "Identity.candidateArtifactDigest",
                "missionId" => "Identity.missionId",
                "appendixRequest" => "Identity.appendixRequest",
                _ => "Identity",
            },
            PostPreparationFault::Identity {
                field: "manifestId",
                expected: payload_a(),
                observed: payload_a(),
            }, &[NEEDLE_A];
    }

    // C7's read vocabulary. The STAGE leads every name, because the stage is what decides whether an
    // absence is an answer. Note the two `Account` rows: a read has no post-write uncertainty, so an
    // account refusal keeps its own code at BOTH stages -- unlike C6's post-commit domain.
    closed_table! {
        expected_candidate_document / candidate_document_rows: CandidateDocumentFault,
        "ManifestAccount" | CandidateDocumentFault::Manifest(crate::PrepareRefusal::Account(cause))
            => format!("Manifest.Account.{}", expected_account(cause).1),
            CandidateDocumentFault::Manifest(crate::PrepareRefusal::Account(
                OperatorAccountError::Store(driver_error(NEEDLE_A)),
            )), &[NEEDLE_A];
        "ManifestNotFound" | CandidateDocumentFault::Manifest(crate::PrepareRefusal::Manifest(
            ManifestStoreRefusal::Absent | ManifestStoreRefusal::CrossWorkspace,
        ))
            => "Manifest.Manifest",
            CandidateDocumentFault::Manifest(crate::PrepareRefusal::Manifest(
                ManifestStoreRefusal::Absent,
            )), &[];
        "Manifest" | CandidateDocumentFault::Manifest(refusal)
            => format!("Manifest.{}", expected_preparation(refusal).1),
            CandidateDocumentFault::Manifest(crate::PrepareRefusal::Manifest(
                ManifestStoreRefusal::Store(payload_a()),
            )), &[NEEDLE_A];
        "CandidateAccount" | CandidateDocumentFault::Candidate(crate::PrepareRefusal::Account(cause))
            => format!("Candidate.Account.{}", expected_account(cause).1),
            CandidateDocumentFault::Candidate(crate::PrepareRefusal::Account(
                OperatorAccountError::Store(driver_error(NEEDLE_A)),
            )), &[NEEDLE_A];
        "Candidate" | CandidateDocumentFault::Candidate(refusal)
            => format!("Candidate.{}", expected_preparation(refusal).1),
            CandidateDocumentFault::Candidate(crate::PrepareRefusal::Artifact(
                ArtifactError::NotFound,
            )), &[];
        // Three labels spelled out and a closed fallback -- never a repeat of the production
        // interpolation, and never the production guard's own name.
        "Identity" | CandidateDocumentFault::Identity { field, .. }
            => match *field {
                "manifestDigest" => "Identity.manifestDigest",
                "candidateArtifactDigest" => "Identity.candidateArtifactDigest",
                "candidateContentBytes" => "Identity.candidateContentBytes",
                _ => "Identity",
            },
            CandidateDocumentFault::Identity {
                field: "manifestDigest",
                expected: payload_a(),
                observed: payload_b(),
            }, &[NEEDLE_A];
        // The byte count is a fact about private content: it names itself and carries no number.
        "Content" | CandidateDocumentFault::Content { .. }
            => "Content",
            CandidateDocumentFault::Content {
                bytes: 7,
                error: not_utf8(),
            }, &[];
    }

    closed_table! {
        expected_impact_classification / impact_classification_rows: crate::ClassificationCommandError,
        "Account" | crate::ClassificationCommandError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            crate::ClassificationCommandError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "StalePolicyRevision" | crate::ClassificationCommandError::StalePolicyRevision
            => "StalePolicyRevision", crate::ClassificationCommandError::StalePolicyRevision, &[];
        "NoPolicyPublished" | crate::ClassificationCommandError::NoPolicyPublished
            => "NoPolicyPublished", crate::ClassificationCommandError::NoPolicyPublished, &[];
        "AlreadyClassified" | crate::ClassificationCommandError::AlreadyClassified
            => "AlreadyClassified", crate::ClassificationCommandError::AlreadyClassified, &[];
        "PredecessorNotLatest" | crate::ClassificationCommandError::PredecessorNotLatest
            => "PredecessorNotLatest", crate::ClassificationCommandError::PredecessorNotLatest, &[];
        "PredecessorUnproven" | crate::ClassificationCommandError::PredecessorUnproven
            => "PredecessorUnproven", crate::ClassificationCommandError::PredecessorUnproven, &[];
        "VersionCeilingReached" | crate::ClassificationCommandError::VersionCeilingReached
            => "VersionCeilingReached", crate::ClassificationCommandError::VersionCeilingReached, &[];
        "TextOverLimit" | crate::ClassificationCommandError::TextOverLimit
            => "TextOverLimit", crate::ClassificationCommandError::TextOverLimit, &[];
        "MalformedRequest" | crate::ClassificationCommandError::MalformedRequest(_)
            => "MalformedRequest",
            crate::ClassificationCommandError::MalformedRequest(NEEDLE_FIELD), &[NEEDLE_FIELD];
        "Unavailable" | crate::ClassificationCommandError::Unavailable(_)
            => "Unavailable",
            crate::ClassificationCommandError::Unavailable(crate::ClassificationCommandUnavailable::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
    }

    closed_table! {
        expected_completion_command / completion_command_rows: crate::CompletionCommandError,
        "Account" | crate::CompletionCommandError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            crate::CompletionCommandError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "IntentChanged" | crate::CompletionCommandError::IntentChanged
            => "IntentChanged", crate::CompletionCommandError::IntentChanged, &[];
        "AlreadyRecorded" | crate::CompletionCommandError::AlreadyRecorded
            => "AlreadyRecorded", crate::CompletionCommandError::AlreadyRecorded, &[];
        "ClassificationRequired" | crate::CompletionCommandError::ClassificationRequired
            => "ClassificationRequired",
            crate::CompletionCommandError::ClassificationRequired, &[];
        "ResidentNotInAdmissionRoster" | crate::CompletionCommandError::ResidentNotInAdmissionRoster
            => "ResidentNotInAdmissionRoster",
            crate::CompletionCommandError::ResidentNotInAdmissionRoster, &[];
        "ConditionCoverageIncomplete" | crate::CompletionCommandError::ConditionCoverageIncomplete
            => "ConditionCoverageIncomplete",
            crate::CompletionCommandError::ConditionCoverageIncomplete, &[];
        "SupportOverLimit" | crate::CompletionCommandError::SupportOverLimit
            => "SupportOverLimit", crate::CompletionCommandError::SupportOverLimit, &[];
        "TextOverLimit" | crate::CompletionCommandError::TextOverLimit
            => "TextOverLimit", crate::CompletionCommandError::TextOverLimit, &[];
        "SpendReasonRequired" | crate::CompletionCommandError::SpendReasonRequired
            => "SpendReasonRequired", crate::CompletionCommandError::SpendReasonRequired, &[];
        "MalformedRequest" | crate::CompletionCommandError::MalformedRequest(_)
            => "MalformedRequest",
            crate::CompletionCommandError::MalformedRequest(NEEDLE_FIELD), &[NEEDLE_FIELD];
        "DuplicateSetEntry" | crate::CompletionCommandError::DuplicateSetEntry(_)
            => "DuplicateSetEntry",
            crate::CompletionCommandError::DuplicateSetEntry(NEEDLE_FIELD), &[NEEDLE_FIELD];
        "Unavailable" | crate::CompletionCommandError::Unavailable(_)
            => "Unavailable",
            crate::CompletionCommandError::Unavailable(crate::CompletionCommandUnavailable::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
    }

    closed_table! {
        expected_mission / mission_rows: MissionError,
        "Account" | MissionError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            MissionError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "ProjectNotFound" | MissionError::ProjectNotFound
            => "ProjectNotFound",
            MissionError::ProjectNotFound, &[];
        "TeamNotFound" | MissionError::TeamNotFound
            => "TeamNotFound",
            MissionError::TeamNotFound, &[];
        "MissionNotFound" | MissionError::MissionNotFound
            => "MissionNotFound",
            MissionError::MissionNotFound, &[];
        "StaleCharterRevision" | MissionError::StaleCharterRevision { expected, current }
            => format!("StaleCharterRevision(expected={expected},current={current})"),
            MissionError::StaleCharterRevision { expected: FIRST_EXPECTED, current: FIRST_CURRENT }, &[];
        "InvalidDesiredOutcome" | MissionError::InvalidDesiredOutcome
            => "InvalidDesiredOutcome",
            MissionError::InvalidDesiredOutcome, &[];
        "InvalidSuccessConditions" | MissionError::InvalidSuccessConditions
            => "InvalidSuccessConditions",
            MissionError::InvalidSuccessConditions, &[];
        "InvalidConstraint" | MissionError::InvalidConstraint
            => "InvalidConstraint",
            MissionError::InvalidConstraint, &[];
        "InvalidProhibition" | MissionError::InvalidProhibition
            => "InvalidProhibition",
            MissionError::InvalidProhibition, &[];
        "DuplicateMissionEntry" | MissionError::DuplicateMissionEntry
            => "DuplicateMissionEntry",
            MissionError::DuplicateMissionEntry, &[];
        "InvalidMembers" | MissionError::InvalidMembers
            => "InvalidMembers",
            MissionError::InvalidMembers, &[];
        "StaleTeamEligibility" | MissionError::StaleTeamEligibility
            => "StaleTeamEligibility",
            MissionError::StaleTeamEligibility, &[];
        "ResidentIneligible" | MissionError::ResidentIneligible(_)
            => "ResidentIneligible",
            MissionError::ResidentIneligible(first_uuid()), &[];
        "InvalidStore" | MissionError::InvalidStore
            => "InvalidStore",
            MissionError::InvalidStore, &[];
        "Store" | MissionError::Store(_)
            => "Store",
            MissionError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | MissionError::Json(_)
            => "Json",
            MissionError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_discovery / discovery_rows: ResourceDiscoveryError,
        "Account" | ResourceDiscoveryError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            ResourceDiscoveryError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "EndpointNotLoopback" | ResourceDiscoveryError::EndpointNotLoopback
            => "EndpointNotLoopback",
            ResourceDiscoveryError::EndpointNotLoopback, &[];
    }

    closed_table! {
        expected_activation / activation_rows: crate::LocalModelActivationError,
        "Account" | crate::LocalModelActivationError::Account(cause)
            => format!("Account.{}", expected_account(cause).1),
            crate::LocalModelActivationError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "ResourceUnavailable" | crate::LocalModelActivationError::ResourceUnavailable
            => "ResourceUnavailable",
            crate::LocalModelActivationError::ResourceUnavailable, &[];
        "InvalidProviderResponse" | crate::LocalModelActivationError::InvalidProviderResponse
            => "InvalidProviderResponse",
            crate::LocalModelActivationError::InvalidProviderResponse, &[];
        "ModelNotFound" | crate::LocalModelActivationError::ModelNotFound
            => "ModelNotFound",
            crate::LocalModelActivationError::ModelNotFound, &[];
        "ModelDrift" | crate::LocalModelActivationError::ModelDrift
            => "ModelDrift",
            crate::LocalModelActivationError::ModelDrift, &[];
        "InvalidApproval" | crate::LocalModelActivationError::InvalidApproval
            => "InvalidApproval",
            crate::LocalModelActivationError::InvalidApproval, &[];
        "AlreadyActive" | crate::LocalModelActivationError::AlreadyActive
            => "AlreadyActive",
            crate::LocalModelActivationError::AlreadyActive, &[];
        "StaleDecision" | crate::LocalModelActivationError::StaleDecision
            => "StaleDecision",
            crate::LocalModelActivationError::StaleDecision, &[];
        "InvalidStore" | crate::LocalModelActivationError::InvalidStore
            => "InvalidStore",
            crate::LocalModelActivationError::InvalidStore, &[];
        "Store" | crate::LocalModelActivationError::Store(_)
            => "Store",
            crate::LocalModelActivationError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | crate::LocalModelActivationError::Json(_)
            => "Json",
            crate::LocalModelActivationError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_code / code_rows: LocalErrorCode,
        "PasswordTooShort" | LocalErrorCode::PasswordTooShort => "PasswordTooShort", LocalErrorCode::PasswordTooShort, &[];
        "PasswordTooLong" | LocalErrorCode::PasswordTooLong => "PasswordTooLong", LocalErrorCode::PasswordTooLong, &[];
        "PasswordConfirmationMismatch" | LocalErrorCode::PasswordConfirmationMismatch => "PasswordConfirmationMismatch", LocalErrorCode::PasswordConfirmationMismatch, &[];
        "RecoveryNotConfirmed" | LocalErrorCode::RecoveryNotConfirmed => "RecoveryNotConfirmed", LocalErrorCode::RecoveryNotConfirmed, &[];
        "SetupNotStarted" | LocalErrorCode::SetupNotStarted => "SetupNotStarted", LocalErrorCode::SetupNotStarted, &[];
        "AccountAlreadyExists" | LocalErrorCode::AccountAlreadyExists => "AccountAlreadyExists", LocalErrorCode::AccountAlreadyExists, &[];
        "AccountMissing" | LocalErrorCode::AccountMissing => "AccountMissing", LocalErrorCode::AccountMissing, &[];
        "AuthenticationFailed" | LocalErrorCode::AuthenticationFailed => "AuthenticationFailed", LocalErrorCode::AuthenticationFailed, &[];
        "AuthenticationThrottled" | LocalErrorCode::AuthenticationThrottled => "AuthenticationThrottled", LocalErrorCode::AuthenticationThrottled, &[];
        "CredentialDisabled" | LocalErrorCode::CredentialDisabled => "CredentialDisabled", LocalErrorCode::CredentialDisabled, &[];
        "RemotePasswordNotAllowed" | LocalErrorCode::RemotePasswordNotAllowed => "RemotePasswordNotAllowed", LocalErrorCode::RemotePasswordNotAllowed, &[];
        "NotAuthenticated" | LocalErrorCode::NotAuthenticated => "NotAuthenticated", LocalErrorCode::NotAuthenticated, &[];
        "InvalidSessionTimeout" | LocalErrorCode::InvalidSessionTimeout => "InvalidSessionTimeout", LocalErrorCode::InvalidSessionTimeout, &[];
        "UnsupportedStarterProposal" | LocalErrorCode::UnsupportedStarterProposal => "UnsupportedStarterProposal", LocalErrorCode::UnsupportedStarterProposal, &[];
        "InvalidStarterRoster" | LocalErrorCode::InvalidStarterRoster => "InvalidStarterRoster", LocalErrorCode::InvalidStarterRoster, &[];
        "StarterDecisionRecorded" | LocalErrorCode::StarterDecisionRecorded => "StarterDecisionRecorded", LocalErrorCode::StarterDecisionRecorded, &[];
        "StarterOrganizationUnavailable" | LocalErrorCode::StarterOrganizationUnavailable => "StarterOrganizationUnavailable", LocalErrorCode::StarterOrganizationUnavailable, &[];
        "ResidentNotFound" | LocalErrorCode::ResidentNotFound => "ResidentNotFound", LocalErrorCode::ResidentNotFound, &[];
        "InvalidResidentTransition" | LocalErrorCode::InvalidResidentTransition => "InvalidResidentTransition", LocalErrorCode::InvalidResidentTransition, &[];
        "StaleResidentDecision" | LocalErrorCode::StaleResidentDecision => "StaleResidentDecision", LocalErrorCode::StaleResidentDecision, &[];
        "ResidentLifecycleUnavailable" | LocalErrorCode::ResidentLifecycleUnavailable => "ResidentLifecycleUnavailable", LocalErrorCode::ResidentLifecycleUnavailable, &[];
        "InvalidResidentConfiguration" | LocalErrorCode::InvalidResidentConfiguration => "InvalidResidentConfiguration", LocalErrorCode::InvalidResidentConfiguration, &[];
        "StaleResidentConfiguration" | LocalErrorCode::StaleResidentConfiguration => "StaleResidentConfiguration", LocalErrorCode::StaleResidentConfiguration, &[];
        "ResidentConfigurationUnavailable" | LocalErrorCode::ResidentConfigurationUnavailable => "ResidentConfigurationUnavailable", LocalErrorCode::ResidentConfigurationUnavailable, &[];
        "InvalidProject" | LocalErrorCode::InvalidProject => "InvalidProject", LocalErrorCode::InvalidProject, &[];
        "ProjectNotFound" | LocalErrorCode::ProjectNotFound => "ProjectNotFound", LocalErrorCode::ProjectNotFound, &[];
        "StaleCharterRevision" | LocalErrorCode::StaleCharterRevision => "StaleCharterRevision", LocalErrorCode::StaleCharterRevision, &[];
        "UnchangedCharter" | LocalErrorCode::UnchangedCharter => "UnchangedCharter", LocalErrorCode::UnchangedCharter, &[];
        "ProjectUnavailable" | LocalErrorCode::ProjectUnavailable => "ProjectUnavailable", LocalErrorCode::ProjectUnavailable, &[];
        "InvalidProjectPolicy" | LocalErrorCode::InvalidProjectPolicy => "InvalidProjectPolicy", LocalErrorCode::InvalidProjectPolicy, &[];
        "StaleProjectPolicy" | LocalErrorCode::StaleProjectPolicy => "StaleProjectPolicy", LocalErrorCode::StaleProjectPolicy, &[];
        "UnchangedProjectPolicy" | LocalErrorCode::UnchangedProjectPolicy => "UnchangedProjectPolicy", LocalErrorCode::UnchangedProjectPolicy, &[];
        "ProjectPolicyUnavailable" | LocalErrorCode::ProjectPolicyUnavailable => "ProjectPolicyUnavailable", LocalErrorCode::ProjectPolicyUnavailable, &[];
        "InvalidProjectRepository" | LocalErrorCode::InvalidProjectRepository => "InvalidProjectRepository", LocalErrorCode::InvalidProjectRepository, &[];
        "StaleProjectRepository" | LocalErrorCode::StaleProjectRepository => "StaleProjectRepository", LocalErrorCode::StaleProjectRepository, &[];
        "UnchangedProjectRepository" | LocalErrorCode::UnchangedProjectRepository => "UnchangedProjectRepository", LocalErrorCode::UnchangedProjectRepository, &[];
        "ProjectRepositoryUnavailable" | LocalErrorCode::ProjectRepositoryUnavailable => "ProjectRepositoryUnavailable", LocalErrorCode::ProjectRepositoryUnavailable, &[];
        "RepositoryNotBound" | LocalErrorCode::RepositoryNotBound => "RepositoryNotBound", LocalErrorCode::RepositoryNotBound, &[];
        "PreflightUnavailable" | LocalErrorCode::PreflightUnavailable => "PreflightUnavailable", LocalErrorCode::PreflightUnavailable, &[];
        "SampleProjectUnavailable" | LocalErrorCode::SampleProjectUnavailable => "SampleProjectUnavailable", LocalErrorCode::SampleProjectUnavailable, &[];
        "InvalidTeam" | LocalErrorCode::InvalidTeam => "InvalidTeam", LocalErrorCode::InvalidTeam, &[];
        "TeamNotFound" | LocalErrorCode::TeamNotFound => "TeamNotFound", LocalErrorCode::TeamNotFound, &[];
        "StaleTeamMemberConfiguration" | LocalErrorCode::StaleTeamMemberConfiguration => "StaleTeamMemberConfiguration", LocalErrorCode::StaleTeamMemberConfiguration, &[];
        "TeamMemberIneligible" | LocalErrorCode::TeamMemberIneligible => "TeamMemberIneligible", LocalErrorCode::TeamMemberIneligible, &[];
        "TeamUnavailable" | LocalErrorCode::TeamUnavailable => "TeamUnavailable", LocalErrorCode::TeamUnavailable, &[];
        "InvalidMission" | LocalErrorCode::InvalidMission => "InvalidMission", LocalErrorCode::InvalidMission, &[];
        "MissionNotFound" | LocalErrorCode::MissionNotFound => "MissionNotFound", LocalErrorCode::MissionNotFound, &[];
        "StaleMissionTeam" | LocalErrorCode::StaleMissionTeam => "StaleMissionTeam", LocalErrorCode::StaleMissionTeam, &[];
        "MissionMemberIneligible" | LocalErrorCode::MissionMemberIneligible => "MissionMemberIneligible", LocalErrorCode::MissionMemberIneligible, &[];
        "MissionUnavailable" | LocalErrorCode::MissionUnavailable => "MissionUnavailable", LocalErrorCode::MissionUnavailable, &[];
        "MissionCompletionUnavailable" | LocalErrorCode::MissionCompletionUnavailable => "MissionCompletionUnavailable", LocalErrorCode::MissionCompletionUnavailable, &[];
        "CompletionIntentChanged" | LocalErrorCode::CompletionIntentChanged => "CompletionIntentChanged", LocalErrorCode::CompletionIntentChanged, &[];
        "CompletionAlreadyRecorded" | LocalErrorCode::CompletionAlreadyRecorded => "CompletionAlreadyRecorded", LocalErrorCode::CompletionAlreadyRecorded, &[];
        "CompletionResidentNotInAdmissionRoster" | LocalErrorCode::CompletionResidentNotInAdmissionRoster => "CompletionResidentNotInAdmissionRoster", LocalErrorCode::CompletionResidentNotInAdmissionRoster, &[];
        "CompletionConditionCoverageIncomplete" | LocalErrorCode::CompletionConditionCoverageIncomplete => "CompletionConditionCoverageIncomplete", LocalErrorCode::CompletionConditionCoverageIncomplete, &[];
        "CompletionSupportOverLimit" | LocalErrorCode::CompletionSupportOverLimit => "CompletionSupportOverLimit", LocalErrorCode::CompletionSupportOverLimit, &[];
        "CompletionTextOverLimit" | LocalErrorCode::CompletionTextOverLimit => "CompletionTextOverLimit", LocalErrorCode::CompletionTextOverLimit, &[];
        "CompletionSpendReasonRequired" | LocalErrorCode::CompletionSpendReasonRequired => "CompletionSpendReasonRequired", LocalErrorCode::CompletionSpendReasonRequired, &[];
        "CompletionClassificationRequired" | LocalErrorCode::CompletionClassificationRequired => "CompletionClassificationRequired", LocalErrorCode::CompletionClassificationRequired, &[];
        "CompletionInvalidDetails" | LocalErrorCode::CompletionInvalidDetails => "CompletionInvalidDetails", LocalErrorCode::CompletionInvalidDetails, &[];
        "ClassificationStalePolicyRevision" | LocalErrorCode::ClassificationStalePolicyRevision => "ClassificationStalePolicyRevision", LocalErrorCode::ClassificationStalePolicyRevision, &[];
        "ClassificationNoPolicyPublished" | LocalErrorCode::ClassificationNoPolicyPublished => "ClassificationNoPolicyPublished", LocalErrorCode::ClassificationNoPolicyPublished, &[];
        "ClassificationAlreadyClassified" | LocalErrorCode::ClassificationAlreadyClassified => "ClassificationAlreadyClassified", LocalErrorCode::ClassificationAlreadyClassified, &[];
        "ClassificationPredecessorNotLatest" | LocalErrorCode::ClassificationPredecessorNotLatest => "ClassificationPredecessorNotLatest", LocalErrorCode::ClassificationPredecessorNotLatest, &[];
        "ClassificationPredecessorUnproven" | LocalErrorCode::ClassificationPredecessorUnproven => "ClassificationPredecessorUnproven", LocalErrorCode::ClassificationPredecessorUnproven, &[];
        "ClassificationVersionCeilingReached" | LocalErrorCode::ClassificationVersionCeilingReached => "ClassificationVersionCeilingReached", LocalErrorCode::ClassificationVersionCeilingReached, &[];
        "ClassificationTextOverLimit" | LocalErrorCode::ClassificationTextOverLimit => "ClassificationTextOverLimit", LocalErrorCode::ClassificationTextOverLimit, &[];
        "ClassificationInvalidDetails" | LocalErrorCode::ClassificationInvalidDetails => "ClassificationInvalidDetails", LocalErrorCode::ClassificationInvalidDetails, &[];
        "MissionClassificationUnavailable" | LocalErrorCode::MissionClassificationUnavailable => "MissionClassificationUnavailable", LocalErrorCode::MissionClassificationUnavailable, &[];
        "OutcomeNotCompleted" | LocalErrorCode::OutcomeNotCompleted => "OutcomeNotCompleted", LocalErrorCode::OutcomeNotCompleted, &[];
        "OutcomeNotClassified" | LocalErrorCode::OutcomeNotClassified => "OutcomeNotClassified", LocalErrorCode::OutcomeNotClassified, &[];
        "OutcomeNoClassificationAtCompletion" | LocalErrorCode::OutcomeNoClassificationAtCompletion => "OutcomeNoClassificationAtCompletion", LocalErrorCode::OutcomeNoClassificationAtCompletion, &[];
        "OutcomePreparationUnavailable" | LocalErrorCode::OutcomePreparationUnavailable => "OutcomePreparationUnavailable", LocalErrorCode::OutcomePreparationUnavailable, &[];
        "OutcomeCandidateNotFound" | LocalErrorCode::OutcomeCandidateNotFound => "OutcomeCandidateNotFound", LocalErrorCode::OutcomeCandidateNotFound, &[];
        "ReviewMissionMismatch" | LocalErrorCode::ReviewMissionMismatch => "ReviewMissionMismatch", LocalErrorCode::ReviewMissionMismatch, &[];
        "ReviewSelfRefused" | LocalErrorCode::ReviewSelfRefused => "ReviewSelfRefused", LocalErrorCode::ReviewSelfRefused, &[];
        "ReviewReviewerNotAdmitted" | LocalErrorCode::ReviewReviewerNotAdmitted => "ReviewReviewerNotAdmitted", LocalErrorCode::ReviewReviewerNotAdmitted, &[];
        "ReviewEvidenceUnavailable" | LocalErrorCode::ReviewEvidenceUnavailable => "ReviewEvidenceUnavailable", LocalErrorCode::ReviewEvidenceUnavailable, &[];
        "EvaluationRequestPolicyUnresolved" | LocalErrorCode::EvaluationRequestPolicyUnresolved => "EvaluationRequestPolicyUnresolved", LocalErrorCode::EvaluationRequestPolicyUnresolved, &[];
        "EvaluationRequestKeyConflict" | LocalErrorCode::EvaluationRequestKeyConflict => "EvaluationRequestKeyConflict", LocalErrorCode::EvaluationRequestKeyConflict, &[];
        "EvaluationRequestPaused" | LocalErrorCode::EvaluationRequestPaused => "EvaluationRequestPaused", LocalErrorCode::EvaluationRequestPaused, &[];
        "EvaluationRequestConcurrencyReached" | LocalErrorCode::EvaluationRequestConcurrencyReached => "EvaluationRequestConcurrencyReached", LocalErrorCode::EvaluationRequestConcurrencyReached, &[];
        "EvaluationRequestUnresolvedAttempt" | LocalErrorCode::EvaluationRequestUnresolvedAttempt => "EvaluationRequestUnresolvedAttempt", LocalErrorCode::EvaluationRequestUnresolvedAttempt, &[];
        "EvaluationAttemptNotFound" | LocalErrorCode::EvaluationAttemptNotFound => "EvaluationAttemptNotFound", LocalErrorCode::EvaluationAttemptNotFound, &[];
        "OutcomeCandidateUnavailable" | LocalErrorCode::OutcomeCandidateUnavailable => "OutcomeCandidateUnavailable", LocalErrorCode::OutcomeCandidateUnavailable, &[];
        "OutcomeAbsent" | LocalErrorCode::OutcomeAbsent => "OutcomeAbsent", LocalErrorCode::OutcomeAbsent, &[];
        "OutcomeUnavailable" | LocalErrorCode::OutcomeUnavailable => "OutcomeUnavailable", LocalErrorCode::OutcomeUnavailable, &[];
        "LocalModelUnavailable" | LocalErrorCode::LocalModelUnavailable => "LocalModelUnavailable", LocalErrorCode::LocalModelUnavailable, &[];
        "LocalModelNotFound" | LocalErrorCode::LocalModelNotFound => "LocalModelNotFound", LocalErrorCode::LocalModelNotFound, &[];
        "LocalModelChanged" | LocalErrorCode::LocalModelChanged => "LocalModelChanged", LocalErrorCode::LocalModelChanged, &[];
        "InvalidLocalModelApproval" | LocalErrorCode::InvalidLocalModelApproval => "InvalidLocalModelApproval", LocalErrorCode::InvalidLocalModelApproval, &[];
        "LocalModelAlreadyActive" | LocalErrorCode::LocalModelAlreadyActive => "LocalModelAlreadyActive", LocalErrorCode::LocalModelAlreadyActive, &[];
        "StaleLocalModelDecision" | LocalErrorCode::StaleLocalModelDecision => "StaleLocalModelDecision", LocalErrorCode::StaleLocalModelDecision, &[];
        "LocalModelActivationUnavailable" | LocalErrorCode::LocalModelActivationUnavailable => "LocalModelActivationUnavailable", LocalErrorCode::LocalModelActivationUnavailable, &[];
        "AccountServiceUnavailable" | LocalErrorCode::AccountServiceUnavailable => "AccountServiceUnavailable", LocalErrorCode::AccountServiceUnavailable, &[];
        "UnauthorizedClient" | LocalErrorCode::UnauthorizedClient => "UnauthorizedClient", LocalErrorCode::UnauthorizedClient, &[];
        "ProtocolError" | LocalErrorCode::ProtocolError => "ProtocolError", LocalErrorCode::ProtocolError, &[];
    }

    closed_table! {
        expected_transport / transport_rows: LocalTransportError,
        "R42S2.TRANSPORT.Io" | LocalTransportError::Io(_)
            => "local transport I/O failed: Io",
            LocalTransportError::Io(io_error(NEEDLE_A)), &[NEEDLE_A];
        "R42S2.TRANSPORT.Json" | LocalTransportError::Json(_)
            => "local transport message was invalid: Json",
            LocalTransportError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
        "R42S2.TRANSPORT.InvalidTokenFile" | LocalTransportError::InvalidTokenFile
            => "local transport token is invalid",
            LocalTransportError::InvalidTokenFile, &[];
        "R42S2.TRANSPORT.InsecurePermissions" | LocalTransportError::InsecurePermissions
            => "local transport path permissions are not private",
            LocalTransportError::InsecurePermissions, &[];
        "R42S2.TRANSPORT.Protocol" | LocalTransportError::Protocol
            => "local transport protocol mismatch",
            LocalTransportError::Protocol, &[];
        "R42S2.TRANSPORT.Remote" | LocalTransportError::Remote { code, .. }
            => format!("local supervisor refused: {}", expected_code(code).1),
            LocalTransportError::Remote { code: LocalErrorCode::ProtocolError, retry_after_ms: None }, &[];
        "R42S2.TRANSPORT.Supervisor" | LocalTransportError::Supervisor(error)
            => format!("supervisor startup failed: {}", expected_supervisor(error).1),
            LocalTransportError::Supervisor(crate::SupervisorError::SchemaMismatch), &[];
        "R42S2.TRANSPORT.Account" | LocalTransportError::Account(error)
            => format!("account service failed: {}", expected_account(error).1),
            LocalTransportError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "R42S2.TRANSPORT.StarterOrganization" | LocalTransportError::StarterOrganization(error)
            => format!("starter organization failed: {}", expected_starter(error).1),
            LocalTransportError::StarterOrganization(StarterOrganizationError::EmptyRoster), &[];
        "R42S2.TRANSPORT.ResidentLifecycle" | LocalTransportError::ResidentLifecycle(error)
            => format!("Resident lifecycle failed: {}", expected_lifecycle(error).1),
            LocalTransportError::ResidentLifecycle(ResidentLifecycleError::NotFound), &[];
        "R42S2.TRANSPORT.ResidentConfiguration" | LocalTransportError::ResidentConfiguration(error)
            => format!("Resident configuration failed: {}", expected_configuration(error).1),
            LocalTransportError::ResidentConfiguration(ResidentConfigurationError::ResidentNotFound), &[];
        "R42S2.TRANSPORT.Project" | LocalTransportError::Project(error)
            => format!("Project operation failed: {}", expected_project(error).1),
            LocalTransportError::Project(ProjectError::NotFound), &[];
        "R42S2.TRANSPORT.ProjectPolicy" | LocalTransportError::ProjectPolicy(error)
            => format!("Project Policy failed: {}", expected_policy(error).1),
            LocalTransportError::ProjectPolicy(ProjectPolicyError::ProjectNotFound), &[];
        "R42S2.TRANSPORT.ProjectRepository" | LocalTransportError::ProjectRepository(error)
            => format!("Project Repository failed: {}", expected_repository(error).1),
            LocalTransportError::ProjectRepository(ProjectRepositoryError::ProjectNotFound), &[];
        "R42S2.TRANSPORT.CheckPreflight" | LocalTransportError::CheckPreflight(error)
            => format!("check preflight failed: {}", expected_preflight(error).1),
            LocalTransportError::CheckPreflight(CheckPreflightError::ProjectNotFound), &[];
        "R42S2.TRANSPORT.RecentReceipt" | LocalTransportError::RecentReceipt(error)
            => format!("recent Receipts failed: {}", expected_receipt(error).1),
            LocalTransportError::RecentReceipt(crate::RecentReceiptError::InvalidStore), &[];
        "R42S2.TRANSPORT.SampleProject" | LocalTransportError::SampleProject(error)
            => format!("Sample Project failed: {}", expected_sample(error).1),
            LocalTransportError::SampleProject(SampleProjectError::NotInstalled), &[];
        "R42S2.TRANSPORT.Team" | LocalTransportError::Team(error)
            => format!("Team operation failed: {}", expected_team(error).1),
            LocalTransportError::Team(TeamError::TeamNotFound), &[];
        "R42S2.TRANSPORT.MissionCompletionRead" | LocalTransportError::MissionCompletionRead(error)
            => format!("Mission completion read failed: {}", expected_completion_read(error).1),
            LocalTransportError::MissionCompletionRead(crate::MissionCompletionReadError::Unavailable(crate::CompletionUnavailable::OrphanCompletedEvent)), &[];
        "R42S2.TRANSPORT.OutcomePreparation" | LocalTransportError::OutcomePreparation(error)
            => format!("Outcome preparation failed: {}", expected_preparation(error).1),
            LocalTransportError::OutcomePreparation(crate::PrepareRefusal::ClassificationAbsent), &[];
        "R42S2.TRANSPORT.OutcomePreparationAfterCommit" | LocalTransportError::OutcomePreparationAfterCommit(fault)
            => format!(
                "Outcome preparation failed after the candidate was written: {}",
                expected_post_preparation(fault).1
            ),
            LocalTransportError::OutcomePreparationAfterCommit(PostPreparationFault::Identity {
                field: "manifestId",
                expected: payload_a(),
                observed: payload_a(),
            }), &[NEEDLE_A];
        "R42S2.TRANSPORT.OutcomeCandidateDocument" | LocalTransportError::OutcomeCandidateDocument(fault)
            => format!(
                "Outcome candidate document read failed: {}",
                expected_candidate_document(fault).1
            ),
            LocalTransportError::OutcomeCandidateDocument(CandidateDocumentFault::Manifest(
                crate::PrepareRefusal::Manifest(ManifestStoreRefusal::Absent),
            )), &[];
        "R42S2.TRANSPORT.MissionImpactClassification" | LocalTransportError::MissionImpactClassification(error)
            => format!("Mission impact classification failed: {}", expected_impact_classification(error).1),
            LocalTransportError::MissionImpactClassification(crate::ClassificationCommandError::MalformedRequest(NEEDLE_FIELD)), &[NEEDLE_FIELD];
        "R42S2.TRANSPORT.MissionCompletionCommand" | LocalTransportError::MissionCompletionCommand(error)
            => format!("Mission completion command failed: {}", expected_completion_command(error).1),
            LocalTransportError::MissionCompletionCommand(crate::CompletionCommandError::MalformedRequest(NEEDLE_FIELD)), &[NEEDLE_FIELD];
        "R42S2.TRANSPORT.Mission" | LocalTransportError::Mission(error)
            => format!("Mission operation failed: {}", expected_mission(error).1),
            LocalTransportError::Mission(MissionError::MissionNotFound), &[];
        "R42S2.TRANSPORT.ResourceDiscovery" | LocalTransportError::ResourceDiscovery(error)
            => format!("resource discovery failed: {}", expected_discovery(error).1),
            LocalTransportError::ResourceDiscovery(ResourceDiscoveryError::EndpointNotLoopback), &[];
        "R42S2.TRANSPORT.LocalModelActivation" | LocalTransportError::LocalModelActivation(error)
            => format!("local model activation failed: {}", expected_activation(error).1),
            LocalTransportError::LocalModelActivation(crate::LocalModelActivationError::ModelNotFound), &[];
        "R42S2.TRANSPORT.Outcome" | LocalTransportError::Outcome(error)
            => format!("Outcome failed: {}", expected_publish(error).1),
            LocalTransportError::Outcome(PublishRefusal::Absent), &[];
    }

    // ---- the Outcome sub-tree: slice 1's closed publisher/PDF chain, forwarded whole ----------
    //
    // Independent literals again, not calls into `outcome_publication`'s private witness: this
    // caller has to be able to fail on its own when that chain changes.
    const ROW_WIDTH_EXPECTED: usize = 3;
    const ROW_WIDTH_OBSERVED: usize = 5;
    const CEILING_CONFIGURED: u64 = 1024;
    const CEILING_OBSERVED: u64 = 1025;
    const GAP_EXPECTED: u32 = 2;
    const GAP_FOUND: u32 = 4;
    const HISTORY_EXPECTED: u32 = 7;
    const HISTORY_FOUND: u32 = 3;
    const STATIC_NEEDLE_A: &str = "R42S2_PRIVATE_A column=private_column";

    fn first_uuid() -> Uuid {
        Uuid::parse_str("11111111-1111-4111-8111-111111111111").expect("a fixture UUID parses")
    }

    fn second_uuid() -> Uuid {
        Uuid::parse_str("22222222-2222-4222-8222-222222222222").expect("a fixture UUID parses")
    }

    closed_table! {
        expected_seam / seam_rows: PublicationSeamRefusal,
        "EvaluationAbsent" | PublicationSeamRefusal::EvaluationAbsent
            => "no Evaluation in this Workspace has that digest",
            PublicationSeamRefusal::EvaluationAbsent, &[];
        "CandidateAbsent" | PublicationSeamRefusal::CandidateAbsent
            => "no Artifact in this Workspace has that digest",
            PublicationSeamRefusal::CandidateAbsent, &[];
        "SubjectIsNotAnArtifact" | PublicationSeamRefusal::SubjectIsNotAnArtifact
            => "the Evaluation's subject is not an Artifact",
            PublicationSeamRefusal::SubjectIsNotAnArtifact, &[];
        "SubjectIsNotTheCandidate" | PublicationSeamRefusal::SubjectIsNotTheCandidate
            => "the Evaluation is about different bytes than the candidate",
            PublicationSeamRefusal::SubjectIsNotTheCandidate, &[];
        "VerdictIsNotMeets" | PublicationSeamRefusal::VerdictIsNotMeets
            => "the Evaluation's verdict is not `meets`",
            PublicationSeamRefusal::VerdictIsNotMeets, &[];
        "MissionDiffers" | PublicationSeamRefusal::MissionDiffers
            => "the Evaluation's Mission is not this Outcome's Mission",
            PublicationSeamRefusal::MissionDiffers, &[];
        "CitedEnvelopeDisagrees" | PublicationSeamRefusal::CitedEnvelopeDisagrees
            => "the supplied digest envelope is not the one the owning module verified",
            PublicationSeamRefusal::CitedEnvelopeDisagrees, &[];
        "Unverified" | PublicationSeamRefusal::Unverified
            => "a cited record did not verify",
            PublicationSeamRefusal::Unverified, &[];
    }

    closed_table! {
        expected_malformed_outcome / malformed_outcome_rows: MalformedOutcome,
        "Magic" | MalformedOutcome::Magic
            => "magic",
            MalformedOutcome::Magic, &[];
        "Truncated" | MalformedOutcome::Truncated
            => "truncated",
            MalformedOutcome::Truncated, &[];
        "TrailingBytes" | MalformedOutcome::TrailingBytes
            => "trailing_bytes",
            MalformedOutcome::TrailingBytes, &[];
        "UnknownTag" | MalformedOutcome::UnknownTag
            => "unknown_tag",
            MalformedOutcome::UnknownTag, &[];
        "OverLimitLength" | MalformedOutcome::OverLimitLength
            => "over_limit_length",
            MalformedOutcome::OverLimitLength, &[];
        "InvalidUtf8" | MalformedOutcome::InvalidUtf8
            => "invalid_utf8",
            MalformedOutcome::InvalidUtf8, &[];
        "DigestValue" | MalformedOutcome::DigestValue
            => "digest_value",
            MalformedOutcome::DigestValue, &[];
        "DigestEnvelope" | MalformedOutcome::DigestEnvelope
            => "digest_envelope",
            MalformedOutcome::DigestEnvelope, &[];
        "PinnedRevision" | MalformedOutcome::PinnedRevision
            => "pinned_revision",
            MalformedOutcome::PinnedRevision, &[];
        "EmptyText" | MalformedOutcome::EmptyText
            => "empty_text",
            MalformedOutcome::EmptyText, &[];
        "UntrimmedText" | MalformedOutcome::UntrimmedText
            => "untrimmed_text",
            MalformedOutcome::UntrimmedText, &[];
        "TextTooLong" | MalformedOutcome::TextTooLong
            => "text_too_long",
            MalformedOutcome::TextTooLong, &[];
        "ControlCharacter" | MalformedOutcome::ControlCharacter
            => "control_character",
            MalformedOutcome::ControlCharacter, &[];
        "LineBreakInLabel" | MalformedOutcome::LineBreakInLabel
            => "line_break_in_label",
            MalformedOutcome::LineBreakInLabel, &[];
        "Token" | MalformedOutcome::Token
            => "token",
            MalformedOutcome::Token, &[];
        "UnknownVersion" | MalformedOutcome::UnknownVersion
            => "unknown_version",
            MalformedOutcome::UnknownVersion, &[];
        "ReferenceIdentityRequired" | MalformedOutcome::ReferenceIdentityRequired
            => "reference_identity_required",
            MalformedOutcome::ReferenceIdentityRequired, &[];
        "ReferenceIdentityNotCarried" | MalformedOutcome::ReferenceIdentityNotCarried
            => "reference_identity_not_carried",
            MalformedOutcome::ReferenceIdentityNotCarried, &[];
        "RetiredVersion" | MalformedOutcome::RetiredVersion
            => "retired_version",
            MalformedOutcome::RetiredVersion, &[];
        "NonCanonicalOrder" | MalformedOutcome::NonCanonicalOrder
            => "non_canonical_order",
            MalformedOutcome::NonCanonicalOrder, &[];
        "NoSuccessConditions" | MalformedOutcome::NoSuccessConditions
            => "no_success_conditions",
            MalformedOutcome::NoSuccessConditions, &[];
        "MinorUnitsExponent" | MalformedOutcome::MinorUnitsExponent
            => "minor_units_exponent",
            MalformedOutcome::MinorUnitsExponent, &[];
        "SpendCoverage" | MalformedOutcome::SpendCoverage
            => "spend_coverage",
            MalformedOutcome::SpendCoverage, &[];
        "SourceKind" | MalformedOutcome::SourceKind
            => "source_kind",
            MalformedOutcome::SourceKind, &[];
        "CrossWorkspace" | MalformedOutcome::CrossWorkspace
            => "cross_workspace",
            MalformedOutcome::CrossWorkspace, &[];
    }

    closed_table! {
        expected_typst / typst_rows: TypstRefusal,
        "UnknownRendererVersion" | TypstRefusal::UnknownRendererVersion(_)
            => "UnknownRendererVersion",
            TypstRefusal::UnknownRendererVersion(payload_a()), &[NEEDLE_A];
        "UnclosedFrontMatter" | TypstRefusal::UnclosedFrontMatter
            => "UnclosedFrontMatter",
            TypstRefusal::UnclosedFrontMatter, &[];
        "FrontMatterNotKeyValue" | TypstRefusal::FrontMatterNotKeyValue(_)
            => "FrontMatterNotKeyValue",
            TypstRefusal::FrontMatterNotKeyValue(payload_a()), &[NEEDLE_A];
        "UnclosedCodeFence" | TypstRefusal::UnclosedCodeFence
            => "UnclosedCodeFence",
            TypstRefusal::UnclosedCodeFence, &[];
        "HeadingTooDeep" | TypstRefusal::HeadingTooDeep(_)
            => "HeadingTooDeep",
            TypstRefusal::HeadingTooDeep(payload_a()), &[NEEDLE_A];
        "UnescapedConstruct" | TypstRefusal::UnescapedConstruct { .. }
            => "UnescapedConstruct",
            TypstRefusal::UnescapedConstruct { character: '#', line: payload_a() }, &[NEEDLE_A];
        "TableRowWidth" | TypstRefusal::TableRowWidth { expected, observed }
            => format!("TableRowWidth(expected={expected}, observed={observed})"),
            TypstRefusal::TableRowWidth { expected: ROW_WIDTH_EXPECTED, observed: ROW_WIDTH_OBSERVED }, &[];
    }

    closed_table! {
        expected_pdf / pdf_rows: PdfRefusal,
        "NotUtf8" | PdfRefusal::NotUtf8
            => "the exported document is not UTF-8",
            PdfRefusal::NotUtf8, &[];
        "Translate" | PdfRefusal::Translate(refusal)
            => format!("Translate.{}", expected_typst(refusal).1),
            PdfRefusal::Translate(TypstRefusal::UnknownRendererVersion(payload_a())), &[NEEDLE_A];
        "EmbeddedFontSetEmpty" | PdfRefusal::EmbeddedFontSetEmpty
            => "the render profile embeds no font, and this renderer never looks for one on the \
                host",
            PdfRefusal::EmbeddedFontSetEmpty, &[];
        "Compile" | PdfRefusal::Compile(_)
            => "Compile",
            PdfRefusal::Compile(payload_a()), &[NEEDLE_A];
        "Serialize" | PdfRefusal::Serialize(_)
            => "Serialize",
            PdfRefusal::Serialize(payload_b()), &[NEEDLE_B];
    }

    closed_table! {
        expected_manifest / manifest_rows: ManifestStoreRefusal,
        "Absent" | ManifestStoreRefusal::Absent
            => "Absent",
            ManifestStoreRefusal::Absent, &[];
        "CrossWorkspace" | ManifestStoreRefusal::CrossWorkspace
            => "CrossWorkspace",
            ManifestStoreRefusal::CrossWorkspace, &[];
        "BytesDisagree" | ManifestStoreRefusal::BytesDisagree
            => "BytesDisagree",
            ManifestStoreRefusal::BytesDisagree, &[];
        "ColumnDisagrees" | ManifestStoreRefusal::ColumnDisagrees { .. }
            => "ColumnDisagrees",
            ManifestStoreRefusal::ColumnDisagrees { column: STATIC_NEEDLE_A }, &[NEEDLE_A];
        "ManifestTooLarge" | ManifestStoreRefusal::ManifestTooLarge { configured, observed }
            => format!("ManifestTooLarge(configured={configured}, observed={observed})"),
            ManifestStoreRefusal::ManifestTooLarge { configured: CEILING_CONFIGURED, observed: CEILING_OBSERVED }, &[];
        "Malformed" | ManifestStoreRefusal::Malformed(reason)
            => format!("Malformed.{}", expected_malformed_outcome(reason).1),
            ManifestStoreRefusal::Malformed(MalformedOutcome::Magic), &[];
        "Irreconcilable" | ManifestStoreRefusal::Irreconcilable { .. }
            => "Irreconcilable",
            ManifestStoreRefusal::Irreconcilable { detail: payload_a() }, &[NEEDLE_A];
        "CandidateNotAccounted" | ManifestStoreRefusal::CandidateNotAccounted { .. }
            => "CandidateNotAccounted",
            ManifestStoreRefusal::CandidateNotAccounted { reason: STATIC_NEEDLE_A }, &[NEEDLE_A];
        "Store" | ManifestStoreRefusal::Store(_)
            => "Store",
            ManifestStoreRefusal::Store(payload_a()), &[NEEDLE_A];
    }

    closed_table! {
        expected_publish / publish_rows: PublishRefusal,
        "R42S2.OUTCOME.Seam" | PublishRefusal::Seam(refusal)
            => expected_seam(refusal).1,
            PublishRefusal::Seam(PublicationSeamRefusal::EvaluationAbsent), &[];
        "R42S2.OUTCOME.NoManifestForCandidate" | PublishRefusal::NoManifestForCandidate
            => "no prepared manifest names that candidate Artifact",
            PublishRefusal::NoManifestForCandidate, &[];
        "R42S2.OUTCOME.Manifest" | PublishRefusal::Manifest(refusal)
            => format!("outcome manifest refused: {}", expected_manifest(refusal).1),
            PublishRefusal::Manifest(ManifestStoreRefusal::Store(payload_a())), &[NEEDLE_A];
        "R42S2.OUTCOME.ManifestMissionDiffers" | PublishRefusal::ManifestMissionDiffers { .. }
            => "publication refused: ManifestMissionDiffers",
            PublishRefusal::ManifestMissionDiffers { manifest: first_uuid(), requested: second_uuid() }, &[];
        "R42S2.OUTCOME.Completion" | PublishRefusal::Completion(_)
            => "publication refused: Completion",
            PublishRefusal::Completion(payload_a()), &[NEEDLE_A];
        "R42S2.OUTCOME.AppendixRequired" | PublishRefusal::AppendixRequired
            => "Policy classified this Mission high-impact and the candidate carries no \
                verification appendix",
            PublishRefusal::AppendixRequired, &[];
        "R42S2.OUTCOME.VersionGap" | PublishRefusal::VersionGap { expected, found }
            => format!("the next publication version for this Mission is {expected} and {found} was about to be written"),
            PublishRefusal::VersionGap { expected: GAP_EXPECTED, found: GAP_FOUND }, &[];
        "R42S2.OUTCOME.AlreadyPublished" | PublishRefusal::AlreadyPublished
            => "that candidate or Evaluation is already published",
            PublishRefusal::AlreadyPublished, &[];
        "R42S2.OUTCOME.HistoryNotContiguous" | PublishRefusal::HistoryNotContiguous { expected, found }
            => format!("this Mission's publication history is not contiguous from 1: version {expected} is missing and {found} versions are stored"),
            PublishRefusal::HistoryNotContiguous { expected: HISTORY_EXPECTED, found: HISTORY_FOUND }, &[];
        "R42S2.OUTCOME.QualifyingVerdictNotMeets" | PublishRefusal::QualifyingVerdictNotMeets
            => "the Evaluation this publication cites does not carry a `meets` verdict",
            PublishRefusal::QualifyingVerdictNotMeets, &[];
        "R42S2.OUTCOME.MissionBindingBroken" | PublishRefusal::MissionBindingBroken { .. }
            => "publication refused: MissionBindingBroken",
            PublishRefusal::MissionBindingBroken { what: STATIC_NEEDLE_A, named: first_uuid(), relation: second_uuid() }, &[NEEDLE_A];
        "R42S2.OUTCOME.Pdf" | PublishRefusal::Pdf(refusal)
            => format!("the document did not render: {}", expected_pdf(refusal).1),
            PublishRefusal::Pdf(PdfRefusal::Compile(payload_a())), &[NEEDLE_A];
        "R42S2.OUTCOME.Absent" | PublishRefusal::Absent
            => "this Mission has no published Outcome",
            PublishRefusal::Absent, &[];
        "R42S2.OUTCOME.Account" | PublishRefusal::Account(error)
            => format!("publication refused: Account.{}", expected_account(error).1),
            PublishRefusal::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "R42S2.OUTCOME.Unverified" | PublishRefusal::Unverified(_)
            => "publication refused: Unverified",
            PublishRefusal::Unverified(payload_a()), &[NEEDLE_A];
        "R42S2.OUTCOME.Store" | PublishRefusal::Store(_)
            => "publication refused: Store",
            PublishRefusal::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "R42S2.OUTCOME.CandidateIsNotMissionScoped" | PublishRefusal::CandidateIsNotMissionScoped { .. }
            => "publication refused: CandidateIsNotMissionScoped",
            PublishRefusal::CandidateIsNotMissionScoped { relation: second_uuid() }, &[];
    }

    closed_table! {
        expected_proposal / proposal_rows: ProposalError,
        "Account" | ProposalError::Account(..)
            => "Account",
            ProposalError::Account(OperatorAccountError::NotAuthenticated), &[];
        "Oversize" | ProposalError::Oversize
            => "Oversize",
            ProposalError::Oversize, &[];
        "Malformed" | ProposalError::Malformed(..)
            => "Malformed",
            ProposalError::Malformed(crate::MalformedProposal::Magic), &[];
        "NotCanonical" | ProposalError::NotCanonical
            => "NotCanonical",
            ProposalError::NotCanonical, &[];
        "Inconsistent" | ProposalError::Inconsistent(..)
            => "Inconsistent",
            ProposalError::Inconsistent(crate::InconsistentProposal::WorkspaceScope), &[];
        "NotFound" | ProposalError::NotFound
            => "NotFound",
            ProposalError::NotFound, &[];
        "DigestCollision" | ProposalError::DigestCollision
            => "DigestCollision",
            ProposalError::DigestCollision, &[];
        "InvalidStore" | ProposalError::InvalidStore
            => "InvalidStore",
            ProposalError::InvalidStore, &[];
        "Store" | ProposalError::Store(..)
            => "Store",
            ProposalError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | ProposalError::Json(..)
            => "Json",
            ProposalError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_candidate / candidate_rows: CandidateError,
        "Account" | CandidateError::Account(..)
            => "Account",
            CandidateError::Account(OperatorAccountError::NotAuthenticated), &[];
        "Malformed" | CandidateError::Malformed(..)
            => "Malformed",
            CandidateError::Malformed(crate::MalformedCandidate::Magic), &[];
        "Inconsistent" | CandidateError::Inconsistent(..)
            => "Inconsistent",
            CandidateError::Inconsistent(crate::InconsistentCandidate::ProposalNotFound), &[];
        "NotFound" | CandidateError::NotFound
            => "NotFound",
            CandidateError::NotFound, &[];
        "InvalidStore" | CandidateError::InvalidStore
            => "InvalidStore",
            CandidateError::InvalidStore, &[];
        "Store" | CandidateError::Store(..)
            => "Store",
            CandidateError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | CandidateError::Json(..)
            => "Json",
            CandidateError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_artifact / artifact_rows: ArtifactError,
        "Account" | ArtifactError::Account(..)
            => "Account",
            ArtifactError::Account(OperatorAccountError::NotAuthenticated), &[];
        "Malformed" | ArtifactError::Malformed(..)
            => "Malformed",
            ArtifactError::Malformed(crate::MalformedArtifact::Magic), &[];
        "Inconsistent" | ArtifactError::Inconsistent(..)
            => "Inconsistent",
            ArtifactError::Inconsistent(crate::InconsistentArtifact::WorkspaceScope), &[];
        "NotFound" | ArtifactError::NotFound
            => "NotFound",
            ArtifactError::NotFound, &[];
        "DigestCollision" | ArtifactError::DigestCollision
            => "DigestCollision",
            ArtifactError::DigestCollision, &[];
        "InvalidStore" | ArtifactError::InvalidStore
            => "InvalidStore",
            ArtifactError::InvalidStore, &[];
        "SupersessionTooLong" | ArtifactError::SupersessionTooLong { .. }
            => "SupersessionTooLong",
            ArtifactError::SupersessionTooLong { bound: 7 }, &[];
        "Store" | ArtifactError::Store(..)
            => "Store",
            ArtifactError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | ArtifactError::Json(..)
            => "Json",
            ArtifactError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_evaluation / evaluation_rows: EvaluationError,
        "Account" | EvaluationError::Account(..)
            => "Account",
            EvaluationError::Account(OperatorAccountError::NotAuthenticated), &[];
        "Malformed" | EvaluationError::Malformed(..)
            => "Malformed",
            EvaluationError::Malformed(crate::MalformedEvaluation::Magic), &[];
        "Inconsistent" | EvaluationError::Inconsistent(..)
            => "Inconsistent",
            EvaluationError::Inconsistent(crate::InconsistentEvaluation::ProposalNotFound), &[];
        "NotFound" | EvaluationError::NotFound
            => "NotFound",
            EvaluationError::NotFound, &[];
        "InvalidStore" | EvaluationError::InvalidStore
            => "InvalidStore",
            EvaluationError::InvalidStore, &[];
        "SubjectNotStorable" | EvaluationError::SubjectNotStorable
            => "SubjectNotStorable",
            EvaluationError::SubjectNotStorable, &[];
        "SupersessionTooLong" | EvaluationError::SupersessionTooLong { .. }
            => "SupersessionTooLong",
            EvaluationError::SupersessionTooLong { bound: 7 }, &[];
        "Store" | EvaluationError::Store(..)
            => "Store",
            EvaluationError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_ruling / ruling_rows: RulingError,
        "Account" | RulingError::Account(..)
            => "Account",
            RulingError::Account(OperatorAccountError::NotAuthenticated), &[];
        "Malformed" | RulingError::Malformed(..)
            => "Malformed",
            RulingError::Malformed(crate::MalformedRuling::Magic), &[];
        "Inconsistent" | RulingError::Inconsistent(..)
            => "Inconsistent",
            RulingError::Inconsistent(crate::InconsistentRuling::ProposalNotFound), &[];
        "NotFound" | RulingError::NotFound
            => "NotFound",
            RulingError::NotFound, &[];
        "InvalidStore" | RulingError::InvalidStore
            => "InvalidStore",
            RulingError::InvalidStore, &[];
        "Store" | RulingError::Store(..)
            => "Store",
            RulingError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | RulingError::Json(..)
            => "Json",
            RulingError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
    }

    closed_table! {
        expected_completion / completion_rows: CompletionReadRefusal,
        "Absent" | CompletionReadRefusal::Absent
            => "Absent",
            CompletionReadRefusal::Absent, &[];
        "CrossWorkspace" | CompletionReadRefusal::CrossWorkspace
            => "CrossWorkspace",
            CompletionReadRefusal::CrossWorkspace, &[];
        "BytesDisagree" | CompletionReadRefusal::BytesDisagree
            => "BytesDisagree",
            CompletionReadRefusal::BytesDisagree, &[];
        "ColumnDisagrees" | CompletionReadRefusal::ColumnDisagrees(..)
            => "ColumnDisagrees",
            CompletionReadRefusal::ColumnDisagrees(STATIC_NEEDLE_A), &[];
        "SupersessionAbsent" | CompletionReadRefusal::SupersessionAbsent
            => "SupersessionAbsent",
            CompletionReadRefusal::SupersessionAbsent, &[];
        "SupersessionUnverified" | CompletionReadRefusal::SupersessionUnverified(..)
            => "SupersessionUnverified",
            CompletionReadRefusal::SupersessionUnverified(payload_a()), &[NEEDLE_A];
        "SupersessionOtherMission" | CompletionReadRefusal::SupersessionOtherMission
            => "SupersessionOtherMission",
            CompletionReadRefusal::SupersessionOtherMission, &[];
        "SupersessionCycle" | CompletionReadRefusal::SupersessionCycle
            => "SupersessionCycle",
            CompletionReadRefusal::SupersessionCycle, &[];
        "MissionProjectDisagrees" | CompletionReadRefusal::MissionProjectDisagrees(..)
            => "MissionProjectDisagrees",
            CompletionReadRefusal::MissionProjectDisagrees(STATIC_NEEDLE_A), &[];
        "ConditionProjectionDisagrees" | CompletionReadRefusal::ConditionProjectionDisagrees { .. }
            => "ConditionProjectionDisagrees",
            CompletionReadRefusal::ConditionProjectionDisagrees { ordinal: 3, column: STATIC_NEEDLE_A }, &[NEEDLE_A];
        "ConditionsNotExactlyOnce" | CompletionReadRefusal::ConditionsNotExactlyOnce { .. }
            => "ConditionsNotExactlyOnce",
            CompletionReadRefusal::ConditionsNotExactlyOnce { declared: 3, stored: 5 }, &[];
        "DeclaredConditionsMoved" | CompletionReadRefusal::DeclaredConditionsMoved
            => "DeclaredConditionsMoved",
            CompletionReadRefusal::DeclaredConditionsMoved, &[];
        "MissionNotAdmitted" | CompletionReadRefusal::MissionNotAdmitted
            => "MissionNotAdmitted",
            CompletionReadRefusal::MissionNotAdmitted, &[];
        "MissionAdmissionUnreadable" | CompletionReadRefusal::MissionAdmissionUnreadable { .. }
            => "MissionAdmissionUnreadable",
            CompletionReadRefusal::MissionAdmissionUnreadable { sequence: 11 }, &[];
        "BoundaryOutOfRange" | CompletionReadRefusal::BoundaryOutOfRange
            => "BoundaryOutOfRange",
            CompletionReadRefusal::BoundaryOutOfRange, &[];
        "EventCount" | CompletionReadRefusal::EventCount(..)
            => "EventCount",
            CompletionReadRefusal::EventCount(3), &[];
        "Store" | CompletionReadRefusal::Store(..)
            => "Store",
            CompletionReadRefusal::Store(payload_a()), &[NEEDLE_A];
    }

    closed_table! {
        expected_startup_pass / startup_pass_rows: StartupPass,
        "Project" | StartupPass::Project => "Project", StartupPass::Project, &[];
        "Mission" | StartupPass::Mission => "Mission", StartupPass::Mission, &[];
        "MissionImpactClassification" | StartupPass::MissionImpactClassification => "MissionImpactClassification", StartupPass::MissionImpactClassification, &[];
        "OutcomeManifest" | StartupPass::OutcomeManifest => "OutcomeManifest", StartupPass::OutcomeManifest, &[];
        "OutcomePublication" | StartupPass::OutcomePublication => "OutcomePublication", StartupPass::OutcomePublication, &[];
        "MissionCompletion" | StartupPass::MissionCompletion => "MissionCompletion", StartupPass::MissionCompletion, &[];
        "Proposal" | StartupPass::Proposal => "Proposal", StartupPass::Proposal, &[];
        "Evaluation" | StartupPass::Evaluation => "Evaluation", StartupPass::Evaluation, &[];
        "Artifact" | StartupPass::Artifact => "Artifact", StartupPass::Artifact, &[];
        "Invocation" | StartupPass::Invocation => "Invocation", StartupPass::Invocation, &[];
        "Ruling" | StartupPass::Ruling => "Ruling", StartupPass::Ruling, &[];
        "Candidate" | StartupPass::Candidate => "Candidate", StartupPass::Candidate, &[];
        "ProjectRepository" | StartupPass::ProjectRepository => "ProjectRepository", StartupPass::ProjectRepository, &[];
        "SampleProject" | StartupPass::SampleProject => "SampleProject", StartupPass::SampleProject, &[];
        "Team" | StartupPass::Team => "Team", StartupPass::Team, &[];
        "ProjectPolicy" | StartupPass::ProjectPolicy => "ProjectPolicy", StartupPass::ProjectPolicy, &[];
        "StarterOrganization" | StartupPass::StarterOrganization => "StarterOrganization", StartupPass::StarterOrganization, &[];
        "ResidentLifecycle" | StartupPass::ResidentLifecycle => "ResidentLifecycle", StartupPass::ResidentLifecycle, &[];
        "ResidentConfiguration" | StartupPass::ResidentConfiguration => "ResidentConfiguration", StartupPass::ResidentConfiguration, &[];
        "LocalModelActivation" | StartupPass::LocalModelActivation => "LocalModelActivation", StartupPass::LocalModelActivation, &[];
        "Run" | StartupPass::Run => "Run", StartupPass::Run, &[];
    }

    closed_table! {
        expected_malformed_classification / malformed_classification_rows: MalformedClassification,
        "Magic" | MalformedClassification::Magic => "magic", MalformedClassification::Magic, &[];
        "Truncated" | MalformedClassification::Truncated => "truncated", MalformedClassification::Truncated, &[];
        "TrailingBytes" | MalformedClassification::TrailingBytes => "trailing_bytes", MalformedClassification::TrailingBytes, &[];
        "UnknownTag" | MalformedClassification::UnknownTag => "unknown_tag", MalformedClassification::UnknownTag, &[];
        "InvalidUtf8" | MalformedClassification::InvalidUtf8 => "invalid_utf8", MalformedClassification::InvalidUtf8, &[];
        "RecordTooLarge" | MalformedClassification::RecordTooLarge => "record_too_large", MalformedClassification::RecordTooLarge, &[];
        "OverLimitLength" | MalformedClassification::OverLimitLength => "over_limit_length", MalformedClassification::OverLimitLength, &[];
        "RuleIdBasisMismatch" | MalformedClassification::RuleIdBasisMismatch => "rule_id_basis_mismatch", MalformedClassification::RuleIdBasisMismatch, &[];
        "RuleId" | MalformedClassification::RuleId => "rule_id", MalformedClassification::RuleId, &[];
        "EmptyText" | MalformedClassification::EmptyText => "empty_text", MalformedClassification::EmptyText, &[];
        "UntrimmedText" | MalformedClassification::UntrimmedText => "untrimmed_text", MalformedClassification::UntrimmedText, &[];
        "TextTooLong" | MalformedClassification::TextTooLong => "text_too_long", MalformedClassification::TextTooLong, &[];
        "ControlCharacter" | MalformedClassification::ControlCharacter => "control_character", MalformedClassification::ControlCharacter, &[];
        "Revision" | MalformedClassification::Revision => "revision", MalformedClassification::Revision, &[];
        "SupersedesDigest" | MalformedClassification::SupersedesDigest => "supersedes_digest", MalformedClassification::SupersedesDigest, &[];
    }

    closed_table! {
        expected_predecessor_fault / predecessor_fault_rows: PredecessorFault,
        "NotStored" | PredecessorFault::NotStored
            => "not_stored",
            PredecessorFault::NotStored, &[];
        "Unverifiable" | PredecessorFault::Unverifiable(_)
            => "unverifiable",
            PredecessorFault::Unverifiable(payload_a()), &[NEEDLE_A];
        "InAnotherWorkspace" | PredecessorFault::InAnotherWorkspace
            => "in_another_workspace",
            PredecessorFault::InAnotherWorkspace, &[];
        "ForAnotherMission" | PredecessorFault::ForAnotherMission
            => "for_another_mission",
            PredecessorFault::ForAnotherMission, &[];
    }

    // B6/R58.3: the Event-side vocabulary, walked LABEL BY LABEL rather than by enum arm. The enum
    // has three arms and fourteen reachable cases, because `Disagrees` carries twelve field labels
    // and a caller matches on the label, not on the arm (B6.11).
    closed_table! {
        expected_classification_event / classification_event_rows: ClassificationEventError,
        "Malformed" | ClassificationEventError::Malformed
            => "malformed", ClassificationEventError::Malformed, &[];
        "Unaccounted" | ClassificationEventError::Unaccounted
            => "unaccounted", ClassificationEventError::Unaccounted, &[];
        "DisagreesOuterOccurredAtMs" | ClassificationEventError::Disagrees { field: ClassificationEventField::OuterOccurredAtMs }
            => "disagrees.outer_occurred_at_ms",
            ClassificationEventError::Disagrees { field: ClassificationEventField::OuterOccurredAtMs }, &[];
        "DisagreesPayloadWorkspaceId" | ClassificationEventError::Disagrees { field: ClassificationEventField::PayloadWorkspaceId }
            => "disagrees.payload_workspace_id",
            ClassificationEventError::Disagrees { field: ClassificationEventField::PayloadWorkspaceId }, &[];
        "DisagreesClassificationId" | ClassificationEventError::Disagrees { field: ClassificationEventField::ClassificationId }
            => "disagrees.classification_id",
            ClassificationEventError::Disagrees { field: ClassificationEventField::ClassificationId }, &[];
        "DisagreesMissionId" | ClassificationEventError::Disagrees { field: ClassificationEventField::MissionId }
            => "disagrees.mission_id",
            ClassificationEventError::Disagrees { field: ClassificationEventField::MissionId }, &[];
        "DisagreesProjectId" | ClassificationEventError::Disagrees { field: ClassificationEventField::ProjectId }
            => "disagrees.project_id",
            ClassificationEventError::Disagrees { field: ClassificationEventField::ProjectId }, &[];
        "DisagreesVersion" | ClassificationEventError::Disagrees { field: ClassificationEventField::Version }
            => "disagrees.version",
            ClassificationEventError::Disagrees { field: ClassificationEventField::Version }, &[];
        "DisagreesImpact" | ClassificationEventError::Disagrees { field: ClassificationEventField::Impact }
            => "disagrees.impact",
            ClassificationEventError::Disagrees { field: ClassificationEventField::Impact }, &[];
        "DisagreesBasis" | ClassificationEventError::Disagrees { field: ClassificationEventField::Basis }
            => "disagrees.basis",
            ClassificationEventError::Disagrees { field: ClassificationEventField::Basis }, &[];
        "DisagreesPolicyRevision" | ClassificationEventError::Disagrees { field: ClassificationEventField::PolicyRevision }
            => "disagrees.policy_revision",
            ClassificationEventError::Disagrees { field: ClassificationEventField::PolicyRevision }, &[];
        "DisagreesCharterRevision" | ClassificationEventError::Disagrees { field: ClassificationEventField::CharterRevision }
            => "disagrees.charter_revision",
            ClassificationEventError::Disagrees { field: ClassificationEventField::CharterRevision }, &[];
        "DisagreesClassifiedAtMs" | ClassificationEventError::Disagrees { field: ClassificationEventField::ClassifiedAtMs }
            => "disagrees.classified_at_ms",
            ClassificationEventError::Disagrees { field: ClassificationEventField::ClassifiedAtMs }, &[];
        "DisagreesCanonicalBytesBase64" | ClassificationEventError::Disagrees { field: ClassificationEventField::CanonicalBytesBase64 }
            => "disagrees.canonical_bytes_base64",
            ClassificationEventError::Disagrees { field: ClassificationEventField::CanonicalBytesBase64 }, &[];
    }

    closed_table! {
        expected_classification / classification_rows: ClassificationStoreError,
        "DigestMismatch" | ClassificationStoreError::DigestMismatch
            => "digest_mismatch", ClassificationStoreError::DigestMismatch, &[];
        "EventAbsent" | ClassificationStoreError::EventAbsent
            => "event_absent", ClassificationStoreError::EventAbsent, &[];
        "EventDuplicated" | ClassificationStoreError::EventDuplicated { .. }
            => "event_duplicated", ClassificationStoreError::EventDuplicated { count: 2 }, &[];
        "Malformed" | ClassificationStoreError::Malformed(reason)
            => format!("malformed.{}", expected_malformed_classification(reason).1),
            ClassificationStoreError::Malformed(MalformedClassification::Magic), &[];
        "ColumnsDisagree" | ClassificationStoreError::ColumnsDisagree
            => "columns_disagree", ClassificationStoreError::ColumnsDisagree, &[];
        "CitedIdentityMismatch" | ClassificationStoreError::CitedIdentityMismatch
            => "cited_identity_mismatch", ClassificationStoreError::CitedIdentityMismatch, &[];
        "CrossWorkspace" | ClassificationStoreError::CrossWorkspace
            => "cross_workspace", ClassificationStoreError::CrossWorkspace, &[];
        "CopiedBitDisagrees" | ClassificationStoreError::CopiedBitDisagrees
            => "copied_bit_disagrees", ClassificationStoreError::CopiedBitDisagrees, &[];
        "PolicyProjectIsNotTheMissions" | ClassificationStoreError::PolicyProjectIsNotTheMissions
            => "policy_project_is_not_the_missions",
            ClassificationStoreError::PolicyProjectIsNotTheMissions, &[];
        "PolicyRevisionHasAnotherCharter" | ClassificationStoreError::PolicyRevisionHasAnotherCharter
            => "policy_revision_has_another_charter",
            ClassificationStoreError::PolicyRevisionHasAnotherCharter, &[];
        "Predecessor" | ClassificationStoreError::Predecessor { fault, .. }
            => format!("predecessor.{}", expected_predecessor_fault(fault).1),
            ClassificationStoreError::Predecessor {
                digest: digest_b(),
                fault: PredecessorFault::NotStored,
            }, &[];
        "Store" | ClassificationStoreError::Store(_)
            => "store", ClassificationStoreError::Store(payload_a()), &[NEEDLE_A];
    }

    closed_table! {
        expected_manifest_plain / manifest_plain_rows: ManifestStoreRefusal,
        "Absent" | ManifestStoreRefusal::Absent => "Absent", ManifestStoreRefusal::Absent, &[];
        "CrossWorkspace" | ManifestStoreRefusal::CrossWorkspace
            => "CrossWorkspace", ManifestStoreRefusal::CrossWorkspace, &[];
        "BytesDisagree" | ManifestStoreRefusal::BytesDisagree
            => "BytesDisagree", ManifestStoreRefusal::BytesDisagree, &[];
        "ColumnDisagrees" | ManifestStoreRefusal::ColumnDisagrees { .. }
            => "ColumnDisagrees",
            ManifestStoreRefusal::ColumnDisagrees { column: STATIC_NEEDLE_A }, &[NEEDLE_A];
        "ManifestTooLarge" | ManifestStoreRefusal::ManifestTooLarge { .. }
            => "ManifestTooLarge",
            ManifestStoreRefusal::ManifestTooLarge { configured: CEILING_CONFIGURED, observed: CEILING_OBSERVED }, &[];
        "Malformed" | ManifestStoreRefusal::Malformed(_)
            => "Malformed", ManifestStoreRefusal::Malformed(MalformedOutcome::Magic), &[];
        "Irreconcilable" | ManifestStoreRefusal::Irreconcilable { .. }
            => "Irreconcilable",
            ManifestStoreRefusal::Irreconcilable { detail: payload_a() }, &[NEEDLE_A];
        "CandidateNotAccounted" | ManifestStoreRefusal::CandidateNotAccounted { .. }
            => "CandidateNotAccounted",
            ManifestStoreRefusal::CandidateNotAccounted { reason: STATIC_NEEDLE_A }, &[NEEDLE_A];
        "Store" | ManifestStoreRefusal::Store(_)
            => "Store", ManifestStoreRefusal::Store(payload_a()), &[NEEDLE_A];
    }

    closed_table! {
        expected_publish_plain / publish_plain_rows: PublishRefusal,
        "Seam" | PublishRefusal::Seam(_)
            => "Seam", PublishRefusal::Seam(PublicationSeamRefusal::EvaluationAbsent), &[];
        "NoManifestForCandidate" | PublishRefusal::NoManifestForCandidate
            => "NoManifestForCandidate", PublishRefusal::NoManifestForCandidate, &[];
        "Manifest" | PublishRefusal::Manifest(_)
            => "Manifest", PublishRefusal::Manifest(ManifestStoreRefusal::Absent), &[];
        "ManifestMissionDiffers" | PublishRefusal::ManifestMissionDiffers { .. }
            => "ManifestMissionDiffers",
            PublishRefusal::ManifestMissionDiffers { manifest: first_uuid(), requested: second_uuid() }, &[];
        "Completion" | PublishRefusal::Completion(_)
            => "Completion", PublishRefusal::Completion(payload_a()), &[NEEDLE_A];
        "AppendixRequired" | PublishRefusal::AppendixRequired
            => "AppendixRequired", PublishRefusal::AppendixRequired, &[];
        "VersionGap" | PublishRefusal::VersionGap { .. }
            => "VersionGap", PublishRefusal::VersionGap { expected: GAP_EXPECTED, found: GAP_FOUND }, &[];
        "AlreadyPublished" | PublishRefusal::AlreadyPublished
            => "AlreadyPublished", PublishRefusal::AlreadyPublished, &[];
        "HistoryNotContiguous" | PublishRefusal::HistoryNotContiguous { .. }
            => "HistoryNotContiguous",
            PublishRefusal::HistoryNotContiguous { expected: HISTORY_EXPECTED, found: HISTORY_FOUND }, &[];
        "QualifyingVerdictNotMeets" | PublishRefusal::QualifyingVerdictNotMeets
            => "QualifyingVerdictNotMeets", PublishRefusal::QualifyingVerdictNotMeets, &[];
        "MissionBindingBroken" | PublishRefusal::MissionBindingBroken { .. }
            => "MissionBindingBroken",
            PublishRefusal::MissionBindingBroken { what: STATIC_NEEDLE_A, named: first_uuid(), relation: second_uuid() }, &[NEEDLE_A];
        "CandidateIsNotMissionScoped" | PublishRefusal::CandidateIsNotMissionScoped { .. }
            => "CandidateIsNotMissionScoped",
            PublishRefusal::CandidateIsNotMissionScoped { relation: second_uuid() }, &[];
        "Pdf" | PublishRefusal::Pdf(_)
            => "Pdf", PublishRefusal::Pdf(PdfRefusal::Compile(payload_a())), &[NEEDLE_A];
        "Absent" | PublishRefusal::Absent => "Absent", PublishRefusal::Absent, &[];
        "Account" | PublishRefusal::Account(_)
            => "Account", PublishRefusal::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))), &[NEEDLE_A];
        "Unverified" | PublishRefusal::Unverified(_)
            => "Unverified", PublishRefusal::Unverified(payload_a()), &[NEEDLE_A];
        "Store" | PublishRefusal::Store(_)
            => "Store", PublishRefusal::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
    }

    // ---- the 72 Supervisor roots, as a transport caller sees them ---------------------------
    //
    // Every fixture carries arbitrary-but-valid keys, because the whole point of the caller tag is
    // that none of them appears. Each parent that carries a child is exercised with ONE
    // representative child here; the full child-vocabulary walk is `r42_supervisor_projection_is_closed`
    // in lib.rs, where startup's own line is checked too.
    const SEQUENCE: u64 = 4_242;
    const STORED_VERSION: i64 = 4_294_967_296;
    const KNOWN_TOTALS_LABEL: &str = "project_creation_snapshots";

    fn digest_a() -> String {
        "a".repeat(64)
    }

    fn digest_b() -> String {
        "b".repeat(64)
    }

    closed_table! {
        expected_supervisor / supervisor_rows: crate::SupervisorError,
        "EmptyWorkspaceName" | SupervisorError::EmptyWorkspaceName
            => "EmptyWorkspaceName",
            SupervisorError::EmptyWorkspaceName, &[];
        "WorkspaceNameTooLong" | SupervisorError::WorkspaceNameTooLong
            => "WorkspaceNameTooLong",
            SupervisorError::WorkspaceNameTooLong, &[];
        "WorkspaceNameContainsControl" | SupervisorError::WorkspaceNameContainsControl
            => "WorkspaceNameContainsControl",
            SupervisorError::WorkspaceNameContainsControl, &[];
        "ClockBeforeUnixEpoch" | SupervisorError::ClockBeforeUnixEpoch
            => "ClockBeforeUnixEpoch",
            SupervisorError::ClockBeforeUnixEpoch, &[];
        "Io" | SupervisorError::Io(..)
            => "Io",
            SupervisorError::Io(io_error(NEEDLE_A)), &[NEEDLE_A];
        "Store" | SupervisorError::Store(..)
            => "Store",
            SupervisorError::Store(driver_error(NEEDLE_A)), &[NEEDLE_A];
        "Json" | SupervisorError::Json(..)
            => "Json",
            SupervisorError::Json(json_error(NEEDLE_A)), &[NEEDLE_A];
        "InvalidWorkspaceId" | SupervisorError::InvalidWorkspaceId(..)
            => "InvalidWorkspaceId",
            SupervisorError::InvalidWorkspaceId(digest_a()), &[];
        "InvalidEventKind" | SupervisorError::InvalidEventKind(..)
            => "InvalidEventKind",
            SupervisorError::InvalidEventKind(digest_a()), &[];
        "EventPayloadScopeMismatch" | SupervisorError::EventPayloadScopeMismatch(..)
            => "EventPayloadScopeMismatch",
            SupervisorError::EventPayloadScopeMismatch(STORED_VERSION), &[];
        "EventChainBroken" | SupervisorError::EventChainBroken(..)
            => "EventChainBroken",
            SupervisorError::EventChainBroken(
                crate::event_chain::ChainFault::LinkDigestMismatch { sequence: STORED_VERSION },
            ), &[];
        "PauseStateUnsupported" | SupervisorError::PauseStateUnsupported { .. }
            => "PauseStateUnsupported",
            SupervisorError::PauseStateUnsupported {
                changed_at_ms: STORED_VERSION,
                terminal_sequence: None,
            }, &[];
        "StarterOrganizationEventMismatch" | SupervisorError::StarterOrganizationEventMismatch(..)
            => "StarterOrganizationEventMismatch",
            SupervisorError::StarterOrganizationEventMismatch(STORED_VERSION), &[];
        "StarterOrganizationStateMismatch" | SupervisorError::StarterOrganizationStateMismatch { cause, .. }
            => format!("StarterOrganizationStateMismatch.{}", expected_starter(cause).0),
            SupervisorError::StarterOrganizationStateMismatch { workspace_id: first_uuid(), cause: StarterOrganizationError::EmptyRoster }, &[];
        "ProjectEventMismatch" | SupervisorError::ProjectEventMismatch(..)
            => "ProjectEventMismatch",
            SupervisorError::ProjectEventMismatch(STORED_VERSION), &[];
        "ProjectStateMismatch" | SupervisorError::ProjectStateMismatch { cause, .. }
            => format!("ProjectStateMismatch.{}", expected_project(cause).0),
            SupervisorError::ProjectStateMismatch { workspace_id: first_uuid(), project_id: first_uuid(), cause: ProjectError::NotFound }, &[];
        "ProjectTotalsMismatch" | SupervisorError::ProjectTotalsMismatch(..)
            => "ProjectTotalsMismatch",
            SupervisorError::ProjectTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "LocalModelActivationEventMismatch" | SupervisorError::LocalModelActivationEventMismatch(..)
            => "LocalModelActivationEventMismatch",
            SupervisorError::LocalModelActivationEventMismatch(STORED_VERSION), &[];
        "LocalModelActivationStateMismatch" | SupervisorError::LocalModelActivationStateMismatch { cause, .. }
            => format!("LocalModelActivationStateMismatch.{}", expected_activation(cause).0),
            SupervisorError::LocalModelActivationStateMismatch { workspace_id: first_uuid(), activation_id: first_uuid(), cause: LocalModelActivationError::ModelNotFound }, &[];
        "LocalModelActivationRowUnreadable" | SupervisorError::LocalModelActivationRowUnreadable(cause)
            => format!("LocalModelActivationRowUnreadable.{}", expected_activation(cause).0),
            SupervisorError::LocalModelActivationRowUnreadable(LocalModelActivationError::ModelNotFound), &[];
        "ResidentLifecycleEventMismatch" | SupervisorError::ResidentLifecycleEventMismatch(..)
            => "ResidentLifecycleEventMismatch",
            SupervisorError::ResidentLifecycleEventMismatch(STORED_VERSION), &[];
        "ResidentLifecycleStateMismatch" | SupervisorError::ResidentLifecycleStateMismatch { cause, .. }
            => format!("ResidentLifecycleStateMismatch.{}", expected_lifecycle(cause).0),
            SupervisorError::ResidentLifecycleStateMismatch { workspace_id: first_uuid(), resident_id: first_uuid(), cause: ResidentLifecycleError::NotFound }, &[];
        "ResidentLifecycleTotalsMismatch" | SupervisorError::ResidentLifecycleTotalsMismatch(..)
            => "ResidentLifecycleTotalsMismatch",
            SupervisorError::ResidentLifecycleTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "ResidentRowUnreadable" | SupervisorError::ResidentRowUnreadable(cause)
            => format!("ResidentRowUnreadable.{}", expected_lifecycle(cause).0),
            SupervisorError::ResidentRowUnreadable(ResidentLifecycleError::NotFound), &[];
        "ResidentConfigurationEventMismatch" | SupervisorError::ResidentConfigurationEventMismatch(..)
            => "ResidentConfigurationEventMismatch",
            SupervisorError::ResidentConfigurationEventMismatch(STORED_VERSION), &[];
        "ResidentConfigurationStateMismatch" | SupervisorError::ResidentConfigurationStateMismatch { cause, .. }
            => format!("ResidentConfigurationStateMismatch.{}", expected_configuration(cause).0),
            SupervisorError::ResidentConfigurationStateMismatch { workspace_id: first_uuid(), decision_id: digest_a(), cause: ResidentConfigurationError::ResidentNotFound }, &[];
        "TeamEventMismatch" | SupervisorError::TeamEventMismatch(..)
            => "TeamEventMismatch",
            SupervisorError::TeamEventMismatch(STORED_VERSION), &[];
        "TeamStateMismatch" | SupervisorError::TeamStateMismatch { cause, .. }
            => format!("TeamStateMismatch.{}", expected_team(cause).0),
            SupervisorError::TeamStateMismatch { workspace_id: first_uuid(), team_id: first_uuid(), cause: TeamError::TeamNotFound }, &[];
        "TeamTotalsMismatch" | SupervisorError::TeamTotalsMismatch(..)
            => "TeamTotalsMismatch",
            SupervisorError::TeamTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "MissionEventMismatch" | SupervisorError::MissionEventMismatch(..)
            => "MissionEventMismatch",
            SupervisorError::MissionEventMismatch(STORED_VERSION), &[];
        "MissionStateMismatch" | SupervisorError::MissionStateMismatch { cause, .. }
            => format!("MissionStateMismatch.{}", expected_mission(cause).0),
            SupervisorError::MissionStateMismatch { workspace_id: first_uuid(), mission_id: first_uuid(), cause: MissionError::MissionNotFound }, &[];
        "MissionTotalsMismatch" | SupervisorError::MissionTotalsMismatch(..)
            => "MissionTotalsMismatch",
            SupervisorError::MissionTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "ProjectPolicyEventMismatch" | SupervisorError::ProjectPolicyEventMismatch(..)
            => "ProjectPolicyEventMismatch",
            SupervisorError::ProjectPolicyEventMismatch(STORED_VERSION), &[];
        "ProjectPolicyStateMismatch" | SupervisorError::ProjectPolicyStateMismatch { cause, .. }
            => format!("ProjectPolicyStateMismatch.{}", expected_policy(cause).0),
            SupervisorError::ProjectPolicyStateMismatch { workspace_id: first_uuid(), project_id: first_uuid(), cause: ProjectPolicyError::ProjectNotFound }, &[];
        "ProjectRepositoryEventMismatch" | SupervisorError::ProjectRepositoryEventMismatch(..)
            => "ProjectRepositoryEventMismatch",
            SupervisorError::ProjectRepositoryEventMismatch(STORED_VERSION), &[];
        "ProjectRepositoryStateMismatch" | SupervisorError::ProjectRepositoryStateMismatch { cause, .. }
            => format!("ProjectRepositoryStateMismatch.{}", expected_repository(cause).0),
            SupervisorError::ProjectRepositoryStateMismatch { workspace_id: first_uuid(), project_id: first_uuid(), cause: ProjectRepositoryError::ProjectNotFound }, &[];
        "SampleProjectEventMismatch" | SupervisorError::SampleProjectEventMismatch(..)
            => "SampleProjectEventMismatch",
            SupervisorError::SampleProjectEventMismatch(STORED_VERSION), &[];
        "SampleProjectStateMismatch" | SupervisorError::SampleProjectStateMismatch { cause, .. }
            => format!("SampleProjectStateMismatch.{}", expected_sample(cause).0),
            SupervisorError::SampleProjectStateMismatch { workspace_id: first_uuid(), cause: SampleProjectError::NotInstalled }, &[];
        "SampleProjectTotalsMismatch" | SupervisorError::SampleProjectTotalsMismatch(..)
            => "SampleProjectTotalsMismatch",
            SupervisorError::SampleProjectTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "RunEventMismatch" | SupervisorError::RunEventMismatch(..)
            => "RunEventMismatch",
            SupervisorError::RunEventMismatch(STORED_VERSION), &[];
        "RunStateMismatch" | SupervisorError::RunStateMismatch { cause, .. }
            => format!("RunStateMismatch.{}", expected_preflight(cause).0),
            SupervisorError::RunStateMismatch { workspace_id: first_uuid(), run_id: digest_a(), cause: CheckPreflightError::ProjectNotFound }, &[];
        "RunClockBeforeEpoch" | SupervisorError::RunClockBeforeEpoch
            => "RunClockBeforeEpoch",
            SupervisorError::RunClockBeforeEpoch, &[];
        "RunEventStateMismatch" | SupervisorError::RunEventStateMismatch { .. }
            => "RunEventStateMismatch",
            SupervisorError::RunEventStateMismatch { sequence: STORED_VERSION, workspace_id: first_uuid(), run_id: first_uuid() }, &[];
        "ProposalEventMismatch" | SupervisorError::ProposalEventMismatch(..)
            => "ProposalEventMismatch",
            SupervisorError::ProposalEventMismatch(STORED_VERSION), &[];
        "ProposalStateMismatch" | SupervisorError::ProposalStateMismatch { cause, .. }
            => format!("ProposalStateMismatch.{}", expected_proposal(cause).1),
            SupervisorError::ProposalStateMismatch { workspace_id: first_uuid(), digest_value: digest_a(), cause: ProposalError::NotFound }, &[];
        "ProposalTotalsMismatch" | SupervisorError::ProposalTotalsMismatch(..)
            => "ProposalTotalsMismatch",
            SupervisorError::ProposalTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "RulingEventMismatch" | SupervisorError::RulingEventMismatch(..)
            => "RulingEventMismatch",
            SupervisorError::RulingEventMismatch(STORED_VERSION), &[];
        "EvaluationEventMismatch" | SupervisorError::EvaluationEventMismatch(..)
            => "EvaluationEventMismatch",
            SupervisorError::EvaluationEventMismatch(STORED_VERSION), &[];
        "MissionCompletionEventMismatch" | SupervisorError::MissionCompletionEventMismatch(..)
            => "MissionCompletionEventMismatch",
            SupervisorError::MissionCompletionEventMismatch(STORED_VERSION), &[];
        "MissionCompletionStateMismatch" | SupervisorError::MissionCompletionStateMismatch { cause, .. }
            => format!("MissionCompletionStateMismatch.{}", expected_completion(cause).1),
            SupervisorError::MissionCompletionStateMismatch { workspace_id: first_uuid(), digest_value: digest_a(), cause: CompletionReadRefusal::Absent }, &[];
        "MissionCompletionTotalsMismatch" | SupervisorError::MissionCompletionTotalsMismatch(..)
            => "MissionCompletionTotalsMismatch",
            SupervisorError::MissionCompletionTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "EvaluationStateMismatch" | SupervisorError::EvaluationStateMismatch { cause, .. }
            => format!("EvaluationStateMismatch.{}", expected_evaluation(cause).1),
            SupervisorError::EvaluationStateMismatch { workspace_id: first_uuid(), digest_value: digest_a(), cause: EvaluationError::NotFound }, &[];
        "EvaluationChainsMismatch" | SupervisorError::EvaluationChainsMismatch(cause)
            => format!("EvaluationChainsMismatch.{}", expected_evaluation(cause).1),
            SupervisorError::EvaluationChainsMismatch(EvaluationError::NotFound), &[];
        "InvocationEventPayloadOverCeiling" | SupervisorError::InvocationEventPayloadOverCeiling { .. }
            => "InvocationEventPayloadOverCeiling",
            SupervisorError::InvocationEventPayloadOverCeiling { sequence: STORED_VERSION, payload_bytes: STORED_VERSION }, &[];
        "InvocationEventMismatch" | SupervisorError::InvocationEventMismatch(..)
            => "InvocationEventMismatch",
            SupervisorError::InvocationEventMismatch(STORED_VERSION), &[];
        "InvocationTotalsMismatch" | SupervisorError::InvocationTotalsMismatch(..)
            => "InvocationTotalsMismatch",
            SupervisorError::InvocationTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "InvocationStateMismatch" | SupervisorError::InvocationStateMismatch { cause, .. }
            => format!("InvocationStateMismatch.{}", cause.name()),
            SupervisorError::InvocationStateMismatch { workspace_id: first_uuid(), invocation_id: first_uuid(), cause: crate::InvocationStoreError::InvalidStore }, &[];
        "ArtifactEventMismatch" | SupervisorError::ArtifactEventMismatch(..)
            => "ArtifactEventMismatch",
            SupervisorError::ArtifactEventMismatch(STORED_VERSION), &[];
        "ArtifactStateMismatch" | SupervisorError::ArtifactStateMismatch { cause, .. }
            => format!("ArtifactStateMismatch.{}", expected_artifact(cause).1),
            SupervisorError::ArtifactStateMismatch { workspace_id: first_uuid(), digest_value: digest_a(), cause: ArtifactError::NotFound }, &[];
        "ArtifactTotalsMismatch" | SupervisorError::ArtifactTotalsMismatch(..)
            => "ArtifactTotalsMismatch",
            SupervisorError::ArtifactTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "ArtifactRelationMismatch" | SupervisorError::ArtifactRelationMismatch(cause)
            => format!("ArtifactRelationMismatch.{}", expected_artifact(cause).1),
            SupervisorError::ArtifactRelationMismatch(ArtifactError::NotFound), &[];
        "MissionImpactClassificationEventMismatch" | SupervisorError::MissionImpactClassificationEventMismatch { cause, .. }
            => format!("MissionImpactClassificationEventMismatch.{}", expected_classification_event(cause).1),
            SupervisorError::MissionImpactClassificationEventMismatch { sequence: STORED_VERSION, cause: ClassificationEventError::Unaccounted }, &[];
        "MissionImpactClassificationStateMismatch" | SupervisorError::MissionImpactClassificationStateMismatch { cause, .. }
            => format!("MissionImpactClassificationStateMismatch.{}", expected_classification(cause).1),
            SupervisorError::MissionImpactClassificationStateMismatch { workspace_id: first_uuid(), digest: digest_a(), cause: ClassificationStoreError::ColumnsDisagree }, &[];
        "OutcomeManifestStateMismatch" | SupervisorError::OutcomeManifestStateMismatch { cause, .. }
            => format!("OutcomeManifestStateMismatch.{}", expected_manifest_plain(cause).1),
            SupervisorError::OutcomeManifestStateMismatch { workspace_id: first_uuid(), manifest_digest: digest_a(), cause: ManifestStoreRefusal::Absent }, &[];
        "OutcomePublicationStateMismatch" | SupervisorError::OutcomePublicationStateMismatch { cause, .. }
            => format!("OutcomePublicationStateMismatch.{}", expected_publish_plain(cause).1),
            SupervisorError::OutcomePublicationStateMismatch { workspace_id: first_uuid(), mission_id: first_uuid(), version: STORED_VERSION, cause: PublishRefusal::Absent }, &[];
        "RulingStateMismatch" | SupervisorError::RulingStateMismatch { cause, .. }
            => format!("RulingStateMismatch.{}", expected_ruling(cause).1),
            SupervisorError::RulingStateMismatch { workspace_id: first_uuid(), digest_value: digest_a(), cause: RulingError::NotFound }, &[];
        "RulingTotalsMismatch" | SupervisorError::RulingTotalsMismatch(..)
            => "RulingTotalsMismatch",
            SupervisorError::RulingTotalsMismatch(TotalsMismatch { table: KNOWN_TOTALS_LABEL, expected: 7, observed: 11 }), &[];
        "RulingChainsMismatch" | SupervisorError::RulingChainsMismatch(cause)
            => format!("RulingChainsMismatch.{}", expected_ruling(cause).1),
            SupervisorError::RulingChainsMismatch(RulingError::NotFound), &[];
        "CandidateEventMismatch" | SupervisorError::CandidateEventMismatch(..)
            => "CandidateEventMismatch",
            SupervisorError::CandidateEventMismatch(STORED_VERSION), &[];
        "CandidateStateMismatch" | SupervisorError::CandidateStateMismatch { cause, .. }
            => format!("CandidateStateMismatch.{}", expected_candidate(cause).1),
            SupervisorError::CandidateStateMismatch { workspace_id: first_uuid(), digest_value: digest_a(), cause: CandidateError::NotFound }, &[];
        "DispatchEventMismatch" | SupervisorError::DispatchEventMismatch(..)
            => "DispatchEventMismatch",
            SupervisorError::DispatchEventMismatch(STORED_VERSION), &[];
        "DispatchRecoveryFailed" | SupervisorError::DispatchRecoveryFailed
            => "DispatchRecoveryFailed",
            SupervisorError::DispatchRecoveryFailed, &[];
        "PauseEventMismatch" | SupervisorError::PauseEventMismatch(..)
            => "PauseEventMismatch",
            SupervisorError::PauseEventMismatch(STORED_VERSION), &[];
        "SchemaMismatch" | SupervisorError::SchemaMismatch
            => "SchemaMismatch",
            SupervisorError::SchemaMismatch, &[];
        "UnsupportedSchemaVersion" | SupervisorError::UnsupportedSchemaVersion(..)
            => "UnsupportedSchemaVersion",
            SupervisorError::UnsupportedSchemaVersion(STORED_VERSION), &[];
        "IntegrityCheckFailed" | SupervisorError::IntegrityCheckFailed(..)
            => "IntegrityCheckFailed",
            SupervisorError::IntegrityCheckFailed(digest_a()), &[];
        "StoredIdentityUnreadable" | SupervisorError::StoredIdentityUnreadable { .. }
            => "StoredIdentityUnreadable",
            SupervisorError::StoredIdentityUnreadable { what: STATIC_NEEDLE_A, raw: digest_a() }, &[NEEDLE_A];
        // R45's 73rd arm. Its transport tag drops every field, which is why a marker-bearing
        // `raw` is safe HERE -- and why its own startup line, which prints that raw, is not.
        "StoredIntegerKeyUnreadable" | SupervisorError::StoredIntegerKeyUnreadable { .. }
            => "StoredIntegerKeyUnreadable",
            SupervisorError::StoredIntegerKeyUnreadable {
                what: STATIC_NEEDLE_A,
                raw: payload_a(),
                key_name: "boundary_event_seq",
                key: 11,
            },
            &[NEEDLE_A];
        "StartupEnumerationFailed" | SupervisorError::StartupEnumerationFailed { pass, .. }
            => format!("StartupEnumerationFailed.{}", expected_startup_pass(pass).1),
            SupervisorError::StartupEnumerationFailed { pass: StartupPass::Project, source: driver_error(NEEDLE_A) }, &[NEEDLE_A];
        "ForeignKeyViolations" | SupervisorError::ForeignKeyViolations(..)
            => "ForeignKeyViolations",
            SupervisorError::ForeignKeyViolations(SEQUENCE), &[];
    }

    struct Case {
        id: String,
        value: LocalTransportError,
        markers: &'static [&'static str],
    }

    /// Expand one domain vocabulary into cases, recursing where the selector recurses.
    ///
    /// Three shapes because the special arms are not on every enum: a `match` on the row's case ID
    /// still has to typecheck for the enum it is written against.
    macro_rules! domain_cases {
        ($name:ident, $wrap:path, $rows:ident, $stem:literal, $account:path) => {
            fn $name(cases: &mut Vec<Case>) {
                for (case, value, markers) in $rows() {
                    if case == "Account" {
                        for (child, account, child_markers) in account_rows() {
                            cases.push(Case {
                                id: format!("{}.Account.{}", $stem, child),
                                value: $wrap($account(account)),
                                markers: child_markers,
                            });
                        }
                    } else {
                        cases.push(Case {
                            id: format!("{}.{}", $stem, case),
                            value: $wrap(value),
                            markers,
                        });
                    }
                }
            }
        };
        ($name:ident, $wrap:path, $rows:ident, $stem:literal, $account:path, $stale:expr) => {
            fn $name(cases: &mut Vec<Case>) {
                for (case, value, markers) in $rows() {
                    match case {
                        "Account" => {
                            for (child, account, child_markers) in account_rows() {
                                cases.push(Case {
                                    id: format!("{}.Account.{}", $stem, child),
                                    value: $wrap($account(account)),
                                    markers: child_markers,
                                });
                            }
                        }
                        // Both approved numeric pairs, so a selector printing a constant -- or
                        // swapping the two -- cannot pass.
                        "StaleCharterRevision" => {
                            cases.push(Case {
                                id: format!("{}.StaleCharterRevision", $stem),
                                value: $wrap(($stale)(FIRST_EXPECTED, FIRST_CURRENT)),
                                markers: &[],
                            });
                            cases.push(Case {
                                id: format!("{}.StaleCharterRevision.SECOND", $stem),
                                value: $wrap(($stale)(SECOND_EXPECTED, SECOND_CURRENT)),
                                markers: &[],
                            });
                        }
                        other => cases.push(Case {
                            id: format!("{}.{}", $stem, other),
                            value: $wrap(value),
                            markers,
                        }),
                    }
                }
            }
        };
        ($name:ident, $wrap:path, $rows:ident, $stem:literal, $account:path, $stale:expr, $draft:path) => {
            fn $name(cases: &mut Vec<Case>) {
                for (case, value, markers) in $rows() {
                    match case {
                        "Account" => {
                            for (child, account, child_markers) in account_rows() {
                                cases.push(Case {
                                    id: format!("{}.Account.{}", $stem, child),
                                    value: $wrap($account(account)),
                                    markers: child_markers,
                                });
                            }
                        }
                        "InvalidDraft" => {
                            for (child, reason, _) in draft_rows() {
                                cases.push(Case {
                                    id: format!("{}.InvalidDraft.{}", $stem, child),
                                    value: $wrap($draft(reason)),
                                    markers: &[],
                                });
                            }
                        }
                        "StaleCharterRevision" => {
                            cases.push(Case {
                                id: format!("{}.StaleCharterRevision", $stem),
                                value: $wrap(($stale)(FIRST_EXPECTED, FIRST_CURRENT)),
                                markers: &[],
                            });
                            cases.push(Case {
                                id: format!("{}.StaleCharterRevision.SECOND", $stem),
                                value: $wrap(($stale)(SECOND_EXPECTED, SECOND_CURRENT)),
                                markers: &[],
                            });
                        }
                        other => cases.push(Case {
                            id: format!("{}.{}", $stem, other),
                            value: $wrap(value),
                            markers,
                        }),
                    }
                }
            }
        };
    }

    domain_cases!(
        starter_cases,
        LocalTransportError::StarterOrganization,
        starter_rows,
        "R42S2.TRANSPORT.StarterOrganization",
        StarterOrganizationError::Account
    );
    domain_cases!(
        lifecycle_cases,
        LocalTransportError::ResidentLifecycle,
        lifecycle_rows,
        "R42S2.TRANSPORT.ResidentLifecycle",
        ResidentLifecycleError::Account
    );
    domain_cases!(
        configuration_cases,
        LocalTransportError::ResidentConfiguration,
        configuration_rows,
        "R42S2.TRANSPORT.ResidentConfiguration",
        ResidentConfigurationError::Account
    );
    domain_cases!(
        project_cases,
        LocalTransportError::Project,
        project_rows,
        "R42S2.TRANSPORT.Project",
        ProjectError::Account,
        |expected, current| ProjectError::StaleCharterRevision { expected, current }
    );
    domain_cases!(
        policy_cases,
        LocalTransportError::ProjectPolicy,
        policy_rows,
        "R42S2.TRANSPORT.ProjectPolicy",
        ProjectPolicyError::Account,
        |expected, current| ProjectPolicyError::StaleCharterRevision { expected, current }
    );
    domain_cases!(
        repository_cases,
        LocalTransportError::ProjectRepository,
        repository_rows,
        "R42S2.TRANSPORT.ProjectRepository",
        ProjectRepositoryError::Account,
        |expected, current| ProjectRepositoryError::StaleCharterRevision { expected, current },
        ProjectRepositoryError::InvalidDraft
    );
    domain_cases!(
        preflight_cases,
        LocalTransportError::CheckPreflight,
        preflight_rows,
        "R42S2.TRANSPORT.CheckPreflight",
        CheckPreflightError::Account
    );
    domain_cases!(
        receipt_cases,
        LocalTransportError::RecentReceipt,
        receipt_rows,
        "R42S2.TRANSPORT.RecentReceipt",
        crate::RecentReceiptError::Account
    );
    domain_cases!(
        sample_cases,
        LocalTransportError::SampleProject,
        sample_rows,
        "R42S2.TRANSPORT.SampleProject",
        SampleProjectError::Account
    );
    domain_cases!(
        team_cases,
        LocalTransportError::Team,
        team_rows,
        "R42S2.TRANSPORT.Team",
        TeamError::Account
    );
    domain_cases!(
        preparation_cases,
        LocalTransportError::OutcomePreparation,
        preparation_rows,
        "R42S2.TRANSPORT.OutcomePreparation",
        crate::PrepareRefusal::Account
    );
    domain_cases!(
        post_preparation_cases,
        LocalTransportError::OutcomePreparationAfterCommit,
        post_preparation_rows,
        "R42S2.TRANSPORT.OutcomePreparationAfterCommit",
        post_read_account
    );
    /// C7's expansion, written out rather than macro-generated: this domain has TWO account arms,
    /// one per stage, and `domain_cases!` knows how to expand exactly one.
    fn candidate_document_cases(cases: &mut Vec<Case>) {
        for (case, value, markers) in candidate_document_rows() {
            let stage = match case {
                "ManifestAccount" => Some("Manifest"),
                "CandidateAccount" => Some("Candidate"),
                _ => None,
            };
            match stage {
                Some(stage) => {
                    for (child, account, child_markers) in account_rows() {
                        cases.push(Case {
                            id: format!(
                                "R42S2.TRANSPORT.OutcomeCandidateDocument.{stage}.Account.{child}"
                            ),
                            value: LocalTransportError::OutcomeCandidateDocument(match stage {
                                "Manifest" => CandidateDocumentFault::Manifest(
                                    crate::PrepareRefusal::Account(account),
                                ),
                                _ => CandidateDocumentFault::Candidate(
                                    crate::PrepareRefusal::Account(account),
                                ),
                            }),
                            markers: child_markers,
                        });
                    }
                }
                None => cases.push(Case {
                    id: format!("R42S2.TRANSPORT.OutcomeCandidateDocument.{case}"),
                    value: LocalTransportError::OutcomeCandidateDocument(value),
                    markers,
                }),
            }
        }
    }

    domain_cases!(
        impact_classification_cases,
        LocalTransportError::MissionImpactClassification,
        impact_classification_rows,
        "R42S2.TRANSPORT.MissionImpactClassification",
        crate::ClassificationCommandError::Account
    );
    domain_cases!(
        completion_command_cases,
        LocalTransportError::MissionCompletionCommand,
        completion_command_rows,
        "R42S2.TRANSPORT.MissionCompletionCommand",
        crate::CompletionCommandError::Account
    );
    domain_cases!(
        mission_cases,
        LocalTransportError::Mission,
        mission_rows,
        "R42S2.TRANSPORT.Mission",
        MissionError::Account,
        |expected, current| MissionError::StaleCharterRevision { expected, current }
    );
    domain_cases!(
        discovery_cases,
        LocalTransportError::ResourceDiscovery,
        discovery_rows,
        "R42S2.TRANSPORT.ResourceDiscovery",
        ResourceDiscoveryError::Account
    );
    domain_cases!(
        activation_cases,
        LocalTransportError::LocalModelActivation,
        activation_rows,
        "R42S2.TRANSPORT.LocalModelActivation",
        crate::LocalModelActivationError::Account
    );

    /// Fold (astra read), item 1: every child of every cause-bearing Supervisor parent, through
    /// `LocalTransportError::Supervisor`.
    ///
    /// The committed witness constructed ONE representative child per parent, so the new
    /// selector's own vocabulary was never walked -- astra's forwarding mutant in
    /// `classification_tag` survived both S and T. Supervisor child tags are the PLAIN root NAME
    /// (no Account recursion, no charter numbers), which is why the expected tag here is the
    /// child row's own case ID; classification is the exception the spec names, and uses its
    /// lower-case token table with the predecessor digest dropped.
    fn supervisor_child_cases(cases: &mut Vec<Case>) {
        macro_rules! supervisor_child {
            ($parent:literal, $rows:ident, $build:expr) => {
                for (case, child, markers) in $rows() {
                    cases.push(Case {
                        id: format!("R42S2.TRANSPORT.Supervisor.{}.{}", $parent, case),
                        value: LocalTransportError::Supervisor(($build)(child)),
                        markers,
                    });
                }
            };
            ($parent:literal, $rows:ident, $expected:ident, $build:expr) => {
                for (case, child, markers) in $rows() {
                    cases.push(Case {
                        id: format!("R42S2.TRANSPORT.Supervisor.{}.{}", $parent, case),
                        value: LocalTransportError::Supervisor(($build)(child)),
                        markers,
                    });
                }
            };
        }

        supervisor_child!("StarterOrganizationStateMismatch", starter_rows, |child| {
            SupervisorError::StarterOrganizationStateMismatch {
                workspace_id: first_uuid(),
                cause: child,
            }
        });
        supervisor_child!("ProjectStateMismatch", project_rows, |child| {
            SupervisorError::ProjectStateMismatch {
                workspace_id: first_uuid(),
                project_id: first_uuid(),
                cause: child,
            }
        });
        supervisor_child!(
            "LocalModelActivationStateMismatch",
            activation_rows,
            |child| SupervisorError::LocalModelActivationStateMismatch {
                workspace_id: first_uuid(),
                activation_id: first_uuid(),
                cause: child
            }
        );
        supervisor_child!(
            "LocalModelActivationRowUnreadable",
            activation_rows,
            SupervisorError::LocalModelActivationRowUnreadable
        );
        supervisor_child!("ResidentLifecycleStateMismatch", lifecycle_rows, |child| {
            SupervisorError::ResidentLifecycleStateMismatch {
                workspace_id: first_uuid(),
                resident_id: first_uuid(),
                cause: child,
            }
        });
        supervisor_child!("ResidentRowUnreadable", lifecycle_rows, |child| {
            SupervisorError::ResidentRowUnreadable(child)
        });
        supervisor_child!(
            "ResidentConfigurationStateMismatch",
            configuration_rows,
            |child| SupervisorError::ResidentConfigurationStateMismatch {
                workspace_id: first_uuid(),
                decision_id: digest_a(),
                cause: child
            }
        );
        supervisor_child!("TeamStateMismatch", team_rows, |child| {
            SupervisorError::TeamStateMismatch {
                workspace_id: first_uuid(),
                team_id: first_uuid(),
                cause: child,
            }
        });
        supervisor_child!("MissionStateMismatch", mission_rows, |child| {
            SupervisorError::MissionStateMismatch {
                workspace_id: first_uuid(),
                mission_id: first_uuid(),
                cause: child,
            }
        });
        supervisor_child!("ProjectPolicyStateMismatch", policy_rows, |child| {
            SupervisorError::ProjectPolicyStateMismatch {
                workspace_id: first_uuid(),
                project_id: first_uuid(),
                cause: child,
            }
        });
        supervisor_child!("ProjectRepositoryStateMismatch", repository_rows, |child| {
            SupervisorError::ProjectRepositoryStateMismatch {
                workspace_id: first_uuid(),
                project_id: first_uuid(),
                cause: child,
            }
        });
        supervisor_child!("SampleProjectStateMismatch", sample_rows, |child| {
            SupervisorError::SampleProjectStateMismatch {
                workspace_id: first_uuid(),
                cause: child,
            }
        });
        supervisor_child!("RunStateMismatch", preflight_rows, |child| {
            SupervisorError::RunStateMismatch {
                workspace_id: first_uuid(),
                run_id: digest_a(),
                cause: child,
            }
        });
        supervisor_child!("ProposalStateMismatch", proposal_rows, |child| {
            SupervisorError::ProposalStateMismatch {
                workspace_id: first_uuid(),
                digest_value: digest_a(),
                cause: child,
            }
        });
        supervisor_child!("RulingStateMismatch", ruling_rows, |child| {
            SupervisorError::RulingStateMismatch {
                workspace_id: first_uuid(),
                digest_value: digest_a(),
                cause: child,
            }
        });
        supervisor_child!("RulingChainsMismatch", ruling_rows, |child| {
            SupervisorError::RulingChainsMismatch(child)
        });
        supervisor_child!("CandidateStateMismatch", candidate_rows, |child| {
            SupervisorError::CandidateStateMismatch {
                workspace_id: first_uuid(),
                digest_value: digest_a(),
                cause: child,
            }
        });
        supervisor_child!("EvaluationStateMismatch", evaluation_rows, |child| {
            SupervisorError::EvaluationStateMismatch {
                workspace_id: first_uuid(),
                digest_value: digest_a(),
                cause: child,
            }
        });
        supervisor_child!("EvaluationChainsMismatch", evaluation_rows, |child| {
            SupervisorError::EvaluationChainsMismatch(child)
        });
        supervisor_child!("MissionCompletionStateMismatch", completion_rows, |child| {
            SupervisorError::MissionCompletionStateMismatch {
                workspace_id: first_uuid(),
                digest_value: digest_a(),
                cause: child,
            }
        });
        supervisor_child!("ArtifactStateMismatch", artifact_rows, |child| {
            SupervisorError::ArtifactStateMismatch {
                workspace_id: first_uuid(),
                digest_value: digest_a(),
                cause: child,
            }
        });
        supervisor_child!("ArtifactRelationMismatch", artifact_rows, |child| {
            SupervisorError::ArtifactRelationMismatch(child)
        });
        supervisor_child!(
            "MissionImpactClassificationEventMismatch",
            classification_event_rows,
            expected_classification_event,
            |child| SupervisorError::MissionImpactClassificationEventMismatch {
                sequence: STORED_VERSION,
                cause: child
            }
        );
        supervisor_child!(
            "MissionImpactClassificationStateMismatch",
            classification_rows,
            expected_classification,
            |child| SupervisorError::MissionImpactClassificationStateMismatch {
                workspace_id: first_uuid(),
                digest: digest_a(),
                cause: child
            }
        );
        supervisor_child!("OutcomeManifestStateMismatch", manifest_rows, |child| {
            SupervisorError::OutcomeManifestStateMismatch {
                workspace_id: first_uuid(),
                manifest_digest: digest_a(),
                cause: child,
            }
        });
        supervisor_child!("OutcomePublicationStateMismatch", publish_rows, |child| {
            SupervisorError::OutcomePublicationStateMismatch {
                workspace_id: first_uuid(),
                mission_id: first_uuid(),
                version: STORED_VERSION,
                cause: child,
            }
        });
        supervisor_child!("StartupEnumerationFailed", startup_pass_rows, |child| {
            SupervisorError::StartupEnumerationFailed {
                source: driver_error(NEEDLE_A),
                pass: child,
            }
        });

        // The two nested classification vocabularies, walked whole. `Predecessor` carries a
        // digest the transport tag must drop -- the survivor astra found -- so both digests are
        // used and neither may appear.
        for (case, reason, markers) in malformed_classification_rows() {
            cases.push(Case {
                id: format!(
                    "R42S2.TRANSPORT.Supervisor.MissionImpactClassificationStateMismatch.Malformed.{case}"
                ),
                value: LocalTransportError::Supervisor(
                    SupervisorError::MissionImpactClassificationStateMismatch {
                        workspace_id: first_uuid(),
                        digest: digest_a(),
                        cause: ClassificationStoreError::Malformed(reason),
                    },
                ),
                markers,
            });
        }
        for (case, fault, markers) in predecessor_fault_rows() {
            cases.push(Case {
                id: format!(
                    "R42S2.TRANSPORT.Supervisor.MissionImpactClassificationStateMismatch.Predecessor.{case}"
                ),
                value: LocalTransportError::Supervisor(
                    SupervisorError::MissionImpactClassificationStateMismatch {
                        workspace_id: first_uuid(),
                        digest: digest_a(),
                        cause: ClassificationStoreError::Predecessor {
                            digest: digest_b(),
                            fault,
                        },
                    },
                ),
                markers,
            });
        }
    }

    /// The declaration-order lead cases, so a mutant's FIRST failing label is predictable.
    const TRANSPORT_LEADS: [&str; 6] = [
        "R42S2.TRANSPORT.Io",
        "R42S2.TRANSPORT.Json",
        "R42S2.TRANSPORT.Account.Store",
        "R42S2.TRANSPORT.Project.Account.Store",
        "R42S2.TRANSPORT.ProjectRepository.InvalidDraft.Source",
        // The Supervisor sub-tree's own lead: payload-free after commit 1's startup fix, so a
        // forwarding mutant fails on the TEXT rather than on a needle.
        "R42S2.TRANSPORT.Supervisor.Io",
    ];

    fn transport_cases() -> Vec<Case> {
        let mut cases: Vec<Case> = Vec::new();
        for (stem, value, markers) in transport_rows() {
            match stem {
                "R42S2.TRANSPORT.Remote" => {
                    for (child, code, _) in code_rows() {
                        cases.push(Case {
                            id: format!("{stem}.{child}"),
                            value: LocalTransportError::Remote {
                                code,
                                retry_after_ms: None,
                            },
                            markers: &[],
                        });
                    }
                }
                "R42S2.TRANSPORT.Account" => {
                    for (child, account, child_markers) in account_rows() {
                        cases.push(Case {
                            id: format!("{stem}.{child}"),
                            value: LocalTransportError::Account(account),
                            markers: child_markers,
                        });
                    }
                }
                "R42S2.TRANSPORT.StarterOrganization" => starter_cases(&mut cases),
                "R42S2.TRANSPORT.ResidentLifecycle" => lifecycle_cases(&mut cases),
                "R42S2.TRANSPORT.ResidentConfiguration" => configuration_cases(&mut cases),
                "R42S2.TRANSPORT.Project" => project_cases(&mut cases),
                "R42S2.TRANSPORT.ProjectPolicy" => policy_cases(&mut cases),
                "R42S2.TRANSPORT.ProjectRepository" => repository_cases(&mut cases),
                "R42S2.TRANSPORT.CheckPreflight" => preflight_cases(&mut cases),
                "R42S2.TRANSPORT.RecentReceipt" => receipt_cases(&mut cases),
                "R42S2.TRANSPORT.SampleProject" => sample_cases(&mut cases),
                "R42S2.TRANSPORT.Team" => team_cases(&mut cases),
                "R42S2.TRANSPORT.Mission" => mission_cases(&mut cases),
                "R42S2.TRANSPORT.MissionCompletionCommand" => completion_command_cases(&mut cases),
                "R42S2.TRANSPORT.MissionImpactClassification" => {
                    impact_classification_cases(&mut cases)
                }
                "R42S2.TRANSPORT.OutcomePreparation" => preparation_cases(&mut cases),
                "R42S2.TRANSPORT.OutcomePreparationAfterCommit" => {
                    post_preparation_cases(&mut cases)
                }
                "R42S2.TRANSPORT.OutcomeCandidateDocument" => candidate_document_cases(&mut cases),
                "R42S2.TRANSPORT.ResourceDiscovery" => discovery_cases(&mut cases),
                "R42S2.TRANSPORT.LocalModelActivation" => activation_cases(&mut cases),
                "R42S2.TRANSPORT.Supervisor" => {
                    for (child, fault, child_markers) in supervisor_rows() {
                        cases.push(Case {
                            id: format!("{stem}.{child}"),
                            value: LocalTransportError::Supervisor(fault),
                            markers: child_markers,
                        });
                    }
                    supervisor_child_cases(&mut cases);
                }
                "R42S2.TRANSPORT.Outcome" => {
                    for (child, refusal, child_markers) in publish_rows() {
                        match child {
                            "R42S2.OUTCOME.Seam" => {
                                for (leaf, seam, leaf_markers) in seam_rows() {
                                    cases.push(Case {
                                        id: format!("{stem}.Seam.{leaf}"),
                                        value: LocalTransportError::Outcome(PublishRefusal::Seam(
                                            seam,
                                        )),
                                        markers: leaf_markers,
                                    });
                                }
                            }
                            "R42S2.OUTCOME.Manifest" => {
                                for (leaf, manifest, leaf_markers) in manifest_rows() {
                                    if leaf == "Malformed" {
                                        for (reason_case, reason, reason_markers) in
                                            malformed_outcome_rows()
                                        {
                                            cases.push(Case {
                                                id: format!(
                                                    "{stem}.Manifest.Malformed.{reason_case}"
                                                ),
                                                value: LocalTransportError::Outcome(
                                                    PublishRefusal::Manifest(
                                                        ManifestStoreRefusal::Malformed(reason),
                                                    ),
                                                ),
                                                markers: reason_markers,
                                            });
                                        }
                                    } else {
                                        cases.push(Case {
                                            id: format!("{stem}.Manifest.{leaf}"),
                                            value: LocalTransportError::Outcome(
                                                PublishRefusal::Manifest(manifest),
                                            ),
                                            markers: leaf_markers,
                                        });
                                    }
                                }
                            }
                            "R42S2.OUTCOME.Pdf" => {
                                for (leaf, pdf, leaf_markers) in pdf_rows() {
                                    if leaf == "Translate" {
                                        for (typst_case, typst, typst_markers) in typst_rows() {
                                            cases.push(Case {
                                                id: format!("{stem}.Pdf.Translate.{typst_case}"),
                                                value: LocalTransportError::Outcome(
                                                    PublishRefusal::Pdf(PdfRefusal::Translate(
                                                        typst,
                                                    )),
                                                ),
                                                markers: typst_markers,
                                            });
                                        }
                                    } else {
                                        cases.push(Case {
                                            id: format!("{stem}.Pdf.{leaf}"),
                                            value: LocalTransportError::Outcome(
                                                PublishRefusal::Pdf(pdf),
                                            ),
                                            markers: leaf_markers,
                                        });
                                    }
                                }
                            }
                            "R42S2.OUTCOME.Account" => {
                                for (leaf, account, leaf_markers) in account_rows() {
                                    cases.push(Case {
                                        id: format!("{stem}.Account.{leaf}"),
                                        value: LocalTransportError::Outcome(
                                            PublishRefusal::Account(account),
                                        ),
                                        markers: leaf_markers,
                                    });
                                }
                            }
                            leaf => cases.push(Case {
                                id: format!("{stem}.{}", leaf.trim_start_matches("R42S2.OUTCOME.")),
                                value: LocalTransportError::Outcome(refusal),
                                markers: child_markers,
                            }),
                        }
                    }
                }
                leaf => cases.push(Case {
                    id: leaf.to_owned(),
                    value,
                    markers,
                }),
            }
        }
        cases.sort_by_key(|case| {
            TRANSPORT_LEADS
                .iter()
                .position(|lead| *lead == case.id)
                .unwrap_or(usize::MAX)
        });
        cases
    }

    /// R42 slice 2: every `LocalTransportError` line a caller reads is the closed projection, and
    /// every value it was built from is still in `Debug`.
    ///
    /// Seventeen arms interpolated a child's own `Display` -- written for whoever owns that row,
    /// which a transport caller may not be. Sixteen are closed here; `Supervisor` is closed in
    /// commit 1 with its lib.rs selector and its row below still records the OPEN line.
    #[test]
    fn r42_transport_projection_is_closed() {
        let cases = transport_cases();

        // Fixture premises first: a broken fixture is not a mutant kill.
        assert!(
            format!("{:?}", driver_error(NEEDLE_A)).contains(NEEDLE_A),
            "R42S2.FIXTURE.Driver.NEEDLE"
        );
        assert!(
            format!("{:?}", io_error(NEEDLE_A)).contains(NEEDLE_A),
            "R42S2.FIXTURE.Io.NEEDLE"
        );
        assert!(
            format!("{:?}", json_error(NEEDLE_A)).contains(NEEDLE_A),
            "R42S2.FIXTURE.Json.NEEDLE"
        );
        assert!(
            payload_a().contains(NEEDLE_A),
            "R42S2.FIXTURE.PayloadA.NEEDLE"
        );
        assert!(
            payload_b().contains(NEEDLE_B),
            "R42S2.FIXTURE.PayloadB.NEEDLE"
        );

        assert_eq!(
            account_rows().len(),
            18,
            "R42S2.TRANSPORT.CARDINALITY.Account"
        );
        assert_eq!(
            draft_rows().len(),
            3,
            "R42S2.TRANSPORT.CARDINALITY.InvalidDraft"
        );
        // Counted at THIS source: 63 before this slice, plus the eight completion codes.
        // 91 before durable review, which adds six closed refusal codes.
        assert_eq!(
            code_rows().len(),
            97,
            "R42S2.TRANSPORT.CARDINALITY.LocalErrorCode"
        );
        // 23 before this slice, plus the `MissionCompletionCommand` carrier. 27 before C7, plus its
        // `OutcomeCandidateDocument` carrier.
        assert_eq!(
            transport_rows().len(),
            28,
            "R42S2.TRANSPORT.CARDINALITY.ROOT"
        );
        // 22 roots expanded: 62 Remote codes, 73 Supervisor roots PLUS every child of all 27
        // cause-bearing Supervisor parents (including the three nested classification
        // vocabularies), 18 account faults at each of 14 wrappers, the three draft reasons, both
        // charter-revision pairs, and slice 1's 83-case Outcome tree.
        // 878 before this slice, and my first arithmetic here was wrong by exactly the eight new
        // wire codes -- the `Remote` branch expands `code_rows()`, so adding a code adds a case too.
        // 878 + 8 (new Remote codes) + 10 (the carrier's direct arms) + 18 (its `Account` arm over
        // every account row) = 914.
        // 914 before C5: plus its nine Remote codes, its nine direct arms, and its `Account` arm
        // over all eighteen account rows = 950.
        // 950 before C6: plus its four Remote codes, the pre-commit domain's fourteen direct arms and
        // its `Account` arm over all eighteen account rows, and the post-commit domain's two direct
        // arms plus ITS `Account` arm over the same eighteen = 1006. Counted on this head.
        // 1006 before C7. Its read adds: two new Remote codes (the `Remote` branch expands
        // `code_rows()`, so a code is also a case); five direct arms -- `ManifestNotFound`,
        // `Manifest`, `Candidate`, `Identity`, `Content`; and TWO `Account` arms, one per stage,
        // each over all eighteen account rows. 1006 + 2 + 5 + 36 = 1049. Counted on this head.
        // C2 adds four Supervisor cases and one StoredIdentityUnreadable startup-pass case.
        // Preserve every C3-C7 case: 1049 + 4 + 1 = 1054.
        //
        // 1056 -> 1073 for rebased B6/R58.3: one new root, two row-side children (`event_absent`,
        // `event_duplicated`) and FOURTEEN Event-side cases -- `malformed`, `unaccounted` and one
        // per disagreement label. Measured after the walk, not predicted: my design paper said 881
        // by counting the enum's three arms, which is the count that hides the twelve labels a
        // caller actually matches on (B6.11).
        // Review Preview adds four opaque Remote codes. Durable review adds six more.
        assert_eq!(cases.len(), 1083, "R42S2.TRANSPORT.CARDINALITY.CASES");
        assert_eq!(
            supervisor_rows().len(),
            80,
            "R42S2.TRANSPORT.CARDINALITY.Supervisor"
        );
        let ids: std::collections::BTreeSet<&str> =
            cases.iter().map(|case| case.id.as_str()).collect();
        assert_eq!(ids.len(), cases.len(), "R42S2.TRANSPORT.CASE_IDS_UNIQUE");
        for lead in TRANSPORT_LEADS {
            assert!(ids.contains(lead), "R42S2.TRANSPORT.LEAD_PRESENT: {lead}");
        }

        for case in &cases {
            let Case { id, value, markers } = case;
            let (stem, expected) = expected_transport(value);
            assert!(
                id == stem || id.starts_with(&format!("{stem}.")),
                "R42S2.FIXTURE.{id}.PATTERN: built as {stem}"
            );

            let line = value.to_string();
            for marker in *markers {
                assert!(!line.contains(marker), "{id}.NO_NEEDLE: {line}");
            }
            assert!(
                !line.contains('\n') && !line.contains('\r'),
                "{id}.ONE_LINE: {line:?}"
            );

            let debug = format!("{value:?}");
            for marker in *markers {
                assert!(debug.contains(marker), "{id}.DEBUG_RETAINS: {debug}");
            }

            assert_eq!(line, expected, "{id}.PROJECTION");
        }

        // The predecessor digest is a record identity startup may name and a caller may not.
        // Asserted on every fault, with a digest distinct from the classification's own, so a
        // selector that forwarded the child Display would print one of them.
        for (case, fault, _) in predecessor_fault_rows() {
            let value = LocalTransportError::Supervisor(
                SupervisorError::MissionImpactClassificationStateMismatch {
                    workspace_id: first_uuid(),
                    digest: digest_a(),
                    cause: ClassificationStoreError::Predecessor {
                        digest: digest_b(),
                        fault,
                    },
                },
            );
            let line = value.to_string();
            for key in [digest_a(), digest_b(), first_uuid().to_string()] {
                assert!(
                    !line.contains(&key),
                    "R42S2.TRANSPORT.Supervisor.MissionImpactClassificationStateMismatch.Predecessor.{case}.KEYS: {line}"
                );
            }
            assert!(
                format!("{value:?}").contains(&digest_b()),
                "R42S2.TRANSPORT.Supervisor.MissionImpactClassificationStateMismatch.Predecessor.{case}.DEBUG_RETAINS"
            );
        }

        // The same arms with the OTHER marker: identical outward text, its own marker in Debug.
        for (id, first, second) in [
            (
                "R42S2.TRANSPORT.Io",
                LocalTransportError::Io(io_error(NEEDLE_A)),
                LocalTransportError::Io(io_error(NEEDLE_B)),
            ),
            (
                "R42S2.TRANSPORT.Json",
                LocalTransportError::Json(json_error(NEEDLE_A)),
                LocalTransportError::Json(json_error(NEEDLE_B)),
            ),
            (
                "R42S2.TRANSPORT.Account.Store",
                LocalTransportError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))),
                LocalTransportError::Account(OperatorAccountError::Store(driver_error(NEEDLE_B))),
            ),
            (
                "R42S2.TRANSPORT.Project.Account.Store",
                LocalTransportError::Project(ProjectError::Account(OperatorAccountError::Store(
                    driver_error(NEEDLE_A),
                ))),
                LocalTransportError::Project(ProjectError::Account(OperatorAccountError::Store(
                    driver_error(NEEDLE_B),
                ))),
            ),
        ] {
            assert_eq!(
                first.to_string(),
                second.to_string(),
                "{id}.HIDDEN_CHANGE_SAME_LINE"
            );
            assert!(
                !second.to_string().contains(NEEDLE_B),
                "{id}.HIDDEN_CHANGE_NO_NEEDLE"
            );
            assert!(
                format!("{second:?}").contains(NEEDLE_B),
                "{id}.HIDDEN_CHANGE_DEBUG_RETAINS"
            );
        }

        // A production conversion, not a hand-built fixture: closing the line must not have been
        // bought by erasing the cause on the way in.
        let original = io_error(NEEDLE_A);
        assert!(
            format!("{original:?}").contains(NEEDLE_A),
            "R42S2.FIXTURE.FromIo.NEEDLE"
        );
        let converted = LocalTransportError::from(original);
        assert!(
            format!("{converted:?}").contains(NEEDLE_A),
            "R42S2.TRANSPORT.FromIo.DEBUG_RETAINS"
        );
        assert_eq!(
            converted.to_string(),
            "local transport I/O failed: Io",
            "R42S2.TRANSPORT.FromIo.PROJECTION"
        );
    }
    /// The spec's 153 immediate domain mappings, transcribed. `Account` means "recurse on
    /// the account payload", exactly as the production mapper does.
    const WIRE_MAP: [(&str, WireExpectation); 200] = [
        (
            "Account.PasswordTooShort",
            WireExpectation::Code("password_too_short"),
        ),
        (
            "Account.PasswordTooLong",
            WireExpectation::Code("password_too_long"),
        ),
        (
            "Account.PasswordConfirmationMismatch",
            WireExpectation::Code("password_confirmation_mismatch"),
        ),
        (
            "Account.RecoveryNotConfirmed",
            WireExpectation::Code("recovery_not_confirmed"),
        ),
        (
            "Account.SetupNotStarted",
            WireExpectation::Code("setup_not_started"),
        ),
        (
            "Account.AccountAlreadyExists",
            WireExpectation::Code("account_already_exists"),
        ),
        (
            "Account.AccountMissing",
            WireExpectation::Code("account_missing"),
        ),
        (
            "Account.AuthenticationFailed",
            WireExpectation::Code("authentication_failed"),
        ),
        (
            "Account.AuthenticationThrottled",
            WireExpectation::Code("authentication_throttled"),
        ),
        (
            "Account.CredentialDisabled",
            WireExpectation::Code("credential_disabled"),
        ),
        (
            "Account.RemotePasswordNotAllowed",
            WireExpectation::Code("remote_password_not_allowed"),
        ),
        (
            "Account.NotAuthenticated",
            WireExpectation::Code("not_authenticated"),
        ),
        (
            "Account.InvalidSessionTimeout",
            WireExpectation::Code("invalid_session_timeout"),
        ),
        (
            "Account.CredentialProcessing",
            WireExpectation::Code("account_service_unavailable"),
        ),
        (
            "Account.InvalidStore",
            WireExpectation::Code("account_service_unavailable"),
        ),
        (
            "Account.ClockBeforeUnixEpoch",
            WireExpectation::Code("account_service_unavailable"),
        ),
        (
            "Account.Store",
            WireExpectation::Code("account_service_unavailable"),
        ),
        (
            "Account.StateUnavailable",
            WireExpectation::Code("account_service_unavailable"),
        ),
        ("StarterOrganization.Account", WireExpectation::Account),
        (
            "StarterOrganization.UnsupportedProposalVersion",
            WireExpectation::Code("unsupported_starter_proposal"),
        ),
        (
            "StarterOrganization.EmptyRoster",
            WireExpectation::Code("invalid_starter_roster"),
        ),
        (
            "StarterOrganization.DuplicateRole",
            WireExpectation::Code("invalid_starter_roster"),
        ),
        (
            "StarterOrganization.InvalidDisplayName",
            WireExpectation::Code("invalid_starter_roster"),
        ),
        (
            "StarterOrganization.DecisionAlreadyRecorded",
            WireExpectation::Code("starter_decision_recorded"),
        ),
        (
            "StarterOrganization.InvalidStore",
            WireExpectation::Code("starter_organization_unavailable"),
        ),
        (
            "StarterOrganization.Store",
            WireExpectation::Code("starter_organization_unavailable"),
        ),
        (
            "StarterOrganization.Json",
            WireExpectation::Code("starter_organization_unavailable"),
        ),
        ("ResidentLifecycle.Account", WireExpectation::Account),
        (
            "ResidentLifecycle.NotFound",
            WireExpectation::Code("resident_not_found"),
        ),
        (
            "ResidentLifecycle.InvalidTransition",
            WireExpectation::Code("invalid_resident_transition"),
        ),
        (
            "ResidentLifecycle.StaleDecision",
            WireExpectation::Code("stale_resident_decision"),
        ),
        (
            "ResidentLifecycle.InvalidStore",
            WireExpectation::Code("resident_lifecycle_unavailable"),
        ),
        (
            "ResidentLifecycle.Store",
            WireExpectation::Code("resident_lifecycle_unavailable"),
        ),
        (
            "ResidentLifecycle.Json",
            WireExpectation::Code("resident_lifecycle_unavailable"),
        ),
        ("ResidentConfiguration.Account", WireExpectation::Account),
        (
            "ResidentConfiguration.ResidentNotFound",
            WireExpectation::Code("resident_not_found"),
        ),
        (
            "ResidentConfiguration.ResidentRetired",
            WireExpectation::Code("invalid_resident_configuration"),
        ),
        (
            "ResidentConfiguration.ModelActivationUnavailable",
            WireExpectation::Code("invalid_resident_configuration"),
        ),
        (
            "ResidentConfiguration.ModelMissingCompletion",
            WireExpectation::Code("invalid_resident_configuration"),
        ),
        (
            "ResidentConfiguration.InvalidCapabilities",
            WireExpectation::Code("invalid_resident_configuration"),
        ),
        (
            "ResidentConfiguration.AlreadyCleared",
            WireExpectation::Code("invalid_resident_configuration"),
        ),
        (
            "ResidentConfiguration.StaleDecision",
            WireExpectation::Code("stale_resident_configuration"),
        ),
        (
            "ResidentConfiguration.InvalidStore",
            WireExpectation::Code("resident_configuration_unavailable"),
        ),
        (
            "ResidentConfiguration.Store",
            WireExpectation::Code("resident_configuration_unavailable"),
        ),
        (
            "ResidentConfiguration.Json",
            WireExpectation::Code("resident_configuration_unavailable"),
        ),
        ("Project.Account", WireExpectation::Account),
        (
            "Project.InvalidName",
            WireExpectation::Code("invalid_project"),
        ),
        (
            "Project.InvalidPurpose",
            WireExpectation::Code("invalid_project"),
        ),
        (
            "Project.InvalidDesiredOutcomes",
            WireExpectation::Code("invalid_project"),
        ),
        (
            "Project.InvalidConstraint",
            WireExpectation::Code("invalid_project"),
        ),
        (
            "Project.InvalidProhibition",
            WireExpectation::Code("invalid_project"),
        ),
        (
            "Project.DuplicateCharterEntry",
            WireExpectation::Code("invalid_project"),
        ),
        (
            "Project.StaleCharterRevision",
            WireExpectation::Code("stale_charter_revision"),
        ),
        (
            "Project.UnchangedCharter",
            WireExpectation::Code("unchanged_charter"),
        ),
        (
            "Project.NotFound",
            WireExpectation::Code("project_not_found"),
        ),
        (
            "Project.InvalidStore",
            WireExpectation::Code("project_unavailable"),
        ),
        (
            "Project.Store",
            WireExpectation::Code("project_unavailable"),
        ),
        ("Project.Json", WireExpectation::Code("project_unavailable")),
        ("ProjectPolicy.Account", WireExpectation::Account),
        (
            "ProjectPolicy.ProjectNotFound",
            WireExpectation::Code("project_not_found"),
        ),
        (
            "ProjectPolicy.StaleCharterRevision",
            WireExpectation::Code("stale_charter_revision"),
        ),
        (
            "ProjectPolicy.StalePolicyRevision",
            WireExpectation::Code("stale_project_policy"),
        ),
        (
            "ProjectPolicy.InvalidRequiredCapabilities",
            WireExpectation::Code("invalid_project_policy"),
        ),
        (
            "ProjectPolicy.InvalidTrackRecordRequirements",
            WireExpectation::Code("invalid_project_policy"),
        ),
        (
            "ProjectPolicy.UnchangedPolicy",
            WireExpectation::Code("unchanged_project_policy"),
        ),
        (
            "ProjectPolicy.InvalidStore",
            WireExpectation::Code("project_policy_unavailable"),
        ),
        (
            "ProjectPolicy.Store",
            WireExpectation::Code("project_policy_unavailable"),
        ),
        (
            "ProjectPolicy.Json",
            WireExpectation::Code("project_policy_unavailable"),
        ),
        ("ProjectRepository.Account", WireExpectation::Account),
        (
            "ProjectRepository.ProjectNotFound",
            WireExpectation::Code("project_not_found"),
        ),
        (
            "ProjectRepository.StaleCharterRevision",
            WireExpectation::Code("stale_charter_revision"),
        ),
        (
            "ProjectRepository.StaleRepositoryRevision",
            WireExpectation::Code("stale_project_repository"),
        ),
        (
            "ProjectRepository.InvalidDraft",
            WireExpectation::Code("invalid_project_repository"),
        ),
        (
            "ProjectRepository.UnchangedRepository",
            WireExpectation::Code("unchanged_project_repository"),
        ),
        (
            "ProjectRepository.InvalidStore",
            WireExpectation::Code("project_repository_unavailable"),
        ),
        (
            "ProjectRepository.Store",
            WireExpectation::Code("project_repository_unavailable"),
        ),
        (
            "ProjectRepository.Json",
            WireExpectation::Code("project_repository_unavailable"),
        ),
        ("CheckPreflight.Account", WireExpectation::Account),
        (
            "CheckPreflight.ProjectNotFound",
            WireExpectation::Code("project_not_found"),
        ),
        (
            "CheckPreflight.RepositoryNotBound",
            WireExpectation::Code("repository_not_bound"),
        ),
        (
            "CheckPreflight.InvalidStore",
            WireExpectation::Code("preflight_unavailable"),
        ),
        (
            "CheckPreflight.Store",
            WireExpectation::Code("preflight_unavailable"),
        ),
        (
            "CheckPreflight.Json",
            WireExpectation::Code("preflight_unavailable"),
        ),
        ("RecentReceipt.Account", WireExpectation::Account),
        (
            "RecentReceipt.InvalidStore",
            WireExpectation::Code("preflight_unavailable"),
        ),
        (
            "RecentReceipt.Store",
            WireExpectation::Code("preflight_unavailable"),
        ),
        ("SampleProject.Account", WireExpectation::Account),
        (
            "SampleProject.NotInstalled",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        (
            "SampleProject.UnsafeDestination",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        (
            "SampleProject.BundleMismatch",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        (
            "SampleProject.MaterializationFailed",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        (
            "SampleProject.TamperedInstallation",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        (
            "SampleProject.InvalidStore",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        (
            "SampleProject.Store",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        (
            "SampleProject.Io",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        (
            "SampleProject.Json",
            WireExpectation::Code("sample_project_unavailable"),
        ),
        ("Team.Account", WireExpectation::Account),
        (
            "Team.ProjectNotFound",
            WireExpectation::Code("project_not_found"),
        ),
        ("Team.TeamNotFound", WireExpectation::Code("team_not_found")),
        ("Team.InvalidName", WireExpectation::Code("invalid_team")),
        ("Team.InvalidMembers", WireExpectation::Code("invalid_team")),
        (
            "Team.ResidentConfigurationUnavailable",
            WireExpectation::Code("invalid_team"),
        ),
        (
            "Team.StaleResidentConfiguration",
            WireExpectation::Code("stale_team_member_configuration"),
        ),
        (
            "Team.ResidentIneligible",
            WireExpectation::Code("team_member_ineligible"),
        ),
        (
            "Team.InvalidStore",
            WireExpectation::Code("team_unavailable"),
        ),
        ("Team.Store", WireExpectation::Code("team_unavailable")),
        ("Team.Json", WireExpectation::Code("team_unavailable")),
        ("Mission.Account", WireExpectation::Account),
        (
            "Mission.ProjectNotFound",
            WireExpectation::Code("project_not_found"),
        ),
        (
            "Mission.TeamNotFound",
            WireExpectation::Code("team_not_found"),
        ),
        (
            "Mission.MissionNotFound",
            WireExpectation::Code("mission_not_found"),
        ),
        (
            "Mission.StaleCharterRevision",
            WireExpectation::Code("stale_charter_revision"),
        ),
        (
            "Mission.InvalidDesiredOutcome",
            WireExpectation::Code("invalid_mission"),
        ),
        (
            "Mission.InvalidSuccessConditions",
            WireExpectation::Code("invalid_mission"),
        ),
        (
            "Mission.InvalidConstraint",
            WireExpectation::Code("invalid_mission"),
        ),
        (
            "Mission.InvalidProhibition",
            WireExpectation::Code("invalid_mission"),
        ),
        (
            "Mission.DuplicateMissionEntry",
            WireExpectation::Code("invalid_mission"),
        ),
        (
            "Mission.InvalidMembers",
            WireExpectation::Code("invalid_mission"),
        ),
        (
            "Mission.StaleTeamEligibility",
            WireExpectation::Code("stale_mission_team"),
        ),
        (
            "Mission.ResidentIneligible",
            WireExpectation::Code("mission_member_ineligible"),
        ),
        (
            "Mission.InvalidStore",
            WireExpectation::Code("mission_unavailable"),
        ),
        (
            "Mission.Store",
            WireExpectation::Code("mission_unavailable"),
        ),
        ("Mission.Json", WireExpectation::Code("mission_unavailable")),
        ("ResourceDiscovery.Account", WireExpectation::Account),
        (
            "ResourceDiscovery.EndpointNotLoopback",
            WireExpectation::Code("protocol_error"),
        ),
        ("LocalModelActivation.Account", WireExpectation::Account),
        (
            "LocalModelActivation.ResourceUnavailable",
            WireExpectation::Code("local_model_unavailable"),
        ),
        (
            "LocalModelActivation.InvalidProviderResponse",
            WireExpectation::Code("local_model_unavailable"),
        ),
        (
            "LocalModelActivation.ModelNotFound",
            WireExpectation::Code("local_model_not_found"),
        ),
        (
            "LocalModelActivation.ModelDrift",
            WireExpectation::Code("local_model_changed"),
        ),
        (
            "LocalModelActivation.InvalidApproval",
            WireExpectation::Code("invalid_local_model_approval"),
        ),
        (
            "LocalModelActivation.AlreadyActive",
            WireExpectation::Code("local_model_already_active"),
        ),
        (
            "LocalModelActivation.StaleDecision",
            WireExpectation::Code("stale_local_model_decision"),
        ),
        (
            "LocalModelActivation.InvalidStore",
            WireExpectation::Code("local_model_activation_unavailable"),
        ),
        (
            "LocalModelActivation.Store",
            WireExpectation::Code("local_model_activation_unavailable"),
        ),
        (
            "LocalModelActivation.Json",
            WireExpectation::Code("local_model_activation_unavailable"),
        ),
        ("Outcome.Seam", WireExpectation::Code("outcome_unavailable")),
        (
            "Outcome.NoManifestForCandidate",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.Manifest",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.ManifestMissionDiffers",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.Completion",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.AppendixRequired",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.VersionGap",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.AlreadyPublished",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.HistoryNotContiguous",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.QualifyingVerdictNotMeets",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.MissionBindingBroken",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.CandidateIsNotMissionScoped",
            WireExpectation::Code("outcome_unavailable"),
        ),
        ("Outcome.Pdf", WireExpectation::Code("outcome_unavailable")),
        (
            "Outcome.Unverified",
            WireExpectation::Code("outcome_unavailable"),
        ),
        (
            "Outcome.Store",
            WireExpectation::Code("outcome_unavailable"),
        ),
        ("Outcome.Absent", WireExpectation::Code("outcome_absent")),
        ("Outcome.Account", WireExpectation::Account),
        // The completion COMMAND family. Transcribed from the contract, one row per owner arm:
        // malformed grammar and duplicated set entries are `completion_invalid_details`, never
        // "text over limit", and an unverifiable completion reuses C3's existing code.
        ("MissionCompletionCommand.Account", WireExpectation::Account),
        (
            "MissionCompletionCommand.IntentChanged",
            WireExpectation::Code("completion_intent_changed"),
        ),
        (
            "MissionCompletionCommand.AlreadyRecorded",
            WireExpectation::Code("completion_already_recorded"),
        ),
        (
            "MissionCompletionCommand.ResidentNotInAdmissionRoster",
            WireExpectation::Code("completion_resident_not_in_admission_roster"),
        ),
        (
            "MissionCompletionCommand.ConditionCoverageIncomplete",
            WireExpectation::Code("completion_condition_coverage_incomplete"),
        ),
        (
            "MissionCompletionCommand.SupportOverLimit",
            WireExpectation::Code("completion_support_over_limit"),
        ),
        (
            "MissionCompletionCommand.TextOverLimit",
            WireExpectation::Code("completion_text_over_limit"),
        ),
        (
            "MissionCompletionCommand.SpendReasonRequired",
            WireExpectation::Code("completion_spend_reason_required"),
        ),
        (
            "MissionCompletionCommand.ClassificationRequired",
            WireExpectation::Code("completion_classification_required"),
        ),
        (
            "MissionCompletionCommand.MalformedRequest",
            WireExpectation::Code("completion_invalid_details"),
        ),
        (
            "MissionCompletionCommand.DuplicateSetEntry",
            WireExpectation::Code("completion_invalid_details"),
        ),
        (
            "MissionCompletionCommand.Unavailable",
            WireExpectation::Code("mission_completion_unavailable"),
        ),
        // The classification family, transcribed from C5-interface.md: nine codes and the account
        // recursion, with malformed details never shown as a length problem.
        (
            "MissionImpactClassification.Account",
            WireExpectation::Account,
        ),
        (
            "MissionImpactClassification.StalePolicyRevision",
            WireExpectation::Code("classification_stale_policy_revision"),
        ),
        (
            "MissionImpactClassification.NoPolicyPublished",
            WireExpectation::Code("classification_no_policy_published"),
        ),
        (
            "MissionImpactClassification.AlreadyClassified",
            WireExpectation::Code("classification_already_classified"),
        ),
        (
            "MissionImpactClassification.PredecessorNotLatest",
            WireExpectation::Code("classification_predecessor_not_latest"),
        ),
        (
            "MissionImpactClassification.PredecessorUnproven",
            WireExpectation::Code("classification_predecessor_unproven"),
        ),
        (
            "MissionImpactClassification.VersionCeilingReached",
            WireExpectation::Code("classification_version_ceiling_reached"),
        ),
        (
            "MissionImpactClassification.TextOverLimit",
            WireExpectation::Code("classification_text_over_limit"),
        ),
        (
            "MissionImpactClassification.MalformedRequest",
            WireExpectation::Code("classification_invalid_details"),
        ),
        (
            "MissionImpactClassification.Unavailable",
            WireExpectation::Code("mission_classification_unavailable"),
        ),
        // C6 preparation, BEFORE the commit: only the three actual owner variants are definite, the
        // account child recurses, and every broken-evidence arm is unavailable.
        ("OutcomePreparation.Account", WireExpectation::Account),
        (
            "OutcomePreparation.CrossWorkspace",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.Manifest",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.Completion",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.Classification",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.ClassificationAbsent",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.Irreconcilable",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.Render",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.Artifact",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.MissionNotCompleted",
            WireExpectation::Code("outcome_not_completed"),
        ),
        (
            "OutcomePreparation.MissionNotClassified",
            WireExpectation::Code("outcome_not_classified"),
        ),
        (
            "OutcomePreparation.MissionNotClassifiedAtBoundary",
            WireExpectation::Code("outcome_no_classification_at_completion"),
        ),
        (
            "OutcomePreparation.Collector",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.Assembly",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparation.Sources",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        // And AFTER it: one code for all three, `Account` INCLUDED. A session refusal from a re-read
        // is not definite, because the candidate may already exist.
        (
            "OutcomePreparationAfterCommit.Account",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparationAfterCommit.Read",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        (
            "OutcomePreparationAfterCommit.Identity",
            WireExpectation::Code("outcome_preparation_unavailable"),
        ),
        // C7's READ. The account rows recurse at BOTH stages -- a read wrote nothing, so a session
        // refusal is still a definite answer.
        (
            "OutcomeCandidateDocument.ManifestAccount",
            WireExpectation::Account,
        ),
        // The ONE absence this command reports, and the only row here that is not `unavailable`.
        // Both `Absent` and `CrossWorkspace` arrive at it, deliberately collapsed.
        (
            "OutcomeCandidateDocument.ManifestNotFound",
            WireExpectation::Code("outcome_candidate_not_found"),
        ),
        (
            "OutcomeCandidateDocument.Manifest",
            WireExpectation::Code("outcome_candidate_unavailable"),
        ),
        (
            "OutcomeCandidateDocument.CandidateAccount",
            WireExpectation::Account,
        ),
        // Absence-shaped refusals INCLUDED: the manifest was already held, so this is a store
        // disagreeing with itself rather than an absence a caller may act on.
        (
            "OutcomeCandidateDocument.Candidate",
            WireExpectation::Code("outcome_candidate_unavailable"),
        ),
        (
            "OutcomeCandidateDocument.Identity",
            WireExpectation::Code("outcome_candidate_unavailable"),
        ),
        (
            "OutcomeCandidateDocument.Content",
            WireExpectation::Code("outcome_candidate_unavailable"),
        ),
    ];

    /// The 83 code spellings: wire literal and reviewed Remote NAME, both independent.
    ///
    /// The eight completion rows are transcribed from `C4-interface.md`'s superseding section, not
    /// read off the enum: a spelling that agreed with the code because it was generated from it
    /// would witness nothing. (`MissionCompletionUnavailable` has no row here -- C3 added the code
    /// without a spelling; that gap is C3's to close, not this slice's to edit.)
    const CODE_SPELLINGS: [(&str, &str, &str); 96] = [
        ("PasswordTooShort", "password_too_short", "PasswordTooShort"),
        ("PasswordTooLong", "password_too_long", "PasswordTooLong"),
        (
            "PasswordConfirmationMismatch",
            "password_confirmation_mismatch",
            "PasswordConfirmationMismatch",
        ),
        (
            "RecoveryNotConfirmed",
            "recovery_not_confirmed",
            "RecoveryNotConfirmed",
        ),
        ("SetupNotStarted", "setup_not_started", "SetupNotStarted"),
        (
            "AccountAlreadyExists",
            "account_already_exists",
            "AccountAlreadyExists",
        ),
        ("AccountMissing", "account_missing", "AccountMissing"),
        (
            "AuthenticationFailed",
            "authentication_failed",
            "AuthenticationFailed",
        ),
        (
            "AuthenticationThrottled",
            "authentication_throttled",
            "AuthenticationThrottled",
        ),
        (
            "CredentialDisabled",
            "credential_disabled",
            "CredentialDisabled",
        ),
        (
            "RemotePasswordNotAllowed",
            "remote_password_not_allowed",
            "RemotePasswordNotAllowed",
        ),
        ("NotAuthenticated", "not_authenticated", "NotAuthenticated"),
        (
            "InvalidSessionTimeout",
            "invalid_session_timeout",
            "InvalidSessionTimeout",
        ),
        (
            "UnsupportedStarterProposal",
            "unsupported_starter_proposal",
            "UnsupportedStarterProposal",
        ),
        (
            "InvalidStarterRoster",
            "invalid_starter_roster",
            "InvalidStarterRoster",
        ),
        (
            "StarterDecisionRecorded",
            "starter_decision_recorded",
            "StarterDecisionRecorded",
        ),
        (
            "StarterOrganizationUnavailable",
            "starter_organization_unavailable",
            "StarterOrganizationUnavailable",
        ),
        ("ResidentNotFound", "resident_not_found", "ResidentNotFound"),
        (
            "InvalidResidentTransition",
            "invalid_resident_transition",
            "InvalidResidentTransition",
        ),
        (
            "StaleResidentDecision",
            "stale_resident_decision",
            "StaleResidentDecision",
        ),
        (
            "ResidentLifecycleUnavailable",
            "resident_lifecycle_unavailable",
            "ResidentLifecycleUnavailable",
        ),
        (
            "InvalidResidentConfiguration",
            "invalid_resident_configuration",
            "InvalidResidentConfiguration",
        ),
        (
            "StaleResidentConfiguration",
            "stale_resident_configuration",
            "StaleResidentConfiguration",
        ),
        (
            "ResidentConfigurationUnavailable",
            "resident_configuration_unavailable",
            "ResidentConfigurationUnavailable",
        ),
        ("InvalidProject", "invalid_project", "InvalidProject"),
        ("ProjectNotFound", "project_not_found", "ProjectNotFound"),
        (
            "StaleCharterRevision",
            "stale_charter_revision",
            "StaleCharterRevision",
        ),
        ("UnchangedCharter", "unchanged_charter", "UnchangedCharter"),
        (
            "ProjectUnavailable",
            "project_unavailable",
            "ProjectUnavailable",
        ),
        (
            "InvalidProjectPolicy",
            "invalid_project_policy",
            "InvalidProjectPolicy",
        ),
        (
            "StaleProjectPolicy",
            "stale_project_policy",
            "StaleProjectPolicy",
        ),
        (
            "UnchangedProjectPolicy",
            "unchanged_project_policy",
            "UnchangedProjectPolicy",
        ),
        (
            "ProjectPolicyUnavailable",
            "project_policy_unavailable",
            "ProjectPolicyUnavailable",
        ),
        (
            "InvalidProjectRepository",
            "invalid_project_repository",
            "InvalidProjectRepository",
        ),
        (
            "StaleProjectRepository",
            "stale_project_repository",
            "StaleProjectRepository",
        ),
        (
            "UnchangedProjectRepository",
            "unchanged_project_repository",
            "UnchangedProjectRepository",
        ),
        (
            "ProjectRepositoryUnavailable",
            "project_repository_unavailable",
            "ProjectRepositoryUnavailable",
        ),
        (
            "RepositoryNotBound",
            "repository_not_bound",
            "RepositoryNotBound",
        ),
        (
            "PreflightUnavailable",
            "preflight_unavailable",
            "PreflightUnavailable",
        ),
        (
            "SampleProjectUnavailable",
            "sample_project_unavailable",
            "SampleProjectUnavailable",
        ),
        ("InvalidTeam", "invalid_team", "InvalidTeam"),
        ("TeamNotFound", "team_not_found", "TeamNotFound"),
        (
            "StaleTeamMemberConfiguration",
            "stale_team_member_configuration",
            "StaleTeamMemberConfiguration",
        ),
        (
            "TeamMemberIneligible",
            "team_member_ineligible",
            "TeamMemberIneligible",
        ),
        ("TeamUnavailable", "team_unavailable", "TeamUnavailable"),
        ("InvalidMission", "invalid_mission", "InvalidMission"),
        ("MissionNotFound", "mission_not_found", "MissionNotFound"),
        ("StaleMissionTeam", "stale_mission_team", "StaleMissionTeam"),
        (
            "MissionMemberIneligible",
            "mission_member_ineligible",
            "MissionMemberIneligible",
        ),
        (
            "MissionUnavailable",
            "mission_unavailable",
            "MissionUnavailable",
        ),
        // C7's two, transcribed from the accepted frontend's fixed copy table rather than read off
        // the enum: a spelling that agreed with the code because it was generated from it would
        // witness nothing.
        (
            "OutcomeCandidateNotFound",
            "outcome_candidate_not_found",
            "OutcomeCandidateNotFound",
        ),
        (
            "OutcomeCandidateUnavailable",
            "outcome_candidate_unavailable",
            "OutcomeCandidateUnavailable",
        ),
        (
            "ReviewMissionMismatch",
            "review_mission_mismatch",
            "ReviewMissionMismatch",
        ),
        (
            "ReviewSelfRefused",
            "review_self_refused",
            "ReviewSelfRefused",
        ),
        (
            "ReviewReviewerNotAdmitted",
            "review_reviewer_not_admitted",
            "ReviewReviewerNotAdmitted",
        ),
        (
            "ReviewEvidenceUnavailable",
            "review_evidence_unavailable",
            "ReviewEvidenceUnavailable",
        ),
        (
            "EvaluationRequestPolicyUnresolved",
            "evaluation_request_policy_unresolved",
            "EvaluationRequestPolicyUnresolved",
        ),
        (
            "EvaluationRequestKeyConflict",
            "evaluation_request_key_conflict",
            "EvaluationRequestKeyConflict",
        ),
        (
            "EvaluationRequestPaused",
            "evaluation_request_paused",
            "EvaluationRequestPaused",
        ),
        (
            "EvaluationRequestConcurrencyReached",
            "evaluation_request_concurrency_reached",
            "EvaluationRequestConcurrencyReached",
        ),
        (
            "EvaluationRequestUnresolvedAttempt",
            "evaluation_request_unresolved_attempt",
            "EvaluationRequestUnresolvedAttempt",
        ),
        (
            "EvaluationAttemptNotFound",
            "evaluation_attempt_not_found",
            "EvaluationAttemptNotFound",
        ),
        ("OutcomeAbsent", "outcome_absent", "OutcomeAbsent"),
        (
            "OutcomeUnavailable",
            "outcome_unavailable",
            "OutcomeUnavailable",
        ),
        (
            "LocalModelUnavailable",
            "local_model_unavailable",
            "LocalModelUnavailable",
        ),
        (
            "LocalModelNotFound",
            "local_model_not_found",
            "LocalModelNotFound",
        ),
        (
            "LocalModelChanged",
            "local_model_changed",
            "LocalModelChanged",
        ),
        (
            "InvalidLocalModelApproval",
            "invalid_local_model_approval",
            "InvalidLocalModelApproval",
        ),
        (
            "LocalModelAlreadyActive",
            "local_model_already_active",
            "LocalModelAlreadyActive",
        ),
        (
            "StaleLocalModelDecision",
            "stale_local_model_decision",
            "StaleLocalModelDecision",
        ),
        (
            "LocalModelActivationUnavailable",
            "local_model_activation_unavailable",
            "LocalModelActivationUnavailable",
        ),
        (
            "AccountServiceUnavailable",
            "account_service_unavailable",
            "AccountServiceUnavailable",
        ),
        (
            "UnauthorizedClient",
            "unauthorized_client",
            "UnauthorizedClient",
        ),
        ("ProtocolError", "protocol_error", "ProtocolError"),
        (
            "CompletionIntentChanged",
            "completion_intent_changed",
            "CompletionIntentChanged",
        ),
        (
            "CompletionAlreadyRecorded",
            "completion_already_recorded",
            "CompletionAlreadyRecorded",
        ),
        (
            "CompletionResidentNotInAdmissionRoster",
            "completion_resident_not_in_admission_roster",
            "CompletionResidentNotInAdmissionRoster",
        ),
        (
            "CompletionConditionCoverageIncomplete",
            "completion_condition_coverage_incomplete",
            "CompletionConditionCoverageIncomplete",
        ),
        (
            "CompletionSupportOverLimit",
            "completion_support_over_limit",
            "CompletionSupportOverLimit",
        ),
        (
            "CompletionTextOverLimit",
            "completion_text_over_limit",
            "CompletionTextOverLimit",
        ),
        (
            "CompletionSpendReasonRequired",
            "completion_spend_reason_required",
            "CompletionSpendReasonRequired",
        ),
        (
            "CompletionClassificationRequired",
            "completion_classification_required",
            "CompletionClassificationRequired",
        ),
        (
            "CompletionInvalidDetails",
            "completion_invalid_details",
            "CompletionInvalidDetails",
        ),
        (
            "ClassificationStalePolicyRevision",
            "classification_stale_policy_revision",
            "ClassificationStalePolicyRevision",
        ),
        (
            "ClassificationNoPolicyPublished",
            "classification_no_policy_published",
            "ClassificationNoPolicyPublished",
        ),
        (
            "ClassificationAlreadyClassified",
            "classification_already_classified",
            "ClassificationAlreadyClassified",
        ),
        (
            "ClassificationPredecessorNotLatest",
            "classification_predecessor_not_latest",
            "ClassificationPredecessorNotLatest",
        ),
        (
            "ClassificationPredecessorUnproven",
            "classification_predecessor_unproven",
            "ClassificationPredecessorUnproven",
        ),
        (
            "ClassificationVersionCeilingReached",
            "classification_version_ceiling_reached",
            "ClassificationVersionCeilingReached",
        ),
        (
            "ClassificationTextOverLimit",
            "classification_text_over_limit",
            "ClassificationTextOverLimit",
        ),
        (
            "ClassificationInvalidDetails",
            "classification_invalid_details",
            "ClassificationInvalidDetails",
        ),
        (
            "MissionClassificationUnavailable",
            "mission_classification_unavailable",
            "MissionClassificationUnavailable",
        ),
        (
            "OutcomeNotCompleted",
            "outcome_not_completed",
            "OutcomeNotCompleted",
        ),
        (
            "OutcomeNotClassified",
            "outcome_not_classified",
            "OutcomeNotClassified",
        ),
        (
            "OutcomeNoClassificationAtCompletion",
            "outcome_no_classification_at_completion",
            "OutcomeNoClassificationAtCompletion",
        ),
        (
            "OutcomePreparationUnavailable",
            "outcome_preparation_unavailable",
            "OutcomePreparationUnavailable",
        ),
    ];

    // -------------------------------------------------------------------------------------
    // R42 slice 2, commit 3: the wire contract, pinned so a refactor cannot move it quietly.
    // -------------------------------------------------------------------------------------

    #[derive(Clone, Copy)]
    enum WireExpectation {
        /// A fixed code with no retry.
        Code(&'static str),
        /// "Recurse on the account payload" -- the same thing the production mapper does, but
        /// resolved here through this table's own account rows, never by calling the mapper.
        Account,
    }

    /// Look the expected code up in the transcribed table rather than deriving it.
    fn wire_expectation(key: &str) -> WireExpectation {
        *WIRE_MAP
            .iter()
            .find_map(|(k, v)| (*k == key).then_some(v))
            .unwrap_or_else(|| panic!("R42S2.FIXTURE.WIRE.{key}.MAPPED: no row in WIRE_MAP"))
    }

    /// The whole envelope, built from independent literals -- not from the value under test.
    fn expected_envelope(code: &str, retry: Option<u64>) -> serde_json::Value {
        let retry = match retry {
            Some(ms) => serde_json::Value::from(ms),
            None => serde_json::Value::Null,
        };
        serde_json::json!({
            "protocol": 1,
            "result": serde_json::Value::Null,
            "error": { "code": code, "retry_after_ms": retry },
        })
    }

    fn envelope_of(error: LocalTransportError) -> serde_json::Value {
        serde_json::to_value(response_from_transport_error(error))
            .expect("the response envelope serializes")
    }

    /// The account code for one account variant, from this table's own rows.
    fn account_expectation(variant: &str) -> (&'static str, Option<u64>) {
        match wire_expectation(&format!("Account.{variant}")) {
            WireExpectation::Code(code) => (
                code,
                (variant == "AuthenticationThrottled").then_some(THROTTLE_MS),
            ),
            WireExpectation::Account => {
                unreachable!("the account table never recurses into itself")
            }
        }
    }

    /// R42 slice 2: the wire's closed code table is unchanged, and both former catch-alls now
    /// name their inputs.
    ///
    /// This commit closes no disclosure site. It pins semantics at the next interface, so that
    /// replacing two `_` arms with explicit groups is provably a no-op -- and so a later refactor
    /// cannot change a code or a retry without a named failure here.
    #[test]
    fn r42_wire_projection_preserves_the_closed_contract() {
        assert_eq!(WIRE_MAP.len(), 200, "R42S2.WIRE.CARDINALITY.MAP");
        assert_eq!(CODE_SPELLINGS.len(), 96, "R42S2.WIRE.CARDINALITY.CODES");

        // Lead cases, in the spec's order, so a mutant's first RED is predictable.
        let leads: Vec<(String, LocalTransportError, &'static str, Option<u64>)> = vec![
            (
                "R42S2.WIRE.Account.Store".to_owned(),
                LocalTransportError::Account(OperatorAccountError::Store(driver_error(NEEDLE_A))),
                account_expectation("Store").0,
                None,
            ),
            (
                "R42S2.WIRE.Account.NotAuthenticated".to_owned(),
                LocalTransportError::Account(OperatorAccountError::NotAuthenticated),
                account_expectation("NotAuthenticated").0,
                None,
            ),
            (
                "R42S2.WIRE.Account.AuthenticationThrottled".to_owned(),
                LocalTransportError::Account(OperatorAccountError::AuthenticationThrottled {
                    retry_after_ms: THROTTLE_MS,
                }),
                account_expectation("AuthenticationThrottled").0,
                Some(THROTTLE_MS),
            ),
            (
                "R42S2.WIRE.Io".to_owned(),
                LocalTransportError::Io(io_error(NEEDLE_A)),
                "protocol_error",
                None,
            ),
            (
                "R42S2.WIRE.Project.NotFound".to_owned(),
                LocalTransportError::Project(ProjectError::NotFound),
                match wire_expectation("Project.NotFound") {
                    WireExpectation::Code(code) => code,
                    WireExpectation::Account => unreachable!(),
                },
                None,
            ),
            (
                "R42S2.WIRE.Outcome.Absent".to_owned(),
                LocalTransportError::Outcome(PublishRefusal::Absent),
                match wire_expectation("Outcome.Absent") {
                    WireExpectation::Code(code) => code,
                    WireExpectation::Account => unreachable!(),
                },
                None,
            ),
        ];
        for (id, error, code, retry) in leads {
            let envelope = envelope_of(error);
            assert!(
                !serde_json::to_string(&envelope)
                    .expect("the envelope stringifies")
                    .contains(NEEDLE_A),
                "{id}.NO_NEEDLE: {envelope}"
            );
            assert_eq!(envelope, expected_envelope(code, retry), "{id}.ENVELOPE");
        }

        // The five root groups the first catch-all used to swallow, now named.
        for (id, error) in [
            (
                "R42S2.WIRE.Json",
                LocalTransportError::Json(json_error(NEEDLE_A)),
            ),
            (
                "R42S2.WIRE.InvalidTokenFile",
                LocalTransportError::InvalidTokenFile,
            ),
            (
                "R42S2.WIRE.InsecurePermissions",
                LocalTransportError::InsecurePermissions,
            ),
            ("R42S2.WIRE.Protocol", LocalTransportError::Protocol),
            (
                "R42S2.WIRE.Supervisor",
                LocalTransportError::Supervisor(crate::SupervisorError::SchemaMismatch),
            ),
        ] {
            assert_eq!(
                envelope_of(error),
                expected_envelope("protocol_error", None),
                "{id}.ENVELOPE"
            );
        }

        // Every immediate domain arm, through its own wrapper, against the transcribed table.
        let mut checked = 0_usize;
        for (stem, wrap) in domain_wire_cases() {
            for (variant, error) in wrap {
                let key = format!("{stem}.{variant}");
                let (code, retry) = match wire_expectation(&key) {
                    WireExpectation::Code(code) => (code, None),
                    // A nested Account resolves through the account rows, which is the recursion
                    // the production mapper performs -- checked here, not assumed.
                    WireExpectation::Account => account_expectation("Store"),
                };
                let envelope = envelope_of(error);
                assert!(
                    !serde_json::to_string(&envelope)
                        .expect("the envelope stringifies")
                        .contains(NEEDLE_A),
                    "R42S2.WIRE.{key}.NO_NEEDLE: {envelope}"
                );
                assert_eq!(
                    envelope,
                    expected_envelope(code, retry),
                    "R42S2.WIRE.{key}.ENVELOPE"
                );
                checked += 1;
            }
        }
        // 135 before this slice, plus the completion family's eleven owner arms.
        assert_eq!(checked, 175, "R42S2.WIRE.CARDINALITY.DOMAIN_ARMS");

        // All 18 account faults at the root...
        for (variant, account, _) in account_rows() {
            let (code, retry) = account_expectation(variant);
            assert_eq!(
                envelope_of(LocalTransportError::Account(account)),
                expected_envelope(code, retry),
                "R42S2.WIRE.Account.{variant}.ENVELOPE"
            );
        }

        // ...and NESTED, at every carrier that recurses into them. The committed version wrapped
        // only the root Account while its comment claimed every carrier (astra's read, item 3):
        // a mapper that stopped recursing at one wrapper would have passed.
        macro_rules! nested_account {
            ($stem:literal, $wrap:path, $account:path) => {
                for (variant, account, _) in account_rows() {
                    let (code, retry) = account_expectation(variant);
                    assert_eq!(
                        envelope_of($wrap($account(account))),
                        expected_envelope(code, retry),
                        "R42S2.WIRE.{}.Account.{variant}.ENVELOPE",
                        $stem
                    );
                }
            };
        }
        nested_account!(
            "StarterOrganization",
            LocalTransportError::StarterOrganization,
            StarterOrganizationError::Account
        );
        nested_account!(
            "ResidentLifecycle",
            LocalTransportError::ResidentLifecycle,
            ResidentLifecycleError::Account
        );
        nested_account!(
            "ResidentConfiguration",
            LocalTransportError::ResidentConfiguration,
            ResidentConfigurationError::Account
        );
        nested_account!(
            "Project",
            LocalTransportError::Project,
            ProjectError::Account
        );
        nested_account!(
            "ProjectPolicy",
            LocalTransportError::ProjectPolicy,
            ProjectPolicyError::Account
        );
        nested_account!(
            "ProjectRepository",
            LocalTransportError::ProjectRepository,
            ProjectRepositoryError::Account
        );
        nested_account!(
            "CheckPreflight",
            LocalTransportError::CheckPreflight,
            CheckPreflightError::Account
        );
        nested_account!(
            "RecentReceipt",
            LocalTransportError::RecentReceipt,
            crate::RecentReceiptError::Account
        );
        nested_account!(
            "SampleProject",
            LocalTransportError::SampleProject,
            SampleProjectError::Account
        );
        nested_account!("Team", LocalTransportError::Team, TeamError::Account);
        nested_account!(
            "Mission",
            LocalTransportError::Mission,
            MissionError::Account
        );
        nested_account!(
            "ResourceDiscovery",
            LocalTransportError::ResourceDiscovery,
            ResourceDiscoveryError::Account
        );
        nested_account!(
            "LocalModelActivation",
            LocalTransportError::LocalModelActivation,
            crate::LocalModelActivationError::Account
        );
        nested_account!(
            "Outcome",
            LocalTransportError::Outcome,
            PublishRefusal::Account
        );

        // The Supervisor carrier: every one of the 72 roots is ProtocolError/None regardless of
        // its caller-safe tag, including the ones that carry an account fault of their own.
        for (variant, fault, _) in supervisor_rows() {
            assert_eq!(
                envelope_of(LocalTransportError::Supervisor(fault)),
                expected_envelope("protocol_error", None),
                "R42S2.WIRE.Supervisor.{variant}.ENVELOPE"
            );
        }

        // All 83 Remote codes relay BOTH fields unchanged, including a retry on a code that does
        // not otherwise carry one. Existing behaviour, pinned -- not a new promise.
        for (variant, literal, _) in CODE_SPELLINGS {
            let code = code_rows()
                .into_iter()
                .find_map(|(name, code, _)| (name == variant).then_some(code))
                .expect("every spelling row has a constructor row");
            assert_eq!(
                envelope_of(LocalTransportError::Remote {
                    code,
                    retry_after_ms: Some(THROTTLE_MS),
                }),
                expected_envelope(literal, Some(THROTTLE_MS)),
                "R42S2.WIRE.Remote.{variant}.ENVELOPE"
            );
        }
    }

    /// R42 slice 2: the wire schema and all 83 code spellings are closed.
    #[test]
    fn r42_wire_schema_and_code_spellings_are_closed() {
        for (variant, literal, name) in CODE_SPELLINGS {
            let code = code_rows()
                .into_iter()
                .find_map(|(row, code, _)| (row == variant).then_some(code))
                .expect("every spelling row has a constructor row");
            let value = serde_json::to_value(code).expect("a code serializes");
            assert_eq!(
                value,
                serde_json::Value::from(literal),
                "R42S2.WIRE.CODE.{variant}.SERIALIZED"
            );
            let back: LocalErrorCode = serde_json::from_value(value).expect("a code round trips");
            assert_eq!(
                serde_json::to_value(back).expect("the round trip serializes"),
                serde_json::Value::from(literal),
                "R42S2.WIRE.CODE.{variant}.ROUND_TRIP"
            );
            assert_eq!(
                format!("{code:?}"),
                name,
                "R42S2.WIRE.CODE.{variant}.REMOTE_NAME"
            );
        }

        // The decoder refuses what the schema does not declare. `is_err()` only: a driver
        // sentence is not a contract.
        assert!(
            serde_json::from_str::<WireError>(
                r#"{"code":"protocol_error","retry_after_ms":null,"message":"extra"}"#
            )
            .is_err(),
            "R42S2.WIRE.SCHEMA.WireErrorExtraField.REFUSED"
        );
        assert!(
            serde_json::from_str::<ResponseEnvelope>(
                r#"{"protocol":1,"result":null,"error":null,"message":"extra"}"#
            )
            .is_err(),
            "R42S2.WIRE.SCHEMA.EnvelopeExtraField.REFUSED"
        );
        assert!(
            serde_json::from_str::<WireError>(
                r#"{"code":"a_code_this_protocol_does_not_have","retry_after_ms":null}"#
            )
            .is_err(),
            "R42S2.WIRE.SCHEMA.UnknownCode.REFUSED"
        );
        // The shape that must still parse, so the three refusals above are not vacuous.
        assert!(
            serde_json::from_str::<WireError>(r#"{"code":"protocol_error","retry_after_ms":null}"#)
                .is_ok(),
            "R42S2.WIRE.SCHEMA.WellFormed.ACCEPTED"
        );
    }

    /// Each domain's immediate arms, wrapped in its transport root. The variant name is the row's
    /// own case ID, so the WIRE_MAP key is built from the table rather than from the value.
    #[allow(clippy::type_complexity)]
    fn domain_wire_cases() -> Vec<(&'static str, Vec<(&'static str, LocalTransportError)>)> {
        macro_rules! domain {
            ($stem:literal, $wrap:path, $rows:ident) => {
                (
                    $stem,
                    $rows()
                        .into_iter()
                        .map(|(case, value, _)| (case, $wrap(value)))
                        .collect::<Vec<_>>(),
                )
            };
        }
        vec![
            domain!(
                "StarterOrganization",
                LocalTransportError::StarterOrganization,
                starter_rows
            ),
            domain!(
                "ResidentLifecycle",
                LocalTransportError::ResidentLifecycle,
                lifecycle_rows
            ),
            domain!(
                "ResidentConfiguration",
                LocalTransportError::ResidentConfiguration,
                configuration_rows
            ),
            domain!("Project", LocalTransportError::Project, project_rows),
            domain!(
                "ProjectPolicy",
                LocalTransportError::ProjectPolicy,
                policy_rows
            ),
            domain!(
                "ProjectRepository",
                LocalTransportError::ProjectRepository,
                repository_rows
            ),
            domain!(
                "CheckPreflight",
                LocalTransportError::CheckPreflight,
                preflight_rows
            ),
            domain!(
                "RecentReceipt",
                LocalTransportError::RecentReceipt,
                receipt_rows
            ),
            domain!(
                "SampleProject",
                LocalTransportError::SampleProject,
                sample_rows
            ),
            domain!("Team", LocalTransportError::Team, team_rows),
            domain!("Mission", LocalTransportError::Mission, mission_rows),
            domain!(
                "MissionCompletionCommand",
                LocalTransportError::MissionCompletionCommand,
                completion_command_rows
            ),
            domain!(
                "MissionImpactClassification",
                LocalTransportError::MissionImpactClassification,
                impact_classification_rows
            ),
            domain!(
                "OutcomePreparation",
                LocalTransportError::OutcomePreparation,
                preparation_rows
            ),
            domain!(
                "OutcomePreparationAfterCommit",
                LocalTransportError::OutcomePreparationAfterCommit,
                post_preparation_rows
            ),
            domain!(
                "ResourceDiscovery",
                LocalTransportError::ResourceDiscovery,
                discovery_rows
            ),
            domain!(
                "LocalModelActivation",
                LocalTransportError::LocalModelActivation,
                activation_rows
            ),
            (
                "Outcome",
                publish_rows()
                    .into_iter()
                    .map(|(case, value, _)| {
                        (
                            case.trim_start_matches("R42S2.OUTCOME."),
                            LocalTransportError::Outcome(value),
                        )
                    })
                    .collect::<Vec<_>>(),
            ),
        ]
    }

    // ------------------------------------------------------------------------------------------
    // C4 -- the completion family's parser ceilings, refusal ORDER and closed vocabulary.
    //
    // FOR A COLD READER: written while this seat had no Cargo grant (Opus held the sole grant for
    // the owner build). Nothing below had been compiled or run when it was committed. It is source.
    // ------------------------------------------------------------------------------------------

    struct CompletionScratch(std::path::PathBuf);

    impl Drop for CompletionScratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// A bound server plus its paths. The scratch must stay alive for the test's duration.
    fn completion_fixture(
        tag: &str,
    ) -> (
        LocalSupervisorServer,
        std::path::PathBuf,
        std::path::PathBuf,
        CompletionScratch,
    ) {
        let root = std::env::temp_dir().join(format!("beacond-c4-{tag}-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let scratch = CompletionScratch(root.clone());
        let socket_path = root.join("beacond.sock");
        let token_path = root.join("beacond.token");
        initialize_local_auth_token(&token_path).unwrap();
        let server = LocalSupervisorServer::bind(LocalServerConfig {
            store_path: root.join("beacon.sqlite3"),
            initial_workspace_name: "Personal".to_owned(),
            socket_path: socket_path.clone(),
            auth_token_path: token_path.clone(),
            lock_path: root.join("beacond.lock"),
            local_model_endpoint: LocalModelEndpoint::ollama_default(),
        })
        .unwrap();
        (server, socket_path, token_path, scratch)
    }

    /// Send BYTES, not a typed command: a size test that goes through the client would be testing
    /// the client's own serializer instead of what the server accepts.
    fn raw_exchange(socket_path: &std::path::Path, body: &[u8]) -> ResponseEnvelope {
        use std::io::{Read as _, Write as _};

        let mut stream = std::os::unix::net::UnixStream::connect(socket_path).unwrap();
        stream.write_all(body).unwrap();
        stream.shutdown(std::net::Shutdown::Write).unwrap();
        let mut answer = Vec::new();
        stream.read_to_end(&mut answer).unwrap();
        serde_json::from_slice(&answer).expect("the supervisor answers with an envelope")
    }

    /// One valid OLD-family request, padded to `total` bytes through a legal string field.
    fn padded_old_command(token: &str, total: usize) -> Vec<u8> {
        let build = |padding: usize| {
            serde_json::to_vec(&serde_json::json!({
                "protocol": 1,
                "token": token,
                "command": {
                    "name": "inspect_local_model",
                    "model_name": "m".repeat(padding),
                    "expected_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                },
            }))
            .unwrap()
        };
        let empty = build(0).len();
        assert!(total > empty, "the padding target is below the empty body");
        let body = build(total - empty);
        assert_eq!(body.len(), total, "C4.FIXTURE.PADDED_TO_EXACT_LENGTH");
        body
    }

    #[test]
    fn the_larger_request_domain_is_exactly_preview_and_record() {
        assert!(
            accepts_completion_sized_request(&LocalCommand::PreviewMissionCompletion {
                request: completion_request_fixture(),
            }),
            "C4.FAMILY.PREVIEW_IS_IN"
        );
        assert!(
            accepts_completion_sized_request(&LocalCommand::RecordMissionCompletion {
                request: completion_request_fixture(),
                reviewed_intent_sha256: "a".repeat(64),
            }),
            "C4.FAMILY.RECORD_IS_IN"
        );
        // One UUID in, one token or null out: it can never need the larger domain.
        assert!(
            !accepts_completion_sized_request(&LocalCommand::GetMissionCompletionIntent {
                mission_id: Uuid::new_v4(),
            }),
            "C4.FAMILY.GET_INTENT_IS_OUT"
        );
        assert!(
            !accepts_completion_sized_request(&LocalCommand::MissionCompletion {
                mission_id: Uuid::new_v4(),
            }),
            "C4.FAMILY.C3_READ_IS_OUT"
        );
        assert!(
            !accepts_completion_sized_request(&LocalCommand::Status),
            "C4.FAMILY.OLD_COMMAND_IS_OUT"
        );

        // Constructing all 55 commands here would be a fixture, not a witness -- and a command added
        // tomorrow would not be in it. The predicate's own source is read instead, so ANY arm that
        // appears in it and is not one of the two held names fails by name. A mutant that adds
        // `LocalCommand::Projects` to the predicate is caught here, where the constructed rows above
        // never reach it.
        let held = ["PreviewMissionCompletion", "RecordMissionCompletion"];
        let predicate = include_str!("local_transport.rs")
            .split(concat!(
                "fn accepts_completion",
                "_sized_request(command: &LocalCommand) -> bool {"
            ))
            .nth(1)
            .expect("the family predicate is a function in this file")
            .split("\n}")
            .next()
            .expect("the function closes");
        let named: Vec<String> = wire_command_arms()
            .into_iter()
            .filter(|arm| predicate.contains(&format!("LocalCommand::{arm}")))
            .collect();
        assert_eq!(named, held, "C4.FAMILY.PREDICATE_NAMES_EXACTLY_THE_TWO");
        assert!(
            wire_command_arms().len() >= 55,
            "C4.FAMILY.ARMS_FOUND: {}",
            wire_command_arms().len()
        );
    }

    #[test]
    fn only_the_preview_response_leaves_the_old_domain() {
        assert_eq!(
            response_max(&LocalCommand::PreviewMissionCompletion {
                request: completion_request_fixture(),
            }),
            MAX_COMPLETION_PREVIEW_RESPONSE_BYTES,
            "C4.RESPONSE.PREVIEW_IS_LARGER"
        );
        assert_eq!(
            response_max(&LocalCommand::RecordMissionCompletion {
                request: completion_request_fixture(),
                reviewed_intent_sha256: "a".repeat(64),
            }),
            MAX_MESSAGE_BYTES,
            "C4.RESPONSE.RECORD_STAYS_OLD"
        );
        assert_eq!(
            response_max(&LocalCommand::GetMissionCompletionIntent {
                mission_id: Uuid::new_v4(),
            }),
            MAX_MESSAGE_BYTES,
            "C4.RESPONSE.GET_INTENT_STAYS_OLD"
        );
        assert_eq!(
            response_max(&LocalCommand::Status),
            MAX_MESSAGE_BYTES,
            "C4.RESPONSE.OLD_COMMAND_STAYS_OLD"
        );
    }

    /// Every wire command states its own response domain, derived from the source rather than from a
    /// hand list -- a hand list would need editing exactly when nobody edits it.
    ///
    /// The needles are assembled with `concat!` so this parser does not match its own source text.
    /// Every arm of the wire vocabulary, read from this file's own source.
    ///
    /// A hand-written list would need editing exactly when nobody edits it -- when a command is
    /// added. The needles are assembled with `concat!` so this parser does not match its own text.
    fn wire_command_arms() -> Vec<String> {
        let source = include_str!("local_transport.rs");
        source
            .split(concat!("enum ", "LocalCommand {"))
            .nth(1)
            .expect("the wire vocabulary is an enum in this file")
            .split("\n}")
            .next()
            .expect("the enum closes")
            .lines()
            .map(str::trim)
            .filter(|line| line.ends_with(',') || line.ends_with(" {"))
            .filter(|line| !line.starts_with("//") && !line.starts_with("///"))
            .map(|line| line.trim_end_matches(" {").trim_end_matches(',').to_owned())
            .filter(|name| {
                name.chars().next().is_some_and(char::is_uppercase)
                    && name.chars().all(char::is_alphanumeric)
            })
            .collect()
    }

    #[test]
    fn every_command_states_its_response_domain() {
        let source = include_str!("local_transport.rs");
        let arms = wire_command_arms();
        assert!(
            arms.len() >= 55,
            "C4.RESPONSE.TABLE.ARMS_FOUND: {}",
            arms.len()
        );

        let table = source
            .split(concat!(
                "fn response",
                "_max(command: &LocalCommand) -> u64 {"
            ))
            .nth(1)
            .expect("the response table is a function in this file")
            .split("\n}")
            .next()
            .expect("the function closes");
        for arm in &arms {
            assert!(
                table.contains(&format!("LocalCommand::{arm}")),
                "C4.RESPONSE.TABLE.STATES_EVERY_COMMAND: {arm}"
            );
        }
        // Only the completion preview may use its dedicated response ceiling.
        let larger = table
            .split(concat!("MAX_COMPLETION_PREVIEW", "_RESPONSE_BYTES"))
            .next()
            .expect("the larger ceiling appears once");
        assert!(
            larger.contains("LocalCommand::PreviewMissionCompletion"),
            "C4.RESPONSE.TABLE.ONLY_PREVIEW_IS_LARGER"
        );
        assert_eq!(
            table
                .matches(concat!("MAX_COMPLETION_PREVIEW", "_RESPONSE_BYTES"))
                .count(),
            1,
            "C4.RESPONSE.TABLE.LARGER_CEILING_APPEARS_ONCE"
        );
    }

    /// The ceilings cover the grammar, by a conservative bound rather than by an example.
    ///
    /// `J <= 2C + K`, where `C` is the owner's canonical size and `K` is the maximum of `J - 2C` over
    /// the grammar. Adding `b` UTF-8 bytes of text adds at most `2b` to `J` (escaping at most doubles
    /// a scalar) and exactly `8 + b` to `C` (the codec's `u64` length prefix), so `d(J - 2C) <= -16`:
    /// the maximum is reached with EMPTY text placeholders, which exist for the algebra only and are
    /// not a legal record.
    ///
    /// **What this bounds, exactly.** It bounds every OWNER-VALID request. It does NOT bound what
    /// serde would parse: a `Vec` or a `String` has no length limit at the parser, so parser-valid
    /// input is not finitely bounded by the owner's caps at all, and no ceiling derived from them
    /// could claim to be a maximum parser domain. The ceiling is a finite parser ceiling chosen to
    /// COVER the owner-valid domain; a larger body is refused by size, which is the intended answer.
    ///
    /// The literals are measured, not derived here: `tools/c4/opus2/transport/verify-bound.py` and
    /// `bound-certificate.json`. They use `u32::MAX` for every ordinal, which is a deliberate
    /// CONSERVATIVE SUPERSET of the owner-valid input -- the owner requires dense ordinals, so a
    /// legal record's ordinals are at most two digits. Blue's independently proved owner-valid bounds
    /// are 147,219 and 171,539; the 702-byte gap in both totals is exactly that ordinal digit width,
    /// and the wider figure is used here on purpose.
    #[test]
    fn the_completion_ceilings_cover_the_conservative_grammar_bound() {
        // Transcribed from `mission_completion.rs`, not read from it: that constant is private, and
        // a bound that imported its own input would witness nothing.
        const OWNER_CANONICAL_CAP: u64 = 65_536;
        const K_MAX_RESIDUAL: u64 = 16_622;
        const REQUEST_ENVELOPE_OVERHEAD: u64 = 227;
        const PREVIEW_RESPONSE_EXTRA: u64 = 24_462;
        const PREVIEW_RESPONSE_ENVELOPE_OVERHEAD: u64 = 85;

        let request_upper = 2 * OWNER_CANONICAL_CAP + K_MAX_RESIDUAL + REQUEST_ENVELOPE_OVERHEAD;
        assert_eq!(
            request_upper, 147_921,
            "C4.BOUND.REQUEST_UPPER_IS_UNCHANGED"
        );
        assert!(
            request_upper <= MAX_COMPLETION_REQUEST_BYTES,
            "C4.BOUND.REQUEST_CEILING_COVERS_THE_GRAMMAR"
        );

        let preview_upper = 2 * OWNER_CANONICAL_CAP
            + K_MAX_RESIDUAL
            + PREVIEW_RESPONSE_EXTRA
            + PREVIEW_RESPONSE_ENVELOPE_OVERHEAD;
        assert_eq!(
            preview_upper, 172_241,
            "C4.BOUND.PREVIEW_UPPER_IS_UNCHANGED"
        );
        assert!(
            preview_upper <= MAX_COMPLETION_PREVIEW_RESPONSE_BYTES,
            "C4.BOUND.PREVIEW_CEILING_COVERS_THE_GRAMMAR"
        );

        // The constants themselves, held independently. Proving only that the calculated bound is
        // `<=` them would leave a widening free: 161 KiB also covers 147,921.
        assert_eq!(
            MAX_COMPLETION_REQUEST_BYTES, 163_840,
            "C4.BOUND.REQUEST_CEILING_IS_EXACTLY_160_KIB"
        );
        assert_eq!(
            MAX_COMPLETION_PREVIEW_RESPONSE_BYTES, 196_608,
            "C4.BOUND.PREVIEW_CEILING_IS_EXACTLY_192_KIB"
        );

        // The old domain is untouched. The ORDERING of the three lives beside the constants as a
        // compile-time invariant: clippy is right that asserting a constant at runtime proves nothing
        // later, and a `const` assertion refuses to BUILD instead of refusing to pass.
        assert_eq!(
            MAX_MESSAGE_BYTES,
            64 * 1024,
            "C4.BOUND.OLD_DOMAIN_UNCHANGED"
        );
    }

    /// An old command over the old ceiling is refused for its SIZE, before authentication -- which is
    /// where it was refused before this change. The token below is wrong on purpose: if the size
    /// check had moved after the token check, the answer would be `unauthorized_client`.
    #[test]
    fn an_old_command_over_the_old_ceiling_is_refused_before_authentication() {
        let (server, socket_path, _token_path, _scratch) = completion_fixture("old-over");
        let running = Arc::new(AtomicBool::new(true));
        let thread_running = Arc::clone(&running);
        let server_thread = thread::spawn(move || server.serve_until(thread_running).unwrap());

        let over = raw_exchange(
            &socket_path,
            &padded_old_command("not-the-real-token", (MAX_MESSAGE_BYTES + 1) as usize),
        );
        assert_eq!(
            over.error.map(|error| error.code),
            Some(LocalErrorCode::ProtocolError),
            "C4.OLD_DOMAIN.OVER_LIMIT_IS_PROTOCOL_BEFORE_AUTH"
        );

        // ... and one byte under it still reaches authentication, so the boundary is the boundary.
        let under = raw_exchange(
            &socket_path,
            &padded_old_command("not-the-real-token", MAX_MESSAGE_BYTES as usize),
        );
        assert_eq!(
            under.error.map(|error| error.code),
            Some(LocalErrorCode::UnauthorizedClient),
            "C4.OLD_DOMAIN.AT_LIMIT_STILL_REACHES_AUTH"
        );

        running.store(false, Ordering::SeqCst);
        let _ = std::os::unix::net::UnixStream::connect(&socket_path);
        server_thread.join().unwrap();
    }

    /// A body over the COMPLETION ceiling is refused by size, whatever it claims to be.
    #[test]
    fn a_body_over_the_completion_ceiling_is_refused_by_size() {
        let (server, socket_path, _token_path, _scratch) = completion_fixture("c4-over");
        let running = Arc::new(AtomicBool::new(true));
        let thread_running = Arc::clone(&running);
        let server_thread = thread::spawn(move || server.serve_until(thread_running).unwrap());

        let body = padded_old_command(
            "not-the-real-token",
            (MAX_COMPLETION_REQUEST_BYTES + 1) as usize,
        );
        let answer = raw_exchange(&socket_path, &body);
        assert_eq!(
            answer.error.map(|error| error.code),
            Some(LocalErrorCode::ProtocolError),
            "C4.CEILING.OVER_THE_COMPLETION_CEILING_IS_PROTOCOL"
        );

        running.store(false, Ordering::SeqCst);
        let _ = std::os::unix::net::UnixStream::connect(&socket_path);
        server_thread.join().unwrap();
    }

    /// A malformed body keeps the refusal it had: `Json` under the old ceiling, `Protocol` above it.
    ///
    /// Read through `read_request` directly, because both variants project to the same wire code --
    /// the distinction is internal, and an outward-only test could not see it.
    #[test]
    fn a_malformed_body_keeps_its_refusal_on_each_side_of_the_old_ceiling() {
        use std::io::Write as _;

        let (server, _socket_path, _token_path, _scratch) = completion_fixture("malformed");

        let refuse = |length: usize| {
            let (mut ours, mut theirs) = std::os::unix::net::UnixStream::pair().unwrap();
            let body = vec![b'{'; length];
            thread::spawn(move || {
                let _ = theirs.write_all(&body);
                let _ = theirs.shutdown(std::net::Shutdown::Write);
            });
            server.read_request(&mut ours)
        };

        assert!(
            matches!(refuse(64), Err(LocalTransportError::Json(_))),
            "C4.PARSE.UNDER_THE_OLD_CEILING_IS_STILL_JSON"
        );
        assert!(
            matches!(
                refuse((MAX_MESSAGE_BYTES + 1) as usize),
                Err(LocalTransportError::Protocol)
            ),
            "C4.PARSE.OVER_THE_OLD_CEILING_IS_STILL_PROTOCOL"
        );
        assert!(
            matches!(
                refuse((MAX_COMPLETION_REQUEST_BYTES + 1) as usize),
                Err(LocalTransportError::Protocol)
            ),
            "C4.PARSE.OVER_THE_COMPLETION_CEILING_IS_PROTOCOL"
        );
    }

    /// The three commands are registered, reach the owner, and are authenticated like every other
    /// command. This is NOT a claim that a completion round trips: it is a claim that an
    /// unauthenticated caller is refused by the account, not by a missing route.
    #[test]
    fn the_completion_commands_are_registered_and_authenticated() {
        let (server, socket_path, token_path, _scratch) = completion_fixture("auth");
        let running = Arc::new(AtomicBool::new(true));
        let thread_running = Arc::clone(&running);
        let server_thread = thread::spawn(move || server.serve_until(thread_running).unwrap());
        let client = LocalSupervisorClient::connect(&socket_path, &token_path).unwrap();

        assert!(
            matches!(
                client.preview_mission_completion(completion_request_fixture()),
                Err(LocalTransportError::Remote {
                    code: LocalErrorCode::NotAuthenticated,
                    ..
                })
            ),
            "C4.ROUTE.PREVIEW_IS_AUTHENTICATED"
        );
        assert!(
            matches!(
                client.record_mission_completion(completion_request_fixture(), "a".repeat(64)),
                Err(LocalTransportError::Remote {
                    code: LocalErrorCode::NotAuthenticated,
                    ..
                })
            ),
            "C4.ROUTE.RECORD_IS_AUTHENTICATED"
        );
        assert!(
            matches!(
                client.get_mission_completion_intent(Uuid::new_v4()),
                Err(LocalTransportError::Remote {
                    code: LocalErrorCode::NotAuthenticated,
                    ..
                })
            ),
            "C4.ROUTE.GET_INTENT_IS_AUTHENTICATED"
        );

        running.store(false, Ordering::SeqCst);
        let _ = std::os::unix::net::UnixStream::connect(&socket_path);
        server_thread.join().unwrap();
    }

    /// The smallest legal request: one condition, nothing optional cited. Used where the CONTENT does
    /// not matter, only that a real DTO crosses the boundary.
    fn completion_request_fixture() -> crate::CompletionIntentRequest {
        crate::CompletionIntentRequest {
            mission_id: Uuid::new_v4(),
            accountable_resident_id: Uuid::new_v4(),
            disposition: "concluded".to_owned(),
            condition_results: vec![crate::ConditionResultDto {
                ordinal: 0,
                outcome: "met".to_owned(),
                support: Vec::new(),
                note: None,
            }],
            delivered_artifacts: Vec::new(),
            unfinished_work: Vec::new(),
            uncertainty: Vec::new(),
            spend: crate::SpendDto::NotMeasured("no meter on this Mission".to_owned()),
            summary: "Shipped it.".to_owned(),
        }
    }

    /// The wire vocabulary is strict in both directions: every field required, `null` explicit, no
    /// unknown field, no unknown command.
    #[test]
    fn the_completion_wire_vocabulary_is_strict() {
        let with_command =
            |command: serde_json::Value| serde_json::from_value::<LocalCommand>(command);

        let mut request = serde_json::json!({
            "missionId": "11111111-1111-4111-8111-111111111111",
            "accountableResidentId": "22222222-2222-4222-8222-222222222222",
            "disposition": "concluded",
            "conditionResults": [{
                "ordinal": 0,
                "outcome": "met",
                "support": [],
                "note": null,
            }],
            "deliveredArtifacts": [],
            "unfinishedWork": [],
            "uncertainty": [],
            "spend": {"notMeasured": "no meter on this Mission"},
            "summary": "Shipped it.",
        });
        assert!(
            with_command(serde_json::json!({
                "name": "preview_mission_completion",
                "request": request.clone(),
            }))
            .is_ok(),
            "C4.WIRE.A_COMPLETE_REQUEST_IS_ACCEPTED"
        );

        // An ABSENT note is not the same fact as an explicit null, and the owner is told which.
        let mut absent = request.clone();
        absent["conditionResults"][0]
            .as_object_mut()
            .expect("the condition is an object")
            .remove("note");
        assert!(
            with_command(serde_json::json!({
                "name": "preview_mission_completion",
                "request": absent,
            }))
            .is_err(),
            "C4.WIRE.AN_ABSENT_NOTE_IS_REFUSED"
        );

        request["conditionResults"][0]["unexpected"] = serde_json::Value::from(1);
        assert!(
            with_command(serde_json::json!({
                "name": "preview_mission_completion",
                "request": request,
            }))
            .is_err(),
            "C4.WIRE.AN_UNKNOWN_FIELD_IS_REFUSED"
        );

        assert!(
            with_command(serde_json::json!({
                "name": "preview_mission_completion_v2",
                "request": serde_json::Value::Null,
            }))
            .is_err(),
            "C4.WIRE.AN_UNKNOWN_COMMAND_IS_REFUSED"
        );

        // The record leg carries the REVIEWED token, spelled as the contract spells it.
        assert!(
            with_command(serde_json::json!({
                "name": "record_mission_completion",
                "request": serde_json::json!({
                    "missionId": "11111111-1111-4111-8111-111111111111",
                    "accountableResidentId": "22222222-2222-4222-8222-222222222222",
                    "disposition": "concluded",
                    "conditionResults": [],
                    "deliveredArtifacts": [],
                    "unfinishedWork": [],
                    "uncertainty": [],
                    "spend": {"notMeasured": "x"},
                    "summary": "y",
                }),
                "reviewed_intent_sha256": "a".repeat(64),
            }))
            .is_ok(),
            "C4.WIRE.THE_RECORD_LEG_CARRIES_THE_REVIEWED_TOKEN"
        );
        assert!(
            with_command(serde_json::json!({
                "name": "record_mission_completion",
                "request": serde_json::json!({
                    "missionId": "11111111-1111-4111-8111-111111111111",
                    "accountableResidentId": "22222222-2222-4222-8222-222222222222",
                    "disposition": "concluded",
                    "conditionResults": [],
                    "deliveredArtifacts": [],
                    "unfinishedWork": [],
                    "uncertainty": [],
                    "spend": {"notMeasured": "x"},
                    "summary": "y",
                }),
            }))
            .is_err(),
            "C4.WIRE.A_RECORD_WITHOUT_THE_REVIEWED_TOKEN_IS_REFUSED"
        );
    }

    /// The preparation receipt through the NATIVE serializer: nine keys, exactly, and strict on both
    /// sides.
    ///
    /// Every literal is written from the C6 contract, not read off the types.
    #[test]
    fn the_preparation_wire_shapes_are_exact_and_strict() {
        let mission = "99999999-9999-4999-8999-9999999c6000";
        let hex = "a".repeat(64);
        let receipt = serde_json::json!({
            "missionId": mission,
            "appendixRequest": "policy_default",
            "appendixMode": "policy_state_not_high_impact",
            "manifestId": "66666666-6666-4666-8666-666666666666",
            "manifestDigest": {
                "algorithm": "sha256",
                "canonicalizer": "beacon.outcome.manifest.v2",
                "value": hex,
            },
            "candidateArtifactDigest": {
                "algorithm": "sha256",
                "canonicalizer": "beacon.artifact.v1",
                "value": hex,
            },
            "candidateContentDigest": {
                "algorithm": "sha256",
                "canonicalizer": "beacon.raw.v1",
                "value": hex,
            },
            "candidateContentBytes": 1_048_576_u64,
            "mediaType": "text/markdown; charset=utf-8",
        });
        let decoded: PreparedOutcomeCandidateDto =
            serde_json::from_value(receipt.clone()).expect("the nine-field receipt decodes");
        let command = LocalCommand::ListOutcomeCandidates {
            mission_id: decoded.mission_id,
            after_manifest_digest: Some(decoded.manifest_digest.value.clone()),
        };
        let full_recall_frame = serde_json::to_vec(&ResponseEnvelope {
            protocol: PROTOCOL_VERSION,
            result: Some(LocalResult::OutcomeCandidates {
                page: super::OutcomeCandidatePageDto {
                    // Each value uses the maximum length for the closed metadata fields, including
                    // the owner's content-count ceiling and longest rendered appendix mode.
                    candidates: vec![
                        decoded.clone();
                        crate::outcome_store::MAX_MISSION_CANDIDATE_SUMMARIES as usize
                    ],
                    next_after_manifest_digest: Some(decoded.manifest_digest.value.clone()),
                },
            }),
            error: None,
        })
        .unwrap();
        assert!(!accepts_completion_sized_request(&command));
        assert_eq!(response_max(&command), MAX_MESSAGE_BYTES);
        assert!(full_recall_frame.len() as u64 <= response_max(&command));
        assert_eq!(
            serde_json::to_value(&decoded).expect("it re-serializes"),
            receipt,
            "C6T.WIRE.THE_RECEIPT_ROUND_TRIPS"
        );
        assert_eq!(
            receipt.as_object().expect("an object").len(),
            9,
            "C6T.WIRE.THE_RECEIPT_HAS_NINE_KEYS"
        );

        for absent in [
            "missionId",
            "appendixRequest",
            "appendixMode",
            "manifestId",
            "manifestDigest",
            "candidateArtifactDigest",
            "candidateContentDigest",
            "candidateContentBytes",
            "mediaType",
        ] {
            let mut missing = receipt.clone();
            missing.as_object_mut().expect("an object").remove(absent);
            assert!(
                serde_json::from_value::<PreparedOutcomeCandidateDto>(missing).is_err(),
                "C6T.WIRE.EVERY_RECEIPT_KEY_IS_REQUIRED: {absent}"
            );
        }
        let mut extra = receipt.clone();
        extra["isPublished"] = serde_json::Value::from(false);
        assert!(
            serde_json::from_value::<PreparedOutcomeCandidateDto>(extra).is_err(),
            "C6T.WIRE.NO_STATUS_OR_PUBLICATION_FIELD_IS_ADMITTED"
        );
        let mut partial = receipt.clone();
        partial["manifestDigest"]
            .as_object_mut()
            .expect("an object")
            .remove("canonicalizer");
        assert!(
            serde_json::from_value::<PreparedOutcomeCandidateDto>(partial).is_err(),
            "C6T.WIRE.A_DIGEST_WITHOUT_ITS_CANONICALIZER_IS_NOT_AN_IDENTITY"
        );

        // The request seam: a Mission and ONE of two appendix spellings, and nothing else.
        for spelling in ["policy_default", "include"] {
            let command = serde_json::json!({
                "name": "prepare_outcome_candidate",
                "mission_id": mission,
                "appendix_request": spelling,
            });
            let decoded: LocalCommand =
                serde_json::from_value(command.clone()).expect("the command decodes");
            assert_eq!(
                serde_json::to_value(&decoded).expect("it re-serializes"),
                command,
                "C6T.WIRE.THE_COMMAND_ROUND_TRIPS: {spelling}"
            );
        }
        for forbidden in ["omit", "default", "policyDefault", "POLICY_DEFAULT", ""] {
            assert!(
                serde_json::from_value::<LocalCommand>(serde_json::json!({
                    "name": "prepare_outcome_candidate",
                    "mission_id": mission,
                    "appendix_request": forbidden,
                }))
                .is_err(),
                "C6T.WIRE.THE_APPENDIX_CHOICE_ADMITS_NOTHING_ELSE: {forbidden:?}"
            );
        }
        for widened in ["manifest_digest", "candidate_artifact_digest", "evidence"] {
            let mut command = serde_json::json!({
                "name": "prepare_outcome_candidate",
                "mission_id": mission,
                "appendix_request": "include",
            });
            command[widened] = serde_json::Value::from("x");
            assert!(
                serde_json::from_value::<LocalCommand>(command).is_err(),
                "C6T.WIRE.THE_REQUEST_ADMITS_NO_OWNER_INPUT: {widened}"
            );
        }
        assert!(
            serde_json::from_value::<LocalCommand>(serde_json::json!({
                "name": "prepare_outcome_candidate",
                "appendix_request": "include",
            }))
            .is_err(),
            "C6T.WIRE.THE_MISSION_IS_REQUIRED"
        );
    }

    /// The candidate read's two STAGES answer differently, and only the first can say "absent".
    ///
    /// **Mapper evidence, labelled as such.** A live stage-2 fault is not constructible in this store:
    /// `artifacts` and `outcome_manifests` carry unconditional `BEFORE UPDATE`/`BEFORE DELETE`
    /// triggers that abort with "... are immutable", so no fixture can remove or corrupt a candidate
    /// behind a real manifest without dropping a deliberate guard. This bar therefore drives the
    /// mapper with the SAME refusal values at both stages and asserts they answer differently -- which
    /// is the whole claim the phase distinction makes -- rather than pretending to a live interleaving.
    #[test]
    fn the_candidate_read_stages_map_to_their_own_answers() {
        let read = |fault| envelope_of(LocalTransportError::OutcomeCandidateDocument(fault));

        // The two absence-shaped refusals, at stage ONE: one answer, byte for byte.
        let absent = read(CandidateDocumentFault::Manifest(
            crate::PrepareRefusal::Manifest(ManifestStoreRefusal::Absent),
        ));
        let foreign = read(CandidateDocumentFault::Manifest(
            crate::PrepareRefusal::Manifest(ManifestStoreRefusal::CrossWorkspace),
        ));
        assert_eq!(
            absent,
            expected_envelope("outcome_candidate_not_found", None),
            "C7T.STAGE.AN_ABSENT_MANIFEST_IS_NOT_FOUND"
        );
        assert_eq!(
            foreign, absent,
            "C7T.STAGE.A_FOREIGN_MANIFEST_IS_THE_SAME_ANSWER"
        );

        // The SAME two values at stage TWO are unavailable, because a manifest was already held.
        for (name, refusal) in [
            (
                "Absent",
                crate::PrepareRefusal::Manifest(ManifestStoreRefusal::Absent),
            ),
            (
                "CrossWorkspace",
                crate::PrepareRefusal::Manifest(ManifestStoreRefusal::CrossWorkspace),
            ),
            (
                "ArtifactNotFound",
                crate::PrepareRefusal::Artifact(ArtifactError::NotFound),
            ),
        ] {
            assert_eq!(
                read(CandidateDocumentFault::Candidate(refusal)),
                expected_envelope("outcome_candidate_unavailable", None),
                "C7T.STAGE.THE_CANDIDATE_STAGE_IS_NEVER_ABSENCE: {name}"
            );
        }

        // Everything else at stage one is unavailable too: absence is the exception, not the default.
        assert_eq!(
            read(CandidateDocumentFault::Manifest(
                crate::PrepareRefusal::Manifest(ManifestStoreRefusal::BytesDisagree)
            )),
            expected_envelope("outcome_candidate_unavailable", None),
            "C7T.STAGE.A_DISAGREEING_MANIFEST_IS_NOT_AN_ABSENCE"
        );

        // And an account refusal keeps its OWN code at BOTH stages -- a read wrote nothing, so there
        // is no uncertainty to collapse it into. This is the one place C7 and C6 deliberately differ.
        for (stage, wrap) in [
            (
                "Manifest",
                CandidateDocumentFault::Manifest as fn(crate::PrepareRefusal) -> _,
            ),
            (
                "Candidate",
                CandidateDocumentFault::Candidate as fn(crate::PrepareRefusal) -> _,
            ),
        ] {
            for (child, cause, _) in account_rows() {
                let (code, retry) = account_expectation(child);
                assert_eq!(
                    read(wrap(crate::PrepareRefusal::Account(cause))),
                    expected_envelope(code, retry),
                    "C7T.STAGE.AN_ACCOUNT_REFUSAL_KEEPS_ITS_CODE: {stage}.{child}"
                );
            }
        }
    }

    /// The candidate read's identity label is a CLOSED vocabulary on the outward line.
    ///
    /// `Identity.field` is a public `&'static str`, so the type permits any static text at all. C6
    /// learned this after shipping the hole; C7 closes it before, and this witness holds its own
    /// literals rather than calling the production guard or its table.
    #[test]
    fn the_candidate_identity_label_is_a_closed_vocabulary() {
        let known: [(&str, &str); 3] = [
            (
                "manifestDigest",
                "Outcome candidate document read failed: Identity.manifestDigest",
            ),
            (
                "candidateArtifactDigest",
                "Outcome candidate document read failed: Identity.candidateArtifactDigest",
            ),
            (
                "candidateContentBytes",
                "Outcome candidate document read failed: Identity.candidateContentBytes",
            ),
        ];
        for (label, expected_line) in known {
            let error =
                LocalTransportError::OutcomeCandidateDocument(CandidateDocumentFault::Identity {
                    field: label,
                    expected: payload_a(),
                    observed: payload_b(),
                });
            assert_eq!(
                error.to_string(),
                expected_line,
                "C7T.LABEL.IDENTITY_FIELD_IS_CLOSED: {label}"
            );
        }

        for unknown in [
            "R42S2_PRIVATE_A /home/example/private.md\r\nsecond-line: manifestDigest",
            "",
            "someOtherField",
        ] {
            let error =
                LocalTransportError::OutcomeCandidateDocument(CandidateDocumentFault::Identity {
                    field: unknown,
                    expected: payload_a(),
                    observed: payload_b(),
                });
            let line = error.to_string();
            assert_eq!(
                line, "Outcome candidate document read failed: Identity",
                "C7T.LABEL.IDENTITY_FIELD_IS_CLOSED: {unknown:?}"
            );
            assert!(
                !line.contains(NEEDLE_A) && !line.contains('\r') && !line.contains('\n'),
                "C7T.LABEL.AN_UNKNOWN_LABEL_NEVER_REACHES_THE_LINE: {unknown:?}"
            );
            let debug = format!("{error:?}");
            assert!(
                debug.contains(NEEDLE_A)
                    && debug.contains(NEEDLE_B)
                    && debug.contains(&format!("{unknown:?}")),
                "C7T.LABEL.THE_LABEL_AND_VALUES_SURVIVE_IN_DEBUG: {unknown:?}"
            );
        }

        // The UTF-8 refusal carries a byte count in `Debug` and NOT on the line: how much private
        // content there is, is a fact about private content.
        let broken =
            LocalTransportError::OutcomeCandidateDocument(CandidateDocumentFault::Content {
                bytes: 987_654,
                error: not_utf8(),
            });
        assert_eq!(
            broken.to_string(),
            "Outcome candidate document read failed: Content",
            "C7T.LABEL.A_DECODE_FAILURE_NAMES_ITSELF_ONLY"
        );
        assert!(
            format!("{broken:?}").contains("987654"),
            "C7T.LABEL.THE_BYTE_COUNT_SURVIVES_IN_DEBUG"
        );
    }

    /// Every one of the eight keys is REQUIRED, and nothing else is accepted.
    ///
    /// A deserialization witness on the actual `OutcomeCandidateDocumentDto`, which the live
    /// produced-key bar cannot stand in for: a produced reply proves what this version writes, while
    /// adding `serde(default)` to a field or dropping `deny_unknown_fields` would change what a future
    /// version ACCEPTS without changing a single produced key. The literal below is written out here,
    /// not serialized from a value, so the two sides cannot agree by construction.
    #[test]
    fn the_candidate_document_dto_requires_its_eight_keys_and_admits_no_others() {
        let whole = serde_json::json!({
            "missionId": "11111111-1111-4111-8111-111111111111",
            "manifestId": "22222222-2222-4222-8222-222222222222",
            "manifestDigest": {
                "algorithm": "sha256",
                "canonicalizer": "beacon.outcome.manifest.v2",
                "value": "a".repeat(64),
            },
            "candidateArtifactDigest": {
                "algorithm": "sha256",
                "canonicalizer": "beacon.artifact.v1",
                "value": "b".repeat(64),
            },
            "candidateContentDigest": {
                "algorithm": "sha256",
                "canonicalizer": "beacon.raw.v1",
                "value": "c".repeat(64),
            },
            "candidateContentBytes": 11,
            "mediaType": "text/markdown; charset=utf-8",
            "candidateContentBase64": "aGVsbG8gdGhlcmU=",
        });

        // It round trips, and every field lands where this test says it should.
        let document: OutcomeCandidateDocumentDto = serde_json::from_value(whole.clone())
            .unwrap_or_else(|error| panic!("C7T.DTO.THE_WHOLE_DOCUMENT_DESERIALIZES: {error}"));
        assert_eq!(
            document.mission_id.to_string(),
            "11111111-1111-4111-8111-111111111111",
            "C7T.DTO.MISSION_ID"
        );
        assert_eq!(
            document.manifest_id.to_string(),
            "22222222-2222-4222-8222-222222222222",
            "C7T.DTO.MANIFEST_ID"
        );
        assert_eq!(
            (
                document.manifest_digest.canonicalizer.as_str(),
                document.candidate_artifact_digest.canonicalizer.as_str(),
                document.candidate_content_digest.canonicalizer.as_str(),
            ),
            (
                "beacon.outcome.manifest.v2",
                "beacon.artifact.v1",
                "beacon.raw.v1",
            ),
            "C7T.DTO.THREE_CANONICALIZERS_IN_THEIR_OWN_FIELDS"
        );
        assert_eq!(
            document.candidate_content_bytes, 11,
            "C7T.DTO.CONTENT_BYTES"
        );
        assert_eq!(
            document.media_type, "text/markdown; charset=utf-8",
            "C7T.DTO.MEDIA_TYPE"
        );
        assert_eq!(
            document.candidate_content_base64, "aGVsbG8gdGhlcmU=",
            "C7T.DTO.CONTENT_BODY"
        );
        // And it serializes back to exactly the same eight keys: no key is dropped on the way out.
        assert_eq!(
            serde_json::to_value(&document).expect("the document serializes"),
            whole,
            "C7T.DTO.THE_ROUND_TRIP_IS_THE_SAME_EIGHT_KEYS"
        );

        // Each key REMOVED, one at a time.
        for key in [
            "missionId",
            "manifestId",
            "manifestDigest",
            "candidateArtifactDigest",
            "candidateContentDigest",
            "candidateContentBytes",
            "mediaType",
            "candidateContentBase64",
        ] {
            let mut missing = whole.clone();
            missing
                .as_object_mut()
                .unwrap()
                .remove(key)
                .unwrap_or_else(|| panic!("C7T.DTO.THE_FIXTURE_HAS_THE_KEY: {key}"));
            assert!(
                serde_json::from_value::<OutcomeCandidateDocumentDto>(missing).is_err(),
                "C7T.DTO.EVERY_KEY_IS_REQUIRED: {key}"
            );
        }

        // And each of the facts this DTO must NOT carry, refused rather than ignored. Every one of
        // these is something a caller could mistake for a verdict about the candidate.
        for (extra, value) in [
            ("status", serde_json::json!("ready")),
            ("evaluation", serde_json::json!({ "verdict": "pass" })),
            ("published", serde_json::json!(true)),
            ("current", serde_json::json!(true)),
            ("publicationVersion", serde_json::json!(1)),
            ("appendixMode", serde_json::json!("included")),
            ("summary", serde_json::json!("looks good")),
        ] {
            let mut widened = whole.clone();
            widened
                .as_object_mut()
                .unwrap()
                .insert(extra.to_owned(), value);
            assert!(
                serde_json::from_value::<OutcomeCandidateDocumentDto>(widened).is_err(),
                "C7T.DTO.NO_OTHER_FACT_IS_ADMITTED: {extra}"
            );
        }

        // A digest envelope is whole, too: three keys, each required, nothing extra.
        for key in ["algorithm", "canonicalizer", "value"] {
            let mut partial = whole.clone();
            partial
                .get_mut("manifestDigest")
                .unwrap()
                .as_object_mut()
                .unwrap()
                .remove(key);
            assert!(
                serde_json::from_value::<OutcomeCandidateDocumentDto>(partial).is_err(),
                "C7T.DTO.THE_DIGEST_ENVELOPE_IS_WHOLE: {key}"
            );
        }
        let mut widened_envelope = whole.clone();
        widened_envelope
            .get_mut("candidateContentDigest")
            .unwrap()
            .as_object_mut()
            .unwrap()
            .insert("verified".to_owned(), serde_json::json!(true));
        assert!(
            serde_json::from_value::<OutcomeCandidateDocumentDto>(widened_envelope).is_err(),
            "C7T.DTO.THE_DIGEST_ENVELOPE_ADMITS_NOTHING_ELSE"
        );
    }

    /// The largest DTO this command can answer with fits its own ceiling, and does NOT fit the
    /// default frame.
    ///
    /// **A framing certificate, and only that.** The body is a synthetic 1 MiB of content, not a
    /// renderer-produced candidate: nothing here claims Beacon's renderer can emit a 1 MiB Outcome
    /// document, and no such fixture was built. What it proves is that the DTO's REAL serialized shape
    /// at the owner's content ceiling stays inside `MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES`, measured
    /// by serde rather than reproduced in another language.
    #[test]
    fn the_largest_candidate_document_fits_its_own_ceiling_and_not_the_default() {
        let content = vec![b'\x01'; 1_048_576];
        let digest = |canonicalizer: &str| DigestEnvelopeDto {
            algorithm: "sha256".to_owned(),
            canonicalizer: canonicalizer.to_owned(),
            value: "f".repeat(64),
        };
        let document = OutcomeCandidateDocumentDto {
            mission_id: Uuid::new_v4(),
            manifest_id: Uuid::new_v4(),
            manifest_digest: digest("beacon.outcome.manifest.v2"),
            candidate_artifact_digest: digest("beacon.artifact.v1"),
            candidate_content_digest: digest("beacon.raw.v1"),
            candidate_content_bytes: content.len() as u64,
            media_type: "text/markdown; charset=utf-8".to_owned(),
            candidate_content_base64: data_encoding::BASE64.encode(&content),
        };
        // 4 * ceil(1048576 / 3), computed here rather than read from the value under test.
        assert_eq!(
            document.candidate_content_base64.len(),
            1_398_104,
            "C7T.SIZE.BASE64_IS_A_PURE_FUNCTION_OF_THE_BYTE_COUNT"
        );

        let response = ResponseEnvelope {
            protocol: 1,
            result: Some(LocalResult::OutcomeCandidateDocument { document }),
            error: None,
        };
        let serialized = serde_json::to_vec(&response).expect("the response serializes");
        let length = serialized.len() as u64;
        assert!(
            length <= MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES,
            "C7T.SIZE.THE_LARGEST_DOCUMENT_FITS_ITS_CEILING: {length} > {MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES}"
        );
        assert!(
            length > MAX_MESSAGE_BYTES,
            "C7T.SIZE.IT_DOES_NOT_FIT_THE_DEFAULT_FRAME: {length}"
        );
        // The headroom is real but not generous, and it is stated rather than left to be discovered.
        assert!(
            MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES - length < 8 * 1024,
            "C7T.SIZE.THE_CEILING_IS_NOT_A_GUESS: {length}"
        );

        // And the ceiling belongs to THIS command alone.
        assert_eq!(
            response_max(&LocalCommand::ReadOutcomeCandidateDocument {
                manifest_digest: "a".repeat(64),
            }),
            MAX_CANDIDATE_DOCUMENT_RESPONSE_BYTES,
            "C7T.SIZE.THE_READ_HAS_ITS_OWN_DOMAIN"
        );
        assert_eq!(
            response_max(&LocalCommand::Status),
            MAX_MESSAGE_BYTES,
            "C7T.SIZE.AN_OLD_COMMAND_KEEPS_THE_DEFAULT"
        );
        assert_eq!(
            response_max(&LocalCommand::PreviewMissionCompletion {
                request: completion_request_fixture(),
            }),
            MAX_COMPLETION_PREVIEW_RESPONSE_BYTES,
            "C7T.SIZE.THE_PREVIEW_FAMILY_IS_UNCHANGED"
        );
        // The REQUEST stays in the default domain: it is one digest.
        assert!(
            !accepts_completion_sized_request(&LocalCommand::ReadOutcomeCandidateDocument {
                manifest_digest: "a".repeat(64),
            }),
            "C7T.SIZE.THE_REQUEST_STAYS_SMALL"
        );
    }

    /// A static label that no dispatch of this transport supplies, carrying CR/LF and a private-looking
    /// path. If an outward line ever interpolates a label, this is what it would print.
    const NEEDLE_LABEL: &str =
        "R42S2_PRIVATE_A /home/example/private.txt\r\nsecond-line: manifestId";

    /// The identity label is a CLOSED vocabulary on the caller line.
    ///
    /// `PostPreparationFault::Identity.field` is a PUBLIC `&'static str`, so nothing in the type stops
    /// a future construction from carrying any static text at all. The outward line therefore must not
    /// interpolate it blind: known labels are named, and anything else falls back to the bare arm.
    /// R42's static-field lesson, applied to a field this slice introduced.
    ///
    /// Expectations here are written from the contract, not from the production guard: this test
    /// holds its own list and its own fallback, so a change to either side has to disagree.
    #[test]
    fn the_identity_label_is_a_closed_vocabulary_on_the_line() {
        // The five labels this transport's dispatch actually supplies, with whole expected lines
        // written out: transcribed from the dispatch, never formatted from the label under test.
        let known: [(&str, &str, &str); 5] = [
            (
                "manifestId",
                "Identity.manifestId",
                "Outcome preparation failed after the candidate was written: Identity.manifestId",
            ),
            (
                "manifestDigest",
                "Identity.manifestDigest",
                "Outcome preparation failed after the candidate was written: Identity.manifestDigest",
            ),
            (
                "candidateArtifactDigest",
                "Identity.candidateArtifactDigest",
                "Outcome preparation failed after the candidate was written: Identity.candidateArtifactDigest",
            ),
            (
                "missionId",
                "Identity.missionId",
                "Outcome preparation failed after the candidate was written: Identity.missionId",
            ),
            (
                "appendixRequest",
                "Identity.appendixRequest",
                "Outcome preparation failed after the candidate was written: Identity.appendixRequest",
            ),
        ];
        for (label, expected_tag, expected_line) in known {
            let fault = PostPreparationFault::Identity {
                field: label,
                expected: payload_a(),
                observed: payload_b(),
            };
            assert_eq!(
                expected_post_preparation(&fault),
                ("Identity", expected_tag.to_owned()),
                "C6T.PHASE.THE_EXPECTED_TABLE_NAMES_EVERY_LABEL: {label}"
            );
            let error = LocalTransportError::OutcomePreparationAfterCommit(fault);
            assert_eq!(
                error.to_string(),
                expected_line,
                "C6T.PHASE.IDENTITY_FIELD_IS_CLOSED: {label}"
            );
            assert_eq!(
                envelope_of(error),
                expected_envelope("outcome_preparation_unavailable", None),
                "C6T.PHASE.THE_CODE_IS_UNCHANGED_BY_THE_LABEL: {label}"
            );
        }

        // Anything else: the bare arm, with NO interpolation of the value.
        for unknown in [NEEDLE_LABEL, "", "someOtherField", "Identity.manifestId"] {
            let fault = PostPreparationFault::Identity {
                field: unknown,
                expected: payload_a(),
                observed: payload_b(),
            };
            assert_eq!(
                expected_post_preparation(&fault),
                ("Identity", "Identity".to_owned()),
                "C6T.PHASE.THE_EXPECTED_TABLE_CLOSES_AN_UNNAMED_LABEL: {unknown:?}"
            );
            let error = LocalTransportError::OutcomePreparationAfterCommit(fault);
            let line = error.to_string();
            assert_eq!(
                line, "Outcome preparation failed after the candidate was written: Identity",
                "C6T.PHASE.IDENTITY_FIELD_IS_CLOSED: {unknown:?}"
            );
            assert!(
                !line.contains(NEEDLE_A) && !line.contains('\r') && !line.contains('\n'),
                "C6T.PHASE.AN_UNKNOWN_LABEL_NEVER_REACHES_THE_LINE: {unknown:?}"
            );
            // The label and both compared values survive where R42 puts them.
            let debug = format!("{error:?}");
            assert!(
                debug.contains(NEEDLE_A) && debug.contains(NEEDLE_B),
                "C6T.PHASE.THE_COMPARED_VALUES_SURVIVE_IN_DEBUG: {unknown:?}"
            );
            // `Debug` escapes, so the label survives there as its escaped spelling -- which is
            // exactly what a developer reading a log needs, and still not the outward line.
            assert!(
                debug.contains(&format!("{unknown:?}")),
                "C6T.PHASE.THE_LABEL_SURVIVES_IN_DEBUG: {unknown:?}"
            );
            // And the wire code is unchanged: this is a LINE contract, not a code change.
            assert_eq!(
                envelope_of(LocalTransportError::OutcomePreparationAfterCommit(
                    PostPreparationFault::Identity {
                        field: unknown,
                        expected: payload_a(),
                        observed: payload_b(),
                    }
                )),
                expected_envelope("outcome_preparation_unavailable", None),
                "C6T.PHASE.THE_CODE_IS_UNCHANGED_BY_THE_LABEL: {unknown:?}"
            );
        }
    }

    /// Every account child, count for count: definite BEFORE the commit, never definite after it.
    ///
    /// This is a MAPPER witness, not a live interleaving. `serve_until` handles connections
    /// sequentially (`:1368-1380`), so no second client can lock the session between
    /// `prepare_for_mission` and the two re-reads; that race is reported NOT PROBED. What is proved
    /// here is the projection: a retained post-read `Account` cause answers
    /// `outcome_preparation_unavailable` for all eighteen children, and its cause survives in `Debug`.
    #[test]
    fn a_post_commit_account_refusal_is_never_definite() {
        let before = account_rows();
        let after = account_rows();
        assert_eq!(
            before.len(),
            18,
            "C6T.PHASE.THE_ACCOUNT_VOCABULARY_IS_EIGHTEEN"
        );

        for ((variant, pre_cause, markers), (_, post_cause, _)) in before.into_iter().zip(after) {
            // Before the commit the account refusal keeps its own meaning -- the frontend's definite
            // session copy is correct there.
            let (code, retry) = account_expectation(variant);
            assert_eq!(
                envelope_of(LocalTransportError::OutcomePreparation(
                    crate::PrepareRefusal::Account(pre_cause)
                )),
                expected_envelope(code, retry),
                "C6T.PHASE.BEFORE_THE_COMMIT_AN_ACCOUNT_REFUSAL_IS_ITSELF: {variant}"
            );

            // After it, the same refusal says nothing definite: the candidate may already exist.
            let fault = post_read_account(post_cause);
            let line = LocalTransportError::OutcomePreparationAfterCommit(fault).to_string();
            let debug = format!(
                "{:?}",
                LocalTransportError::OutcomePreparationAfterCommit(post_read_account(
                    match variant {
                        "AuthenticationThrottled" =>
                            OperatorAccountError::AuthenticationThrottled {
                                retry_after_ms: THROTTLE_MS,
                            },
                        "Store" => OperatorAccountError::Store(driver_error(NEEDLE_A)),
                        _ => OperatorAccountError::NotAuthenticated,
                    }
                ))
            );
            assert!(
                line.starts_with(
                    "Outcome preparation failed after the candidate was written: Read.Account."
                ),
                "C6T.PHASE.THE_LINE_NAMES_THE_PHASE_AND_THE_CHILD: {variant}: {line}"
            );
            assert!(
                debug.contains("Account"),
                "C6T.PHASE.THE_CAUSE_SURVIVES_IN_DEBUG: {variant}"
            );
            for needle in markers {
                assert!(
                    !line.contains(needle),
                    "C6T.PHASE.NO_PRIVATE_TEXT_REACHES_THE_LINE: {variant}"
                );
            }
        }

        // And the one code, asserted once more directly so the collapse is not only implied by the loop.
        assert_eq!(
            envelope_of(LocalTransportError::OutcomePreparationAfterCommit(
                post_read_account(OperatorAccountError::NotAuthenticated)
            )),
            expected_envelope("outcome_preparation_unavailable", None),
            "C6T.PHASE.NOT_AUTHENTICATED_AFTER_THE_COMMIT_IS_UNAVAILABLE"
        );
        // An identity mismatch takes the same code, and its three compared values stay in Debug.
        let mismatch =
            LocalTransportError::OutcomePreparationAfterCommit(PostPreparationFault::Identity {
                field: "manifestDigest",
                expected: payload_a(),
                observed: payload_b(),
            });
        let line = mismatch.to_string();
        assert_eq!(
            envelope_of(LocalTransportError::OutcomePreparationAfterCommit(
                PostPreparationFault::Identity {
                    field: "manifestDigest",
                    expected: payload_a(),
                    observed: payload_b(),
                }
            )),
            expected_envelope("outcome_preparation_unavailable", None),
            "C6T.PHASE.AN_IDENTITY_MISMATCH_IS_UNAVAILABLE"
        );
        assert!(
            !line.contains(NEEDLE_A) && !line.contains(NEEDLE_B),
            "C6T.PHASE.THE_COMPARED_VALUES_STAY_OUT_OF_THE_LINE: {line}"
        );
    }

    /// The classification DTOs through the NATIVE serializer: twelve fields, a decimal-string cursor
    /// that survives above 2^53, an authentic legacy rule identity, and strictness at every seam.
    ///
    /// `serde_json` is the thing that will actually carry these, so it is the thing asked. Every
    /// literal here is written from `C5-interface.md` rather than from the types.
    #[test]
    fn the_classification_wire_shapes_are_exact_and_strict() {
        let mission = "99999999-9999-4999-8999-9999999c5000";
        let project = "22222222-2222-4222-8222-222222222222";
        let hex = "a".repeat(64);
        // 18_446_744_073_709_551_615 and 9_007_199_254_740_993 are both beyond `Number.MAX_SAFE_INTEGER`.
        for cursor in ["0", "9007199254740993", "18446744073709551615"] {
            let observation = serde_json::json!({
                "missionId": mission,
                "observedAtEventSeq": cursor,
                "publishedPolicy": null,
                "latest": null,
            });
            let decoded: crate::ClassificationObservation =
                serde_json::from_value(observation.clone())
                    .expect("a four-field observation decodes");
            assert_eq!(
                decoded.observed_at_event_seq, cursor,
                "C5T.WIRE.THE_CURSOR_SURVIVES_ABOVE_MAX_SAFE_INTEGER"
            );
            // Re-serialized by the NATIVE serializer, the cursor is still the same DIGITS, still a
            // JSON string, and never a number.
            let again = serde_json::to_value(&decoded).expect("it re-serializes");
            assert_eq!(
                again.pointer("/observedAtEventSeq"),
                Some(&serde_json::Value::from(cursor)),
                "C5T.WIRE.THE_CURSOR_IS_A_STRING_IN_BOTH_DIRECTIONS"
            );
            assert_eq!(again, observation, "C5T.WIRE.THE_OBSERVATION_ROUND_TRIPS");
        }

        // The twelve-field view, including an authentic legacy `policy_rule` basis and its rule id.
        let legacy = serde_json::json!({
            "missionId": mission,
            "classificationId": "66666666-6666-4666-8666-666666666666",
            "version": 3,
            "impact": "high",
            "basis": "policy_rule",
            "ruleId": "security.credential-path",
            "reason": "A legacy record that names its rule.",
            "policy": { "projectId": project, "policyRevision": 2, "charterRevision": 2 },
            "classifiedBy": "operator",
            "classifiedAtMs": 1_757_000_000_000_u64,
            "supersedes": { "kind": "record", "predecessorDigest": hex },
            "digest": {
                "algorithm": "sha256",
                "canonicalizer": "beacon.mission-impact.v1",
                "value": hex,
            },
        });
        let view: crate::ClassificationView =
            serde_json::from_value(legacy.clone()).expect("the twelve-field view decodes");
        assert_eq!(
            view.rule_id.as_deref(),
            Some("security.credential-path"),
            "C5T.WIRE.A_LEGACY_RULE_IDENTITY_CROSSES_UNCHANGED"
        );
        assert_eq!(
            view.basis, "policy_rule",
            "C5T.WIRE.A_LEGACY_BASIS_IS_NOT_RELABELLED"
        );
        assert_eq!(
            serde_json::to_value(&view).expect("it re-serializes"),
            legacy,
            "C5T.WIRE.THE_VIEW_ROUND_TRIPS"
        );

        // `ruleId` is a required KEY: absent and null are different facts, and only null is legal for
        // an Operator declaration.
        let mut absent = legacy.clone();
        absent
            .as_object_mut()
            .expect("an object")
            .remove("ruleId")
            .expect("the key was there");
        assert!(
            serde_json::from_value::<crate::ClassificationView>(absent).is_err(),
            "C5T.WIRE.AN_ABSENT_RULE_ID_IS_REFUSED"
        );
        let mut extra = legacy.clone();
        extra["unexpected"] = serde_json::Value::from(1);
        assert!(
            serde_json::from_value::<crate::ClassificationView>(extra).is_err(),
            "C5T.WIRE.AN_UNKNOWN_VIEW_FIELD_IS_REFUSED"
        );

        // The request seam: five keys, `expectedPolicyRevision` PRESENT and nullable, nothing else.
        let request = serde_json::json!({
            "missionId": mission,
            "impact": "ordinary",
            "reason": "No operator-visible surface changed.",
            "expectedPolicyRevision": null,
            "supersedes": { "kind": "none" },
        });
        assert!(
            serde_json::from_value::<crate::ClassificationIntentRequest>(request.clone()).is_ok(),
            "C5T.WIRE.THE_FIVE_KEY_REQUEST_IS_ACCEPTED"
        );
        let mut missing = request.clone();
        missing
            .as_object_mut()
            .expect("an object")
            .remove("expectedPolicyRevision");
        assert!(
            serde_json::from_value::<crate::ClassificationIntentRequest>(missing).is_err(),
            "C5T.WIRE.AN_ABSENT_EXPECTED_REVISION_IS_REFUSED"
        );
        for forbidden in ["basis", "ruleId", "version", "classifiedAtMs"] {
            let mut widened = request.clone();
            widened[forbidden] = serde_json::Value::from("x");
            assert!(
                serde_json::from_value::<crate::ClassificationIntentRequest>(widened).is_err(),
                "C5T.WIRE.THE_REQUEST_ADMITS_NO_DERIVED_FIELD: {forbidden}"
            );
        }

        // And the two commands' own envelopes carry the names the contract fixes.
        let classify = serde_json::to_value(LocalCommand::ClassifyMissionImpact {
            request: serde_json::from_value(request).expect("the request decodes"),
        })
        .expect("the command serializes");
        assert_eq!(
            classify
                .pointer("/name")
                .and_then(serde_json::Value::as_str),
            Some("classify_mission_impact"),
            "C5T.WIRE.THE_WRITE_COMMAND_NAME"
        );
        let observe = serde_json::to_value(LocalCommand::GetMissionClassification {
            mission_id: uuid::Uuid::nil(),
        })
        .expect("the command serializes");
        assert_eq!(
            observe.pointer("/name").and_then(serde_json::Value::as_str),
            Some("get_mission_classification"),
            "C5T.WIRE.THE_READ_COMMAND_NAME"
        );
        assert_eq!(
            observe
                .pointer("/mission_id")
                .and_then(serde_json::Value::as_str),
            Some("00000000-0000-0000-0000-000000000000"),
            "C5T.WIRE.THE_READ_ARGUMENT_NAME"
        );
    }

    /// The slow deadline still belongs to exactly one command, and the completion family does not
    /// take it. Source-derived, for the same reason as the response table.
    #[test]
    fn only_the_install_command_uses_the_slow_deadline() {
        let source = include_str!("local_transport.rs");
        let needle = concat!("CLIENT_SLOW", "_COMMAND_TIMEOUT");
        let call_sites: Vec<&str> = source
            .lines()
            .filter(|line| line.contains(needle))
            .filter(|line| {
                !line.trim_start().starts_with("//") && !line.trim_start().starts_with("///")
            })
            .collect();
        // One definition, one call site. Anything else means a second command took the slow budget.
        assert_eq!(
            call_sites.len(),
            2,
            "C4.DEADLINE.SLOW_BUDGET_HAS_ONE_CALLER: {call_sites:?}"
        );
        assert!(
            source
                .split(concat!("fn install_sample", "_project"))
                .nth(1)
                .expect("the install command is in this file")
                .split("\n    }")
                .next()
                .expect("the method closes")
                .contains(needle),
            "C4.DEADLINE.SLOW_BUDGET_BELONGS_TO_INSTALL"
        );
    }

    /// R42S2.TRANSPORT.MissionCompletionRead.Account — the wrapper must name the CHILD.
    ///
    /// The `MissionCompletionRead` root is expanded in the big case table with ONE sample, and that
    /// sample is an `Unavailable`, whose projection happens to equal the owner's own `name()`. So
    /// the `Account` arm -- the only one where the wrapper's line and the child's differ -- has
    /// never been reached at this boundary, and the caller line has been saying a bare `Account`
    /// while `expected_completion_read` (:3402-3405) says `Account.<child>`. Two statements about
    /// the same string, and nothing made them meet.
    ///
    /// Every expected line here is composed from the child's OWN case label in `account_rows()`,
    /// which is a hand-written literal in that table -- never from `MissionCompletionReadError::name`
    /// and never from the selector under test.
    #[test]
    fn r42s2_transport_mission_completion_read_names_its_account_child() {
        let rows = account_rows();
        assert_eq!(
            rows.len(),
            18,
            "R42S2.TRANSPORT.MissionCompletionRead.Account.CARDINALITY: every account child must \
             reach this wrapper, so a shrunken vocabulary cannot pass by not being tried"
        );

        for (child, account, markers) in rows {
            let value = LocalTransportError::MissionCompletionRead(
                crate::MissionCompletionReadError::Account(account),
            );
            let line = value.to_string();
            let expected = format!("Mission completion read failed: Account.{child}");

            assert_eq!(
                line, expected,
                "R42S2.TRANSPORT.MissionCompletionRead.Account.{child}.PROJECTION"
            );
            // The two test-side statements about this line must agree with each other as well.
            assert_eq!(
                line,
                format!(
                    "Mission completion read failed: {}",
                    expected_completion_read(match &value {
                        LocalTransportError::MissionCompletionRead(error) => error,
                        other => panic!("R42S2.TRANSPORT.MissionCompletionRead.{child}: {other:?}"),
                    })
                    .1
                ),
                "R42S2.TRANSPORT.MissionCompletionRead.Account.{child}.TABLE_AGREES"
            );

            for marker in markers {
                assert!(
                    !line.contains(marker),
                    "R42S2.TRANSPORT.MissionCompletionRead.Account.{child}.NO_NEEDLE: {line}"
                );
                assert!(
                    format!("{value:?}").contains(marker),
                    "R42S2.TRANSPORT.MissionCompletionRead.Account.{child}.DEBUG_RETAINS"
                );
            }
            assert!(
                !line.contains('\n') && !line.contains('\r'),
                "R42S2.TRANSPORT.MissionCompletionRead.Account.{child}.ONE_LINE: {line:?}"
            );
        }

        // The OTHER arm, pinned in the same bar: `Unavailable` carries no child on this line, and a
        // fix that started forwarding everything would have to break this to pass the loop above.
        let value = LocalTransportError::MissionCompletionRead(
            crate::MissionCompletionReadError::Unavailable(crate::CompletionUnavailable::Store(
                driver_error(NEEDLE_A),
            )),
        );
        let line = value.to_string();
        assert_eq!(
            line, "Mission completion read failed: Unavailable",
            "R42S2.TRANSPORT.MissionCompletionRead.Unavailable.PROJECTION"
        );
        assert!(
            !line.contains(NEEDLE_A),
            "R42S2.TRANSPORT.MissionCompletionRead.Unavailable.NO_NEEDLE: {line}"
        );
        assert!(
            format!("{value:?}").contains(NEEDLE_A),
            "R42S2.TRANSPORT.MissionCompletionRead.Unavailable.DEBUG_RETAINS"
        );
    }
}
