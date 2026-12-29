import { invoke } from "@tauri-apps/api/core";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { ProjectMissions } from "./ProjectMissions";
import { loadMissionLeadRequirements, type MissionView, type ProjectView } from "./session";
import { expectNoWcag22Violations } from "./test/axe";

// Exercise the real card and session validator. Only the native bridge is simulated.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const bridge = vi.mocked(invoke);
const command = "get_mission_lead_requirements";
const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
const project: ProjectView = {
  workspaceId: id(1), id: id(2), name: "Tracker", createdAtMs: 1,
  charter: {
    purpose: "Repair the tracker", desiredOutcomes: ["A verified fix"],
    constraints: [], prohibitions: [], autonomyProfile: "supervised", revision: 3,
    budgetBoundary: "no_spend", externalEffects: "prohibited", authoredAtMs: 1,
  },
};
const mission: MissionView = {
  id: id(3), projectId: project.id, workspaceId: project.workspaceId, teamId: id(4),
  charterRevision: 3, desiredOutcome: "Repair one defect", successConditions: ["Tests pass"],
  constraints: [], prohibitions: [], lifecycle: "admitted", admittedBy: "operator", admittedAtMs: 2,
  members: [
    { residentId: id(6), admissionConfigurationId: id(16) },
    { residentId: id(5), admissionConfigurationId: id(15) },
  ],
};
const identity = {
  workspaceId: id(1), projectId: id(2), missionId: id(3), teamId: id(4), admittedCharterRevision: 3,
};
const closed = { identity, state: { kind: "closed", disposition: "abandoned", completionId: id(90) } };

function cards(missions = [mission], policyRevision = 7) {
  return (
    <ProjectMissions
      project={project} policyRevision={policyRevision} teams={[]} missions={missions} readFailure="" onRetryRead={vi.fn()}
      linkedMissionId={null} draft={null} busy={false} onOpenComposer={vi.fn()}
      onCancel={vi.fn()} onSubmit={vi.fn()} onCopyObjectLink={vi.fn()}
    />
  );
}
const read = vi.fn<() => Promise<unknown>>();
beforeEach(() => {
  read.mockReset().mockResolvedValue(closed);
  bridge.mockReset().mockImplementation((name) => {
    if (name === command) return read();
    if (name === "mission_publications") return Promise.resolve([]);
    if (name === "get_mission_completion") return Promise.resolve(null);
    return Promise.reject({ code: "mission_classification_unavailable" });
  });
});

it("reads only the requested card by keyboard and reports closure without an assessment", async () => {
  const user = userEvent.setup();
  await act(async () => render(cards([mission, { ...mission, id: id(8) }])));
  expect(read).not.toHaveBeenCalled();
  const [first, second] = screen.getAllByRole("article");
  const button = within(first).getByRole("button", { name: "Team Lead requirements" });
  button.focus();
  await user.keyboard("{Enter}");
  expect(button).toHaveAttribute("aria-expanded", "true");
  expect(bridge.mock.calls.filter(([name]) => name === command)).toEqual([[command, { missionId: id(3) }]]);
  expect(within(first).getByText(/Abandoned/)).toBeVisible();
  expect(within(first).getByText(id(90))).toBeVisible();
  expect(within(first).queryByText(/No completion recorded/)).toBeNull();
  expect(within(first).queryByLabelText("Accountable Resident")).toBeNull();
  expect(within(second).getByLabelText("Accountable Resident")).toBeVisible();
  expect(within(second).queryByText(/Abandoned/)).toBeNull();
  expect(within(first).queryByText(/Track Record/)).toBeNull();
  await user.keyboard(" ");
  expect(button).toHaveAttribute("aria-expanded", "false");
  expect(within(first).queryByText(id(90))).toBeNull();
});

const policy = {
  kind: "aligned", revision: 7, charterRevision: 3, requiredCapabilities: ["work.coordinate_mission"],
  availabilityRule: "current_team_eligibility", conflictRule: "require_no_declared_conflict",
  ambiguityRule: "require_operator_decision",
  history: ["mission_outcome", "evaluation", "policy_compliance", "spend", "receipt"].map(
    (evidenceKind, index) => ({
      evidenceKind,
      requirement: index === 0
        ? { kind: "history_unavailable", minimumCount: 2 }
        : { kind: "no_threshold" },
    }),
  ),
};
const members = mission.members.map((member, index) => ({
  ...member,
  currentConfigurationId: member.admissionConfigurationId, configurationChanged: false,
  lifecycle: index === 0 ? "suspended" : "active",
  binding: {
    kind: "configured", activationId: id(20), latestActivationId: id(21),
    latestState: "inactive", superseded: true,
  },
  capabilities: { kind: "missing", values: index === 0 ? [] : ["work.coordinate_mission"] },
}));
const state = {
  kind: "requirements", currentCharterRevision: 3, admittedCharterCurrent: true,
  budgetBoundary: "no_spend", policy, members,
};
const toggle = () => screen.getByRole("button", { name: "Team Lead requirements" });
const facts = () => within(screen.getByRole("group", { name: "Team Lead requirements snapshot" }));

async function inspect(value: unknown) {
  const user = userEvent.setup();
  read.mockResolvedValue(value);
  const view = render(cards());
  await user.click(toggle());
  return { user, view };
}

it("retains admission order, unavailable history and independent gaps even with no missing capability", async () => {
  await inspect({ identity, state });
  const panel = facts();
  expect(panel.getByText(/Policy revision 7/)).toBeVisible();
  expect(panel.getByText(/Mission outcomes · minimum 2 · history unavailable/)).toBeVisible();
  expect(panel.getByText(/Evaluations · no threshold/)).toBeVisible();
  expect(panel.getByText(/Selection.*unevaluated/)).toBeVisible();
  const list = panel.getByRole("list", { name: "Residents in admission order" });
  const [first, second] = within(list).getAllByRole("listitem");
  expect(first).toHaveTextContent(id(6));
  expect(first).toHaveTextContent(/suspended/);
  expect(first).toHaveTextContent(/superseded/);
  expect(first).toHaveTextContent(/inactive/);
  expect(first).toHaveTextContent(/No required capabilities missing/);
  expect(second).toHaveTextContent(id(5));
  expect(second).toHaveTextContent(/Missing.*Coordinate Missions/);
  expect(list).not.toHaveTextContent(/qualified|eligible|recommended|ranked/i);
  await expectNoWcag22Violations(screen.getByRole("group", { name: "Team Lead requirements snapshot" }));
});

it("distinguishes an unpublished rule and a later publication that cannot rebind this Mission", async () => {
  const unavailable = (values: string[]) => members.map((member) => ({
    ...member, capabilities: { kind: "unavailable", values },
  }));
  const { user } = await inspect({ identity, state: {
    ...state, policy: { kind: "unpublished" }, members: unavailable(["policy_unpublished"]),
  } });
  expect(facts().getByText(/No Policy published/)).toBeVisible();
  const changed = unavailable(["admission_charter_changed"]);
  const cleared = {
    ...changed[0], currentConfigurationId: id(30), configurationChanged: true,
    binding: { kind: "cleared" },
    capabilities: {
      kind: "unavailable", values: ["admission_charter_changed", "configuration_changed", "configuration_cleared"],
    },
  };
  read.mockResolvedValue({ identity, state: {
    ...state, currentCharterRevision: 4, admittedCharterCurrent: false,
    policy: { kind: "misaligned", revision: 8, charterRevision: 4, appliesToCurrentCharter: true },
    members: [cleared, changed[1]],
  } });
  await user.click(facts().getByRole("button", { name: "Refresh requirements" }));
  const panel = facts();
  expect(panel.getByText(/Policy revision 8.*Charter revision 4/)).toBeVisible();
  expect(panel.getByText(/admitted under revision 3/i)).toBeVisible();
  expect(panel.queryByText(/no threshold/i)).toBeNull();
  const first = panel.getAllByRole("listitem")[0];
  expect(first).toHaveTextContent(/cleared.*no binding/i);
  expect(first).toHaveTextContent(/Admission Charter changed.*configuration changed.*configuration cleared/i);
  expect(first).not.toHaveTextContent(id(20));
});

it("clears the old snapshot before refresh, explains limits without raw errors, and retries once", async () => {
  const { user } = await inspect({ identity, state });
  const panel = facts();
  let refuse!: (error: unknown) => void;
  read.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
  const refresh = panel.getByRole("button", { name: "Refresh requirements" });
  await user.click(refresh);
  expect(panel.getByRole("status")).toHaveTextContent(/Reading/);
  expect(panel.queryByText(/Policy revision 7/)).toBeNull();
  await user.click(refresh);
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => refuse({ code: "mission_unavailable", message: "private log entry" }));
  expect(panel.getByRole("alert")).toHaveTextContent(/Workspace history.*read limits/);
  expect(panel.queryByText(/private log entry/)).toBeNull();
  expect(panel.queryByText(/No Policy published/)).toBeNull();
  read.mockResolvedValueOnce({ ...closed, state: { ...closed.state, disposition: "concluded" } });
  await user.click(panel.getByRole("button", { name: "Retry requirements" }));
  expect(panel.getByText(/Concluded/)).toBeVisible();
  expect(panel.queryByRole("alert")).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
});

it.each([
  ["mission_not_found", "That Mission is no longer available in this Workspace."],
  ["not_authenticated", "Unlock Beacon to continue."],
])("preserves the closed %s error", async (code, message) => {
  read.mockRejectedValueOnce({ code, message: "private log entry" });
  await inspect(closed);
  expect(facts().getByRole("alert")).toHaveTextContent(message);
  expect(facts().queryByText(/private log entry/)).toBeNull();
});

it("discards pending reads across collapse, a different Mission, and unmount", async () => {
  let finish!: (value: unknown) => void;
  let fail!: (value: unknown) => void;
  const pending = () => new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  read.mockImplementationOnce(pending);
  const { user, view } = await inspect(closed);
  await user.click(toggle());
  await user.click(toggle());
  await act(async () => finish({ identity, state }));
  expect(facts().getByText(id(90))).toBeVisible();
  read.mockImplementationOnce(pending);
  await user.click(facts().getByRole("button", { name: "Refresh requirements" }));
  view.rerender(cards([{ ...mission, id: id(8) }]));
  expect(toggle()).toHaveAttribute("aria-expanded", "false");
  await act(async () => fail({ code: "not_authenticated" }));
  expect(screen.queryByText("Unlock Beacon to continue.")).toBeNull();
  read.mockImplementationOnce(pending);
  await user.click(toggle());
  view.unmount();
  await act(async () => finish({ ...closed, identity: { ...identity, missionId: id(8) } }));
  expect(screen.queryByText(id(90))).toBeNull();
});

const recorded = {
  missionId: mission.id, completionId: id(90), actor: "operator",
  accountableResidentId: id(6), accountableResidentConfigurationId: id(16),
  disposition: "abandoned",
  conditionResults: [{ ordinal: 0, outcome: "not_assessed", supportCount: 2, note: "No test run" }],
  deliveredArtifactCount: 0, unfinishedWorkCount: 1,
};
const completionRegion = () => within(screen.getByRole("region", { name: "Mission completion" }));
const inspectRecorded = () =>
  completionRegion().getByRole("button", { name: "Inspect recorded Completion" });

it("inspects a matching Completion after refresh without discarding the unsent draft", async () => {
  const { user, view } = await inspect({ identity, state });
  const field = screen.getByLabelText("Completion summary");
  await user.type(field, "My unsubmitted draft");
  read.mockResolvedValueOnce(closed);
  await user.click(facts().getByRole("button", { name: "Refresh requirements" }));
  expect(bridge.mock.calls.filter(([name]) => name === "get_mission_completion")).toHaveLength(1);
  const action = inspectRecorded();
  bridge.mockClear().mockResolvedValueOnce(recorded);
  action.focus();
  await user.keyboard("{Enter}");
  const panel = completionRegion();
  expect(panel.getByText(id(90))).toBeVisible();
  expect(panel.getByText("Abandoned")).toBeVisible();
  expect(panel.getByRole("list", { name: "Recorded condition results" }))
    .toHaveTextContent("Tests pass — Not assessed · 2 cited supports · No test run");
  expect(panel.getByText(/1 unfinished item recorded/)).toBeVisible();
  expect(panel.getByText(/Impact.*not refreshed/)).toBeVisible();
  expect(bridge.mock.calls).toEqual([["get_mission_completion", { missionId: mission.id }]]);
  expect(screen.getByLabelText("Completion summary")).toHaveValue("My unsubmitted draft");
  expect(screen.getByLabelText("Completion summary")).toBeDisabled();
  expect(action).toHaveFocus();
  await expectNoWcag22Violations(view.container);
  await user.keyboard(" ");
  expect(action).toHaveAttribute("aria-expanded", "false");
  expect(panel.queryByText("Not assessed")).toBeNull();
  expect(screen.getByLabelText("Completion summary")).toHaveValue("My unsubmitted draft");
});

it.each([
  ["absence", null], ["Mission", { ...recorded, missionId: id(7) }],
  ["Completion", { ...recorded, completionId: id(91) }],
  ["disposition", { ...recorded, disposition: "concluded" }],
  ["accountable member", { ...recorded, accountableResidentId: id(7) }],
  ["configuration", { ...recorded, accountableResidentConfigurationId: id(15) }],
  ["omitted condition", { ...recorded, conditionResults: [] }],
  ["wrong ordinal", { ...recorded, conditionResults: [{ ...recorded.conditionResults[0], ordinal: 1 }] }],
] as const)("withholds a mismatched recorded Completion (%s) and permits a clean retry", async (_, response) => {
  const { user } = await inspect(closed);
  bridge.mockClear().mockResolvedValueOnce(response).mockResolvedValueOnce(recorded);
  await user.click(inspectRecorded());
  const panel = completionRegion();
  expect(panel.getByRole("alert")).toBeVisible();
  expect(panel.queryByRole("list")).toBeNull();
  expect(screen.queryByLabelText("Completion summary")).toBeNull();
  await user.click(panel.getByRole("button", { name: "Retry recorded Completion" }));
  expect(panel.getByText("Not assessed")).toBeVisible();
  expect(panel.queryByRole("alert")).toBeNull();
  expect(bridge.mock.calls.map(([name]) => name)).toEqual(["get_mission_completion", "get_mission_completion"]);
});

it.each(["failure", "success"])("discards a late inspection %s on a new Mission", async (result) => {
  const { user, view } = await inspect(closed);
  let resolve!: (value: unknown) => void;
  let reject!: (value: unknown) => void;
  bridge.mockImplementationOnce(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
  await user.click(inspectRecorded());
  view.rerender(cards([{ ...mission, id: id(81) }]));
  await screen.findByText("No completion recorded for this Mission.");
  await act(async () => {
    if (result === "success") resolve(recorded);
    else reject({ code: "not_authenticated" });
  });
  expect(completionRegion().queryByRole("alert")).toBeNull();
  expect(completionRegion().queryByRole("list")).toBeNull();
  expect(completionRegion().queryByText(id(90))).toBeNull();
});

it("pairs recorded results in the declared order even if returned out of order", async () => {
  const user = userEvent.setup();
  render(cards([{ ...mission, successConditions: ["First", "Second"] }]));
  await user.click(toggle());
  bridge.mockResolvedValueOnce({
    ...recorded,
    conditionResults: [
      { ordinal: 1, outcome: "met", supportCount: 1, note: null },
      recorded.conditionResults[0],
    ],
  });
  await user.click(inspectRecorded());
  const results = completionRegion().getAllByRole("listitem");
  expect(results[0]).toHaveTextContent("First — Not assessed · 2 cited supports");
  expect(results[1]).toHaveTextContent("Second — Met · 1 cited support");
});

it("keeps the session error private and returns keyboard focus after a retry", async () => {
  const { user } = await inspect(closed);
  bridge.mockRejectedValueOnce({ code: "not_authenticated", message: "private log entry" });
  const trigger = inspectRecorded();
  await user.click(trigger);
  expect(completionRegion().queryByText(/private log entry/)).toBeNull();
  expect(completionRegion().getByRole("alert")).toHaveTextContent("Unlock Beacon to continue.");
  bridge.mockResolvedValueOnce(recorded);
  completionRegion().getByRole("button", { name: "Retry recorded Completion" }).focus();
  await user.keyboard("{Enter}");
  expect(completionRegion().getByText("Not assessed")).toBeVisible();
  expect(trigger).toHaveFocus();
});

it("retires a hidden response and clears a visible result if the closure changes", async () => {
  const { user } = await inspect(closed);
  let finish!: (record: unknown) => void;
  bridge.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const action = inspectRecorded();
  await user.click(action);
  await user.click(action);
  bridge.mockResolvedValueOnce(recorded);
  await user.click(action);
  await act(async () => finish(null));
  expect(completionRegion().getByText("Not assessed")).toBeVisible();
  read.mockResolvedValueOnce({ ...closed, state: { ...closed.state, completionId: id(91) } });
  await user.click(facts().getByRole("button", { name: "Refresh requirements" }));
  expect(completionRegion().queryByText("Not assessed")).toBeNull();
  expect(completionRegion().getByRole("alert")).toBeVisible();
  expect(screen.queryByLabelText("Completion summary")).toBeNull();
});

it("keeps an edited draft for reference when a newer Lead read observes closure", async () => {
  const { user } = await inspect({ identity, state });
  await user.type(screen.getByLabelText("Completion summary"), "Pending");
  read.mockResolvedValueOnce(closed);
  await user.click(facts().getByRole("button", { name: "Refresh requirements" }));
  expect(screen.getByLabelText("Completion summary")).toHaveValue("Pending");
  expect(screen.getByLabelText("Completion summary")).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Review completion" })).toBeNull();
  expect(screen.queryByText(/No completion recorded/)).toBeNull();
});

it.each(["settled", "pending"])("retires a %s inspection on a positive completion retry", async (timing) => {
  let complete = false;
  let finish!: (answer: unknown) => void;
  if (timing === "pending") read.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
  bridge.mockImplementation(async (cmd) => {
    if (cmd === command) return read();
    if (cmd === "mission_publications") return [];
    if (cmd === "get_mission_completion" && complete) return {
      missionId: mission.id, completionId: id(90), actor: "operator",
      accountableResidentId: id(6), accountableResidentConfigurationId: id(16),
      disposition: "concluded",
      conditionResults: [{ ordinal: 0, outcome: "met", supportCount: 0, note: null }],
      deliveredArtifactCount: 0, unfinishedWorkCount: 0,
    };
    throw { code: "mission_completion_unavailable" };
  });
  const { user } = await inspect({ identity, state });
  const trigger = toggle();
  if (timing === "settled") expect(facts().getByText(/Policy revision 7/)).toBeVisible();
  complete = true;
  await user.click(screen.getByRole("button", { name: "Retry Mission completion" }));
  expect(await screen.findByText("Concluded")).toBeVisible();
  if (timing === "pending") {
    facts().getByRole("button", { name: "Refresh requirements" }).focus();
    await act(async () => finish({ identity, state }));
    expect(trigger).toHaveFocus();
  }
  expect(toggle()).toBe(trigger);
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText(/Policy revision 7/)).toBeNull();
  read.mockResolvedValueOnce({ ...closed, state: { ...closed.state, disposition: "concluded" } });
  await user.click(trigger);
  expect(facts().getByText(id(90))).toBeVisible();
});

async function confirmCompletion(user: ReturnType<typeof userEvent.setup>) {
  const token = "a".repeat(64);
  const choose = async (label: string, name: string) => {
    await user.click(screen.getByLabelText(label));
    await user.click(await screen.findByRole("option", { name }));
  };
  await choose("Accountable Resident", id(6));
  await choose("Disposition", "Concluded");
  await choose("Outcome for condition 1", "Met");
  await choose("Spend", "Not measured");
  await user.type(screen.getByLabelText("Why spend was not measured"), "No meter");
  await user.type(screen.getByLabelText("Completion summary"), "Fixed.");
  bridge.mockImplementationOnce(async (name, args) => {
    expect(name).toBe("preview_mission_completion");
    return {
      request: (args as { request: unknown }).request, intentSha256: token,
      workspaceId: mission.workspaceId, projectId: mission.projectId, actor: "operator",
      accountableResidentConfigurationId: id(16), declaredConditionsSha256: "b".repeat(64),
      conditions: mission.successConditions,
    };
  });
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await user.click(await screen.findByRole("button", { name: "Confirm this record cannot be replaced" }));
  expect(refreshCompletion()).toBeDisabled();
  return token;
}

it("retires the refused review and allows immediate refresh after a definite classification refusal", async () => {
  const user = userEvent.setup();
  render(cards());
  await screen.findByLabelText("Completion summary");
  await confirmCompletion(user);
  bridge.mockClear().mockRejectedValueOnce({ code: "completion_classification_required" });
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  expect(await screen.findByRole("button", { name: "Check the classification again" })).toBeEnabled();
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  expect(screen.queryByRole("button", { name: "Record completion" })).toBeNull();
  expect(refreshCompletion()).toBeEnabled();
  await user.click(refreshCompletion());
  expect(completionRegion().getByRole("status")).toHaveTextContent("Still no completion recorded");
  expect(bridge.mock.calls.map(([name]) => name)).toEqual(["record_mission_completion", "get_mission_completion"]);
});

it("keeps recovery of an uncertain submission separate from a fresh Completion check", async () => {
  const user = userEvent.setup();
  render(cards());
  await screen.findByLabelText("Completion summary");
  const token = await confirmCompletion(user);
  bridge.mockClear().mockRejectedValueOnce({ code: "mission_completion_unavailable" })
    .mockRejectedValueOnce({ code: "mission_completion_unavailable" });
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  await user.click(screen.getByRole("button", { name: "Cancel review" }));
  expect(refreshCompletion()).toBeDisabled();
  await user.click(refreshCompletion());
  bridge.mockResolvedValueOnce({ intentSha256: token }).mockResolvedValueOnce(recorded);
  await user.click(completionRegion().getByRole("button", { name: "Retry the read" }));
  expect(bridge.mock.calls.map(([name]) => name)).toEqual([
    "record_mission_completion", "get_mission_completion_intent", "get_mission_completion_intent", "get_mission_completion",
  ]);
});

it.each(["matching", "conflicting", "already recorded but unreadable"])("retires a pending inspection after completion (%s)", async (result) => {
  let finish!: (value: unknown) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { user } = await inspect(closed);
  expect(facts().getByRole("status")).toHaveTextContent(/Reading/);
  const token = await confirmCompletion(user);
  if (result === "matching") bridge.mockResolvedValueOnce({ intentSha256: token });
  else {
    bridge.mockRejectedValueOnce({ code: "completion_already_recorded" });
    if (result === "conflicting") bridge.mockResolvedValueOnce({ intentSha256: "d".repeat(64) });
    else bridge.mockRejectedValueOnce({ code: "mission_completion_unavailable" });
  }
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  expect(bridge.mock.calls.map(([name]) => name).slice(-2)).toEqual([
    "record_mission_completion",
    result === "matching" ? "get_mission_completion" : "get_mission_completion_intent",
  ]);
  if (result === "conflicting") {
    expect(screen.getByText(/A different completion is already recorded/)).toBeVisible();
    expect(screen.queryByText(/matches the reviewed details/)).toBeNull();
  }
  if (result === "already recorded but unreadable") {
    expect(within(screen.getByRole("region", { name: "Mission completion" })).getByRole("button", { name: "Retry the read" })).toBeEnabled();
    expect(screen.queryByText(/matches the reviewed details/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Record completion" })).toBeNull();
  }
  await act(async () => finish({ identity, state }));
  expect(toggle()).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText(/Policy revision 7/)).toBeNull();
  expect(read).toHaveBeenCalledOnce();
  if (result === "already recorded but unreadable") {
    read.mockResolvedValueOnce(closed);
    await user.click(toggle());
    bridge.mockClear().mockResolvedValueOnce(recorded);
    await user.click(inspectRecorded());
    expect(completionRegion().getByText("Not assessed")).toBeVisible();
    expect(completionRegion().getByRole("button", { name: "Retry the read" })).toBeEnabled();
    expect(screen.queryByText(/matches the reviewed details/)).toBeNull();
    expect(bridge.mock.calls).toEqual([["get_mission_completion", { missionId: mission.id }]]);
  }
});

it.each(["missionId", "workspaceId", "projectId", "teamId", "admittedCharterRevision"])(
  "rejects a closed result with a different %s",
  async (field) => {
    read.mockResolvedValue({ ...closed, identity: {
      ...identity, [field]: field === "admittedCharterRevision" ? 4 : id(28),
    } });
    await expect(loadMissionLeadRequirements(mission)).rejects.toThrow(/invalid Team Lead/);
  },
);

const changedMember = (change: object) => ({
  ...state, members: [{ ...members[0], ...change }, members[1]],
});
const malformed: [string, unknown][] = [
  ["null state", null],
  ["closed with a roster", { ...closed.state, members }],
  ["invalid disposition", { ...closed.state, disposition: "successful" }],
  ["a verdict", { ...state, eligible: true }],
  ["contradictory alignment", { ...state, currentCharterRevision: 4 }],
  ["foreign budget", { ...state, budgetBoundary: "free" }],
  ["partial roster", { ...state, members: members.slice(1) }],
  ["swapped roster", { ...state, members: [...members].reverse() }],
  ["another admission", changedMember({ admissionConfigurationId: id(1) })],
  ["unknown lifecycle", changedMember({ lifecycle: "available" })],
  ["activation details", changedMember({ binding: { ...members[0].binding, endpoint: "private" } })],
  ["incorrect supersession", changedMember({ binding: { ...members[0].binding, superseded: false } })],
  ["cleared but unchanged", changedMember({
    binding: { kind: "cleared" }, capabilities: { kind: "unavailable", values: ["configuration_cleared"] },
  })],
  ["compared replacement", changedMember({ currentConfigurationId: id(22), configurationChanged: true })],
  ["unknown gap", changedMember({ capabilities: { kind: "unavailable", values: ["unknown"] } })],
  ["unrequested capability", changedMember({ capabilities: { kind: "missing", values: ["work.form_team"] } })],
  ["unpublished with requirements", { ...state, policy: { ...policy, kind: "unpublished" } }],
  ["missing history", { ...state, policy: { ...policy, history: policy.history.slice(1) } }],
  ["reordered history", { ...state, policy: { ...policy, history: [...policy.history].reverse() } }],
  ["zero threshold", { ...state, policy: { ...policy, history: [
    { evidenceKind: "mission_outcome", requirement: { kind: "history_unavailable", minimumCount: 0 } },
    ...policy.history.slice(1),
  ] } }],
  ["measured history", { ...state, policy: { ...policy, history: [
    { evidenceKind: "mission_outcome", requirement: { kind: "history_unavailable", minimumCount: 2, count: 0 } },
    ...policy.history.slice(1),
  ] } }],
];
it.each(malformed)("withholds the whole read for %s", async (_case, badState) => {
  read.mockResolvedValue({ identity, state: badState });
  await expect(loadMissionLeadRequirements(mission)).rejects.toThrow(/invalid Team Lead/);
});

it("retires the view on a Workspace switch even when a Mission ID repeats", async () => {
  const { view } = await inspect({ identity, state });
  expect(facts().getByText(/Policy revision 7/)).toBeVisible();
  view.rerender(cards([{ ...mission, workspaceId: id(35) }]));
  expect(toggle()).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText(/Policy revision 7/)).toBeNull();
  expect(read).toHaveBeenCalledOnce();
});

it("exposes each Charter mismatch and clears the evidence when a replacement carries a foreign Resident", async () => {
  const snapshot = {
    ...state,
    admittedCharterCurrent: false,
    currentCharterRevision: 4,
    policy: { kind: "misaligned", revision: 7, charterRevision: 3, appliesToCurrentCharter: false },
    members: members.map((member) => ({
      ...member,
      capabilities: { kind: "unavailable", values: ["admission_charter_changed", "policy_charter_changed"] },
    })),
  };
  const { user } = await inspect({ identity, state: snapshot });
  const panel = facts();
  expect(panel.getByText(/It no longer matches the current Charter/)).toBeVisible();
  expect(panel.getAllByText(/Admission Charter changed, Policy cites an earlier Charter/)).toHaveLength(2);
  const first = panel.getAllByRole("listitem")[0];
  const details = within(first).getByText("Configuration and activation IDs");
  // jsdom does not implement Enter's native default action on a summary element.
  await user.click(details);
  expect(within(first).getByText(id(20))).toBeVisible();
  expect(within(first).getByText(id(21))).toBeVisible();
  read.mockResolvedValueOnce({ identity, state: changedMember({ residentId: id(88) }) });
  await user.click(panel.getByRole("button", { name: "Refresh requirements" }));
  expect(panel.getByRole("alert")).toHaveTextContent("Beacon could not verify Team Lead requirements.");
  expect(panel.queryByText(id(20))).toBeNull();
  expect(panel.queryByRole("list")).toBeNull();
  expect(panel.queryByText(/Policy revision 7/)).toBeNull();
});

it("never infers closure from a completion with missing condition results", async () => {
  let retry = false;
  bridge.mockImplementation(async (cmd) => {
    if (cmd === command) return read();
    if (cmd === "mission_publications") return [];
    if (cmd === "get_mission_completion") return retry ? null : {
      missionId: mission.id, completionId: id(90), actor: "operator",
      accountableResidentId: id(6), accountableResidentConfigurationId: id(16),
      disposition: "concluded", conditionResults: [],
      deliveredArtifactCount: 0, unfinishedWorkCount: 0,
    };
    throw { code: "mission_classification_unavailable" };
  });
  const { user } = await inspect({ identity, state });
  const retryRead = screen.getByRole("button", { name: "Retry Mission completion" });
  retry = true;
  await user.click(retryRead);
  expect(screen.queryByText(/A completion has since been recorded/)).toBeNull();
  expect(screen.getByLabelText("Accountable Resident")).toBeVisible();
  expect(facts().getByText(/Policy revision 7/)).toBeVisible();
});

it("keeps focus on the card when a delayed closure disables the focused draft", async () => {
  let finish!: (value: unknown) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { user } = await inspect(closed);
  await user.type(screen.getByLabelText("Completion summary"), "Pending");
  expect(screen.getByLabelText("Completion summary")).toHaveFocus();
  await act(async () => finish(closed));
  expect(screen.getByRole("region", { name: "Mission completion" })).toHaveFocus();
  expect(screen.getByLabelText("Completion summary")).toHaveValue("Pending");
});

const compareCommand = "inspect_mission_lead_evidence";
const source = { ...mission, id: id(9), teamId: id(44), charterRevision: 2 };
const evidence = {
  target: identity,
  source: { ...identity, missionId: source.id, teamId: source.teamId, admittedCharterRevision: 2 },
  ...mission.members[0], currentConfigurationId: id(16), policyRevision: 7, minimumCount: 2,
  targetAdmissionEvent: 12, sourceAdmissionEvent: 3,
  completion: {
    completionId: id(60), digest: "c".repeat(64), recordedEvent: 11, disposition: "concluded",
    accountableResidentId: id(6), accountableConfigurationId: id(16), outcomes: ["met"],
  },
};

async function comparing(successConditions = source.successConditions) {
  const user = userEvent.setup();
  const response = vi.fn<() => Promise<unknown>>().mockResolvedValue(evidence);
  const otherCalls = bridge.getMockImplementation()!;
  bridge.mockImplementation((name, args) =>
    name === compareCommand ? response() : otherCalls(name, args),
  );
  read.mockResolvedValue({ identity, state });
  const view = render(cards([mission, { ...source, successConditions }, { ...mission, id: id(8) }]));
  const card = within(screen.getAllByRole("article")[0]);
  await user.click(card.getByRole("button", { name: "Team Lead requirements" }));
  const resident = card.getByRole("radiogroup", { name: "Resident to compare" });
  const prior = card.getByRole("radiogroup", { name: "Source Mission" });
  const inspectEvidence = card.getByRole("button", { name: "Inspect evidence" });
  expect(within(resident).queryByRole("radio", { checked: true })).toBeNull();
  expect(within(prior).queryByRole("radio", { checked: true })).toBeNull();
  expect(inspectEvidence).toBeDisabled();
  const candidate = within(resident).getByRole("radio", { name: id(6) });
  const sourceChoice = within(prior).getByRole("radio", { name: new RegExp(source.id) });
  expect(within(prior).getByText(new RegExp(id(8)))).toBeVisible();
  expect(within(prior).queryByRole("radio", { name: new RegExp(mission.id) })).toBeNull();
  candidate.focus();
  await user.keyboard(" ");
  expect(candidate).toBeChecked();
  expect(inspectEvidence).toBeDisabled();
  sourceChoice.focus();
  await user.keyboard(" ");
  expect(sourceChoice).toBeChecked();
  expect(response).not.toHaveBeenCalled();
  return { user, card, resident, prior, inspectEvidence, response, view };
}

it("compares one exact prior Mission by keyboard without turning accountability into credit", async () => {
  const { user, card, inspectEvidence, prior } = await comparing();
  await user.type(card.getByLabelText("Completion summary"), "Keep me");
  inspectEvidence.focus();
  await user.keyboard("{Enter}");
  expect(bridge.mock.calls.filter(([name]) => name === compareCommand)).toEqual([
    [compareCommand, { missionId: mission.id, residentId: id(6), sourceMissionId: source.id }],
  ]);
  expect(card.getByText(/Operator attribution/i)).toBeVisible();
  expect(card.getByText(/History remains unavailable/i)).toBeVisible();
  expect(card.getByText(evidence.completion.completionId)).toBeVisible();
  expect(card.getByText(/Mission outcomes · minimum 2 · history unavailable/)).toBeVisible();
  await expectNoWcag22Violations(card.getByRole("group", { name: "Team Lead requirements snapshot" }));
  await user.click(within(prior).getByRole("radio", { name: new RegExp(id(8)) }));
  expect(card.queryByText(evidence.completion.completionId)).toBeNull();
  expect(card.getByLabelText("Completion summary")).toHaveValue("Keep me");
});

it("brings the focused Resident and source labels into view without inspecting or changing the pair", async () => {
  const { card, resident, prior, response } = await comparing();
  for (const [group, name] of [[resident, id(5)], [prior, id(8)]] as const) {
    const radio = within(group).getByRole("radio", { name: new RegExp(name) });
    const row = radio.parentElement!;
    const scroll = vi.fn();
    Object.defineProperty(row, "scrollIntoView", { value: scroll });
    Object.defineProperty(group, "clientHeight", { value: 192 });
    Object.defineProperty(row, "offsetHeight", { value: 72 });
    const selected = within(group).getByRole("radio", { checked: true });
    radio.focus();
    expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(radio).toHaveFocus();
    expect(selected).toBeChecked();
  }
  expect(response).not.toHaveBeenCalled();
  expect(card.getByRole("button", { name: "Inspect evidence" })).toBeEnabled();
});

it("starts an oversized source choice at its Mission ID", async () => {
  const { prior, response } = await comparing();
  const radio = within(prior).getByRole("radio", { name: new RegExp(id(8)) });
  const row = radio.parentElement!;
  const scroll = vi.fn();
  Object.defineProperty(row, "scrollIntoView", { value: scroll });
  Object.defineProperty(prior, "clientHeight", { value: 192 });
  Object.defineProperty(row, "offsetHeight", { value: 320 });
  radio.focus();
  expect(scroll).toHaveBeenCalledWith({ block: "start", inline: "nearest" });
  expect(response).not.toHaveBeenCalled();
});

it("visits the exact source Mission by keyboard and returns without disturbing the comparison", async () => {
  const { user, card, inspectEvidence } = await comparing();
  const [target, earlier, other] = screen.getAllByRole("article");
  const summary = card.getByLabelText("Completion summary");
  const find = screen.getByRole("searchbox");
  await user.type(summary, "Still drafting");
  await user.type(find, "Repair");
  expect(screen.getByText("3 matching Missions")).toBeVisible();
  expect(card.queryByRole("button", { name: "Jump to source Mission" })).toBeNull();
  inspectEvidence.focus();
  await user.keyboard("{Enter}");
  const visit = card.getByRole("button", { name: "Jump to source Mission" });
  const calls = bridge.mock.calls.length;
  expect(inspectEvidence).toHaveFocus();
  // Tabster's focus sentinel has no layout in jsdom. Check native Tab order in WebKit.
  visit.focus();
  expect(visit).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(earlier).toHaveFocus();
  expect(earlier.id).toBe(`mission-${source.id}`);
  expect(other).not.toHaveFocus();
  expect(earlier).not.toHaveAttribute("aria-current");
  const back = within(earlier).getByRole("button", { name: "Return to comparison" });
  expect(earlier.querySelector("button")).toBe(back);
  back.focus();
  await user.keyboard(" ");
  expect(visit).toHaveFocus();
  expect(screen.queryByRole("button", { name: "Return to comparison" })).toBeNull();
  expect(summary).toHaveValue("Still drafting");
  expect(find).toHaveValue("Repair");
  expect(target).toContainElement(visit);
  expect(card.getByText(evidence.completion.completionId)).toBeVisible();
  expect(bridge.mock.calls).toHaveLength(calls);
});

it.each(["pair", "collapse", "refresh", "replace", "policy"] as const)(
  "retires a source visit on %s even without a Completion",
  async (change) => {
    const { user, card, prior, view, response, inspectEvidence } = await comparing();
    response.mockResolvedValueOnce({ ...evidence, completion: null });
    await user.click(inspectEvidence);
    expect(card.getByText("No Completion recorded")).toBeVisible();
    await user.click(card.getByRole("button", { name: "Jump to source Mission" }));
    expect(screen.getByRole("button", { name: "Return to comparison" })).toBeVisible();
    if (change === "pair") await user.click(within(prior).getByRole("radio", { name: new RegExp(id(8)) }));
    if (change === "collapse") await user.click(card.getByRole("button", { name: "Team Lead requirements" }));
    if (change === "refresh") await user.click(card.getByRole("button", { name: "Refresh requirements" }));
    if (change === "replace") {
      response.mockRejectedValueOnce({ code: "mission_unavailable" });
      await user.click(inspectEvidence);
    }
    if (change === "policy") view.rerender(cards([mission, source], 8));
    expect(screen.queryByRole("button", { name: "Return to comparison" })).toBeNull();
    expect(card.queryByRole("button", { name: "Jump to source Mission" })).toBeNull();
  },
);

it.each(["return", "elsewhere"])("retires a visit on delayed source closure while focus is on %s", async (place) => {
  const { user, card, inspectEvidence, response } = await comparing();
  const earlier = screen.getAllByRole("article")[1];
  const sibling = within(earlier);
  response.mockResolvedValueOnce({ ...evidence, completion: null });
  await user.click(inspectEvidence);
  let finish!: (value: unknown) => void;
  bridge.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await user.click(sibling.getByRole("button", { name: "Refresh completion" }));
  expect(bridge).toHaveBeenLastCalledWith("get_mission_completion", { missionId: source.id });
  await user.click(card.getByRole("button", { name: "Jump to source Mission" }));
  const back = sibling.getByRole("button", { name: "Return to comparison" });
  const find = screen.getByRole("searchbox");
  const active = place === "return" ? back : find;
  active.focus();
  expect(active).toHaveFocus();
  await act(async () => finish({ ...recorded, missionId: source.id }));
  expect(card.getByText(/could not verify the source Completion/i)).toBeVisible();
  expect(back).not.toBeInTheDocument();
  expect(place === "return" ? earlier : find).toHaveFocus();
});

it("returns to the latest comparison even after the older one closes", async () => {
  const { user, card, inspectEvidence, response } = await comparing();
  const [, earlier, other] = screen.getAllByRole("article");
  const second = within(other);
  await user.click(inspectEvidence);
  await user.click(card.getByRole("button", { name: "Jump to source Mission" }));
  expect(earlier).toHaveFocus();

  const target = { ...identity, missionId: id(8) };
  read.mockResolvedValueOnce({ identity: target, state });
  response.mockResolvedValueOnce({ ...evidence, target });
  await user.click(second.getByRole("button", { name: "Team Lead requirements" }));
  await user.click(second.getByRole("radio", { name: id(6) }));
  await user.click(second.getByRole("radio", { name: new RegExp(source.id) }));
  await user.click(second.getByRole("button", { name: "Inspect evidence" }));
  const latest = second.getByRole("button", { name: "Jump to source Mission" });
  await user.click(latest);
  expect(earlier).toHaveFocus();
  await user.click(card.getByRole("button", { name: "Team Lead requirements" }));
  await user.click(screen.getByRole("button", { name: "Return to comparison" }));
  expect(latest).toHaveFocus();
});

it("pairs source conditions with verdicts in admission order with similar source wording", async () => {
  const conditions = ["Report delivered", "Report delivered twice", "Inspect <sample> again", "Archive verified"];
  const { user, card, response, inspectEvidence, prior } = await comparing(conditions);
  response.mockResolvedValueOnce({
    ...evidence,
    completion: { ...evidence.completion, outcomes: ["met", "not_met", "not_assessed", "assessment_inconclusive"] },
  });
  await user.type(card.getByLabelText("Completion summary"), "Unsent");
  inspectEvidence.focus();
  await user.keyboard("{Enter}");
  const list = card.getByRole("list", { name: "Source condition results" });
  const items = within(list).getAllByRole("listitem");
  expect(items).toHaveLength(4);
  expect(list).not.toHaveTextContent(mission.successConditions[0]);
  const expected = ["Met", "Not met", "Not assessed", "Assessment inconclusive"];
  items.forEach((row, index) => {
    expect(within(row).getByText(conditions[index], { normalizer: (text) => text })).toBeVisible();
    expect(within(row).getByText(expected[index])).toBeVisible();
  });
  expect(response).toHaveBeenCalledOnce();
  expect(card.getByText(/History remains unavailable/i)).toBeVisible();
  await expectNoWcag22Violations(card.getByRole("group", { name: "Team Lead requirements snapshot" }));

  await user.click(within(prior).getByRole("radio", { name: new RegExp(id(8)) }));
  expect(card.queryByRole("list", { name: "Source condition results" })).toBeNull();
  expect(card.queryByText("Archive verified")).toBeNull();
  response.mockResolvedValueOnce({
    ...evidence, source: { ...identity, missionId: id(8) }, completion: null,
  });
  await user.click(inspectEvidence);
  expect(card.getByText("No Completion recorded")).toBeVisible();
  expect(card.queryByText("Archive verified")).toBeNull();
  expect(card.getByLabelText("Completion summary")).toHaveValue("Unsent");
});

it("shows no source text from an incomplete result and pairs the verified retry", async () => {
  const { user, card, response, inspectEvidence } = await comparing(["Archive one", "Archive two"]);
  // The default reply has one condition, as does the target, but this source has two.
  await user.click(inspectEvidence);
  expect(card.getByText(/could not verify this evidence/i)).toBeVisible();
  expect(card.queryByText("Archive one")).toBeNull();
  expect(card.queryByRole("list", { name: "Source condition results" })).toBeNull();
  response.mockResolvedValueOnce({
    ...evidence, completion: { ...evidence.completion, outcomes: ["not_met", "met"] },
  });
  await user.click(inspectEvidence);
  const list = card.getByRole("list", { name: "Source condition results" });
  const items = within(list).getAllByRole("listitem");
  expect(items[0]).toHaveTextContent("Archive one — Not met");
  expect(items[1]).toHaveTextContent("Archive two — Met");
});

it("drops a delayed comparison after closing requirements, then observes an open source", async () => {
  const { user, card, inspectEvidence, response } = await comparing();
  let finish!: (value: unknown) => void;
  response.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await user.click(inspectEvidence);
  const button = card.getByRole("button", { name: "Team Lead requirements" });
  await user.click(button);
  await user.click(button);
  await act(async () => finish(evidence));
  expect(card.queryByText(id(60))).toBeNull();
  response.mockResolvedValueOnce({ ...evidence, completion: null });
  await user.click(card.getByRole("radio", { name: new RegExp(id(6)) }));
  await user.click(card.getByRole("radio", { name: new RegExp(source.id) }));
  await user.click(card.getByRole("button", { name: "Inspect evidence" }));
  expect(card.getByText("No Completion recorded")).toBeVisible();
  expect(card.getByText(/History remains unavailable/i)).toBeVisible();
  read.mockResolvedValueOnce(closed);
  await user.click(card.getByRole("button", { name: "Refresh requirements" }));
  expect(card.queryByRole("radiogroup", { name: "Source Mission" })).toBeNull();
  expect(card.getByText(id(90))).toBeVisible();
});

it("rejects a mismatched evidence snapshot and accepts an explicit retry", async () => {
  const { user, card, inspectEvidence, response } = await comparing();
  response.mockResolvedValueOnce({ ...evidence, currentConfigurationId: id(72) });
  await user.click(inspectEvidence);
  expect(card.getByText(/could not verify this evidence/i)).toBeVisible();
  expect(card.queryByText(id(60))).toBeNull();
  response.mockResolvedValueOnce({ ...evidence, completion: {
    ...evidence.completion, disposition: "abandoned", recordedEvent: 18,
    accountableResidentId: id(5), accountableConfigurationId: id(15), outcomes: ["not_assessed"],
  } });
  await user.click(inspectEvidence);
  expect(card.getByText("Abandoned")).toBeVisible();
  expect(card.getByText(/Recorded after target admission/)).toBeVisible();
  expect(card.getByText(/Different Resident/)).toBeVisible();
  expect(card.getByText("Not assessed")).toBeVisible();
  expect(card.queryByText(/could not verify this evidence/i)).toBeNull();
});

it("retires the comparison when the source closes under a pending request", async () => {
  const { user, card, inspectEvidence, response } = await comparing();
  let finish!: (value: unknown) => void;
  response.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await user.click(inspectEvidence);
  read.mockResolvedValueOnce({ ...closed, identity: evidence.source });
  const sibling = within(screen.getAllByRole("article")[1]);
  await user.click(sibling.getByRole("button", { name: "Team Lead requirements" }));
  expect(sibling.getByText(id(90))).toBeVisible();
  await act(async () => finish({ ...evidence, completion: null }));
  expect(card.queryByText("No Completion recorded")).toBeNull();
  response.mockResolvedValueOnce({ ...evidence, completion: null });
  await user.click(inspectEvidence);
  expect(card.getByText(/could not verify the source Completion/i)).toBeVisible();
  // A second valid-looking but different ID/disposition cannot displace known closure.
  await user.click(inspectEvidence);
  expect(card.getByText(/could not verify the source Completion/i)).toBeVisible();
  expect(card.queryByText(id(60))).toBeNull();
});

it("refuses unrelated, contradictory or expanded evidence replies before display", async () => {
  const { user, card, inspectEvidence, response } = await comparing();
  const c = evidence.completion;
  for (const change of [
    { source: { ...evidence.source, projectId: id(72) } },
    { source: identity }, { target: evidence.source }, { residentId: id(5) },
    { policyRevision: 8 }, { minimumCount: 1 }, { admissionConfigurationId: id(15) },
    { sourceAdmissionEvent: 12 }, { targetAdmissionEvent: Number.MAX_SAFE_INTEGER + 1 },
    { completion: undefined }, { credit: 1 },
    ...[
      { recordedEvent: 3 }, { recordedEvent: 12 }, { digest: "unknown" },
      { accountableConfigurationId: id(15) }, { accountableResidentId: id(7) },
      { outcomes: [] }, { outcomes: ["passed"] }, { outcomes: ["met", "met"] }, { qualified: true },
    ].map((fields) => ({ completion: { ...c, ...fields } })),
  ]) {
    response.mockResolvedValueOnce({ ...evidence, ...change });
    await user.click(inspectEvidence);
    expect(card.getByText(/could not verify this evidence/i)).toBeVisible();
    expect(card.queryByText(/Operator attribution/i)).toBeNull();
  }
});

it("keeps the source draft and invalidates a pending sibling read when comparison discovers closure", async () => {
  const { user, card, inspectEvidence, response } = await comparing();
  const [, sourceCard, later] = screen.getAllByRole("article");
  const other = within(later);
  const laterIdentity = { ...identity, missionId: id(8) };
  read.mockResolvedValueOnce({ identity: laterIdentity, state: {
    ...state,
  } });
  await user.click(other.getByRole("button", { name: "Team Lead requirements" }));
  await user.click(other.getByRole("radio", { name: new RegExp(id(6)) }));
  await user.click(other.getByRole("radio", { name: new RegExp(source.id) }));
  let earlier!: (value: unknown) => void;
  response.mockImplementationOnce(() => new Promise((resolve) => { earlier = resolve; }));
  await user.click(other.getByRole("button", { name: "Inspect evidence" }));
  let discovered!: (value: unknown) => void;
  response.mockImplementationOnce(() => new Promise((resolve) => { discovered = resolve; }));
  await user.click(inspectEvidence);
  const summary = () => within(sourceCard).getByLabelText("Completion summary");
  await user.type(summary(), "Keep my unsent summary");
  await act(async () => discovered(evidence));
  expect(summary()).toHaveValue("Keep my unsent summary");
  expect(summary()).toBeDisabled();
  expect(within(sourceCard).getByRole("region", { name: "Mission completion" })).toHaveFocus();
  expect(card.getByText(id(60))).toBeVisible();
  await act(async () => earlier({ ...evidence, target: laterIdentity, completion: null }));
  expect(other.queryByText("No Completion recorded")).toBeNull();
  expect(card.getByText(id(60))).toBeVisible();
});

it("retires old requirements on new Policy without remounting the Completion editor", async () => {
  const { user, card, inspectEvidence, view } = await comparing();
  await user.type(card.getByLabelText("Completion summary"), "Retain");
  await user.click(inspectEvidence);
  expect(card.getByText(id(60))).toBeVisible();
  view.rerender(cards([mission, source, { ...mission, id: id(8) }], 8));
  expect(card.queryByText(id(60))).toBeNull();
  expect(card.queryByRole("radiogroup", { name: "Resident to compare" })).toBeNull();
  expect(card.getByLabelText("Completion summary")).toHaveValue("Retain");
});

const proofLabel = (residentId: string) => `What still needs proof? Resident ${residentId}`;

it("opens one Resident's proof gaps without fetching history on a first Mission", async () => {
  const multi = policy.history.map((row) => row.evidenceKind === "receipt"
    ? { ...row, requirement: { kind: "history_unavailable", minimumCount: 3 } }
    : row);
  const { user } = await inspect({ identity, state: { ...state, policy: { ...policy, history: multi } } });
  const panel = facts();
  const first = panel.getByLabelText(proofLabel(id(6)));
  const second = panel.getByLabelText(proofLabel(id(5)));
  const calls = bridge.mock.calls.length;
  // Native summary keyboard behavior is exercised in the packaged trial.
  await user.click(first);
  const proof = within(first.closest("details")!);
  expect(proof.getByText(/configuration covers the required capabilities/i)).toBeVisible();
  expect(proof.getByText(/Resident is suspended/)).toBeVisible();
  expect(proof.getByText(/bound activation was superseded/i)).toBeVisible();
  expect(proof.getByText(/latest activation is inactive/i)).toBeVisible();
  expect(proof.getByText(/Mission outcomes · minimum 2 · verified total unknown/)).toBeVisible();
  expect(proof.getByText(/Receipts · minimum 3 · verified total unknown/)).toBeVisible();
  expect(first.closest("details")).not.toHaveTextContent(/Evaluations|0 of|[0-9] remaining/i);
  expect(second.closest("details")).not.toHaveAttribute("open");
  await user.click(second);
  expect(within(second.closest("details")!).getByText(/Capability gap · Coordinate Missions/)).toBeVisible();
  expect(bridge.mock.calls).toHaveLength(calls);
  await expectNoWcag22Violations(screen.getByRole("group", { name: "Team Lead requirements snapshot" }));
  await user.click(panel.getByRole("button", { name: "Refresh requirements" }));
  expect(panel.getByLabelText(proofLabel(id(6))).closest("details")).not.toHaveAttribute("open");
});

it("explains only the positive evidence kinds even without an outcome rule or a source Mission", async () => {
  const history = policy.history.map(({ evidenceKind }) => ({
    evidenceKind,
    requirement: evidenceKind === "mission_outcome"
      ? { kind: "no_threshold" } : { kind: "history_unavailable", minimumCount: 1 },
  }));
  const { user } = await inspect({ identity, state: { ...state, policy: { ...policy, history } } });
  const summary = facts().getByLabelText(proofLabel(id(6)));
  await user.click(summary);
  const proof = summary.closest("details");
  expect(proof).toHaveTextContent(/evaluation this Resident performed/i);
  expect(proof).toHaveTextContent(/publishing a rule/i);
  expect(proof).toHaveTextContent(/spending limit/i);
  expect(proof).toHaveTextContent(/Receipt to this Resident/i);
  expect(proof).not.toHaveTextContent(/mission outcomes|completion|history verified|0 of/i);
  expect(facts().queryByText("Compare prior Mission")).toBeNull();
});

it("withholds expected proof when Policy is unknown and the binding is cleared", async () => {
  const { user } = await inspect({ identity, state: {
    ...state,
    policy: { kind: "unpublished" },
    members: members.map((member, i) => ({
      ...member, configurationChanged: true, currentConfigurationId: id(40 + i),
      binding: { kind: "cleared" },
      capabilities: { kind: "unavailable", values: ["policy_unpublished", "configuration_changed", "configuration_cleared"] },
    })),
  } });
  const summary = facts().getByLabelText(proofLabel(id(5)));
  await user.click(summary);
  const proof = summary.closest("details");
  expect(proof).toHaveTextContent("No published Policy · evidence requirements unknown");
  expect(proof).toHaveTextContent("no activation binding");
  expect(proof).not.toHaveTextContent(/Capability gap|configuration covers|minimum/);
});

it("keeps an earlier all-met match separate from attributable proof and retires it on closure", async () => {
  const { user, card, inspectEvidence } = await comparing();
  await user.click(inspectEvidence);
  expect(card.getByText(/Same Resident/)).toBeVisible();
  expect(card.getByText("Met")).toBeVisible();
  const summary = card.getByLabelText(proofLabel(id(6)));
  await user.click(summary);
  expect(summary.closest("details")).toHaveTextContent(/even if every condition was met/i);
  expect(summary.closest("details")).toHaveTextContent(/verified total unknown/);
  read.mockResolvedValueOnce(closed);
  await user.click(card.getByRole("button", { name: "Refresh requirements" }));
  expect(card.queryByLabelText(proofLabel(id(6)))).toBeNull();
  expect(card.queryByText(/Same Resident/)).toBeNull();
});
const refreshCompletion = () => completionRegion().getByRole("button", { name: "Refresh completion" });

it("refreshes Completion directly, preserving a draft across absence and verified closure", async () => {
  const user = userEvent.setup();
  const view = render(cards());
  const field = await screen.findByLabelText("Completion summary");
  await user.type(field, "Keep my draft");
  bridge.mockClear();
  refreshCompletion().focus();
  await user.keyboard("{Enter}");
  expect(completionRegion().getByRole("status")).toHaveTextContent("Still no completion recorded");
  expect(field).toHaveValue("Keep my draft");
  expect(field).toBeEnabled();
  bridge.mockResolvedValueOnce(recorded);
  await user.click(refreshCompletion());
  const panel = completionRegion();
  expect(panel.getByText(id(90))).toBeVisible();
  expect(panel.getByRole("list", { name: "Recorded condition results" }))
    .toHaveTextContent("Tests pass — Not assessed · 2 cited supports · No test run");
  expect(panel.getByLabelText("Completion summary")).toHaveValue("Keep my draft");
  expect(panel.getByLabelText("Completion summary")).toBeDisabled();
  expect(panel.queryByRole("button", { name: "Review completion" })).toBeNull();
  expect(screen.getByRole("region", { name: "Mission completion" })).toHaveFocus();
  expect(bridge.mock.calls).toEqual(Array(2).fill(["get_mission_completion", { missionId: mission.id }]));
  await expectNoWcag22Violations(view.container);
});

it.each([
  ["Mission", { ...recorded, missionId: id(9) }],
  ["configuration", { ...recorded, accountableResidentConfigurationId: id(20) }],
  ["conditions", { ...recorded, conditionResults: [] }],
])("refuses a refreshed Completion with a different %s and keeps the draft for retry", async (_, wrong) => {
  const user = userEvent.setup();
  render(cards());
  const field = await screen.findByLabelText("Completion summary");
  await user.type(field, "Still local");
  bridge.mockResolvedValueOnce(wrong);
  await user.click(refreshCompletion());
  const panel = completionRegion();
  // The session reader rejects a different Mission before the view can match the admission.
  expect(panel.getByRole("alert")).toHaveTextContent(
    wrong.missionId !== mission.id ? "Beacon could not complete that local request." : "The Mission completion could not be verified.",
  );
  expect(panel.queryByText(/no completion recorded/i)).toBeNull();
  expect(panel.queryByText(id(90))).toBeNull();
  expect(field).toBeEnabled();
  expect(field).toHaveValue("Still local");
  await user.click(refreshCompletion());
  expect(panel.queryByRole("alert")).toBeNull();
  expect(panel.getByRole("status")).toHaveTextContent("Still no completion recorded");
});

it("blocks a valid review while refreshing or refused and restores it only on confirmed absence", async () => {
  const user = userEvent.setup();
  render(cards());
  await screen.findByLabelText("Completion summary");
  for (const [label, name] of [
    ["Accountable Resident", id(6)], ["Disposition", "Concluded"],
    ["Outcome for condition 1", "Met"], ["Spend", "Not measured"],
  ]) {
    await user.click(screen.getByLabelText(label));
    await user.click(await screen.findByRole("option", { name }));
  }
  await user.type(screen.getByLabelText("Why spend was not measured"), "No meter");
  await user.type(screen.getByLabelText("Completion summary"), "Done");
  const review = screen.getByRole("button", { name: "Review completion" });
  expect(review).toBeEnabled();
  let fail!: (reason: unknown) => void;
  bridge.mockClear().mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  await user.click(refreshCompletion());
  expect(refreshCompletion()).toHaveAttribute("aria-disabled", "true");
  await user.keyboard("{Enter}");
  expect(review).toBeDisabled();
  await user.click(review);
  await act(async () => fail({ code: "not_authenticated", message: "private trace" }));
  expect(completionRegion().getByRole("alert")).toHaveTextContent("Unlock Beacon to continue.");
  expect(screen.queryByText(/private trace/)).toBeNull();
  expect(review).toBeDisabled();
  await user.click(review);
  expect(bridge).toHaveBeenCalledTimes(1);
  await user.click(refreshCompletion());
  expect(review).toBeEnabled();
  expect(bridge).toHaveBeenCalledTimes(2);
});

it("retires a pending Completion refresh when Lead requirements observe another record", async () => {
  const user = userEvent.setup();
  render(cards());
  await screen.findByLabelText("Completion summary");
  let finish!: (value: unknown) => void;
  bridge.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await user.click(refreshCompletion());
  await user.click(toggle());
  await act(async () => finish({ ...recorded, completionId: id(99) }));
  expect(screen.queryByText(id(99))).toBeNull();
  expect(completionRegion().queryByRole("alert")).toBeNull();
  expect(inspectRecorded()).toBeVisible();
});

it("retires a pending refresh on a Mission switch, even when the original card returns", async () => {
  const user = userEvent.setup();
  const view = render(cards());
  await screen.findByLabelText("Completion summary");
  let finish!: (value: unknown) => void;
  bridge.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await user.click(refreshCompletion());
  await act(async () => view.rerender(cards([{ ...mission, id: id(10) }])));
  await act(async () => view.rerender(cards()));
  await act(async () => finish(recorded));
  expect(refreshCompletion()).toBeEnabled();
  expect(screen.queryByText(id(90))).toBeNull();
});
