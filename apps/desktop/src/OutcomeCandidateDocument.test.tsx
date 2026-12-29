import { invoke } from "@tauri-apps/api/core";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { OutcomeCandidateDocument } from "./OutcomeCandidateDocument";
import type { PreparedOutcomeCandidate } from "./session";
import { expectNoWcag22Violations } from "./test/axe";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);

// FRONTEND CONTRACT: the native route now uses `OutcomeService::manifest` and
// `OutcomeService::candidate`. Every invoke below is still answered by a double;
// native socket tests separately cover the owner path.
const MISSION = "99999999-9999-4999-8999-9999999c7000";
// Public synthetic trial receipt. Manifest references preserve the digest's raw variant bits.
const MANIFEST = "7754ce5e-38d5-2773-2f1d-03adfcb07115";
const MANIFEST_HEX = "7754ce5e38d527732f1d03adfcb07115c58fb9e08c6ee87e295bb24154af61a8";
const ARTIFACT_HEX = "b".repeat(64);
const CONTENT_HEX = "c".repeat(64);
const TEXT = "# Outcome\n\nA line with <em>literal</em> markup.\n";

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The held C6 receipt, written here as a literal. Every expectation in these bars comes from THIS
 *  object, never from the reply under test. */
function held(overrides: Partial<PreparedOutcomeCandidate> = {}): PreparedOutcomeCandidate {
  return {
    missionId: MISSION,
    appendixRequest: "include",
    appendixMode: "included",
    manifestId: MANIFEST,
    manifestDigest: { algorithm: "sha256", canonicalizer: "beacon.outcome.manifest.v2", value: MANIFEST_HEX },
    candidateArtifactDigest: { algorithm: "sha256", canonicalizer: "beacon.artifact.v1", value: ARTIFACT_HEX },
    candidateContentDigest: { algorithm: "sha256", canonicalizer: "beacon.raw.v1", value: CONTENT_HEX },
    candidateContentBytes: byteLength(TEXT),
    mediaType: "text/markdown; charset=utf-8",
    ...overrides,
  };
}

function reply(text = TEXT, overrides: Record<string, unknown> = {}) {
  return {
    missionId: MISSION,
    manifestId: MANIFEST,
    manifestDigest: { algorithm: "sha256", canonicalizer: "beacon.outcome.manifest.v2", value: MANIFEST_HEX },
    candidateArtifactDigest: { algorithm: "sha256", canonicalizer: "beacon.artifact.v1", value: ARTIFACT_HEX },
    candidateContentDigest: { algorithm: "sha256", canonicalizer: "beacon.raw.v1", value: CONTENT_HEX },
    candidateContentBytes: byteLength(text),
    mediaType: "text/markdown; charset=utf-8",
    candidateContentBase64: base64(text),
    ...overrides,
  };
}

beforeEach(() => {
  cleanup();
  invokeMock.mockReset();
});

it("C7.VIEW.AN_EXPLICIT_CLICK_READS_THE_HELD_IDENTITY: one read, one bare digest", async () => {
  const user = userEvent.setup();
  invokeMock.mockResolvedValue(reply());
  render(<OutcomeCandidateDocument receipt={held()} />);

  expect(invokeMock, "C7.VIEW.NO_READ_BEFORE_CLICK").not.toHaveBeenCalled();
  expect(screen.getByText("Candidate document is not loaded."), "C7.VIEW.NEUTRAL_UNTIL_ASKED").toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "View candidate document" }));

  expect(invokeMock.mock.calls, "C7.VIEW.AN_EXPLICIT_CLICK_READS_THE_HELD_IDENTITY: exactly one read").toHaveLength(1);
  expect(invokeMock.mock.calls[0], "C7.VIEW.AN_EXPLICIT_CLICK_READS_THE_HELD_IDENTITY: the held digest, bare").toEqual([
    "read_outcome_candidate_document",
    { manifestDigest: MANIFEST_HEX },
  ]);
  // `collapseWhitespace: false` AND `trim: false`: the stored text is what is on screen, newline
  // for newline INCLUDING the trailing one. The default matcher collapses runs of whitespace and
  // trims the ends, either of which would let a document that lost its line breaks pass.
  expect(
    await screen.findByText(TEXT, { collapseWhitespace: false, trim: false }),
    "C7.VIEW.THE_STORED_TEXT_IS_SHOWN",
  ).toBeInTheDocument();
});

const NOT_FOUND = "That Outcome candidate is not available in this Workspace.";
const UNAVAILABLE = "Beacon could not verify this Outcome candidate.";

function base64Bytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function view(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "View candidate document" }));
}

it("C7.VIEW.MARKUP_IN_THE_DOCUMENT_IS_TEXT: nothing in the document is evaluated", async () => {
  const user = userEvent.setup();
  invokeMock.mockResolvedValue(reply());
  render(<OutcomeCandidateDocument receipt={held()} />);
  await view(user);

  await screen.findByText(TEXT, { collapseWhitespace: false, trim: false });
  expect(document.querySelector("em"), "C7.VIEW.MARKUP_IN_THE_DOCUMENT_IS_TEXT: no element was built").toBeNull();
  expect(document.querySelector("h1"), "C7.VIEW.MARKUP_IN_THE_DOCUMENT_IS_TEXT: no Markdown was evaluated").toBeNull();
  const region = screen.getByText(TEXT, { collapseWhitespace: false, trim: false });
  expect(region.tagName, "C7.VIEW.MARKUP_IN_THE_DOCUMENT_IS_TEXT: a literal text region").toBe("PRE");
});

it("C7.VIEW.THE_BYTES_ARE_PRESERVED: multibyte, CRLF and a BOM survive the round trip", async () => {
  for (const [label, text] of [
    ["multibyte", "héllo 🧭 あ\n"],
    ["CRLF", "first\r\nsecond\r\n"],
    ["BOM", "﻿# Outcome\n"],
    ["trailing spaces", "line   \n\n"],
  ] as const) {
    cleanup();
    invokeMock.mockReset();
    const receipt = held({ candidateContentBytes: byteLength(text) });
    invokeMock.mockResolvedValue(reply(text));
    const user = userEvent.setup();
    render(<OutcomeCandidateDocument receipt={receipt} />);
    await view(user);

    const shown = await screen.findByText(text, { collapseWhitespace: false, trim: false });
    expect(shown.textContent, `C7.VIEW.THE_BYTES_ARE_PRESERVED: ${label}`).toBe(text);
    expect(
      new TextEncoder().encode(shown.textContent ?? "").length,
      `C7.VIEW.THE_BYTES_ARE_PRESERVED: ${label} byte witness`,
    ).toBe(byteLength(text));
  }
});

it("C7.VIEW.THE_BOUNDS_ARE_THE_OWNERS: an empty document and a maximal one both read", async () => {
  // Empty: zero bytes is a document, not an absence.
  cleanup();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(reply(""));
  let user = userEvent.setup();
  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: 0 })} />);
  await view(user);
  expect(
    await screen.findByText("Stored candidate text"),
    "C7.VIEW.THE_BOUNDS_ARE_THE_OWNERS: an empty document still renders its region",
  ).toBeInTheDocument();
  expect(screen.queryByText(UNAVAILABLE), "C7.VIEW.THE_BOUNDS_ARE_THE_OWNERS: empty is not a fault").toBeNull();

  // Maximal: exactly the owner's ceiling, and exactly the encoded ceiling the design computed.
  cleanup();
  invokeMock.mockReset();
  const maximal = "a".repeat(1_048_576);
  const encoded = base64(maximal);
  expect(encoded.length, "C7.VIEW.THE_BOUNDS_ARE_THE_OWNERS: the encoded ceiling").toBe(1_398_104);
  invokeMock.mockResolvedValue(reply(maximal));
  user = userEvent.setup();
  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: 1_048_576 })} />);
  await view(user);
  const region = await screen.findByLabelText("Stored candidate text");
  expect(region.textContent?.length, "C7.VIEW.THE_BOUNDS_ARE_THE_OWNERS: maximal").toBe(1_048_576);
});

it("C7.VIEW.EVERY_BINDING_IS_THE_HELD_ONE: a reply that answers something else is unavailable", async () => {
  const faults: readonly (readonly [string, Record<string, unknown>])[] = [
    ["another Mission", { missionId: "88888888-8888-4888-8888-888888888888" }],
    ["another manifest id", { manifestId: "77777777-7777-4777-8777-777777777777" }],
    ["another manifest digest", { manifestDigest: { algorithm: "sha256", canonicalizer: "beacon.outcome.manifest.v2", value: "d".repeat(64) } }],
    ["another Artifact digest", { candidateArtifactDigest: { algorithm: "sha256", canonicalizer: "beacon.artifact.v1", value: "d".repeat(64) } }],
    ["another content digest", { candidateContentDigest: { algorithm: "sha256", canonicalizer: "beacon.raw.v1", value: "d".repeat(64) } }],
    ["a foreign canonicalizer", { candidateArtifactDigest: { algorithm: "sha256", canonicalizer: "beacon.raw.v1", value: ARTIFACT_HEX } }],
    ["another byte count", { candidateContentBytes: byteLength(TEXT) + 1 }],
    ["another media type", { mediaType: "text/plain" }],
    ["an oversized byte count", { candidateContentBytes: 1_048_577 }],
    ["a ninth key", { appendixMode: "included" }],
  ];
  for (const [label, overrides] of faults) {
    cleanup();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(reply(TEXT, overrides));
    const user = userEvent.setup();
    render(<OutcomeCandidateDocument receipt={held()} />);
    await view(user);

    expect(await screen.findByText(UNAVAILABLE), `C7.VIEW.EVERY_BINDING_IS_THE_HELD_ONE: ${label}`).toBeInTheDocument();
    expect(screen.queryByText("Stored candidate text"), `C7.VIEW.NOTHING_IS_SHOWN_ON_A_MISMATCH: ${label}`).toBeNull();
    expect(screen.queryByText(NOT_FOUND), `C7.VIEW.A_MISMATCH_IS_NOT_AN_ABSENCE: ${label}`).toBeNull();
  }

  // A missing key is the same answer.
  cleanup();
  invokeMock.mockReset();
  const { mediaType: _dropped, ...withoutMediaType } = reply();
  invokeMock.mockResolvedValue(withoutMediaType);
  const user = userEvent.setup();
  render(<OutcomeCandidateDocument receipt={held()} />);
  await view(user);
  expect(await screen.findByText(UNAVAILABLE), "C7.VIEW.EVERY_BINDING_IS_THE_HELD_ONE: a missing key").toBeInTheDocument();
});

it("C7.VIEW.THE_ENCODING_IS_CANONICAL: malformed, non-canonical and over-long bodies refuse", async () => {
  // Each case carries the byte count its own body actually decodes to, so the refusal under test is
  // the only one that can fire. The `QR==` row previously kept TEXT's count and therefore refused on
  // LENGTH -- the row passed while saying something it never tested (root's witness review). The
  // tail-bit propositions now live in their own named bars below; this row is the malformed-family
  // sibling, told truthfully.
  const bodies: readonly (readonly [string, string, number])[] = [
    ["a stray character", "IQ=!", byteLength(TEXT)],
    ["whitespace", `${base64(TEXT).slice(0, 8)}\n${base64(TEXT).slice(8)}`, byteLength(TEXT)],
    ["bad padding", `${base64(TEXT)}=`, byteLength(TEXT)],
    ["non-canonical tail bits, at its own length", "QR==", 1],
    // Refusal only. That it refuses BEFORE decoding is a separate proposition with its own bar and
    // its own instrument; this row does not claim it.
    ["over the encoded ceiling", `${"A".repeat(1_398_104)}AAAA`, byteLength(TEXT)],
  ];
  for (const [label, body, bytes] of bodies) {
    cleanup();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(reply(TEXT, { candidateContentBase64: body, candidateContentBytes: bytes }));
    const user = userEvent.setup();
    render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: bytes })} />);
    await view(user);

    expect(await screen.findByText(UNAVAILABLE), `C7.VIEW.THE_ENCODING_IS_CANONICAL: ${label}`).toBeInTheDocument();
    expect(screen.queryByText("Stored candidate text"), `C7.VIEW.THE_ENCODING_IS_CANONICAL: ${label} rendered`).toBeNull();
  }
});

it("C7.VIEW.DECODING_IS_FATAL: an invalid UTF-8 sequence is never silently replaced", async () => {
  const invalid = new Uint8Array([0x23, 0x20, 0xff, 0xfe, 0x0a]);
  invokeMock.mockResolvedValue(
    reply(TEXT, { candidateContentBase64: base64Bytes(invalid), candidateContentBytes: invalid.length }),
  );
  const user = userEvent.setup();
  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: invalid.length })} />);
  await view(user);

  expect(await screen.findByText(UNAVAILABLE), "C7.VIEW.DECODING_IS_FATAL").toBeInTheDocument();
  expect(screen.queryByText(/�/), "C7.VIEW.DECODING_IS_FATAL: no replacement character reached the screen").toBeNull();
  expect(screen.queryByText("Stored candidate text"), "C7.VIEW.DECODING_IS_FATAL: nothing was shown").toBeNull();
});

it("C7.VIEW.THE_TWO_CODES_AND_THE_ACCOUNT_COPY: each keeps its own fixed sentence", async () => {
  const cases: readonly (readonly [Record<string, unknown>, string])[] = [
    [{ code: "outcome_candidate_not_found" }, NOT_FOUND],
    [{ code: "outcome_candidate_unavailable" }, UNAVAILABLE],
    [{ code: "not_authenticated" }, "Unlock Beacon to continue."],
    [{ code: "local_request_failed", message: "private transport detail" }, "Beacon could not complete that local request."],
  ];
  for (const [error, sentence] of cases) {
    cleanup();
    invokeMock.mockReset();
    invokeMock.mockRejectedValue(error);
    const user = userEvent.setup();
    render(<OutcomeCandidateDocument receipt={held()} />);
    await view(user);

    expect(await screen.findByText(sentence), `C7.VIEW.THE_TWO_CODES_AND_THE_ACCOUNT_COPY: ${String(error.code)}`)
      .toBeInTheDocument();
    expect(
      screen.queryByText(/private transport detail|invalid Outcome candidate document/),
      `C7.VIEW.NO_RAW_DIAGNOSTIC: ${String(error.code)}`,
    ).toBeNull();
  }
});

it("C7.VIEW.RETRY_IS_AN_EXPLICIT_READ: it calls the loader again with the same held identity", async () => {
  const user = userEvent.setup();
  invokeMock.mockRejectedValueOnce({ code: "outcome_candidate_unavailable" });
  invokeMock.mockResolvedValue(reply());
  render(<OutcomeCandidateDocument receipt={held()} />);
  await view(user);
  expect(await screen.findByText(UNAVAILABLE), "C7.VIEW.RETRY_IS_AN_EXPLICIT_READ control").toBeInTheDocument();
  expect(invokeMock.mock.calls, "C7.VIEW.NO_AUTOMATIC_RETRY").toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Read again" }));
  expect(invokeMock.mock.calls, "C7.VIEW.RETRY_IS_AN_EXPLICIT_READ: one more read").toHaveLength(2);
  expect(invokeMock.mock.calls[1], "C7.VIEW.RETRY_IS_AN_EXPLICIT_READ: the same held identity").toEqual(
    invokeMock.mock.calls[0],
  );
  expect(await screen.findByText(TEXT, { collapseWhitespace: false, trim: false }), "C7.VIEW.RETRY_SUCCEEDS")
    .toBeInTheDocument();
});

function deferredRead() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise((fulfill, fail) => {
    resolve = fulfill;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function startKeyboardRead() {
  const user = userEvent.setup();
  const onPreview = vi.fn();
  const onReturn = vi.fn();
  render(
    <>
      <a href="#main-content">Skip to main content</a>
      <OutcomeCandidateDocument receipt={held()}>
        <button type="button" onClick={onPreview}>Preview independent review</button>
      </OutcomeCandidateDocument>
      <button type="button" onClick={onReturn}>Return to candidate list</button>
    </>,
  );
  const skip = screen.getByRole("link", { name: "Skip to main content" });
  const action = screen.getByRole("button", { name: "View candidate document" });
  const returnButton = screen.getByRole("button", { name: "Return to candidate list" });
  await user.tab();
  expect(skip).toHaveFocus();
  await user.tab();
  expect(action).toHaveFocus();
  await user.keyboard("{Enter}");
  return { user, action, returnButton, onPreview, onReturn };
}

it("C7.VIEW.PENDING_BLOCKS_A_SECOND_READ", async () => {
  const pending = deferredRead();
  invokeMock.mockReturnValueOnce(pending.promise);
  const { user, action, onPreview, onReturn } = await startKeyboardRead();

  expect(action, "C7.VIEW.PENDING_BLOCKS_A_SECOND_READ: stays focusable").toHaveFocus();
  expect(action, "C7.VIEW.PENDING_BLOCKS_A_SECOND_READ: avoids native disabled").not.toBeDisabled();
  expect(action, "C7.VIEW.PENDING_BLOCKS_A_SECOND_READ: exposes unavailable state").toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(screen.getByText("Reading candidate document…"), "C7.VIEW.PENDING_IS_VISIBLE").toBeInTheDocument();

  await user.keyboard("{Enter}");
  await user.keyboard(" ");
  await user.click(action);
  expect(invokeMock.mock.calls, "C7.VIEW.PENDING_BLOCKS_A_SECOND_READ").toHaveLength(1);
  await expectNoWcag22Violations(document.body);

  await act(async () => {
    pending.resolve(reply());
    await Promise.resolve();
  });
  expect(await screen.findByText(TEXT, { collapseWhitespace: false, trim: false })).toBeInTheDocument();
  expect(action).toHaveFocus();
  expect(action).not.toHaveAttribute("aria-disabled", "true");

  await user.tab();
  expect(screen.getByLabelText("Stored candidate text")).toHaveFocus();
  await user.tab({ shift: true });
  expect(action).toHaveFocus();
  expect(onPreview).not.toHaveBeenCalled();
  expect(onReturn).not.toHaveBeenCalled();
});

it("C7.VIEW.DELAYED_READ_PRESERVES_INTENTIONAL_TAB", async () => {
  const pending = deferredRead();
  invokeMock.mockReturnValueOnce(pending.promise);
  const { user, returnButton, onPreview, onReturn } = await startKeyboardRead();

  await user.tab();
  expect(returnButton).toHaveFocus();

  await act(async () => {
    pending.resolve(reply());
    await Promise.resolve();
  });
  expect(await screen.findByText(TEXT, { collapseWhitespace: false, trim: false })).toBeInTheDocument();
  expect(returnButton).toHaveFocus();

  await user.tab({ shift: true });
  expect(screen.getByRole("button", { name: "Preview independent review" })).toHaveFocus();
  await user.tab();
  expect(returnButton).toHaveFocus();
  expect(onPreview).not.toHaveBeenCalled();
  expect(onReturn).not.toHaveBeenCalled();
});

it("C7.VIEW.DELAYED_READ_FAILURE_KEEPS_FOCUS_AND_RETRIES", async () => {
  const first = deferredRead();
  const second = deferredRead();
  invokeMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { user, action, onPreview, onReturn } = await startKeyboardRead();

  await act(async () => {
    first.reject({ code: "outcome_candidate_unavailable" });
    await Promise.resolve();
  });

  const retryButton = screen.getByRole("button", { name: "Read again" });
  expect(retryButton).toBe(action);
  expect(retryButton).toHaveFocus();
  expect(retryButton).not.toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("alert")).toHaveTextContent(UNAVAILABLE);
  expect(invokeMock.mock.calls).toHaveLength(1);

  await user.keyboard("{Enter}");
  expect(invokeMock.mock.calls).toHaveLength(2);
  expect(invokeMock.mock.calls[1]).toEqual(invokeMock.mock.calls[0]);
  expect(action).toHaveFocus();
  expect(action).toHaveAttribute("aria-disabled", "true");
  expect(action).not.toBeDisabled();

  await act(async () => {
    second.resolve(reply());
    await Promise.resolve();
  });
  expect(await screen.findByText(TEXT, { collapseWhitespace: false, trim: false })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "View candidate document" })).toHaveFocus();

  await user.tab();
  expect(screen.getByLabelText("Stored candidate text")).toHaveFocus();
  expect(onPreview).not.toHaveBeenCalled();
  expect(onReturn).not.toHaveBeenCalled();
});

it("C7.VIEW.A_STALE_REPLY_NEVER_ATTACHES: identity A to B to A, and attempt 1 to 2", async () => {
  const user = userEvent.setup();
  const otherReceipt = held({ manifestId: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee", manifestDigest: { algorithm: "sha256", canonicalizer: "beacon.outcome.manifest.v2", value: "e".repeat(64) } });
  const releases: ((value: unknown) => void)[] = [];
  invokeMock.mockImplementation(() => new Promise((resolve) => { releases.push(resolve); }));

  const view1 = render(<OutcomeCandidateDocument receipt={held()} />);
  await view(user);
  // A -> B -> A: the SAME digest returns, so only a generation can tell the attempts apart.
  view1.rerender(<OutcomeCandidateDocument receipt={otherReceipt} />);
  view1.rerender(<OutcomeCandidateDocument receipt={held()} />);
  await act(async () => {
    releases[0]?.(reply());
    await Promise.resolve();
  });
  expect(screen.queryByText("Stored candidate text"), "C7.VIEW.A_STALE_REPLY_NEVER_ATTACHES: A to B to A").toBeNull();
  expect(
    screen.getByText("Candidate document is not loaded."),
    "C7.VIEW.A_STALE_REPLY_NEVER_ATTACHES: the returning identity inherits nothing",
  ).toBeInTheDocument();

  // Attempt 1 then attempt 2 on ONE identity: the first reply must not land after the second starts.
  await view(user);
  const secondAttempt = releases.length;
  await act(async () => {
    releases[secondAttempt - 1]?.(reply());
    await Promise.resolve();
  });
  expect(
    await screen.findByText(TEXT, { collapseWhitespace: false, trim: false }),
    "C7.VIEW.A_STALE_REPLY_NEVER_ATTACHES: the live attempt lands",
  ).toBeInTheDocument();
});

it("C7.VIEW.UNMOUNT_RETIRES_THE_READ", async () => {
  const user = userEvent.setup();
  let release: ((value: unknown) => void) | undefined;
  invokeMock.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  const mounted = render(<OutcomeCandidateDocument receipt={held()} />);
  await view(user);
  mounted.unmount();

  await act(async () => {
    release?.(reply());
    await Promise.resolve();
  });
  expect(screen.queryByText("Stored candidate text"), "C7.VIEW.UNMOUNT_RETIRES_THE_READ").toBeNull();
});

it("C7.VIEW.KEYBOARD_REACHES_THE_ACTION_AND_THE_DOCUMENT", async () => {
  const user = userEvent.setup();
  invokeMock.mockResolvedValue(reply());
  render(<OutcomeCandidateDocument receipt={held()} />);

  await user.tab();
  const action = screen.getByRole("button", { name: "View candidate document" });
  expect(action, "C7.VIEW.KEYBOARD_REACHES_THE_ACTION_AND_THE_DOCUMENT").toHaveFocus();
  await user.keyboard("{Enter}");
  await screen.findByText(TEXT, { collapseWhitespace: false, trim: false });
  await user.tab();
  expect(
    screen.getByLabelText("Stored candidate text"),
    "C7.VIEW.KEYBOARD_REACHES_THE_ACTION_AND_THE_DOCUMENT: the scrollable region is reachable",
  ).toHaveFocus();
});

it("C7.VIEW.THE_SURFACE_MEETS_WCAG_2_2", async () => {
  const user = userEvent.setup();
  invokeMock.mockResolvedValue(reply());
  render(<OutcomeCandidateDocument receipt={held()} />);
  await expectNoWcag22Violations(document.body);
  await view(user);
  await screen.findByText(TEXT, { collapseWhitespace: false, trim: false });
  await expectNoWcag22Violations(document.body);
});


it("astra_c7_one_byte_noncanonical_tail_is_refused_at_its_actual_length", async () => {
  const user = userEvent.setup();
  invokeMock.mockResolvedValue(reply("A", { candidateContentBase64: "QR==" }));
  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: 1 })} />);
  await view(user);
  expect(
    screen.queryByText(UNAVAILABLE) !== null,
    "C7.ASTRA.ONE_BYTE_TAIL_BITS_ARE_CANONICAL",
  ).toBe(true);
  expect(screen.queryByText("Stored candidate text"), "C7.ASTRA.ONE_BYTE_NONCANONICAL_TEXT_NOT_SHOWN").toBeNull();
});

it("astra_c7_two_byte_noncanonical_tail_is_refused_at_its_actual_length", async () => {
  const user = userEvent.setup();
  invokeMock.mockResolvedValue(reply("AB", { candidateContentBase64: "QUJ=" }));
  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: 2 })} />);
  await view(user);
  expect(
    screen.queryByText(UNAVAILABLE) !== null,
    "C7.ASTRA.TWO_BYTE_TAIL_BITS_ARE_CANONICAL",
  ).toBe(true);
  expect(screen.queryByText("Stored candidate text"), "C7.ASTRA.TWO_BYTE_NONCANONICAL_TEXT_NOT_SHOWN").toBeNull();
});

it("astra_c7_the_encoded_ceiling_is_checked_before_decoding", async () => {
  const user = userEvent.setup();
  invokeMock.mockResolvedValue(reply(TEXT, {
    candidateContentBytes: 1_048_576,
    candidateContentBase64: "A".repeat(1_398_108),
  }));
  const decode = vi.spyOn(globalThis, "atob");
  try {
    render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: 1_048_576 })} />);
    await view(user);
    expect(
      screen.queryByText(UNAVAILABLE) !== null,
      "C7.ASTRA.OVERLIMIT_IS_UNAVAILABLE",
    ).toBe(true);
    expect(decode.mock.calls.length, "C7.ASTRA.ENCODED_LIMIT_PRECEDES_DECODING").toBe(0);
  } finally {
    decode.mockRestore();
  }
});

it("C7.VIEW.THE_CANONICAL_TAILS_ARE_ACCEPTED: the same lengths, encoded canonically, read", async () => {
  // The positive siblings of root's two witnesses. Without these, a guard that refused EVERY padded
  // body would pass them both, and "non-canonical is refused" would be indistinguishable from
  // "padded is refused".
  for (const [label, text, body] of [
    ["one byte", "A", "QQ=="],
    ["two bytes", "AB", "QUI="],
  ] as const) {
    cleanup();
    invokeMock.mockReset();
    expect(base64(text), `C7.VIEW.THE_CANONICAL_TAILS_ARE_ACCEPTED: ${label} fixture is canonical`).toBe(body);
    invokeMock.mockResolvedValue(reply(text, { candidateContentBase64: body }));
    const user = userEvent.setup();
    render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(text) })} />);
    await view(user);

    expect(
      await screen.findByText(text, { collapseWhitespace: false, trim: false }),
      `C7.VIEW.THE_CANONICAL_TAILS_ARE_ACCEPTED: ${label}`,
    ).toBeInTheDocument();
    expect(
      screen.queryByText(UNAVAILABLE) === null,
      `C7.VIEW.THE_CANONICAL_TAILS_ARE_ACCEPTED: ${label} was not refused`,
    ).toBe(true);
  }
});

it("C7.VIEW.THE_DECODER_SPY_OBSERVES_A_REAL_READ: the instrument works before it proves an absence", async () => {
  // Root's ceiling witness asserts the decoder was never called. That assertion is only worth
  // something if this spy can see a call at all -- an instrument that observes nothing passes an
  // absence test for free.
  const user = userEvent.setup();
  invokeMock.mockResolvedValue(reply());
  const decode = vi.spyOn(globalThis, "atob");
  try {
    render(<OutcomeCandidateDocument receipt={held()} />);
    await view(user);
    await screen.findByText(TEXT, { collapseWhitespace: false, trim: false });
    expect(
      decode.mock.calls.length >= 1,
      "C7.VIEW.THE_DECODER_SPY_OBSERVES_A_REAL_READ: the spy saw the real decoder",
    ).toBe(true);
  } finally {
    decode.mockRestore();
  }
});

it("C7.FIND.LITERAL_CASE_INSENSITIVE_NAVIGATION_AND_COPYABILITY: finds repeated matches, reveals current, keeps preview usable", async () => {
  const user = userEvent.setup();
  const doc =
    "# Outcome\n\nCorrection: starts at [10:30] (a.m.).\n" +
    "Second CORRECTION with <em>literal</em> tag.\n" +
    "Final correction line.\n";
  const previewClick = vi.fn();
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scrollIntoView;

  try {
    invokeMock.mockResolvedValue(reply(doc));
    render(
      <OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(doc) })}>
        <button type="button" onClick={previewClick}>
          Existing preview action
        </button>
      </OutcomeCandidateDocument>,
    );

    expect(screen.queryByLabelText("Find in candidate document")).toBeNull();
    await view(user);
    await screen.findByText(doc, { collapseWhitespace: false, trim: false });

    const input = screen.getByLabelText("Find in candidate document");
    const prevBtn = screen.getByRole("button", { name: "Previous match" });
    const nextBtn = screen.getByRole("button", { name: "Next match" });
    const clearBtn = screen.getByRole("button", { name: "Clear find" });
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toBeDisabled();
    expect(clearBtn).toBeDisabled();

    // Case-insensitive repeated literal matches + exact text preserved + no HTML injection.
    await user.type(input, "correction");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3");
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(document.querySelector("em")).toBeNull();

    const pre = screen.getByLabelText("Stored candidate text");
    expect(pre.textContent).toBe(doc);
    const marks = pre.querySelectorAll("mark");
    expect(marks).toHaveLength(3);
    expect(marks[0]).toHaveAttribute("data-match-state", "current");
    expect(marks[0].textContent).toBe("Correction");
    // jsdom has no line layout. Check that the document reserves context around
    // the active mark without asking the outer page to center it.
    expect(input).toHaveFocus();
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(marks[0]);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest", inline: "nearest" });
    expect(getComputedStyle(pre).scrollPaddingBlock).toBe("25%");

    // Next button + Enter wrap around; Previous button + Shift+Enter wrap backward.
    await user.click(nextBtn);
    expect(screen.getByRole("status")).toHaveTextContent("2 of 3");
    expect(pre.querySelectorAll("mark")[1]).toHaveAttribute("data-match-state", "current");
    expect(pre.querySelectorAll("mark")[1].textContent).toBe("CORRECTION");

    input.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("status")).toHaveTextContent("3 of 3");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3");
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(screen.getByRole("status")).toHaveTextContent("3 of 3");
    expect(input).toHaveFocus();
    await user.click(prevBtn);
    expect(screen.getByRole("status")).toHaveTextContent("2 of 3");

    // Existing sibling preview child remains usable during active search.
    await user.click(screen.getByRole("button", { name: "Existing preview action" }));
    expect(previewClick).toHaveBeenCalledTimes(1);

    // Literal regex metacharacters match literally rather than as regex syntax.
    await user.clear(input);
    await user.type(input, "[[10:30] (a.m.)");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
    expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("[10:30] (a.m.)");
    expect(pre.textContent).toBe(doc);

    // Nonmatching search shows "No matches" and disables navigation while keeping text intact.
    await user.clear(input);
    await user.type(input, "absent-term");
    expect(screen.getByRole("status")).toHaveTextContent("No matches");
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toBeDisabled();
    expect(pre.querySelectorAll("mark")).toHaveLength(0);
    expect(pre.textContent).toBe(doc);

    // Clear find resets query and highlights.
    await user.click(clearBtn);
    expect(input).toHaveValue("");
    expect(clearBtn).toBeDisabled();
    expect(pre.querySelectorAll("mark")).toHaveLength(0);
    expect(pre.textContent).toBe(doc);

    // Escape clears active find query from keyboard.
    await user.type(input, "correction");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3");
    await user.keyboard("{Escape}");
    expect(input).toHaveValue("");
    expect(pre.querySelectorAll("mark")).toHaveLength(0);
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  }
});

it("C7.FIND.CLEARS_ON_IDENTITY_CHANGE: switching candidates clears prior find query and highlights", async () => {
  const user = userEvent.setup();
  const docA = "Candidate A correction note.\n";
  const docB = "Candidate B correction note.\n";
  const receiptA = held({ candidateContentBytes: byteLength(docA) });
  const receiptB = held({
    manifestId: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
    manifestDigest: {
      algorithm: "sha256",
      canonicalizer: "beacon.outcome.manifest.v2",
      value: "e".repeat(64),
    },
    candidateContentBytes: byteLength(docB),
  });

  invokeMock
    .mockResolvedValueOnce(reply(docA))
    .mockResolvedValueOnce(
      reply(docB, {
        manifestId: receiptB.manifestId,
        manifestDigest: receiptB.manifestDigest,
      }),
    );

  const rendered = render(<OutcomeCandidateDocument receipt={receiptA} />);
  await view(user);
  await screen.findByText(docA, { collapseWhitespace: false, trim: false });

  const inputA = screen.getByLabelText("Find in candidate document");
  await user.type(inputA, "correction");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 1");

  rendered.rerender(<OutcomeCandidateDocument receipt={receiptB} />);
  expect(screen.queryByLabelText("Find in candidate document")).toBeNull();

  await view(user);
  await screen.findByText(docB, { collapseWhitespace: false, trim: false });
  const inputB = screen.getByLabelText("Find in candidate document");
  expect(inputB).toHaveValue("");
  expect(screen.getByLabelText("Stored candidate text").querySelectorAll("mark")).toHaveLength(0);
});

it("C7.FIND.BOUNDED_RENDERING_AND_WCAG: caps DOM marks on large repeated input and stays accessible", async () => {
  const user = userEvent.setup();
  const largeDoc = "Correction item.\n".repeat(1_250);
  invokeMock.mockResolvedValue(reply(largeDoc));

  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(largeDoc) })} />);
  await view(user);
  await screen.findByLabelText("Stored candidate text");

  const input = screen.getByLabelText("Find in candidate document");
  await user.type(input, "correction");

  expect(screen.getByRole("status")).toHaveTextContent("1 of 1000+ (showing first 1000)");
  const pre = screen.getByLabelText("Stored candidate text");
  expect(pre.textContent).toBe(largeDoc);
  const marksAtStart = pre.querySelectorAll("mark");
  expect(marksAtStart.length).toBeGreaterThan(0);
  expect(marksAtStart.length).toBeLessThanOrEqual(200);
  expect(pre.querySelectorAll('mark[data-match-state="current"]')).toHaveLength(1);

  // Wrapping backward to match 1000 keeps the current match highlighted inside the bounded window.
  await user.click(screen.getByRole("button", { name: "Previous match" }));
  expect(screen.getByRole("status")).toHaveTextContent("1000 of 1000+ (showing first 1000)");
  expect(pre.textContent).toBe(largeDoc);
  expect(pre.querySelectorAll("mark").length).toBeLessThanOrEqual(200);
  expect(pre.querySelectorAll('mark[data-match-state="current"]')).toHaveLength(1);

  await expectNoWcag22Violations(document.body);
});

it("C7.FIND.MIXED_UNICODE_EXPANSION_AND_FINAL_SIGMA: finds exact visible İ and ΟΔΟΣ with text preserved", async () => {
  const user = userEvent.setup();
  const doc = "İstanbul route ΟΔΟΣ 🧭 ΟΔΟΣ note.\n";
  invokeMock.mockResolvedValue(reply(doc));

  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(doc) })} />);
  await view(user);
  await screen.findByText(doc, { collapseWhitespace: false, trim: false });

  const input = screen.getByLabelText("Find in candidate document");
  const pre = screen.getByLabelText("Stored candidate text");

  // Context-sensitive final sigma (ΟΔΟΣ -> οδος) must match even when İ expands UTF-16 length.
  await user.type(input, "ΟΔΟΣ");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 2");
  expect(pre.textContent).toBe(doc);
  expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("ΟΔΟΣ");

  await user.click(screen.getByRole("button", { name: "Next match" }));
  expect(screen.getByRole("status")).toHaveTextContent("2 of 2");
  expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("ΟΔΟΣ");

  // Lowercase final-sigma query also matches uppercase ΟΔΟΣ.
  await user.clear(input);
  await user.type(input, "οδος");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 2");
  expect(pre.textContent).toBe(doc);

  // Expanding character İ matches literally and preserves exact textContent.
  await user.clear(input);
  await user.type(input, "İ");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
  expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("İ");
  expect(pre.textContent).toBe(doc);

  // Text after both İ and surrogate pair 🧭 maps to exact original offsets.
  await user.clear(input);
  await user.type(input, "NOTE");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
  expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("note");
  expect(pre.textContent).toBe(doc);
});

it("C7.FIND.FINAL_SIGMA_LITERAL_PARTIAL: uppercase prefix ΚΟΣ and case variants match ΚΟΣΜΟΣ alongside İ", async () => {
  const user = userEvent.setup();
  const doc = "İstanbul ΚΟΣΜΟΣ and κοσμος note.\n";
  invokeMock.mockResolvedValue(reply(doc));

  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(doc) })} />);
  await view(user);
  await screen.findByText(doc, { collapseWhitespace: false, trim: false });

  const input = screen.getByLabelText("Find in candidate document");
  const pre = screen.getByLabelText("Stored candidate text");

  // Literal uppercase prefix ΚΟΣ must match both ΚΟΣΜΟΣ and κοσμος despite final-sigma folding.
  await user.type(input, "ΚΟΣ");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 2");
  expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("ΚΟΣ");
  expect(pre.textContent).toBe(doc);

  await user.click(screen.getByRole("button", { name: "Next match" }));
  expect(screen.getByRole("status")).toHaveTextContent("2 of 2");
  expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("κοσ");
  expect(pre.textContent).toBe(doc);

  // Lowercase final-sigma query κος and full-word ΚΟΣΜΟΣ both match cleanly with İ preserved.
  await user.clear(input);
  await user.type(input, "κος");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 2");
  expect(pre.textContent).toBe(doc);

  await user.clear(input);
  await user.type(input, "ΚΟΣΜΟΣ");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 2");
  expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("ΚΟΣΜΟΣ");
  expect(pre.textContent).toBe(doc);

  await user.clear(input);
  await user.type(input, "İ");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
  expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("İ");
  expect(pre.textContent).toBe(doc);
});

it("C7.FIND.REMOUNTS_HIGHLIGHT_SUBTREE_ON_PREFIX_AND_WINDOW_CHANGES: replaces the inline highlight container across prefix narrowing, window shifts, and clear", async () => {
  const user = userEvent.setup();
  const doc =
    "Section summary: status records.\n" +
    "Correction: the workshop starts at 10:30 a.m.; update notes to use the corrected time.\n" +
    "Rulings and Proposal lineage: absent reason is cited at this boundary.\n" +
    "Manifest digest sha256 sequence lines.\n".repeat(60);

  invokeMock.mockResolvedValue(reply(doc));
  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(doc) })} />);
  await view(user);
  const pre = await screen.findByLabelText("Stored candidate text");
  expect(pre.firstElementChild).toBeNull();

  const input = screen.getByLabelText("Find in candidate document");

  // Single-character prefix "s" exceeds the 200-mark window cap and wraps highlighted content in a span.
  await user.type(input, "s");
  expect(pre.querySelectorAll("mark")).toHaveLength(200);
  const spanAtS = pre.firstElementChild;
  expect(spanAtS?.tagName).toBe("SPAN");

  // Wrapping backward shifts the 200-mark window and must remount the highlight container.
  await user.click(screen.getByRole("button", { name: "Previous match" }));
  const spanAtShiftedWindow = pre.firstElementChild;
  expect(spanAtShiftedWindow?.tagName).toBe("SPAN");
  expect(spanAtShiftedWindow).not.toBe(spanAtS);
  expect(pre.textContent).toBe(doc);

  // Narrowing the prefix to "start" remounts the highlight container again and leaves only one mark.
  await user.type(input, "tart");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
  const spanAtStart = pre.firstElementChild;
  expect(spanAtStart?.tagName).toBe("SPAN");
  expect(spanAtStart).not.toBe(spanAtShiftedWindow);
  expect(spanAtStart).not.toBe(spanAtS);
  const marksAtStart = pre.querySelectorAll("mark");
  expect(marksAtStart).toHaveLength(1);
  expect(marksAtStart[0]).toHaveAttribute("data-match-state", "current");
  expect(marksAtStart[0].textContent).toBe("start");
  expect(pre.textContent).toBe(doc);
  expect(invokeMock).toHaveBeenCalledTimes(1);

  // Narrowing to a non-matching query removes the highlight wrapper and restores bare document text.
  await user.type(input, "z");
  expect(screen.getByRole("status")).toHaveTextContent("No matches");
  expect(pre.firstElementChild).toBeNull();
  expect(pre.querySelectorAll("mark")).toHaveLength(0);
  expect(pre.textContent).toBe(doc);
});

it("C7.FIND.REMOUNTS_HIGHLIGHT_SUBTREE_ON_ACTIVE_MATCH_STEP: replaces the inline highlight container on in-window Previous/Next steps while preserving pre, focus, and scroll", async () => {
  const user = userEvent.setup();
  const doc =
    "## 1. Mission identity\n| Mission | Workshop facilitation brief |\n\n" +
    "## 2. Success conditions\nA workshop briefing is retained.\n\n" +
    "## 6. Unfinished work\nCorrection: the workshop starts at 10:30 a.m.\n";
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scrollIntoView;

  try {
    invokeMock.mockResolvedValue(reply(doc));
    render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(doc) })} />);
    await view(user);
    const pre = await screen.findByLabelText("Stored candidate text");

    const input = screen.getByLabelText("Find in candidate document");
    const prevBtn = screen.getByRole("button", { name: "Previous match" });
    const nextBtn = screen.getByRole("button", { name: "Next match" });

    await user.type(input, "workshop");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3");
    const spanAt1 = pre.firstElementChild;
    expect(spanAt1?.tagName).toBe("SPAN");
    expect(pre.querySelectorAll("mark")[0]).toHaveAttribute("data-match-state", "current");

    // Previous wraps 1 -> 3 within the same window: must remount the span, keep <pre> & button focus, and scroll.
    prevBtn.focus();
    scrollIntoView.mockClear();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("status")).toHaveTextContent("3 of 3");
    expect(prevBtn).toHaveFocus();
    expect(screen.getByLabelText("Stored candidate text")).toBe(pre);
    const spanAt3 = pre.firstElementChild;
    expect(spanAt3?.tagName).toBe("SPAN");
    expect(spanAt3).not.toBe(spanAt1);
    expect(pre.querySelectorAll("mark")[2]).toHaveAttribute("data-match-state", "current");
    expect(pre.querySelectorAll('mark[data-match-state="current"]')).toHaveLength(1);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // Next wraps 3 -> 1, then steps 1 -> 2 -> 3: each active-match transition remounts the span cleanly.
    nextBtn.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3");
    expect(nextBtn).toHaveFocus();
    const spanBackAt1 = pre.firstElementChild;
    expect(spanBackAt1).not.toBe(spanAt3);
    expect(pre.querySelectorAll("mark")[0]).toHaveAttribute("data-match-state", "current");

    await user.keyboard("{Enter}");
    expect(screen.getByRole("status")).toHaveTextContent("2 of 3");
    const spanAt2 = pre.firstElementChild;
    expect(spanAt2).not.toBe(spanBackAt1);
    expect(pre.querySelectorAll("mark")[1]).toHaveAttribute("data-match-state", "current");

    await user.keyboard("{Enter}");
    expect(screen.getByRole("status")).toHaveTextContent("3 of 3");
    const spanBackAt3 = pre.firstElementChild;
    expect(spanBackAt3).not.toBe(spanAt2);
    expect(pre.querySelectorAll("mark")[2]).toHaveAttribute("data-match-state", "current");
    expect(pre.textContent).toBe(doc);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Single-match query: stepping leaves currentMatchIndex unchanged (0), so no redundant remount occurs.
    await user.clear(input);
    await user.type(input, "10:30");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
    const spanSingle = pre.firstElementChild;
    await user.click(nextBtn);
    expect(pre.firstElementChild).toBe(spanSingle);
    expect(pre.textContent).toBe(doc);
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  }
});

it("C7.FIND.CLEAR_RESTORES_FOCUS_TO_INPUT: keyboard and pointer Clear find keep the empty input focused for immediate typing", async () => {
  const user = userEvent.setup();
  const doc =
    "Workshop correction: the workshop starts at 10:30 a.m., not 10:00 a.m.\n" +
    "ΚΟΣΜΟΣ is the workshop reference.\n";
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scrollIntoView;

  try {
    invokeMock.mockResolvedValue(reply(doc));
    render(
      <OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(doc) })}>
        <button type="button">Existing preview action</button>
      </OutcomeCandidateDocument>,
    );
    await view(user);
    const pre = await screen.findByLabelText("Stored candidate text");

    const input = screen.getByLabelText("Find in candidate document");
    const prevBtn = screen.getByRole("button", { name: "Previous match" });
    const nextBtn = screen.getByRole("button", { name: "Next match" });
    const clearBtn = screen.getByRole("button", { name: "Clear find" });
    const previewBtn = screen.getByRole("button", { name: "Existing preview action" });

    // Enter on Clear find clears highlights, disables Clear find, and restores focus to the input.
    await user.type(input, "10:30 a.m.");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
    await user.tab();
    expect(prevBtn).toHaveFocus();
    await user.tab();
    expect(nextBtn).toHaveFocus();
    await user.tab();
    expect(clearBtn).toHaveFocus();

    scrollIntoView.mockClear();
    await user.keyboard("{Enter}");
    expect(input).toHaveValue("");
    expect(clearBtn).toBeDisabled();
    expect(pre.querySelectorAll("mark")).toHaveLength(0);
    expect(pre.textContent).toBe(doc);
    expect(input).toHaveFocus();
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Immediate typing without re-focusing enters the new query into Find.
    await user.keyboard("ΚΟΣΜΟΣ");
    expect(input).toHaveValue("ΚΟΣΜΟΣ");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
    expect(pre.querySelector('mark[data-match-state="current"]')?.textContent).toBe("ΚΟΣΜΟΣ");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });

    // Space on Clear find also leaves the input empty, focused, and keeps Tab order anchored at Find.
    await user.tab();
    await user.tab();
    await user.tab();
    expect(clearBtn).toHaveFocus();
    await user.keyboard(" ");
    expect(input).toHaveValue("");
    expect(clearBtn).toBeDisabled();
    expect(input).toHaveFocus();
    await user.tab();
    expect(previewBtn).toHaveFocus();

    // Pointer Clear find and Escape both leave the empty input focused.
    await user.type(input, "10:30");
    await user.click(clearBtn);
    expect(input).toHaveValue("");
    expect(clearBtn).toBeDisabled();
    expect(input).toHaveFocus();

    await user.keyboard("10:00{Escape}");
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(pre.querySelectorAll("mark")).toHaveLength(0);
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  }
});

const sections = [
  "1. Mission and completion identity",
  "2. Success conditions",
  "3. Delivered Artifacts",
  "4. Evaluations and cited support",
  "5. Actual spend and coverage",
  "6. Unfinished work",
  "7. Uncertainty",
  "8. Rulings and Proposal lineage",
  "9. Linked Receipts",
  "10. Verification appendix",
];

it("offers the ten stored sections in order, then focuses the exact heading without another read", async () => {
  const user = userEvent.setup();
  const doc = sections.map((name) => `## ${name}\n\nDetails <literal>.\n`).join("\n");
  invokeMock.mockResolvedValue(reply(doc));
  const { container } = render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(doc) })} />);
  expect(screen.queryByText("Find a section")).toBeNull();
  await view(user);
  const menu = await screen.findByText("Find a section");
  const find = screen.getByLabelText("Find in candidate document");
  await user.type(find, "Details{Enter}");
  await user.click(menu);
  const buttons = screen.getAllByRole("button").filter((button) => menu.parentElement?.contains(button));
  expect(buttons.map((button) => button.textContent)).toEqual(sections);
  await expectNoWcag22Violations(container);
  buttons[9].focus();
  await user.keyboard("{Enter}");
  expect(find).toHaveFocus();
  expect(menu.parentElement).not.toHaveAttribute("open");
  expect(find).toHaveValue("## 10. Verification appendix");
  const pre = screen.getByLabelText("Stored candidate text");
  const current = () => pre.querySelector('mark[data-match-state="current"]');
  expect(current()?.textContent).toBe("## 10. Verification appendix");
  expect(pre.textContent).toBe(doc);
  expect(pre.querySelector("literal")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
  await user.keyboard("{Escape}");
  expect(find).toHaveValue("");
  await user.keyboard("details{Enter}");
  expect(screen.getByRole("status")).toHaveTextContent("2 of 10");
  expect(invokeMock).toHaveBeenCalledOnce();
});

it("does not promote duplicate, lookalike, partial or arbitrary lines into section controls", async () => {
  const user = userEvent.setup();
  const doc = [
    "## 1. Mission and completion identity",
    "## 2. Success conditions", "## 2. Success conditions",
    "### 3. Delivered Artifacts", "## 4. evaluations and cited support",
    "## 5. Actual spend and coverage extra", " ## 6. Unfinished work",
    "## 7. Uncertainty\r", "## 8. Rulings and Proposal lineage ",
    "See ## 9. Linked Receipts", "## 10. <a>Verification appendix</a>",
    "## 11. Extra heading",
  ].join("\n");
  invokeMock.mockResolvedValue(reply(doc));
  render(<OutcomeCandidateDocument receipt={held({ candidateContentBytes: byteLength(doc) })} />);
  await view(user);
  await user.click(await screen.findByText("Find a section"));
  expect(screen.getAllByRole("button", { name: /^\d+\./ })).toHaveLength(1);
  expect(screen.getByRole("button", { name: sections[0] })).toBeVisible();
  expect(screen.getByLabelText("Stored candidate text").textContent).toBe(doc);
  invokeMock.mockRejectedValueOnce({ code: "outcome_candidate_unavailable" });
  await view(user);
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByText("Find a section")).toBeNull();
  expect(screen.queryByLabelText("Stored candidate text")).toBeNull();
});

it("finds the exact comparison heading beyond the manual cap and repeats after scrolling away", async () => {
  const user = userEvent.setup();
  const title = "## 10. Verification appendix";
  const doc = `İ\n${("Mention " + title + " only\n").repeat(1_001)}${title}`;
  invokeMock.mockResolvedValue(reply(doc));
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  const scroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
  try {
    render(<OutcomeCandidateDocument comparison receipt={held({ candidateContentBytes: byteLength(doc) })} />);
    await user.click(screen.getByRole("button", { name: "View comparison document" }));
    const menu = await screen.findByText("Find a comparison section");
    const pre = screen.getByLabelText("Stored comparison text");
    for (let attempt = 0; attempt < 2; attempt++) {
      await user.click(menu);
      scroll.mockClear();
      await user.click(screen.getByRole("button", { name: "10. Verification appendix in comparison document" }));
      expect(screen.getByLabelText("Find in comparison document")).toHaveFocus();
      expect(pre.textContent).toBe(doc);
      const mark = pre.querySelector("mark");
      expect(pre.querySelectorAll("mark")).toHaveLength(1);
      expect(mark?.textContent).toBe(title);
      expect(mark?.nextSibling).toBeNull();
      expect(scroll.mock.contexts).toContain(mark);
    }
    expect(invokeMock).toHaveBeenCalledOnce();
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});
