import { invoke } from "@tauri-apps/api/core";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { MissionOutcomes } from "./MissionOutcomes";
import { type OutcomeCandidatePage, type PreparedOutcomeCandidate, listOutcomeCandidates } from "./session";
import { expectNoWcag22Violations } from "./test/axe";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
const missionA = "11111111-1111-4111-8111-111111111111";
const missionB = "22222222-2222-4222-8222-222222222222";
// Public synthetic preparation receipt from the packaged trial. The variant nibble is 2.
const first = candidate(missionA, "7754ce5e38d527732f1d03adfcb07115c58fb9e08c6ee87e295bb24154af61a8", "7754ce5e-38d5-2773-2f1d-03adfcb07115");
const second: PreparedOutcomeCandidate = {
  ...candidate(missionA, "b".repeat(64), "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"),
  appendixRequest: "include",
  appendixMode: "included",
};

function candidate(missionId: string, digest: string, manifestId: string): PreparedOutcomeCandidate {
  return {
    missionId,
    manifestId,
    appendixRequest: "policy_default",
    appendixMode: "included",
    manifestDigest: { algorithm: "sha256", canonicalizer: "beacon.outcome.manifest.v2", value: digest },
    candidateArtifactDigest: { algorithm: "sha256", canonicalizer: "beacon.artifact.v1", value: digest },
    candidateContentDigest: { algorithm: "sha256", canonicalizer: "beacon.raw.v1", value: digest },
    candidateContentBytes: 11,
    mediaType: "text/markdown; charset=utf-8",
  };
}

function documentFor(candidate: PreparedOutcomeCandidate, text: string) {
  const { appendixRequest: _request, appendixMode: _mode, ...identity } = candidate;
  return { ...identity, candidateContentBase64: btoa(text) };
}

function page(candidates: PreparedOutcomeCandidate[] = [], nextAfterManifestDigest: string | null = null): OutcomeCandidatePage {
  return { candidates, nextAfterManifestDigest };
}

function deferredCandidates() {
  let resolve!: (page: OutcomeCandidatePage) => void;
  const promise = new Promise<OutcomeCandidatePage>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

function recall() {
  return within(screen.getByRole("region", { name: "Prepared candidates" }));
}

beforeEach(() => {
  native.mockReset();
  native.mockImplementation(async (command, args) => {
    if (command === "mission_publications") return [];
    if (command === "list_mission_outcome_candidates") return (args as { missionId?: string } | undefined)?.missionId === missionA ? page([first, second]) : page();
    if (command === "read_outcome_candidate_document") return documentFor(second, "Candidate B");
    throw new Error("Unexpected native command");
  });
});

it("recalls both candidates and reads the exact choice through the existing verifier", async () => {
  const user = userEvent.setup();
  const { container } = render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  expect(choices).toHaveLength(2);
  expect(choices[0]).toHaveAccessibleName(
    `Select candidate: Policy default, appendix included, manifest ${first.manifestDigest.value}`,
  );
  expect(choices[1]).toHaveAccessibleName(
    `Select candidate: Include verification appendix, appendix included, manifest ${second.manifestDigest.value}`,
  );
  await user.click(choices[1]);
  expect(choices[1]).toHaveAttribute("aria-pressed", "true");
  expect(recall().getByText("Recorded content SHA-256")).toBeVisible();
  expect(recall().getByText("11 bytes")).toBeVisible();
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  expect(await recall().findByText("Candidate B")).toBeVisible();
  expect(recall().getByRole("button", { name: "Preview independent review" })).toBeVisible();
  await expectNoWcag22Violations(container);
  expect(native.mock.calls.filter(([command]) => command.includes("candidate"))).toEqual([
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: null }],
    ["read_outcome_candidate_document", { manifestDigest: second.manifestDigest.value }],
  ]);
});

it("closes a failed review preview without leaving the selected candidate document", async () => {
  native.mockImplementation(async (command) => {
    if (command === "mission_publications") return [];
    if (command === "list_mission_outcome_candidates") return page([first, second]);
    if (command === "read_outcome_candidate_document") return documentFor(second, "Candidate B");
    if (command === "review_preview") throw { code: "review_evidence_unavailable" };
    throw new Error("Unexpected native command");
  });
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionA} />);
  const selected = await recall().findByRole("button", {
    name: `Select candidate: Include verification appendix, appendix included, manifest ${second.manifestDigest.value}`,
  });
  await user.click(selected);
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  expect(await recall().findByText("Candidate B")).toBeVisible();
  await user.click(recall().getByRole("button", { name: "Preview independent review" }));
  expect(await recall().findByRole("alert")).toHaveTextContent("could not verify the local evidence");
  const readsBeforeClose = native.mock.calls.length;
  await user.click(recall().getByRole("button", { name: "Close review preview" }));

  expect(recall().getByRole("button", { name: "Preview independent review" })).toHaveFocus();
  expect(selected).toHaveAttribute("aria-pressed", "true");
  expect(recall().getByText("Candidate B")).toBeVisible();
  expect(recall().queryByRole("alert")).not.toBeInTheDocument();
  expect(native).toHaveBeenCalledTimes(readsBeforeClose);
  expect(native.mock.calls.filter(([command]) => command === "review_preview")).toEqual([
    ["review_preview", { missionId: missionA, manifestDigest: second.manifestDigest.value, reviewerId: null }],
  ]);
});

it.each([
  { result: [], expected: "No candidates have been prepared for this Mission." },
  { result: [{ ...first, manifestId: second.manifestId }], expected: "Beacon could not verify the prepared candidates for this Mission." },
  { result: [first, first], expected: "Beacon could not verify the prepared candidates for this Mission." },
  { result: [first, { ...second, missionId: missionB }], expected: "Beacon could not verify the prepared candidates for this Mission." },
])("distinguishes verified absence from invalid evidence: $expected", async ({ result, expected }) => {
  native.mockImplementation(async (command) =>
    command === "list_mission_outcome_candidates" ? page(result) : [],
  );
  render(<MissionOutcomes missionId={missionA} />);
  expect(await recall().findByText(expected)).toBeVisible();
  expect(recall().queryByRole("button", { name: /Select candidate/ })).not.toBeInTheDocument();
});

it("still refuses a non-UUID Mission ID even when the reply repeats the requested ID", async () => {
  const invalidMission = "11111111-1111-4111-2111-111111111111";
  native.mockResolvedValue(page([{ ...first, missionId: invalidMission }]));
  await expect(listOutcomeCandidates(invalidMission, null)).rejects.toThrow(
    "Beacon received an invalid prepared candidate page.",
  );
});

it("rejects a valid sibling document returned for the selected manifest", async () => {
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionA} />);
  await user.click(await recall().findByRole("button", { name: `Select candidate: Policy default, appendix included, manifest ${first.manifestDigest.value}` }));
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  expect(await recall().findByRole("alert")).toHaveTextContent("Beacon could not verify this Outcome candidate.");
  expect(recall().queryByText("Candidate B")).not.toBeInTheDocument();
});

it("keeps a delayed list from an earlier Mission lifetime out of a fresh visit", async () => {
  const old = deferredCandidates();
  const current = deferredCandidates();
  let visits = 0;
  native.mockImplementation((command, args) => {
    if (command === "list_mission_outcome_candidates" && (args as { missionId?: string } | undefined)?.missionId === missionA) {
      visits += 1;
      return visits === 1 ? old.promise : current.promise;
    }
    return Promise.resolve(page());
  });
  const view = render(<MissionOutcomes missionId={missionA} />);
  view.rerender(<MissionOutcomes missionId={missionB} />);
  expect(await recall().findByText("No candidates have been prepared for this Mission.")).toBeVisible();
  view.rerender(<MissionOutcomes missionId={missionA} />);
  await act(async () => old.resolve(page([first])));
  expect(recall().getByRole("status")).toHaveTextContent("Looking up");
  expect(recall().queryByRole("button", { name: /Select candidate/ })).not.toBeInTheDocument();
  await act(async () => current.resolve(page([second])));
  expect(recall().getByRole("button", { name: `Select candidate: Include verification appendix, appendix included, manifest ${second.manifestDigest.value}` })).toBeVisible();
});

it("asks the operator to unlock on refusal and reads afresh after the Mission remounts", async () => {
  const user = userEvent.setup();
  const previous = native.getMockImplementation()!;
  native.mockImplementation((command, args, options) =>
    command === "list_mission_outcome_candidates"
      ? Promise.reject({ code: "not_authenticated" })
      : previous(command, args, options),
  );
  const locked = render(<MissionOutcomes missionId={missionA} />);
  expect(await recall().findByRole("alert")).toHaveTextContent("Unlock Beacon to continue.");
  locked.unmount();

  native.mockImplementation(previous);
  const unlocked = render(<MissionOutcomes missionId={missionA} />);
  await user.click(await recall().findByRole("button", { name: `Select candidate: Include verification appendix, appendix included, manifest ${second.manifestDigest.value}` }));
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  expect(await recall().findByText("Candidate B")).toBeVisible();
  unlocked.unmount();

  render(<MissionOutcomes missionId={missionA} />);
  expect(await recall().findAllByRole("button", { name: /Select candidate/ })).toHaveLength(2);
  expect(recall().queryByText("Candidate B")).not.toBeInTheDocument();
  expect(native.mock.calls.filter(([command]) => command === "list_mission_outcome_candidates")).toHaveLength(3);
});

it("reports a refused Mission distinctly and retries only its list", async () => {
  const previous = native.getMockImplementation()!;
  native.mockImplementation((command, args, options) =>
    command === "list_mission_outcome_candidates"
      ? Promise.reject({ code: "mission_not_found" })
      : previous(command, args, options),
  );
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionA} />);
  expect(await recall().findByRole("alert")).toHaveTextContent(
    "That Mission is no longer available in this Workspace.",
  );
  native.mockImplementation(previous);
  await user.click(recall().getByRole("button", { name: "Retry candidate lookup" }));
  expect(await recall().findAllByRole("button", { name: /Select candidate/ })).toHaveLength(2);
  expect(native.mock.calls.filter(([command]) => command.includes("candidate"))).toEqual([
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: null }],
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: null }],
  ]);
});

it("drops the old document read when the operator switches Missions", async () => {
  let resolve!: (reply: ReturnType<typeof documentFor>) => void;
  const reading = new Promise<ReturnType<typeof documentFor>>((fulfill) => {
    resolve = fulfill;
  });
  const previous = native.getMockImplementation()!;
  native.mockImplementation((command, args, options) =>
    command === "read_outcome_candidate_document" ? reading : previous(command, args, options),
  );
  const user = userEvent.setup();
  const view = render(<MissionOutcomes missionId={missionA} />);
  await user.click(await recall().findByRole("button", {
    name: `Select candidate: Include verification appendix, appendix included, manifest ${second.manifestDigest.value}`,
  }));
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  expect(recall().getByText("Reading candidate document…")).toBeVisible();

  view.rerender(<MissionOutcomes missionId={missionB} />);
  await act(async () => resolve(documentFor(second, "Candidate B")));
  expect(await recall().findByText("No candidates have been prepared for this Mission.")).toBeVisible();
  expect(recall().queryByText("Candidate B")).not.toBeInTheDocument();
});

it("refreshes the same Mission list after a preparation succeeds", async () => {
  let prepared = false;
  const previous = native.getMockImplementation()!;
  native.mockImplementation((command, args, options) => {
    if (command === "list_mission_outcome_candidates") return Promise.resolve(page(prepared ? [first] : []));
    if (command === "prepare_outcome_candidate") {
      prepared = true;
      return Promise.resolve(first);
    }
    return previous(command, args, options);
  });
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionA} />);
  expect(await recall().findByText("No candidates have been prepared for this Mission.")).toBeVisible();
  await user.click(screen.getByRole("radio", { name: /Use Policy default/ }));
  await user.click(screen.getByRole("button", { name: "Prepare candidate" }));
  expect(screen.queryByRole("button", { name: "View candidate document" })).not.toBeInTheDocument();
  expect(await recall().findByRole("button", {
    name: `Select candidate: Policy default, appendix included, manifest ${first.manifestDigest.value}`,
  })).toBeVisible();
});

it("requests a 65th candidate only on Next and returns to the first page", async ({ onTestFinished }) => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  const scroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
  onTestFinished(() => {
    if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  const entries = Array.from({ length: 65 }, (_, index) => {
    const ordinal = (index + 1).toString(16);
    const suffix = ordinal.padStart(12, "0");
    return candidate(missionA, `00000000000000000000${suffix}${"0".repeat(32)}`, `00000000-0000-0000-0000-${suffix}`);
  });
  const lastOnFirstPage = entries[63].manifestDigest.value;
  const late = deferredCandidates();
  let continuation: "ready" | "refused" | "delayed" = "ready";
  const previous = native.getMockImplementation()!;
  native.mockImplementation((command, args, options) => {
    if (command !== "list_mission_outcome_candidates") return previous(command, args, options);
    const { missionId, afterManifestDigest: cursor } = args as {
      missionId: string;
      afterManifestDigest: string | null;
    };
    if (missionId === missionB) return Promise.resolve(page());
    if (cursor === null) return Promise.resolve(page(entries.slice(0, 64), lastOnFirstPage));
    if (cursor === lastOnFirstPage) {
      if (continuation === "refused") return Promise.reject({ code: "outcome_candidate_not_found" });
      return continuation === "delayed" ? late.promise : Promise.resolve(page(entries.slice(64)));
    }
    return Promise.reject(new Error("Unexpected cursor"));
  });

  const user = userEvent.setup();
  const view = render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  expect(choices).toHaveLength(64);
  await user.click(choices[0]);
  await user.click(choices[1]);
  expect(native.mock.calls.filter(([command]) => command === "list_mission_outcome_candidates")).toHaveLength(1);
  await user.click(recall().getByRole("button", { name: "Next candidate page" }));
  expect(await recall().findAllByRole("button", { name: /Select candidate/ })).toHaveLength(1);
  expect(recall().getByRole("heading", { name: "Prepared candidates" })).toHaveFocus();
  expect(recall().getByRole("button", { name: /Select candidate/ })).toHaveAccessibleName(
    `Select candidate: Policy default, appendix included, manifest ${entries[64].manifestDigest.value}`,
  );
  expect(recall().queryByRole("button", { name: "Next candidate page" })).not.toBeInTheDocument();
  const origin = recall().getByRole("button", { name: /Select candidate/ });
  await user.click(origin);
  expect(scroll).not.toHaveBeenCalled();
  await user.click(recall().getByRole("button", { name: "Return to candidate list" }));
  expect(origin).toHaveFocus();
  expect(origin).toHaveAttribute("aria-pressed", "false");
  expect(scroll).toHaveBeenCalledTimes(1);
  expect(scroll.mock.contexts[0]).toBe(origin);
  await user.click(recall().getByRole("button", { name: "Previous candidate page" }));
  expect(await recall().findAllByRole("button", { name: /Select candidate/ })).toHaveLength(64);
  expect(native.mock.calls.filter(([command]) => command === "list_mission_outcome_candidates")).toEqual([
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: null }],
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: lastOnFirstPage }],
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: null }],
  ]);

  continuation = "refused";
  await user.click(recall().getByRole("button", { name: "Next candidate page" }));
  expect(await recall().findByRole("alert")).toHaveTextContent("This candidate page is no longer available.");
  await user.click(recall().getByRole("button", { name: "Previous candidate page" }));
  expect(await recall().findAllByRole("button", { name: /Select candidate/ })).toHaveLength(64);

  continuation = "delayed";
  await user.click(recall().getByRole("button", { name: "Next candidate page" }));
  view.rerender(<MissionOutcomes missionId={missionB} />);
  expect(await recall().findByText("No candidates have been prepared for this Mission.")).toBeVisible();
  await act(async () => late.resolve(page(entries.slice(64))));
  expect(recall().queryByRole("button", { name: /Select candidate/ })).not.toBeInTheDocument();
  expect(native.mock.calls.filter(([command]) => command === "list_mission_outcome_candidates").at(-1))
    .toEqual(["list_mission_outcome_candidates", { missionId: missionB, afterManifestDigest: null }]);
  view.unmount();
  expect(scroll).toHaveBeenCalledTimes(1);
});

it("suppresses navigation when the owner returns an invalid continuation", async () => {
  native.mockImplementation(async (command) =>
    command === "list_mission_outcome_candidates" ? page([first], second.manifestDigest.value) : [],
  );
  render(<MissionOutcomes missionId={missionA} />);
  expect(await recall().findByRole("alert")).toHaveTextContent(
    "Beacon could not verify the prepared candidates for this Mission.",
  );
  expect(recall().queryByRole("button", { name: "Next candidate page" })).not.toBeInTheDocument();
  expect(recall().queryByRole("button", { name: /Select candidate/ })).not.toBeInTheDocument();
});

it("returns by keyboard to the exact selector and clears the document and preview", async () => {
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  await user.click(choices[1]);
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  expect(await recall().findByText("Candidate B")).toBeVisible();
  const preview = recall().getByRole("button", { name: "Preview independent review" });
  preview.focus();
  await user.tab();
  expect(recall().getByRole("button", { name: "Return to candidate list" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(choices[1]).toHaveFocus();
  expect(choices[1]).toHaveAttribute("aria-pressed", "false");
  expect(recall().queryByText("Selected manifest fingerprint")).not.toBeInTheDocument();
  expect(recall().queryByRole("region", { name: "Candidate document" })).not.toBeInTheDocument();
  expect(preview).not.toBeInTheDocument();
  expect(native.mock.calls.filter(([command]) => command === "list_mission_outcome_candidates")).toHaveLength(1);
});

it("ignores a late read after returning and opening a sibling", async () => {
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  await user.click(choices[0]);
  let resolve!: (reply: ReturnType<typeof documentFor>) => void;
  const reading = new Promise<ReturnType<typeof documentFor>>((fulfill) => {
    resolve = fulfill;
  });
  native.mockReturnValueOnce(reading);
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  expect(recall().getByText("Reading candidate document…")).toBeVisible();
  await user.click(recall().getByRole("button", { name: "Return to candidate list" }));
  expect(choices[0]).toHaveFocus();
  expect(recall().queryByText("Reading candidate document…")).not.toBeInTheDocument();

  await user.click(choices[1]);
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  expect(await recall().findByText("Candidate B")).toBeVisible();
  await act(async () => resolve(documentFor(first, "Candidate A")));
  expect(recall().queryByText("Candidate A")).not.toBeInTheDocument();
  expect(recall().getByText("Candidate B")).toBeVisible();
  expect(choices[1]).toHaveAttribute("aria-pressed", "true");
  expect(native.mock.calls.filter(([command]) => command === "list_mission_outcome_candidates")).toHaveLength(1);
});
