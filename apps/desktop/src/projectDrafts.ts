import type {
  AutonomyProfile,
  BeaconCapability,
  ProjectCharter,
  ProjectPolicy,
  ProjectRepository,
  RepositorySourceKind,
  ResidentConfiguration,
  TrackRecordEvidenceKind,
} from "./session";

// The editor owns the raw inputs and their starting revisions for exactly the same
// lifetime. Visiting Briefing unmounts the controls but does not start another draft.
export type CharterFormState = {
  purpose: string;
  desiredOutcomes: string;
  constraints: string;
  prohibitions: string;
  autonomyProfile: AutonomyProfile;
};

export type EvidenceCounts = Record<TrackRecordEvidenceKind, number | "" | null>;
// A saved value that would change in the ordinary line editor stays on its
// own draft row. Only explicit replacement switches it to editable text.
export type RepositoryInput<T> = string | { saved: T };
export type CheckRow = {
  name: string;
  argumentsText: RepositoryInput<string[]>;
  workingDirectory: RepositoryInput<string>;
};

function fitsLine(value: string): boolean {
  return value.trim() === value && !/[\r\n]/.test(value);
}

function pathInput(value: string): RepositoryInput<string> {
  return fitsLine(value) ? value : { saved: value };
}

export function charterEditor(charter: ProjectCharter) {
  const fields: CharterFormState = {
    purpose: charter.purpose,
    desiredOutcomes: charter.desiredOutcomes.join("\n"),
    constraints: charter.constraints.join("\n"),
    prohibitions: charter.prohibitions.join("\n"),
    autonomyProfile: charter.autonomyProfile,
  };
  return { kind: "charter" as const, charterRevision: charter.revision, fields };
}

export function repositoryEditor(
  charterRevision: number,
  baseRevision: number,
  repository: ProjectRepository | null,
) {
  const sourceKind: RepositorySourceKind = repository?.sourceKind ?? "local_path";
  const checkRows: CheckRow[] = repository === null
    ? [{ name: "", argumentsText: "", workingDirectory: "." }]
    : repository.declaredChecks.map((check) => ({
        name: check.name,
        argumentsText: check.argv.every(fitsLine) ? check.argv.join("\n") : { saved: check.argv },
        workingDirectory: pathInput(check.workingDirectory),
      }));
  return {
    kind: "repository" as const,
    charterRevision,
    baseRevision,
    fields: {
      sourceKind,
      source: pathInput(repository?.source ?? ""),
      baseRevision: repository?.baseRevision ?? "",
      checkRows,
    },
  };
}

export function policyEditor(charterRevision: number, policy: ProjectPolicy | null) {
  const requiredCapabilities = new Set<BeaconCapability>(
    policy?.teamLeadSelection.requiredCapabilities ?? ["work.coordinate_mission"],
  );
  const evidenceCounts: EvidenceCounts = {
    mission_outcome: policy ? null : 1,
    evaluation: null,
    policy_compliance: null,
    spend: null,
    receipt: null,
  };
  for (const requirement of policy?.teamLeadSelection.trackRecordRequirements ?? []) {
    evidenceCounts[requirement.evidenceKind] = requirement.minimumCount;
  }
  return { kind: "policy" as const, charterRevision, fields: { requiredCapabilities, evidenceCounts } };
}

export function missionEditor(charterRevision: number) {
  return {
    kind: "mission" as const,
    charterRevision,
    fields: { teamId: "", desiredOutcome: "", successConditions: "", constraints: "", prohibitions: "" },
  };
}

export type TeamRoster =
  | { status: "checking" | "failed" }
  | { status: "ready"; eligible: ResidentConfiguration[]; refreshed: boolean };

export function teamRoster(configurations: ResidentConfiguration[], refreshed: boolean): TeamRoster {
  return { status: "ready", eligible: configurations.filter((item) => item.eligibleForTeam), refreshed };
}

export function teamEditor(configurations: ResidentConfiguration[]) {
  return {
    kind: "team" as const,
    roster: teamRoster(configurations, false),
    fields: { name: "", selected: new Set<string>() },
  };
}

export type Editor = ReturnType<
  typeof charterEditor | typeof repositoryEditor | typeof policyEditor | typeof missionEditor | typeof teamEditor
>;
