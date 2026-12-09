//! Fixture-only successor admission: a genuinely different, separately granted review tuple that
//! links to one exact accepted-unconfirmed predecessor. It authorizes nothing in an ordinary build.
//!
//! The predecessor's acceptance is the owner's closure record. This module relies only on the
//! verified `load` projection (`Interrupted` with `accepted_unclosed`) and the stored sequence-2
//! transition digest; it never writes either. Linkage is frozen in the successor's admission bytes
//! and re-proved on every load, so a broken or altered predecessor history makes the successor
//! unreadable rather than silently orphaned.
use std::io;
use std::sync::Arc;
use std::time::{Duration, Instant};

use data_encoding::HEXLOWER;
use rusqlite::{Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::reader::{Held, by_key, load_original};
use super::{
    ADMISSION_CODEC, Admission, AdmittedTask, DEADLINE_MS, Error, FileIdentity, RequestIdentity,
    State, SyntheticGrant, SyntheticReviewStore, admit_within, digest_bytes, invalid_io,
    raw_digest, selected, start_task, started, to_bytes,
};
use crate::candidate_evaluation::{CandidateEvaluationService, ProvenCandidate};
use crate::candidate_evaluation_request::{EvaluationAttempt, EvaluationSuccessor};

const GRANT_VERSION: u32 = 1;
const ACCEPTED_SEQUENCE: i64 = 2;

/// The exact accepted loss the separately consented successor grant is bound to.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PredecessorBinding {
    attempt_id: Uuid,
    request_key: String,
    acceptance_digest: String,
}

/// Compiled in, like the original grant. Neither the store, a caller nor the ordinary server can
/// supply it, and it can never authorize the ordinary request path.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SuccessorGrant {
    version: u32,
    grant_id: Uuid,
    store: FileIdentity,
    predecessor: PredecessorBinding,
    workspace_id: Uuid,
    mission_id: Uuid,
    manifest_digest: String,
    artifact_digest: String,
    author_resident_id: Uuid,
    evaluator_resident_id: Uuid,
    evaluator_configuration_id: Uuid,
    activation_id: Uuid,
    rubric_digest: String,
}

fn hex64(value: &str) -> bool {
    value.len() == 64 && raw_digest(value).is_ok()
}

impl SuccessorGrant {
    pub(super) fn parse(
        text: &str,
        store: FileIdentity,
        original: Option<&SyntheticGrant>,
    ) -> io::Result<Self> {
        let grant: Self = serde_json::from_str(text)
            .map_err(|_| invalid_io("compiled successor grant is malformed"))?;
        let ids = [
            grant.grant_id,
            grant.predecessor.attempt_id,
            grant.workspace_id,
            grant.mission_id,
            grant.author_resident_id,
            grant.evaluator_resident_id,
            grant.evaluator_configuration_id,
            grant.activation_id,
        ];
        let digests = [
            &grant.predecessor.request_key,
            &grant.predecessor.acceptance_digest,
            &grant.manifest_digest,
            &grant.artifact_digest,
            &grant.rubric_digest,
        ];
        if grant.version != GRANT_VERSION
            || grant.store != store
            || ids.iter().any(Uuid::is_nil)
            || !digests.iter().all(|value| hex64(value))
            || grant.author_resident_id == grant.evaluator_resident_id
            || original.is_some_and(|original| original.grant_id == grant.grant_id)
        {
            return Err(invalid_io(
                "compiled successor grant does not name this exact trial store",
            ));
        }
        Ok(grant)
    }

    /// The independently scoped tuple authority. It is never closable.
    fn tuple_grant(&self) -> SyntheticGrant {
        SyntheticGrant {
            version: 1,
            grant_id: self.grant_id,
            store: self.store,
            workspace_id: self.workspace_id,
            mission_id: self.mission_id,
            manifest_digest: self.manifest_digest.clone(),
            artifact_digest: self.artifact_digest.clone(),
            author_resident_id: self.author_resident_id,
            evaluator_resident_id: self.evaluator_resident_id,
            evaluator_configuration_id: self.evaluator_configuration_id,
            activation_id: self.activation_id,
            rubric_digest: self.rubric_digest.clone(),
            accept_unclosed: false,
        }
    }
}

/// Frozen in the successor's admission bytes (and so in its admission digest and Event).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SuccessorLink {
    pub(super) predecessor_attempt: Uuid,
    pub(super) predecessor_request_key: String,
    pub(super) predecessor_admission_digest: String,
    pub(super) acceptance_digest: String,
    pub(super) changed: Vec<String>,
    pub(super) duplicate_risk_confirmed: bool,
}

impl SuccessorLink {
    /// Shape only; `verify_link` re-proves meaning against the predecessor.
    pub(super) fn well_formed(&self, attempt: Uuid) -> bool {
        self.duplicate_risk_confirmed
            && !self.changed.is_empty()
            && self.changed.len() <= 6
            && !self.predecessor_attempt.is_nil()
            && self.predecessor_attempt != attempt
            && hex64(&self.predecessor_request_key)
            && hex64(&self.predecessor_admission_digest)
            && hex64(&self.acceptance_digest)
    }
}

/// What materially differs between the two key tuples, in a fixed order. The request key binds
/// workspace, manifest, artifact, reviewer, configuration, rubric and purpose; the Mission is
/// carried by the manifest and displayed separately.
pub(super) fn changed(before: &RequestIdentity, after: &RequestIdentity) -> Vec<String> {
    [
        ("mission", before.mission != after.mission),
        ("manifest", before.manifest != after.manifest),
        ("artifact", before.artifact != after.artifact),
        ("evaluator", before.evaluator != after.evaluator),
        ("configuration", before.configuration != after.configuration),
        ("rubric", before.rubric != after.rubric),
    ]
    .into_iter()
    .filter(|(_, differs)| *differs)
    .map(|(name, _)| name.to_owned())
    .collect()
}

fn admission_digest(admission: &Admission) -> Result<String, Error> {
    Ok(HEXLOWER.encode(&digest_bytes(ADMISSION_CODEC, &to_bytes(admission)?)))
}

/// The owner's verified acceptance: an original (non-successor) attempt whose verified projection
/// is an accepted local interruption after exactly one unconfirmed loss. Returns the stored
/// sequence-2 digest and its recorded time.
fn acceptance(tx: &Transaction<'_>, held: &Held) -> Result<(String, i64), Error> {
    if held.attempt.state == State::Unconfirmed {
        return Err(Error::UnresolvedAttempt);
    }
    if held.attempt.state != State::Interrupted
        || !held.attempt.accepted_unclosed
        || held.admission.successor.is_some()
    {
        return Err(Error::EvidenceUnavailable);
    }
    let mut statement = tx.prepare(
        "SELECT sequence,state,length(sha256),sha256,recorded_at_ms
         FROM evaluation_attempt_transitions WHERE workspace_id=?1 AND attempt_id=?2
         ORDER BY sequence LIMIT 3",
    )?;
    let rows = statement
        .query_map(
            params![
                held.admission.identity.workspace.to_string(),
                held.admission.attempt.to_string()
            ],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    match rows.as_slice() {
        [
            (1, lost, 32, _, lost_at),
            (ACCEPTED_SEQUENCE, accepted, 32, digest, accepted_at),
        ] if lost == "unconfirmed" && accepted == "interrupted" && accepted_at >= lost_at => {
            Ok((HEXLOWER.encode(digest), *accepted_at))
        }
        _ => Err(Error::EvidenceUnavailable),
    }
}

/// Every admitted successor of one predecessor, by its frozen link. At most one may exist.
fn successors_of(
    tx: &Transaction<'_>,
    workspace: Uuid,
    predecessor: Uuid,
) -> Result<Vec<String>, Error> {
    let mut statement = tx.prepare(
        "SELECT id FROM evaluation_attempts
         WHERE workspace_id=?1 AND json_valid(CAST(canonical_bytes AS TEXT))
           AND json_extract(CAST(canonical_bytes AS TEXT),'$.successor.predecessorAttempt')=?2
         ORDER BY id LIMIT 3",
    )?;
    Ok(statement
        .query_map(
            params![workspace.to_string(), predecessor.to_string()],
            |row| row.get::<_, String>(0),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Called by `load` for every successor admission: the linkage must still be exactly true.
pub(super) fn verify_link(tx: &Transaction<'_>, admission: &Admission) -> Result<(), Error> {
    let Some(link) = &admission.successor else {
        return Ok(());
    };
    let workspace = admission.identity.workspace;
    let predecessor = load_original(tx, workspace, link.predecessor_attempt)?
        .ok_or(Error::EvidenceUnavailable)?;
    let (acceptance_digest, accepted_at) =
        acceptance(tx, &predecessor).map_err(|_| Error::EvidenceUnavailable)?;
    let prior = &predecessor.admission;
    let expected = SuccessorLink {
        predecessor_attempt: prior.attempt,
        predecessor_request_key: prior.request_key.clone(),
        predecessor_admission_digest: admission_digest(prior)?,
        acceptance_digest,
        changed: changed(&prior.identity, &admission.identity),
        duplicate_risk_confirmed: true,
    };
    if *link != expected
        || !link.well_formed(admission.attempt)
        || admission.request_key == prior.request_key
        || admission.grant.grant_id == prior.grant.grant_id
        || admission.grant.store != prior.grant.store
        || admission.grant.accept_unclosed
        || accepted_at > admission.requested_at_ms
        || successors_of(tx, workspace, prior.attempt)? != [admission.attempt.to_string()]
    {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(())
}

struct Bound {
    grant: SuccessorGrant,
    accepted_at: i64,
    link: SuccessorLink,
    candidate: ProvenCandidate,
    identity: RequestIdentity,
    key: String,
}

impl Bound {
    fn view(&self) -> EvaluationSuccessor {
        EvaluationSuccessor {
            request_key: self.key.clone(),
            predecessor_attempt_id: self.link.predecessor_attempt,
            predecessor_request_key: self.link.predecessor_request_key.clone(),
            predecessor_acceptance_digest: self.link.acceptance_digest.clone(),
            changed: self.link.changed.clone(),
        }
    }

    /// Stable replay of this exact successor, or a refusal. Never a second successor.
    fn existing(&self, tx: &Transaction<'_>, workspace: Uuid) -> Result<Option<Held>, Error> {
        if let Some(held) = by_key(tx, workspace, &self.key)? {
            if held.admission.identity == self.identity
                && held.admission.successor.as_ref() == Some(&self.link)
            {
                return Ok(Some(held));
            }
            return Err(Error::KeyConflict);
        }
        if !successors_of(tx, workspace, self.link.predecessor_attempt)?.is_empty() {
            return Err(Error::KeyConflict);
        }
        Ok(None)
    }
}

#[allow(clippy::too_many_arguments)]
fn bind(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    tx: &Transaction<'_>,
    predecessor_attempt: Uuid,
    offered_acceptance: &str,
    manifest: &str,
    evaluator: Uuid,
    configuration: Uuid,
) -> Result<Bound, Error> {
    store.verify_connection(tx)?;
    let grant = store.successor.clone().ok_or(Error::PolicyUnresolved)?;
    if grant.store != store.identity {
        return Err(Error::PolicyUnresolved);
    }
    let predecessor = load_original(tx, service.workspace_id, predecessor_attempt)?
        .ok_or(Error::AttemptNotFound)?;
    if predecessor.admission.grant.store != store.identity {
        return Err(Error::EvidenceUnavailable);
    }
    let (acceptance_digest, accepted_at) = acceptance(tx, &predecessor)?;
    if offered_acceptance != acceptance_digest {
        return Err(Error::KeyConflict);
    }
    let prior = &predecessor.admission;
    if grant.predecessor.attempt_id != prior.attempt
        || grant.predecessor.request_key != prior.request_key
        || grant.predecessor.acceptance_digest != acceptance_digest
    {
        return Err(Error::PolicyUnresolved);
    }
    let (candidate, identity) = selected(service, tx, manifest, evaluator, configuration)?;
    let key = identity.key()?;
    let changed = changed(&prior.identity, &identity);
    // Identical intent has exactly one key: the predecessor's, whose only path is readback.
    if key == prior.request_key || identity == prior.identity || changed.is_empty() {
        return Err(Error::KeyConflict);
    }
    if identity.workspace != prior.identity.workspace {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(Bound {
        link: SuccessorLink {
            predecessor_attempt: prior.attempt,
            predecessor_request_key: prior.request_key.clone(),
            predecessor_admission_digest: admission_digest(prior)?,
            acceptance_digest,
            changed,
            duplicate_risk_confirmed: true,
        },
        grant,
        accepted_at,
        candidate,
        identity,
        key,
    })
}

#[allow(clippy::too_many_arguments)]
pub(in crate::candidate_evaluation_request) fn prepare(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    predecessor_attempt: Uuid,
    acceptance_digest: &str,
    manifest: &str,
    evaluator: Uuid,
    configuration: Uuid,
) -> Result<EvaluationSuccessor, Error> {
    service.accounts.with_authenticated_store(|connection, _| {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let bound = bind(
            service,
            store,
            &tx,
            predecessor_attempt,
            acceptance_digest,
            manifest,
            evaluator,
            configuration,
        )?;
        if bound.existing(&tx, service.workspace_id)?.is_none()
            && !bound.grant.tuple_grant().matches(&bound.identity)
        {
            return Err(Error::PolicyUnresolved);
        }
        Ok(bound.view())
    })
}

#[allow(clippy::too_many_arguments)]
pub(in crate::candidate_evaluation_request) fn request(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    predecessor_attempt: Uuid,
    acceptance_digest: &str,
    manifest: &str,
    evaluator: Uuid,
    configuration: Uuid,
    offered_key: &str,
    duplicate_risk_confirmed: bool,
) -> Result<(EvaluationAttempt, EvaluationSuccessor), Error> {
    let deadline = Instant::now() + Duration::from_millis(DEADLINE_MS as u64);
    let (result, task) = service
        .accounts
        .with_authenticated_store(|connection, now| {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store.verify_connection(&tx)?;
            if !duplicate_risk_confirmed {
                return Err(Error::PolicyUnresolved);
            }
            let bound = bind(
                service,
                store,
                &tx,
                predecessor_attempt,
                acceptance_digest,
                manifest,
                evaluator,
                configuration,
            )?;
            if bound.key != offered_key {
                return Err(Error::KeyConflict);
            }
            let view = bound.view();
            if let Some(held) = bound.existing(&tx, service.workspace_id)? {
                return Ok(((held.attempt, view), None));
            }
            if now < bound.accepted_at {
                return Err(Error::EvidenceUnavailable);
            }
            let grant = bound.grant.tuple_grant();
            let (admission, request) = admit_within(
                service,
                &tx,
                now,
                bound.candidate,
                bound.identity,
                bound.key,
                |identity| {
                    if grant.matches(identity) {
                        Ok(grant.clone())
                    } else {
                        Err(Error::PolicyUnresolved)
                    }
                },
                Some(bound.link),
            )?;
            tx.commit()?;
            let (attempt, task) = started(service, store, admission, request, deadline)?;
            Ok(((attempt, view), task))
        })?;
    if let Some(AdmittedTask { permit, request }) = task {
        start_task(permit, request, Arc::clone(&store.receipt));
    }
    Ok(result)
}
