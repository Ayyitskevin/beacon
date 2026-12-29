//! A point-in-time explanation for one admitted Mission. The Operator can inspect
//! what the rule requires. No selection, funding, reservation or authority is inferred.

use std::collections::{HashMap, HashSet};
use std::fmt;

use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    MissionService, MissionView, mission_within_context_read_limits, verified_mission_admission,
};
use crate::local_model_activation::verified_activation_chain_within;
use crate::mission_completion_store::{
    verified_completion_with_event_bytes, verified_full_completion_for_mission_within,
};
use crate::project::{check_project_read_limits, verified_current_charter_after_limits};
use crate::project_policy::verified_lead_policy_within;
use crate::resident_configuration::{
    configuration_within_context_read_limits, verified_current_configuration_within,
};
use crate::resident_lifecycle::{
    lifecycle_within_context_read_limits, verified_resident_lifecycle_within,
};
use crate::{
    BeaconCapability, BudgetBoundary, CompletionDisposition, CompletionSupersedes,
    LocalModelActivationState, MissionCompletionV1, OperatorAccountError, ResidentLifecycle,
    TeamLeadSelectionPolicy, TrackRecordEvidenceKind,
};

pub(crate) mod evidence;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MissionLeadIdentity {
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    pub mission_id: Uuid,
    pub admitted_charter_revision: u32,
    pub team_id: Uuid,
}

/// Read-only facts. A recorded activation says nothing about a running model.
/// Availability, conflicts, independence and selection remain unevaluated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissionLeadRequirements {
    pub identity: MissionLeadIdentity,
    pub state: MissionLeadState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MissionLeadState {
    Closed {
        completion_id: Uuid,
        disposition: CompletionDisposition,
    },
    /// No recorded completion at the time of this read. Work might already have started.
    Requirements {
        current_charter_revision: u32,
        admitted_charter_current: bool,
        budget_boundary: BudgetBoundary,
        policy: LeadPolicy,
        members: Vec<LeadMember>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeadPolicy {
    Unpublished,
    /// The rule may be current for the Project but no longer match this Mission.
    Misaligned {
        revision: u32,
        charter_revision: u32,
        applies_to_current_charter: bool,
    },
    Aligned {
        revision: u32,
        charter_revision: u32,
        rule: TeamLeadSelectionPolicy,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum LeadHistory {
    RuleUnavailable,
    NoThreshold,
    HistoryUnavailable { minimum_count: u32 },
}

impl LeadPolicy {
    /// Report one requirement. Beacon has no attributable history count for this read.
    pub fn history(&self, kind: TrackRecordEvidenceKind) -> LeadHistory {
        let Self::Aligned { rule, .. } = self else {
            return LeadHistory::RuleUnavailable;
        };
        match rule
            .track_record_requirements
            .iter()
            .find(|r| r.evidence_kind == kind)
        {
            Some(r) => LeadHistory::HistoryUnavailable {
                minimum_count: r.minimum_count,
            },
            None => LeadHistory::NoThreshold,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeadMember {
    pub resident_id: Uuid,
    pub admission_configuration_id: Uuid,
    pub current_configuration_id: Uuid,
    pub configuration_changed: bool,
    pub lifecycle: ResidentLifecycle,
    pub binding: LeadBinding,
    pub capabilities: LeadCapabilityComparison,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum LeadBinding {
    Cleared,
    Configured {
        activation_id: Uuid,
        latest_activation_id: Uuid,
        latest_state: LocalModelActivationState,
        superseded: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    content = "values",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum LeadCapabilityComparison {
    /// An empty list means that the configured set covers the rule, never that the member qualifies.
    Missing(Vec<BeaconCapability>),
    Unavailable(Vec<LeadComparisonGap>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum LeadComparisonGap {
    PolicyUnpublished,
    AdmissionCharterChanged,
    PolicyCharterChanged,
    ConfigurationChanged,
    ConfigurationCleared,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MissionLeadRequirementsError {
    SessionRequired,
    MissionNotFound,
    EvidenceUnavailable,
}

use MissionLeadRequirementsError::{EvidenceUnavailable, MissionNotFound};

impl fmt::Display for MissionLeadRequirementsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::SessionRequired => "An active Operator session is required.",
            Self::MissionNotFound => "Mission not found.",
            Self::EvidenceUnavailable => "The Mission Lead evidence could not be verified.",
        })
    }
}

impl std::error::Error for MissionLeadRequirementsError {}

impl From<OperatorAccountError> for MissionLeadRequirementsError {
    fn from(error: OperatorAccountError) -> Self {
        match error {
            OperatorAccountError::NotAuthenticated => Self::SessionRequired,
            _ => EvidenceUnavailable,
        }
    }
}

impl From<rusqlite::Error> for MissionLeadRequirementsError {
    fn from(_: rusqlite::Error) -> Self {
        EvidenceUnavailable
    }
}

impl MissionService {
    /// Explain the current requirements against the immutable admission roster.
    /// Excess Workspace history can make even a small Mission unavailable.
    pub fn lead_requirements(
        &self,
        mission_id: Uuid,
    ) -> Result<MissionLeadRequirements, MissionLeadRequirementsError> {
        self.accounts.with_authenticated_store(|connection, _| {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
            let result = read(&tx, self.workspace_id, mission_id)?;
            tx.commit()?;
            Ok(result)
        })
    }
}

fn read(
    tx: &Transaction<'_>,
    workspace: Uuid,
    mission_id: Uuid,
) -> Result<MissionLeadRequirements, MissionLeadRequirementsError> {
    let (mission, completion) = verified_records(tx, workspace, mission_id, None)?;
    let identity = identity_of(&mission);
    if let Some(record) = completion {
        return Ok(MissionLeadRequirements {
            identity,
            state: MissionLeadState::Closed {
                completion_id: record.completion_id,
                disposition: record.disposition,
            },
        });
    }
    let charter = verified_current_charter_after_limits(tx, workspace, mission.project_id)
        .map_err(|_| EvidenceUnavailable)?;
    if mission.charter_revision > charter.revision {
        return Err(EvidenceUnavailable);
    }
    let admitted_charter_current = mission.charter_revision == charter.revision;
    let publication =
        verified_lead_policy_within(tx, workspace, mission.project_id, charter.revision)
            .map_err(|_| EvidenceUnavailable)?;
    reject_alternate_id(
        tx,
        workspace,
        "project.policy_published",
        "$.policy.projectId",
        mission.project_id,
    )?;
    let policy = match publication {
        None => LeadPolicy::Unpublished,
        Some(p) if admitted_charter_current && p.applies_to_current_charter => {
            LeadPolicy::Aligned {
                revision: p.revision,
                charter_revision: p.charter_revision,
                rule: p.team_lead_selection,
            }
        }
        Some(p) => LeadPolicy::Misaligned {
            revision: p.revision,
            charter_revision: p.charter_revision,
            applies_to_current_charter: p.applies_to_current_charter,
        },
    };
    let members = read_members(tx, &mission, &policy, admitted_charter_current)?;
    Ok(MissionLeadRequirements {
        identity,
        state: MissionLeadState::Requirements {
            current_charter_revision: charter.revision,
            admitted_charter_current,
            budget_boundary: charter.budget_boundary,
            policy,
            members,
        },
    })
}

fn identity_of(mission: &MissionView) -> MissionLeadIdentity {
    MissionLeadIdentity {
        workspace_id: mission.workspace_id,
        mission_id: mission.id,
        project_id: mission.project_id,
        team_id: mission.team_id,
        admitted_charter_revision: mission.charter_revision,
    }
}

// Both views require the same bounded admission and recording proofs. A source
// is historical, so never reinterpret it through its members' present bindings.
fn verified_records(
    tx: &Transaction<'_>,
    workspace: Uuid,
    mission_id: Uuid,
    expected_project: Option<Uuid>,
) -> Result<(MissionView, Option<MissionCompletionV1>), MissionLeadRequirementsError> {
    if !mission_within_context_read_limits(tx, workspace, mission_id)
        .map_err(|_| EvidenceUnavailable)?
    {
        return Err(EvidenceUnavailable);
    }
    #[cfg(test)]
    tests::after_mission_read(workspace, mission_id);
    reject_alternate_id(
        tx,
        workspace,
        "mission.admitted",
        "$.mission.id",
        mission_id,
    )?;
    let admission =
        verified_mission_admission(tx, workspace, mission_id).map_err(|_| EvidenceUnavailable)?;
    if let Some(mission) = &admission {
        // Reject a verified foreign admission before following its Project
        // history or Completion. Those limits cannot affect this comparison.
        if expected_project.is_some_and(|id| id != mission.project_id) {
            return Err(MissionNotFound);
        }
    }
    reject_alternate_id(
        tx,
        workspace,
        "mission.completed",
        "$.missionId",
        mission_id,
    )?;
    if let Some(mission) = &admission {
        // The full completion proof collects these texts. Verify their count
        // against the bounded admission before it can read the projection.
        super::verify_mission_success_conditions(
            tx,
            workspace,
            mission_id,
            &mission.success_conditions,
        )
        .map_err(|_| EvidenceUnavailable)?;
        // The completion owner loads the creation Event and Charter even when
        // this read will return Closed without assessing the current Charter.
        check_project_read_limits(tx, workspace, mission.project_id)
            .map_err(|_| EvidenceUnavailable)?;
        reject_alternate_id(
            tx,
            workspace,
            "project.created",
            "$.project.id",
            mission.project_id,
        )?;
        reject_alternate_id(
            tx,
            workspace,
            "project.charter_revised",
            "$.project_id",
            mission.project_id,
        )?;
    }
    check_completion_scope(
        tx,
        workspace,
        mission_id,
        admission.as_ref().map(|m| m.project_id),
    )?;
    // Also run this for an absent admission. Orphan completion evidence must
    // never be reported as an ordinary missing Mission.
    #[cfg(test)]
    tests::FULL_PROOF.set(Some(mission_id));
    let completion = verified_full_completion_for_mission_within(tx, workspace, mission_id)
        .map_err(|_| EvidenceUnavailable)?;
    let Some(mission) = admission else {
        let orphan: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM events WHERE workspace_id = ?1 AND kind = 'mission.admitted'
                     AND json_extract(payload_json, '$.mission.id') = ?2)
                 OR EXISTS(SELECT 1 FROM mission_admission_members WHERE workspace_id=?1 AND mission_id=?2)
                 OR EXISTS(SELECT 1 FROM mission_success_conditions WHERE workspace_id=?1 AND mission_id=?2)",
            params![workspace.to_string(), mission_id.to_string()], |r| r.get(0),
        )?;
        return Err(if orphan {
            EvidenceUnavailable
        } else {
            MissionNotFound
        });
    };
    if let Some(record) = &completion {
        check_recording_event(tx, record)?;
    }
    Ok((mission, completion))
}

// Owners look up a single canonical text value. Inspect every occurrence
// of the lookup key before trusting that scalar. A repeated parent or leaf
// can otherwise hide the selected ID. Unrelated payloads stay in SQLite.
fn reject_alternate_id(
    tx: &Transaction<'_>,
    workspace: Uuid,
    kind: &str,
    field: &str,
    id: Uuid,
) -> Result<(), MissionLeadRequirementsError> {
    // The owner selectors are either $.field or $.object.field. A left
    // join counts a repeated parent even when it has no matching child.
    let path = field.strip_prefix("$.").ok_or(EvidenceUnavailable)?;
    let (root, leaf) = match path.split_once('.') {
        None => (path, None),
        Some((root, leaf)) if !leaf.contains('.') => (root, Some(leaf)),
        _ => return Err(EvidenceUnavailable),
    };
    let conflict: bool = tx
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM events AS e
             WHERE e.workspace_id=:workspace AND e.kind=:kind
               AND EXISTS(
                 SELECT count(*) FROM json_each(e.payload_json) AS parent
                 LEFT JOIN json_each(CASE WHEN :leaf IS NOT NULL AND parent.type='object'
                                          THEN parent.value ELSE '{}' END) AS child
                   ON child.key=:leaf
                 WHERE parent.key=:root
                 HAVING max((CASE WHEN :leaf IS NULL THEN parent.atom ELSE child.atom END)
                            COLLATE NOCASE IN (:id, :simple, :braced, :urn))
                    AND (count(*) <> 1 OR json_extract(e.payload_json, :field) IS NOT :id)))",
        )?
        .query_row(
            rusqlite::named_params! {
                ":workspace": workspace.to_string(),
                ":kind": kind,
                ":root": root,
                ":leaf": leaf,
                ":field": field,
                ":id": id.to_string(),
                ":simple": id.simple().to_string(),
                ":braced": id.braced().to_string(),
                ":urn": id.urn().to_string(),
            },
            |r| r.get(0),
        )?;
    if conflict {
        return Err(EvidenceUnavailable);
    }
    Ok(())
}

// The completion owner follows the Project and any predecessor before it
// detects a contradiction. Do not let it leave the bounded admission. This
// check only refuses inconsistent inputs. The owner still proves the record.
fn check_completion_scope(
    tx: &Transaction<'_>,
    workspace: Uuid,
    mission: Uuid,
    project: Option<Uuid>,
) -> Result<(), MissionLeadRequirementsError> {
    let orphan: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM mission_completion_conditions AS child
         WHERE child.workspace_id=?1 AND child.mission_id=?2 AND NOT EXISTS(
             SELECT 1 FROM mission_completions AS parent
             WHERE parent.workspace_id=child.workspace_id AND parent.mission_id=child.mission_id
               AND parent.digest_value=child.completion_digest))",
        params![workspace.to_string(), mission.to_string()],
        |r| r.get(0),
    )?;
    if orphan {
        return Err(EvidenceUnavailable);
    }

    // Migration 0026 and the v1 codec allow one record per Mission and at
    // most 65,536 bytes. No same-Mission predecessor can coexist with it.
    let mut stmt = tx.prepare(
        "SELECT project_id=?3, CASE WHEN length(canonical_bytes)<=65536 THEN canonical_bytes END
         FROM mission_completions WHERE workspace_id=?1 AND mission_id=?2 LIMIT 2",
    )?;
    let mut rows = stmt.query(params![
        workspace.to_string(),
        mission.to_string(),
        project.map(|id| id.to_string()),
    ])?;
    if let Some(row) = rows.next()? {
        let Some(project) = project else {
            return Err(EvidenceUnavailable);
        };
        let matching_project: bool = row.get(0)?;
        let bytes: Vec<u8> = row.get(1)?;
        let record =
            MissionCompletionV1::from_canonical_bytes(&bytes).map_err(|_| EvidenceUnavailable)?;
        if !matching_project
            || record.workspace_id != workspace
            || record.mission_id != mission
            || record.project_id != project
            || record.supersedes != CompletionSupersedes::None
            || rows.next()?.is_some()
        {
            return Err(EvidenceUnavailable);
        }
    }
    Ok(())
}

fn check_recording_event(
    tx: &Transaction<'_>,
    record: &MissionCompletionV1,
) -> Result<(), MissionLeadRequirementsError> {
    reject_alternate_id(
        tx,
        record.workspace_id,
        "mission.completed",
        "$.completionId",
        record.completion_id,
    )?;
    let digest = record.digest().map_err(|_| EvidenceUnavailable)?;
    // The Mission proof establishes one Event by Mission. Its digest or
    // completion ID must not appear in another Event under a different Mission.
    // Count first, before the recording owner collects the matching payloads.
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM events WHERE workspace_id=?1 AND kind='mission.completed'
         AND EXISTS(SELECT 1 FROM json_each(payload_json)
                    WHERE (key='digestValue' AND atom=?2) OR (key='completionId' AND atom=?3))",
        params![
            record.workspace_id.to_string(),
            digest.value,
            record.completion_id.to_string()
        ],
        |r| r.get(0),
    )?;
    if count != 1 {
        return Err(EvidenceUnavailable);
    }
    // Only the recording proof also compares occurred_at_ms to the record.
    verified_completion_with_event_bytes(tx, record.workspace_id, &digest.value)
        .map_err(|_| EvidenceUnavailable)?
        .ok_or(EvidenceUnavailable)?;
    Ok(())
}

fn read_members(
    connection: &Connection,
    mission: &MissionView,
    policy: &LeadPolicy,
    admitted_charter_current: bool,
) -> Result<Vec<LeadMember>, MissionLeadRequirementsError> {
    let workspace = mission.workspace_id;
    check_event_limits(connection, workspace)?;
    let mut resources = HashSet::new();
    let mut members = Vec::with_capacity(mission.members.len());
    for admitted in &mission.members {
        let resident_id = admitted.resident_id;
        if !lifecycle_within_context_read_limits(connection, workspace, resident_id)
            .map_err(|_| EvidenceUnavailable)?
            || !configuration_within_context_read_limits(connection, workspace, resident_id)
                .map_err(|_| EvidenceUnavailable)?
        {
            return Err(EvidenceUnavailable);
        }
        let resident = verified_resident_lifecycle_within(connection, workspace, resident_id)
            .map_err(|_| EvidenceUnavailable)?;
        let current = verified_current_configuration_within(connection, workspace, resident_id)
            .map_err(|_| EvidenceUnavailable)?;
        let configuration_changed = current.id != admitted.admission_configuration_id;
        let binding = match &current.binding {
            Some(binding) => {
                let (configured, latest) =
                    verified_activation_chain_within(connection, workspace, binding.activation_id)
                        .map_err(|_| EvidenceUnavailable)?;
                resources.insert(ResourceKey {
                    endpoint: configured.binding.endpoint,
                    model_name: configured.binding.model_name,
                });
                LeadBinding::Configured {
                    activation_id: configured.id,
                    latest_activation_id: latest.id,
                    latest_state: latest.state,
                    superseded: configured.id != latest.id,
                }
            }
            None => LeadBinding::Cleared,
        };
        let mut gaps = Vec::new();
        if !admitted_charter_current {
            gaps.push(LeadComparisonGap::AdmissionCharterChanged);
        }
        match policy {
            LeadPolicy::Unpublished => gaps.push(LeadComparisonGap::PolicyUnpublished),
            LeadPolicy::Misaligned {
                applies_to_current_charter: false,
                ..
            } => gaps.push(LeadComparisonGap::PolicyCharterChanged),
            _ => {}
        }
        if configuration_changed {
            gaps.push(LeadComparisonGap::ConfigurationChanged);
        }
        if current.binding.is_none() {
            gaps.push(LeadComparisonGap::ConfigurationCleared);
        }
        let capabilities = match (policy, &current.binding) {
            (LeadPolicy::Aligned { rule, .. }, Some(binding)) if !configuration_changed => {
                LeadCapabilityComparison::Missing(
                    rule.required_capabilities
                        .iter()
                        .copied()
                        .filter(|c| !binding.capabilities.contains(c))
                        .collect(),
                )
            }
            _ => LeadCapabilityComparison::Unavailable(gaps),
        };
        members.push(LeadMember {
            resident_id,
            admission_configuration_id: admitted.admission_configuration_id,
            current_configuration_id: current.id,
            configuration_changed,
            lifecycle: resident.lifecycle,
            binding,
            capabilities,
        });
    }
    verify_member_events(connection, mission, resources)?;
    Ok(members)
}

// The owner proofs find the exact Event for every stored decision. Also walk the
// Events in reverse relation. A missing last decision must not expose an older state.
const OWNER_KINDS: &str = "'resident.activated','resident.suspended','resident.reactivated',
    'resident.retired','resident.configuration_set','resident.configuration_cleared',
    'local_model.activated','local_model.deactivated'";

fn check_event_limits(
    connection: &Connection,
    workspace: Uuid,
) -> Result<(), MissionLeadRequirementsError> {
    let (count, total, largest): (i64, i64, i64) = connection.query_row(
        &format!(
            "SELECT count(*), coalesce(sum(length(CAST(payload_json AS BLOB))),0),
                  coalesce(max(length(CAST(payload_json AS BLOB))),0)
                  FROM events WHERE workspace_id=?1 AND kind IN ({OWNER_KINDS})"
        ),
        [workspace.to_string()],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if count > 10_000 || total > 16 * 1024 * 1024 || largest > 65_536 {
        return Err(EvidenceUnavailable);
    }
    Ok(())
}

// Capture only the identifiers from bounded, owner-verified histories. Keep seen
// IDs until the end. A duplicate could name an unrelated subject the second time.
#[derive(Default)]
struct Decisions(HashMap<Uuid, bool>);

impl Decisions {
    fn expect(
        &mut self,
        connection: &Connection,
        sql: &str,
        values: impl rusqlite::Params,
    ) -> Result<(), MissionLeadRequirementsError> {
        let mut statement = connection.prepare_cached(sql)?;
        for row in statement.query_map(values, |r| r.get::<_, String>(0))? {
            // Event owners look up canonical text. That exact key must name
            // the decision whose history passed the limits above.
            let stored = row?;
            let id = Uuid::parse_str(&stored).map_err(|_| EvidenceUnavailable)?;
            if stored != id.to_string() || self.0.insert(id, false).is_some() {
                return Err(EvidenceUnavailable);
            }
        }
        Ok(())
    }

    fn selected(
        &mut self,
        id: Uuid,
        predecessor: Option<Uuid>,
        subject_in_scope: bool,
    ) -> Result<bool, MissionLeadRequirementsError> {
        // A later decision can be absent from the projection. Its Event
        // still touches this chain if it names a selected predecessor.
        let linked = predecessor.is_some_and(|prior| self.0.contains_key(&prior));
        match (self.0.get_mut(&id), subject_in_scope) {
            (None, false) if !linked => Ok(false),
            (Some(seen), true) if !*seen => {
                *seen = true;
                Ok(true)
            }
            _ => Err(EvidenceUnavailable),
        }
    }

    fn complete(&self) -> bool {
        self.0.values().all(|seen| *seen)
    }
}

// Decode only lookup keys here. Typed fields reject duplicate or unreadable
// subjects. Selected Events still go to their owner as the original payload.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ResidentEvent {
    decision: ResidentSubject,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResidentSubject {
    id: Uuid,
    resident_id: Uuid,
    predecessor_id: Option<Uuid>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ActivationEvent {
    activation: ActivationSubject,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivationSubject {
    id: Uuid,
    binding: ResourceKey,
    predecessor_id: Option<Uuid>,
}

#[derive(serde::Deserialize, Eq, PartialEq, Hash)]
#[serde(rename_all = "camelCase")]
struct ResourceKey {
    endpoint: String,
    model_name: String,
}

impl ResourceKey {
    // Check only the two owner lookup fields before treating a resource as
    // unrelated. Full decision validation stays with the activation owner.
    fn readable(&self) -> bool {
        self.endpoint
            .strip_prefix("http://")
            .and_then(|authority| authority.parse().ok())
            .and_then(|addr| crate::LocalModelEndpoint::new(addr).ok())
            .is_some_and(|endpoint| endpoint.base_url() == self.endpoint)
            && !self.model_name.is_empty()
            && self.model_name.trim() == self.model_name
            && self.model_name.chars().count() <= 256
            && !self.model_name.chars().any(char::is_control)
    }
}

fn verify_member_events(
    connection: &Connection,
    mission: &MissionView,
    resources: HashSet<ResourceKey>,
) -> Result<(), MissionLeadRequirementsError> {
    let workspace = mission.workspace_id;
    let mut residents = HashSet::new();
    let mut lifecycle = Decisions::default();
    let mut configuration = Decisions::default();
    let mut activation = Decisions::default();
    for member in &mission.members {
        let id = member.resident_id;
        residents.insert(id);
        lifecycle.expect(
            connection,
            "SELECT id FROM resident_lifecycle_decisions WHERE workspace_id=?1 AND resident_id=?2",
            params![workspace.to_string(), id.to_string()],
        )?;
        configuration.expect(connection,
            "SELECT id FROM resident_configuration_decisions WHERE workspace_id=?1 AND resident_id=?2",
            params![workspace.to_string(), id.to_string()])?;
    }
    for key in &resources {
        activation.expect(connection,
            "SELECT id FROM local_model_activation_decisions WHERE workspace_id=?1 AND endpoint=?2 AND model_name=?3",
            params![workspace.to_string(), key.endpoint, key.model_name])?;
    }

    let mut statement = connection.prepare(&format!(
        "SELECT kind, occurred_at_ms, payload_json FROM events
         WHERE workspace_id=?1 AND kind IN ({OWNER_KINDS})"
    ))?;
    let mut rows = statement.query([workspace.to_string()])?;
    while let Some(row) = rows.next()? {
        let kind: String = row.get(0)?;
        let occurred = || u64::try_from(row.get::<_, i64>(1)?).map_err(|_| EvidenceUnavailable);
        let payload: String = row.get(2)?;
        match kind.as_str() {
            "local_model.activated" | "local_model.deactivated" => {
                let ActivationEvent { activation: key } =
                    serde_json::from_str(&payload).map_err(|_| EvidenceUnavailable)?;
                if !key.binding.readable() {
                    return Err(EvidenceUnavailable);
                }
                if activation.selected(
                    key.id,
                    key.predecessor_id,
                    resources.contains(&key.binding),
                )? {
                    let state = if kind == "local_model.activated" {
                        LocalModelActivationState::Active
                    } else {
                        LocalModelActivationState::Inactive
                    };
                    #[cfg(test)]
                    tests::ACTIVATION_PROOFS.set(tests::ACTIVATION_PROOFS.get() + 1);
                    crate::local_model_activation::verify_activation_event(
                        connection,
                        workspace,
                        occurred()?,
                        state,
                        &payload,
                    )
                    .map_err(|_| EvidenceUnavailable)?;
                }
            }
            _ => {
                let ResidentEvent { decision } =
                    serde_json::from_str(&payload).map_err(|_| EvidenceUnavailable)?;
                let selected = residents.contains(&decision.resident_id);
                if matches!(
                    kind.as_str(),
                    "resident.configuration_set" | "resident.configuration_cleared"
                ) {
                    if configuration.selected(decision.id, decision.predecessor_id, selected)? {
                        let state = if kind == "resident.configuration_set" {
                            crate::ResidentConfigurationState::Configured
                        } else {
                            crate::ResidentConfigurationState::Cleared
                        };
                        crate::resident_configuration::verify_configuration_event(
                            connection,
                            workspace,
                            occurred()?,
                            state,
                            &payload,
                        )
                        .map_err(|_| EvidenceUnavailable)?;
                    }
                } else if lifecycle.selected(decision.id, decision.predecessor_id, selected)? {
                    crate::resident_lifecycle::verify_lifecycle_event(
                        connection,
                        workspace,
                        occurred()?,
                        &kind,
                        &payload,
                    )
                    .map_err(|_| EvidenceUnavailable)?;
                }
            }
        }
    }
    if !lifecycle.complete() || !configuration.complete() || !activation.complete() {
        return Err(EvidenceUnavailable);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        AccessOrigin, AutonomyProfile, LocalModelActivationService, LocalModelEndpoint,
        MissionDraft, MissionMemberDraft, OperatorAccountService, OperatorSessionPhase,
        ProjectCharterDraft, ProjectDraft, ProjectPolicyDraft, ProjectPolicyService,
        ProjectService, ProviderFeature, ResidentConfigurationService, ResidentLifecycleService,
        SecretString, StarterOrganizationService, StarterResidentDraft, StarterRole, StartupConfig,
        Supervisor, TeamDraft, TeamLeadAmbiguityRule, TeamLeadAvailabilityRule,
        TeamLeadConflictRule, TeamMemberDraft, TeamService, TrackRecordRequirement,
    };
    use BeaconCapability::{ArtifactProduce, WorkCoordinateMission, WorkCreateMission};
    use std::cell::Cell;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{Ipv4Addr, TcpListener};
    use std::path::PathBuf;
    use std::sync::Arc;

    // A one-shot writer on this test's thread only, keyed to this exact fixture.
    // The public query takes its own snapshot. The hook never reads on its behalf.
    struct Publication {
        workspace: Uuid,
        mission: Uuid,
        project: Uuid,
        writer: ProjectPolicyService,
    }

    thread_local! {
        static PENDING: Cell<Option<Publication>> = const { Cell::new(None) };
        pub(super) static FULL_PROOF: Cell<Option<Uuid>> = const { Cell::new(None) };
        pub(super) static ACTIVATION_PROOFS: Cell<usize> = const { Cell::new(0) };
    }

    pub(super) fn after_mission_read(workspace: Uuid, mission: Uuid) {
        let Some(change) = PENDING.take() else { return };
        assert_eq!((workspace, mission), (change.workspace, change.mission));
        let next = change
            .writer
            .publish(change.project, 1, Some(1), policy(true))
            .unwrap();
        assert_eq!(next.revision, 2);
        assert_eq!(change.writer.current(change.project).unwrap(), Some(next));
        eprintln!("LEAD_WRITER_COMMITTED revision=2");
    }

    fn policy(extra: bool) -> ProjectPolicyDraft {
        let mut required_capabilities = vec![WorkCoordinateMission];
        if extra {
            required_capabilities.push(ArtifactProduce);
        }
        ProjectPolicyDraft {
            team_lead_selection: TeamLeadSelectionPolicy {
                required_capabilities,
                availability_rule: TeamLeadAvailabilityRule::CurrentTeamEligibility,
                conflict_rule: TeamLeadConflictRule::RequireNoDeclaredConflict,
                ambiguity_rule: TeamLeadAmbiguityRule::RequireOperatorDecision,
                track_record_requirements: vec![TrackRecordRequirement {
                    evidence_kind: TrackRecordEvidenceKind::MissionOutcome,
                    minimum_count: 1,
                }],
            },
        }
    }

    // This unit test needs the private reader connection. Build its independent
    // fixture through the same public owners as the integration cases.
    struct Store(PathBuf);
    impl Drop for Store {
        fn drop(&mut self) {
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{suffix}", self.0.display()));
            }
        }
    }

    fn activation(accounts: &Arc<OperatorAccountService>, workspace: Uuid) -> Uuid {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let endpoint = LocalModelEndpoint::new(listener.local_addr().unwrap()).unwrap();
        let digest = "a1".repeat(32);
        let tags = serde_json::json!({"models":[{"name":"fixture:1","model":"fixture:1",
            "size":4096,"modified_at":"2026-08-14T14:38:20.13373148-04:00","digest":digest,
            "details":{"format":"gguf","family":"fixture","parameter_size":"1B","quantization_level":"Q4"}}]}).to_string();
        let inspector = std::thread::spawn(move || {
            for _ in 0..2 {
                for (request, body) in [
                    ("GET /api/tags", tags.as_str()),
                    ("POST /api/show", r#"{"capabilities":["completion"]}"#),
                    ("GET /api/tags", &tags),
                ] {
                    let (mut stream, _) = listener.accept().unwrap();
                    let mut input = BufReader::new(&stream);
                    let mut headers = input.by_ref().lines().map(Result::unwrap);
                    assert!(headers.next().unwrap().starts_with(request));
                    let mut size = 0;
                    for header in headers.take_while(|h| !h.is_empty()) {
                        if let Some((name, value)) = header.split_once(':')
                            && name.eq_ignore_ascii_case("content-length")
                        {
                            size = value.trim().parse::<usize>().unwrap();
                        }
                    }
                    input.read_exact(&mut vec![0; size]).unwrap();
                    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
                }
            }
        });
        let models = LocalModelActivationService::new(accounts.clone(), workspace, endpoint);
        let review = models.inspect("fixture:1", &digest).unwrap();
        let id = models
            .activate(review, vec![ProviderFeature::Completion])
            .unwrap()
            .id;
        inspector.join().unwrap();
        id
    }

    fn project(
        accounts: &Arc<OperatorAccountService>,
        workspace: Uuid,
        name: &str,
    ) -> crate::ProjectView {
        ProjectService::new(accounts.clone(), workspace)
            .create(ProjectDraft {
                name: name.into(),
                charter: ProjectCharterDraft {
                    purpose: "Read one snapshot.".into(),
                    desired_outcomes: vec!["Compare one Policy.".into()],
                    constraints: vec!["Local fixture.".into()],
                    prohibitions: vec!["No provider.".into()],
                    autonomy_profile: AutonomyProfile::Supervised,
                },
            })
            .unwrap()
    }

    fn admission(
        accounts: &Arc<OperatorAccountService>,
        workspace: Uuid,
    ) -> (MissionView, MissionDraft) {
        let project = project(accounts, workspace, "Snapshot");
        let residents = StarterOrganizationService::new(accounts.clone(), workspace)
            .accept(
                1,
                vec![
                    StarterResidentDraft {
                        role: StarterRole::Lead,
                        display_name: Some("Zoe".into()),
                    },
                    StarterResidentDraft {
                        role: StarterRole::Builder,
                        display_name: Some("Ada".into()),
                    },
                ],
            )
            .unwrap()
            .residents;
        let active = activation(accounts, workspace);
        let mut members = Vec::new();
        for resident in residents {
            ResidentLifecycleService::new(accounts.clone(), workspace)
                .activate(resident.id, None)
                .unwrap();
            let mut capabilities = vec![WorkCreateMission];
            if members.is_empty() {
                capabilities.push(WorkCoordinateMission);
            }
            let config = ResidentConfigurationService::new(accounts.clone(), workspace)
                .configure(resident.id, None, active, capabilities)
                .unwrap();
            members.push(TeamMemberDraft {
                resident_id: resident.id,
                expected_configuration_id: config.id,
            });
        }
        let team = TeamService::new(accounts.clone(), workspace)
            .form(TeamDraft {
                project_id: project.id,
                name: "Snapshot team".into(),
                members: members.clone(),
            })
            .unwrap();
        let draft = MissionDraft {
            project_id: project.id,
            expected_charter_revision: 1,
            team_id: team.id,
            desired_outcome: "Read a consistent Policy.".into(),
            success_conditions: vec!["No mixed results.".into()],
            constraints: vec!["One transaction.".into()],
            prohibitions: vec!["No selection.".into()],
            members: members
                .into_iter()
                .map(|m| MissionMemberDraft {
                    resident_id: m.resident_id,
                    expected_configuration_id: m.expected_configuration_id,
                })
                .collect(),
        };
        let mission = MissionService::new(accounts.clone(), workspace)
            .admit(draft.clone())
            .unwrap();
        ProjectPolicyService::new(accounts.clone(), workspace)
            .publish(project.id, 1, None, policy(false))
            .unwrap();
        (mission, draft)
    }

    fn observe(
        owner: &MissionService,
        mission: &MissionView,
    ) -> Result<MissionLeadRequirements, MissionLeadRequirementsError> {
        let reader = &owner.accounts;
        reader
            .with_authenticated_store::<_, OperatorAccountError>(|connection, _| {
                connection.execute_batch("PRAGMA query_only=ON")?;
                Ok(())
            })
            .unwrap();
        assert_eq!(reader.store_pragma("query_only"), 1);
        if std::env::var_os("BEACON_OBSERVE_LEAD_READ").is_some() {
            // Exercise the normal discovery owner on a closed loopback port.
            // The external observer must independently see the refusal here.
            let closed = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .unwrap()
                .local_addr()
                .unwrap();
            let control = crate::ResourceDiscoveryService::new(
                reader.clone(),
                LocalModelEndpoint::new(closed).unwrap(),
            );
            assert_eq!(
                control.discover_local_models().unwrap().status,
                crate::DiscoveryStatus::Unavailable
            );
        }
        eprintln!("LEAD_READ_BEGIN");
        let answer = owner.lead_requirements(mission.id);
        eprintln!("LEAD_READ_END");
        assert_eq!(reader.store_pragma("query_only"), 1);
        answer
    }

    fn check(
        owner: &MissionService,
        mission: &MissionView,
        revision: u32,
    ) -> MissionLeadRequirements {
        let answer = observe(owner, mission).unwrap();
        let MissionLeadState::Requirements {
            policy: actual,
            members,
            ..
        } = &answer.state
        else {
            panic!("open")
        };
        assert_eq!(
            actual,
            &LeadPolicy::Aligned {
                revision,
                charter_revision: 1,
                rule: policy(revision == 2).team_lead_selection
            }
        );
        assert_eq!(members.len(), 2);
        for (index, member) in members.iter().enumerate() {
            assert_eq!(member.resident_id, mission.members[index].resident_id);
            let mut gaps = if index == 0 {
                vec![]
            } else {
                vec![WorkCoordinateMission]
            };
            if revision == 2 {
                gaps.push(ArtifactProduce);
            }
            assert_eq!(member.capabilities, LeadCapabilityComparison::Missing(gaps));
        }
        eprintln!("LEAD_QUERY_ONLY revision={revision} members=2");
        answer
    }

    fn startup(store: &Store) -> Uuid {
        Supervisor::bootstrap(StartupConfig {
            store_path: store.0.clone(),
            initial_workspace_name: "Personal".into(),
        })
        .unwrap()
        .workspace
        .id
    }

    fn password() -> SecretString {
        SecretString::new("synthetic local practice only".into())
    }

    fn setup(store: &Store) -> (MissionService, MissionView, MissionDraft) {
        let workspace = startup(store);
        let accounts = Arc::new(OperatorAccountService::open(&store.0).unwrap());
        accounts
            .begin_password_setup(password(), password())
            .unwrap();
        assert_eq!(
            accounts.complete_operator_setup(true).unwrap().phase,
            OperatorSessionPhase::Unlocked
        );
        let (mission, draft) = admission(&accounts, workspace);
        (MissionService::new(accounts, workspace), mission, draft)
    }

    fn completion(db: &Connection, mission: &MissionView) -> crate::MissionCompletionV1 {
        let lead = &mission.members[0];
        crate::MissionCompletionV1 {
            workspace_id: mission.workspace_id,
            project_id: mission.project_id,
            mission_id: mission.id,
            completion_id: Uuid::new_v4(),
            actor: crate::CompletionActor::Operator,
            accountable_resident_id: lead.resident_id,
            accountable_resident_configuration_id: lead.admission_configuration_id,
            boundary_event_seq: db
                .query_row("SELECT max(sequence) FROM events", [], |r| {
                    r.get::<_, i64>(0)
                })
                .unwrap()
                .try_into()
                .unwrap(),
            disposition: CompletionDisposition::Concluded,
            declared_conditions_sha256: crate::declared_conditions_digest(
                &mission.success_conditions,
            ),
            condition_results: vec![crate::ConditionResultRecord {
                ordinal: 0,
                outcome: crate::ConditionOutcome::Met,
                support: vec![],
                note: None,
            }],
            delivered_artifacts: vec![],
            unfinished_work: vec![],
            uncertainty: vec![],
            spend: crate::SpendReference::NotMeasured("Fixture only.".into()),
            supersedes: crate::CompletionSupersedes::None,
            summary: "One local condition.".into(),
            completed_at_ms: 9_000,
        }
    }

    fn redirected_completion(other_project: bool) {
        use crate::CompletionReadRefusal::{MissionProjectDisagrees, SupersessionOtherMission};
        let store = Store(std::env::temp_dir().join(format!("lead-{}.sqlite3", Uuid::new_v4())));
        let (reader, mission, draft) = setup(&store);
        let sibling = reader.admit(draft).unwrap();
        let other = project(&reader.accounts, mission.workspace_id, "Other");
        let mut db = Connection::open(&store.0).unwrap();
        let earlier = completion(&db, &sibling);
        let digest = crate::record_completion(&mut db, &earlier).unwrap();
        assert!(matches!(
            observe(&reader, &sibling).unwrap().state,
            MissionLeadState::Closed { completion_id, .. } if completion_id == earlier.completion_id
        ));
        assert_eq!(FULL_PROOF.take(), Some(sibling.id));
        assert!(matches!(
            observe(&reader, &mission).unwrap().state,
            MissionLeadState::Requirements { .. }
        ));
        assert_eq!(FULL_PROOF.take(), Some(mission.id));

        // This disposable store needs matching bytes, projections and Event.
        // The normal writer rejects the fixture in its final read-back. Check
        // the exact reason before retaining the rows for this read test only.
        let mut wrong = completion(&db, &mission);
        if other_project {
            wrong.project_id = other.id;
        } else {
            wrong.supersedes = crate::CompletionSupersedes::Record(
                data_encoding::HEXLOWER
                    .decode(digest.as_bytes())
                    .unwrap()
                    .try_into()
                    .unwrap(),
            );
        }
        let tx = db.transaction().unwrap();
        let refusal =
            crate::mission_completion_store::record_completion_within(&tx, &wrong).unwrap_err();
        if other_project {
            assert!(matches!(
                refusal,
                MissionProjectDisagrees("the Mission's verified record names a different Project")
            ));
        } else {
            assert!(matches!(refusal, SupersessionOtherMission));
        }
        tx.commit().unwrap();
        assert_eq!(observe(&reader, &mission), Err(EvidenceUnavailable));
        assert_eq!(
            FULL_PROOF.take(),
            None,
            "must stop before loading a different owner"
        );
    }

    #[test]
    fn case_05_refuse_stored_alias_before_reverse_activation_proof() {
        let store = Store(std::env::temp_dir().join(format!("lead-{}.sqlite3", Uuid::new_v4())));
        let (reader, mission, _) = setup(&store);
        let mut db = Connection::open(&store.0).unwrap();
        let configured = verified_current_configuration_within(
            &db,
            mission.workspace_id,
            mission.members[0].resident_id,
        )
        .unwrap()
        .binding
        .unwrap()
        .activation_id;
        let inactive = LocalModelActivationService::new(
            reader.accounts.clone(),
            mission.workspace_id,
            LocalModelEndpoint::new("127.0.0.1:1".parse().unwrap()).unwrap(),
        )
        .deactivate(configured)
        .unwrap();

        // Give this unreferenced tail and its Event a deterministic UUID with
        // letters. The paired reads below differ only in the stored key's case.
        let tail = Uuid::from_u128(0xaaaaaaaa_aaaa_4aaa_8aaa_aaaaaaaaaaaa);
        let tx = db.transaction().unwrap();
        tx.execute_batch("DROP TRIGGER local_model_activation_decisions_no_update")
            .unwrap();
        assert_eq!(
            tx.execute(
                "UPDATE local_model_activation_decisions SET id=?1 WHERE id=?2",
                params![tail.to_string(), inactive.id.to_string()]
            )
            .unwrap(),
            1
        );
        assert_eq!(
            tx.execute(
                "UPDATE events SET payload_json=replace(payload_json,?2,?1)
                 WHERE kind='local_model.deactivated' AND json_extract(payload_json,'$.activation.id')=?2",
                params![tail.to_string(), inactive.id.to_string()],
            ).unwrap(),
            1
        );
        tx.commit().unwrap();
        ACTIVATION_PROOFS.set(0);
        let MissionLeadState::Requirements { members, .. } =
            observe(&reader, &mission).unwrap().state
        else {
            panic!("expected current requirements")
        };
        assert!(matches!(members[0].binding,
            LeadBinding::Configured { latest_activation_id, latest_state: LocalModelActivationState::Inactive, .. }
                if latest_activation_id == tail));
        assert_eq!(ACTIVATION_PROOFS.take(), 2);

        assert_eq!(
            db.execute(
                "UPDATE local_model_activation_decisions SET id=upper(id) WHERE id=?1",
                [tail.to_string()]
            )
            .unwrap(),
            1
        );
        assert_eq!(observe(&reader, &mission), Err(EvidenceUnavailable));
        assert_eq!(
            ACTIVATION_PROOFS.take(),
            0,
            "must refuse before resolving a different key"
        );
    }

    #[test]
    fn case_07_refuse_excess_declared_rows_before_full_completion_proof() {
        let store = Store(std::env::temp_dir().join(format!("lead-{}.sqlite3", Uuid::new_v4())));
        let (reader, mission, _) = setup(&store);
        let mut db = Connection::open(&store.0).unwrap();
        let closed = completion(&db, &mission);
        crate::record_completion(&mut db, &closed).unwrap();
        assert!(matches!(observe(&reader, &mission).unwrap().state,
            MissionLeadState::Closed { completion_id, .. } if completion_id == closed.completion_id));
        assert_eq!(FULL_PROOF.take(), Some(mission.id));
        assert_eq!(mission.success_conditions.len(), 1);
        assert_eq!(
            db.execute(
                "INSERT INTO mission_success_conditions(workspace_id,mission_id,ordinal,text)
                 VALUES (?1,?2,1,'One extra projected condition')",
                params![mission.workspace_id.to_string(), mission.id.to_string()],
            )
            .unwrap(),
            1
        );
        assert_eq!(observe(&reader, &mission), Err(EvidenceUnavailable));
        assert_eq!(
            FULL_PROOF.take(),
            None,
            "must check the count before collecting conditions"
        );
    }

    #[test]
    fn case_07_rejects_coherent_other_project_before_owner_reads() {
        redirected_completion(true);
    }

    #[test]
    fn case_07_rejects_sibling_predecessor_before_owner_reads() {
        redirected_completion(false);
    }

    #[test]
    fn case_09_one_snapshot_during_publication_and_case_10_query_only_reopen() {
        let store = Store(std::env::temp_dir().join(format!("lead-{}.sqlite3", Uuid::new_v4())));
        let (reader, mission, _) = setup(&store);
        let workspace = mission.workspace_id;
        let login = || {
            let session = Arc::new(OperatorAccountService::open(&store.0).unwrap());
            assert_eq!(
                session
                    .authenticate_password(password(), AccessOrigin::SameMachine)
                    .unwrap()
                    .phase,
                OperatorSessionPhase::Unlocked
            );
            session
        };
        let before = check(&reader, &mission, 1);
        PENDING.set(Some(Publication {
            workspace,
            mission: mission.id,
            project: mission.project_id,
            writer: ProjectPolicyService::new(login(), workspace),
        }));
        assert_eq!(check(&reader, &mission, 1), before);
        assert!(
            PENDING.take().is_none(),
            "the independent commit must interleave"
        );
        let after = check(&reader, &mission, 2);
        drop(reader);
        assert_eq!(startup(&store), workspace);
        assert_eq!(
            check(&MissionService::new(login(), workspace), &mission, 2),
            after
        );
    }
}
