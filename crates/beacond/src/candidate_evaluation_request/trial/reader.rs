//! Scoped, read-only replay of the exact pending or retained synthetic review attempt.

use data_encoding::{BASE64, HEXLOWER};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    ADMISSION_CODEC, Admission, DEADLINE_MS, Digest, ENVELOPE_CEILING, Error, EvaluationAttempt,
    GRANT_LABEL, INITIAL_LEASE_MS, PACKET_CAP, PURPOSE, RAW, RUN_KIND, State, SyntheticReviewStore,
    context_error, digest_bytes, raw_digest, to_bytes,
};
use crate::candidate_evaluation::CandidateEvaluationService;
use crate::candidate_evaluation_packet::{
    CANONICALIZER, VerifiedEvaluationPacket, decode_packet, encode_packet,
};
use crate::local_model_activation::{
    ProviderFeature, activation_within_context_read_limits, verified_activation_chain_within,
};
use crate::model_invocation::OwnerAuthorizationBasis;
use crate::model_invocation_store::{VerifiedInvocation, verified_invocation_within};
use crate::proposal::sha256;

const MAX_ADMISSION_BYTES: i64 = 16 * 1024;
const MAX_EVENT_BYTES: i64 = 4096;
const MAX_LIST_ATTEMPTS: usize = 64;
const ADMISSION_EVENT: &str = "evaluation.request.admitted";
const ADAPTER_PROFILE: &str = "beacon.synthetic-review.request.v1";
const REQUEST_PROFILE: &str = "beacon.synthetic-evaluation-trial.request.v1";

pub(super) struct Held {
    pub(super) admission: Admission,
    pub(super) packet: VerifiedEvaluationPacket,
    pub(super) attempt: EvaluationAttempt,
    pub(super) loss: Option<super::terminal::VerifiedLoss>,
}

pub(super) fn view(admission: &Admission, state: State) -> Result<EvaluationAttempt, Error> {
    Ok(EvaluationAttempt {
        attempt_id: admission.attempt,
        mission_id: admission.identity.mission,
        manifest_digest: (&admission.identity.manifest).into(),
        state,
        accepted_unclosed: false,
        evaluator_resident_id: admission.identity.evaluator,
        evaluator_configuration_id: admission.identity.configuration,
        requested_at_ms: u64::try_from(admission.requested_at_ms)
            .map_err(|_| Error::EvidenceUnavailable)?,
        packet_digest: (&admission.packet).into(),
        response_digest: None,
        parser_profile: None,
        invalid_cause: None,
        judgment: None,
        evaluation_digest: None,
    })
}

pub(super) fn by_key(
    transaction: &Transaction<'_>,
    workspace: Uuid,
    key: &str,
) -> Result<Option<Held>, Error> {
    let id: Option<Option<String>> = transaction
        .query_row(
            "SELECT CASE WHEN length(id)=36 THEN id END FROM evaluation_attempts
              WHERE workspace_id=?1 AND request_key=?2",
            params![workspace.to_string(), key],
            |row| row.get(0),
        )
        .optional()?;
    let Some(id) = id else { return Ok(None) };
    let id = parse_id(id.as_deref().ok_or(Error::EvidenceUnavailable)?)?;
    load(transaction, workspace, id)?
        .filter(|held| held.admission.request_key == key)
        .ok_or(Error::EvidenceUnavailable)
        .map(Some)
}

struct AdmissionRow {
    request_key: String,
    run: String,
    invocation: String,
    project: String,
    mission: String,
    purpose: String,
    generation: String,
    admitted_at_ms: i64,
    deadline_at_ms: i64,
    accept_unclosed: i64,
    canonicalizer: String,
    sha256: Vec<u8>,
    canonical_bytes: Vec<u8>,
    packet_bytes: Vec<u8>,
    event: i64,
}

#[cfg(test)]
std::thread_local! {
    static ADMISSION_READS: std::cell::RefCell<Option<Vec<Uuid>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(super) fn observe_admission_reads<T>(read: impl FnOnce() -> T) -> (T, Vec<Uuid>) {
    ADMISSION_READS.with(|reads| assert!(reads.replace(Some(Vec::new())).is_none()));
    let result = read();
    (result, ADMISSION_READS.with(|reads| reads.take().unwrap()))
}

fn load_admission_row(
    transaction: &Transaction<'_>,
    workspace: Uuid,
    attempt: Uuid,
) -> Result<Option<AdmissionRow>, Error> {
    #[cfg(test)]
    ADMISSION_READS.with(|reads| {
        if let Some(reads) = reads.borrow_mut().as_mut() {
            reads.push(attempt);
        }
    });
    let workspace = workspace.to_string();
    let attempt = attempt.to_string();
    // Read sizes before allocating any untrusted payload or projection. The second query shares
    // the caller's transaction snapshot, including when invoked during startup reconciliation.
    let bounded: Option<bool> = transaction
        .query_row(
            "SELECT length(canonical_bytes) BETWEEN 1 AND ?3
                 AND length(input_bytes) BETWEEN 1 AND ?4 AND length(sha256)=32
                 AND length(CAST(request_key AS BLOB))=64 AND length(CAST(run_id AS BLOB))=36
                 AND length(CAST(invocation_id AS BLOB))=36
                 AND length(CAST(project_id AS BLOB))=36 AND length(CAST(mission_id AS BLOB))=36
                 AND length(CAST(task_generation AS BLOB))=36
                 AND purpose=?5 AND canonicalizer=?6
             FROM evaluation_attempts WHERE workspace_id=?1 AND id=?2",
            params![
                workspace,
                attempt,
                MAX_ADMISSION_BYTES,
                ENVELOPE_CEILING,
                PURPOSE,
                ADMISSION_CODEC
            ],
            |row| row.get(0),
        )
        .optional()?;
    match bounded {
        None => return Ok(None),
        Some(false) => return Err(Error::EvidenceUnavailable),
        Some(true) => {}
    }
    Ok(Some(transaction.query_row(
        "SELECT request_key,run_id,invocation_id,project_id,mission_id,purpose,task_generation,
                admitted_at_ms,hard_deadline_at_ms,accept_unclosed,canonicalizer,sha256,
                canonical_bytes,input_bytes,admission_event_seq
         FROM evaluation_attempts WHERE workspace_id=?1 AND id=?2",
        params![workspace, attempt],
        |row| {
            Ok(AdmissionRow {
                request_key: row.get(0)?,
                run: row.get(1)?,
                invocation: row.get(2)?,
                project: row.get(3)?,
                mission: row.get(4)?,
                purpose: row.get(5)?,
                generation: row.get(6)?,
                admitted_at_ms: row.get(7)?,
                deadline_at_ms: row.get(8)?,
                accept_unclosed: row.get(9)?,
                canonicalizer: row.get(10)?,
                sha256: row.get(11)?,
                canonical_bytes: row.get(12)?,
                packet_bytes: row.get(13)?,
                event: row.get(14)?,
            })
        },
    )?))
}

fn parse_id(id: &str) -> Result<Uuid, Error> {
    let parsed = Uuid::parse_str(id).map_err(|_| Error::EvidenceUnavailable)?;
    if parsed.is_nil() || parsed.to_string() != id {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(parsed)
}

fn verify_admission(
    row: &AdmissionRow,
    workspace: Uuid,
    attempt: Uuid,
) -> Result<Admission, Error> {
    let admission: Admission =
        serde_json::from_slice(&row.canonical_bytes).map_err(|_| Error::EvidenceUnavailable)?;
    if to_bytes(&admission)? != row.canonical_bytes
        || digest_bytes(ADMISSION_CODEC, &row.canonical_bytes).as_slice() != row.sha256
        || row.canonicalizer != ADMISSION_CODEC
        || admission.grant_kind != GRANT_LABEL
        || admission.purpose != PURPOSE
        || row.purpose != PURPOSE
        || !admission.grant.matches(&admission.identity)
        || admission.grant.activation_id.is_nil()
        || admission.identity.workspace != workspace
        || admission.attempt != attempt
        || admission.run != parse_id(&row.run)?
        || admission.invocation != parse_id(&row.invocation)?
        || admission.identity.project != parse_id(&row.project)?
        || admission.identity.mission != parse_id(&row.mission)?
        || admission.generation != parse_id(&row.generation)?
        || admission.request_key != row.request_key
        || admission.identity.key()? != row.request_key
        || admission.identity.author == admission.identity.evaluator
        || admission.charter_revision == 0
        || admission.requested_at_ms < 0
        || admission.requested_at_ms != row.admitted_at_ms
        || admission.requested_at_ms.checked_add(DEADLINE_MS) != Some(admission.deadline_at_ms)
        || admission.deadline_at_ms != row.deadline_at_ms
        || row.accept_unclosed != i64::from(admission.grant.accept_unclosed)
        || admission
            .successor
            .as_ref()
            .is_some_and(|link| !link.well_formed(attempt))
    {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(admission)
}

/// Recompute the closed stored Event from the exact owner record and verify this attempt has one
/// Event of this kind in its own Workspace. Other tenants are outside the query.
pub(super) fn verify_event(
    connection: &Connection,
    admission: &Admission,
    sequence: i64,
    kind: &str,
    extras: Value,
    now: i64,
) -> Result<(), Error> {
    let workspace = admission.identity.workspace.to_string();
    let attempt = admission.attempt.to_string();
    let mut payload = json!({
        "version": 1,
        "attemptId": admission.attempt,
        "runId": admission.run,
        "invocationId": admission.invocation,
    });
    payload
        .as_object_mut()
        .ok_or(Error::EvidenceUnavailable)?
        .extend(
            extras
                .as_object()
                .ok_or(Error::EvidenceUnavailable)?
                .clone(),
        );
    let expected_payload = payload.to_string();
    let actual: Option<(Option<String>, i64)> = connection
        .query_row(
            "SELECT CASE WHEN length(CAST(payload_json AS BLOB)) BETWEEN 1 AND ?4
                     THEN payload_json END, occurred_at_ms
             FROM events WHERE sequence=?1 AND workspace_id=?2 AND kind=?3",
            params![sequence, workspace, kind, MAX_EVENT_BYTES],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if actual != Some((Some(expected_payload), now)) {
        return Err(Error::EvidenceUnavailable);
    }
    let count: i64 = connection.query_row(
        "SELECT count(*) FROM events WHERE workspace_id=?1 AND kind=?2
         AND json_extract(payload_json,'$.attemptId')=?3",
        params![workspace, kind, attempt],
        |row| row.get(0),
    )?;
    if count != 1 {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(())
}

fn verify_packet(admission: &Admission, bytes: &[u8]) -> Result<VerifiedEvaluationPacket, Error> {
    let decoded = decode_packet(bytes).map_err(|_| Error::EvidenceUnavailable)?;
    let inputs = decoded.inputs();
    let identity = &admission.identity;
    let header = &inputs.header;
    let header_activation = header
        .activation
        .as_ref()
        .ok_or(Error::EvidenceUnavailable)?;
    if header.workspace_id != identity.workspace
        || header.admitted.resident_id != identity.evaluator
        || header.admitted.configuration_id != identity.configuration
        || header.current_configuration_id != identity.configuration
        || header_activation.configured_activation_id != admission.grant.activation_id
        || header_activation.latest_activation_id != admission.grant.activation_id
        || !header.gaps.is_empty()
        || header.manifest_digest != raw_digest(&identity.manifest.value)?
        || header.candidate_record_digest != raw_digest(&identity.artifact.value)?
        || header.rubric_digest != raw_digest(&identity.rubric.value)?
        || identity.manifest
            != Digest::of(crate::outcome::CANONICALIZER, &inputs.recipe.manifest_bytes)
        || identity.artifact
            != Digest::of(crate::artifact::CANONICALIZER, &inputs.subject.record_bytes)
        || identity.content != Digest::of(RAW, &inputs.subject.content_bytes)
        || identity.rubric != Digest::of(RAW, &inputs.rubric.bytes)
        || inputs.recipe.manifest_digest.value != header.manifest_digest
        || inputs.subject.record_digest.value != header.candidate_record_digest
        || inputs.subject.content_digest.value != raw_digest(&identity.content.value)?
    {
        return Err(Error::EvidenceUnavailable);
    }
    let manifest =
        crate::outcome::OutcomeManifestV1::from_canonical_bytes(&inputs.recipe.manifest_bytes)
            .map_err(|_| Error::EvidenceUnavailable)?;
    let artifact = crate::artifact::ArtifactV1::from_canonical_bytes(&inputs.subject.record_bytes)
        .map_err(|_| Error::EvidenceUnavailable)?;
    let context = crate::artifact::ArtifactContext::Mission {
        project_id: identity.project,
        mission_id: identity.mission,
    };
    if manifest.workspace_id != identity.workspace
        || manifest.mission_id != identity.mission
        || manifest.accountable_resident_id != identity.author
        || artifact.workspace_id != identity.workspace
        || artifact.context != context
        || artifact.accountable_resident_id != identity.author
        || Digest::from(&artifact.content_digest) != identity.content
        || artifact.content_bytes != inputs.subject.content_bytes.len() as u64
    {
        return Err(Error::EvidenceUnavailable);
    }
    let packet = encode_packet(inputs, PACKET_CAP).map_err(|_| Error::EvidenceUnavailable)?;
    if packet.bytes() != bytes || Digest::from(packet.digest()) != admission.packet {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(packet)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RetainedRequest<'a> {
    profile: &'a str,
    packet: &'a str,
}

fn verify_invocation(
    transaction: &Transaction<'_>,
    admission: &Admission,
    packet: &VerifiedEvaluationPacket,
    event: i64,
) -> Result<VerifiedInvocation, Error> {
    let identity = &admission.identity;
    let invocation =
        verified_invocation_within(transaction, identity.workspace, admission.invocation)
            .map_err(|_| Error::EvidenceUnavailable)?
            .ok_or(Error::EvidenceUnavailable)?;
    let held = invocation.admission();
    if held.invocation_id != admission.invocation
        || held.workspace_id != identity.workspace
        || held.project_id != identity.project
        || held.mission_id != identity.mission
        || held.resident_id != identity.evaluator
        || held.admitted_configuration_id != identity.configuration
        || held.activation_id != admission.grant.activation_id
        || held.owner_basis != OwnerAuthorizationBasis::Owner
        || held.authority.reference != GRANT_LABEL
        || held.authority.claimed_digest != sha256(&to_bytes(&admission.grant)?)
        || held.binding.reference != "synthetic-trial-activation"
        || held.binding.claimed_digest != raw_digest(&admission.binding_digest.value)?
        || admission.binding_digest.algorithm != "sha256"
        || admission.binding_digest.canonicalizer != RAW
        || held.prompt_profile != CANONICALIZER
        || held.adapter_profile != ADAPTER_PROFILE
        || held.admitted_at_ms != admission.requested_at_ms
        || invocation.creation_event_seq() >= event
        || held.limits.request_bytes != ENVELOPE_CEILING
        || held.limits.response_bytes != ENVELOPE_CEILING
        || held.limits.prefix_bytes != 4096
        || invocation.prompt() != packet.bytes()
        || Digest::of(RAW, invocation.request()) != admission.request_digest
    {
        return Err(Error::EvidenceUnavailable);
    }
    // This is a check of retained bytes, not another call to the preparation seam.
    let body: RetainedRequest<'_> =
        serde_json::from_slice(invocation.request()).map_err(|_| Error::EvidenceUnavailable)?;
    if body.profile != REQUEST_PROFILE || BASE64.encode(packet.bytes()) != body.packet {
        return Err(Error::EvidenceUnavailable);
    }
    // Resolve the historical binding again through its owner. A later deactivation can make
    // new admission ineligible, but cannot change the binding of a held invocation.
    if !activation_within_context_read_limits(transaction, identity.workspace, held.activation_id)
        .map_err(|_| Error::EvidenceUnavailable)?
    {
        return Err(Error::EvidenceUnavailable);
    }
    let (configured, _latest) =
        verified_activation_chain_within(transaction, identity.workspace, held.activation_id)
            .map_err(|_| Error::EvidenceUnavailable)?;
    if Digest::of(RAW, &to_bytes(&configured.binding)?) != admission.binding_digest
        || !configured
            .approved_features
            .contains(&ProviderFeature::Completion)
    {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(invocation)
}

fn run_state(
    transaction: &Transaction<'_>,
    admission: &Admission,
) -> Result<(String, Option<i64>), Error> {
    let lease = admission
        .requested_at_ms
        .checked_add(INITIAL_LEASE_MS)
        .ok_or(Error::EvidenceUnavailable)?;
    let record: Option<(String, i64, Option<i64>)> = transaction
        .query_row(
            "SELECT state,lease_expires_at_ms,ended_at_ms FROM runs
             WHERE workspace_id=?1 AND id=?2 AND project_id=?3 AND kind=?4
             AND repository_applicability='not_applicable' AND repository_revision IS NULL
             AND charter_revision=?5 AND started_at_ms=?6",
            params![
                admission.identity.workspace.to_string(),
                admission.run.to_string(),
                admission.identity.project.to_string(),
                RUN_KIND,
                admission.charter_revision,
                admission.requested_at_ms
            ],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (state, held_lease, ended) = record.ok_or(Error::EvidenceUnavailable)?;
    if held_lease < lease
        || held_lease > admission.deadline_at_ms
        || ended.is_some_and(|ended| ended < admission.requested_at_ms)
    {
        return Err(Error::EvidenceUnavailable);
    }
    Ok((state, ended))
}

pub(super) fn load(
    transaction: &Transaction<'_>,
    workspace: Uuid,
    attempt: Uuid,
) -> Result<Option<Held>, Error> {
    let held = load_local(transaction, workspace, attempt, AttemptRole::Selected)?;
    if let Some(held) = &held {
        super::successor::verify_link(transaction, &held.admission)?;
    }
    Ok(held)
}

/// Verify the predecessor's own admission and evidence, never its predecessor link.
pub(super) fn load_original(
    transaction: &Transaction<'_>,
    workspace: Uuid,
    attempt: Uuid,
) -> Result<Option<Held>, Error> {
    load_local(
        transaction,
        workspace,
        attempt,
        AttemptRole::OriginalPredecessor,
    )
}

enum AttemptRole {
    Selected,
    OriginalPredecessor,
}

fn load_local(
    transaction: &Transaction<'_>,
    workspace: Uuid,
    attempt: Uuid,
    role: AttemptRole,
) -> Result<Option<Held>, Error> {
    let Some(row) = load_admission_row(transaction, workspace, attempt)? else {
        let orphan: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM events WHERE workspace_id=?1 AND kind IN
            ('evaluation.request.admitted','evaluation.request.finished','evaluation.request.unconfirmed')
             AND json_extract(payload_json,'$.attemptId')=?2)",
            params![workspace.to_string(), attempt.to_string()],
            |row| row.get(0),
        )?;
        return if orphan {
            Err(Error::EvidenceUnavailable)
        } else {
            Ok(None)
        };
    };
    let admission = verify_admission(&row, workspace, attempt)?;
    if matches!(role, AttemptRole::OriginalPredecessor) && admission.successor.is_some() {
        return Err(Error::EvidenceUnavailable);
    }
    verify_event(
        transaction,
        &admission,
        row.event,
        ADMISSION_EVENT,
        json!({"admissionDigest": HEXLOWER.encode(&row.sha256)}),
        admission.requested_at_ms,
    )?;
    let packet = verify_packet(&admission, &row.packet_bytes)?;
    let invocation = verify_invocation(transaction, &admission, &packet, row.event)?;
    let (state, ended) = run_state(transaction, &admission)?;
    if transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM evaluation_producers WHERE workspace_id=?1 AND attempt_id=?2)",
        params![workspace.to_string(), attempt.to_string()],
        |row| row.get::<_, bool>(0),
    )? {
        return Err(Error::EvidenceUnavailable);
    }
    let (attempt, loss) = super::terminal::verify_state(
        transaction,
        &admission,
        &packet,
        &invocation,
        &state,
        ended,
    )?;
    Ok(Some(Held {
        admission,
        packet,
        attempt,
        loss,
    }))
}

pub(in crate::candidate_evaluation_request) fn read(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    attempt: Uuid,
) -> Result<EvaluationAttempt, Error> {
    service.accounts.with_authenticated_store(|connection, _| {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        store.verify_connection(&tx)?;
        let held = load(&tx, service.workspace_id, attempt)?.ok_or(Error::AttemptNotFound)?;
        if held.admission.grant.store != store.identity {
            return Err(Error::EvidenceUnavailable);
        }
        Ok(held.attempt)
    })
}

pub(in crate::candidate_evaluation_request) fn list(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    manifest: &str,
) -> Result<Vec<EvaluationAttempt>, Error> {
    service.accounts.with_authenticated_store(|connection, _| {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        store.verify_connection(&tx)?;
        let Some(candidate) = service
            .read_candidate(&tx, manifest)
            .map_err(context_error)?
        else {
            return Ok(Vec::new());
        };
        let mut statement = tx.prepare(
            "SELECT CASE WHEN length(id)=36 THEN id END FROM evaluation_attempts
             WHERE workspace_id=?1 AND mission_id=?2 ORDER BY admitted_at_ms,id LIMIT ?3",
        )?;
        let ids = statement
            .query_map(
                params![
                    service.workspace_id.to_string(),
                    candidate.mission.id.to_string(),
                    MAX_LIST_ATTEMPTS as i64 + 1
                ],
                |row| row.get::<_, Option<String>>(0),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        if ids.len() > MAX_LIST_ATTEMPTS {
            return Err(Error::EvidenceUnavailable);
        }
        let mut attempts = Vec::new();
        for id in ids {
            let id = parse_id(id.as_deref().ok_or(Error::EvidenceUnavailable)?)?;
            let held = load(&tx, service.workspace_id, id)?.ok_or(Error::EvidenceUnavailable)?;
            if held.admission.grant.store != store.identity {
                return Err(Error::EvidenceUnavailable);
            }
            if held.admission.identity.manifest.value == manifest {
                attempts.push(held.attempt);
            }
        }
        Ok(attempts)
    })
}

#[cfg(test)]
mod tests {
    use super::super::{FileIdentity, RequestIdentity, SyntheticGrant};
    use super::*;

    #[test]
    fn duplicate_owner_event_refuses_even_when_the_selected_row_matches() {
        let workspace = Uuid::from_u128(1);
        let attempt = Uuid::from_u128(2);
        let run = Uuid::from_u128(3);
        let invocation = Uuid::from_u128(4);
        let identity = RequestIdentity {
            workspace,
            mission: Uuid::from_u128(5),
            project: Uuid::from_u128(6),
            manifest: Digest::of(crate::outcome::CANONICALIZER, b"manifest"),
            artifact: Digest::of(crate::artifact::CANONICALIZER, b"artifact"),
            content: Digest::of(RAW, b"content"),
            author: Uuid::from_u128(7),
            evaluator: Uuid::from_u128(8),
            configuration: Uuid::from_u128(9),
            rubric: Digest::of(RAW, b"rubric"),
        };
        let admission = Admission {
            grant_kind: GRANT_LABEL.to_owned(),
            grant: SyntheticGrant {
                version: 1,
                grant_id: Uuid::from_u128(10),
                store: FileIdentity {
                    device: 1,
                    inode: 2,
                },
                workspace_id: workspace,
                mission_id: identity.mission,
                manifest_digest: identity.manifest.value.clone(),
                artifact_digest: identity.artifact.value.clone(),
                author_resident_id: identity.author,
                evaluator_resident_id: identity.evaluator,
                evaluator_configuration_id: identity.configuration,
                activation_id: Uuid::from_u128(11),
                rubric_digest: identity.rubric.value.clone(),
                accept_unclosed: false,
            },
            request_key: identity.key().unwrap(),
            identity,
            attempt,
            run,
            invocation,
            generation: Uuid::from_u128(12),
            purpose: PURPOSE.to_owned(),
            packet: Digest::of(CANONICALIZER, b"packet"),
            request_digest: Digest::of(RAW, b"request"),
            binding_digest: Digest::of(RAW, b"binding"),
            charter_revision: 1,
            pause_generation: 0,
            requested_at_ms: 42,
            deadline_at_ms: 42 + DEADLINE_MS,
            successor: None,
        };
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE events (
                    sequence INTEGER PRIMARY KEY, workspace_id TEXT, kind TEXT,
                    payload_json TEXT, occurred_at_ms INTEGER
                );",
            )
            .unwrap();
        let insert = |sequence, workspace: Uuid| {
            let payload = json!({
                "admissionDigest": "digest",
                "attemptId": attempt,
                "invocationId": invocation,
                "runId": run,
                "version": 1
            });
            connection
                .execute(
                    "INSERT INTO events VALUES (?1,?2,?3,?4,42)",
                    params![
                        sequence,
                        workspace.to_string(),
                        "evaluation.request.admitted",
                        payload.to_string()
                    ],
                )
                .unwrap();
        };
        let verify = || {
            verify_event(
                &connection,
                &admission,
                1,
                "evaluation.request.admitted",
                json!({"admissionDigest":"digest"}),
                42,
            )
        };
        insert(1, workspace);
        insert(2, Uuid::from_u128(13));
        assert!(verify().is_ok());
        insert(3, workspace);
        assert!(matches!(verify(), Err(Error::EvidenceUnavailable)));
    }
}
