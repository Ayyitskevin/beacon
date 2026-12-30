import { invoke } from "@tauri-apps/api/core";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { MissionCompletion } from "./MissionCompletion";
import type { MissionView } from "./session";
import { expectNoWcagViolations } from "./test/axe";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);

// The same instance kept mounted across a Mission change. Through `ProjectMissions` each Mission
// card is keyed by its own id, so leaving a Project UNMOUNTS the component and a late `setState` is
// a silent no-op -- which means the App-level bars witness the unmount path and NOT the lifetime
// guard. Re-rendering this component with a different `mission` prop is the path where the guard is
// the only thing standing between a stale answer and the current Mission's state.
const FIRST = "88888888-8888-4888-8888-8888888c3000";
const SECOND = "88888888-8888-4888-8888-8888888c3111";

function mission(id: string, outcome: string): MissionView {
  return {
    id,
    workspaceId: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    charterRevision: 1,
    teamId: "33333333-3333-4333-8333-333333333333",
    desiredOutcome: outcome,
    successConditions: ["Only condition"],
    constraints: [],
    prohibitions: [],
    lifecycle: "admitted",
    admittedBy: "operator",
    admittedAtMs: 126,
    members: [
      {
        residentId: "44444444-4444-4444-8444-444444444444",
        admissionConfigurationId: "55555555-5555-4555-8555-555555555555",
      },
    ],
  } as unknown as MissionView;
}

function completionFor(missionId: string) {
  return {
    missionId,
    completionId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
    actor: "operator",
    accountableResidentId: "44444444-4444-4444-8444-444444444444",
    accountableResidentConfigurationId: "55555555-5555-4555-8555-555555555555",
    disposition: "concluded",
    conditionResults: [{ ordinal: 0, outcome: "met", supportCount: 0, note: null }],
    deliveredArtifactCount: 0,
    unfinishedWorkCount: 0,
  };
}

beforeEach(() => {
  invokeMock.mockReset();
});

it("renders the held stale payload when it IS the current Mission", async () => {
  // The control that makes the two bars below mean something: this exact payload renders, so its
  // absence there is the guard and not an invalid fixture.
  invokeMock.mockImplementation(() => Promise.resolve(completionFor(FIRST)));
  const { container } = render(<MissionCompletion mission={mission(FIRST, "First")} />);
  expect(await screen.findByText("Concluded"), "C3.UNIT.STALE_PAYLOAD_IS_VALID").toBeVisible();
  await expectNoWcagViolations(container);
});

it.each(["member", "configuration", "different roster rows"])(
  "withholds an initial Completion with a mismatched %s and never records that closure",
  async (reason) => {
    const current = mission(FIRST, "First");
    const other = {
      residentId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
      admissionConfigurationId: "cccccccc-dddd-4eee-8fff-000000000000",
    };
    if (reason === "different roster rows") current.members = [...current.members, other];
    const invalid = {
      ...completionFor(FIRST),
      ...(reason === "member"
        ? { accountableResidentId: other.residentId }
        : { accountableResidentConfigurationId: other.admissionConfigurationId }),
    };
    const observed = vi.fn();
    invokeMock.mockResolvedValueOnce(invalid);
    render(<MissionCompletion mission={current} onClosed={observed} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("The Mission completion could not be verified.");
    expect(screen.queryByText("Concluded")).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText("No completion recorded for this Mission.")).toBeNull();
    expect(observed).not.toHaveBeenCalled();
  },
);

it("a stale success for the previous Mission cannot replace or release the current read", async () => {
  let releaseFirst!: (value: unknown) => void;
  const first = new Promise<unknown>((resolve) => {
    releaseFirst = resolve;
  });
  const second = new Promise<unknown>(() => {});
  invokeMock.mockImplementation((_command, args) =>
    (args as { missionId: string }).missionId === FIRST ? first : second,
  );

  const view = render(<MissionCompletion mission={mission(FIRST, "First")} />);
  expect(screen.queryByText("Loading the Mission completion")).not.toBeNull();
  // SAME instance, different Mission: the effect cleans up and re-runs, and the component stays
  // mounted, so a late write would really land.
  view.rerender(<MissionCompletion mission={mission(SECOND, "Second")} />);

  await act(async () => {
    releaseFirst(completionFor(FIRST));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(screen.queryByText("Concluded"), "C3.UNIT.STALE_SUCCESS_DOES_NOT_REPLACE").toBeNull();
  expect(
    screen.queryByText("Loading the Mission completion"),
    "C3.UNIT.STALE_SUCCESS_DOES_NOT_RELEASE_PENDING",
  ).not.toBeNull();
});

it("a stale rejection for the previous Mission plants no failure on the current read", async () => {
  let rejectFirst!: (cause: unknown) => void;
  const first = new Promise<unknown>((_resolve, reject) => {
    rejectFirst = reject;
  });
  const second = new Promise<unknown>(() => {});
  invokeMock.mockImplementation((_command, args) =>
    (args as { missionId: string }).missionId === FIRST ? first : second,
  );

  const view = render(<MissionCompletion mission={mission(FIRST, "First")} />);
  view.rerender(<MissionCompletion mission={mission(SECOND, "Second")} />);

  await act(async () => {
    rejectFirst(new Error("the local request failed"));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(
    screen.queryByRole("button", { name: "Retry Mission completion" }),
    "C3.UNIT.STALE_REJECTION_PLANTS_NO_FAILURE",
  ).toBeNull();
  expect(
    screen.queryByText("Loading the Mission completion"),
    "C3.UNIT.STALE_REJECTION_DOES_NOT_RELEASE_PENDING",
  ).not.toBeNull();
});

// "completion_already_recorded" establishes closure without naming the Completion.
async function closedWithoutIdentity() {
  const user = userEvent.setup();
  const current = mission(FIRST, "First");
  invokeMock.mockResolvedValueOnce(null);
  const view = render(<MissionCompletion mission={current} onClosed={() => {}} />);
  await user.type(await screen.findByLabelText("Completion summary"), "My unsubmitted draft");
  const observe = (observation: "recorded" | "conflict" | { completionId: string; disposition: "concluded" }) =>
    view.rerender(<MissionCompletion mission={current} closed observation={observation} onClosed={() => {}} />);
  observe("recorded");
  return { user, view, observe };
}

it("can inspect a Completion whose identity was never observed, keeping the draft", async () => {
  const { user, view } = await closedWithoutIdentity();
  const action = screen.getByRole("button", { name: "Inspect recorded Completion" });
  invokeMock.mockResolvedValueOnce(completionFor(FIRST));
  await user.click(action);
  expect(await screen.findByText(completionFor(FIRST).completionId)).toBeVisible();
  expect(screen.getByText("Concluded")).toBeVisible();
  expect(screen.getByLabelText("Completion summary")).toHaveValue("My unsubmitted draft");
  expect(action).toHaveFocus();
  await expectNoWcagViolations(view.container);
});

it.each([
  ["no Completion", null],
  ["another Resident's Completion", {
    ...completionFor(FIRST), accountableResidentId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
  }],
])("refuses %s when the identity was never observed", async (_reason, answer) => {
  const { user } = await closedWithoutIdentity();
  invokeMock.mockResolvedValueOnce(answer);
  await user.click(screen.getByRole("button", { name: "Inspect recorded Completion" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The recorded Completion could not be verified.");
  expect(screen.queryByText("Concluded")).toBeNull();
  expect(screen.getByRole("button", { name: "Retry recorded Completion" })).toBeVisible();
});

it("rechecks an inspected Completion when its identity is observed later", async () => {
  const { user, observe } = await closedWithoutIdentity();
  const { completionId } = completionFor(FIRST);
  const action = screen.getByRole("button", { name: "Inspect recorded Completion" });
  invokeMock.mockResolvedValueOnce(completionFor(FIRST));
  await user.click(action);
  await screen.findByText(completionId);
  observe({ completionId, disposition: "concluded" });
  expect(screen.getByText(completionId)).toBeVisible();
  expect(action).toHaveFocus();
  observe({ completionId: "77777777-7777-4888-8999-aaaaaaaaaaaa", disposition: "concluded" });
  expect(screen.queryByText(completionId)).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("The recorded Completion could not be verified.");
});

it("offers no inspection once closure evidence conflicts", async () => {
  const { observe } = await closedWithoutIdentity();
  observe("conflict");
  expect(screen.getByRole("alert")).toHaveTextContent("does not match the observed closure");
  expect(screen.queryByRole("button", { name: /recorded Completion/ })).toBeNull();
});
