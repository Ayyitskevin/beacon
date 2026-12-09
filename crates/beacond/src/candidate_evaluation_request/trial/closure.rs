//! Authenticated fixture-only closure of one verified local loss. No dispatch or Resume path.

use rusqlite::{Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::reader::Held;
use super::terminal::{self, LastObservation, LossCause};
use super::{CandidateEvaluationService, Error, State, SyntheticReviewStore, load, raw_digest};

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EvaluationLossView {
    workspace_id: Uuid,
    mission_id: Uuid,
    manifest_digest: String,
    artifact_digest: String,
    evaluator_resident_id: Uuid,
    evaluator_configuration_id: Uuid,
    request_key: String,
    attempt_id: Uuid,
    run_id: Uuid,
    invocation_id: Uuid,
    generation: Uuid,
    packet_digest: String,
    state: State,
    accepted_unclosed: bool,
    can_accept: bool,
    requested_at_ms: u64,
    lost_at_ms: Option<i64>,
    loss_cause: Option<LossCause>,
    observed_loss_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    acceptance_digest: Option<String>,
    last_verified_observation: Option<LastObservation>,
    accepted_at_ms: Option<i64>,
    accepted_reason: Option<String>,
}

fn load_scoped(
    tx: &Transaction<'_>,
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    attempt: Uuid,
) -> Result<Held, Error> {
    store.verify_connection(tx)?;
    let held = load(tx, service.workspace_id, attempt)?.ok_or(Error::AttemptNotFound)?;
    if held.admission.grant.store != store.identity
        || (held.admission.grant.accept_unclosed && !store.closure_enrolled)
    {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(held)
}

fn authorized(store: &SyntheticReviewStore, held: &Held) -> bool {
    store.closure_enrolled
        && held.admission.grant.accept_unclosed
        && store.grant.as_ref() == Some(&held.admission.grant)
}

fn project(store: &SyntheticReviewStore, held: &Held) -> EvaluationLossView {
    let admission = &held.admission;
    let identity = &admission.identity;
    let loss = held.loss.as_ref();
    let acceptance = loss.and_then(|local| local.acceptance.as_ref());
    EvaluationLossView {
        workspace_id: identity.workspace,
        mission_id: identity.mission,
        manifest_digest: identity.manifest.value.clone(),
        artifact_digest: identity.artifact.value.clone(),
        evaluator_resident_id: identity.evaluator,
        evaluator_configuration_id: identity.configuration,
        request_key: admission.request_key.clone(),
        attempt_id: admission.attempt,
        run_id: admission.run,
        invocation_id: admission.invocation,
        generation: admission.generation,
        packet_digest: admission.packet.value.clone(),
        state: held.attempt.state,
        accepted_unclosed: held.attempt.accepted_unclosed,
        can_accept: held.attempt.state == State::Unconfirmed && authorized(store, held),
        requested_at_ms: held.attempt.requested_at_ms,
        lost_at_ms: loss.map(|local| local.recorded_at_ms),
        loss_cause: loss.and_then(|local| local.cause),
        observed_loss_digest: loss.map(|local| local.digest.clone()),
        acceptance_digest: acceptance
            .filter(|_| admission.successor.is_none())
            .map(|decision| decision.digest.clone()),
        last_verified_observation: loss.map(|local| local.last_observation),
        accepted_at_ms: acceptance.map(|decision| decision.recorded_at_ms),
        accepted_reason: acceptance.map(|decision| decision.reason.clone()),
    }
}

pub(in crate::candidate_evaluation_request) fn inspect_loss(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    attempt: Uuid,
) -> Result<EvaluationLossView, Error> {
    service.accounts.with_authenticated_store(|connection, _| {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        Ok(project(store, &load_scoped(&tx, service, store, attempt)?))
    })
}

pub(in crate::candidate_evaluation_request) fn close_loss(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    attempt: Uuid,
    observed_loss_digest: &str,
    reason: &str,
    confirmed: bool,
) -> Result<EvaluationLossView, Error> {
    service
        .accounts
        .with_authenticated_store(|connection, now| {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let held = load_scoped(&tx, service, store, attempt)?;
            if !authorized(store, &held) {
                return Err(Error::PolicyUnresolved);
            }
            let Some(loss) = &held.loss else {
                return Err(Error::UnresolvedAttempt);
            };
            if !confirmed
                || raw_digest(observed_loss_digest).is_err()
                || observed_loss_digest != loss.digest
            {
                return Err(Error::KeyConflict);
            }
            let reason = terminal::normalize_reason(reason)?;
            if let Some(acceptance) = &loss.acceptance {
                if acceptance.reason != reason {
                    return Err(Error::KeyConflict);
                }
                return Ok(project(store, &held));
            }
            if held.attempt.state != State::Unconfirmed {
                return Err(Error::UnresolvedAttempt);
            }
            // Verified unconfirmed state revokes the one attempt generation: the startup owner held
            // the exclusive inode lock, and any held permit must reject whenever state != Requesting.
            // The serialized close cannot race a dispatch that still holds the writer boundary.
            terminal::accept_loss(&tx, &held.admission, loss, reason, now)?;
            let committed = project(store, &load_scoped(&tx, service, store, attempt)?);
            tx.commit()?;
            Ok(committed)
        })
}
