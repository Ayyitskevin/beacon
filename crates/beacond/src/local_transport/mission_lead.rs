//! One-way projection of a single Work snapshot. The window cannot provide a roster,
//! inspect a provider or ask the server to make an appointment through this read.
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    BeaconCapability, BudgetBoundary, CompletionDisposition, LeadHistory, LeadMember, LeadPolicy,
    MissionLeadIdentity, MissionLeadRequirements, MissionLeadState, TeamLeadAmbiguityRule,
    TeamLeadAvailabilityRule, TeamLeadConflictRule, TrackRecordEvidenceKind,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MissionLeadRequirementsDto {
    identity: MissionLeadIdentity,
    state: State,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum State {
    Closed {
        completion_id: Uuid,
        disposition: Disposition,
    },
    Requirements {
        current_charter_revision: u32,
        admitted_charter_current: bool,
        budget_boundary: BudgetBoundary,
        policy: Policy,
        members: Vec<LeadMember>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Disposition {
    Concluded,
    Abandoned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Policy {
    Unpublished,
    Misaligned {
        revision: u32,
        charter_revision: u32,
        applies_to_current_charter: bool,
    },
    Aligned {
        revision: u32,
        charter_revision: u32,
        required_capabilities: Vec<BeaconCapability>,
        availability_rule: TeamLeadAvailabilityRule,
        conflict_rule: TeamLeadConflictRule,
        ambiguity_rule: TeamLeadAmbiguityRule,
        history: [History; 5],
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct History {
    evidence_kind: TrackRecordEvidenceKind,
    requirement: LeadHistory,
}

impl From<LeadPolicy> for Policy {
    fn from(policy: LeadPolicy) -> Self {
        use TrackRecordEvidenceKind::*;
        match policy {
            LeadPolicy::Unpublished => Self::Unpublished,
            LeadPolicy::Misaligned {
                revision,
                charter_revision,
                applies_to_current_charter,
            } => Self::Misaligned {
                revision,
                charter_revision,
                applies_to_current_charter,
            },
            LeadPolicy::Aligned {
                revision,
                charter_revision,
                ref rule,
            } => Self::Aligned {
                revision,
                charter_revision,
                required_capabilities: rule.required_capabilities.clone(),
                availability_rule: rule.availability_rule,
                conflict_rule: rule.conflict_rule,
                ambiguity_rule: rule.ambiguity_rule,
                // Only Work interprets an omitted threshold. When the rule is unknown
                // neither a minimum nor a "no threshold" assertion is sent.
                history: [MissionOutcome, Evaluation, PolicyCompliance, Spend, Receipt].map(
                    |evidence_kind| History {
                        evidence_kind,
                        requirement: policy.history(evidence_kind),
                    },
                ),
            },
        }
    }
}

impl From<MissionLeadRequirements> for MissionLeadRequirementsDto {
    fn from(answer: MissionLeadRequirements) -> Self {
        let state = match answer.state {
            MissionLeadState::Closed {
                completion_id,
                disposition,
            } => State::Closed {
                completion_id,
                disposition: match disposition {
                    CompletionDisposition::Concluded => Disposition::Concluded,
                    CompletionDisposition::Abandoned => Disposition::Abandoned,
                },
            },
            MissionLeadState::Requirements {
                current_charter_revision,
                admitted_charter_current,
                budget_boundary,
                policy,
                members,
            } => State::Requirements {
                current_charter_revision,
                admitted_charter_current,
                budget_boundary,
                policy: policy.into(),
                members,
            },
        };
        Self {
            identity: answer.identity,
            state,
        }
    }
}

impl MissionLeadRequirementsDto {
    pub(super) fn mission_id(&self) -> Uuid {
        self.identity.mission_id
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        LocalCommand, LocalErrorCode, LocalResult, MAX_MESSAGE_BYTES,
        MAX_MISSION_LEAD_RESPONSE_BYTES, PROTOCOL_VERSION, ResponseEnvelope,
        accepts_completion_sized_request, response_max,
    };
    use super::*;
    use crate::{
        LeadBinding, LeadCapabilityComparison, LocalModelActivationState, ResidentLifecycle,
        TeamLeadSelectionPolicy, TrackRecordRequirement,
    };

    #[test]
    fn mission_lead_requirements_fit_the_full_roster_without_widening_requests() {
        use TrackRecordEvidenceKind::*;
        let mission_id = Uuid::new_v4();
        let command = LocalCommand::MissionLeadRequirements { mission_id };
        assert!(!accepts_completion_sized_request(&command));
        assert_eq!(response_max(&command), MAX_MISSION_LEAD_RESPONSE_BYTES);
        assert_eq!(
            response_max(&LocalCommand::Mission { mission_id }),
            MAX_MESSAGE_BYTES
        );

        // Conservative size witness, including all seven missing capabilities per
        // member and five maximum-width minima. No free-form strings are carried.
        let rule = TeamLeadSelectionPolicy {
            required_capabilities: BeaconCapability::ALL.to_vec(),
            availability_rule: TeamLeadAvailabilityRule::CurrentTeamEligibility,
            conflict_rule: TeamLeadConflictRule::RequireNoDeclaredConflict,
            ambiguity_rule: TeamLeadAmbiguityRule::RequireOperatorDecision,
            track_record_requirements: [
                MissionOutcome,
                Evaluation,
                PolicyCompliance,
                Spend,
                Receipt,
            ]
            .map(|evidence_kind| TrackRecordRequirement {
                evidence_kind,
                minimum_count: u32::MAX,
            })
            .to_vec(),
        };
        let requirements = MissionLeadRequirementsDto::from(MissionLeadRequirements {
            identity: MissionLeadIdentity {
                workspace_id: Uuid::new_v4(),
                project_id: Uuid::new_v4(),
                mission_id,
                admitted_charter_revision: u32::MAX,
                team_id: Uuid::new_v4(),
            },
            state: MissionLeadState::Requirements {
                current_charter_revision: u32::MAX,
                admitted_charter_current: true,
                budget_boundary: BudgetBoundary::NoSpend,
                policy: LeadPolicy::Aligned {
                    revision: u32::MAX,
                    charter_revision: u32::MAX,
                    rule,
                },
                members: (0..256)
                    .map(|_| {
                        let configuration = Uuid::new_v4();
                        let activation_id = Uuid::new_v4();
                        LeadMember {
                            resident_id: Uuid::new_v4(),
                            admission_configuration_id: configuration,
                            current_configuration_id: configuration,
                            configuration_changed: false,
                            lifecycle: ResidentLifecycle::Suspended,
                            binding: LeadBinding::Configured {
                                activation_id,
                                latest_activation_id: activation_id,
                                latest_state: LocalModelActivationState::Inactive,
                                superseded: false,
                            },
                            capabilities: LeadCapabilityComparison::Missing(
                                BeaconCapability::ALL.to_vec(),
                            ),
                        }
                    })
                    .collect(),
            },
        });
        let envelope = |requirements| ResponseEnvelope {
            protocol: PROTOCOL_VERSION,
            result: Some(LocalResult::MissionLeadRequirements { requirements }),
            error: None,
        };
        let bytes = envelope(requirements.clone()).encode().unwrap();
        assert!((MAX_MESSAGE_BYTES + 1..=response_max(&command)).contains(&(bytes.len() as u64)));
        let decoded: ResponseEnvelope = serde_json::from_slice(&bytes).unwrap();
        assert!(decoded.error.is_none());
        assert!(
            matches!(decoded.result, Some(LocalResult::MissionLeadRequirements { requirements: full }) if full == requirements)
        );

        // A future oversize projection must yield a Mission error, never a subset.
        let mut oversized = requirements;
        let State::Requirements { members, .. } = &mut oversized.state else {
            unreachable!()
        };
        members.extend_from_within(..);
        let refused: ResponseEnvelope =
            serde_json::from_slice(&envelope(oversized).encode().unwrap()).unwrap();
        assert!(refused.result.is_none());
        assert_eq!(
            refused.error.unwrap().code,
            LocalErrorCode::MissionUnavailable
        );
    }
}
