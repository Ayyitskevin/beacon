import { invoke } from "@tauri-apps/api/core";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import fixture from "../../../crates/beacond/tests/fixtures/review-preview.json";
import { ReviewPreview } from "./ReviewPreview";
import { type PreparedOutcomeCandidate, loadCandidateReviewPreview } from "./session";
import { expectNoWcag22Violations } from "./test/axe";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
const held = fixture.candidates.primary as PreparedOutcomeCandidate;
const sibling = fixture.candidates.sibling as PreparedOutcomeCandidate;
const reviewerId = fixture.selected.request.reviewerId;
const reviewerName = new RegExp(reviewerId);

beforeEach(() => {
  native.mockReset();
});

it("renders the selected Rust store-backed preview and only issues reads", async () => {
  native.mockResolvedValueOnce(fixture.discovery.response).mockResolvedValueOnce(fixture.selected.response);
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reviewer = await screen.findByRole("radio", { name: reviewerName });
  expect(screen.getByRole("radio", { name: "No reviewer selected" })).toBeChecked();
  expect(reviewer).not.toBeChecked();
  expect(screen.getByText(held.manifestDigest.value)).toBeVisible();
  expect(screen.getByText(held.candidateContentDigest.value)).toBeVisible();
  await user.click(screen.getByText(reviewerName));
  expect(reviewer).toBeChecked();
  expect(await screen.findByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();
  expect(screen.getByText("Request and disclosure authority")).toBeVisible();
  expect(screen.getByText("Current eligibility has not been measured.")).toBeVisible();
  expect(screen.getByText("The review packet is withheld.")).toBeVisible();
  await user.click(screen.getByText(`Selected local evidence (${fixture.selected.response.evidence.length} records)`));
  const firstRecord = fixture.selected.response.evidence[0];
  expect(screen.getByText(`${firstRecord.recordIdentity} · ${firstRecord.sha256}`)).toBeVisible();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.selected.request],
  ]);
  await expectNoWcag22Violations(container);
});

it("selects and clears the reviewer using only the keyboard", async () => {
  native.mockResolvedValueOnce(fixture.discovery.response).mockResolvedValueOnce(fixture.selected.response);
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.tab();
  expect(screen.getByRole("button", { name: "Preview independent review" })).toHaveFocus();
  await user.keyboard("{Enter}");

  const noReviewer = await screen.findByRole("radio", { name: "No reviewer selected" });
  const reviewer = screen.getByRole("radio", { name: reviewerName });
  await user.tab();
  expect(noReviewer).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(reviewer).toHaveFocus();
  expect(reviewer).toBeChecked();
  expect(await screen.findByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();

  await user.keyboard("{ArrowUp}");
  expect(noReviewer).toBeChecked();
  expect(screen.queryByText(fixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.selected.request],
  ]);
});

it("surfaces the actual wrong-Mission socket refusal through the desktop error code", async () => {
  const { request, response } = fixture.wrongMission;
  // Tauri translates the raw refusal to {code, message}; the same code is preserved.
  const error = { code: response.code, message: "This candidate belongs to a different Mission." };
  native.mockRejectedValueOnce(error);
  await expect(loadCandidateReviewPreview(
    { ...sibling, missionId: request.missionId },
    request.reviewerId,
  )).rejects.toEqual(error);
  expect(native).toHaveBeenCalledExactlyOnceWith("review_preview", request);
});

it("accepts the real sibling only under its own held candidate identity", async () => {
  native.mockResolvedValueOnce(fixture.sibling.response);
  await expect(loadCandidateReviewPreview(sibling, fixture.sibling.request.reviewerId))
    .resolves.toEqual(fixture.sibling.response);
  expect(native).toHaveBeenCalledExactlyOnceWith("review_preview", fixture.sibling.request);
});

it.each([
  ["another candidate", fixture.sibling.response],
  ["the prior discovery", fixture.discovery.response],
  ["a widened response", { ...fixture.selected.response, provider: "unexpected" }],
  ["wrong packet status", { ...fixture.selected.response, remotePacket: "available" }],
  ["incomplete evidence", { ...fixture.selected.response, evidence: fixture.selected.response.evidence.slice(1) }],
])("refuses %s as a selected preview", async (_name, value) => {
  native.mockResolvedValueOnce(value);
  await expect(loadCandidateReviewPreview(held, reviewerId))
    .rejects.toThrow("Beacon received an invalid candidate review preview.");
});

it("drops a pending reviewer selection and re-reads it when selected again", async () => {
  let fulfill!: (reply: unknown) => void;
  const pending = new Promise((resolve) => { fulfill = resolve; });
  native.mockResolvedValueOnce(fixture.discovery.response)
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(fixture.selected.response);
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reviewer = await screen.findByRole("radio", { name: reviewerName });
  await user.click(reviewer);
  expect(screen.getByRole("status")).toHaveTextContent("Checking local review evidence");
  await user.click(screen.getByRole("radio", { name: "No reviewer selected" }));
  await act(async () => fulfill(fixture.selected.response));
  expect(screen.queryByText(fixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
  await user.click(reviewer);
  expect(await screen.findByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();
  expect(native.mock.calls.slice(1)).toEqual([
    ["review_preview", fixture.selected.request],
    ["review_preview", fixture.selected.request],
  ]);
});

it("displays a locked-session refusal without exposing stale evidence", async () => {
  native.mockResolvedValueOnce(fixture.discovery.response)
    .mockRejectedValueOnce({ code: "not_authenticated", message: "Unlock Beacon to continue." });
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  await user.click(await screen.findByRole("radio", { name: reviewerName }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/unlock Beacon/i);
  expect(screen.queryByText(fixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
});
