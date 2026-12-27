import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  invokeMock,
  acceptedOrganization,
  recentRow,
  recentPage,
  type Phase,
  status,
  mockInitialState,
} from "./desktopFixtures";

export const n15Charter = {
  revision: 1,
  purpose: "Ship the thing.",
  desiredOutcomes: ["Reach the named Project"],
  constraints: [],
  prohibitions: [],
  autonomyProfile: "supervised",
  budgetBoundary: "no_spend",
  externalEffects: "prohibited",
  authoredAtMs: 123,
} as const;

export function n15Project(id: string, name: string) {
  return {
    id,
    workspaceId: acceptedOrganization.workspaceId,
    name,
    charter: n15Charter,
    createdAtMs: 123,
  } as const;
}

export function n15Repository(projectId: string, command: string) {
  return {
    workspaceId: acceptedOrganization.workspaceId,
    projectId,
    revision: 1,
    charterRevision: 1,
    authorKind: "operator",
    authoredAtMs: 200,
    appliesToCurrentCharter: true,
    sourceKind: "local_path",
    source: "/srv/repo",
    baseRevision: "0".repeat(40),
    declaredChecks: [{ name: "gate", argv: [command], workingDirectory: "." }],
  } as const;
}

export function n15Receipt(projectId: string, runId: string, command: string) {
  return {
    version: 1,
    runId,
    workspaceId: acceptedOrganization.workspaceId,
    projectId,
    repositoryRevision: 1,
    charterRevision: 1,
    outcome: "verified",
    sourceKind: "local_path",
    source: "/srv/repo",
    baseRevision: "0".repeat(40),
    resolvedChecks: [
      {
        name: "gate",
        argv: [command],
        declaredWorkingDirectory: ".",
        resolvedWorkingDirectory: { kind: "present", value: "/srv/repo" },
      },
    ],
    sandboxVersion: "sandbox-1",
    policyCharterRevision: 1,
    policyRepositoryRevision: 1,
    startedAtMs: 1_756_000_000_000,
    endedAtMs: 1_756_000_000_001,
    notVerified: [],
    unavailable: {
      proposalDigest: { kind: "absent", reason: "no Proposal is cited" },
      rulingDigest: { kind: "absent", reason: "no Ruling is cited" },
      resultingRevision: { kind: "absent", reason: "nothing was executed" },
      filesystemEffects: { kind: "absent", reason: "nothing was executed" },
      diffDigest: { kind: "absent", reason: "nothing was executed" },
      modelInvocations: { kind: "absent", reason: "nothing was invoked" },
      costUsdMicros: { kind: "absent", reason: "nothing was spent" },
    },
  } as const;
}

export const N15_A = "66666666-6666-4666-8666-666666666666";
export const N15_B = "77777777-7777-4777-8777-777777777777";
export const N15_A_COMMAND = "n15-alpha-only-command";
export const N15_B_COMMAND = "n15-bravo-only-command";

export function installN16ProjectAdapter(
  options: {
    alphaPreflight?: Promise<ReturnType<typeof n15Receipt>>;
    bravoProjectFailure?: unknown;
  } = {},
) {
  mockInitialState("unlocked");
  const base = invokeMock.getMockImplementation()!;
  const alpha = n15Project(N15_A, "Alpha Project");
  const bravo = n15Project(N15_B, "Bravo Project");
  invokeMock.mockImplementation((command, args) => {
    const projectId = (args as { projectId?: string } | undefined)?.projectId;
    if (command === "projects") {
      return Promise.resolve([alpha, bravo].map((project) => ({
        id: project.id,
        name: project.name,
        charterRevision: 1,
        autonomyProfile: "supervised",
        createdAtMs: 123,
      })));
    }
    if (command === "project") {
      if (projectId === N15_B && "bravoProjectFailure" in options) {
        return Promise.reject(options.bravoProjectFailure);
      }
      return Promise.resolve(projectId === N15_B ? bravo : alpha);
    }
    if (command === "project_charter_history") return Promise.resolve([n15Charter]);
    if (command === "project_policy") return Promise.resolve(null);
    if (command === "project_policy_history") return Promise.resolve([]);
    if (command === "current_project_repository") {
      return Promise.resolve(
        n15Repository(projectId ?? N15_A, projectId === N15_B ? N15_B_COMMAND : N15_A_COMMAND),
      );
    }
    if (command === "project_repository_history") {
      return Promise.resolve([
        n15Repository(projectId ?? N15_A, projectId === N15_B ? N15_B_COMMAND : N15_A_COMMAND),
      ]);
    }
    if (command === "teams" || command === "missions") return Promise.resolve([]);
    if (command === "preflight_project_checks") {
      if (projectId === N15_A && options.alphaPreflight) return options.alphaPreflight;
      return Promise.resolve(
        projectId === N15_B
          ? n15Receipt(N15_B, "88888888-8888-4888-8888-888888888888", N15_B_COMMAND)
          : n15Receipt(N15_A, "99999999-9999-4999-8999-999999999999", N15_A_COMMAND),
      );
    }
    return base(command, args);
  });
}

// A COMPLETE TeamView. The earlier fixture omitted `formedAtMs`, `formedBy` and `workspaceId` and
// carried no members, so `isTeamView` rejected it inside `loadTeams` and every "deferred success"
// was really the error leg. App.test.tsx checks that this fixture reaches the Team list.
export function b12Team(projectId: string, name: string) {
  return {
    id: "99999999-9999-4999-8999-999999999999",
    workspaceId: acceptedOrganization.workspaceId,
    projectId,
    name,
    formedBy: "operator",
    formedAtMs: 125,
    members: [
      {
        residentId: "88888888-8888-4888-8888-888888888888",
        formationConfigurationId: "77777777-7777-4777-8777-777777777788",
        currentConfigurationId: "77777777-7777-4777-8777-777777777788",
        eligibleNow: true,
        ineligibilityReasons: [],
      },
    ],
  };
}

export const BCN300_RUN_1 = "11111111-1111-4111-8111-111111111300";
export const BCN300_RUN_2 = "22222222-2222-4222-8222-222222222300";

export function bcn300RecentRow(
  runId: string,
  startedAtMs: number,
  outcome = "verified",
  projectId = N15_A,
  projectName = "Alpha Project",
) {
  return {
    ...recentRow(runId, startedAtMs, { kind: "check_preflight", outcome }, projectName),
    projectId,
  };
}

export function bcn300Receipt(
  projectId: string,
  runId: string,
  command: string,
  outcome:
    | "verified"
    | "sandbox_unavailable"
    | "repository_unreadable"
    | "base_revision_unreachable"
    | "preflight_failed" = "verified",
  repositoryRevision = 1,
) {
  return {
    ...n15Receipt(projectId, runId, command),
    repositoryRevision,
    policyRepositoryRevision: repositoryRevision,
    outcome,
    notVerified: ["whether the declared check commands can start or pass"],
  } as const;
}

export function installBcn300Adapter(
  options: {
    initialRows?: ReturnType<typeof bcn300RecentRow>[];
    onRecentReceipts?: (
      attempt: number,
      rows: ReturnType<typeof bcn300RecentRow>[],
    ) => Promise<unknown> | undefined;
    onPreflight?: (
      attempt: number,
      projectId: string,
      rows: ReturnType<typeof bcn300RecentRow>[],
    ) => Promise<unknown> | undefined;
    lockable?: boolean;
    getWorkspaceId?: () => string;
  } = {},
) {
  installN16ProjectAdapter();
  const base = invokeMock.getMockImplementation()!;
  const rows = [...(options.initialRows ?? [])];
  let phase: Phase = "unlocked";
  const counts = { recentReads: 0, preflightCalls: 0 };
  const recentReadArgs: unknown[] = [];

  invokeMock.mockImplementation((command, args) => {
    if (options.getWorkspaceId) {
      const workspaceId = options.getWorkspaceId();
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "starter_organization") {
        return Promise.resolve({
          ...acceptedOrganization,
          workspaceId,
        });
      }
      if (command === "project") {
        return Promise.resolve({
          ...(projectId === N15_B
            ? n15Project(N15_B, "Bravo Project")
            : n15Project(N15_A, "Alpha Project")),
          workspaceId,
        });
      }
      if (command === "current_project_repository") {
        return Promise.resolve({
          ...n15Repository(
            projectId ?? N15_A,
            projectId === N15_B ? N15_B_COMMAND : N15_A_COMMAND,
          ),
          workspaceId,
        });
      }
      if (command === "project_repository_history") {
        return Promise.resolve([
          {
            ...n15Repository(
              projectId ?? N15_A,
              projectId === N15_B ? N15_B_COMMAND : N15_A_COMMAND,
            ),
            workspaceId,
          },
        ]);
      }
    }
    if (options.lockable) {
      if (command === "session_status") return Promise.resolve(status(phase));
      if (command === "lock_session") {
        phase = "locked";
        return Promise.resolve(status("locked"));
      }
      if (command === "authenticate_password") {
        phase = "unlocked";
        return Promise.resolve(status("unlocked"));
      }
    }
    if (command === "recent_receipts") {
      counts.recentReads += 1;
      recentReadArgs.push(args);
      return (
        options.onRecentReceipts?.(counts.recentReads, rows) ??
        Promise.resolve(recentPage({ receipts: [...rows] }))
      );
    }
    if (command === "preflight_project_checks") {
      counts.preflightCalls += 1;
      const projectId = (args as { projectId?: string } | undefined)?.projectId ?? N15_A;
      const custom = options.onPreflight?.(counts.preflightCalls, projectId, rows);
      if (custom) return custom;
      const runId = counts.preflightCalls === 1 ? BCN300_RUN_1 : BCN300_RUN_2;
      const startedAtMs = 1_756_000_000_000 + counts.preflightCalls * 100;
      const projectName = projectId === N15_B ? "Bravo Project" : "Alpha Project";
      const cmd = projectId === N15_B ? N15_B_COMMAND : N15_A_COMMAND;
      rows.unshift(bcn300RecentRow(runId, startedAtMs, "verified", projectId, projectName));
      return Promise.resolve(bcn300Receipt(projectId, runId, cmd));
    }
    return base(command, args);
  });

  return { counts, rows, recentReadArgs };
}

export async function openAlphaFromBriefing(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Projects" }));
  await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
  await screen.findByRole("heading", { name: "Alpha Project" });
}

export async function openProjectByLink(
  user: ReturnType<typeof userEvent.setup>,
  projectId: string,
  heading: string,
) {
  const input = screen.getByLabelText("Beacon link");
  await user.clear(input);
  await user.type(input, `beacon:/${acceptedOrganization.workspaceId}/project/${projectId}`);
  await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
  await screen.findByRole("heading", { name: heading });
}

export function bcn300Policy(projectId: string, workspaceId: string = acceptedOrganization.workspaceId) {
  return {
    workspaceId,
    projectId,
    revision: 1,
    charterRevision: 1,
    authoredBy: "operator",
    authoredAtMs: 180,
    appliesToCurrentCharter: true,
    teamLeadSelection: {
      requiredCapabilities: ["work.coordinate_mission"],
      availabilityRule: "current_team_eligibility",
      trackRecordRequirements: [{ evidenceKind: "mission_outcome", minimumCount: 1 }],
      conflictRule: "require_no_declared_conflict",
      ambiguityRule: "require_operator_decision",
    },
  } as const;
}

export function alphaCharterRev2(workspaceId: string = acceptedOrganization.workspaceId) {
  return {
    ...n15Project(N15_A, "Alpha Project"),
    workspaceId,
    charter: {
      ...n15Charter,
      revision: 2,
      purpose: "New Alpha purpose.",
      authoredAtMs: 302,
    },
  } as const;
}

export function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function makeChoiceRows() {
  const aRun = "99999999-9999-4999-8999-999999999999";
  const bRun = "88888888-8888-4888-8888-888888888888";
  const row = (projectId: string, run: string, at: number) => ({
    ...recentRow(
      run,
      at,
      { kind: "check_preflight", outcome: "verified" },
      projectId === N15_A ? "Alpha" : "Bravo",
    ),
    projectId,
  });
  return [row(N15_A, aRun, 1_756_000_000_400), row(N15_B, bRun, 1_756_000_000_300)];
}

export const linkLifecycleSampleAvailable = {
  state: "available",
  bundleVersion: 1,
  bundleDigest: {
    algorithm: "sha256",
    canonicalizer: "beacon.sample-project.bundle.v1",
    value: "7bdcf0a732856553c529dee2ec7dfcf9bbf691a5fb9b2558e74f05c1559dde8f",
  },
} as const;

export function linkStatusTexts(): string[] {
  const linkForm = screen.getByLabelText("Beacon link").closest("form");
  const next = linkForm?.nextElementSibling;
  if (next && next.getAttribute("role") === "status") {
    return [next.textContent ?? ""];
  }
  return [];
}

export const RECOVERY_GAMMA = "88888888-8888-4888-8888-888888888888";
export const RECOVERY_DELTA = "99999999-9999-4999-8999-999999999999";
export const RECOVERY_ABSENT = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
export const RECOVERY_WS2 = "22222222-2222-4222-8222-222222222222";
export const RECOVERY_MISSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

export function makeProjectSummary(id: string, name: string) {
  return {
    id,
    name,
    charterRevision: 1,
    autonomyProfile: "supervised",
    createdAtMs: 123,
  } as const;
}

export function makeWorkspaceProject(id: string, name: string, workspaceId: string) {
  return {
    id,
    workspaceId,
    name,
    charter: n15Charter,
    createdAtMs: 124,
  } as const;
}

export async function fillAndSubmitProjectComposer(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
) {
  await user.type(screen.getByLabelText("Project name"), name);
  await user.type(screen.getByLabelText("Purpose"), `Purpose for ${name}.`);
  await user.type(screen.getByLabelText("Desired outcomes"), `Outcome for ${name}.`);
  await user.click(screen.getByRole("button", { name: "Create Project" }));
}

export const SETTLEMENT_SAMPLE_ID = "33333333-3333-4333-8333-333333333333";
export const settlementSampleInstallation = {
  workspaceId: acceptedOrganization.workspaceId,
  projectId: SETTLEMENT_SAMPLE_ID,
  charterRevision: 1,
  repositoryRevision: 1,
  repositoryPath: "/private/beacon/sample-projects/task-tracker-v1",
  baseRevision: "0123456789012345678901234567890123456789",
  provenance: {
    source: "beacon_bundled_sample_project",
    bundleVersion: 1,
    bundleDigest: linkLifecycleSampleAvailable.bundleDigest,
  },
  installedAtMs: 123,
} as const;
