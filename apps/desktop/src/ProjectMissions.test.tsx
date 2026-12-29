import { invoke } from "@tauri-apps/api/core";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";

import { ProjectMissions } from "./ProjectMissions";
import { missionEditor } from "./projectDrafts";
import type { Draft } from "./useProjectEditor";
import { expectNoWcag22Violations, expectNoWcagViolations } from "./test/axe";
import type { MissionDraft, MissionView, ProjectCharter, ProjectView, TeamView } from "./session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);
const workspaceId = "11111111-1111-4111-8111-111111111111";
const projectId = "33333333-3333-4333-8333-333333333333";
const teamId = "55555555-5555-4555-8555-555555555555";
const residentId = "22222222-2222-4222-8222-222222222222";
const configurationId = "77777777-7777-4777-8777-777777777777";
const otherTeamId = "99999999-9999-4999-8999-999999999999";

// The Project charter carries DIFFERENT constraints and prohibitions from the Mission, so a card
// that rendered the charter's lists instead of the Mission's would fail rather than coincide.
const project: ProjectView = {
  id: projectId,
  workspaceId,
  name: "Beacon Alpha",
  charter: {
    revision: 2,
    purpose: "Build a trustworthy local software product.",
    desiredOutcomes: ["Ship an attributable Mission"],
    constraints: ["CHARTER constraint, not the Mission's"],
    prohibitions: ["CHARTER prohibition, not the Mission's"],
    autonomyProfile: "supervised",
    budgetBoundary: "no_spend",
    externalEffects: "prohibited",
    authoredAtMs: 123,
  },
  createdAtMs: 120,
} as unknown as ProjectView;

const team: TeamView = {
  id: teamId,
  workspaceId,
  projectId,
  name: "Alpha Team",
  formedBy: "operator",
  formedAtMs: 125,
  members: [
    {
      residentId,
      formationConfigurationId: configurationId,
      currentConfigurationId: configurationId,
      eligibleNow: true,
      ineligibilityReasons: [],
    },
  ],
} as unknown as TeamView;

const fullMission: MissionView = {
  id: "88888888-8888-4888-8888-888888888888",
  workspaceId,
  projectId,
  charterRevision: 2,
  teamId,
  desiredOutcome: "Ship one reviewed Beacon feature",
  successConditions: ["FIRST condition authored", "SECOND condition authored"],
  constraints: ["FIRST constraint authored", "SECOND constraint authored"],
  prohibitions: ["FIRST prohibition authored", "SECOND prohibition authored"],
  lifecycle: "admitted",
  admittedBy: "operator",
  admittedAtMs: 126,
  members: [{ residentId, admissionConfigurationId: configurationId }],
} as unknown as MissionView;

const bareMission: MissionView = {
  ...fullMission,
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  teamId: otherTeamId,
  desiredOutcome: "Second Mission on this Project",
  successConditions: ["Only condition"],
  constraints: [],
  prohibitions: [],
} as unknown as MissionView;

function renderMissions(missions: MissionView[], teams: TeamView[] | null = [team]) {
  return render(<ProjectMissions {...missionProps(missions, teams)} />);
}

function missionProps(
  missions: MissionView[],
  teams: TeamView[] | null = [team],
  draft: Draft<"mission"> | null = null,
  onSubmit: (mission: MissionDraft) => void = () => {},
) {
  return {
    readFailure: "",
    onRetryRead: vi.fn(),
    project,
    teams,
    missions,
    linkedMissionId: null,
    draft,
    busy: false,
    onOpenComposer: () => {},
    onCancel: () => {},
    onSubmit,
    onCopyObjectLink: () => {},
  };
}

const cardFor = (outcome: string): HTMLElement => {
  const heading = screen.getByText(outcome);
  const card = heading.closest("article");
  if (card === null) throw new Error(`no Mission card for ${outcome}`);
  return card;
};

const textsOf = (list: HTMLElement): string[] =>
  within(list)
    .getAllByRole("listitem")
    .map((item) => item.textContent?.trim() ?? "");

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation((command) => {
    if (command === "mission_publications") return Promise.resolve([]);
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });
});

const twoLines = "Ship one reviewed\nBeacon feature";
const advice = /Keep Desired outcome on one line/i;
const unavailable = /Outcome document unavailable/i;

function renderAdmission() {
  const submit = vi.fn();
  function Admission() {
    const [editor, setEditor] = useState(() => missionEditor(project.charter.revision));
    const draft: Draft<"mission"> = {
      ...editor,
      submitting: false,
      onUseCurrent: vi.fn(),
      onEdited: (update) => setEditor((current) => ({
        ...current,
        fields: { ...current.fields, ...update },
      })),
    };
    return <ProjectMissions {...missionProps([], [team], draft, submit)} />;
  }
  const { container } = render(<Admission />);
  return {
    container,
    submit,
    title: screen.getByRole("textbox", { name: "Desired outcome" }),
    conditions: screen.getByRole("textbox", { name: "Success conditions" }),
  };
}

it("describes the Outcome limitation without changing the admitted text or blocking submission", async () => {
  const user = userEvent.setup();
  const { title, conditions, submit, container } = renderAdmission();
  await user.click(screen.getByRole("radio", { name: `${team.name} ${team.id}` }));
  await user.click(conditions);
  await user.paste(fullMission.successConditions.join("\n"));
  await user.click(title);
  await user.paste(`\n${twoLines}\n`);

  expect(title).toHaveValue(`\n${twoLines}\n`);
  expect(title).toHaveAccessibleDescription(advice);
  expect(title).toHaveAccessibleDescription(/Outcome document/i);
  expect(screen.getByText(advice)).toBeVisible();
  expect(conditions).not.toHaveAccessibleDescription(advice);
  expect(title).not.toHaveAttribute("aria-invalid", "true");
  await expectNoWcagViolations(container);
  const admit = screen.getByRole("button", { name: "Admit Mission" });
  expect(admit).toBeEnabled();
  expect(submit).not.toHaveBeenCalled();
  await user.click(admit);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    desiredOutcome: twoLines,
    successConditions: fullMission.successConditions,
  }));
  expect(invokeMock).not.toHaveBeenCalled();
});

it("clears the advice after editing, ignoring outer line breaks and separate success conditions", async () => {
  const user = userEvent.setup();
  const { title, conditions } = renderAdmission();
  await user.click(conditions);
  await user.paste(fullMission.successConditions.join("\n"));
  await user.click(title);
  await user.paste(twoLines);
  expect(title).toHaveAccessibleDescription(advice);

  await user.clear(title);
  await user.paste(`\n${fullMission.desiredOutcome}\n`);
  expect(title).toHaveValue(`\n${fullMission.desiredOutcome}\n`);
  expect(title).not.toHaveAccessibleDescription(advice);
  expect(screen.queryByText(advice)).toBeNull();
  expect(conditions).toHaveValue(fullMission.successConditions.join("\n"));
  expect(invokeMock).not.toHaveBeenCalled();
});

const chooseOutcomes = "Choose Charter outcomes";
const addSelected = () => screen.getByRole("button", { name: "Add selected conditions" });
const choices = ["List tasks", "Reopen  tasks", "목록 표시", "list tasks"];
const choiceProject = { ...project, charter: { ...project.charter, desiredOutcomes: choices } };

function renderChoices(successConditions: string) {
  const submit = vi.fn();
  function Form({ owner = choiceProject, busy = false, submitting = false }: {
    owner?: ProjectView; busy?: boolean; submitting?: boolean;
  }) {
    const [fields, edit] = useState({
      teamId, desiredOutcome: "Reopen", successConditions, constraints: "Local", prohibitions: "No uploads",
    });
    const [revision, adopt] = useState(project.charter.revision);
    const draft: Draft<"mission"> = {
      ...missionEditor(revision), fields, submitting, onUseCurrent: () => adopt(owner.charter.revision),
      onEdited: (patch) => edit((previous) => ({ ...previous, ...patch })),
    };
    return <ProjectMissions {...missionProps([], [team], draft, submit)} project={owner} busy={busy} />;
  }
  return { ...render(<Form />), Form, submit, conditions: screen.getByRole("textbox", { name: "Success conditions" }) };
}

it("Choose outcomes appends in Charter order and admits only the explicitly submitted draft", async () => {
  const user = userEvent.setup();
  const original = "  List tasks  \n\nKeep IDs  ";
  const { conditions, container, submit } = renderChoices(original);
  const summary = screen.getByText(chooseOutcomes);
  await user.click(screen.getByText(chooseOutcomes));
  const boxes = screen.getAllByRole("checkbox");
  expect(boxes).toHaveLength(choices.length);
  boxes.forEach((box, index) => {
    expect(box).toHaveAccessibleName(choices[index].replace(/ +/g, " "));
    expect(box).not.toBeChecked();
  });
  expect(boxes[0]).toBeDisabled();
  expect(boxes[0]).toHaveAccessibleDescription("Already added");
  expect(boxes[3]).toBeEnabled();
  expect(addSelected()).toBeDisabled();
  await user.click(boxes[2]);
  boxes[1].focus();
  await user.keyboard(" ");
  // Folding the same list to check the draft must not discard uncommitted choices.
  await user.click(summary);
  expect(summary.closest("details")).not.toHaveAttribute("open");
  await user.click(summary);
  expect(boxes[1]).toBeChecked();
  expect(boxes[2]).toBeChecked();
  expect(conditions).toHaveValue(original);
  await expectNoWcag22Violations(container);
  addSelected().focus();
  await user.keyboard("{Enter}");
  expect(screen.getByText(chooseOutcomes).closest("details")).not.toHaveAttribute("open");
  expect(conditions).toHaveFocus();
  expect(conditions).toHaveValue(`${original}\nReopen  tasks\n목록 표시`);
  await user.click(screen.getByText(chooseOutcomes));
  expect(screen.queryByRole("checkbox", { checked: true })).toBeNull();
  expect(addSelected()).toBeDisabled();
  await user.type(conditions, "{Enter}Manual");
  expect(submit).not.toHaveBeenCalled();
  expect(invokeMock).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Admit Mission" }));
  expect(submit.mock.calls).toEqual([[{
    projectId, expectedCharterRevision: 2, teamId, desiredOutcome: "Reopen",
    successConditions: ["List tasks", "Keep IDs", "Reopen  tasks", "목록 표시", "Manual"],
    constraints: ["Local"], prohibitions: ["No uploads"],
    members: [{ residentId, expectedConfigurationId: configurationId }],
  }]]);
});

it("Choose outcomes gives each draft line room up to eight rows, including blank separators", async () => {
  const user = userEvent.setup();
  const { conditions, container, submit } = renderChoices("");
  const rows = () => (conditions as HTMLTextAreaElement).rows;
  expect(rows()).toBe(2);
  await user.click(screen.getByText(chooseOutcomes));
  for (const box of screen.getAllByRole("checkbox").slice(0, 3)) await user.click(box);
  await user.click(addSelected());
  expect(conditions).toHaveFocus();
  expect(rows()).toBe(3);
  await user.type(conditions, "{End}{Enter}{Enter}Keep the title");
  expect(rows()).toBe(5);
  await user.type(conditions, "{Enter}".repeat(6));
  expect(rows()).toBe(8);
  await expectNoWcag22Violations(container);
  await user.clear(conditions);
  expect(rows()).toBe(2);
  expect(submit).not.toHaveBeenCalled();
});

it("Choose outcomes refuses 21 without truncation and accepts exactly 20 nonblank lines", async () => {
  const user = userEvent.setup();
  const original = Array.from({ length: 19 }, (_, n) => `Existing ${n}`).join("\n\n");
  const { container, conditions, submit } = renderChoices(original);
  await user.click(screen.getByText(chooseOutcomes));
  const [first, second] = screen.getAllByRole("checkbox");
  await user.click(first);
  expect(addSelected()).toBeEnabled();
  await user.click(second);
  expect(first).toBeChecked();
  expect(second).toBeChecked();
  expect(addSelected()).toBeDisabled();
  await expectNoWcag22Violations(container);
  await user.click(addSelected());
  expect(conditions).toHaveValue(original);
  await user.click(second);
  await user.click(addSelected());
  expect(conditions).toHaveValue(`${original}\nList tasks`);
  expect(submit).not.toHaveBeenCalled();
});

it("Choose outcomes forgets pending choices on edits and identity changes and waits for Charter adoption", async () => {
  const user = userEvent.setup();
  const { container, Form, rerender, conditions, submit } = renderChoices("Manual");
  const selectFresh = async () => {
    const summary = screen.getByText(chooseOutcomes);
    if (!summary.closest("details")!.open) await user.click(summary);
    const box = screen.getByRole("checkbox", { name: "List tasks" });
    expect(box).not.toBeChecked();
    await user.click(box);
    expect(addSelected()).toBeEnabled();
  };
  await selectFresh();
  await user.type(conditions, " edit");
  await selectFresh();
  const other = { ...choiceProject, id: otherTeamId };
  rerender(<Form owner={other} />);
  await selectFresh();
  const moved = { ...other, workspaceId: residentId };
  rerender(<Form owner={moved} />);
  await selectFresh();
  const newer = { ...moved, charter: { ...moved.charter, revision: 3 } };
  rerender(<Form owner={newer} />);
  expect(screen.queryByText(chooseOutcomes)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Use Charter revision 3 for this draft" }));
  await selectFresh();
  rerender(<Form owner={newer} busy />);
  expect(addSelected()).toBeDisabled();
  rerender(<Form owner={newer} submitting />);
  expect(addSelected()).toBeDisabled();
  expect(conditions).toHaveValue("Manual edit");
  expect(submit).not.toHaveBeenCalled();
  expect(invokeMock).not.toHaveBeenCalled();
  await expectNoWcag22Violations(container);
});

it("explains the line break only on the affected Mission and keeps preparation available", async () => {
  // Both names collapse to the same visible words. Scope by the exact Mission ID.
  const affected = { ...fullMission, desiredOutcome: twoLines };
  const sibling = { ...bareMission, desiredOutcome: fullMission.desiredOutcome };
  const { container, rerender } = await act(async () => renderMissions([affected, sibling]));
  const card = (id: string) => within(screen.getByRole("article", { name: new RegExp(id) }));
  const notice = card(affected.id).getByText(unavailable);
  expect(notice).toBeVisible();
  expect(notice).toHaveTextContent(/Desired outcome/i);
  expect(notice).toHaveTextContent(/line break/i);
  expect(card(affected.id).getByText(twoLines, { normalizer: (value) => value })).toBeVisible();
  expect(card(sibling.id).queryByText(unavailable)).toBeNull();
  expect(card(affected.id).getByRole("button", { name: "Prepare candidate" })).toBeVisible();

  await expectNoWcagViolations(container);
  rerender(<ProjectMissions {...missionProps([fullMission, sibling])} />);
  expect(card(fullMission.id).queryByText(unavailable)).toBeNull();
  expect(invokeMock.mock.calls.some(([command]) => command === "prepare_outcome_candidate")).toBe(false);
});

it("shows the exact saved success conditions, constraints and prohibitions in authored order", async () => {
  await act(async () => renderMissions([fullMission]));
  const card = within(cardFor(fullMission.desiredOutcome));

  expect(
    textsOf(card.getByRole("list", { name: "Success conditions" })),
    "B9.MISSION.SAVED_LISTS_ARE_EXACT",
  ).toEqual([...fullMission.successConditions]);
  expect(
    textsOf(card.getByRole("list", { name: "Mission constraints" })),
    "B9.MISSION.SAVED_LISTS_ARE_EXACT",
  ).toEqual([...fullMission.constraints]);
  expect(
    textsOf(card.getByRole("list", { name: "Mission prohibitions" })),
    "B9.MISSION.SAVED_LISTS_ARE_EXACT",
  ).toEqual([...fullMission.prohibitions]);

  expect(
    card.queryByText(/CHARTER constraint/),
    "B9.MISSION.NO_CHARTER_SUBSTITUTION",
  ).not.toBeInTheDocument();
  expect(
    card.queryByText(/CHARTER prohibition/),
    "B9.MISSION.NO_CHARTER_SUBSTITUTION",
  ).not.toBeInTheDocument();
});

const admitted = { ...fullMission, charterRevision: 1 };
const atAdmission: ProjectCharter = {
  ...project.charter, revision: 1, authoredAtMs: 122, purpose: "Keep  tasks\nlocal.",
  desiredOutcomes: ["List tasks", "Reopen tasks"], constraints: [], autonomyProfile: "observe",
};
const now: ProjectCharter = {
  ...project.charter, purpose: "Keep tasks\nlocal.", desiredOutcomes: ["Reopen tasks", "List tasks"],
  prohibitions: [],
};
const compare = { name: "Compare Charters" };
const comparison = { name: "Admission Charter comparison" };
const comparisonUnavailable = "Charter comparison unavailable.";

function charterCards(
  missions: MissionView[], charterHistory: ProjectCharter[] | null, charter = now, owner = project,
) {
  return (
    <ProjectMissions
      {...missionProps(missions)} project={{ ...owner, charter }} charterHistory={charterHistory}
    />
  );
}

it("Admission Charter compares exact values by keyboard without reading or changing the Mission", async () => {
  const user = userEvent.setup();
  const { container } = await act(async () => render(
    charterCards([admitted, bareMission], [atAdmission, { ...now }]),
  ));
  const old = within(cardFor(admitted.desiredOutcome));
  const current = within(cardFor(bareMission.desiredOutcome));
  expect(current.queryByRole("button", compare)).toBeNull();
  expect(current.queryByText(comparisonUnavailable)).toBeNull();
  expect(old.queryByRole("group", comparison)).toBeNull();
  const button = old.getByRole("button", compare);
  expect(button).toHaveAttribute("aria-expanded", "false");
  // The card reads its published Outcomes on mount, independently of this disclosure.
  expect(invokeMock).toHaveBeenCalledWith("mission_publications", { missionId: admitted.id });
  invokeMock.mockClear();
  button.focus();
  await user.keyboard("{Enter}");
  expect(button).toHaveFocus();
  expect(button).toHaveAccessibleName("Hide comparison");
  expect(button).toHaveAttribute("aria-expanded", "true");
  const panel = old.getByRole("group", comparison);
  expect(panel).toBeVisible();
  expect(panel).toHaveTextContent("At admission · revision 1");
  expect(panel).toHaveTextContent("Current · revision 2");
  for (const name of ["Purpose", "Desired outcomes", "Constraints", "Prohibitions", "Autonomy"]) {
    expect(within(panel).getByRole("heading", { name })).toBeVisible();
  }
  expect(panel.textContent).toContain(atAdmission.purpose);
  expect(panel.textContent).toContain(now.purpose);
  const lists = within(panel).getAllByRole("list").map(textsOf);
  expect(lists).toContainEqual(atAdmission.desiredOutcomes);
  expect(lists).toContainEqual(now.desiredOutcomes);
  expect(lists).toContainEqual(now.constraints);
  expect(lists).toContainEqual(atAdmission.prohibitions);
  expect(within(panel).getAllByText("None recorded.")).toHaveLength(2);
  expect(panel).toHaveTextContent("Observe");
  expect(panel).toHaveTextContent("Supervised");
  expect(panel).toHaveTextContent(/spend/i);
  expect(panel).toHaveTextContent(/external effects/i);
  expect(panel).not.toHaveTextContent(/FIRST .* authored/);
  expect(textsOf(old.getByRole("list", { name: "Mission constraints" }))).toEqual(admitted.constraints);
  expect(textsOf(old.getByRole("list", { name: "Mission prohibitions" }))).toEqual(admitted.prohibitions);
  await expectNoWcag22Violations(container);
  await user.keyboard(" ");
  expect(old.queryByRole("group", comparison)).toBeNull();
  expect(old.getByRole("button", compare)).toHaveFocus();
  expect(invokeMock).not.toHaveBeenCalled();
});

it("Admission Charter uses the referenced revision and clears on admission, history, Mission or Project change", async () => {
  const user = userEvent.setup();
  const latest = { ...atAdmission, revision: 3, authoredAtMs: 130 };
  const history = [atAdmission, now, latest];
  const { container, rerender } = await act(async () => render(charterCards([admitted], history, latest)));
  const open = async () => {
    expect(screen.queryByRole("group", comparison)).toBeNull();
    await user.click(screen.getByRole("button", compare));
    return screen.getByRole("group", comparison);
  };
  // Revision 2 differs, but this Mission cites revision 1, whose contents match revision 3.
  const equal = await open();
  expect(equal).toHaveTextContent("Charter contents unchanged.");
  expect(within(equal).queryByRole("heading", { name: "Purpose" })).toBeNull();
  rerender(charterCards([fullMission], history, latest));
  const changed = await open();
  expect(changed).toHaveTextContent("At admission · revision 2");
  expect(changed).toHaveTextContent("Current · revision 3");
  expect(changed).not.toHaveTextContent("Charter contents unchanged.");
  const refreshed = [...history];
  rerender(charterCards([fullMission], refreshed, latest));
  await open();
  await act(async () => rerender(charterCards([bareMission], refreshed, latest)));
  await open();
  const other = { ...project, id: otherTeamId };
  rerender(charterCards([{ ...bareMission, projectId: other.id }], refreshed, latest, other));
  await open();
  await expectNoWcag22Violations(container);
});

it("Admission Charter reports only changed fields and preserves list boundaries", async () => {
  const user = userEvent.setup();
  const prior = { ...now, revision: 1, desiredOutcomes: ["Reopen tasks List tasks"] };
  const { container } = await act(async () => render(charterCards([admitted], [prior, now])));
  await user.click(screen.getByRole("button", compare));
  const panel = within(screen.getByRole("group", comparison));
  expect(panel.getByRole("heading", { name: "Desired outcomes" })).toBeVisible();
  expect(panel.getAllByRole("list").map(textsOf)).toEqual([prior.desiredOutcomes, now.desiredOutcomes]);
  for (const name of ["Purpose", "Constraints", "Prohibitions", "Autonomy"]) {
    expect(panel.queryByRole("heading", { name })).toBeNull();
  }
  await expectNoWcag22Violations(container);
});

it("Admission Charter withholds comparison for unverified history, future revisions and foreign identities", async () => {
  const history = [atAdmission, now];
  const { container, rerender } = await act(async () => render(charterCards([admitted], history)));
  expect(screen.getByRole("button", compare)).toBeVisible();
  for (const view of [
    charterCards([admitted], null),
    charterCards([admitted], [now]),
    charterCards([admitted], [atAdmission]),
    charterCards([admitted], [atAdmission, { ...atAdmission, purpose: "Ambiguous" }, now]),
    charterCards([admitted], [atAdmission, { ...now, constraints: [] }]),
    charterCards([admitted], [atAdmission, { ...now, revision: 3 }], { ...now, revision: 3 }),
    charterCards([{ ...admitted, charterRevision: 3 }], history),
    charterCards([{ ...admitted, projectId: otherTeamId }], history),
    charterCards([{ ...admitted, workspaceId: otherTeamId }], history),
  ]) {
    rerender(view);
    expect(screen.getByText(comparisonUnavailable)).toBeVisible();
    expect(screen.queryByRole("button", compare)).toBeNull();
    expect(screen.queryByRole("group", comparison)).toBeNull();
    expect(screen.getByText(admitted.desiredOutcome)).toBeVisible();
  }
  await expectNoWcag22Violations(container);
});

it("says None recorded for empty constraints and prohibitions instead of inventing them", async () => {
  await act(async () => renderMissions([bareMission]));
  const card = within(cardFor(bareMission.desiredOutcome));

  expect(
    textsOf(card.getByRole("list", { name: "Success conditions" })),
    "B9.MISSION.EMPTY_IS_HONEST",
  ).toEqual(["Only condition"]);
  expect(
    card.queryByRole("list", { name: "Mission constraints" }),
    "B9.MISSION.EMPTY_IS_HONEST",
  ).not.toBeInTheDocument();
  expect(
    card.getAllByText("None recorded.").length,
    "B9.MISSION.EMPTY_IS_HONEST",
  ).toBe(2);
});

it.each(["waiting", "empty"] as const)(
  "distinguishes an unchecked Team from a checked mismatch in Recorded identities (%s)",
  async (phase) => {
    const user = userEvent.setup();
    renderMissions([fullMission], phase === "waiting" ? null : []);
    const card = within(cardFor(fullMission.desiredOutcome));
    await user.click(card.getByText("Recorded identities"));
    expect(card.getByText(fullMission.teamId)).toBeVisible();
    const mismatch = /No Team in the loaded list matches/i;
    if (phase === "waiting") {
      expect(card.queryByText(mismatch)).toBeNull();
      expect(card.getByText(/Team name has not been checked/i)).toBeVisible();
    } else {
      expect(card.getByText(mismatch)).toBeVisible();
      expect(card.queryByText(/Team name has not been checked/i)).toBeNull();
    }
  },
);

it("retains the admitted Team and member identities, naming a Team only on an exact id match", async () => {
  const user = userEvent.setup();
  renderMissions([fullMission, bareMission]);

  const matched = within(cardFor(fullMission.desiredOutcome));
  await user.click(matched.getByText("Recorded identities"));
  expect(matched.getByText(/Alpha Team/), "B9.MISSION.TEAM_NAME_ONLY_ON_EXACT_MATCH").toBeVisible();
  expect(matched.getByText(new RegExp(teamId)), "B9.MISSION.IDENTITIES_RETAINED").toBeVisible();
  expect(matched.getByText(new RegExp(residentId)), "B9.MISSION.IDENTITIES_RETAINED").toBeVisible();
  expect(
    matched.getByText(new RegExp(configurationId)),
    "B9.MISSION.IDENTITIES_RETAINED",
  ).toBeVisible();
  // Scoped to the lifecycle line rather than the whole card: a page-wide regex would also read a
  // rendered published Outcome document's own words as a lifecycle claim, which they are not.
  const lifecycle = matched.getByText(/^Lifecycle:/);
  expect(lifecycle, "B9.MISSION.LIFECYCLE_NOT_RUNNING").toHaveTextContent("Lifecycle: Admitted.");
  expect(
    /running|in progress|complete|started no work|unstarted/i.test(lifecycle.textContent ?? ""),
    "B9.MISSION.LIFECYCLE_NOT_RUNNING",
  ).toBe(false);

  // No Team in the loaded list matches this Mission's recorded teamId. The id must survive, and
  // nothing may suggest the recorded binding itself is gone.
  const unmatched = within(cardFor(bareMission.desiredOutcome));
  await user.click(unmatched.getByText("Recorded identities"));
  expect(unmatched.getByText(new RegExp(otherTeamId)), "B9.MISSION.IDENTITIES_RETAINED").toBeVisible();
  expect(
    unmatched.queryByText(/Alpha Team/),
    "B9.MISSION.TEAM_NAME_ONLY_ON_EXACT_MATCH",
  ).not.toBeInTheDocument();
  expect(
    unmatched.queryByText(/deleted|removed|missing|no longer|unknown/i),
    "B9.MISSION.ABSENT_LOOKUP_IS_NOT_A_LOST_BINDING",
  ).not.toBeInTheDocument();
});

it("keeps every Mission's sections inside its own card and adds no duplicate element ids", async () => {
  const { container } = await act(async () => renderMissions([fullMission, bareMission]));

  const full = within(cardFor(fullMission.desiredOutcome));
  const bare = within(cardFor(bareMission.desiredOutcome));
  expect(
    textsOf(full.getByRole("list", { name: "Success conditions" })),
    "B9.MISSION.SECTIONS_STAY_WITH_THEIR_CARD",
  ).toEqual([...fullMission.successConditions]);
  expect(
    textsOf(bare.getByRole("list", { name: "Success conditions" })),
    "B9.MISSION.SECTIONS_STAY_WITH_THEIR_CARD",
  ).toEqual(["Only condition"]);

  // This slice adds NO element ids, which is how it guarantees it introduces no duplicates across
  // repeated Mission cards. At the base of this slice, `MissionOutcomes` used a static heading id
  // once per card; the companion Outcome change now gives each section its own heading id. The
  // Outcome section is a SIBLING of the brief, so this witness scopes only the newly rendered brief.
  // The Outcome component's own witness verifies its heading association.
  //
  // The first assertion is the harness check. An earlier version filtered on
  // `closest("section[aria-labelledby]") === null`, which rejected every node -- the enclosing
  // ProjectMissions section matches it -- so the bar passed on an empty array no matter what was
  // rendered. A witness that cannot fail is not a witness.
  const briefRoots = Array.from(container.querySelectorAll('section[aria-label="Mission brief"]'));
  expect(briefRoots.length, "B9.MISSION.ID_WITNESS_SELECTS_SOMETHING").toBe(2);
  const briefIds = briefRoots.flatMap((root) => [
    ...(root.id === "" ? [] : [root.id]),
    ...Array.from(root.querySelectorAll("[id]")).map((node) => node.id),
  ]);
  expect(briefIds, "B9.MISSION.BRIEF_ADDS_NO_IDS").toEqual([]);
});

it("passes WCAG 2.1 AA with the saved brief on screen", async () => {
  const user = userEvent.setup();
  const { container } = renderMissions([fullMission, bareMission]);
  await user.click(within(cardFor(fullMission.desiredOutcome)).getByText("Recorded identities"));
  await expectNoWcagViolations(container);
});

it("does not infer unstarted work from a published Mission's admission lifecycle", async () => {
  invokeMock.mockImplementation((command) => {
    if (command === "mission_publications") return Promise.resolve([{
      publicationId: "44444444-4444-4444-8444-444444444444",
      publicationVersion: 1,
      candidateArtifactDigest: "a".repeat(64),
      evaluationDigest: "b".repeat(64),
      isCurrent: true,
    }]);
    if (command === "outcome_document") return Promise.resolve({
      bytes: Array.from(new TextEncoder().encode("# Recorded completed Mission\n")),
      digest: { algorithm: "sha256", canonicalizer: "beacon.artifact.v1", value: "a".repeat(64) },
      publicationVersion: 1,
      publicationVersionCount: 1,
      mediaType: "text/markdown; charset=utf-8",
    });
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });
  const user = userEvent.setup();
  renderMissions([fullMission]);
  expect(await screen.findByLabelText("Outcome Document")).toHaveTextContent("Recorded completed Mission");
  await user.click(screen.getByText("Recorded identities"));
  expect(screen.getByText(/Lifecycle: Admitted/)).toBeVisible();
  expect(screen.queryByText(/started no work/i), "B9.MISSION.ADMISSION_IS_NOT_WORK_STATE").not.toBeInTheDocument();
});

it("jumps by desired outcome without replacing cards or losing their open details", async () => {
  const user = userEvent.setup();
  const sibling = { ...bareMission, desiredOutcome: "Ship another feature" };
  renderMissions([fullMission, sibling]);
  const first = cardFor(fullMission.desiredOutcome);
  const second = cardFor(sibling.desiredOutcome);
  await user.click(within(first).getByText("Recorded identities"));
  const find = screen.getByRole("searchbox", { name: "Find Mission by desired outcome" });
  await user.type(find, "condition");
  expect(screen.getByText("No matching Missions.")).toBeVisible();
  expect(screen.queryByText(/No Missions have been admitted/)).toBeNull();
  await user.clear(find);
  await user.type(find, "SHIP");
  expect(screen.getByText("2 matching Missions")).toBeVisible();
  await user.tab();
  expect(screen.getByRole("button", { name: /Jump to Ship one/ })).toHaveFocus();
  await user.tab();
  await user.keyboard("{Enter}");
  expect(second).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Clear search" }));
  expect(find).toHaveValue("");
  expect(find).toHaveFocus();
  expect(screen.queryByText("2 matching Missions")).toBeNull();
  expect(within(first).getByText(/Alpha Team/)).toBeVisible();
  await user.type(find, "reviewed{Enter}");
  expect(first).toHaveFocus();
  expect(getComputedStyle(first).outlineStyle).toBe("solid");
  expect(getComputedStyle(first).outlineOffset).toBe("-3px");
  expect(getComputedStyle(second).outlineStyle).not.toBe("solid");
  await user.tab();
  expect(within(first).getByRole("button", { name: "Copy Mission link" })).toHaveFocus();
  expect(first).not.toHaveFocus();
});

it("jumps to ΚΟΣΜΟΣ for the uppercase prefix ΚΟΣ", async () => {
  const user = userEvent.setup();
  const target = { ...bareMission, desiredOutcome: "ΚΟΣΜΟΣ" };
  renderMissions([fullMission, target]);
  const card = cardFor(target.desiredOutcome);
  const find = screen.getByRole("searchbox", { name: "Find Mission by desired outcome" });
  await user.type(find, "ΚΟΣ");
  expect(screen.getByText("1 matching Mission")).toBeVisible();
  expect(screen.getByRole("button", { name: /Jump to ΚΟΣΜΟΣ/ })).toBeVisible();
  await user.keyboard("{Enter}");
  expect(card).toHaveFocus();
});

it("matches both sigma forms in Mission order and keeps punctuation literal", async () => {
  const user = userEvent.setup();
  const first = { ...fullMission, desiredOutcome: "κοσμος" };
  const second = { ...bareMission, desiredOutcome: "ΚΟΣΜΟΣ" };
  renderMissions([first, second]);
  const card = cardFor(second.desiredOutcome);
  const find = screen.getByRole("searchbox", { name: "Find Mission by desired outcome" });
  await user.type(find, " κος ");
  expect(screen.getByText("2 matching Missions")).toBeVisible();
  await user.tab();
  expect(screen.getByRole("button", { name: /Jump to κοσμος/ })).toHaveFocus();
  await user.tab();
  expect(screen.getByRole("button", { name: /Jump to ΚΟΣΜΟΣ/ })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(card).toHaveFocus();

  await user.clear(find);
  await user.type(find, "κοσμοσ");
  expect(screen.getByText("2 matching Missions")).toBeVisible();
  await user.clear(find);
  await user.type(find, "κο.");
  expect(screen.getByText("No matching Missions.")).toBeVisible();
  expect(screen.queryByRole("button", { name: /^Jump to / })).toBeNull();
});

it("resets the search on Project change and distinguishes an empty Project", async () => {
  const user = userEvent.setup();
  const panel = (id: string, missions: MissionView[]) => (
    <ProjectMissions
      project={{ ...project, id }}
      missions={missions}
      teams={[team]}
      linkedMissionId={fullMission.id}
      readFailure=""
      onRetryRead={vi.fn()}
      busy={false}
      draft={null}
      onOpenComposer={vi.fn()}
      onCancel={vi.fn()}
      onSubmit={vi.fn()}
      onCopyObjectLink={vi.fn()}
    />
  );
  const { rerender } = render(panel(projectId, [fullMission]));
  await user.type(screen.getByRole("searchbox"), "absent");
  expect(cardFor(fullMission.desiredOutcome)).toHaveAttribute("aria-current", "true");
  rerender(panel("another", [{ ...bareMission, projectId: "another" }]));
  expect(screen.getByRole("searchbox")).toHaveValue("");
  rerender(panel("another", []));
  expect(screen.getByText(/No Missions have been admitted/)).toBeVisible();
  expect(screen.queryByRole("searchbox")).toBeNull();
});
