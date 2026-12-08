use std::fmt;

use rusqlite::{Connection, TransactionBehavior};
use uuid::Uuid;

use super::{
    CandidateEvaluationContext, CandidateEvaluationError, CandidateEvaluationService,
    CurrentEvaluatorGap, ProposedOutcomeFidelityRubric, ProvenCandidate,
};
use crate::artifact::ArtifactDigest;
use crate::candidate_evaluation_collector::{Citation, declared_entry_charge};
use crate::candidate_evaluation_packet::EntryKind;
use crate::mission_completion::COMPLETION_CANONICALIZER;
use crate::mission_completion_store::verified_completion_with_event_bytes;
use crate::mission_impact::verified_classification_with_event_within;
use crate::operator_account::OperatorAccountError;
use crate::outcome::{OutcomeManifestV1, ReferenceIdentity, SourceDigest};

const PREVIEW_CANONICALIZER: &str = "beacon.review_preview.v1";

/// Selected local evidence and prospective reviewers for the identified historical candidate.
/// Authority is missing, eligibility is unmeasured, and the full remote packet is withheld.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CandidateReviewPreview {
    pub mission_id: Uuid,
    pub manifest_id: Uuid,
    pub manifest_digest: SourceDigest,
    pub candidate_artifact_digest: ArtifactDigest,
    pub candidate_content_digest: ArtifactDigest,
    pub candidate_content_bytes: u64,
    pub author_resident_id: Uuid,
    pub prospective_reviewer_id: Option<Uuid>,
    pub reviewers: Vec<ReviewPreviewReviewer>,
    pub evidence: Vec<ReviewPreviewSource>,
    pub evidence_digest: SourceDigest,
    pub rubric: ProposedOutcomeFidelityRubric,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewPreviewReviewer {
    pub resident_id: Uuid,
    pub name: String,
    pub admitted_configuration_id: Uuid,
    pub current_configuration_id: Uuid,
    pub gaps: Vec<CurrentEvaluatorGap>,
}

/// An index entry for exact verified bytes. Other manifest citations are outside this preview.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewPreviewSource {
    pub kind: &'static str,
    pub record_identity: String,
    pub sha256: String,
    pub byte_count: u64,
}

#[derive(Debug)]
pub enum CandidateReviewPreviewError {
    Context(CandidateEvaluationError),
    MissionMismatch,
    SelfReview,
    ReviewerNotAdmitted,
    EvidenceUnavailable,
}

impl fmt::Display for CandidateReviewPreviewError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Context(error) => error.name(),
            Self::MissionMismatch => "MissionMismatch",
            Self::SelfReview => "SelfReview",
            Self::ReviewerNotAdmitted => "ReviewerNotAdmitted",
            Self::EvidenceUnavailable => "EvidenceUnavailable",
        })
    }
}

impl std::error::Error for CandidateReviewPreviewError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Context(error) => Some(error),
            _ => None,
        }
    }
}

impl From<CandidateEvaluationError> for CandidateReviewPreviewError {
    fn from(error: CandidateEvaluationError) -> Self {
        Self::Context(error)
    }
}

impl From<OperatorAccountError> for CandidateReviewPreviewError {
    fn from(error: OperatorAccountError) -> Self {
        CandidateEvaluationError::from(error).into()
    }
}

impl CandidateEvaluationService {
    /// Inspect selected local records for this exact candidate and Mission in one authenticated
    /// snapshot. The preview establishes no request authority or current reviewer eligibility.
    pub fn preview(
        &self,
        mission_id: Uuid,
        manifest_digest: &str,
        prospective_reviewer_id: Option<Uuid>,
    ) -> Result<Option<CandidateReviewPreview>, CandidateReviewPreviewError> {
        self.accounts.with_authenticated_store(|connection, _now| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Deferred)
                .map_err(CandidateEvaluationError::from)?;
            let Some(proven) = self.read_candidate(&transaction, manifest_digest)? else {
                return Ok(None);
            };
            if proven.mission.id != mission_id {
                return Err(CandidateReviewPreviewError::MissionMismatch);
            }
            let author = proven.artifact.payload().accountable_resident_id;
            if let Some(reviewer_id) = prospective_reviewer_id {
                if reviewer_id == author {
                    return Err(CandidateReviewPreviewError::SelfReview);
                }
                if !proven
                    .mission
                    .members
                    .iter()
                    .any(|member| member.resident_id == reviewer_id)
                {
                    return Err(CandidateReviewPreviewError::ReviewerNotAdmitted);
                }
            }
            let evidence = self.preview_sources(&transaction, &proven)?;
            let context = self.context_for_candidate(&transaction, proven)?;
            let preview =
                CandidateReviewPreview::from_context(context, prospective_reviewer_id, evidence)?;
            transaction
                .commit()
                .map_err(CandidateEvaluationError::from)?;
            Ok(Some(preview))
        })
    }

    fn preview_sources(
        &self,
        connection: &Connection,
        proven: &ProvenCandidate,
    ) -> Result<Vec<ReviewPreviewSource>, CandidateReviewPreviewError> {
        let manifest = &proven.manifest;
        let artifact = &proven.artifact;
        let artifact_record = artifact
            .payload()
            .canonical_bytes()
            .map_err(|_| CandidateReviewPreviewError::EvidenceUnavailable)?;
        // This list is the reviewable local subset, with other citations carried only by
        // the manifest hash. Nothing here builds or returns a remote review packet.
        Ok(vec![
            ReviewPreviewSource::verified(
                "candidate_artifact",
                &artifact.digest().value,
                &artifact_record,
            )?,
            ReviewPreviewSource::verified(
                "candidate_content",
                &artifact.payload().content_digest.value,
                artifact.content(),
            )?,
            self.preview_completion(connection, manifest.manifest())?,
            ReviewPreviewSource::verified(
                "manifest",
                &manifest.digest().value,
                manifest.canonical_bytes(),
            )?,
            ReviewPreviewSource::from_bytes(
                "mission",
                &proven.mission.id.to_string(),
                proven.mission_event.as_bytes(),
            ),
            self.preview_classification(connection, manifest.manifest())?,
        ])
    }

    fn preview_completion(
        &self,
        connection: &Connection,
        manifest: &OutcomeManifestV1,
    ) -> Result<ReviewPreviewSource, CandidateReviewPreviewError> {
        let reference = &manifest.completion;
        let citation = Citation::Record {
            kind: EntryKind::Completion,
            digest: reference.digest.value.clone(),
        };
        declared_entry_charge(connection, self.workspace_id, &citation)
            .map_err(|_| CandidateReviewPreviewError::EvidenceUnavailable)?;
        // The candidate proof already reconciled the completion with the manifest. This
        // stronger read also verifies the exact completion recording Event.
        let bytes = verified_completion_with_event_bytes(
            connection,
            self.workspace_id,
            &reference.digest.value,
        )
        .map_err(|_| CandidateReviewPreviewError::EvidenceUnavailable)?
        .ok_or(CandidateReviewPreviewError::EvidenceUnavailable)?;
        if reference.digest.canonicalizer != COMPLETION_CANONICALIZER {
            return Err(CandidateReviewPreviewError::EvidenceUnavailable);
        }
        ReviewPreviewSource::verified("completion", &reference.digest.value, &bytes)
    }

    fn preview_classification(
        &self,
        connection: &Connection,
        manifest: &OutcomeManifestV1,
    ) -> Result<ReviewPreviewSource, CandidateReviewPreviewError> {
        let reference = &manifest.policy_classification;
        let citation = Citation::Record {
            kind: EntryKind::Policy,
            digest: reference.digest.value.clone(),
        };
        declared_entry_charge(connection, self.workspace_id, &citation)
            .map_err(|_| CandidateReviewPreviewError::EvidenceUnavailable)?;
        let classification = verified_classification_with_event_within(
            connection,
            self.workspace_id,
            &reference.digest.value,
        )
        .map_err(|_| CandidateReviewPreviewError::EvidenceUnavailable)?
        .ok_or(CandidateReviewPreviewError::EvidenceUnavailable)?;
        let payload = classification.payload();
        if payload.mission_id != manifest.mission_id
            || reference.identity
                != Some(ReferenceIdentity {
                    object_id: payload.classification_id,
                    schema_version: payload.version,
                })
            || classification.digest().canonicalizer != reference.digest.canonicalizer
            || classification
                .recheck_copied_bit(manifest.policy_high_impact)
                .is_err()
        {
            return Err(CandidateReviewPreviewError::EvidenceUnavailable);
        }
        ReviewPreviewSource::verified(
            "policy",
            &reference.digest.value,
            classification.canonical_bytes(),
        )
    }
}

impl ReviewPreviewSource {
    fn from_bytes(kind: &'static str, identity: &str, bytes: &[u8]) -> Self {
        Self {
            kind,
            record_identity: identity.to_owned(),
            sha256: data_encoding::HEXLOWER.encode(&crate::proposal::sha256(bytes)),
            byte_count: bytes.len() as u64,
        }
    }

    fn verified(
        kind: &'static str,
        expected_sha256: &str,
        bytes: &[u8],
    ) -> Result<Self, CandidateReviewPreviewError> {
        let source = Self::from_bytes(kind, expected_sha256, bytes);
        if source.sha256 != expected_sha256 {
            return Err(CandidateReviewPreviewError::EvidenceUnavailable);
        }
        Ok(source)
    }
}

impl CandidateReviewPreview {
    fn from_context(
        mut context: CandidateEvaluationContext,
        prospective_reviewer_id: Option<Uuid>,
        evidence: Vec<ReviewPreviewSource>,
    ) -> Result<Self, CandidateReviewPreviewError> {
        context
            .current_evaluator_evidence
            .sort_by_key(|proof| proof.admitted.resident_id);
        let reviewers: Vec<_> = context
            .current_evaluator_evidence
            .iter()
            .map(|proof| {
                let role = proof.resident.role.as_str();
                let name = match &proof.resident.display_name {
                    Some(name) => format!("{role} · {name}"),
                    None => role.to_owned(),
                };
                ReviewPreviewReviewer {
                    resident_id: proof.admitted.resident_id,
                    name,
                    admitted_configuration_id: proof.admitted.configuration_id,
                    current_configuration_id: proof.current_configuration.id,
                    gaps: proof.gaps.clone(),
                }
            })
            .collect();
        let author_resident_id = context.candidate.payload().accountable_resident_id;
        let manifest_digest = context.manifest.digest().clone();
        let candidate_artifact_digest = context.candidate.digest().clone();
        let candidate_content_digest = context.candidate.payload().content_digest.clone();
        let candidate_content_bytes = context.candidate.content().len() as u64;
        let rubric = context.rubric;
        let reviewer_facts: Vec<_> = reviewers
            .iter()
            .zip(&context.current_evaluator_evidence)
            .map(|(reviewer, proof)| {
                (
                    reviewer.resident_id,
                    &reviewer.name,
                    reviewer.admitted_configuration_id,
                    reviewer.current_configuration_id,
                    proof.resident.latest_decision_id,
                    proof
                        .activation
                        .as_ref()
                        .map(|proof| (proof.configured.id, proof.latest_for_resource.id)),
                    reviewer
                        .gaps
                        .iter()
                        .map(|gap| gap.preview_token())
                        .collect::<Vec<_>>(),
                )
            })
            .collect();
        let source_facts: Vec<_> = evidence
            .iter()
            .map(|source| {
                (
                    source.kind,
                    &source.record_identity,
                    &source.sha256,
                    source.byte_count,
                )
            })
            .collect();
        // The versioned input is an ordered tuple containing only selected preview facts and
        // the verified immutable owner identities supporting the displayed reviewer facts.
        let bytes = serde_json::to_vec(&(
            PREVIEW_CANONICALIZER,
            context.mission_admission.workspace_id,
            context.mission_admission.id,
            context.manifest.manifest_id(),
            (
                &manifest_digest.algorithm,
                &manifest_digest.canonicalizer,
                &manifest_digest.value,
            ),
            (
                &candidate_artifact_digest,
                &candidate_content_digest,
                candidate_content_bytes,
            ),
            author_resident_id,
            prospective_reviewer_id,
            reviewer_facts,
            source_facts,
            (
                rubric.id(),
                rubric.version(),
                &rubric.digest().algorithm,
                &rubric.digest().canonicalizer,
                &rubric.digest().value,
            ),
            ("missing", "not_measured", "withheld"),
        ))
        .map_err(|_| CandidateReviewPreviewError::EvidenceUnavailable)?;
        let evidence_digest = SourceDigest {
            algorithm: "sha256".to_owned(),
            canonicalizer: PREVIEW_CANONICALIZER.to_owned(),
            value: data_encoding::HEXLOWER.encode(&crate::proposal::sha256(&bytes)),
        };
        Ok(Self {
            mission_id: context.mission_admission.id,
            manifest_id: context.manifest.manifest_id(),
            manifest_digest,
            candidate_artifact_digest,
            candidate_content_digest,
            candidate_content_bytes,
            author_resident_id,
            prospective_reviewer_id,
            reviewers,
            evidence,
            evidence_digest,
            rubric,
        })
    }
}

impl CurrentEvaluatorGap {
    fn preview_token(self) -> &'static str {
        match self {
            Self::ResidentNotActive => "resident_not_active",
            Self::ConfigurationCleared => "configuration_cleared",
            Self::ConfigurationChanged => "configuration_changed",
            Self::MissingArtifactEvaluate => "missing_artifact_evaluate",
            Self::ActivationSuperseded => "activation_superseded",
            Self::ActivationInactive => "activation_inactive",
        }
    }
}
