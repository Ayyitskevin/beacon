//! Authenticated S3 request surface. The default build has no request authority.

use std::fmt;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::candidate_evaluation::CandidateEvaluationService;
use crate::candidate_evaluation_result::Judgment;
use crate::operator_account::OperatorAccountError;
use crate::outcome::SourceDigest;

#[cfg(feature = "synthetic-evaluation-trial")]
mod packet;
#[cfg(feature = "synthetic-evaluation-trial")]
mod response;
#[cfg(feature = "synthetic-evaluation-trial")]
mod trial;

#[cfg(feature = "synthetic-evaluation-trial")]
pub(crate) use trial::{
    EvaluationLossView, SyntheticReviewStore, SyntheticTaskPermit, reconcile_lost_within,
    verify_store_after_recovery, verify_store_within,
};
#[cfg(not(feature = "synthetic-evaluation-trial"))]
pub(crate) enum SyntheticReviewStore {}

/// Start the separately compiled disposable supervisor. It is absent from the ordinary executable.
#[cfg(all(feature = "synthetic-evaluation-trial", unix))]
pub fn serve_synthetic_review_trial() -> Result<(), Box<dyn std::error::Error>> {
    trial::serve()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EvaluationAttemptState {
    Requesting,
    ResponseRetained,
    ResponseInvalid,
    Interrupted,
    Unconfirmed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvaluationAttempt {
    pub attempt_id: Uuid,
    pub mission_id: Uuid,
    pub manifest_digest: SourceDigest,
    pub state: EvaluationAttemptState,
    pub accepted_unclosed: bool,
    pub evaluator_resident_id: Uuid,
    pub evaluator_configuration_id: Uuid,
    pub requested_at_ms: u64,
    pub packet_digest: SourceDigest,
    pub response_digest: Option<SourceDigest>,
    pub parser_profile: Option<String>,
    pub invalid_cause: Option<String>,
    pub judgment: Option<Judgment>,
    pub evaluation_digest: Option<SourceDigest>,
}

/// Fixture-only linkage of a separately granted successor to its accepted predecessor.
#[cfg(feature = "synthetic-evaluation-trial")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvaluationSuccessor {
    pub request_key: String,
    pub predecessor_attempt_id: Uuid,
    pub predecessor_request_key: String,
    pub predecessor_acceptance_digest: String,
    /// Key-tuple fields that differ from the predecessor, in a fixed order.
    pub changed: Vec<String>,
}

#[derive(Debug)]
pub enum EvaluationRequestError {
    Account(OperatorAccountError),
    PolicyUnresolved,
    CandidateNotFound,
    SelfReview,
    ReviewerNotAdmitted,
    KeyConflict,
    Paused,
    ConcurrencyReached,
    UnresolvedAttempt,
    AttemptNotFound,
    EvidenceUnavailable,
    #[cfg(feature = "synthetic-evaluation-trial")]
    TrialLeaseExpired,
}

impl fmt::Display for EvaluationRequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Account(_) => "Account",
            Self::PolicyUnresolved => "PolicyUnresolved",
            Self::CandidateNotFound => "CandidateNotFound",
            Self::SelfReview => "SelfReview",
            Self::ReviewerNotAdmitted => "ReviewerNotAdmitted",
            Self::KeyConflict => "KeyConflict",
            Self::Paused => "Paused",
            Self::ConcurrencyReached => "ConcurrencyReached",
            Self::UnresolvedAttempt => "UnresolvedAttempt",
            Self::AttemptNotFound => "AttemptNotFound",
            Self::EvidenceUnavailable => "EvidenceUnavailable",
            #[cfg(feature = "synthetic-evaluation-trial")]
            Self::TrialLeaseExpired => "TrialLeaseExpired",
        })
    }
}

impl std::error::Error for EvaluationRequestError {}

impl From<OperatorAccountError> for EvaluationRequestError {
    fn from(error: OperatorAccountError) -> Self {
        Self::Account(error)
    }
}

impl From<rusqlite::Error> for EvaluationRequestError {
    fn from(_: rusqlite::Error) -> Self {
        Self::EvidenceUnavailable
    }
}

impl CandidateEvaluationService {
    #[cfg(feature = "synthetic-evaluation-trial")]
    pub(crate) fn inspect_evaluation_loss(
        &self,
        store: Option<&SyntheticReviewStore>,
        attempt_id: Uuid,
    ) -> Result<EvaluationLossView, EvaluationRequestError> {
        if let Some(store) = store {
            return trial::inspect_loss(self, store, attempt_id);
        }
        self.accounts
            .with_authenticated_store(|_, _| Err(EvaluationRequestError::PolicyUnresolved))
    }

    #[cfg(feature = "synthetic-evaluation-trial")]
    pub(crate) fn close_evaluation_loss(
        &self,
        store: Option<&SyntheticReviewStore>,
        attempt_id: Uuid,
        loss_digest: &str,
        reason: &str,
        confirmed: bool,
    ) -> Result<EvaluationLossView, EvaluationRequestError> {
        if let Some(store) = store {
            return trial::close_loss(self, store, attempt_id, loss_digest, reason, confirmed);
        }
        self.accounts
            .with_authenticated_store(|_, _| Err(EvaluationRequestError::PolicyUnresolved))
    }

    pub(crate) fn prepare_evaluation_request(
        &self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        store: Option<&SyntheticReviewStore>,
    ) -> Result<String, EvaluationRequestError> {
        #[cfg(feature = "synthetic-evaluation-trial")]
        if let Some(store) = store {
            return trial::prepare(
                self,
                store,
                manifest_digest,
                evaluator_resident_id,
                evaluator_configuration_id,
            );
        }
        let _ = (
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
            store,
        );
        self.accounts
            .with_authenticated_store(|_, _| Err(EvaluationRequestError::PolicyUnresolved))
    }

    pub(crate) fn request_evaluation(
        &self,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        request_key: &str,
        store: Option<&SyntheticReviewStore>,
    ) -> Result<EvaluationAttempt, EvaluationRequestError> {
        #[cfg(feature = "synthetic-evaluation-trial")]
        if let Some(store) = store {
            return trial::request(
                self,
                store,
                manifest_digest,
                evaluator_resident_id,
                evaluator_configuration_id,
                request_key,
            );
        }
        let _ = (
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key,
            store,
        );
        self.accounts
            .with_authenticated_store(|_, _| Err(EvaluationRequestError::PolicyUnresolved))
    }

    /// Fixture only: derive and check a successor tuple's key against its accepted predecessor.
    #[cfg(feature = "synthetic-evaluation-trial")]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn prepare_successor_evaluation_request(
        &self,
        predecessor_attempt_id: Uuid,
        predecessor_acceptance_digest: &str,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        store: Option<&SyntheticReviewStore>,
    ) -> Result<EvaluationSuccessor, EvaluationRequestError> {
        let Some(store) = store else {
            return self
                .accounts
                .with_authenticated_store(|_, _| Err(EvaluationRequestError::PolicyUnresolved));
        };
        trial::successor_prepare(
            self,
            store,
            predecessor_attempt_id,
            predecessor_acceptance_digest,
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
        )
    }

    /// Fixture only: admit one separately granted successor after explicit duplicate-risk consent.
    #[cfg(feature = "synthetic-evaluation-trial")]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn request_successor_evaluation(
        &self,
        predecessor_attempt_id: Uuid,
        predecessor_acceptance_digest: &str,
        manifest_digest: &str,
        evaluator_resident_id: Uuid,
        evaluator_configuration_id: Uuid,
        request_key: &str,
        duplicate_risk_confirmed: bool,
        store: Option<&SyntheticReviewStore>,
    ) -> Result<(EvaluationAttempt, EvaluationSuccessor), EvaluationRequestError> {
        let Some(store) = store else {
            return self
                .accounts
                .with_authenticated_store(|_, _| Err(EvaluationRequestError::PolicyUnresolved));
        };
        trial::successor_request(
            self,
            store,
            predecessor_attempt_id,
            predecessor_acceptance_digest,
            manifest_digest,
            evaluator_resident_id,
            evaluator_configuration_id,
            request_key,
            duplicate_risk_confirmed,
        )
    }

    pub(crate) fn read_evaluation_attempt(
        &self,
        attempt_id: Uuid,
        store: Option<&SyntheticReviewStore>,
    ) -> Result<EvaluationAttempt, EvaluationRequestError> {
        #[cfg(feature = "synthetic-evaluation-trial")]
        if let Some(store) = store {
            return trial::read(self, store, attempt_id);
        }
        let _ = (attempt_id, store);
        self.accounts
            .with_authenticated_store(|_, _| Err(EvaluationRequestError::AttemptNotFound))
    }

    pub(crate) fn list_evaluation_attempts(
        &self,
        manifest_digest: &str,
        store: Option<&SyntheticReviewStore>,
    ) -> Result<Vec<EvaluationAttempt>, EvaluationRequestError> {
        #[cfg(feature = "synthetic-evaluation-trial")]
        if let Some(store) = store {
            return trial::list(self, store, manifest_digest);
        }
        let _ = (manifest_digest, store);
        self.accounts
            .with_authenticated_store(|_, _| Ok(Vec::new()))
    }
}
