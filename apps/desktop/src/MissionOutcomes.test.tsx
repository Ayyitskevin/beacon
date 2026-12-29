import { invoke } from "@tauri-apps/api/core";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { MissionOutcomes } from "./MissionOutcomes";
import { expectNoWcagViolations } from "./test/axe";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);
function mockOutcomeInvoke(handler: Parameters<typeof invokeMock.mockImplementation>[0]): void {
  invokeMock.mockImplementation((command, args, options) => {
    if (command === "list_mission_outcome_candidates") {
      return Promise.resolve({ candidates: [], nextAfterManifestDigest: null });
    }
    return handler(command, args, options);
  });
}

const missionId = "22222222-2222-4222-8222-222222222222";
const first = "a".repeat(64);
const second = "b".repeat(64);
const firstEvaluation = "c".repeat(64);
const secondEvaluation = "d".repeat(64);

const publications = [
  {
    publicationId: "44444444-4444-4444-8444-444444444444",
    publicationVersion: 2,
    candidateArtifactDigest: second,
    evaluationDigest: secondEvaluation,
    isCurrent: true,
  },
  {
    publicationId: "55555555-5555-4555-8555-555555555555",
    publicationVersion: 1,
    candidateArtifactDigest: first,
    evaluationDigest: firstEvaluation,
    isCurrent: false,
  },
];

const bytesOf = (text: string): number[] => Array.from(new TextEncoder().encode(text));
const versionOneText = "# Outcome, version one\n\nThe first document.\n";
const versionTwoText = "# Outcome, version two\n\nThe corrected document.\n";

const documentFor = (version: number) => ({
  bytes: bytesOf(version === 1 ? versionOneText : versionTwoText),
  digest: {
    algorithm: "sha256",
    canonicalizer: "beacon.artifact.v1",
    value: version === 1 ? first : second,
  },
  publicationVersion: version,
  publicationVersionCount: 2,
  mediaType: "text/markdown; charset=utf-8",
});

beforeEach(() => {
  invokeMock.mockReset();
  mockOutcomeInvoke((command, payload) => {
    if (command === "mission_publications") return Promise.resolve(publications);
    if (command === "outcome_document") {
      const version = (payload as { version: number | null }).version ?? 2;
      return Promise.resolve(documentFor(version));
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });
});

it("passes WCAG 2.1 AA with a document on screen", async () => {
  // A12: this surface had a test file and no accessibility bar. It renders a published Outcome as
  // preformatted text, a version list and a selection control -- the three things most likely to
  // reach a screen reader wrong -- and nothing checked it.
  const { container } = render(<MissionOutcomes missionId={missionId} />);
  expect(await screen.findByRole("heading", { name: "Outcome Documents" })).toBeVisible();
  await expectNoWcagViolations(container);
});

it("lists every version newest first and marks the current one", async () => {
  render(<MissionOutcomes missionId={missionId} />);
  expect(await screen.findByRole("row", { name: /2 \(current\)/ })).toBeTruthy();
  const rows = await screen.findAllByRole("row");
  // Header plus two versions, newest first.
  expect(rows).toHaveLength(3);
  expect(rows[1].textContent).toContain("2 (current)");
  expect(rows[2].textContent).toContain(first);
});

/// The bar: the view shows the STORED bytes for the SELECTED version.
///
/// The mutant this kills asks for the newest version's document every time, which reads as a
/// working view -- the table is right, a document appears, and it is simply the wrong one. Only
/// selecting a superseded version and reading the bytes can tell.
it("shows the stored bytes of the selected version, not the newest", async () => {
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionId} />);

  // It opens on the current version.
  const shown = await screen.findByLabelText("Outcome Document");
  expect(shown.textContent).toContain("version two");

  await user.click(await screen.findByRole("button", { name: "Show version 1" }));

  const superseded = await screen.findByLabelText("Outcome Document");
  expect(superseded.textContent).toContain("version one");
  expect(superseded.textContent).not.toContain("version two");
  // And it asked the backend for version 1 by number.
  expect(invokeMock).toHaveBeenCalledWith("outcome_document", { missionId, version: 1 });
});

it("renders the document as text and never as HTML", async () => {
  // One version only, so the fixture is self-consistent: the session guards refuse a history whose
  // versions do not run down to 1, and a document whose version exceeds its count. They caught this
  // fixture when it did not, which is the guards doing their job on the way in.
  mockOutcomeInvoke((command) => {
    if (command === "mission_publications") {
      return Promise.resolve([{ ...publications[1], isCurrent: true }]);
    }
    if (command === "outcome_document") {
      return Promise.resolve({
        ...documentFor(1),
        bytes: bytesOf("# Heading\n\n<b>not bold</b>\n"),
        publicationVersionCount: 1,
      });
    }
    return Promise.reject(new Error("unexpected"));
  });
  render(<MissionOutcomes missionId={missionId} />);
  const shown = await screen.findByLabelText("Outcome Document");
  // The markup arrives as TEXT: the element has no child element, and the tag is visible.
  expect(shown.textContent).toContain("<b>not bold</b>");
  expect(shown.querySelector("b")).toBeNull();
  expect(shown.textContent).toContain("# Heading");
});

it("says so when a Mission has no published Outcome", async () => {
  mockOutcomeInvoke((command) => {
    if (command === "mission_publications") return Promise.resolve([]);
    return Promise.reject(new Error("unexpected"));
  });
  render(<MissionOutcomes missionId={missionId} />);
  expect(await screen.findByText("This Mission has no published Outcome.")).toBeTruthy();
});

it("clears a failed version's error when another selected version loads", async () => {
  mockOutcomeInvoke((command, payload) => {
    if (command === "mission_publications") return Promise.resolve(publications);
    if (command === "outcome_document") {
      const version = (payload as { version: number }).version;
      if (version === 2) return Promise.reject({ code: "outcome_unverified" });
      return Promise.resolve(documentFor(version));
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });
  const user = userEvent.setup();
  render(<MissionOutcomes missionId={missionId} />);

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Beacon could not verify this Mission's Outcome Document.",
  );
  expect(screen.queryByLabelText("Outcome Document")).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Show version 1" }));
  expect(await screen.findByLabelText("Outcome Document")).toHaveTextContent("version one");
  expect(screen.queryByRole("alert"), "B8.OUTCOME.SELECTION_ERROR_IS_CURRENT").not.toBeInTheDocument();
  expect(invokeMock).toHaveBeenCalledWith("outcome_document", { missionId, version: 1 });
});

it("labels each Mission's Outcome section with its own heading", async () => {
  mockOutcomeInvoke((command) => {
    if (command === "mission_publications") return Promise.resolve([]);
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });
  render(<>
    <MissionOutcomes missionId={missionId} />
    <MissionOutcomes missionId="33333333-3333-4333-8333-333333333333" />
  </>);
  expect(await screen.findAllByText("This Mission has no published Outcome.")).toHaveLength(2);
  const sections = screen.getAllByRole("region", { name: "Outcome Documents" });
  expect(sections).toHaveLength(2);
  for (const section of sections) {
    const labelId = section.getAttribute("aria-labelledby");
    expect(labelId).toBeTruthy();
    const heading = document.getElementById(labelId!);
    expect(section, "B9.OUTCOME.HEADING_BELONGS_TO_ITS_SECTION").toContainElement(heading);
  }
});

// ---------------------------------------------------------------------------------------------
// B11 -- copying the selected stored Markdown.
//
// The expectation is typed as an INDEPENDENT literal, in a DIFFERENT spelling from the fixture:
// the fixture writes CRLF as \r\n and the accented characters literally, the expectation writes
// the same string with \x0d\x0a and \u escapes. A shared decoder generating both sides would agree
// with itself no matter what the component did.
// ---------------------------------------------------------------------------------------------

const copyOldSource = "# Outcome, version one\r\n\r\nCafé — naïve ✅\ttrailing  \r\n";
const copyOldExpected =
  "# Outcome, version one\x0d\x0a\x0d\x0aCaf\u00e9 \u2014 na\u00efve \u2705\x09trailing  \x0d\x0a";
const copyCurrentSource = "# Outcome, version two\r\n\r\nThe CURRENT document.\r\n";

function mockCopyFixtures() {
  mockOutcomeInvoke((command, payload) => {
    if (command === "mission_publications") return Promise.resolve(publications);
    if (command === "outcome_document") {
      const version = (payload as { version: number | null }).version ?? 2;
      return Promise.resolve({
        ...documentFor(version),
        bytes: bytesOf(version === 1 ? copyOldSource : copyCurrentSource),
      });
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });
}

function stubClipboard(writeText: unknown): void {
  // MUST be called AFTER `userEvent.setup()`: user-event installs its own `navigator.clipboard`
  // during setup, so a stub installed first is silently replaced and the bar would then be
  // measuring user-event rather than the component.
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: writeText === undefined ? {} : { writeText },
  });
}

// Independently typed: the escapes and spacing are written here, not imported from the component.
const CLIPBOARD_FALLBACK =
  "Beacon could not copy the Markdown.\u0020You can select and copy the displayed document.";

const selectedExport = documentFor(2);
it.each([
  ["version", { publicationVersion: 1 }],
  ["publication count", { publicationVersionCount: 2 ** 32 }],
  ["empty document", { bytes: [] }],
  ["oversized document", { bytes: new Array(1_048_577).fill(65) }],
  ["Artifact digest", { digest: { ...selectedExport.digest, value: first } }],
  ["algorithm", { digest: { ...selectedExport.digest, algorithm: "sha512" } }],
  ["canonicalizer", { digest: { ...selectedExport.digest, canonicalizer: "beacon.raw.v1" } }],
  ["media type", { mediaType: "text/plain; charset=utf-8" }],
  ["UTF-8", { bytes: [...selectedExport.bytes, 0xc3, 0x28] }],
] as const)("Published selection refuses invalid %s and retries only version 2", async (_field, changed) => {
  const user = userEvent.setup();
  const write = vi.fn();
  stubClipboard(write);
  mockOutcomeInvoke(async (command) => {
    if (command === "mission_publications") return publications;
    if (command === "outcome_document") return { ...selectedExport, ...changed };
    throw new Error("Unexpected command");
  });
  const { container } = render(<MissionOutcomes missionId={missionId} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Beacon could not verify the document for version 2.");
  expect(screen.getByRole("button", { name: "Show version 2" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByLabelText("Outcome Document")).toBeNull();
  expect(screen.queryByText(/The corrected document/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy Markdown" })).toBeNull();
  expect(write).not.toHaveBeenCalled();
  await expectNoWcagViolations(container);
  invokeMock.mockResolvedValueOnce(selectedExport);
  await user.click(screen.getByRole("button", { name: "Retry version 2" }));
  expect((await screen.findByLabelText("Outcome Document")).textContent).toBe(versionTwoText);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(invokeMock.mock.calls).toEqual([
    ["list_mission_outcome_candidates", { missionId, afterManifestDigest: null }],
    ["mission_publications", { missionId }],
    ["outcome_document", { missionId, version: 2 }],
    ["outcome_document", { missionId, version: 2 }],
  ]);
});

it("Published selection refuses duplicate publication identities even with different UUID casing", async () => {
  const id = "aaaaaaaa-4444-4444-8444-444444444444";
  mockOutcomeInvoke(async (command) => {
    if (command === "mission_publications") return [
      { ...publications[0], publicationId: id },
      { ...publications[1], publicationId: id.toUpperCase() },
    ];
    throw new Error("Unexpected command");
  });
  render(<MissionOutcomes missionId={missionId} />);
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry publication history" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Show version 2" })).toBeNull();
  expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
    "list_mission_outcome_candidates", "mission_publications",
  ]);
});

it("Published selection rejects a count below history but preserves older Markdown and its BOM when history grows", async () => {
  const user = userEvent.setup();
  const write = vi.fn().mockResolvedValue(undefined);
  stubClipboard(write);
  const { container } = render(<MissionOutcomes missionId={missionId} />);
  await screen.findByLabelText("Outcome Document");
  // Count 1 is legal for this version alone, but version 2 was already observed.
  invokeMock.mockResolvedValueOnce({ ...documentFor(1), publicationVersionCount: 1 });
  await user.click(screen.getByRole("button", { name: "Show version 1" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByLabelText("Outcome Document")).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy Markdown" })).toBeNull();
  invokeMock.mockResolvedValueOnce({
    ...documentFor(1), publicationVersionCount: 3, bytes: [0xef, 0xbb, 0xbf, ...bytesOf(copyOldSource)],
  });
  await user.click(screen.getByRole("button", { name: "Retry version 1" }));
  expect((await screen.findByLabelText("Outcome Document")).textContent).toBe("\ufeff" + copyOldExpected);
  expect(screen.getByRole("button", { name: "Show version 1" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("row", { name: /\(current\)/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Load latest publication" })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Copy Markdown" }));
  expect(write.mock.calls).toEqual([["\ufeff" + copyOldExpected]]);
  expect(invokeMock.mock.calls.slice(2)).toEqual([2, 1, 1].map((version) =>
    ["outcome_document", { missionId, version }],
  ));
  await expectNoWcagViolations(container);
});

it("Published selection retires a pending export without requesting its version for the next Mission", async () => {
  const nextMission = "33333333-3333-4333-8333-333333333333";
  let release!: (value: unknown) => void;
  const pending = new Promise((resolve) => { release = resolve; });
  mockOutcomeInvoke(async (command, args) => {
    if (command === "mission_publications") return (args as { missionId: string }).missionId === missionId ? publications : [];
    if (command === "outcome_document") return pending;
    throw new Error("Unexpected command");
  });
  const view = render(<MissionOutcomes missionId={missionId} />);
  await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("outcome_document", { missionId, version: 2 }));
  view.rerender(<MissionOutcomes missionId={nextMission} />);
  await screen.findByText("This Mission has no published Outcome.");
  await act(async () => release({ ...selectedExport, publicationVersionCount: 3 }));
  expect(screen.queryByLabelText("Outcome Document")).toBeNull();
  expect(screen.queryByRole("button", { name: "Load latest publication" })).toBeNull();
  expect(invokeMock.mock.calls.filter(([command]) => command === "outcome_document")).toEqual([
    ["outcome_document", { missionId, version: 2 }],
  ]);
  await expectNoWcagViolations(view.container);
});

it("Published selection requires unchanged history through retries before opening the appended version", async () => {
  const user = userEvent.setup();
  const newest = {
    publicationId: "77777777-7777-4777-8777-777777777777", publicationVersion: 3,
    candidateArtifactDigest: "e".repeat(64), evaluationDigest: "f".repeat(64), isCurrent: true,
  };
  const previous = { ...publications[0], isCurrent: false };
  const appended = [newest, previous, publications[1]];
  const contradictions = [
    publications,
    [newest, { ...previous, evaluationDigest: firstEvaluation }, publications[1]],
    [newest, previous, { ...publications[1], candidateArtifactDigest: second }],
    [newest, previous, { ...publications[1], publicationId: "88888888-8888-4888-8888-888888888888" }],
  ];
  const candidate = {
    missionId, manifestId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    appendixRequest: "include", appendixMode: "included",
    manifestDigest: { algorithm: "sha256", canonicalizer: "beacon.outcome.manifest.v2", value: first },
    candidateArtifactDigest: selectedExport.digest,
    candidateContentDigest: { algorithm: "sha256", canonicalizer: "beacon.raw.v1", value: firstEvaluation },
    candidateContentBytes: 11, mediaType: selectedExport.mediaType,
  };
  invokeMock.mockResolvedValueOnce({ candidates: [candidate], nextAfterManifestDigest: null })
    .mockResolvedValueOnce(publications)
    .mockResolvedValueOnce({ ...selectedExport, publicationVersionCount: 3 });
  const { container } = render(<MissionOutcomes missionId={missionId} />);
  expect((await screen.findByLabelText("Outcome Document")).textContent).toBe(versionTwoText);
  const select = screen.getByRole("button", { name: /Select candidate/ });
  await user.click(select);
  expect(invokeMock).toHaveBeenCalledTimes(3);
  let load = screen.getByRole("button", { name: "Load latest publication" });
  for (const rows of contradictions) {
    invokeMock.mockResolvedValueOnce(rows);
    await user.click(load);
    expect(await screen.findByRole("alert")).toBeVisible();
    load = screen.getByRole("button", { name: "Retry publication history" });
    expect(select).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: "Show version 3" })).toBeNull();
  }
  invokeMock.mockResolvedValueOnce(appended).mockResolvedValueOnce({
    ...documentFor(3), publicationVersionCount: 3, bytes: bytesOf("# Third publication\n"),
    digest: { ...selectedExport.digest, value: newest.candidateArtifactDigest },
  });
  await user.click(load);
  expect(await screen.findByRole("row", { name: /3 \(current\)/ })).toBeVisible();
  expect((await screen.findByLabelText("Outcome Document")).textContent).toBe("# Third publication\n");
  expect(screen.queryByRole("button", { name: "Load latest publication" })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(select).toBeInTheDocument();
  expect(select).toHaveAttribute("aria-pressed", "true");
  expect(invokeMock.mock.calls.slice(3)).toEqual([
    ...Array(contradictions.length + 1).fill(["mission_publications", { missionId }]),
    ["outcome_document", { missionId, version: 3 }],
  ]);
  await expectNoWcagViolations(container);
});

it("copies the exact stored bytes of the selected version, not the current one", async () => {
  mockCopyFixtures();
  const written: string[] = [];
  const user = userEvent.setup();
  stubClipboard((text: string) => {
    written.push(text);
    return Promise.resolve();
  });
  render(<MissionOutcomes missionId={missionId} />);

  await user.click(await screen.findByRole("button", { name: "Show version 1" }));
  expect(await screen.findByLabelText("Outcome Document")).toHaveTextContent("version one");
  await user.click(screen.getByRole("button", { name: "Copy Markdown" }));

  expect(await screen.findByText("Copied version 1's stored Markdown.")).toBeVisible();
  expect(written, "B11.COPY.EXACT_SELECTED_BYTES").toEqual([copyOldExpected]);
  expect(written[0], "B11.COPY.NOT_THE_CURRENT_VERSION").not.toContain("CURRENT");
});

it("keeps the visible document usable when the clipboard is unavailable", async () => {
  mockCopyFixtures();
  const user = userEvent.setup();
  stubClipboard(undefined);
  render(<MissionOutcomes missionId={missionId} />);

  await user.click(await screen.findByRole("button", { name: "Show version 1" }));
  await screen.findByLabelText("Outcome Document");
  await user.click(screen.getByRole("button", { name: "Copy Markdown" }));

  expect(await screen.findByText(CLIPBOARD_FALLBACK), "B11.COPY.FALLBACK_IS_USABLE").toBeVisible();
  // The bytes stay on screen, so the fallback the copy names is a real one.
  expect(screen.getByLabelText("Outcome Document")).toHaveTextContent("version one");
});

it("says so with fixed copy when the clipboard rejects", async () => {
  mockCopyFixtures();
  const user = userEvent.setup();
  stubClipboard(() => Promise.reject(new Error("DOMException: write denied by policy")));
  render(<MissionOutcomes missionId={missionId} />);

  await user.click(await screen.findByRole("button", { name: "Show version 1" }));
  await screen.findByLabelText("Outcome Document");
  await user.click(screen.getByRole("button", { name: "Copy Markdown" }));

  expect(await screen.findByText(CLIPBOARD_FALLBACK), "B11.COPY.NO_RAW_EXCEPTION").toBeVisible();
  expect(
    screen.queryByText(/DOMException|denied by policy/),
    "B11.COPY.NO_RAW_EXCEPTION",
  ).not.toBeInTheDocument();
  expect(
    screen.queryByText(/Copied/),
    "B11.COPY.SUCCESS_ONLY_AFTER_RESOLVE",
  ).not.toBeInTheDocument();
});

it("does not leave a copy result beside a different version after a late clipboard settlement", async () => {
  mockCopyFixtures();
  // No initialiser: `= null` narrows the declared type to `null`, because TypeScript cannot order
  // an assignment made inside the Promise executor, and the later call then fails to type-check.
  let settle: (() => void) | undefined;
  let writeStarted = false;
  const user = userEvent.setup();
  stubClipboard(
    () =>
      new Promise<void>((resolve) => {
        writeStarted = true;
        settle = resolve;
      }),
  );
  render(<MissionOutcomes missionId={missionId} />);

  await user.click(await screen.findByRole("button", { name: "Show version 1" }));
  await screen.findByLabelText("Outcome Document");
  await user.click(screen.getByRole("button", { name: "Copy Markdown" }));

  // The operator moves to another version while the clipboard write is still pending.
  await user.click(screen.getByRole("button", { name: "Show version 2" }));
  expect(await screen.findByLabelText("Outcome Document")).toHaveTextContent("CURRENT");

  // Harness check: the component really did start a clipboard write that is still pending, so the
  // bar below is about a late settlement rather than about a write that never happened.
  expect(writeStarted, "B11.COPY.LATE_SETTLEMENT_HARNESS").toBe(true);
  settle?.();
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(
    screen.queryByText(/Copied version/),
    "B11.COPY.LATE_SETTLEMENT_IS_DISCARDED",
  ).not.toBeInTheDocument();
});


it("keeps a new copy pending when an older copy settles after returning to the same version", async () => {
  mockCopyFixtures();
  const settlements: Array<() => void> = [];
  const user = userEvent.setup();
  stubClipboard(() => new Promise<void>((resolve) => settlements.push(resolve)));
  render(<MissionOutcomes missionId={missionId} />);

  await user.click(await screen.findByRole("button", { name: "Show version 1" }));
  await screen.findByLabelText("Outcome Document");
  await user.click(screen.getByRole("button", { name: "Copy Markdown" }));
  expect(settlements, "B11.COPY.FIRST_REQUEST_STARTED").toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Show version 2" }));
  expect(await screen.findByLabelText("Outcome Document")).toHaveTextContent("CURRENT");
  await user.click(screen.getByRole("button", { name: "Show version 1" }));
  expect(await screen.findByLabelText("Outcome Document")).toHaveTextContent("version one");
  await user.click(screen.getByRole("button", { name: "Copy Markdown" }));
  expect(settlements, "B11.COPY.SECOND_REQUEST_STARTED").toHaveLength(2);
  expect(screen.getByRole("button", { name: "Copy Markdown" })).toBeDisabled();

  try {
    await act(async () => settlements[0]());
    expect(
      screen.getByRole("button", { name: "Copy Markdown" }),
      "B11.COPY.OLDER_REQUEST_CANNOT_RELEASE_NEW_REQUEST",
    ).toBeDisabled();
    expect(screen.queryByText(/Copied version/), "B11.COPY.NEW_REQUEST_HAS_NOT_RESOLVED")
      .not.toBeInTheDocument();
  } finally {
    await act(async () => settlements[1]());
  }
  expect(await screen.findByText("Copied version 1's stored Markdown.")).toBeVisible();
});

const soleReadPublication = [
  {
    publicationId: "66666666-6666-4666-8666-666666666666",
    publicationVersion: 1,
    candidateArtifactDigest: first,
    evaluationDigest: firstEvaluation,
    isCurrent: true,
  },
];

/// B14: the sole published version's read fails, and the operator can ask for it again.
///
/// Before this, the document effect keyed on [missionId, selected]; with one publication already
/// selected, clicking its own button changed nothing and there was no way back short of restarting
/// the desktop.
///
/// The second read is held UNRESOLVED on purpose. Resolving it immediately -- which this bar did
/// first -- never lets the pending state exist, so suppressing the loading line on retry alone kept
/// every Outcome bar green. The payload is captured and asserted in the test body, never inside the
/// mock: an assertion that throws in there rejects the promise, and the component catches it as a
/// read failure, so the bar would report the wrong thing.
it("retries the selected version's failed document read without restarting", async () => {
  const user = userEvent.setup();
  let documentCalls = 0;
  const payloads: unknown[] = [];
  let resolveSecond: ((value: unknown) => void) | null = null;
  mockOutcomeInvoke((command, payload) => {
    if (command === "mission_publications") return Promise.resolve(soleReadPublication);
    if (command === "outcome_document") {
      documentCalls += 1;
      payloads.push(payload);
      if (documentCalls === 1) return Promise.reject(new Error("the read failed"));
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });

  render(<MissionOutcomes missionId={missionId} />);
  expect(await screen.findByRole("alert"), "B14.RETRY.FAILURE_IS_SHOWN").toBeInTheDocument();
  // The harness must have made a real call, or a retry could "pass" against nothing.
  expect(documentCalls, "B14.RETRY.FIRST_READ_HAPPENED").toBe(1);

  await user.click(screen.getByRole("button", { name: /retry/i }));

  // The retry really asked, and asked for the retained Mission and version.
  expect(documentCalls, "B14.RETRY.SECOND_READ_HAPPENED").toBe(2);
  expect(payloads[1], "B14.RETRY.EXACT_TUPLE").toMatchObject({ missionId, version: 1 });

  // While that second read is still in flight, the operator can see that it is.
  // Two deliberate choices, both so the NAME reaches the failure message. `queryByText`, not
  // `getByText`: `get*` throws its own TestingLibraryElementError before `expect` runs. And
  // `not.toBeNull`, not `toBeInTheDocument`: jest-dom rejects a null received inside the matcher
  // ("received value must be an HTMLElement") before Vitest attaches the label, so the named
  // witness never reaches the actual message either. A non-null `screen` query result is in the
  // document by construction, so this asserts the same thing and says its own name when it fails.
  expect(
    screen.queryByText(/loading version 1/i),
    "B14.RETRY.PENDING_IS_VISIBLE",
  ).not.toBeNull();
  expect(screen.queryByRole("alert"), "B14.RETRY.ERROR_CLEARS").not.toBeInTheDocument();

  await act(async () => {
    resolveSecond?.(documentFor(1));
    await Promise.resolve();
  });

  expect(await screen.findByLabelText("Outcome Document")).toHaveTextContent(
    "Outcome, version one",
  );
  expect(screen.queryByRole("alert"), "B14.RETRY.ERROR_STAYS_CLEARED").not.toBeInTheDocument();
  expect(
    screen.queryByText(/loading version/i),
    "B14.RETRY.LOADING_DISAPPEARS",
  ).not.toBeInTheDocument();
});

/// B14: a read that settles late cannot speak for the selection that replaced it.
///
/// Retry only appears once a read has FAILED, so an unsettled first attempt cannot coexist with a
/// retry click for a sole publication -- my first version of this bar tried that and was wrong
/// about the UI. The reachable deferral is a new selection while a read is still in flight, which
/// is the same guard the retry path relies on.
it("ignores a read that settles after the operator selected another version", async () => {
  const user = userEvent.setup();
  let rejectVersionTwo: ((cause: unknown) => void) | null = null;
  let documentCalls = 0;
  mockOutcomeInvoke((command, payload) => {
    if (command === "mission_publications") return Promise.resolve(publications);
    if (command === "outcome_document") {
      documentCalls += 1;
      const version = (payload as { version: number | null }).version ?? 2;
      if (version === 2) {
        return new Promise((_resolve, reject) => {
          rejectVersionTwo = reject;
        });
      }
      return Promise.resolve(documentFor(version));
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });

  render(<MissionOutcomes missionId={missionId} />);
  // Selecting version 2 can render Loading before its effect invokes the native reader.
  // Observe the request itself before replacing it; a loading label alone is not that barrier.
  await waitFor(() => {
    expect(documentCalls, "B14.DEFERRED.FIRST_READ_PENDING").toBe(1);
  });
  expect(invokeMock, "B14.DEFERRED.FIRST_READ_EXACT_TUPLE").toHaveBeenCalledWith(
    "outcome_document",
    { missionId, version: 2 },
  );
  expect(await screen.findByText(/loading version 2/i)).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Show version 1" }));
  expect(await screen.findByLabelText("Outcome Document")).toHaveTextContent(
    "Outcome, version one",
  );

  await act(async () => {
    rejectVersionTwo?.(new Error("the older read failed"));
    await Promise.resolve();
  });

  expect(
    screen.queryByRole("alert"),
    "B14.DEFERRED.OLDER_READ_CANNOT_REPLACE_NEWER",
  ).not.toBeInTheDocument();
  expect(screen.getByLabelText("Outcome Document")).toHaveTextContent("Outcome, version one");
});

// ---------------------------------------------------------------------------------------------
// N4: a failed publication-history read is recoverable in place
// ---------------------------------------------------------------------------------------------
//
// The history failure already renders an honest alert, but the only way out of it was to leave the
// Project and come back. These bars are about the recovery control, and about the state it must NOT
// be confused with: a Mission whose history failed to load is not a Mission with no published
// Outcome, and the difference is the whole point.

const historyRetryName = /^Retry publication history$/;

it("does not call a failed publication history an empty one, and offers recovery", async () => {
  mockOutcomeInvoke((command) => {
    if (command === "mission_publications") return Promise.reject(new Error("the list failed"));
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });

  render(<MissionOutcomes missionId={missionId} />);

  expect(await screen.findByRole("alert"), "N4.HISTORY.FAILURE_IS_NOT_ABSENCE").toBeInTheDocument();
  expect(
    screen.queryByText("This Mission has no published Outcome."),
    "N4.HISTORY.FAILURE_IS_NOT_ABSENCE",
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: historyRetryName }),
    "N4.HISTORY.FAILURE_IS_NOT_ABSENCE",
  ).not.toBeNull();
});

it("retries the publication history for the same Mission through the same reader", async () => {
  const user = userEvent.setup();
  let historyCalls = 0;
  let documentCalls = 0;
  const historyPayloads: unknown[] = [];
  mockOutcomeInvoke((command, payload) => {
    if (command === "mission_publications") {
      historyCalls += 1;
      historyPayloads.push(payload);
      return Promise.reject(new Error("the list failed"));
    }
    if (command === "outcome_document") {
      documentCalls += 1;
      return Promise.resolve(documentFor(2));
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });

  render(<MissionOutcomes missionId={missionId} />);
  await screen.findByRole("alert");
  // The harness really asked once, or a retry could "pass" against nothing.
  expect(historyCalls, "N4.HISTORY.RETRY_SAME_MISSION").toBe(1);

  await user.click(screen.getByRole("button", { name: historyRetryName }));

  expect(historyCalls, "N4.HISTORY.RETRY_SAME_MISSION").toBe(2);
  expect(historyPayloads[1], "N4.HISTORY.RETRY_SAME_MISSION").toMatchObject({ missionId });
  // It is the HISTORY reader, not the document one: no version read was provoked.
  expect(documentCalls, "N4.HISTORY.RETRY_SAME_MISSION").toBe(0);
});

it("shows a pending status while a retried publication-history read is in flight", async () => {
  const user = userEvent.setup();
  let historyCalls = 0;
  mockOutcomeInvoke((command) => {
    if (command === "mission_publications") {
      historyCalls += 1;
      if (historyCalls === 1) return Promise.reject(new Error("the list failed"));
      // Held open on purpose: the pending state has to exist long enough to be observed.
      return new Promise(() => {});
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });

  render(<MissionOutcomes missionId={missionId} />);
  await screen.findByRole("alert");
  await user.click(screen.getByRole("button", { name: historyRetryName }));

  expect(historyCalls, "N4.HISTORY.PENDING_IS_VISIBLE").toBe(2);
  expect(
    screen.queryByText(/loading this mission's publication history/i),
    "N4.HISTORY.PENDING_IS_VISIBLE",
  ).not.toBeNull();
  // The stale failure is gone, and absence is still not claimed.
  expect(screen.queryByRole("alert"), "N4.HISTORY.PENDING_IS_VISIBLE").toBeNull();
  expect(
    screen.queryByText("This Mission has no published Outcome."),
    "N4.HISTORY.PENDING_IS_VISIBLE",
  ).toBeNull();
  // And no second live request can be started: the control is not there to click again.
  expect(
    screen.queryByRole("button", { name: historyRetryName }),
    "N4.HISTORY.PENDING_IS_VISIBLE",
  ).toBeNull();
  expect(historyCalls, "N4.HISTORY.PENDING_IS_VISIBLE").toBe(2);
});

it("recovers the version list and the selected document after a successful history retry", async () => {
  const user = userEvent.setup();
  let historyCalls = 0;
  mockOutcomeInvoke((command, payload) => {
    if (command === "mission_publications") {
      historyCalls += 1;
      if (historyCalls === 1) return Promise.reject(new Error("the list failed"));
      return Promise.resolve(publications);
    }
    if (command === "outcome_document") {
      const version = (payload as { version: number | null }).version ?? 2;
      return Promise.resolve(documentFor(version));
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });

  render(<MissionOutcomes missionId={missionId} />);
  await screen.findByRole("alert");
  await user.click(screen.getByRole("button", { name: historyRetryName }));

  // Both rows of the independently chosen two-version list, newest first.
  expect(
    await screen.findByRole("row", { name: /2 \(current\)/ }),
    "N4.HISTORY.SUCCESS_RECOVERS",
  ).toBeTruthy();
  expect(await screen.findAllByRole("row"), "N4.HISTORY.SUCCESS_RECOVERS").toHaveLength(3);
  // And the newest version's document followed, so recovery reached the document read too.
  expect(
    await screen.findByLabelText("Outcome Document"),
    "N4.HISTORY.SUCCESS_RECOVERS",
  ).toHaveTextContent("version two");
  expect(screen.queryByRole("alert"), "N4.HISTORY.SUCCESS_RECOVERS").toBeNull();
});

it("keeps a second failed publication-history read an error rather than an empty list", async () => {
  const user = userEvent.setup();
  let historyCalls = 0;
  mockOutcomeInvoke((command) => {
    if (command === "mission_publications") {
      historyCalls += 1;
      return Promise.reject(new Error("the list failed again"));
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });

  render(<MissionOutcomes missionId={missionId} />);
  await screen.findByRole("alert");
  await user.click(screen.getByRole("button", { name: historyRetryName }));

  expect(historyCalls, "N4.HISTORY.REJECTION_STAYS_BROKEN").toBe(2);
  expect(await screen.findByRole("alert"), "N4.HISTORY.REJECTION_STAYS_BROKEN").toBeInTheDocument();
  expect(
    screen.queryByText("This Mission has no published Outcome."),
    "N4.HISTORY.REJECTION_STAYS_BROKEN",
  ).toBeNull();
  // Still recoverable: a second failure is not a dead end.
  expect(
    screen.queryByRole("button", { name: historyRetryName }),
    "N4.HISTORY.REJECTION_STAYS_BROKEN",
  ).not.toBeNull();
});

it("ignores a history read that settles after the operator opened another Mission", async () => {
  const user = userEvent.setup();
  const otherMission = "33333333-3333-4333-8333-333333333333";
  let settleOld: ((value: unknown) => void) | null = null;
  let historyCalls = 0;
  mockOutcomeInvoke((command, payload) => {
    if (command === "mission_publications") {
      historyCalls += 1;
      const asked = (payload as { missionId: string }).missionId;
      if (asked === otherMission) return Promise.resolve([]);
      if (historyCalls === 1) return Promise.reject(new Error("the list failed"));
      return new Promise((resolve) => {
        settleOld = resolve;
      });
    }
    return Promise.reject(new Error(`unexpected command: ${String(command)}`));
  });

  const view = render(<MissionOutcomes missionId={missionId} />);
  await screen.findByRole("alert");
  await user.click(screen.getByRole("button", { name: historyRetryName }));
  expect(historyCalls, "N4.HISTORY.OLD_MISSION_CANNOT_WIN").toBe(2);

  // The operator opens a different Mission while the retry is still in flight.
  view.rerender(<MissionOutcomes missionId={otherMission} />);
  expect(
    await screen.findByText("This Mission has no published Outcome."),
    "N4.HISTORY.OLD_MISSION_CANNOT_WIN",
  ).toBeTruthy();

  // The old Mission's retry now succeeds -- and must write nothing.
  await act(async () => {
    settleOld?.(publications);
    await Promise.resolve();
  });

  expect(
    screen.queryAllByRole("row"),
    "N4.HISTORY.OLD_MISSION_CANNOT_WIN",
  ).toHaveLength(0);
  expect(
    screen.getByText("This Mission has no published Outcome."),
    "N4.HISTORY.OLD_MISSION_CANNOT_WIN",
  ).toBeTruthy();
});

it("C6.MOUNT.PREPARATION_SITS_BESIDE_THE_PUBLISHED_HISTORY", async () => {
  render(<MissionOutcomes missionId={missionId} />);

  // The existing surface still loads and is still usable.
  expect(await screen.findByRole("heading", { name: "Outcome Documents" }), "C6.MOUNT.HISTORY_IS_INTACT")
    .toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Prepare Outcome candidate" }), "C6.MOUNT.PREPARATION_IS_PRESENT")
    .toBeInTheDocument();
  expect(
    screen.getByText("Preparation status is not loaded."),
    "C6.MOUNT.PREPARATION_RUNS_NOTHING_ON_MOUNT",
  ).toBeInTheDocument();

  // Mounting the panel added NO command to this screen's load.
  expect(
    invokeMock.mock.calls.filter(([command]) => command === "prepare_outcome_candidate"),
    "C6.MOUNT.NO_NEW_INVOCATION_BEFORE_CLICK",
  ).toHaveLength(0);
});
