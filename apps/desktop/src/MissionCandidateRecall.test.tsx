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

const noCandidatesAtCheck = "No candidates were found for this Mission at the last check.";
const refresh = { name: "Refresh prepared candidates" };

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
  { result: [], expected: noCandidatesAtCheck },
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
  expect(await recall().findByText(noCandidatesAtCheck)).toBeVisible();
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
  expect(await recall().findByText(noCandidatesAtCheck)).toBeVisible();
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
  expect(await recall().findByText(noCandidatesAtCheck)).toBeVisible();
  await user.click(screen.getByRole("radio", { name: /Use Policy default/ }));
  await user.click(screen.getByRole("button", { name: "Prepare candidate" }));
  expect(screen.queryByRole("button", { name: "View candidate document" })).not.toBeInTheDocument();
  expect(await recall().findByRole("button", {
    name: `Select candidate: Policy default, appendix included, manifest ${first.manifestDigest.value}`,
  })).toBeVisible();
});

it("Candidate refresh checks again by keyboard after a lost preparation reply without submitting again", async () => {
  const user = userEvent.setup();
  native.mockResolvedValueOnce(page());
  const { container } = render(<MissionOutcomes missionId={missionA} />);
  expect(await recall().findByText(noCandidatesAtCheck)).toBeVisible();
  const choice = screen.getByRole("radio", { name: /Include verification appendix/ });
  await user.click(choice);
  native.mockRejectedValueOnce({ code: "local_request_failed" });
  await user.click(screen.getByRole("button", { name: "Prepare candidate" }));
  expect(await screen.findByText(/Beacon could not confirm whether the candidate was prepared/)).toBeVisible();
  expect(recall().getByText(noCandidatesAtCheck)).toBeVisible();

  const pending = deferredCandidates();
  native.mockReturnValueOnce(pending.promise);
  recall().getByRole("button", refresh).focus();
  await user.keyboard("{Enter}");
  const heading = recall().getByRole("heading", { name: "Prepared candidates" });
  expect(heading).toHaveFocus();
  expect(recall().getByRole("status")).toHaveTextContent("Looking up prepared candidates");
  await act(async () => pending.resolve(page([second])));
  expect(heading).toHaveFocus();
  expect(recall().getByRole("status")).toHaveTextContent("1 candidate on this page.");
  expect(recall().getByRole("button", { name: /Select candidate/ })).toHaveAttribute("aria-pressed", "false");
  expect(recall().queryByRole("button", { name: "View candidate document" })).toBeNull();
  expect(choice).toBeChecked();
  expect(screen.getByText(/Beacon could not confirm whether the candidate was prepared/)).toBeVisible();
  expect(screen.getByText(/A listing cannot confirm which attempt prepared a candidate\./)).toBeVisible();
  expect(screen.getByRole("button", { name: "Prepare again with the same choice" })).toBeEnabled();
  expect(native.mock.calls).toEqual([
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: null }],
    ["mission_publications", { missionId: missionA }],
    ["prepare_outcome_candidate", { missionId: missionA, appendixRequest: "include" }],
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: null }],
  ]);
  await expectNoWcag22Violations(container);
});

it("Candidate refresh waits for Return, reports lock and rejects another Mission's data", async () => {
  const user = userEvent.setup();
  const view = render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  await user.click(choices[1]);
  expect(recall().queryByRole("button", refresh)).toBeNull();
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  await user.click(recall().getByRole("button", { name: /Compare with selection/ }));
  expect(recall().getByText("Candidate B")).toBeVisible();
  expect(recall().queryByRole("button", refresh)).toBeNull();
  await user.click(recall().getByRole("button", { name: "Return to candidate list" }));
  native.mockRejectedValueOnce({ code: "not_authenticated" });
  await user.click(recall().getByRole("button", refresh));
  expect(await recall().findByRole("alert")).toHaveTextContent("Unlock Beacon to continue.");
  expect(recall().queryByRole("button", refresh)).toBeNull();
  expect(recall().queryByRole("button", { name: /Select candidate/ })).toBeNull();
  await expectNoWcag22Violations(view.container);

  view.rerender(<></>);
  view.rerender(<MissionOutcomes missionId={missionA} />);
  const late = deferredCandidates();
  const button = await recall().findByRole("button", refresh);
  native.mockReturnValueOnce(late.promise);
  await user.click(button);
  expect(recall().getByRole("status")).toHaveTextContent("Looking up prepared candidates");
  view.rerender(<MissionOutcomes missionId={missionB} />);
  await recall().findByText(noCandidatesAtCheck);
  await act(async () => late.resolve(page([first])));
  expect(recall().getByText(noCandidatesAtCheck)).toBeVisible();
  native.mockResolvedValueOnce(page([first]));
  await user.click(recall().getByRole("button", refresh));
  expect(await recall().findByRole("alert")).toHaveTextContent("Beacon could not verify the prepared candidates");
  expect(recall().queryByRole("button", { name: /Select candidate/ })).toBeNull();
  await user.click(recall().getByRole("button", { name: "Retry candidate lookup" }));
  expect(await recall().findByText(noCandidatesAtCheck)).toBeVisible();
  expect(native).toHaveBeenLastCalledWith("list_mission_outcome_candidates", { missionId: missionB, afterManifestDigest: null });
});

function pagedCandidates() {
  return Array.from({ length: 65 }, (_, index) => {
    const ordinal = (index + 1).toString(16);
    const suffix = ordinal.padStart(12, "0");
    return candidate(missionA, `00000000000000000000${suffix}${"0".repeat(32)}`, `00000000-0000-0000-0000-${suffix}`);
  });
}

it("Candidate refresh starts on page one while retry repeats the failed page", async () => {
  const user = userEvent.setup();
  const entries = pagedCandidates();
  const cursor = entries[63].manifestDigest.value;
  native.mockResolvedValueOnce(page(entries.slice(0, 64), cursor));
  const { container } = render(<MissionOutcomes missionId={missionA} />);
  const next = await recall().findByRole("button", { name: "Next candidate page" });
  native.mockRejectedValueOnce({ code: "outcome_candidate_not_found" });
  await user.click(next);
  expect(await recall().findByRole("alert")).toHaveTextContent("This candidate page is no longer available.");
  native.mockResolvedValueOnce(page(entries.slice(64)));
  await user.click(recall().getByRole("button", { name: "Retry candidate lookup" }));
  expect(await recall().findByRole("button", { name: /Select candidate/ })).toBeVisible();
  await user.click(recall().getByRole("button", refresh));
  expect(await recall().findAllByRole("button", { name: /Select candidate/ })).toHaveLength(2);
  expect(recall().getByRole("status")).toHaveTextContent("2 candidates on this page.");
  expect(recall().queryByRole("button", { name: "Previous candidate page" })).toBeNull();
  expect(native.mock.calls.slice(2)).toEqual([cursor, cursor, null].map((afterManifestDigest) =>
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest }],
  ));
  await expectNoWcag22Violations(container);
});

it("requests a 65th candidate only on Next and returns to the first page", async ({ onTestFinished }) => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  const scroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
  onTestFinished(() => {
    if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  const entries = pagedCandidates();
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
  await user.click(recall().getAllByRole("button", { name: /Compare with selection/ })[0]);
  expect(recall().getByRole("region", { name: "Candidate comparison" })).toBeVisible();
  let finishComparison!: (reply: unknown) => void;
  native.mockImplementationOnce(() => new Promise((resolve) => { finishComparison = resolve; }));
  await user.click(recall().getByRole("button", { name: "View comparison document" }));
  expect(recall().getByText("Reading comparison document…")).toBeVisible();
  scroll.mockClear();
  expect(native.mock.calls.filter(([command]) => command === "list_mission_outcome_candidates")).toHaveLength(1);
  await user.click(recall().getByRole("button", { name: "Next candidate page" }));
  expect(await recall().findAllByRole("button", { name: /Select candidate/ })).toHaveLength(1);
  await act(async () => finishComparison(documentFor(entries[0], "Candidate A")));
  expect(recall().queryByText("Candidate A")).toBeNull();
  expect(recall().queryByRole("region", { name: "Candidate comparison" })).toBeNull();
  expect(recall().queryByRole("button", { name: /Compare with selection/ })).toBeNull();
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
  expect(await recall().findByText(noCandidatesAtCheck)).toBeVisible();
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

it("rejects an omitted appendix on an explicit inclusion request but permits either Policy result", async () => {
  const omitted = { ...first, appendixMode: "policy_state_not_high_impact" as const };
  native.mockResolvedValueOnce(page([omitted, second]))
    .mockResolvedValueOnce(page([first, { ...second, appendixMode: "policy_state_not_high_impact" }]));
  await expect(listOutcomeCandidates(missionA, null)).resolves.toEqual(page([omitted, second]));
  await expect(listOutcomeCandidates(missionA, null)).rejects.toThrow("invalid prepared candidate page");
});

it("compares recorded identities by keyboard without replacing the document, Find position or preview", async () => {
  const ordinary = {
    ...first,
    appendixMode: "policy_state_not_high_impact" as const,
    candidateArtifactDigest: { ...first.candidateArtifactDigest, value: "d".repeat(64) },
    candidateContentDigest: { ...first.candidateContentDigest, value: "e".repeat(64) },
    candidateContentBytes: 47,
  };
  native.mockImplementation(async (command) => {
    if (command === "mission_publications") return [];
    if (command === "list_mission_outcome_candidates") return page([ordinary, second]);
    if (command === "read_outcome_candidate_document") return documentFor(second, "Candidate B");
    if (command === "review_preview") throw { code: "review_evidence_unavailable" };
    throw new Error("Unexpected native command");
  });
  const user = userEvent.setup();
  const { container } = render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  expect(recall().queryByRole("button", { name: /Compare with selection/ })).toBeNull();
  await user.click(choices[1]);
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  const find = await recall().findByLabelText("Find in candidate document");
  await user.type(find, "a{Enter}");
  expect(recall().getByText("2 of 2")).toBeVisible();
  await user.click(recall().getByRole("button", { name: "Preview independent review" }));
  const refusal = await recall().findByRole("alert");
  const reads = native.mock.calls.length;
  const compare = recall().getByRole("button", { name: /Compare with selection/ });
  expect(compare).toHaveAccessibleName(new RegExp(ordinary.manifestDigest.value));
  compare.focus();
  await user.keyboard("{Enter}");
  const region = recall().getByRole("region", { name: "Candidate comparison" });
  expect(region).toHaveFocus();
  expect(region).toHaveTextContent("Recorded content digests differ");
  expect(region).toHaveTextContent("Artifact digests differ");
  const primary = within(region).getByRole("group", { name: "Selected candidate" });
  const other = within(region).getByRole("group", { name: "Comparison candidate" });
  for (const [group, record] of [[primary, second], [other, ordinary]] as const) {
    const fields = within(group);
    expect(fields.getByText("Manifest SHA-256").nextElementSibling).toHaveTextContent(record.manifestDigest.value);
    expect(fields.getByText(/^Content SHA-256/).nextElementSibling).toHaveTextContent(record.candidateContentDigest.value);
    expect(fields.getByText("Artifact SHA-256").nextElementSibling).toHaveTextContent(record.candidateArtifactDigest.value);
    expect(group).toHaveTextContent(record.candidateContentBytes + " bytes");
  }
  expect(primary).toHaveTextContent("Include verification appendix");
  expect(primary).toHaveTextContent("Appendix included");
  expect(other).toHaveTextContent("Policy default");
  expect(other).toHaveTextContent("Appendix not included");
  expect(choices[1]).toHaveAttribute("aria-pressed", "true");
  await expectNoWcag22Violations(container);
  await user.tab();
  expect(within(region).getByRole("button", { name: "Close comparison" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(compare).toHaveFocus();
  expect(region).not.toBeInTheDocument();
  expect(find).toHaveValue("a");
  expect(recall().getByText("2 of 2")).toBeVisible();
  expect(refusal).toBeVisible();
  expect(native).toHaveBeenCalledTimes(reads);
});

it("distinguishes matching content from distinct manifests and replaces only the comparison", async () => {
  const matching = { ...second, candidateContentDigest: first.candidateContentDigest };
  const third = candidate(missionA, "c".repeat(64), "cccccccc-cccc-cccc-cccc-cccccccccccc");
  native.mockImplementation(async (command) =>
    command === "list_mission_outcome_candidates" ? page([first, matching, third]) : [],
  );
  const user = userEvent.setup();
  const view = render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  await user.click(choices[0]);
  const buttons = recall().getAllByRole("button", { name: /Compare with selection/ });
  expect(buttons).toHaveLength(2);
  await user.click(buttons[0]);
  const comparison = () => recall().getByRole("region", { name: "Candidate comparison" });
  expect(comparison()).toHaveTextContent("Different manifests");
  expect(comparison()).toHaveTextContent("Recorded content digest and size match");
  expect(comparison()).toHaveTextContent("Artifact digests differ");
  expect(comparison()).toHaveTextContent(matching.manifestDigest.value);
  await user.click(buttons[1]);
  expect(comparison()).toHaveFocus();
  expect(comparison()).toHaveTextContent(third.manifestDigest.value);
  expect(comparison()).not.toHaveTextContent(matching.manifestDigest.value);
  expect(comparison()).toHaveTextContent("Recorded content digests differ");
  await user.click(choices[1]);
  expect(recall().queryByRole("region", { name: "Candidate comparison" })).toBeNull();
  await user.click(recall().getAllByRole("button", { name: /Compare with selection/ })[0]);
  expect(comparison()).toBeVisible();
  await user.click(recall().getByRole("button", { name: "Return to candidate list" }));
  expect(choices[1]).toHaveFocus();
  expect(recall().queryByRole("region", { name: "Candidate comparison" })).toBeNull();
  await user.click(choices[0]);
  expect(recall().queryByRole("region", { name: "Candidate comparison" })).toBeNull();
  await user.click(recall().getAllByRole("button", { name: /Compare with selection/ })[1]);
  expect(comparison()).toBeVisible();
  view.rerender(<MissionOutcomes missionId={missionB} />);
  expect(await recall().findByRole("alert")).toBeVisible();
  expect(recall().queryByRole("region", { name: "Candidate comparison" })).toBeNull();
  await expectNoWcag22Violations(view.container);
});

it("surfaces conflicting byte counts even when the listed content and Artifact digests match", async () => {
  const conflicting = {
    ...second,
    candidateContentBytes: first.candidateContentBytes + 1,
    candidateContentDigest: first.candidateContentDigest,
    candidateArtifactDigest: first.candidateArtifactDigest,
  };
  native.mockImplementation(async (command) =>
    command === "list_mission_outcome_candidates" ? page([first, conflicting]) : [],
  );
  const user = userEvent.setup();
  const { container } = render(<MissionOutcomes missionId={missionA} />);
  await user.click((await recall().findAllByRole("button", { name: /Select candidate/ }))[0]);
  await user.click(recall().getByRole("button", { name: /Compare with selection/ }));
  const panel = recall().getByRole("region", { name: "Candidate comparison" });
  expect(panel).toHaveTextContent("Artifact digests match");
  expect(panel).toHaveTextContent("Recorded content digests match but the sizes disagree");
  expect(panel).not.toHaveTextContent("digest and size match");
  await expectNoWcag22Violations(container);
});

const completionId = "33333333-3333-4333-8333-333333333333";
const completionField = `completion_id: ${completionId}`;
const candidateText = `---\n${completionField}\n---\n# Mission outcome\n`;
// A bare ID in a table is not a match for the literal field.
const comparisonText = `| completion | ${completionId} |\n`;

function mockMissionDocuments() {
  const primary = {
    ...first,
    candidateContentBytes: candidateText.length,
    candidateContentDigest: {
      ...first.candidateContentDigest, value: "a2fc38b10b9e57b1d92d663e1c8e67e426190b844ce951886a229cea8a0a06be",
    },
  };
  const comparison = {
    ...second,
    candidateContentBytes: comparisonText.length,
    candidateContentDigest: {
      ...second.candidateContentDigest, value: "eed2a8064d6a0e8bc131bd1af09acac415d9f44f7dfa39f35c5125f47616fb35",
    },
  };
  const previous = native.getMockImplementation()!;
  native.mockImplementation(async (command, args, options) => {
    if (command === "list_mission_outcome_candidates" && (args as { missionId: string }).missionId === missionA) {
      return page([primary, comparison]);
    }
    if (command === "read_outcome_candidate_document") {
      return (args as { manifestDigest: string }).manifestDigest === first.manifestDigest.value
        ? documentFor(primary, candidateText) : documentFor(comparison, comparisonText);
    }
    return previous(command, args, options);
  });
}

it("Mission record searches the literal Completion field by keyboard in each document independently", async () => {
  mockMissionDocuments();
  const user = userEvent.setup();
  const { container } = render(
    <MissionOutcomes missionId={missionA} completion={{ completionId, disposition: "abandoned" }} />,
  );
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  await user.click(choices[0]);
  expect(recall().queryByRole("button", { name: "Find Completion ID" })).toBeNull();
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  const primary = within(recall().getByRole("region", { name: "Candidate document" }));
  const find = await primary.findByLabelText("Find in candidate document");
  const decision = primary.getByRole("group", { name: "Mission record for candidate" });
  expect(decision).toHaveTextContent("Abandoned");
  expect(decision).toHaveTextContent(completionId);
  await user.type(find, "Mission");
  within(decision).getByRole("button", { name: "Find Completion ID" }).focus();
  await user.keyboard("{Enter}");
  expect(find).toHaveFocus();
  expect(find).toHaveValue(completionField);
  expect(primary.getByText("1 of 1")).toBeVisible();
  const stored = primary.getByLabelText("Stored candidate text");
  expect(stored.querySelector('mark[data-match-state="current"]')?.textContent).toBe(completionField);
  expect(stored.textContent).toBe(candidateText);

  await user.click(recall().getByRole("button", { name: /Compare with selection/ }));
  await user.click(recall().getByRole("button", { name: "View comparison document" }));
  const other = within(recall().getByRole("region", { name: "Comparison document" }));
  const search = await other.findByLabelText("Find in comparison document");
  const comparison = other.getByRole("group", { name: "Mission record for comparison" });
  expect(comparison).toHaveTextContent("Abandoned");
  expect(comparison).toHaveTextContent(completionId);
  await user.click(within(comparison).getByRole("button", { name: "Find comparison Completion ID" }));
  expect(search).toHaveFocus();
  expect(search).toHaveValue(completionField);
  expect(other.getByText("No matches")).toBeVisible();
  expect(other.getByLabelText("Stored comparison text").textContent).toBe(comparisonText);
  expect(primary.getByText("1 of 1")).toBeVisible();
  await expectNoWcag22Violations(container);
  await user.keyboard("{Escape}");
  expect(search).toHaveValue("");
  expect(find).toHaveValue(completionField);
  await user.click(primary.getByRole("button", { name: "Clear find" }));
  expect(find).toHaveFocus();
  expect(find).toHaveValue("");
  expect(stored.textContent).toBe(candidateText);
  expect(native.mock.calls).toEqual([
    ["list_mission_outcome_candidates", { missionId: missionA, afterManifestDigest: null }],
    ["mission_publications", { missionId: missionA }],
    ["read_outcome_candidate_document", { manifestDigest: first.manifestDigest.value }],
    ["read_outcome_candidate_document", { manifestDigest: second.manifestDigest.value }],
  ]);
});

it("Mission record retires only a supplied search when the observed decision disappears", async () => {
  mockMissionDocuments();
  const user = userEvent.setup();
  const view = render(<MissionOutcomes missionId={missionA} />);
  await user.click((await recall().findAllByRole("button", { name: /Select candidate/ }))[0]);
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  const find = await recall().findByLabelText("Find in candidate document");
  const noDecision = () => {
    expect(recall().queryByText(/Abandoned|Concluded/)).toBeNull();
    expect(recall().queryByRole("button", { name: "Find Completion ID" })).toBeNull();
  };
  noDecision();
  view.rerender(<MissionOutcomes missionId={missionA} completion="recorded" />);
  noDecision();
  const concluded = <MissionOutcomes missionId={missionA} completion={{ completionId, disposition: "concluded" }} />;
  view.rerender(concluded);
  expect(recall().getByRole("group", { name: "Mission record for candidate" })).toHaveTextContent("Concluded");
  await user.click(recall().getByRole("button", { name: "Find Completion ID" }));
  expect(find).toHaveValue(completionField);
  view.rerender(<MissionOutcomes missionId={missionA} completion="conflict" />);
  expect(recall().getByText("The Mission has conflicting Completion records.")).toBeVisible();
  noDecision();
  expect(find).toHaveValue("");
  expect(recall().getByLabelText("Stored candidate text").querySelector("mark")).toBeNull();
  await expectNoWcag22Violations(view.container);

  view.rerender(concluded);
  await user.click(recall().getByRole("button", { name: "Find Completion ID" }));
  await user.clear(find);
  await user.paste(completionField);
  view.rerender(<MissionOutcomes missionId={missionA} />);
  noDecision();
  expect(find).toHaveValue(completionField);
  expect(recall().getByText("1 of 1")).toBeVisible();
  expect(native).toHaveBeenCalledTimes(3);
  view.rerender(<MissionOutcomes missionId={missionB} />);
  expect(await recall().findByText(noCandidatesAtCheck)).toBeVisible();
  expect(find).not.toBeInTheDocument();
  noDecision();
});

it("reads the comparison on demand and keeps the selected Find and review separate", async () => {
  const user = userEvent.setup();
  const previous = native.getMockImplementation()!;
  native.mockImplementation(async (command, args, options) => {
    if (command === "read_outcome_candidate_document" &&
        (args as { manifestDigest: string }).manifestDigest === first.manifestDigest.value) {
      return documentFor(first, "A <em> A xx");
    }
    if (command === "review_preview") throw { code: "review_evidence_unavailable" };
    return previous(command, args, options);
  });
  const { container } = render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  await user.click(choices[0]);
  await user.click(recall().getByRole("button", { name: "View candidate document" }));
  const primary = recall().getByRole("region", { name: "Candidate document" });
  const find = within(primary).getByLabelText("Find in candidate document");
  await user.type(find, "a{Enter}");
  await user.click(within(primary).getByRole("button", { name: "Preview independent review" }));
  const refusal = await within(primary).findByRole("alert");
  const before = native.mock.calls.length;
  const compare = recall().getByRole("button", { name: /Compare with selection/ });
  await user.click(compare);
  const comparison = recall().getByRole("region", { name: "Candidate comparison" });
  const other = within(comparison).getByRole("region", { name: "Comparison document" });
  const close = within(comparison).getByRole("button", { name: "Close comparison" });
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab();
  expect(within(other).getByRole("button", { name: "View comparison document" })).toHaveFocus();
  expect(native).toHaveBeenCalledTimes(before);
  await user.keyboard("{Enter}");
  const search = await within(other).findByLabelText("Find in comparison document");
  const bar = within(other).getByRole("search", { name: "Comparison document find controls" });
  expect(bar).toBeVisible();
  const scroll = vi.fn();
  Object.defineProperty(bar, "scrollIntoView", { value: scroll });
  vi.spyOn(bar, "getBoundingClientRect").mockReturnValueOnce(new DOMRect(0, window.innerHeight - 8, 240, 32));
  search.focus();
  expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  expect(within(other).queryByText(/Preview independent review/)).toBeNull();
  await user.type(search, "a");
  expect(within(other).getByText("1 of 2")).toBeVisible();
  await user.click(within(other).getByRole("button", { name: "Next comparison match" }));
  expect(within(other).getByText("2 of 2")).toBeVisible();
  expect(within(other).getByLabelText("Stored comparison text").textContent).toBe("Candidate B");
  await user.click(within(other).getByRole("button", { name: "Clear comparison find" }));
  expect(search).toHaveFocus();
  expect(search).toHaveValue("");
  expect(within(primary).getByLabelText("Stored candidate text").textContent).toBe("A <em> A xx");
  expect(primary.querySelector("em")).toBeNull();
  expect(within(primary).getByText("2 of 2")).toBeVisible();
  await expectNoWcag22Violations(container);
  await user.click(close);
  expect(compare).toHaveFocus();
  expect(other).not.toBeInTheDocument();
  expect(choices[0]).toHaveAttribute("aria-pressed", "true");
  expect(refusal).toBeVisible();
  expect(find).toHaveValue("a");
  expect(within(primary).getByText("2 of 2")).toBeVisible();
  expect(native.mock.calls.slice(before)).toEqual([
    ["read_outcome_candidate_document", { manifestDigest: second.manifestDigest.value }],
  ]);
});

it("refuses the primary document in a comparison and retries only the second manifest", async () => {
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionA} />);
  const choices = await recall().findAllByRole("button", { name: /Select candidate/ });
  await user.click(choices[0]);
  await user.click(recall().getByRole("button", { name: /Compare with selection/ }));
  const panel = within(recall().getByRole("region", { name: "Candidate comparison" }));
  const previous = native.mock.calls.length;
  native.mockResolvedValueOnce(documentFor(first, "Candidate A"));
  await user.click(panel.getByRole("button", { name: "View comparison document" }));
  expect(await panel.findByRole("alert")).toHaveTextContent(/could not verify/);
  expect(panel.queryByText("Candidate A")).toBeNull();
  expect(recall().getByText("Candidate document is not loaded.")).toBeVisible();
  await user.click(panel.getByRole("button", { name: "Read comparison again" }));
  expect(await panel.findByText("Candidate B")).toBeVisible();
  expect(panel.queryByRole("alert")).toBeNull();
  expect(native.mock.calls.slice(previous)).toEqual([
    ["read_outcome_candidate_document", { manifestDigest: second.manifestDigest.value }],
    ["read_outcome_candidate_document", { manifestDigest: second.manifestDigest.value }],
  ]);
});

it.each(["replace", "close", "select", "mission", "unmount"])(
  "ignores a late comparison reply after %s and return to the same pair", async (action) => {
    const user = userEvent.setup();
    const third = candidate(missionA, "c".repeat(64), "cccccccc-cccc-cccc-cccc-cccccccccccc");
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    native.mockImplementation(async (command) => {
      if (command === "mission_publications") return [];
      if (command === "list_mission_outcome_candidates") return page([first, second, third]);
      if (command === "read_outcome_candidate_document") return pending;
      throw new Error("Unexpected native command");
    });
    const view = render(<MissionOutcomes missionId={missionA} />);
    const select = async () => user.click((await recall().findAllByRole("button", { name: /Select candidate/ }))[0]);
    const compare = () => recall().getAllByRole("button", { name: /Compare with selection/ });
    await select();
    await user.click(compare()[0]);
    const button = recall().getByRole("button", { name: "View comparison document" });
    await user.click(button);
    expect(recall().getByText("Reading comparison document…")).toBeVisible();
    if (action === "replace") {
      await user.click(compare()[1]);
      expect(recall().queryByText("Reading comparison document…")).toBeNull();
    } else if (action === "close") {
      await user.click(recall().getByRole("button", { name: "Close comparison" }));
    } else {
      if (action === "unmount") view.rerender(<></>);
      else if (action === "mission") view.rerender(<MissionOutcomes missionId={missionB} />);
      else await user.click(recall().getAllByRole("button", { name: /Select candidate/ })[2]);
      view.rerender(<MissionOutcomes missionId={missionA} />);
      await select();
    }
    await user.click(compare()[0]);
    expect(button).not.toBeInTheDocument();
    await act(async () => finish(documentFor(second, "Candidate B")));
    expect(recall().queryByText("Candidate B")).toBeNull();
    expect(recall().queryByRole("alert")).toBeNull();
    expect(recall().getByText("Comparison document is not loaded.")).toBeVisible();
    expect(native.mock.calls.filter(([name]) => name === "read_outcome_candidate_document")).toHaveLength(1);
  },
);
