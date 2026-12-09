//! Durable accounting for the offline peer's completed reply or loss of its local task.

use data_encoding::HEXLOWER;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::super::response::{ResponseProof, classify_response};
use super::reader::{verify_event, view};
use super::{
    ADMISSION_CODEC, Admission, Digest, ENVELOPE_CEILING, Error, EvaluationAttempt, RAW, RUN_KIND,
    State, TRANSITION_CODEC, append_event, digest_bytes, raw_digest, to_bytes,
};
use crate::candidate_evaluation_packet::VerifiedEvaluationPacket;
use crate::candidate_evaluation_result::PROFILE;
use crate::model_invocation::{Appended, InvocationObservationV1, TransportObservation};
use crate::model_invocation_store::{
    VerifiedInvocation, append_observation_within, verified_invocation_within,
};

const SEQUENCE: i64 = 1;
const ACCEPTANCE_SEQUENCE: i64 = 2;
const OFFLINE_SUCCESS: u16 = 200;
const RECEIPT_CODEC: &str = "beacon.evaluation_request.receipt.v1";
const MAX_TRANSITION_BYTES: usize = (ENVELOPE_CEILING as usize).div_ceil(3) * 4 + 4096;
const MAX_RECEIPT_BYTES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum LossCause {
    SupervisorLost,
    TaskLost,
    LeaseExpired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum LastObservation {
    NoneObserved,
    HeadersRetained,
    PartialBodyRetained,
}

#[derive(Debug)]
pub(super) struct VerifiedLoss {
    pub(super) digest: String,
    pub(super) recorded_at_ms: i64,
    pub(super) cause: Option<LossCause>,
    pub(super) last_observation: LastObservation,
    pub(super) acceptance: Option<VerifiedAcceptance>,
}

#[derive(Debug)]
pub(super) struct VerifiedAcceptance {
    pub(super) digest: String,
    pub(super) reason: String,
    pub(super) recorded_at_ms: i64,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AcceptanceEvidence {
    observed_loss_digest: String,
    reason: String,
    confirmed: bool,
    actor: String,
    account_enrolled_at_ms: i64,
    session_unlock_sequence: i64,
    last_observation: Value,
}

#[derive(Debug, PartialEq, Eq)]
struct Transition {
    sequence: i64,
    state: String,
    canonicalizer: String,
    digest: Vec<u8>,
    bytes: Vec<u8>,
    event_sequence: i64,
    recorded_at_ms: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt<'a> {
    version: u32,
    workspace_id: uuid::Uuid,
    attempt_id: uuid::Uuid,
    run_id: uuid::Uuid,
    invocation_id: uuid::Uuid,
    admission_digest: &'a str,
    transition_sequence: i64,
    transition_digest: &'a str,
    repository: &'static str,
    outcome: &'a str,
    basis: &'static str,
    recorded_at_ms: i64,
}

fn held_run_lease(
    connection: &Connection,
    held: &Admission,
    state: &str,
    end: Option<i64>,
) -> Result<i64, Error> {
    let lease = connection
        .query_row(
            "SELECT lease_expires_at_ms FROM runs
             WHERE workspace_id=?1 AND id=?2 AND project_id=?3 AND charter_revision=?4
               AND started_at_ms=?5 AND kind=?6 AND repository_applicability='not_applicable'
               AND repository_revision IS NULL AND state=?7 AND ended_at_ms IS ?8",
            params![
                held.identity.workspace.to_string(),
                held.run.to_string(),
                held.identity.project.to_string(),
                held.charter_revision,
                held.requested_at_ms,
                RUN_KIND,
                state,
                end,
            ],
            |row| row.get(0),
        )
        .optional()?
        .ok_or(Error::EvidenceUnavailable)?;
    if lease <= held.requested_at_ms || lease > held.deadline_at_ms {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(lease)
}

fn require_held_admission(connection: &Connection, held: &Admission) -> Result<(), Error> {
    let bytes = to_bytes(held)?;
    let digest = digest_bytes(ADMISSION_CODEC, &bytes);
    let exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM evaluation_attempts
         WHERE workspace_id=?1 AND id=?2 AND run_id=?3 AND invocation_id=?4
           AND task_generation=?5 AND canonicalizer=?6 AND sha256=?7 AND canonical_bytes=?8)",
        params![
            held.identity.workspace.to_string(),
            held.attempt.to_string(),
            held.run.to_string(),
            held.invocation.to_string(),
            held.generation.to_string(),
            ADMISSION_CODEC,
            &digest[..],
            bytes,
        ],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(())
}

fn transition(
    connection: &Connection,
    held: &Admission,
    sequence: i64,
) -> Result<Option<Transition>, Error> {
    let mut statement = connection.prepare(
        "SELECT sequence,state,canonicalizer,sha256,
                CASE WHEN length(canonical_bytes)<=?3 THEN canonical_bytes END,
                event_seq,recorded_at_ms
         FROM evaluation_attempt_transitions
         WHERE workspace_id=?1 AND attempt_id=?2 AND sequence=?4",
    )?;
    let mut rows = statement.query(params![
        held.identity.workspace.to_string(),
        held.attempt.to_string(),
        MAX_TRANSITION_BYTES as i64,
        sequence,
    ])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let found = Transition {
        sequence: row.get(0)?,
        state: row.get(1)?,
        canonicalizer: row.get(2)?,
        digest: row.get(3)?,
        bytes: row.get(4)?,
        event_sequence: row.get(5)?,
        recorded_at_ms: row.get(6)?,
    };
    if rows.next()?.is_some() {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(Some(found))
}

fn check_event_count(
    connection: &Connection,
    held: &Admission,
    expected: i64,
) -> Result<(), Error> {
    let found: i64 = connection.query_row(
        "SELECT count(*) FROM events WHERE workspace_id=?1
           AND kind IN ('evaluation.request.finished','evaluation.request.unconfirmed')
           AND (json_extract(payload_json,'$.attemptId')=?2 OR json_extract(payload_json,'$.runId')=?3
                OR json_extract(payload_json,'$.invocationId')=?4)",
        params![
            held.identity.workspace.to_string(),
            held.attempt.to_string(),
            held.run.to_string(),
            held.invocation.to_string(),
        ],
        |row| row.get(0),
    )?;
    if found != expected {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(())
}

fn verify_receipt(
    connection: &Connection,
    held: &Admission,
    expected: Option<(&str, &str, i64)>,
) -> Result<(), Error> {
    let found = connection
        .query_row(
            "SELECT version,outcome,
                    CASE WHEN length(CAST(receipt_json AS BLOB))<=?3 THEN receipt_json END,
                    recorded_at_ms
             FROM receipts WHERE workspace_id=?1 AND run_id=?2",
            params![
                held.identity.workspace.to_string(),
                held.run.to_string(),
                MAX_RECEIPT_BYTES as i64,
            ],
            |row| {
                Ok((
                    row.get::<_, u32>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?;
    match (found, expected) {
        (None, None) => Ok(()),
        (Some((1, outcome, json, at)), Some((state, expected_json, expected_at)))
            if outcome == state && json == expected_json && at == expected_at =>
        {
            Ok(())
        }
        _ => Err(Error::EvidenceUnavailable),
    }
}

fn verify_no_completion(
    connection: &Connection,
    held: &Admission,
    invocation: &VerifiedInvocation,
) -> Result<(), Error> {
    unclosed_observation(invocation)?;
    if transition(connection, held, SEQUENCE)?.is_some()
        || transition(connection, held, ACCEPTANCE_SEQUENCE)?.is_some()
    {
        return Err(Error::EvidenceUnavailable);
    }
    verify_receipt(connection, held, None)?;
    check_event_count(connection, held, 0)
}

fn state_name(state: State) -> Result<&'static str, Error> {
    match state {
        State::ResponseRetained => Ok("response_retained"),
        State::ResponseInvalid => Ok("response_invalid"),
        _ => Err(Error::EvidenceUnavailable),
    }
}

fn elapsed_since_admission(held: &Admission, now: i64) -> Result<u64, Error> {
    now.checked_sub(held.requested_at_ms)
        .and_then(|duration| u64::try_from(duration).ok())
        .ok_or(Error::EvidenceUnavailable)
}

fn stored_response<'a>(
    connection: &Connection,
    held: &Admission,
    invocation: &'a VerifiedInvocation,
    now: i64,
) -> Result<(&'a [u8], &'a InvocationObservationV1), Error> {
    let mut rows = invocation.history().rows();
    let headers = rows.next().ok_or(Error::EvidenceUnavailable)?;
    let terminal = rows.next().ok_or(Error::EvidenceUnavailable)?;
    if rows.next().is_some() || headers.sequence != 1 || terminal.sequence != 2 {
        return Err(Error::EvidenceUnavailable);
    }
    let TransportObservation::Headers { status, headers } = &headers.observation else {
        return Err(Error::EvidenceUnavailable);
    };
    let TransportObservation::BodyComplete { bytes, elapsed_ms } = &terminal.observation else {
        return Err(Error::EvidenceUnavailable);
    };
    if *status != OFFLINE_SUCCESS
        || !headers.is_empty()
        || *elapsed_ms != elapsed_since_admission(held, now)?
    {
        return Err(Error::EvidenceUnavailable);
    }
    let observations_at_close: i64 = connection.query_row(
        "SELECT count(*) FROM model_invocation_observations o
         JOIN events e ON e.sequence=o.observed_event_seq AND e.workspace_id=o.workspace_id
         WHERE o.workspace_id=?1 AND o.invocation_id=?2 AND e.occurred_at_ms=?3",
        params![
            held.identity.workspace.to_string(),
            held.invocation.to_string(),
            now
        ],
        |row| row.get(0),
    )?;
    if observations_at_close != 2 {
        return Err(Error::EvidenceUnavailable);
    }
    Ok((bytes, terminal))
}

fn response_binding(
    proof: &ResponseProof,
    terminal: &InvocationObservationV1,
) -> Result<Value, Error> {
    let terminal_digest = terminal.digest().map_err(|_| Error::EvidenceUnavailable)?;
    let payload = json!({
        "terminalObservationDigest": HEXLOWER.encode(&terminal_digest),
        "parserProfile": PROFILE,
        "responseEvidence": &proof.canonical_evidence,
    });
    match proof.state {
        State::ResponseRetained => Ok(json!([1, payload])),
        State::ResponseInvalid => Ok(json!([2, payload])),
        _ => Err(Error::EvidenceUnavailable),
    }
}

fn unclosed_observation(
    invocation: &VerifiedInvocation,
) -> Result<(LastObservation, Value), Error> {
    let mut rows = invocation.history().rows();
    let Some(headers) = rows.next() else {
        return Ok((LastObservation::NoneObserved, json!([1])));
    };
    if headers.sequence != 1 || !matches!(headers.observation, TransportObservation::Headers { .. })
    {
        return Err(Error::EvidenceUnavailable);
    }
    let digest = |row: &InvocationObservationV1| {
        row.digest()
            .map(|bytes| HEXLOWER.encode(&bytes))
            .map_err(|_| Error::EvidenceUnavailable)
    };
    let headers_digest = digest(headers)?;
    let Some(prefix) = rows.next() else {
        return Ok((LastObservation::HeadersRetained, json!([2, headers_digest])));
    };
    if prefix.sequence != 2
        || !matches!(prefix.observation, TransportObservation::BodyPrefix { .. })
        || rows.next().is_some()
    {
        return Err(Error::EvidenceUnavailable);
    }
    Ok((
        LastObservation::PartialBodyRetained,
        json!([3, headers_digest, digest(prefix)?]),
    ))
}

fn lost_binding(
    held: &Admission,
    lease_expires_at_ms: i64,
    cause: Option<LossCause>,
    last: &Value,
) -> Value {
    // Tag 4 is TaskLost; old false-policy trials did not retain a cause.
    let mut payload = json!({
        "generation": held.generation,
        "leaseExpiresAtMs": lease_expires_at_ms,
        "lastObservation": last,
    });
    if let Some(cause) = cause {
        payload["lossCause"] = json!(cause);
    }
    json!([4, payload])
}

fn transition_bytes(
    held: &Admission,
    sequence: i64,
    now: i64,
    evidence: &Value,
) -> Result<Vec<u8>, Error> {
    let admission_digest = digest_bytes(ADMISSION_CODEC, &to_bytes(held)?);
    let bytes = to_bytes(&json!({
        "version": 1,
        "attemptId": held.attempt,
        "runId": held.run,
        "invocationId": held.invocation,
        "admissionDigest": HEXLOWER.encode(&admission_digest),
        "sequence": sequence,
        "recordedAtMs": now,
        "evidence": evidence,
    }))?;
    if bytes.len() > MAX_TRANSITION_BYTES {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(bytes)
}

fn terminal_receipt(
    held: &Admission,
    state: &str,
    sequence: i64,
    basis: &'static str,
    recorded_at_ms: i64,
    transition_digest: &str,
) -> Result<String, Error> {
    let admission_digest = digest_bytes(ADMISSION_CODEC, &to_bytes(held)?);
    let json = serde_json::to_string(&Receipt {
        version: 1,
        workspace_id: held.identity.workspace,
        attempt_id: held.attempt,
        run_id: held.run,
        invocation_id: held.invocation,
        admission_digest: &HEXLOWER.encode(&admission_digest),
        transition_sequence: sequence,
        transition_digest,
        repository: "not_applicable",
        outcome: state,
        basis,
        recorded_at_ms,
    })
    .map_err(|_| Error::EvidenceUnavailable)?;
    if json.len() > MAX_RECEIPT_BYTES {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(json)
}

fn event_extras(sequence: i64, transition_digest: &str, receipt: Option<&str>) -> Value {
    match receipt {
        Some(receipt) => json!({
            "transitionSequence": sequence,
            "transitionDigest": transition_digest,
            "receiptVersion": 1,
            "receiptDigest": HEXLOWER.encode(&digest_bytes(RECEIPT_CODEC, receipt.as_bytes())),
        }),
        None => json!({
            "transitionSequence": sequence,
            "transitionDigest": transition_digest,
        }),
    }
}

pub(super) fn verify_state(
    connection: &Connection,
    held: &Admission,
    packet: &VerifiedEvaluationPacket,
    invocation: &VerifiedInvocation,
    state: &str,
    ended_at_ms: Option<i64>,
) -> Result<(EvaluationAttempt, Option<VerifiedLoss>), Error> {
    let lease = held_run_lease(connection, held, state, ended_at_ms)?;
    if state == "requesting" && ended_at_ms.is_none() {
        verify_no_completion(connection, held, invocation)?;
        return Ok((view(held, State::Requesting)?, None));
    }
    let ended = ended_at_ms.ok_or(Error::EvidenceUnavailable)?;
    elapsed_since_admission(held, ended)?;
    if matches!(state, "unconfirmed" | "interrupted") {
        return verify_loss_state(connection, held, invocation, lease, state, ended);
    }
    let first = transition(connection, held, SEQUENCE)?.ok_or(Error::EvidenceUnavailable)?;
    if transition(connection, held, ACCEPTANCE_SEQUENCE)?.is_some() {
        return Err(Error::EvidenceUnavailable);
    }
    let (evidence, proof, raw) = match state {
        "response_retained" | "response_invalid" => {
            let (raw, terminal) = stored_response(connection, held, invocation, ended)?;
            let proof = classify_response(raw, packet, &raw_digest(&held.identity.rubric.value)?);
            if state != state_name(proof.state)? {
                return Err(Error::EvidenceUnavailable);
            }
            (response_binding(&proof, terminal)?, proof, raw)
        }
        _ => return Err(Error::EvidenceUnavailable),
    };
    let digest = verify_transition(held, &first, SEQUENCE, state, ended, &evidence)?;
    check_event_count(connection, held, 1)?;
    let receipt = terminal_receipt(
        held,
        state,
        SEQUENCE,
        "observed_scripted_transport",
        ended,
        &digest,
    )?;
    verify_receipt(connection, held, Some((state, &receipt, ended)))?;
    verify_event(
        connection,
        held,
        first.event_sequence,
        "evaluation.request.finished",
        event_extras(SEQUENCE, &digest, Some(&receipt)),
        ended,
    )?;
    let mut attempt = view(held, proof.state)?;
    attempt.response_digest = Some((&Digest::of(RAW, raw)).into());
    attempt.parser_profile = Some(PROFILE.to_owned());
    attempt.invalid_cause = proof.invalid_cause;
    attempt.judgment = proof.judgment;
    Ok((attempt, None))
}

fn verify_transition(
    held: &Admission,
    transition: &Transition,
    sequence: i64,
    state: &str,
    at: i64,
    evidence: &Value,
) -> Result<String, Error> {
    let bytes = transition_bytes(held, sequence, at, evidence)?;
    let digest = digest_bytes(TRANSITION_CODEC, &bytes);
    if transition.sequence != sequence
        || transition.state != state
        || transition.canonicalizer != TRANSITION_CODEC
        || transition.digest != digest
        || transition.bytes != bytes
        || transition.recorded_at_ms != at
    {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(HEXLOWER.encode(&digest))
}

const FIXTURE_ACTOR: &str = "authenticated_fixture_operator";

pub(super) fn normalize_reason(input: &str) -> Result<&str, Error> {
    let reason = input.trim();
    if reason.is_empty() || reason.len() > 256 || input.chars().any(char::is_control) {
        return Err(Error::KeyConflict);
    }
    Ok(reason)
}

fn evidence_payload(transition: &Transition, tag: u64) -> Result<Value, Error> {
    let encoded: Value =
        serde_json::from_slice(&transition.bytes).map_err(|_| Error::EvidenceUnavailable)?;
    let array = encoded
        .get("evidence")
        .and_then(Value::as_array)
        .ok_or(Error::EvidenceUnavailable)?;
    match array.as_slice() {
        [found, payload] if found.as_u64() == Some(tag) && payload.is_object() => {
            Ok(payload.clone())
        }
        _ => Err(Error::EvidenceUnavailable),
    }
}

fn enrolled_at(connection: &Connection) -> Result<i64, Error> {
    Ok(connection.query_row(
        "SELECT created_at_ms FROM operator_accounts WHERE singleton=1 AND role='owner'",
        [],
        |row| row.get(0),
    )?)
}

fn verify_actor(
    connection: &Connection,
    evidence: &AcceptanceEvidence,
    at: i64,
) -> Result<(), Error> {
    if evidence.actor != FIXTURE_ACTOR
        || !evidence.confirmed
        || evidence.account_enrolled_at_ms != enrolled_at(connection)?
        || evidence.session_unlock_sequence <= 0
        || !connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM security_events WHERE sequence=?1
             AND kind='session.unlocked' AND occurred_at_ms BETWEEN ?2 AND ?3)",
            params![
                evidence.session_unlock_sequence,
                evidence.account_enrolled_at_ms,
                at
            ],
            |row| row.get::<_, bool>(0),
        )?
    {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(())
}

fn verify_loss_state(
    connection: &Connection,
    held: &Admission,
    invocation: &VerifiedInvocation,
    lease: i64,
    state: &str,
    ended: i64,
) -> Result<(EvaluationAttempt, Option<VerifiedLoss>), Error> {
    let first = transition(connection, held, SEQUENCE)?.ok_or(Error::EvidenceUnavailable)?;
    let first_at = first.recorded_at_ms;
    let loss_payload = evidence_payload(&first, 4)?;
    let cause: Option<LossCause> = loss_payload
        .get("lossCause")
        .map(|cause| serde_json::from_value(cause.clone()).map_err(|_| Error::EvidenceUnavailable))
        .transpose()?;
    let (last_observation, last) = unclosed_observation(invocation)?;
    if first_at < held.requested_at_ms
        || first_at > ended
        || (cause == Some(LossCause::LeaseExpired) && first_at < lease)
        || (cause.is_none()
            && (held.grant.accept_unclosed || last_observation != LastObservation::NoneObserved))
    {
        return Err(Error::EvidenceUnavailable);
    }
    let digest = verify_transition(
        held,
        &first,
        SEQUENCE,
        "unconfirmed",
        first_at,
        &lost_binding(held, lease, cause, &last),
    )?;
    verify_event(
        connection,
        held,
        first.event_sequence,
        "evaluation.request.unconfirmed",
        event_extras(SEQUENCE, &digest, None),
        first_at,
    )?;

    let second = transition(connection, held, ACCEPTANCE_SEQUENCE)?;
    let (attempt, acceptance) = match (state, second) {
        ("unconfirmed", None) if first_at == ended => {
            check_event_count(connection, held, 1)?;
            verify_receipt(connection, held, None)?;
            (view(held, State::Unconfirmed)?, None)
        }
        ("interrupted", Some(second))
            if held.grant.accept_unclosed && second.event_sequence > first.event_sequence =>
        {
            let evidence: AcceptanceEvidence =
                serde_json::from_value(evidence_payload(&second, 5)?)
                    .map_err(|_| Error::EvidenceUnavailable)?;
            if evidence.observed_loss_digest != digest
                || evidence.last_observation != last
                || normalize_reason(&evidence.reason).map_err(|_| Error::EvidenceUnavailable)?
                    != evidence.reason
            {
                return Err(Error::EvidenceUnavailable);
            }
            verify_actor(connection, &evidence, ended)?;
            let terminal_digest = verify_transition(
                held,
                &second,
                ACCEPTANCE_SEQUENCE,
                "interrupted",
                ended,
                &json!([5, &evidence]),
            )?;
            let receipt = terminal_receipt(
                held,
                "interrupted",
                ACCEPTANCE_SEQUENCE,
                "accepted_unclosed",
                ended,
                &terminal_digest,
            )?;
            verify_receipt(connection, held, Some(("interrupted", &receipt, ended)))?;
            verify_event(
                connection,
                held,
                second.event_sequence,
                "evaluation.request.finished",
                event_extras(ACCEPTANCE_SEQUENCE, &terminal_digest, Some(&receipt)),
                ended,
            )?;
            check_event_count(connection, held, 2)?;
            let mut attempt = view(held, State::Interrupted)?;
            attempt.accepted_unclosed = true;
            (
                attempt,
                Some(VerifiedAcceptance {
                    digest: terminal_digest,
                    reason: evidence.reason,
                    recorded_at_ms: ended,
                }),
            )
        }
        _ => return Err(Error::EvidenceUnavailable),
    };
    Ok((
        attempt,
        Some(VerifiedLoss {
            digest,
            recorded_at_ms: first_at,
            cause,
            last_observation,
            acceptance,
        }),
    ))
}

fn invocation(tx: &Transaction<'_>, held: &Admission) -> Result<VerifiedInvocation, Error> {
    verified_invocation_within(tx, held.identity.workspace, held.invocation)
        .map_err(|_| Error::EvidenceUnavailable)?
        .ok_or(Error::EvidenceUnavailable)
}

fn update_run(
    tx: &Transaction<'_>,
    held: &Admission,
    lease: i64,
    state: &str,
    now: i64,
) -> Result<(), Error> {
    let changed = tx.execute(
        "UPDATE runs SET state=?1,ended_at_ms=?2
         WHERE workspace_id=?3 AND id=?4 AND kind=?5 AND state='requesting'
           AND ended_at_ms IS NULL AND lease_expires_at_ms=?6
           AND EXISTS(SELECT 1 FROM evaluation_attempts a
             WHERE a.workspace_id=runs.workspace_id AND a.run_id=runs.id
               AND a.id=?7 AND a.invocation_id=?8 AND a.task_generation=?9)",
        params![
            state,
            now,
            held.identity.workspace.to_string(),
            held.run.to_string(),
            RUN_KIND,
            lease,
            held.attempt.to_string(),
            held.invocation.to_string(),
            held.generation.to_string(),
        ],
    )?;
    if changed != 1 {
        return Err(Error::EvidenceUnavailable);
    }
    Ok(())
}

fn close_attempt(
    tx: &Transaction<'_>,
    held: &Admission,
    lease: i64,
    state: &str,
    now: i64,
    evidence: &Value,
) -> Result<(), Error> {
    update_run(tx, held, lease, state, now)?;
    persist_transition(
        tx,
        held,
        SEQUENCE,
        state,
        now,
        evidence,
        "observed_scripted_transport",
    )
}

fn persist_transition(
    tx: &Transaction<'_>,
    held: &Admission,
    sequence: i64,
    state: &str,
    now: i64,
    evidence: &Value,
    basis: &'static str,
) -> Result<(), Error> {
    let bytes = transition_bytes(held, sequence, now, evidence)?;
    let digest = digest_bytes(TRANSITION_CODEC, &bytes);
    let digest_text = HEXLOWER.encode(&digest);
    let receipt = (state != "unconfirmed")
        .then(|| terminal_receipt(held, state, sequence, basis, now, &digest_text))
        .transpose()?;
    let event_kind = if receipt.is_some() {
        "evaluation.request.finished"
    } else {
        "evaluation.request.unconfirmed"
    };
    if let Some(receipt) = &receipt {
        tx.execute(
            "INSERT INTO receipts(workspace_id,run_id,version,outcome,receipt_json,recorded_at_ms)
             VALUES(?1,?2,1,?3,?4,?5)",
            params![
                held.identity.workspace.to_string(),
                held.run.to_string(),
                state,
                receipt,
                now
            ],
        )?;
    }
    let event = append_event(
        tx,
        held,
        event_kind,
        event_extras(sequence, &digest_text, receipt.as_deref()),
        now,
    )?;
    tx.execute(
        "INSERT INTO evaluation_attempt_transitions
         (workspace_id,attempt_id,sequence,state,canonicalizer,sha256,canonical_bytes,event_seq,recorded_at_ms)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            held.identity.workspace.to_string(),
            held.attempt.to_string(),
            sequence,
            state,
            TRANSITION_CODEC,
            &digest[..],
            bytes,
            event,
            now,
        ],
    )?;
    Ok(())
}

/// Called only after an authenticated inspection and exact-loss check in this same writer
/// transaction. End the Run locally without appending any transport observation.
pub(super) fn accept_loss(
    tx: &Transaction<'_>,
    held: &Admission,
    loss: &VerifiedLoss,
    reason: &str,
    now: i64,
) -> Result<(), Error> {
    require_held_admission(tx, held)?;
    if !held.grant.accept_unclosed
        || loss.acceptance.is_some()
        || now < loss.recorded_at_ms
        || normalize_reason(reason)? != reason
    {
        return Err(Error::EvidenceUnavailable);
    }
    held_run_lease(tx, held, "unconfirmed", Some(loss.recorded_at_ms))?;
    let (last_observation, last) = unclosed_observation(&invocation(tx, held)?)?;
    if last_observation != loss.last_observation {
        return Err(Error::EvidenceUnavailable);
    }
    let session_unlock_sequence = tx.query_row(
        "SELECT sequence FROM security_events WHERE kind='session.unlocked'
         ORDER BY sequence DESC LIMIT 1",
        [],
        |row| row.get(0),
    )?;
    let evidence = AcceptanceEvidence {
        observed_loss_digest: loss.digest.clone(),
        reason: reason.to_owned(),
        confirmed: true,
        actor: FIXTURE_ACTOR.to_owned(),
        account_enrolled_at_ms: enrolled_at(tx)?,
        session_unlock_sequence,
        last_observation: last,
    };
    verify_actor(tx, &evidence, now)?;
    let changed = tx.execute(
        "UPDATE runs SET state='interrupted',ended_at_ms=?1
         WHERE workspace_id=?2 AND id=?3 AND kind=?4 AND state='unconfirmed' AND ended_at_ms=?5
         AND EXISTS(SELECT 1 FROM evaluation_attempts a
           WHERE a.workspace_id=runs.workspace_id AND a.run_id=runs.id
             AND a.id=?6 AND a.invocation_id=?7 AND a.task_generation=?8 AND a.accept_unclosed=1)",
        params![
            now,
            held.identity.workspace.to_string(),
            held.run.to_string(),
            RUN_KIND,
            loss.recorded_at_ms,
            held.attempt.to_string(),
            held.invocation.to_string(),
            held.generation.to_string()
        ],
    )?;
    if changed != 1 {
        return Err(Error::EvidenceUnavailable);
    }
    persist_transition(
        tx,
        held,
        ACCEPTANCE_SEQUENCE,
        "interrupted",
        now,
        &json!([5, evidence]),
        "accepted_unclosed",
    )
}

pub(super) fn finish(
    tx: &Transaction<'_>,
    held: &Admission,
    packet: &VerifiedEvaluationPacket,
    response: Vec<u8>,
    now: i64,
) -> Result<(), Error> {
    require_held_admission(tx, held)?;
    let lease = held_run_lease(tx, held, "requesting", None)?;
    let opened = invocation(tx, held)?;
    verify_no_completion(tx, held, &opened)?;
    if !opened.history().is_empty() {
        return Err(Error::EvidenceUnavailable);
    }
    let elapsed_ms = elapsed_since_admission(held, now)?;
    // The private in-process peer returns a complete body on success. Its protocol maps a
    // successful reply to status 200 and has no HTTP headers. C2 records that observation only
    // after the peer returned, together with elapsed local time since durable admission.
    for (sequence, observation) in [
        (
            1,
            TransportObservation::Headers {
                status: OFFLINE_SUCCESS,
                headers: Vec::new(),
            },
        ),
        (
            2,
            TransportObservation::BodyComplete {
                bytes: response,
                elapsed_ms,
            },
        ),
    ] {
        let added = append_observation_within(
            tx,
            held.identity.workspace,
            InvocationObservationV1 {
                invocation_id: held.invocation,
                sequence,
                observation,
            },
            now,
        )
        .map_err(|_| Error::EvidenceUnavailable)?;
        if added != (Appended::Recorded { sequence }) {
            return Err(Error::EvidenceUnavailable);
        }
    }
    let stored = invocation(tx, held)?;
    let (raw, terminal) = stored_response(tx, held, &stored, now)?;
    let proof = classify_response(raw, packet, &raw_digest(&held.identity.rubric.value)?);
    close_attempt(
        tx,
        held,
        lease,
        state_name(proof.state)?,
        now,
        &response_binding(&proof, terminal)?,
    )
}

pub(super) fn mark_lost(
    tx: &Transaction<'_>,
    held: &Admission,
    now: i64,
    cause: LossCause,
) -> Result<(), Error> {
    require_held_admission(tx, held)?;
    let lease = held_run_lease(tx, held, "requesting", None)?;
    let current = invocation(tx, held)?;
    verify_no_completion(tx, held, &current)?;
    elapsed_since_admission(held, now)?;
    if cause == LossCause::LeaseExpired && now < lease {
        return Err(Error::EvidenceUnavailable);
    }
    let (_, last) = unclosed_observation(&current)?;
    close_attempt(
        tx,
        held,
        lease,
        "unconfirmed",
        now,
        &lost_binding(held, lease, Some(cause), &last),
    )
}
