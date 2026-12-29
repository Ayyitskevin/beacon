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
  expect(
    screen.getByText(
      "This ordinary Beacon installation cannot send review requests and has no request or disclosure authority for this Workspace.",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "At the time of this verified candidate read, no review requests are recorded for this candidate in this Workspace.",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "This snapshot covers this Workspace only. Beacon cannot tell whether anyone later sent a request or shared or reviewed the candidate outside Beacon.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: /send|request review|submit/i })).not.toBeInTheDocument();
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

it("closes by keyboard, restores the opener, and re-reads the same candidate on reopen", async () => {
  native.mockResolvedValueOnce(fixture.discovery.response).mockResolvedValueOnce({
    ...fixture.discovery.response,
    requestHistory: "history_unavailable_sending_unavailable",
  });
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.tab();
  expect(screen.getByRole("button", { name: "Preview independent review" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(await screen.findByText(/no review requests are recorded for this candidate/)).toBeVisible();
  const closer = screen.getByRole("button", { name: "Close review preview" });
  expect(closer).toHaveFocus();
  expect(closer).toHaveAttribute("aria-expanded", "true");
  await user.keyboard("{Enter}");

  const opener = screen.getByRole("button", { name: "Preview independent review" });
  expect(opener).toHaveFocus();
  expect(opener).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("group", { name: "Prospective reviewer" })).not.toBeInTheDocument();
  expect(native).toHaveBeenCalledExactlyOnceWith("review_preview", fixture.discovery.request);
  await user.keyboard("{Enter}");

  expect(await screen.findByText(/prior review request history for this candidate is unavailable/i)).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded for this candidate/)).not.toBeInTheDocument();
  expect(screen.getByRole("radio", { name: "No reviewer selected" })).toBeChecked();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.discovery.request],
  ]);
});

it("keeps the closed loading read out of a fresh preview for the same candidate", async () => {
  let resolveClosed!: (reply: unknown) => void;
  let resolveFresh!: (reply: unknown) => void;
  native
    .mockReturnValueOnce(new Promise((resolve) => { resolveClosed = resolve; }))
    .mockReturnValueOnce(new Promise((resolve) => { resolveFresh = resolve; }));
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  expect(screen.getByRole("status")).toHaveTextContent("Checking local review evidence");
  await user.click(screen.getByRole("button", { name: "Close review preview" }));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  await user.keyboard("{Enter}");

  await act(async () => resolveClosed(fixture.discovery.response));
  expect(screen.getByRole("status")).toHaveTextContent("Checking local review evidence");
  expect(screen.queryByText(held.manifestDigest.value)).not.toBeInTheDocument();
  await act(async () => resolveFresh(fixture.discovery.response));
  expect(screen.getByText(held.manifestDigest.value)).toBeVisible();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.discovery.request],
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
  ["missing request history", (() => {
    const { requestHistory: _omitted, ...withoutHistory } = fixture.selected.response;
    return withoutHistory;
  })()],
  ["misleading positive request history", { ...fixture.selected.response, requestHistory: "delivered" }],
  ["misleading external-negative request history", { ...fixture.selected.response, requestHistory: "none_sent" }],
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

it("explains a failed discovery read and retries the same candidate without losing focus", async () => {
  const localFailure = {
    code: "local_request_failed",
    message: "Beacon could not complete that local request.",
  };
  native.mockRejectedValueOnce(localFailure).mockResolvedValueOnce(fixture.discovery.response);
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Beacon could not complete that local request.");
  expect(screen.getByText(held.manifestDigest.value)).toBeVisible();
  expect(
    screen.getByText(
      "The local preview read did not complete, so the verification outcome is unknown. This preview did not request a review. Retry checks this same candidate locally.",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Prior review request history could not be checked because the local preview did not complete.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/No review was requested/i)).not.toBeInTheDocument();
  expect(
    screen.queryByText(/no review requests are recorded/i),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByText("Beacon could not verify the local evidence for this preview."),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole("radio", { name: reviewerName })).not.toBeInTheDocument();
  await expectNoWcag22Violations(container);

  const retryButton = screen.getByRole("button", { name: "Retry review preview" });
  retryButton.focus();
  await user.keyboard("{Enter}");
  expect(document.activeElement).not.toBe(document.body);
  expect(await screen.findByRole("radio", { name: reviewerName })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.discovery.request],
  ]);
  await expectNoWcag22Violations(container);
});

it("keeps the selected reviewer checked on failure and retries that exact candidate and reviewer", async () => {
  const evidenceFailure = {
    code: "review_evidence_unavailable",
    message: "Beacon could not verify the local evidence for this preview.",
  };
  native
    .mockResolvedValueOnce(fixture.discovery.response)
    .mockRejectedValueOnce(evidenceFailure)
    .mockResolvedValueOnce(fixture.selected.response);
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reviewer = await screen.findByRole("radio", { name: reviewerName });
  await user.click(reviewer);

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Beacon could not verify the local evidence for this preview.");
  expect(reviewer).toBeChecked();
  expect(screen.getByText(/Preview failed for prospective reviewer/i)).toHaveTextContent(
    fixture.discovery.response.reviewers[0].name,
  );
  expect(
    screen.getByText(
      "This preview did not request a review. Retry checks this same candidate and reviewer locally.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/No review was requested/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/local preview read did not complete/i)).not.toBeInTheDocument();
  expect(screen.queryByText(fixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
  await expectNoWcag22Violations(container);

  await user.click(screen.getByRole("button", { name: "Retry review preview" }));
  expect(await screen.findByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();
  expect(screen.getByText("The current configuration lacks the Evaluation capability.")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.selected.request],
    ["review_preview", fixture.selected.request],
  ]);
  await expectNoWcag22Violations(container);
});

it("distinguishes an incomplete local selected-reviewer read from evidence failure and retries cleanly", async () => {
  const lostResponse = {
    code: "local_request_failed",
    message: "Beacon could not complete that local request.",
  };
  native
    .mockResolvedValueOnce(fixture.discovery.response)
    .mockRejectedValueOnce(lostResponse)
    .mockResolvedValueOnce(fixture.selected.response);
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reviewer = await screen.findByRole("radio", { name: reviewerName });
  await user.click(reviewer);

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Beacon could not complete that local request.",
  );
  expect(reviewer).toBeChecked();
  expect(screen.getByText(held.manifestDigest.value)).toBeVisible();
  expect(screen.getByText(/Preview failed for prospective reviewer/i)).toHaveTextContent(
    fixture.discovery.response.reviewers[0].name,
  );
  expect(
    screen.getByText(
      "The local preview read did not complete, so the verification outcome is unknown. This preview did not request a review. Retry checks this same candidate and reviewer locally.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/No review was requested/i)).not.toBeInTheDocument();
  expect(
    screen.queryByText("Beacon could not verify the local evidence for this preview."),
  ).not.toBeInTheDocument();
  expect(screen.queryByText(fixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
  await expectNoWcag22Violations(container);

  await user.click(screen.getByRole("button", { name: "Retry review preview" }));
  expect(await screen.findByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.selected.request],
    ["review_preview", fixture.selected.request],
  ]);
  await expectNoWcag22Violations(container);
});

it("renders the real wrong-Mission sibling refusal in the alert region without leaking evidence", async () => {
  const { request, response } = fixture.wrongMission;
  native.mockRejectedValueOnce({
    code: response.code,
    message: "This candidate belongs to a different Mission.",
  });
  const user = userEvent.setup();
  render(<ReviewPreview candidate={{ ...sibling, missionId: request.missionId }} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This candidate belongs to a different Mission.",
  );
  expect(screen.getByRole("button", { name: "Retry review preview" })).toBeVisible();
  expect(screen.queryByText(fixture.sibling.response.evidenceDigest.value)).not.toBeInTheDocument();
});

it("drops a pending retry when switching to a sibling candidate and loads the sibling cleanly", async () => {
  let fulfillHeldRetry!: (reply: unknown) => void;
  const pendingRetry = new Promise((resolve) => {
    fulfillHeldRetry = resolve;
  });
  const siblingDiscovery = {
    ...fixture.sibling.response,
    prospectiveReviewerId: null,
  };
  native
    .mockRejectedValueOnce({
      code: "local_request_failed",
      message: "Beacon could not complete that local request.",
    })
    .mockReturnValueOnce(pendingRetry)
    .mockResolvedValueOnce(siblingDiscovery)
    .mockResolvedValueOnce(fixture.sibling.response);
  const user = userEvent.setup();
  const { rerender } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  await user.click(await screen.findByRole("button", { name: "Retry review preview" }));
  expect(screen.getByRole("status")).toHaveTextContent("Checking local review evidence");

  rerender(<ReviewPreview candidate={sibling} />);
  await act(async () => fulfillHeldRetry(fixture.discovery.response));
  expect(screen.queryByText(held.manifestDigest.value)).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Preview independent review" })).toBeVisible();

  rerender(<ReviewPreview candidate={held} />);
  expect(screen.getByRole("button", { name: "Preview independent review" })).toBeVisible();
  rerender(<ReviewPreview candidate={sibling} />);

  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const siblingReviewer = await screen.findByRole("radio", {
    name: new RegExp(fixture.sibling.request.reviewerId),
  });
  await user.click(siblingReviewer);
  expect(await screen.findByText(fixture.sibling.response.evidenceDigest.value)).toBeVisible();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.discovery.request],
    ["review_preview", { ...fixture.sibling.request, reviewerId: null }],
    ["review_preview", fixture.sibling.request],
  ]);
});

it("drops a pending selected-reviewer retry when the operator clears the reviewer", async () => {
  let fulfillRetry!: (reply: unknown) => void;
  const pendingRetry = new Promise((resolve) => {
    fulfillRetry = resolve;
  });
  native
    .mockResolvedValueOnce(fixture.discovery.response)
    .mockRejectedValueOnce({
      code: "local_request_failed",
      message: "Beacon could not complete that local request.",
    })
    .mockReturnValueOnce(pendingRetry)
    .mockResolvedValueOnce(fixture.selected.response);
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reviewer = await screen.findByRole("radio", { name: reviewerName });
  await user.click(reviewer);
  await user.click(await screen.findByRole("button", { name: "Retry review preview" }));
  expect(screen.getByRole("status")).toHaveTextContent("Checking local review evidence");

  await user.click(screen.getByRole("radio", { name: "No reviewer selected" }));
  await act(async () => fulfillRetry(fixture.selected.response));
  expect(screen.queryByText(fixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();

  await user.click(reviewer);
  expect(await screen.findByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.selected.request],
    ["review_preview", fixture.selected.request],
    ["review_preview", fixture.selected.request],
  ]);
});

it("describes a non-active Resident gap without conflating suspended or retired with inactive", async () => {
  const nonActiveSelected = {
    ...fixture.selected.response,
    reviewers: fixture.selected.response.reviewers.map((entry) => ({
      ...entry,
      gaps: ["resident_not_active"],
    })),
  };
  native.mockResolvedValueOnce(fixture.discovery.response).mockResolvedValueOnce(nonActiveSelected);
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  await user.click(await screen.findByRole("radio", { name: reviewerName }));
  expect(await screen.findByText("The Resident is not active.")).toBeVisible();
});

it("renders ordinary sending unavailability alongside unavailable history when ordinary store records exist", async () => {
  const ordinaryUnknownDiscovery = {
    ...fixture.discovery.response,
    requestHistory: "history_unavailable_sending_unavailable" as const,
  };
  const ordinaryUnknownSelected = {
    ...fixture.selected.response,
    requestHistory: "history_unavailable_sending_unavailable" as const,
  };
  native
    .mockResolvedValueOnce(ordinaryUnknownDiscovery)
    .mockResolvedValueOnce(ordinaryUnknownSelected);
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));

  expect(
    await screen.findByText(
      "This ordinary Beacon installation cannot send review requests and has no request or disclosure authority for this Workspace.",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Prior review request history for this candidate is unavailable in this preview because local Mission or Project records cannot establish what happened to this candidate.",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Beacon cannot confirm from this preview whether a review request was previously recorded or sent, and cannot rule out external delivery.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded/i)).not.toBeInTheDocument();

  await user.click(screen.getByRole("radio", { name: reviewerName }));
  expect(await screen.findByText("Current eligibility has not been measured.")).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded/i)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /send|request review|submit/i })).not.toBeInTheDocument();
  await expectNoWcag22Violations(container);
});

it("renders unavailable prior review history truthfully without claiming ordinary sending unavailability or no earlier sends", async () => {
  const unavailableDiscovery = {
    ...fixture.discovery.response,
    requestHistory: "history_unavailable" as const,
  };
  const unavailableSelected = {
    ...fixture.selected.response,
    requestHistory: "history_unavailable" as const,
  };
  native
    .mockResolvedValueOnce(unavailableDiscovery)
    .mockResolvedValueOnce(unavailableSelected);
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));

  expect(
    await screen.findByText(
      "Prior review request history for this candidate is unavailable in this preview.",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Beacon cannot confirm from this preview whether a review request was previously recorded or sent, and cannot rule out external delivery.",
    ),
  ).toBeVisible();
  expect(
    screen.queryByText(/This ordinary Beacon installation cannot send review requests/i),
  ).not.toBeInTheDocument();
  expect(screen.queryByText(/no review requests are recorded/i)).not.toBeInTheDocument();

  await user.click(screen.getByRole("radio", { name: reviewerName }));
  expect(await screen.findByText("Current eligibility has not been measured.")).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded/i)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /send|request review|submit/i })).not.toBeInTheDocument();
  await expectNoWcag22Violations(container);
});

it("scopes discovery evidence-refusal reassurance to this preview with no historical absence claim", async () => {
  native.mockRejectedValueOnce({
    code: "review_evidence_unavailable",
    message: "Beacon could not verify the local evidence for this preview.",
  });
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Beacon could not verify the local evidence for this preview.",
  );
  expect(
    screen.getByText("This preview did not request a review. Retry checks this same candidate locally."),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Prior review request history could not be checked because this preview could not be verified.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/No review was requested/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/no review requests are recorded/i)).not.toBeInTheDocument();
  await expectNoWcag22Violations(container);
});

it("explains the first missing authority even without a recorded reviewer", async () => {
  native.mockResolvedValueOnce({ ...fixture.discovery.response, reviewers: [] });
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reason = await screen.findByRole("group", { name: "Why review is unavailable" });
  expect(reason).toHaveTextContent("Request and disclosure authority");
  expect(reason).toHaveTextContent("missing");
  expect(reason).toHaveTextContent("This preview reports no Evaluation verdict.");
  expect(screen.getByText("This Mission has no recorded non-author reviewers.")).toBeVisible();
  const source = fixture.discovery.response;
  expect(screen.getByText(source.rubric.digest.value)).toBeVisible();
  expect(screen.getByText(source.evidenceDigest.value)).toBeVisible();
  await user.click(screen.getByText("Candidate evidence (6 records)"));
  expect(screen.getByText("Mission impact classification")).toBeVisible();
  expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  expect(native).toHaveBeenCalledExactlyOnceWith("review_preview", fixture.discovery.request);
});

it("keeps a gap-free record distinct from eligibility, authority and evidence of work", async () => {
  const clean = { ...fixture.selected.response.reviewers[0], gaps: [] };
  native.mockResolvedValueOnce(fixture.discovery.response).mockResolvedValueOnce({
    ...fixture.selected.response,
    reviewers: [clean],
    evidence: [...fixture.selected.response.evidence].reverse(),
  });
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  await user.click(await screen.findByRole("radio", { name: reviewerName }));
  expect(await screen.findByText("No gaps were found in the records checked.")).toBeVisible();
  expect(screen.getByText("Current eligibility has not been measured.")).toBeVisible();
  expect(screen.getByRole("group", { name: "Why review is unavailable" })).toHaveTextContent("missing");
  expect(screen.getByText(/Provider identity and reachability remain unchecked/)).toBeVisible();
  await user.click(screen.getByText("What would show that a reviewer acted?"));
  expect(screen.getByText(/Run, Invocation and Receipt/)).toBeVisible();
  expect(screen.getByText(/findings and any dissent/)).toBeVisible();
  await user.click(screen.getByText("Selected local evidence (6 records)"));
  const policy = fixture.selected.response.evidence.find((r) => r.kind === "policy")!;
  expect(screen.getByText("Mission impact classification").closest("li")).toHaveTextContent(policy.sha256);
  expect(screen.queryByRole("button", { name: /send|request review|submit/i })).not.toBeInTheDocument();
  expect(native).toHaveBeenCalledTimes(2);
});

it("retires discovery history through a failed reviewer read, retry and clearing", async () => {
  native.mockResolvedValueOnce(fixture.discovery.response)
    .mockRejectedValueOnce({ code: "local_request_failed" })
    .mockResolvedValueOnce({ ...fixture.selected.response, requestHistory: "history_unavailable" });
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  expect(await screen.findByText(/no review requests are recorded/)).toBeVisible();
  const discoveryDigest = fixture.discovery.response.evidenceDigest.value;
  expect(screen.getByText(discoveryDigest)).toBeVisible();
  await user.click(screen.getByRole("radio", { name: reviewerName }));
  expect(screen.queryByText(discoveryDigest)).not.toBeInTheDocument();
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  expect(screen.getByText(/Prior review request history could not be checked/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Retry review preview" }));
  expect(await screen.findByText(/history for this candidate is unavailable/)).toBeVisible();
  expect(screen.getByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();
  expect(screen.queryByText(discoveryDigest)).not.toBeInTheDocument();
  expect(screen.queryByText(/ordinary Beacon installation/)).not.toBeInTheDocument();
  await user.click(screen.getByRole("radio", { name: "No reviewer selected" }));
  expect(screen.getByText(/reopen this preview to check request history/i)).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  expect(native).toHaveBeenCalledTimes(3);
});

it("keeps only the latest same-name reviewer's gaps, configuration and history", async () => {
  const first = fixture.selected.response.reviewers[0];
  const second = {
    ...first,
    residentId: "cc74954d-cc9a-4e54-a675-e66ceab49681",
    currentConfigurationId: "ca2a8486-4829-4a4c-a4e7-2b06167b3918",
    gaps: ["configuration_changed", "activation_inactive"],
  };
  let finishFirst!: (reply: unknown) => void;
  native.mockResolvedValueOnce({ ...fixture.discovery.response, reviewers: [first, second] })
    .mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }))
    .mockResolvedValueOnce({
      ...fixture.selected.response,
      prospectiveReviewerId: second.residentId,
      reviewers: [first, second],
      requestHistory: "history_unavailable_sending_unavailable",
    });
  const user = userEvent.setup();
  render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  await user.click(await screen.findByRole("radio", { name: reviewerName }));
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  await user.keyboard("{ArrowDown}");
  expect(await screen.findByText(second.currentConfigurationId)).toBeVisible();
  await act(async () => finishFirst(fixture.selected.response));
  expect(screen.getByRole("radio", { name: new RegExp(second.residentId) })).toBeChecked();
  expect(screen.getByText(/current configuration differs/)).toBeVisible();
  expect(screen.getByText(/recorded model activation is inactive/)).toBeVisible();
  expect(screen.queryByText(/lacks the Evaluation capability/)).not.toBeInTheDocument();
  expect(screen.getByText(/local Mission or Project records/)).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  expect(native).toHaveBeenLastCalledWith("review_preview", { ...fixture.selected.request, reviewerId: second.residentId });
});

it("refreshes only the selected reviewer by keyboard and retires all superseded evidence immediately", async () => {
  const previous = fixture.selected.response;
  const updated = {
    ...previous.reviewers[0],
    currentConfigurationId: "ca2a8486-4829-4a4c-a4e7-2b06167b3918",
    gaps: ["configuration_changed", "activation_inactive"],
  };
  let finish!: (reply: unknown) => void;
  native.mockResolvedValueOnce(fixture.discovery.response)
    .mockResolvedValueOnce(previous)
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reviewer = await screen.findByRole("radio", { name: reviewerName });
  expect(screen.queryByRole("button", { name: "Refresh reviewer evidence" })).not.toBeInTheDocument();
  await user.click(reviewer);
  expect(await screen.findByText(/lacks the Evaluation capability/)).toBeVisible();
  expect(screen.getByText(/no review requests are recorded/)).toBeVisible();
  const refresh = screen.getByRole("button", { name: "Refresh reviewer evidence" });
  await user.tab();
  expect(refresh).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(refresh).toHaveFocus();
  expect(refresh).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("status")).toHaveTextContent("Checking local review evidence");
  expect(screen.queryByText(previous.evidenceDigest.value)).not.toBeInTheDocument();
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  expect(screen.queryByText("Current reviewer configuration")).not.toBeInTheDocument();
  expect(screen.queryByText(/lacks the Evaluation capability/)).not.toBeInTheDocument();
  expect(screen.queryByText(/recorded gap/)).not.toBeInTheDocument();
  expect(screen.getByText("The review packet is withheld.")).toBeVisible();
  await user.keyboard("{Enter}");
  refresh.click();
  expect(native.mock.calls).toEqual([
    ["review_preview", fixture.discovery.request],
    ["review_preview", fixture.selected.request],
    ["review_preview", fixture.selected.request],
  ]);
  await act(async () => finish({
    ...previous,
    reviewers: [updated],
    evidenceDigest: { ...previous.evidenceDigest, value: "b".repeat(64) },
    requestHistory: "history_unavailable",
  }));
  expect(refresh).toHaveFocus();
  expect(refresh).not.toHaveAttribute("aria-disabled", "true");
  expect(reviewer).toBeChecked();
  expect(screen.getByRole("status")).toHaveTextContent("2 recorded gaps");
  expect(screen.getByText(updated.currentConfigurationId)).toBeVisible();
  expect(screen.getByText(updated.admittedConfigurationId)).toBeVisible();
  expect(screen.getByText(/current configuration differs/)).toBeVisible();
  expect(screen.getByText("b".repeat(64))).toBeVisible();
  expect(screen.getByText(/history for this candidate is unavailable/)).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  expect(screen.getByText("Current eligibility has not been measured.")).toBeVisible();
  expect(native).toHaveBeenCalledTimes(3);
  await expectNoWcag22Violations(container);
});

it("keeps failed reviewer refreshes unknown and rejects a reply to a different request before recovery", async () => {
  native.mockResolvedValueOnce(fixture.discovery.response)
    .mockResolvedValueOnce(fixture.selected.response)
    .mockRejectedValueOnce({ code: "local_request_failed" })
    .mockResolvedValueOnce(fixture.discovery.response)
    .mockResolvedValueOnce(fixture.selected.response);
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reviewer = await screen.findByRole("radio", { name: reviewerName });
  await user.click(reviewer);
  expect(await screen.findByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Refresh reviewer evidence" }));
  expect(await screen.findByText(/verification outcome is unknown/)).toBeVisible();
  expect(screen.queryByText(fixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
  expect(screen.queryByText(/recorded gap/)).not.toBeInTheDocument();
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry review preview" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByText(fixture.discovery.response.evidenceDigest.value)).not.toBeInTheDocument();
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  expect(screen.queryByText("Current reviewer configuration")).not.toBeInTheDocument();
  expect(reviewer).toBeChecked();
  await user.click(screen.getByRole("button", { name: "Retry review preview" }));
  expect(await screen.findByText(fixture.selected.response.evidenceDigest.value)).toBeVisible();
  expect(native.mock.calls.slice(1)).toEqual(Array(4).fill(["review_preview", fixture.selected.request]));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await expectNoWcag22Violations(container);
});

it("ignores a late reviewer refresh after clearing and reselecting the same Resident", async () => {
  let finish!: (reply: unknown) => void;
  native.mockResolvedValueOnce(fixture.discovery.response)
    .mockResolvedValueOnce(fixture.selected.response)
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ ...fixture.selected.response, requestHistory: "history_unavailable" });
  const user = userEvent.setup();
  const { container } = render(<ReviewPreview candidate={held} />);
  await user.click(screen.getByRole("button", { name: "Preview independent review" }));
  const reviewer = await screen.findByRole("radio", { name: reviewerName });
  await user.click(reviewer);
  expect(await screen.findByText(/lacks the Evaluation capability/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Refresh reviewer evidence" }));
  await user.click(screen.getByRole("radio", { name: "No reviewer selected" }));
  expect(screen.getByText(/reopen this preview to check request history/i)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Refresh reviewer evidence" })).not.toBeInTheDocument();
  await user.click(reviewer);
  expect(await screen.findByText(/history for this candidate is unavailable/)).toBeVisible();
  await act(async () => finish(fixture.selected.response));
  expect(reviewer).toHaveFocus();
  expect(screen.getByText(/history for this candidate is unavailable/)).toBeVisible();
  expect(screen.queryByText(/no review requests are recorded/)).not.toBeInTheDocument();
  expect(native).toHaveBeenCalledTimes(4);
  await expectNoWcag22Violations(container);
});
