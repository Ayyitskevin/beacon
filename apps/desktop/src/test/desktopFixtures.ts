import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, vi } from "vitest";

export const invokeMock = vi.mocked(invoke);
const originalMatchMedia = window.matchMedia;
const originalClipboard = Object.getOwnPropertyDescriptor(window.navigator, "clipboard");
export const capabilities = {
  preferredMethod: "passkey",
  passkey: { available: false, reason: "unsupported_linux_webkitgtk" },
  passwordFallback: { available: true, scope: "same_machine" },
} as const;
export const sessionPolicy = { inactivityTimeoutMinutes: 30 } as const;
export const monitorStatus = { screenLock: "active", suspend: "active" } as const;
const starterTemplates = [
  { role: "lead", description: "Coordinates Missions.", recommended: true },
  { role: "builder", description: "Produces Artifacts.", recommended: true },
  { role: "reviewer", description: "Evaluates work.", recommended: true },
  { role: "researcher", description: "Develops Evidence.", recommended: false },
] as const;
export const proposedOrganization = {
  workspaceId: "11111111-1111-4111-8111-111111111111",
  proposalVersion: 1,
  decision: "proposed",
  templates: starterTemplates,
  residents: [],
} as const;
export const acceptedOrganization = {
  ...proposedOrganization,
  decision: "accepted",
  residents: [
    {
      id: "22222222-2222-4222-8222-222222222222",
      role: "lead",
      displayName: null,
      lifecycle: "inactive",
    },
  ],
} as const;
export const inactiveResident = {
  id: acceptedOrganization.residents[0].id,
  workspaceId: acceptedOrganization.workspaceId,
  role: acceptedOrganization.residents[0].role,
  displayName: acceptedOrganization.residents[0].displayName,
  lifecycle: "inactive",
  latestDecisionId: null,
  createdAtMs: 100,
  updatedAtMs: 100,
} as const;
export const residentRoster = [inactiveResident] as const;
export const localModelReport = {
  status: "available",
  endpoint: "http://127.0.0.1:11434",
  observedAtMs: 123,
  models: [
    {
      provider: "ollama",
      activation: "inactive",
      name: "qwen3.8:27b",
      digest: "22130167c4c20e20c7b71454612966ca8e8171e9b3cc8ab6ce8aa6cbfec79643",
      sizeBytes: 17_741_872_154,
      modifiedAt: "2026-08-14T14:38:20.13373148-04:00",
      details: {
        format: "gguf",
        family: "qwen35",
        parameterSize: "27.3B",
        quantizationLevel: "Q4_K_M",
      },
    },
  ],
} as const;
export const localModelReview = {
  binding: {
    provider: "ollama",
    endpoint: localModelReport.endpoint,
    modelName: localModelReport.models[0].name,
    modelDigest: localModelReport.models[0].digest,
    inspectionDigest:
      "12340167c4c20e20c7b71454612966ca8e8171e9b3cc8ab6ce8aa6cbfec79643",
  },
  providerFeatures: ["completion", "tools"],
  unrecognizedFeatures: ["future_audio"],
} as const;
export const activeLocalModel = {
  id: "44444444-4444-4444-8444-444444444444",
  workspaceId: proposedOrganization.workspaceId,
  ...localModelReview,
  approvedFeatures: ["completion"],
  state: "active",
  predecessorId: null,
  decidedAtMs: 123,
} as const;
export const residentCapabilityCatalog = [
  {
    capability: "work.create_mission",
    label: "Create Missions",
    description: "Request Mission creation through Work Policy.",
  },
  {
    capability: "work.form_team",
    label: "Form Teams",
    description: "Request Team formation through Work Policy.",
  },
  {
    capability: "work.coordinate_mission",
    label: "Coordinate Missions",
    description: "Coordinate accepted Mission work through Work Policy.",
  },
  {
    capability: "work.assign_work",
    label: "Assign Work",
    description: "Assign bounded work through Work Policy.",
  },
  {
    capability: "artifact.produce",
    label: "Produce Artifacts",
    description: "Produce reviewable Mission artifacts.",
  },
  {
    capability: "artifact.evaluate",
    label: "Evaluate Artifacts",
    description: "Evaluate artifacts without approving effects.",
  },
  {
    capability: "evidence.develop",
    label: "Develop Evidence",
    description: "Develop evidence for operator review.",
  },
] as const;

export const briefingProjects = [
  {
    id: "44444444-4444-4444-8444-444444444444",
    name: "Task tracker",
    charterRevision: 1,
    autonomyProfile: "observe",
    createdAtMs: 10,
  },
  {
    id: "55555555-5555-4555-8555-555555555555",
    name: "Ledger",
    charterRevision: 1,
    autonomyProfile: "observe",
    createdAtMs: 20,
  },
] as const;

/** One row of a recent-Receipt page, in the daemon's wire shape. */
export function recentRow(
  runId: string,
  startedAtMs: number,
  outcome:
    | { kind: "check_preflight"; outcome: string }
    | { kind: "declared_checks"; summary: string },
  projectName = "Task tracker",
) {
  return {
    runId,
    projectId: briefingProjects[0].id,
    projectName,
    version: outcome.kind === "check_preflight" ? 1 : 2,
    outcome,
    startedAtMs,
    endedAtMs: startedAtMs + 1,
    recordedAtMs: startedAtMs + 1,
  };
}

/** A page as the daemon answers it: newest first, both kinds, counts scoped to
 *  the Run window. */
export function recentPage(overrides: Record<string, unknown> = {}) {
  return {
    receipts: [
      recentRow("cccccccc-3333-4333-8333-333333333333", 300, {
        kind: "declared_checks",
        summary: "completed",
      }),
      recentRow(
        "bbbbbbbb-2222-4222-8222-222222222222",
        200,
        { kind: "check_preflight", outcome: "preflight_timed_out" },
        "Ledger",
      ),
      recentRow("aaaaaaaa-1111-4111-8111-111111111111", 100, {
        kind: "check_preflight",
        outcome: "verified",
      }),
    ],
    runsInFlightInWindow: 0,
    runsUnconfirmedInWindow: 0,
    runsVerifiedExcludedInWindow: 0,
    runWindowApplied: 50,
    moreRunsExist: false,
    ...overrides,
  };
}

const encryptionEvidence = [
  { source: "stat(live store)", observation: "st_dev = 259:2", truncated: false },
  {
    source: "/proc/self/mountinfo",
    observation: "259:2 ext4 /dev/nvme0n1p2 at /home/operator",
    truncated: false,
  },
] as const;

/** The wire shape is a closed conclusion now: no free text to compose here. */
export function encryptionReport(
  state: "enabled" | "disabled" | "unknown",
  reason?: string,
  subjects?: { role: string; value: string; shortened: boolean }[],
) {
  const chosen =
    reason ??
    (state === "enabled"
      ? "crypt_covers_every_path"
      : state === "disabled"
        ? "no_crypt_on_any_path"
        : "mount_table_unreadable");
  const defaults =
    chosen === "crypt_covers_every_path"
      ? [{ role: "mechanism", value: "dm-crypt (LUKS2)", shortened: false }]
      : chosen === "no_crypt_on_any_path"
        ? [{ role: "device", value: "259:2", shortened: false }]
        : [];
  return {
    conclusion: {
      state,
      reason: chosen,
      subjects: subjects ?? defaults,
      omittedSubjects: 0,
    },
    mountPoint: { role: "location", value: "/home/operator", shortened: false },
    evidence: encryptionEvidence,
    omittedEvidence: 0,
    notVerified: ["filesystem-level encryption such as fscrypt or ext4 encryption"],
    observedAtMs: 1_756_000_000_000,
  };
}

export type Phase = "operator_setup_required" | "locked" | "unlocked";

export function status(phase: Phase) {
  const unlocked = phase === "unlocked";
  return { phase, workspaceAccess: unlocked, operatorCommands: unlocked };
}

export function mockInitialState(phase: Phase) {
  invokeMock.mockImplementation((command, args) => {
    if (command === "session_status") return Promise.resolve(status(phase));
    if (command === "authentication_capabilities") return Promise.resolve(capabilities);
    if (command === "session_policy") return Promise.resolve(sessionPolicy);
    if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
    if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
    if (command === "residents") return Promise.resolve(residentRoster);
    if (command === "record_operator_activity") return Promise.resolve(null);
    // Briefing reads its recent preflight Receipts by fanning out over the Projects.
    if (command === "projects") return Promise.resolve([]);
    if (command === "recent_receipts") return Promise.resolve(recentPage({ receipts: [] }));
    if (command === "live_data_encryption_status") {
      return Promise.resolve(encryptionReport("enabled"));
    }
    if (command === "set_session_timeout") {
      return Promise.resolve({
        inactivityTimeoutMinutes: (args as { inactivityTimeoutMinutes: number })
          .inactivityTimeoutMinutes,
      });
    }
    return Promise.reject(new Error(`unexpected command: ${command}`));
  });
}

export function resetDesktopBetweenTests() {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    if (originalClipboard) {
      Object.defineProperty(window.navigator, "clipboard", originalClipboard);
    } else {
      Reflect.deleteProperty(window.navigator, "clipboard");
    }
  });
}
