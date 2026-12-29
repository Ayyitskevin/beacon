//! Inspect one cited record. No current Completion proves who performed work,
//! even when every condition reads Met. There is no count or selection here.
use rusqlite::{Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    EvidenceUnavailable, LeadHistory, LeadPolicy, MissionLeadIdentity,
    MissionLeadRequirementsError, MissionLeadState, MissionNotFound, identity_of, read,
    verified_records,
};
use crate::{
    CompletionActor, CompletionDisposition, ConditionOutcome, MissionService,
    TrackRecordEvidenceKind,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MissionLeadEvidence {
    pub target: MissionLeadIdentity,
    pub source: MissionLeadIdentity,
    pub resident_id: Uuid,
    pub admission_configuration_id: Uuid,
    pub current_configuration_id: Uuid,
    pub policy_revision: u32,
    pub minimum_count: u32,
    pub target_admission_event: u64,
    pub source_admission_event: u64,
    #[serde(deserialize_with = "Option::deserialize")]
    pub completion: Option<LeadEvidenceCompletion>,
}

/// A verified Operator recording, stripped of notes, provider data and unrelated work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeadEvidenceCompletion {
    pub completion_id: Uuid,
    pub digest: String,
    pub recorded_event: u64,
    pub disposition: CompletionDisposition,
    pub accountable_resident_id: Uuid,
    pub accountable_configuration_id: Uuid,
    pub outcomes: Vec<ConditionOutcome>,
}

impl MissionService {
    /// Inspect exactly one other Mission under the same Project. The caller
    /// supplies no history, roster, Policy, event boundary or qualification.
    pub fn inspect_lead_evidence(
        &self,
        mission_id: Uuid,
        resident_id: Uuid,
        source_mission_id: Uuid,
    ) -> Result<MissionLeadEvidence, MissionLeadRequirementsError> {
        self.accounts.with_authenticated_store(|connection, _| {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
            let result = compare(
                &tx,
                self.workspace_id,
                mission_id,
                resident_id,
                source_mission_id,
            )?;
            tx.commit()?;
            Ok(result)
        })
    }
}

fn compare(
    tx: &Transaction<'_>,
    workspace: Uuid,
    mission_id: Uuid,
    resident_id: Uuid,
    source_mission_id: Uuid,
) -> Result<MissionLeadEvidence, MissionLeadRequirementsError> {
    if mission_id == source_mission_id {
        return Err(MissionNotFound);
    }
    let target = read(tx, workspace, mission_id)?;
    let MissionLeadState::Requirements {
        policy, members, ..
    } = target.state
    else {
        return Err(EvidenceUnavailable);
    };
    let member = members
        .iter()
        .find(|m| m.resident_id == resident_id)
        .ok_or(MissionNotFound)?;
    let (LeadPolicy::Aligned { revision, .. }, LeadHistory::HistoryUnavailable { minimum_count }) = (
        &policy,
        policy.history(TrackRecordEvidenceKind::MissionOutcome),
    ) else {
        return Err(EvidenceUnavailable);
    };
    let (source, record) = verified_records(
        tx,
        workspace,
        source_mission_id,
        Some(target.identity.project_id),
    )?;
    let target_admission_event = admission_event(tx, workspace, mission_id)?;
    let source_admission_event = admission_event(tx, workspace, source_mission_id)?;
    let completion = if let Some(record) = record {
        // Recheck the exact historical pair. The Operator can name someone
        // other than the candidate, but cannot bind a different configuration.
        let CompletionActor::Operator = record.actor;
        if !source.members.iter().any(|member| {
            member.resident_id == record.accountable_resident_id
                && member.admission_configuration_id == record.accountable_resident_configuration_id
        }) {
            return Err(EvidenceUnavailable);
        }
        // The reporting boundary can predate admission while the recording
        // follows it. Only the unique, already verified recording orders it.
        let recorded_event: i64 = tx.query_row(
            "SELECT sequence FROM events WHERE workspace_id=?1 AND kind='mission.completed'
             AND json_extract(payload_json, '$.missionId')=?2",
            params![workspace.to_string(), source_mission_id.to_string()],
            |row| row.get(0),
        )?;
        let recorded_event = u64::try_from(recorded_event).map_err(|_| EvidenceUnavailable)?;
        if recorded_event <= source_admission_event || recorded_event == target_admission_event {
            return Err(EvidenceUnavailable);
        }
        Some(LeadEvidenceCompletion {
            completion_id: record.completion_id,
            digest: record.digest().map_err(|_| EvidenceUnavailable)?.value,
            recorded_event,
            disposition: record.disposition,
            accountable_resident_id: record.accountable_resident_id,
            accountable_configuration_id: record.accountable_resident_configuration_id,
            outcomes: record
                .condition_results
                .iter()
                .map(|result| result.outcome)
                .collect(),
        })
    } else {
        None
    };
    Ok(MissionLeadEvidence {
        target: target.identity,
        source: identity_of(&source),
        resident_id,
        admission_configuration_id: member.admission_configuration_id,
        current_configuration_id: member.current_configuration_id,
        minimum_count,
        policy_revision: *revision,
        target_admission_event,
        source_admission_event,
        completion,
    })
}

// The owner proved uniqueness and payload equality in this transaction.
fn admission_event(
    tx: &Transaction<'_>,
    workspace: Uuid,
    mission: Uuid,
) -> Result<u64, MissionLeadRequirementsError> {
    let event: i64 = tx.query_row(
        "SELECT sequence FROM events WHERE workspace_id=?1 AND kind='mission.admitted'
         AND json_extract(payload_json, '$.mission.id')=?2",
        params![workspace.to_string(), mission.to_string()],
        |row| row.get(0),
    )?;
    let event = u64::try_from(event).map_err(|_| EvidenceUnavailable)?;
    if event == 0 {
        return Err(EvidenceUnavailable);
    }
    Ok(event)
}
