import { invoke } from "@tauri-apps/api/core";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { ProjectMissions } from "./ProjectMissions";
import { expectNoWcagViolations } from "./test/axe";
import type { MissionView, ProjectView, TeamView } from "./session";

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
  return render(
    <ProjectMissions
      readFailure=""
      onRetryRead={vi.fn()}
      project={project}
      teams={teams}
      missions={missions}
      linkedMissionId={null}
      draft={null}
      busy={false}
      onOpenComposer={() => {}}
      onCancel={() => {}}
      onSubmit={() => {}}
      onCopyObjectLink={() => {}}
    />,
  );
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
