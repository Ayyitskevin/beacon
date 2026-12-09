//! Packet assembly and the in-process peer for the isolated synthetic review trial.
//!
//! Only the authenticated request owner can bind a disposable grant to this input. The peer
//! accepts bytes through a private call, has no endpoint, and executes no process or network I/O.

use std::fs::File;
use std::io::{self, Write};

use data_encoding::{BASE64, HEXLOWER};
use rusqlite::Transaction;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::artifact::{ArtifactContext, ArtifactV1};
use crate::candidate_evaluation::CandidateEvaluationContext;
use crate::candidate_evaluation_collector::{Citation, collect_within};
use crate::candidate_evaluation_packet::{
    ActivationFacts, EntryBody, EntryKind, EvidenceEntry, FidelityPacketRefusal, HeaderFacts,
    PacketCap, PacketInputs, RecipeFacts, RubricFacts, SubjectFacts, VerifiedEvaluationPacket,
    WireDigest, decode_packet,
};
use crate::candidate_evaluation_result::{CRITERION_IDS, PROFILE};
use crate::evaluation::Evaluator;
use crate::local_model_activation::ProviderFeature;
use crate::mission_completion::MissionCompletionV1;
use crate::mission_completion_store::declared_conditions_digest;
use crate::mission_impact::MissionImpactClassificationV1;
use crate::outcome::{OutcomeManifestV1, ReferenceIdentity, SourceKind, SourceRef};
use crate::proposal::sha256;

const REQUEST_LIMIT: usize = 1024 * 1024;
const REQUEST_PROFILE: &str = "beacon.synthetic-evaluation-trial.request.v1";

/// Exact installed grant scope. This type permits the selected document, frozen manifest, selected
/// evaluator, draft rubric, and only Mission, Completion and impact-classification owner records.
pub(super) struct TrialPacketScope {
    pub workspace_id: Uuid,
    pub mission_id: Uuid,
    pub manifest_sha256: [u8; 32],
    pub artifact_sha256: [u8; 32],
    pub evaluator: Evaluator,
    pub activation_id: Uuid,
    pub rubric_sha256: [u8; 32],
    pub cap: PacketCap,
}

pub(super) fn freeze(
    transaction: &Transaction<'_>,
    context: &CandidateEvaluationContext,
    scope: &TrialPacketScope,
) -> Result<VerifiedEvaluationPacket, FidelityPacketRefusal> {
    use FidelityPacketRefusal::ScopeMismatch;

    let manifest = context.manifest();
    let artifact = context.candidate();
    let mission = context.mission_admission();
    let rubric = context.rubric();
    let selected = context
        .current_evaluator_evidence()
        .iter()
        .find(|evidence| *evidence.admitted() == scope.evaluator)
        .ok_or(ScopeMismatch)?;
    let configuration = selected.current_configuration();
    let binding = configuration.binding.as_ref().ok_or(ScopeMismatch)?;
    let activation = selected.activation().ok_or(ScopeMismatch)?;
    let latest = activation.latest_for_resource();
    let manifest_digest = wire_digest(
        &manifest.digest().algorithm,
        &manifest.digest().canonicalizer,
        &manifest.digest().value,
    )?;
    let candidate_digest = wire_digest(
        &artifact.digest().algorithm,
        &artifact.digest().canonicalizer,
        &artifact.digest().value,
    )?;
    let rubric_digest = wire_digest(
        &rubric.digest().algorithm,
        &rubric.digest().canonicalizer,
        &rubric.digest().value,
    )?;
    if mission.workspace_id != scope.workspace_id
        || mission.id != scope.mission_id
        || manifest_digest.value != scope.manifest_sha256
        || candidate_digest.value != scope.artifact_sha256
        || rubric_digest.value != scope.rubric_sha256
        || rubric_digest.canonicalizer != crate::candidate_evaluation_packet::RAW_CANONICALIZER
        || configuration.id != scope.evaluator.configuration_id
        || binding.activation_id != scope.activation_id
        || activation.configured().id != scope.activation_id
        || latest.id != scope.activation_id
        || !latest
            .approved_features
            .contains(&ProviderFeature::Completion)
        || !selected.gaps().is_empty()
    {
        return Err(ScopeMismatch);
    }

    let content = &artifact.payload().content_digest;
    let inputs = PacketInputs {
        header: HeaderFacts {
            workspace_id: mission.workspace_id,
            manifest_digest: manifest_digest.value,
            candidate_record_digest: candidate_digest.value,
            rubric_id: rubric.id().to_owned(),
            rubric_version: rubric.version(),
            rubric_digest: rubric_digest.value,
            admitted: *selected.admitted(),
            current_lifecycle: selected.resident().lifecycle,
            current_configuration_id: configuration.id,
            current_configuration_state: configuration.state,
            capabilities: binding.capabilities.clone(),
            activation: Some(ActivationFacts {
                configured_activation_id: activation.configured().id,
                latest_activation_id: latest.id,
                latest_state: latest.state,
            }),
            gaps: Vec::new(),
        },
        subject: SubjectFacts {
            record_digest: candidate_digest,
            record_bytes: artifact
                .payload()
                .canonical_bytes()
                .map_err(|_| ScopeMismatch)?,
            content_digest: wire_digest(
                &content.algorithm,
                &content.canonicalizer,
                &content.value,
            )?,
            content_bytes: artifact.content().to_vec(),
            creation_event_seq: artifact.creation_event_seq(),
        },
        recipe: RecipeFacts {
            manifest_bytes: manifest.canonical_bytes().to_vec(),
            manifest_digest,
            renderer_version: manifest.manifest().renderer_version.clone(),
        },
        evidence: Vec::new(),
        rubric: RubricFacts {
            bytes: rubric.bytes().to_vec(),
            criterion_ids: CRITERION_IDS.map(str::to_owned).to_vec(),
        },
    };
    let manifest = manifest.manifest();
    let citations = [
        Citation::Mission(mission.id),
        Citation::Record {
            kind: EntryKind::Completion,
            digest: manifest.completion.digest.value.clone(),
        },
        Citation::Record {
            kind: EntryKind::Policy,
            digest: manifest.policy_classification.digest.value.clone(),
        },
    ];
    let packet = collect_within(
        transaction,
        scope.workspace_id,
        inputs,
        &citations,
        scope.cap,
    )?;
    // The collector verifies each record through its owner. Compare the exact bytes to the
    // manifest's composite citations before retaining them. The peer runs the same format check.
    let decoded = decode_packet(packet.bytes())?;
    validate_packet(decoded.inputs())?;
    Ok(packet)
}

fn wire_digest(
    algorithm: &str,
    canonicalizer: &str,
    hex: &str,
) -> Result<WireDigest, FidelityPacketRefusal> {
    use FidelityPacketRefusal::ScopeMismatch;
    let mut value = [0; 32];
    if algorithm != "sha256"
        || HEXLOWER.decode_len(hex.len()).ok() != Some(value.len())
        || HEXLOWER.decode_mut(hex.as_bytes(), &mut value).is_err()
    {
        return Err(ScopeMismatch);
    }
    Ok(WireDigest {
        canonicalizer: canonicalizer.to_owned(),
        value,
    })
}

/// Verify the trial allowlist and that each local byte body is the one held by its citation.
/// This does not verify permission or reconstruct owner proofs on replay.
fn validate_packet(inputs: &PacketInputs) -> Result<(), FidelityPacketRefusal> {
    use FidelityPacketRefusal::ScopeMismatch;
    let PacketInputs {
        header,
        subject,
        recipe,
        evidence,
        rubric,
    } = inputs;
    if sha256(&recipe.manifest_bytes) != header.manifest_digest
        || recipe.manifest_digest.value != header.manifest_digest
        || sha256(&subject.record_bytes) != header.candidate_record_digest
        || subject.record_digest.value != header.candidate_record_digest
        || sha256(&subject.content_bytes) != subject.content_digest.value
        || sha256(&rubric.bytes) != header.rubric_digest
    {
        return Err(ScopeMismatch);
    }
    let manifest = OutcomeManifestV1::from_canonical_bytes(&recipe.manifest_bytes)
        .map_err(|_| ScopeMismatch)?;
    let [mission, completion, classification] = evidence.as_slice() else {
        return Err(ScopeMismatch);
    };
    let EntryBody::Mission {
        mission_id,
        project_id,
        success_conditions,
        ..
    } = &mission.body
    else {
        return Err(ScopeMismatch);
    };
    if mission.kind != EntryKind::Mission
        || manifest.workspace_id != header.workspace_id
        || manifest.mission_id != *mission_id
        || manifest.accountable_resident_id == header.admitted.resident_id
    {
        return Err(ScopeMismatch);
    }
    let artifact =
        ArtifactV1::from_canonical_bytes(&subject.record_bytes).map_err(|_| ScopeMismatch)?;
    if artifact.workspace_id != header.workspace_id
        || artifact.context
            != (ArtifactContext::Mission {
                project_id: *project_id,
                mission_id: *mission_id,
            })
        || artifact.accountable_resident_id != manifest.accountable_resident_id
        || artifact.content_bytes != subject.content_bytes.len() as u64
        || wire_digest(
            &artifact.content_digest.algorithm,
            &artifact.content_digest.canonicalizer,
            &artifact.content_digest.value,
        )? != subject.content_digest
    {
        return Err(ScopeMismatch);
    }
    let (completion_ref, completion_bytes) = match_citation(
        completion,
        EntryKind::Completion,
        SourceKind::Completion,
        &manifest.completion,
        header.workspace_id,
    )?;
    let completion =
        MissionCompletionV1::from_canonical_bytes(completion_bytes).map_err(|_| ScopeMismatch)?;
    let (policy_ref, policy_bytes) = match_citation(
        classification,
        EntryKind::Policy,
        SourceKind::Policy,
        &manifest.policy_classification,
        header.workspace_id,
    )?;
    let policy = MissionImpactClassificationV1::from_canonical_bytes(policy_bytes)
        .map_err(|_| ScopeMismatch)?;
    if completion.completion_id != completion_ref.object_id
        || completion_ref.schema_version != 1
        || completion.workspace_id != header.workspace_id
        || completion.mission_id != *mission_id
        || completion.project_id != *project_id
        || completion.accountable_resident_id != manifest.accountable_resident_id
        || completion.accountable_resident_configuration_id != artifact.accountable_configuration_id
        || completion.boundary_event_seq != manifest.boundary_event_seq
        || completion.completed_at_ms != manifest.completion_recorded_at_ms
        || completion.declared_conditions_sha256 != declared_conditions_digest(success_conditions)
        || policy.classification_id != policy_ref.object_id
        || policy.version != policy_ref.schema_version
        || policy.workspace_id != header.workspace_id
        || policy.mission_id != *mission_id
        || policy.policy.project_id != *project_id
        || policy.appendix_is_mandatory() != manifest.policy_high_impact
    {
        return Err(ScopeMismatch);
    }
    Ok(())
}

fn match_citation<'a>(
    entry: &'a EvidenceEntry,
    kind: EntryKind,
    source_kind: SourceKind,
    citation: &SourceRef,
    workspace: Uuid,
) -> Result<(ReferenceIdentity, &'a [u8]), FidelityPacketRefusal> {
    use FidelityPacketRefusal::ScopeMismatch;
    let EntryBody::Record { digest, bytes } = &entry.body else {
        return Err(ScopeMismatch);
    };
    let cited = wire_digest(
        &citation.digest.algorithm,
        &citation.digest.canonicalizer,
        &citation.digest.value,
    )?;
    if entry.kind != kind
        || citation.kind != source_kind
        || workspace != citation.workspace_id
        || *digest != cited
        || digest.value != sha256(bytes)
    {
        return Err(ScopeMismatch);
    }
    Ok((citation.identity.ok_or(ScopeMismatch)?, bytes))
}

/// The exact bytes made once inside admission and retained in the C2 invocation row.
pub(super) struct ScriptedRequest {
    pub prompt: Vec<u8>,
    pub bytes: Vec<u8>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct WireRequest {
    profile: String,
    packet: String,
}

#[derive(Debug)]
pub(super) enum ScriptedPeerError {
    InvalidRequest,
    Evidence,
    Json(serde_json::Error),
    Receipt(io::Error),
}

impl std::fmt::Display for ScriptedPeerError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::InvalidRequest => "invalid synthetic request",
            Self::Evidence => "invalid synthetic packet evidence",
            Self::Json(_) => "synthetic JSON failure",
            Self::Receipt(_) => "synthetic peer receipt failure",
        })
    }
}

impl std::error::Error for ScriptedPeerError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Json(error) => Some(error),
            Self::Receipt(error) => Some(error),
            _ => None,
        }
    }
}

pub(super) fn prepare_scripted_request(
    packet: &VerifiedEvaluationPacket,
) -> Result<ScriptedRequest, ScriptedPeerError> {
    let prompt = packet.bytes();
    if prompt.len() > REQUEST_LIMIT * 3 / 4 {
        return Err(ScriptedPeerError::InvalidRequest);
    }
    let bytes = serde_json::to_vec(&WireRequest {
        profile: REQUEST_PROFILE.to_owned(),
        packet: BASE64.encode(prompt),
    })
    .map_err(ScriptedPeerError::Json)?;
    if bytes.len() > REQUEST_LIMIT {
        return Err(ScriptedPeerError::InvalidRequest);
    }
    Ok(ScriptedRequest {
        prompt: prompt.to_vec(),
        bytes,
    })
}

/// A real receipt of bytes consumed by the private peer. Append only, so a duplicate delivery in
/// the owner is independently visible. Any receipt write/sync failure leaves the owner uncertain.
pub(super) fn execute_scripted_peer(
    receipt: &mut File,
    attempt: Uuid,
    request: &[u8],
) -> Result<Vec<u8>, ScriptedPeerError> {
    use serde_json::json;

    if request.len() > REQUEST_LIMIT {
        return Err(ScriptedPeerError::InvalidRequest);
    }
    let decoded_request: WireRequest =
        serde_json::from_slice(request).map_err(ScriptedPeerError::Json)?;
    if decoded_request.profile != REQUEST_PROFILE {
        return Err(ScriptedPeerError::InvalidRequest);
    }
    let bytes = BASE64
        .decode(decoded_request.packet.as_bytes())
        .map_err(|_| ScriptedPeerError::InvalidRequest)?;
    let packet = decode_packet(&bytes).map_err(|_| ScriptedPeerError::Evidence)?;
    validate_packet(packet.inputs()).map_err(|_| ScriptedPeerError::Evidence)?;
    let request_sha256 = HEXLOWER.encode(&sha256(request));
    let packet_sha256 = HEXLOWER.encode(&sha256(&bytes));
    let rubric_sha256 = HEXLOWER.encode(&packet.inputs().header.rubric_digest);
    let judgment = json!({
        "profile": PROFILE,
        "packet_sha256": packet_sha256,
        "rubric_sha256": rubric_sha256,
        "criteria": CRITERION_IDS.map(|id| json!({"id": id, "verdict": "uncertain"})),
        "overall_verdict": "uncertain",
        "findings": [],
        "conflicts": {"state": "none"},
        "rationale": "Scripted synthetic response. No reviewer or model assessed this candidate."
    });
    let reply = serde_json::to_vec(&json!({
        "message": {"content": judgment.to_string()},
        "done_reason": "stop",
        "prompt_eval_count": 0,
        "eval_count": 0
    }))
    .map_err(ScriptedPeerError::Json)?;
    let mut record = serde_json::to_vec(&json!({
        "attemptId": attempt,
        "requestSha256": request_sha256,
        "requestBytes": request.len(),
        "packetSha256": packet_sha256,
        "packetBytes": bytes.len(),
        "responseSha256": HEXLOWER.encode(&sha256(&reply)),
        "responseBytes": reply.len()
    }))
    .map_err(ScriptedPeerError::Json)?;
    record.push(b'\n');
    receipt
        .write_all(&record)
        .and_then(|()| receipt.sync_all())
        .map_err(ScriptedPeerError::Receipt)?;
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifact::ArtifactKind;
    use crate::candidate_evaluation_adapter::reply::{NoteEvidence, extract_judgment};
    use crate::candidate_evaluation_packet::encode_packet;
    use crate::candidate_evaluation_result::{ResultOutcome, TerminalObservation, classify};
    use crate::local_model_activation::LocalModelActivationState;
    use crate::mission_completion::{
        COMPLETION_CANONICALIZER, CompletionActor, CompletionDisposition, CompletionSupersedes,
        ConditionOutcome, ConditionResultRecord, SpendReference,
    };
    use crate::mission_impact::{
        ClassificationActor, ClassificationBasis, ClassificationSupersedes, ImpactLevel,
        PolicyRevisionRef,
    };
    use crate::outcome::{
        AppendixRequest, ConditionResult, OutcomeState, SourceDigest, SuccessCondition,
    };
    use crate::resident_configuration::{BeaconCapability, ResidentConfigurationState};
    use crate::resident_lifecycle::ResidentLifecycle;

    fn fixture_inputs() -> PacketInputs {
        let workspace = Uuid::from_u128(1);
        let project = Uuid::from_u128(2);
        let mission = Uuid::from_u128(3);
        let author = Uuid::from_u128(4);
        let author_configuration = Uuid::from_u128(5);
        let completion_id = Uuid::from_u128(6);
        let policy_id = Uuid::from_u128(7);
        let evaluator = Evaluator {
            resident_id: Uuid::from_u128(8),
            configuration_id: Uuid::from_u128(9),
        };
        let conditions = vec!["A bounded trial outcome".to_owned()];
        let completion = MissionCompletionV1 {
            workspace_id: workspace,
            project_id: project,
            mission_id: mission,
            completion_id,
            actor: CompletionActor::Operator,
            accountable_resident_id: author,
            accountable_resident_configuration_id: author_configuration,
            boundary_event_seq: 20,
            disposition: CompletionDisposition::Concluded,
            declared_conditions_sha256: declared_conditions_digest(&conditions),
            condition_results: vec![ConditionResultRecord {
                ordinal: 0,
                outcome: ConditionOutcome::NotAssessed,
                support: Vec::new(),
                note: None,
            }],
            delivered_artifacts: Vec::new(),
            unfinished_work: Vec::new(),
            uncertainty: Vec::new(),
            spend: SpendReference::NotMeasured("No synthetic spend measurement.".to_owned()),
            supersedes: CompletionSupersedes::None,
            summary: "Prepared a synthetic candidate.".to_owned(),
            completed_at_ms: 23,
        };
        let classification = MissionImpactClassificationV1 {
            workspace_id: workspace,
            mission_id: mission,
            classification_id: policy_id,
            version: 1,
            impact: ImpactLevel::Ordinary,
            basis: ClassificationBasis::OperatorDeclared,
            policy: PolicyRevisionRef {
                project_id: project,
                policy_revision: 1,
                charter_revision: 1,
            },
            rule_id: None,
            reason: "The exercise is synthetic.".to_owned(),
            classified_by: ClassificationActor::Operator,
            classified_at_ms: 19,
            supersedes: ClassificationSupersedes::None,
        };
        let completion_bytes = completion.canonical_bytes().unwrap();
        let classification_bytes = classification.canonical_bytes().unwrap();
        let wire = |canonicalizer: &str, bytes: &[u8]| WireDigest {
            canonicalizer: canonicalizer.to_owned(),
            value: sha256(bytes),
        };
        let completion_digest = wire(COMPLETION_CANONICALIZER, &completion_bytes);
        let classification_digest =
            wire(crate::mission_impact::CANONICALIZER, &classification_bytes);
        let reference = |kind, object_id, digest: &WireDigest| SourceRef {
            workspace_id: workspace,
            kind,
            identity: Some(ReferenceIdentity {
                object_id,
                schema_version: 1,
            }),
            digest: SourceDigest {
                algorithm: "sha256".to_owned(),
                canonicalizer: digest.canonicalizer.clone(),
                value: HEXLOWER.encode(&digest.value),
            },
            pinned_revision: OutcomeState::Absent("No source revision.".to_owned()),
        };
        let manifest = OutcomeManifestV1 {
            workspace_id: workspace,
            mission_id: mission,
            completion: reference(SourceKind::Completion, completion_id, &completion_digest),
            policy_classification: reference(SourceKind::Policy, policy_id, &classification_digest),
            boundary_event_seq: completion.boundary_event_seq,
            completion_recorded_at_ms: completion.completed_at_ms,
            accountable_resident_id: author,
            policy_high_impact: false,
            appendix_request: AppendixRequest::PolicyDefault,
            canonicalizer_version: crate::outcome::CANONICALIZER.to_owned(),
            renderer_version: crate::outcome::RENDERER_V1.to_owned(),
            success_conditions: vec![SuccessCondition {
                ordinal: 0,
                condition_id: "one".to_owned(),
                outcome: OutcomeState::<ConditionResult>::NotEvaluated("Synthetic.".to_owned()),
                citations: OutcomeState::Verified(Vec::new()),
            }],
            delivered_artifacts: OutcomeState::Verified(Vec::new()),
            proposal_refs: OutcomeState::Verified(Vec::new()),
            ruling_refs: OutcomeState::Verified(Vec::new()),
            evaluation_refs: OutcomeState::Verified(Vec::new()),
            receipt_refs: OutcomeState::Verified(Vec::new()),
            spend_ref: OutcomeState::NotEvaluated("Synthetic.".to_owned()),
            unfinished_work: OutcomeState::Verified(Vec::new()),
            uncertainty: OutcomeState::Verified(Vec::new()),
        };
        let manifest_bytes = manifest.canonical_bytes().unwrap();
        let manifest_digest = wire(crate::outcome::CANONICALIZER, &manifest_bytes);
        let content_bytes = b"One synthetic candidate".to_vec();
        let content_digest = wire(
            crate::candidate_evaluation_packet::RAW_CANONICALIZER,
            &content_bytes,
        );
        let artifact = ArtifactV1 {
            workspace_id: workspace,
            kind: ArtifactKind::OutcomeDocument,
            media_type: "text/markdown; charset=utf-8".to_owned(),
            content_digest: crate::artifact::ArtifactDigest {
                algorithm: "sha256".to_owned(),
                canonicalizer: content_digest.canonicalizer.clone(),
                value: HEXLOWER.encode(&content_digest.value),
            },
            content_bytes: content_bytes.len() as u64,
            accountable_resident_id: author,
            accountable_configuration_id: author_configuration,
            context: ArtifactContext::Mission {
                project_id: project,
                mission_id: mission,
            },
            supersedes: None,
            recorded_at_ms: 25,
        };
        let record_bytes = artifact.canonical_bytes().unwrap();
        let record_digest = wire(crate::artifact::CANONICALIZER, &record_bytes);
        let rubric = include_bytes!("../../resources/evaluation/outcome-fidelity-v1.txt").to_vec();
        PacketInputs {
            header: HeaderFacts {
                workspace_id: workspace,
                manifest_digest: manifest_digest.value,
                candidate_record_digest: record_digest.value,
                rubric_id: "outcome-fidelity-draft".to_owned(),
                rubric_version: 1,
                rubric_digest: sha256(&rubric),
                admitted: evaluator,
                current_lifecycle: ResidentLifecycle::Active,
                current_configuration_id: evaluator.configuration_id,
                current_configuration_state: ResidentConfigurationState::Configured,
                capabilities: vec![BeaconCapability::ArtifactEvaluate],
                activation: Some(ActivationFacts {
                    configured_activation_id: Uuid::from_u128(10),
                    latest_activation_id: Uuid::from_u128(10),
                    latest_state: LocalModelActivationState::Active,
                }),
                gaps: Vec::new(),
            },
            subject: SubjectFacts {
                record_digest,
                record_bytes,
                content_digest,
                content_bytes,
                creation_event_seq: 26,
            },
            recipe: RecipeFacts {
                manifest_bytes,
                manifest_digest,
                renderer_version: manifest.renderer_version,
            },
            evidence: vec![
                EvidenceEntry {
                    kind: EntryKind::Mission,
                    body: EntryBody::Mission {
                        mission_id: mission,
                        project_id: project,
                        desired_outcome: "Prepare a synthetic candidate".to_owned(),
                        success_conditions: conditions,
                        constraints: Vec::new(),
                        prohibitions: Vec::new(),
                    },
                },
                EvidenceEntry {
                    kind: EntryKind::Completion,
                    body: EntryBody::Record {
                        digest: completion_digest,
                        bytes: completion_bytes,
                    },
                },
                EvidenceEntry {
                    kind: EntryKind::Policy,
                    body: EntryBody::Record {
                        digest: classification_digest,
                        bytes: classification_bytes,
                    },
                },
            ],
            rubric: RubricFacts {
                bytes: rubric,
                criterion_ids: CRITERION_IDS.map(str::to_owned).to_vec(),
            },
        }
    }

    #[test]
    fn peer_checks_frozen_bytes_and_records_its_actual_request() {
        use crate::candidate_evaluation_packet::PacketCap;
        use sha2::{Digest, Sha256};

        let mut inputs = fixture_inputs();
        let cap = PacketCap::new(32 * 1024);
        let real = encode_packet(&inputs, cap).unwrap();
        let prepared = prepare_scripted_request(&real).unwrap();
        assert_eq!(prepared.prompt, real.bytes());

        let path =
            std::env::temp_dir().join(format!("beacon-synthetic-peer-{}.jsonl", Uuid::new_v4()));
        let mut log = std::fs::OpenOptions::new()
            .append(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        let attempt = Uuid::new_v4();
        let reply = execute_scripted_peer(&mut log, attempt, &prepared.bytes);

        inputs.subject.content_bytes[0] ^= 1;
        let substituted = encode_packet(&inputs, cap).unwrap();
        let bad_request = prepare_scripted_request(&substituted).unwrap();
        let refused = execute_scripted_peer(&mut log, attempt, &bad_request.bytes);

        let actual = std::fs::read_to_string(&path).unwrap();
        drop(log);
        std::fs::remove_file(&path).unwrap();
        assert!(matches!(refused, Err(ScriptedPeerError::Evidence)));
        let reply = reply.unwrap();
        assert_eq!(actual.lines().count(), 1);
        let row: serde_json::Value = serde_json::from_str(actual.trim()).unwrap();
        assert_eq!(row["attemptId"], attempt.to_string());
        assert_eq!(
            row["requestSha256"],
            HEXLOWER.encode(&Sha256::digest(&prepared.bytes))
        );
        assert_eq!(
            row["packetSha256"],
            HEXLOWER.encode(&Sha256::digest(real.bytes()))
        );
        assert_eq!(
            row["responseSha256"],
            HEXLOWER.encode(&Sha256::digest(&reply))
        );
        assert_eq!(row["packetBytes"], real.bytes().len());
        assert_eq!(row["requestBytes"], prepared.bytes.len());
        assert_eq!(row["responseBytes"], reply.len());

        let extraction = extract_judgment(&reply);
        assert!(
            matches!(extraction.note(), NoteEvidence::Read(note) if note.prompt_eval_count == Some(0))
        );
        let judgment = extraction.content().unwrap();
        let observed = TerminalObservation::Complete {
            bytes: judgment.to_vec(),
            elapsed_ms: 1,
        };
        assert!(matches!(
            classify(&observed, &real, &inputs.header.rubric_digest).unwrap(),
            ResultOutcome::Valid { .. }
        ));
    }
}
