import { invoke } from "@tauri-apps/api/core";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { MissionCompletionCompose } from "./MissionCompletionCompose";
import type { ClassificationObservation, CompletionIntentRequest, MissionView } from "./session";
import { expectNoWcagViolations } from "./test/axe";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);

// MOCKED CONTRACT ONLY. `preview_mission_completion`, `record_mission_completion` and
// `get_mission_completion_intent` have no owner; green here is frontend behaviour, never integration.
const MISSION = "88888888-8888-4888-8888-8888888c4000";
const OTHER_MISSION = "88888888-8888-4888-8888-8888888c4111";
const RESIDENT = "44444444-4444-4444-8444-444444444444";
const CONFIG = "55555555-5555-4555-8555-555555555555";
const RUN = "66666666-6666-4666-8666-666666666666";
const SPEND = "77777777-7777-4777-8777-777777777777";
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);
const TOKEN = "e".repeat(64);
const OTHER_TOKEN = "f".repeat(64);

function mission(id = MISSION): MissionView {
  return {
    id,
    workspaceId: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    charterRevision: 1,
    teamId: "33333333-3333-4333-8333-333333333333",
    desiredOutcome: "Ship it",
    successConditions: ["Gates pass", "A reviewer signs"],
    constraints: [],
    prohibitions: [],
    lifecycle: "admitted",
    admittedBy: "operator",
    admittedAtMs: 126,
    members: [{ residentId: RESIDENT, admissionConfigurationId: CONFIG }],
  } as unknown as MissionView;
}

function previewFor(request: unknown, intent = TOKEN) {
  return {
    request,
    intentSha256: intent,
    workspaceId: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    actor: "operator",
    accountableResidentConfigurationId: CONFIG,
    declaredConditionsSha256: D,
    conditions: ["Gates pass", "A reviewer signs"],
  };
}

async function choose(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByLabelText(label));
  await user.click(await screen.findByRole("option", { name: option }));
}

/** Enter complete digest values through the UI without simulating 64 independent keystrokes.
 *  This journey checks exact submitted values; the input and preview handlers remain real. */
async function pasteDigest(user: ReturnType<typeof userEvent.setup>, label: string, digest: string) {
  await user.click(screen.getByLabelText(label));
  await user.paste(digest);
}

/** Fills every required control. Optional evidence is added by the caller. */
async function fillMinimum(user: ReturnType<typeof userEvent.setup>) {
  await choose(user, "Accountable Resident", RESIDENT);
  await choose(user, "Disposition", "Concluded");
  await choose(user, "Outcome for condition 1", "Met");
  await choose(user, "Outcome for condition 2", "Not met");
  await choose(user, "Spend", "Not measured");
  await user.type(screen.getByLabelText("Why spend was not measured"), "no meter on this Mission");
  await user.type(screen.getByLabelText("Completion summary"), "Shipped it.");
}

beforeEach(() => {
  invokeMock.mockReset();
});

it("selects nothing by default: no Resident, disposition, assessment or spend shape", async () => {
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  for (const label of [
    "Accountable Resident",
    "Disposition",
    "Outcome for condition 1",
    "Outcome for condition 2",
    "Spend",
  ]) {
    expect(screen.getByLabelText(label), `C4.COMPOSE.NOTHING_PRESELECTED: ${label}`).toHaveValue("");
  }
  expect(
    screen.getByRole("button", { name: "Review completion" }),
    "C4.COMPOSE.REVIEW_NEEDS_A_COMPLETE_REQUEST",
  ).toBeDisabled();
  await expectNoWcagViolations(document.body);
});

it("sends every citation kind and both narrative lists exactly as entered", async () => {
  const user = userEvent.setup();
  const sent: unknown[] = [];
  invokeMock.mockImplementation((command, args) => {
    if (command === "preview_mission_completion") {
      sent.push(args);
      return Promise.resolve(previewFor((args as { request: unknown }).request));
    }
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);

  await user.click(screen.getByRole("button", { name: "Add support to condition 1" }));
  await choose(user, "Reference kind 1.1", "Artifact");
  await pasteDigest(user, "Record digest 1.1", A);
  await user.click(screen.getByRole("button", { name: "Add support to condition 1" }));
  await choose(user, "Reference kind 1.2", "Receipt");
  await user.type(screen.getByLabelText("Run id 1.2"), RUN);
  await user.type(screen.getByLabelText("Receipt version 1.2"), "2");
  await pasteDigest(user, "Receipt bytes digest 1.2", B);
  await user.click(screen.getByRole("button", { name: "Add support to condition 2" }));
  await choose(user, "Reference kind 2.1", "Evaluation");
  await pasteDigest(user, "Record digest 2.1", C);
  await user.click(screen.getByRole("button", { name: "Add support to condition 2" }));
  await choose(user, "Reference kind 2.2", "Ruling");
  await pasteDigest(user, "Record digest 2.2", D);
  await pasteDigest(user, "Delivered Artifact digests", A);
  await user.click(screen.getByRole("button", { name: "Add unfinished work item" }));
  await choose(user, "Unfinished work kind 1", "Known defect");
  // The Operator types the condition NUMBER shown on screen; the owner stores the ordinal below it.
  await user.type(screen.getByLabelText("Unfinished work condition 1"), "2");
  await user.type(screen.getByLabelText("Unfinished work summary 1"), "one defect stands");
  await user.click(screen.getByRole("button", { name: "Add uncertainty item" }));
  await choose(user, "Uncertainty kind 1", "Unverified claim");
  await user.type(screen.getByLabelText("Uncertainty summary 1"), "nobody measured it");

  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");

  expect(sent, "C4.COMPOSE.EVERY_FIELD_SURVIVES").toEqual([
    {
      request: {
        missionId: MISSION,
        accountableResidentId: RESIDENT,
        disposition: "concluded",
        conditionResults: [
          {
            ordinal: 0,
            outcome: "met",
            support: [
              { artifact: A },
              { receipt: { runId: RUN, receiptVersion: 2, receiptBytesSha256: B } },
            ],
            note: null,
          },
          {
            ordinal: 1,
            outcome: "not_met",
            support: [{ evaluation: C }, { ruling: D }],
            note: null,
          },
        ],
        deliveredArtifacts: [A],
        unfinishedWork: [
          { ordinal: 0, kind: "known_defect", conditionOrdinal: 1, summary: "one defect stands" },
        ],
        uncertainty: [
          {
            ordinal: 0,
            kind: "unverified_claim",
            conditionOrdinal: null,
            summary: "nobody measured it",
          },
        ],
        spend: { notMeasured: "no meter on this Mission" },
        summary: "Shipped it.",
      },
    },
  ]);
});

it("renders all four condition outcomes as distinct choices", async () => {
  const user = userEvent.setup();
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await user.click(screen.getByLabelText("Outcome for condition 1"));
  for (const label of ["Met", "Not met", "Not assessed", "Assessment inconclusive"]) {
    expect(
      await screen.findByRole("option", { name: label }),
      `C4.COMPOSE.FOUR_DISTINCT_OUTCOMES: ${label}`,
    ).toBeVisible();
  }
});

it("cannot record before a preview and an explicit permanence confirmation", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) =>
    command === "preview_mission_completion"
      ? Promise.resolve(previewFor((args as { request: unknown }).request))
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  expect(
    screen.queryByRole("button", { name: "Record completion" }),
    "C4.RECORD.NO_RECORD_BEFORE_PREVIEW",
  ).toBeNull();

  await user.click(screen.getByRole("button", { name: "Review completion" }));
  const record = await screen.findByRole("button", { name: "Record completion" });
  expect(record, "C4.RECORD.NO_RECORD_BEFORE_CONFIRMATION").toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Confirm this record cannot be replaced" }));
  expect(
    screen.getByRole("button", { name: "Record completion" }),
    "C4.RECORD.CONFIRMATION_ENABLES_RECORD",
  ).toBeEnabled();
  await expectNoWcagViolations(document.body);
});

it("discards the preview as soon as any field is edited", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) =>
    command === "preview_mission_completion"
      ? Promise.resolve(previewFor((args as { request: unknown }).request))
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");
  await user.type(screen.getByLabelText("Completion summary"), " and then some.");
  expect(
    screen.queryByLabelText("Completion review"),
    "C4.REVIEW.EDIT_DISCARDS_THE_PREVIEW",
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: "Review completion" }),
    "C4.REVIEW.EDIT_DISCARDS_THE_PREVIEW",
  ).toBeEnabled();
});

it("returns focus to the review control when the review is cancelled", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) =>
    command === "preview_mission_completion"
      ? Promise.resolve(previewFor((args as { request: unknown }).request))
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  const review = screen.getByRole("button", { name: "Review completion" });
  review.focus();
  await user.keyboard("{Enter}");
  await screen.findByLabelText("Completion review");
  await user.click(screen.getByRole("button", { name: "Cancel review" }));
  expect(
    screen.getByRole("button", { name: "Review completion" }),
    "C4.REVIEW.CANCEL_RETURNS_TO_COMPOSE",
  ).toHaveFocus();
});

async function recordWith(
  user: ReturnType<typeof userEvent.setup>,
  handlers: Record<string, (args: unknown) => Promise<unknown>>,
  onRecorded = vi.fn(),
) {
  invokeMock.mockImplementation((command, args) => {
    const handler = handlers[String(command)];
    if (handler) return handler(args);
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={onRecorded} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");
  await user.click(screen.getByRole("button", { name: "Confirm this record cannot be replaced" }));
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  return onRecorded;
}

it("accepts an acknowledgement whose token equals the reviewed one", async () => {
  const user = userEvent.setup();
  const onRecorded = await recordWith(userEvent.setup(), {
    preview_mission_completion: (args) =>
      Promise.resolve(previewFor((args as { request: unknown }).request)),
    record_mission_completion: () => Promise.resolve({ intentSha256: TOKEN }),
  });
  expect(
    await screen.findByText("A recorded completion matches the reviewed details."),
    "C4.RECORD.MATCHING_TOKEN_IS_CONTENT_EQUALITY",
  ).toBeVisible();
  expect(onRecorded, "C4.RECORD.EXPLICIT_REFRESH_SIGNAL").toHaveBeenCalledTimes(1);
  // State 7 of 10: recorded match.
  await expectNoWcagViolations(document.body);
  void user;
});

it("does not accept a differing acknowledgement as success, and reads back instead", async () => {
  const reads: unknown[] = [];
  await recordWith(userEvent.setup(), {
    preview_mission_completion: (args) =>
      Promise.resolve(previewFor((args as { request: unknown }).request)),
    record_mission_completion: () => Promise.resolve({ intentSha256: OTHER_TOKEN }),
    get_mission_completion_intent: (args) => {
      reads.push(args);
      return Promise.resolve({ intentSha256: OTHER_TOKEN });
    },
  });
  expect(
    await screen.findByText(
      "A different completion is already recorded for this Mission. It was not replaced.",
    ),
    "C4.RECORD.DIFFERING_TOKEN_IS_NOT_SUCCESS",
  ).toBeVisible();
  expect(reads, "C4.RECOVERY.READS_BACK_THE_SAME_MISSION").toEqual([{ missionId: MISSION }]);
  // State 8 of 10: a conflicting record.
  await expectNoWcagViolations(document.body);
});

it("preserves the form and reads back when the record itself fails", async () => {
  const writes: unknown[] = [];
  await recordWith(userEvent.setup(), {
    preview_mission_completion: (args) =>
      Promise.resolve(previewFor((args as { request: unknown }).request)),
    record_mission_completion: (args) => {
      writes.push(args);
      return Promise.reject({ code: "mission_completion_unavailable" });
    },
    get_mission_completion_intent: () => Promise.resolve(null),
  });
  expect(
    await screen.findByText(
      "No completion is visible yet. The reviewed details are preserved; recording again is your choice.",
    ),
    "C4.RECOVERY.NULL_IS_NOT_VISIBLE_YET",
  ).toBeVisible();
  expect(
    screen.getByLabelText("Completion summary"),
    "C4.RECOVERY.FORM_IS_PRESERVED",
  ).toHaveValue("Shipped it.");
  expect(writes.length, "C4.RECOVERY.NO_AUTOMATIC_SECOND_WRITE").toBe(1);
  // State 9 of 10: nothing visible yet.
  await expectNoWcagViolations(document.body);
});

it("offers a read Retry, never a repeated write, when the read-back is unavailable", async () => {
  const writes: unknown[] = [];
  await recordWith(userEvent.setup(), {
    preview_mission_completion: (args) =>
      Promise.resolve(previewFor((args as { request: unknown }).request)),
    record_mission_completion: (args) => {
      writes.push(args);
      return Promise.reject({ code: "mission_completion_unavailable" });
    },
    get_mission_completion_intent: () => Promise.reject({ code: "mission_completion_unavailable" }),
  });
  expect(
    await screen.findByText("The recorded completion could not be read. Retry the read."),
    "C4.RECOVERY.UNAVAILABLE_OFFERS_READ_RETRY",
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Retry the read" }),
    "C4.RECOVERY.UNAVAILABLE_OFFERS_A_READ_CONTROL",
  ).toBeEnabled();
  expect(writes.length, "C4.RECOVERY.NO_AUTOMATIC_SECOND_WRITE").toBe(1);
  // State 10 of 10: the read-back could not be run.
  await expectNoWcagViolations(document.body);
});

/** Fill and ask for a preview only: used where the preview itself refuses, so no review appears. */
async function previewRefusedBy(code: string) {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command) =>
    command === "preview_mission_completion"
      ? Promise.reject({ code })
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
}

it("keeps an existing session refusal truthful rather than relabelling it", async () => {
  await previewRefusedBy("authentication_failed");
  expect(
    await screen.findByText("That credential was not accepted."),
    "C4.COPY.EXISTING_REFUSALS_STAY_TRUTHFUL",
  ).toBeVisible();
});

it("gives each new completion code its own fixed copy", async () => {
  await previewRefusedBy("completion_intent_changed");
  expect(
    await screen.findByText("The reviewed details changed. Review the completion again."),
    "C4.COPY.NEW_CODES_HAVE_FIXED_COPY",
  ).toBeVisible();
});

/* The combined stale-preview case that used to stand here was a FALSE GREEN, measured by root: its
   "success" payload was an invalid preview the component would have refused anyway, and its second
   leg rejected a promise that had already been resolved, which does nothing at all. Root's
   `AstraC4Lifetimes.test.tsx` now owns the two preview legs with a genuinely held request; the legs
   below are the record and read-back siblings it does not cover. */

/** Holds one command open and hands back its settle functions. Every leg below keeps its own
 *  promise: a single shared promise cannot be rejected after it has resolved, which is how the
 *  removed test passed while the component was wrong. */
function held() {
  let settle!: { resolve: (value: unknown) => void; reject: (cause: unknown) => void };
  const promise = new Promise<unknown>((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, settle };
}

/** Fills and reviews for MISSION, then records, with `record_mission_completion` held open. */
async function recordHeldForMission(onRecorded = vi.fn()) {
  const user = userEvent.setup();
  const write = held();
  const reads: unknown[] = [];
  let writes = 0;
  invokeMock.mockImplementation((command, args) => {
    if (command === "preview_mission_completion") {
      return Promise.resolve(previewFor((args as { request: unknown }).request));
    }
    if (command === "record_mission_completion") {
      writes += 1;
      return write.promise;
    }
    if (command === "get_mission_completion_intent") {
      reads.push(args);
      return Promise.resolve(null);
    }
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
  const view = render(<MissionCompletionCompose mission={mission()} onRecorded={onRecorded} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");
  await user.click(screen.getByRole("button", { name: "Confirm this record cannot be replaced" }));
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  await screen.findByText("Recording the completion");
  return { user, view, write, reads, onRecorded, writes: () => writes };
}

it("a matching acknowledgement for the Mission the Operator left records nothing here", async () => {
  const { view, write, onRecorded } = await recordHeldForMission();
  view.rerender(<MissionCompletionCompose mission={mission(OTHER_MISSION)} onRecorded={onRecorded} />);
  await act(async () => {
    write.settle.resolve({ intentSha256: TOKEN });
  });
  expect(
    screen.queryByText("A recorded completion matches the reviewed details."),
    "C4.LIFETIME.OLD_MISSION_ACK_IS_NOT_THIS_MISSION_RECORDED",
  ).toBeNull();
  expect(onRecorded, "C4.LIFETIME.OLD_MISSION_ACK_REFRESHES_NOTHING").not.toHaveBeenCalled();
});

it("a record refusal for the Mission the Operator left plants no failure and no read", async () => {
  const { view, write, reads, onRecorded } = await recordHeldForMission();
  view.rerender(<MissionCompletionCompose mission={mission(OTHER_MISSION)} onRecorded={onRecorded} />);
  await act(async () => {
    write.settle.reject({ code: "mission_completion_unavailable" });
  });
  expect(
    screen.queryByText("The Mission completion could not be verified."),
    "C4.LIFETIME.OLD_MISSION_REFUSAL_LABELS_NOTHING",
  ).toBeNull();
  expect(reads, "C4.LIFETIME.OLD_MISSION_REFUSAL_READS_NOTHING_BACK").toEqual([]);
});

it("an edit while the write is in flight still reports what the write did", async () => {
  const { user, write, onRecorded, writes } = await recordHeldForMission();
  // Ignoring a late result would NOT cancel the write. The draft changed, so the review is gone --
  // but the submitted write is still owed a truthful answer.
  await user.type(screen.getByLabelText("Completion summary"), " Typed while recording.");
  await act(async () => {
    write.settle.resolve({ intentSha256: TOKEN });
  });
  expect(
    await screen.findByText("A recorded completion matches the reviewed details."),
    "C4.LIFETIME.EDIT_DURING_WRITE_STILL_REPORTS_THE_WRITE",
  ).toBeVisible();
  expect(onRecorded, "C4.LIFETIME.EDIT_DURING_WRITE_STILL_REFRESHES").toHaveBeenCalledTimes(1);
  expect(writes(), "C4.LIFETIME.EDIT_DURING_WRITE_NEVER_WRITES_AGAIN").toBe(1);
});

it("a read-back for the Mission the Operator left reports nothing here", async () => {
  const user = userEvent.setup();
  const read = held();
  const onRecorded = vi.fn();
  invokeMock.mockImplementation((command, args) => {
    if (command === "preview_mission_completion") {
      return Promise.resolve(previewFor((args as { request: unknown }).request));
    }
    if (command === "record_mission_completion") {
      return Promise.reject({ code: "mission_completion_unavailable" });
    }
    if (command === "get_mission_completion_intent") return read.promise;
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
  const view = render(<MissionCompletionCompose mission={mission()} onRecorded={onRecorded} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");
  await user.click(screen.getByRole("button", { name: "Confirm this record cannot be replaced" }));
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  await screen.findByText("Reading back what was recorded");
  view.rerender(<MissionCompletionCompose mission={mission(OTHER_MISSION)} onRecorded={onRecorded} />);
  await act(async () => {
    read.settle.resolve({ intentSha256: TOKEN });
  });
  expect(
    screen.queryByText("A recorded completion matches the reviewed details."),
    "C4.LIFETIME.OLD_MISSION_READ_BACK_REPORTS_NOTHING",
  ).toBeNull();
  expect(onRecorded, "C4.LIFETIME.OLD_MISSION_READ_BACK_REFRESHES_NOTHING").not.toHaveBeenCalled();
});

it("an older leg cannot clear the pending action of the Mission now on screen", async () => {
  const user = userEvent.setup();
  const write = held();
  const secondPreview = held();
  let previews = 0;
  invokeMock.mockImplementation((command, args) => {
    if (command === "preview_mission_completion") {
      previews += 1;
      return previews === 1
        ? Promise.resolve(previewFor((args as { request: unknown }).request))
        : secondPreview.promise;
    }
    if (command === "record_mission_completion") return write.promise;
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
  const onRecorded = vi.fn();
  const view = render(<MissionCompletionCompose mission={mission()} onRecorded={onRecorded} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");
  await user.click(screen.getByRole("button", { name: "Confirm this record cannot be replaced" }));
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  await screen.findByText("Recording the completion");

  view.rerender(<MissionCompletionCompose mission={mission(OTHER_MISSION)} onRecorded={onRecorded} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByText("Deriving the completion for review");

  await act(async () => {
    write.settle.resolve({ intentSha256: TOKEN });
  });
  expect(
    screen.queryByText("Deriving the completion for review"),
    "C4.LIFETIME.OLD_LEG_CANNOT_CLEAR_A_NEWER_PENDING",
  ).not.toBeNull();
  expect(
    screen.queryByText("A recorded completion matches the reviewed details."),
    "C4.LIFETIME.OLD_LEG_REPORTS_NO_OUTCOME_HERE",
  ).toBeNull();
});

it("a different Mission inherits no assessment, no Resident and no review", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) =>
    command === "preview_mission_completion"
      ? Promise.resolve(previewFor((args as { request: unknown }).request))
      : Promise.reject(new Error("no")),
  );
  const view = render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");

  view.rerender(<MissionCompletionCompose mission={mission(OTHER_MISSION)} onRecorded={vi.fn()} />);

  expect(
    screen.queryByLabelText("Completion review"),
    "C4.LIFETIME.NEW_MISSION_INHERITS_NO_REVIEW",
  ).toBeNull();
  expect(
    screen.getByLabelText("Completion summary"),
    "C4.LIFETIME.NEW_MISSION_INHERITS_NO_SUMMARY",
  ).toHaveValue("");
  expect(
    screen.queryByLabelText("Why spend was not measured"),
    "C4.LIFETIME.NEW_MISSION_INHERITS_NO_SPEND_REASON",
  ).toBeNull();
  for (const label of ["Accountable Resident", "Disposition", "Outcome for condition 1", "Spend"]) {
    expect(
      screen.getByLabelText(label),
      `C4.LIFETIME.NEW_MISSION_INHERITS_NO_CHOICE: ${label}`,
    ).toHaveValue("");
  }
  expect(
    screen.getByRole("button", { name: "Review completion" }),
    "C4.LIFETIME.NEW_MISSION_CANNOT_BE_REVIEWED_YET",
  ).toBeDisabled();
});

it("refuses a preview whose declared conditions no longer match this Mission", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) =>
    command === "preview_mission_completion"
      ? Promise.resolve({
          ...previewFor((args as { request: unknown }).request),
          conditions: ["Gates pass", "A DIFFERENT condition"],
        })
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  expect(
    await screen.findByText(
      "The Mission's declared conditions changed. Review the completion again.",
    ),
    "C4.REVIEW.CHANGED_DECLARATION_IS_REFUSED",
  ).toBeVisible();
  expect(screen.queryByLabelText("Completion review")).toBeNull();
});

it("refuses a malformed preview rather than reviewing it", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) =>
    command === "preview_mission_completion"
      ? Promise.resolve({
          ...previewFor((args as { request: unknown }).request),
          intentSha256: "not-a-digest",
        })
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  expect(
    await screen.findByText("Beacon could not complete that local request."),
    "C4.VALIDATION.MALFORMED_PREVIEW_IS_REFUSED",
  ).toBeVisible();
  expect(screen.queryByLabelText("Completion review")).toBeNull();
});

it("does not send a support reference whose kind was never chosen", async () => {
  const user = userEvent.setup();
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Add support to condition 1" }));
  expect(
    screen.getByRole("button", { name: "Review completion" }),
    "C4.VALIDATION.INCOMPLETE_REFERENCE_BLOCKS_REVIEW",
  ).toBeDisabled();
});

it("labels every reference as manually entered and unverified here", async () => {
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  expect(
    screen.getByText("Reference entered manually; supporting content is not verified here."),
    "C4.COPY.REFERENCES_ARE_LABELLED_UNVERIFIED",
  ).toBeVisible();
});

it("accepts a note at the owner's 500-scalar bound and refuses 501", async () => {
  const user = userEvent.setup();
  // Astral: one scalar, two UTF-16 units. A `.length` bound would drift by a factor of two.
  const at = "\u{1F5FF}".repeat(500);
  expect(at.length, "C4.TEXT.BOUND_IS_SCALARS_NOT_UTF16").toBe(1_000);
  invokeMock.mockImplementation((command, args) =>
    command === "preview_mission_completion"
      ? Promise.resolve(previewFor((args as { request: unknown }).request))
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  const note = screen.getByLabelText("Note for condition 1");
  await act(async () => {
    await user.clear(note);
  });
  fireEvent.change(note, { target: { value: at } });
  expect(
    screen.getByRole("button", { name: "Review completion" }),
    "C4.TEXT.AT_THE_OWNER_BOUND_IS_ACCEPTED",
  ).toBeEnabled();

  fireEvent.change(note, { target: { value: `${at}\u{1F5FF}` } });
  expect(
    screen.getByRole("button", { name: "Review completion" }),
    "C4.TEXT.OVER_THE_OWNER_BOUND_IS_REFUSED",
  ).toBeDisabled();
});

it("blue refuses an owner preview bound to a different Project", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) =>
    command === "preview_mission_completion"
      ? Promise.resolve({
          ...previewFor((args as { request: unknown }).request),
          projectId: "99999999-9999-4999-8999-999999999999",
        })
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  expect(
    screen.queryByLabelText("Completion review"),
    "C4.REVIEW.DIFFERENT_PROJECT_IS_REFUSED",
  ).toBeNull();
});

it("blue refuses an out-of-domain u32 in the owner preview", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) => {
    if (command !== "preview_mission_completion") return Promise.reject(new Error("no"));
    const request = (args as { request: Record<string, unknown> }).request;
    const conditionResults = request.conditionResults as Array<Record<string, unknown>>;
    return Promise.resolve(
      previewFor({
        ...request,
        conditionResults: [
          {
            ...conditionResults[0],
            support: [
              {
                receipt: {
                  runId: RUN,
                  receiptVersion: 4_294_967_296,
                  receiptBytesSha256: B,
                },
              },
            ],
          },
          conditionResults[1],
        ],
      }),
    );
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  expect(
    screen.queryByLabelText("Completion review"),
    "C4.VALIDATION.U32_ABOVE_MAX_IS_REFUSED",
  ).toBeNull();
});

it("checks both optional condition numbers against the Mission before review", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((_command, args) =>
    Promise.resolve(previewFor((args as { request: unknown }).request)),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  const review = screen.getByRole("button", { name: "Review completion" });
  for (const [label, kind] of [["Unfinished work", "Known defect"], ["Uncertainty", "Unverified claim"]]) {
    await user.click(screen.getByRole("button", { name: `Add ${label.toLowerCase()} item` }));
    await choose(user, `${label} kind 1`, kind);
    await user.type(screen.getByLabelText(`${label} summary 1`), "Check again");
    const field = screen.getByLabelText(`${label} condition 1`);
    expect(review).toBeEnabled();
    for (const bad of ["3", "0", "1.5", "1e0", " ", "4294967296"]) {
      fireEvent.change(field, { target: { value: bad } });
      expect(review).toBeDisabled();
      expect(field).toBeInvalid();
      expect(field).toHaveAccessibleDescription(/Enter a whole number from 1 to 2 or leave this blank/);
    }
    await expectNoWcagViolations(document.body);
    await user.clear(field);
    expect(review).toBeEnabled();
    await user.type(field, label === "Unfinished work" ? "2" : "1");
    expect(field).not.toBeInvalid();
    expect(review).toBeEnabled();
  }
  expect(invokeMock).not.toHaveBeenCalled();
  review.focus();
  await user.keyboard("{Enter}");
  const preview = await screen.findByLabelText("Completion review");
  expect(preview).toHaveTextContent("Known defect · condition 2");
  expect(preview).toHaveTextContent("Unverified claim · condition 1");
  expect(invokeMock).toHaveBeenCalledTimes(1);
});

it("refuses a preview that silently relinks a note to another admitted condition", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((_command, args) => {
    const request = (args as { request: { uncertainty: Record<string, unknown>[] } }).request;
    return Promise.resolve(previewFor({
      ...request,
      uncertainty: [{ ...request.uncertainty[0], conditionOrdinal: 1 }],
    }));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Add uncertainty item" }));
  await choose(user, "Uncertainty kind 1", "Unverified claim");
  await user.type(screen.getByLabelText("Uncertainty summary 1"), "Check again");
  await user.type(screen.getByLabelText("Uncertainty condition 1"), "1");
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Check unfinished work and uncertainty");
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  expect(screen.getByLabelText("Uncertainty condition 1")).toHaveValue("1");
  expect(invokeMock).toHaveBeenCalledTimes(1);
  await expectNoWcagViolations(document.body);
});

async function addReceipt(user: ReturnType<typeof userEvent.setup>) {
  fireEvent.click(draftButton("Add support to condition 1"));
  await choose(user, "Reference kind 1.1", "Receipt");
  draftText("Run id 1.1", RUN);
  draftText("Receipt version 1.1", "2");
  draftText("Receipt bytes digest 1.1", B);
}

async function citeSpend(user: ReturnType<typeof userEvent.setup>) {
  await choose(user, "Spend", "A measured Spend record");
  draftText("Spend id", SPEND);
  draftText("Spend version", "2");
  draftText("Spend digest", C);
}

it("requires explicit decimal versions for visible Receipt and Spend references before preview", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((_command, args) =>
    Promise.resolve(previewFor((args as { request: unknown }).request)),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await addReceipt(user);
  await citeSpend(user);
  const review = draftButton("Review completion");
  for (const label of ["Receipt version 1.1", "Spend version"]) {
    const field = screen.getByLabelText(label);
    for (const bad of ["", " ", " 1", "+1", "-0", "1.5", "1.00000000000000001", "1e0", "0x1", "4294967296"]) {
      draftText(label, bad);
      expect(review, label + JSON.stringify(bad)).toBeDisabled();
      expect(field).toBeInvalid();
      expect(field).toHaveAccessibleDescription(/\S/);
    }
    draftText(label, "0");
    expect(field).not.toBeInvalid();
    expect(review).toBeEnabled();
  }
  expect(invokeMock).not.toHaveBeenCalled();
  for (const [receipt, spend] of [["0", "4294967295"], ["04294967295", "00"]]) {
    draftText("Receipt version 1.1", receipt);
    draftText("Spend version", spend);
    await user.click(draftButton("Review completion"));
    await screen.findByLabelText("Completion review");
    expect(invokeMock).toHaveBeenLastCalledWith("preview_mission_completion", { request: expect.objectContaining({
      conditionResults: [
        expect.objectContaining({ support: [{ receipt: { runId: RUN, receiptVersion: Number(receipt), receiptBytesSha256: B } }] }),
        expect.objectContaining({ ordinal: 1 }),
      ],
      spend: { recorded: { spendId: SPEND, spendVersion: Number(spend), spendSha256: C } },
    }) });
  }
  draftText("Spend version", "");
  draftText("Receipt version 1.1", "");
  await expectNoWcagViolations(document.body);
  await choose(user, "Spend", "Not measured");
  expect(draftButton("Review completion")).toBeDisabled();
  await choose(user, "Reference kind 1.1", "Artifact");
  draftText("Record digest 1.1", A);
  expect(draftButton("Review completion")).toBeEnabled();
});

it("withholds confirmation when the owner changes a draft value or evidence association, then allows retry", async () => {
  const user = userEvent.setup();
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await addReceipt(user);
  fireEvent.click(draftButton("Add support to condition 2"));
  await choose(user, "Reference kind 2.1", "Evaluation");
  draftText("Record digest 2.1", C);
  draftText("Delivered Artifact digests", A + "\n" + B);
  const review = draftButton("Review completion");
  async function refuse(change: (echo: CompletionIntentRequest) => void) {
    invokeMock.mockImplementationOnce((_command, args) => {
      const echo = structuredClone((args as { request: CompletionIntentRequest }).request);
      change(echo);
      return Promise.resolve(previewFor(echo));
    });
    await user.click(review);
    expect(await screen.findByRole("alert"), String(change)).toHaveTextContent(/differs from your draft/i);
    expect(screen.queryByLabelText("Completion review")).toBeNull();
    expect(screen.queryByRole("button", { name: "Record completion" })).toBeNull();
  }
  await refuse(r => { r.summary = "Shipped it!"; });
  await refuse(r => { r.disposition = "abandoned"; });
  await refuse(r => { r.conditionResults.reverse(); });
  await refuse(r => { r.conditionResults[0].ordinal = 1; });
  await refuse(r => { r.conditionResults[0].note = "Extra"; });
  await refuse(r => { r.conditionResults[1].outcome = "met"; });
  await refuse(r => {
    const [first, second] = r.conditionResults;
    [first.support, second.support] = [second.support, first.support];
  });
  await refuse(r => { r.conditionResults[1].support = [{ ruling: C }]; });
  await refuse(r => { r.conditionResults[1].support = [{ evaluation: D }]; });
  await refuse(r => { r.conditionResults[1].support.push({ evaluation: C }); });
  for (const change of [{ runId: SPEND }, { receiptVersion: 3 }, { receiptBytesSha256: D }]) {
    await refuse(r => {
      r.conditionResults[0].support = [{ receipt: { runId: RUN, receiptVersion: 2, receiptBytesSha256: B, ...change } }];
    });
  }
  await refuse(r => { r.deliveredArtifacts = [A, C]; });
  await refuse(r => { r.deliveredArtifacts.push(A); });
  await refuse(r => { r.deliveredArtifacts = [A, A]; });
  await refuse(r => { r.spend = { notMeasured: "Meter broken" }; });
  await citeSpend(user);
  await refuse(r => { r.spend = { notMeasured: "no meter on this Mission" }; });
  for (const change of [{ spendId: RUN }, { spendVersion: 3 }, { spendSha256: D }]) {
    await refuse(r => { r.spend = { recorded: { spendId: SPEND, spendVersion: 2, spendSha256: C, ...change } }; });
  }
  expect(screen.getByLabelText("Completion summary")).toHaveValue("Shipped it.");
  expect(invokeMock.mock.calls.every(([command]) => command === "preview_mission_completion")).toBe(true);
  for (const id of [
    OTHER_MISSION.toUpperCase(), OTHER_MISSION.replaceAll("-", ""), `{${OTHER_MISSION}}`, `urn:uuid:${OTHER_MISSION}`,
  ]) {
    draftText("Run id 1.1", id);
    draftText("Spend id", id);
    invokeMock.mockImplementationOnce((_command, args) => {
      const echo = structuredClone((args as { request: CompletionIntentRequest }).request);
      echo.conditionResults[0].support = [{ receipt: { runId: OTHER_MISSION, receiptVersion: 2, receiptBytesSha256: B } }];
      echo.spend = { recorded: { spendId: OTHER_MISSION, spendVersion: 2, spendSha256: C } };
      return Promise.resolve(previewFor(echo));
    });
    await user.click(draftButton("Review completion"));
    await screen.findByLabelText("Completion review");
    expect(draftButton("Record completion")).toBeDisabled();
  }
  await expectNoWcagViolations(document.body);
}, 15_000);

it("blue review exposes the exact normalized request and every binding", async () => {
  const user = userEvent.setup();
  let normalized: CompletionIntentRequest | undefined;
  invokeMock.mockImplementation((command, args) => {
    if (command === "record_mission_completion") return Promise.resolve({ intentSha256: OTHER_TOKEN });
    if (command !== "preview_mission_completion") return Promise.reject(new Error("no"));
    normalized = structuredClone((args as { request: CompletionIntentRequest }).request);
    normalized.conditionResults[0].support = [
      { artifact: A },
      { receipt: { runId: RUN, receiptVersion: 2, receiptBytesSha256: B } },
    ];
    normalized.conditionResults[1].support = [{ evaluation: C }, { ruling: D }];
    normalized.deliveredArtifacts = [A, B];
    return Promise.resolve(previewFor(structuredClone(normalized), OTHER_TOKEN));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await addReceipt(user);
  for (const [row, kind, digest] of [["1.2", "Artifact", A], ["2.1", "Ruling", D], ["2.2", "Evaluation", C]]) {
    fireEvent.click(draftButton("Add support to condition " + row[0]));
    await choose(user, "Reference kind " + row, kind);
    draftText("Record digest " + row, digest);
  }
  draftText("Delivered Artifact digests", B + "\n" + A);
  await citeSpend(user);
  // Narrative sequences are echoed exactly. Supply both rows being reviewed.
  await user.click(screen.getByRole("button", { name: "Add unfinished work item" }));
  await choose(user, "Unfinished work kind 1", "Known defect");
  await user.type(screen.getByLabelText("Unfinished work condition 1"), "2");
  draftText("Unfinished work summary 1", "exact unfinished");
  await user.click(screen.getByRole("button", { name: "Add uncertainty item" }));
  await choose(user, "Uncertainty kind 1", "Unverified claim");
  draftText("Uncertainty summary 1", "exact uncertainty");
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  const review = await screen.findByLabelText("Completion review");
  const text = review.textContent ?? "";
  const required = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
    MISSION,
    "operator",
    D,
    A,
    RUN,
    B,
    C,
    "exact unfinished",
    "condition 2",
    "exact uncertainty",
    SPEND,
  ];
  expect(
    required.filter((value) => !text.includes(value)),
    "C4.REVIEW.EXACT_NORMALIZED_INTENT_AND_BINDINGS_ARE_VISIBLE",
  ).toEqual([]);
  await expectNoWcagViolations(document.body);
  await user.click(draftButton("Confirm this record cannot be replaced"));
  await user.click(draftButton("Record completion"));
  await screen.findByText("A recorded completion matches the reviewed details.");
  expect(invokeMock).toHaveBeenLastCalledWith("record_mission_completion", {
    request: normalized, reviewedIntentSha256: OTHER_TOKEN,
  });
});

it("blue refuses blank mandatory summary before invoking preview", async () => {
  const user = userEvent.setup();
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.clear(screen.getByLabelText("Completion summary"));
  expect(
    screen.getByRole("button", { name: "Review completion" }),
    "C4.VALIDATION.EMPTY_REQUIRED_TEXT_IS_REFUSED_BEFORE_INVOKE",
  ).toBeDisabled();
});

/* WCAG 2.1 AA over every rendered state this screen has, not only the two it started with. The
   states are: compose, review, preview pending, preview refusal, record pending, read-back pending,
   recorded match, conflicting record, nothing visible yet, and read unavailable. Compose and review
   are witnessed in the tests above; the four transient states are witnessed here because no other
   test holds them open long enough to run the bar. */
async function reachPending(command: string, hold: Promise<unknown>) {
  const user = userEvent.setup();
  invokeMock.mockImplementation((name, args) => {
    if (name === command) return hold;
    if (name === "preview_mission_completion") {
      return Promise.resolve(previewFor((args as { request: unknown }).request));
    }
    return Promise.reject(new Error(`unexpected ${String(name)}`));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  return user;
}

it("axe: the preview-pending state", async () => {
  await reachPending("preview_mission_completion", new Promise<unknown>(() => {}));
  await screen.findByText("Deriving the completion for review");
  await expectNoWcagViolations(document.body);
});

it("axe: the preview-refusal state", async () => {
  await previewRefusedBy("completion_condition_coverage_incomplete");
  await screen.findByText("Assess every declared condition explicitly.");
  await expectNoWcagViolations(document.body);
});

it("axe: the record-pending state", async () => {
  const user = await reachPending("record_mission_completion", new Promise<unknown>(() => {}));
  await screen.findByLabelText("Completion review");
  await user.click(screen.getByRole("button", { name: "Confirm this record cannot be replaced" }));
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  await screen.findByText("Recording the completion");
  await expectNoWcagViolations(document.body);
});

it("axe: the read-back-pending state", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) => {
    if (command === "preview_mission_completion") {
      return Promise.resolve(previewFor((args as { request: unknown }).request));
    }
    if (command === "record_mission_completion") {
      return Promise.reject({ code: "mission_completion_unavailable" });
    }
    if (command === "get_mission_completion_intent") return new Promise<unknown>(() => {});
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");
  await user.click(screen.getByRole("button", { name: "Confirm this record cannot be replaced" }));
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  await screen.findByText("Reading back what was recorded");
  await expectNoWcagViolations(document.body);
});

it("sends the exact frozen reviewed request and token on the record leg", async () => {
  const user = userEvent.setup();
  const writes: unknown[] = [];
  invokeMock.mockImplementation((command, args) => {
    if (command === "preview_mission_completion") {
      return Promise.resolve(previewFor((args as { request: unknown }).request));
    }
    if (command === "record_mission_completion") {
      writes.push(args);
      return Promise.resolve({ intentSha256: TOKEN });
    }
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Add support to condition 2" }));
  await choose(user, "Reference kind 2.1", "Receipt");
  await user.type(screen.getByLabelText("Run id 2.1"), RUN);
  await user.type(screen.getByLabelText("Receipt version 2.1"), "2");
  await user.type(screen.getByLabelText("Receipt bytes digest 2.1"), B);
  await user.click(screen.getByRole("button", { name: "Add uncertainty item" }));
  await choose(user, "Uncertainty kind 1", "Conflicting evidence");
  await user.type(screen.getByLabelText("Uncertainty condition 1"), "1");
  await user.type(screen.getByLabelText("Uncertainty summary 1"), "two runs disagree");
  await user.click(screen.getByRole("button", { name: "Review completion" }));
  await screen.findByLabelText("Completion review");
  await user.click(screen.getByRole("button", { name: "Confirm this record cannot be replaced" }));
  await user.click(screen.getByRole("button", { name: "Record completion" }));
  await screen.findByText("A recorded completion matches the reviewed details.");

  // Count for count, the WRITE leg -- not only the preview leg. An independent literal, so a wrong
  // captured request cannot agree with itself.
  expect(writes, "C4.RECORD.EXACT_FROZEN_REQUEST_AND_TOKEN").toEqual([
    {
      request: {
        missionId: MISSION,
        accountableResidentId: RESIDENT,
        disposition: "concluded",
        conditionResults: [
          { ordinal: 0, outcome: "met", support: [], note: null },
          {
            ordinal: 1,
            outcome: "not_met",
            support: [{ receipt: { runId: RUN, receiptVersion: 2, receiptBytesSha256: B } }],
            note: null,
          },
        ],
        deliveredArtifacts: [],
        unfinishedWork: [],
        uncertainty: [
          {
            ordinal: 0,
            kind: "conflicting_evidence",
            conditionOrdinal: 0,
            summary: "two runs disagree",
          },
        ],
        spend: { notMeasured: "no meter on this Mission" },
        summary: "Shipped it.",
      },
      reviewedIntentSha256: TOKEN,
    },
  ]);
});

/* The closed caller table, transcribed from `C4-interface.md`'s dated addendum rather than read off
   the component: a table generated from the map under test would agree with any map. `mission_
   completion_unavailable` is C3's existing shared code and keeps C3's exact sentence; the proposed
   `completion_unavailable` alias is retired and must no longer produce completion copy. */
const CALLER_LINES: readonly (readonly [string, string])[] = [
  ["completion_intent_changed", "The reviewed details changed. Review the completion again."],
  [
    "completion_already_recorded",
    "A completion is already recorded for this Mission. Read the recorded completion.",
  ],
  ["completion_resident_not_in_admission_roster", "Choose a Resident admitted to this Mission."],
  ["completion_condition_coverage_incomplete", "Assess every declared condition explicitly."],
  [
    "completion_support_over_limit",
    "This condition cites more support than a completion can record.",
  ],
  ["completion_text_over_limit", "Some completion text exceeds the supported length."],
  ["completion_spend_reason_required", "Explain why spend was not measured."],
  [
    "completion_invalid_details",
    "Some completion details are invalid. Review the completion again.",
  ],
  ["mission_completion_unavailable", "The Mission completion could not be verified."],
];

// Each code drives a complete form. Keep each journey inside its own test lifetime: a single
// nine-form loop can time out while its remaining user events continue into the following test.
it.each(CALLER_LINES)(
  "gives every completion code its exact fixed line, through the real projection: %s",
  async (code, line) => {
    await previewRefusedBy(code);
    // The ALERT's whole text, not a substring match: a line that merely contains the sentence is a
    // different line, and `findByText` would fail before the assertion name could be printed.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent, `C4.COPY.EXACT_LINE: ${code}`).toBe(line);
  },
);

it("no longer answers the retired completion_unavailable proposal with completion copy", async () => {
  await previewRefusedBy("completion_unavailable");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent, "C4.COPY.RETIRED_ALIAS_IS_NOT_COMPLETION_COPY").toBe(
    "Beacon could not complete that local request.",
  );
});

it("renders the fixed line and nothing the payload carried with it", async () => {
  const user = userEvent.setup();
  const needle = "R42_PRIVATE_/home/operator/beacon.sqlite3";
  invokeMock.mockImplementation((command) =>
    command === "preview_mission_completion"
      ? Promise.reject({
          code: "completion_invalid_details",
          // Everything a real refusal might carry beside its code. None of it is caller copy.
          message: `${needle} column=private_column`,
          field: "conditionResults[3].support[2].receipt.runId",
          detail: { path: needle, sql: `SELECT * FROM completions -- ${needle}` },
        })
      : Promise.reject(new Error("no")),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(screen.getByRole("button", { name: "Review completion" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent, "C4.COPY.RAW_PAYLOAD_IS_NOT_RENDERED").toBe(
    "Some completion details are invalid. Review the completion again.",
  );
  expect(
    document.body.textContent ?? "",
    "C4.COPY.RAW_PAYLOAD_IS_NOT_RENDERED",
  ).not.toContain(needle);
  expect(
    document.body.textContent ?? "",
    "C4.COPY.RAW_PAYLOAD_IS_NOT_RENDERED",
  ).not.toContain("conditionResults[3]");
});

const impactPolicy = { projectId: mission().projectId, policyRevision: 1, charterRevision: 1 };
const emptyImpact = {
  missionId: MISSION, observedAtEventSeq: "13", publishedPolicy: impactPolicy, latest: null,
};
const classifiedImpact = {
  ...emptyImpact,
  observedAtEventSeq: "14",
  latest: {
    missionId: MISSION,
    classificationId: "99999999-9999-4999-8999-999999999999",
    version: 1,
    impact: "ordinary",
    basis: "operator_declared",
    ruleId: null,
    reason: "Local trial.",
    policy: impactPolicy,
    classifiedBy: "operator",
    classifiedAtMs: 1_757_000_000_000,
    supersedes: { kind: "none" },
    digest: { algorithm: "sha256", canonicalizer: "beacon.mission-impact.v1", value: D },
  },
} satisfies ClassificationObservation;

const recheckImpact = "Check the classification again";
const impactRead = ["get_mission_classification", { missionId: MISSION }];

async function refusedForMissingImpact() {
  const attempt = await recordHeldForMission();
  await act(async () => { attempt.write.settle.reject({ code: "completion_classification_required" }); });
  expect(await screen.findByRole("button", { name: recheckImpact })).toBeEnabled();
  expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
    "preview_mission_completion", "record_mission_completion",
  ]);
  return attempt;
}

it("Impact recheck reports verified absence and requests a fresh review only once classified", async () => {
  const { user, onRecorded } = await refusedForMissingImpact();
  invokeMock.mockResolvedValueOnce(emptyImpact);
  await user.click(draftButton(recheckImpact));
  expect(invokeMock.mock.calls.slice(2)).toEqual([impactRead]);
  expect(await screen.findByText(
    "No Impact classification was recorded as of event 13. Classify this Mission’s impact, then check again.",
  )).toBeVisible();
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  expect(screen.queryByRole("button", { name: "Record completion" })).toBeNull();
  expect(screen.getByLabelText("Completion summary")).toHaveValue("Shipped it.");
  expect(draftButton(recheckImpact)).toBeEnabled();
  await expectNoWcagViolations(document.body);

  invokeMock.mockResolvedValueOnce(classifiedImpact);
  await user.click(draftButton(recheckImpact));
  await screen.findByLabelText("Completion review");
  expect(invokeMock.mock.calls.slice(2)).toEqual([impactRead, impactRead, invokeMock.mock.calls[0]]);
  expect(screen.queryByText(/No Impact classification was recorded/)).toBeNull();
  expect(draftButton("Confirm this record cannot be replaced")).toBeEnabled();
  expect(draftButton("Record completion")).toBeDisabled();
  expect(onRecorded).not.toHaveBeenCalled();
});

it("Impact recheck preserves the local account guidance without opening a review", async () => {
  const { user } = await refusedForMissingImpact();
  for (const [code, message] of [
    ["not_authenticated", "Unlock Beacon to continue."],
    ["account_service_unavailable", "The local account service is unavailable."],
  ]) {
    invokeMock.mockRejectedValueOnce({ code, message: "Private detail" });
    await user.click(draftButton(recheckImpact));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(screen.queryByLabelText("Completion review")).toBeNull();
    expect(draftButton(recheckImpact)).toBeEnabled();
  }
  expect(invokeMock.mock.calls.slice(2)).toEqual([impactRead, impactRead]);
});

it("Impact recheck distinguishes failed, malformed and foreign reads from verified absence", async () => {
  const { user } = await refusedForMissingImpact();
  const foreignPolicy = { ...impactPolicy, projectId: CONFIG };
  const invalid = [
    { ...emptyImpact, observedAtEventSeq: 13 },
    { ...emptyImpact, missionId: OTHER_MISSION },
    { ...emptyImpact, publishedPolicy: foreignPolicy },
    { ...classifiedImpact, publishedPolicy: foreignPolicy },
    { ...classifiedImpact, latest: { ...classifiedImpact.latest, missionId: OTHER_MISSION } },
    { ...classifiedImpact, latest: { ...classifiedImpact.latest, policy: foreignPolicy } },
  ];
  invokeMock.mockRejectedValueOnce({ code: "mission_classification_unavailable" });
  for (const reply of invalid) invokeMock.mockResolvedValueOnce(reply);
  for (let i = 0; i <= invalid.length; i++) {
    await user.click(draftButton(recheckImpact));
    expect(invokeMock.mock.calls.slice(2)).toEqual(Array(i + 1).fill(impactRead));
    expect(await screen.findByText(
      "Beacon could not verify this Mission’s Impact classification. Check again.",
    )).toBeVisible();
    expect(screen.queryByText(/No Impact classification was recorded/)).toBeNull();
    expect(screen.queryByLabelText("Completion review")).toBeNull();
    expect(screen.queryByRole("button", { name: "Record completion" })).toBeNull();
    expect(draftButton(recheckImpact)).toBeEnabled();
  }
  expect(screen.getByLabelText("Completion summary")).toHaveValue("Shipped it.");
  await expectNoWcagViolations(document.body);
});

it.each(["edit", "Mission switch", "closure", "unmount"])(
  "Impact recheck ignores a late matching read after %s",
  async (change) => {
    const { user, view, onRecorded } = await refusedForMissingImpact();
    const read = held();
    invokeMock.mockReturnValueOnce(read.promise);
    await user.click(draftButton(recheckImpact));
    expect(invokeMock.mock.calls.slice(2)).toEqual([impactRead]);
    expect(await screen.findByRole("status")).toHaveTextContent("Checking the Impact classification");
    await expectNoWcagViolations(document.body);
    if (change === "edit") draftText("Completion summary", "Revised.");
    else if (change === "unmount") view.unmount();
    else view.rerender(
      <MissionCompletionCompose mission={mission(change === "closure" ? MISSION : OTHER_MISSION)}
        closed={change === "closure"} onRecorded={onRecorded} />,
    );
    await act(async () => { read.settle.resolve(classifiedImpact); });
    expect(screen.queryByText("Checking the Impact classification")).toBeNull();
    expect(screen.queryByLabelText("Completion review")).toBeNull();
    expect(invokeMock.mock.calls.slice(2)).toEqual([impactRead]);
    expect(onRecorded).not.toHaveBeenCalled();
    if (change === "edit") {
      expect(screen.getByLabelText("Completion summary")).toHaveValue("Revised.");
      expect(draftButton(recheckImpact)).toBeEnabled();
    } else {
      expect(screen.queryByRole("button", { name: recheckImpact })).toBeNull();
    }
  },
);

it("names the action when a classification is required, and recovers by reading again", async () => {
  const records: unknown[] = [];
  const previews: { request: CompletionIntentRequest }[] = [];
  const user = userEvent.setup();
  await recordWith(user, {
    get_mission_classification: () => Promise.resolve(classifiedImpact),
    preview_mission_completion: (args) => {
      const { request } = args as { request: CompletionIntentRequest };
      previews.push({ request });
      if (previews.length === 2) return Promise.resolve(previewFor({ ...request, summary: "Changed." }));
      return Promise.resolve(previewFor(request, previews.length === 1 ? TOKEN : OTHER_TOKEN));
    },
    record_mission_completion: (args) => {
      records.push(args);
      return records.length === 1
        ? Promise.reject({ code: "completion_classification_required" })
        : Promise.resolve({ intentSha256: OTHER_TOKEN });
    },
  });

  // The copy names the ACTION, and is not the generic invalid-details sentence.
  expect(
    await screen.findByText(
      "Classify this Mission's impact first, then record the completion.",
    ),
    "B15.ORDER.THE_COPY_NAMES_THE_ACTION",
  ).toBeVisible();
  expect(
    screen.queryByText("Some completion details are invalid. Review the completion again."),
    "B15.ORDER.NEVER_THE_GENERIC_ERROR",
  ).toBeNull();

  // Recovery is an explicit READ, and the control is enabled -- the guard is not a disabled button.
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  const again = screen.getByRole("button", { name: "Check the classification again" });
  expect(again, "B15.ORDER.THE_GUARD_IS_NOT_A_DISABLED_BUTTON").toBeEnabled();
  const before = previews.length;
  await user.click(again);
  expect(
    previews.length,
    "B15.ORDER.RECOVERY_RE_READS",
  ).toBe(before + 1);
  await screen.findByText(/differs from your draft/i);
  expect(invokeMock.mock.calls.slice(2)).toEqual([impactRead, ["preview_mission_completion", previews[1]]]);
  expect(screen.queryByRole("button", { name: "Record completion" })).toBeNull();
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  expect(screen.getByLabelText("Completion summary")).toHaveValue("Shipped it.");
  expect(records).toHaveLength(1);

  await user.click(draftButton("Review completion"));
  await screen.findByLabelText("Completion review");
  expect(draftButton("Record completion")).toBeDisabled();
  await user.click(draftButton("Confirm this record cannot be replaced"));
  await user.click(draftButton("Record completion"));
  await screen.findByText("A recorded completion matches the reviewed details.");
  expect(records).toEqual([
    { ...previews[0], reviewedIntentSha256: TOKEN },
    { ...previews[2], reviewedIntentSha256: OTHER_TOKEN },
  ]);
  expect(invokeMock.mock.calls.map(([name]) => name)).toEqual([
    "preview_mission_completion", "record_mission_completion", "get_mission_classification",
    "preview_mission_completion", "preview_mission_completion", "record_mission_completion",
  ]);
  await expectNoWcagViolations(document.body);
});

const draftButton = (name: string) => screen.getByRole("button", { name });
const draftText = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

const outcomeWarning = (conditions: string) =>
  `Receipt support for ${conditions} prevents Beacon from preparing an Outcome document in the current format. A recorded Completion cannot be replaced.`;

it("Outcome warning follows Receipt selection, removal, kind changes and Mission changes", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((_command, args) =>
    Promise.resolve(previewFor((args as { request: unknown }).request)),
  );
  const view = render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  const add = draftButton("Add support to condition 1");
  fireEvent.click(add);
  expect(screen.queryByText(/Receipt support for/)).toBeNull();
  await choose(user, "Reference kind 1.1", "Receipt");
  const warning = outcomeWarning("condition 1");
  expect(screen.getByText(warning)).toBeVisible();
  fireEvent.click(add);
  await choose(user, "Reference kind 1.2", "Receipt");
  expect(screen.getAllByText(warning)).toHaveLength(1);
  await user.click(draftButton("Remove support 1 from condition 1"));
  expect(screen.getByText(warning)).toBeVisible();
  await user.click(draftButton("Remove support 1 from condition 1"));
  expect(screen.queryByText(/Receipt support for/)).toBeNull();

  await addReceipt(user);
  expect(screen.getByText(warning)).toBeVisible();
  await choose(user, "Reference kind 1.1", "Artifact");
  draftText("Record digest 1.1", A);
  for (const [row, kind, digest] of [["1.2", "Evaluation", C], ["1.3", "Ruling", D]]) {
    fireEvent.click(add);
    await choose(user, "Reference kind " + row, kind);
    draftText("Record digest " + row, digest);
  }
  expect(screen.queryByText(/Receipt support for/)).toBeNull();
  await user.click(draftButton("Review completion"));
  await screen.findByLabelText("Completion review");
  expect(screen.queryByText(/Receipt support for/)).toBeNull();
  expect(draftButton("Confirm this record cannot be replaced")).not.toHaveAccessibleDescription(/Receipt support/);
  await choose(user, "Reference kind 1.1", "Receipt");
  expect(screen.getByText(warning)).toBeVisible();
  await expectNoWcagViolations(document.body);
  view.rerender(<MissionCompletionCompose mission={mission(OTHER_MISSION)} onRecorded={vi.fn()} />);
  expect(screen.queryByText(/Receipt support for/)).toBeNull();
  expect(invokeMock).toHaveBeenCalledTimes(1);
});

it("Outcome warning describes every reviewed Receipt condition before confirmation without blocking recording", async () => {
  const user = userEvent.setup();
  const onRecorded = vi.fn();
  invokeMock.mockImplementation((command, args) => {
    if (command === "preview_mission_completion") return Promise.resolve(previewFor((args as { request: unknown }).request));
    if (command === "record_mission_completion") return Promise.resolve({ intentSha256: TOKEN });
    return Promise.reject(new Error("unexpected command"));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={onRecorded} />);
  await fillMinimum(user);
  await addReceipt(user);
  async function review(conditions: string) {
    await user.click(draftButton("Review completion"));
    const panel = within(await screen.findByLabelText("Completion review"));
    const warning = panel.getByText(/Receipt support for/);
    expect(warning).toBeVisible();
    expect(warning).toHaveTextContent(outcomeWarning(conditions));
    const confirm = panel.getByRole("button", { name: "Confirm this record cannot be replaced" });
    expect(warning).toAppearBefore(confirm);
    expect(confirm).toHaveAccessibleDescription(outcomeWarning(conditions));
    expect(draftButton("Record completion")).toBeDisabled();
    return confirm;
  }
  await review("condition 1");
  fireEvent.click(draftButton("Add support to condition 2"));
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  expect(screen.getByText(outcomeWarning("condition 1"))).toBeVisible();
  await choose(user, "Reference kind 2.1", "Receipt");
  expect(screen.getByText(outcomeWarning("condition 2"))).toBeVisible();
  draftText("Run id 2.1", RUN);
  draftText("Receipt version 2.1", "3");
  draftText("Receipt bytes digest 2.1", C);
  const confirm = await review("conditions 1 and 2");
  await expectNoWcagViolations(document.body);
  await user.click(confirm);
  await user.click(draftButton("Record completion"));
  await screen.findByText("A recorded completion matches the reviewed details.");
  expect(onRecorded).toHaveBeenCalledTimes(1);
  expect(invokeMock).toHaveBeenCalledTimes(3);
  expect(invokeMock).toHaveBeenLastCalledWith("record_mission_completion", {
    request: expect.objectContaining({
      conditionResults: [
        { ordinal: 0, outcome: "met", note: null, support: [{ receipt: { runId: RUN, receiptVersion: 2, receiptBytesSha256: B } }] },
        { ordinal: 1, outcome: "not_met", note: null, support: [{ receipt: { runId: RUN, receiptVersion: 3, receiptBytesSha256: C } }] },
      ],
    }),
    reviewedIntentSha256: TOKEN,
  });
});

it("shows every selected Completion choice through edits and a cancelled review", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((_command, args) =>
    Promise.resolve(previewFor((args as { request: unknown }).request)),
  );
  const view = render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  const choices = () => ["Accountable Resident", "Disposition", "Outcome for condition 1",
    "Outcome for condition 2", "Spend"].map((label) => screen.getByLabelText(label).textContent);
  expect(choices()).toEqual([RESIDENT, "Concluded", "Met", "Not met", "Not measured"]);
  await citeSpend(user);
  await choose(user, "Disposition", "Abandoned");
  await choose(user, "Outcome for condition 1", "Not assessed");
  await choose(user, "Outcome for condition 2", "Assessment inconclusive");
  await user.click(screen.getByLabelText("Completion summary"));
  const changed = [RESIDENT, "Abandoned", "Not assessed", "Assessment inconclusive", "A measured Spend record"];
  expect(choices()).toEqual(changed);
  await user.click(draftButton("Review completion"));
  await screen.findByLabelText("Completion review");
  expect(invokeMock).toHaveBeenCalledWith("preview_mission_completion", { request: expect.objectContaining({
    accountableResidentId: RESIDENT,
    disposition: "abandoned",
    conditionResults: [expect.objectContaining({ outcome: "not_assessed" }),
      expect.objectContaining({ outcome: "assessment_inconclusive" })],
    spend: { recorded: { spendId: SPEND, spendVersion: 2, spendSha256: C } },
  }) });
  await user.click(draftButton("Cancel review"));
  expect(choices()).toEqual(changed);
  view.rerender(<MissionCompletionCompose mission={mission(OTHER_MISSION)} onRecorded={vi.fn()} />);
  expect(choices()).toEqual(["Choose an admitted Resident", "Choose how the Mission finished",
    "Assess this condition", "Assess this condition", "Choose how spend is reported"]);
});

it("clears a classification retry prompt when the Completion editor moves to another Mission", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((command, args) => command === "preview_mission_completion"
    ? Promise.resolve(previewFor((args as { request: unknown }).request))
    : Promise.reject({ code: "completion_classification_required" }));
  const view = render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  await user.click(draftButton("Review completion"));
  await screen.findByLabelText("Completion review");
  await user.click(draftButton("Confirm this record cannot be replaced"));
  await user.click(draftButton("Record completion"));
  await screen.findByRole("button", { name: "Check the classification again" });
  view.rerender(<MissionCompletionCompose mission={mission(OTHER_MISSION)} onRecorded={vi.fn()} />);
  expect(screen.queryByRole("button", { name: "Check the classification again" })).toBeNull();
  expect(draftButton("Review completion")).toBeDisabled();
  expect(invokeMock).toHaveBeenCalledTimes(2);
});

it("Draft rows discard blank support by keyboard and preserve the neighboring Receipt and review gate", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((_command, args) =>
    Promise.resolve(previewFor((args as { request: unknown }).request)),
  );
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  const add = draftButton("Add support to condition 1");
  for (let i = 0; i < 3; i++) fireEvent.click(add);
  await choose(user, "Reference kind 1.1", "Artifact");
  draftText("Record digest 1.1", A);
  await choose(user, "Reference kind 1.3", "Receipt");
  draftText("Run id 1.3", RUN);
  draftText("Receipt version 1.3", "2");
  draftText("Receipt bytes digest 1.3", B);
  const run = screen.getByLabelText("Run id 1.3");
  expect(draftButton("Review completion")).toBeDisabled();
  act(() => { draftButton("Remove support 2 from condition 1").focus(); });
  await user.keyboard("{Enter}");
  expect(add).toHaveFocus();
  expect(screen.getByLabelText("Run id 1.2")).toBe(run);
  expect(screen.getByLabelText("Reference kind 1.2")).toHaveTextContent("Receipt");
  expect(invokeMock).not.toHaveBeenCalled();
  await user.click(draftButton("Review completion"));
  await screen.findByLabelText("Completion review");
  expect(invokeMock).toHaveBeenCalledWith("preview_mission_completion", { request: expect.objectContaining({
    conditionResults: [
      { ordinal: 0, outcome: "met", note: null, support: [
        { artifact: A }, { receipt: { runId: RUN, receiptVersion: 2, receiptBytesSha256: B } },
      ] },
      { ordinal: 1, outcome: "not_met", note: null, support: [] },
    ],
  }) });
  await user.click(draftButton("Confirm this record cannot be replaced"));
  expect(draftButton("Record completion")).toBeEnabled();
  await user.click(draftButton("Remove support 2 from condition 1"));
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  expect(invokeMock).toHaveBeenCalledTimes(1);
  await user.click(draftButton("Review completion"));
  expect(await screen.findByRole("button", { name: "Record completion" })).toBeDisabled();
  await expectNoWcagViolations(document.body);
});

it("Draft rows keep dense note positions and original conditions and refuse a reordered preview", async () => {
  const user = userEvent.setup();
  invokeMock.mockImplementation((_command, args) => {
    const request = (args as { request: { uncertainty: Record<string, unknown>[] } }).request;
    // Restore dense ordinals after reversing, so shape alone cannot catch the substitution.
    const uncertainty = [...request.uncertainty].reverse().map((note, ordinal) => ({ ...note, ordinal }));
    return Promise.resolve(previewFor({ ...request, uncertainty }));
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  const add = draftButton("Add uncertainty item");
  for (let i = 0; i < 3; i++) fireEvent.click(add);
  await choose(user, "Uncertainty kind 1", "Unverified claim");
  draftText("Uncertainty condition 1", "2");
  draftText("Uncertainty summary 1", "First");
  await choose(user, "Uncertainty kind 3", "Conflicting evidence");
  draftText("Uncertainty condition 3", "1");
  draftText("Uncertainty summary 3", "Last");
  const last = screen.getByLabelText("Uncertainty summary 3");
  await user.click(draftButton("Remove uncertainty item 2"));
  expect(add).toHaveFocus();
  expect(screen.getByLabelText("Uncertainty summary 2")).toBe(last);
  expect(screen.getByLabelText("Uncertainty kind 2")).toHaveTextContent("Conflicting evidence");
  expect(invokeMock).not.toHaveBeenCalled();
  await user.click(draftButton("Review completion"));
  expect(invokeMock).toHaveBeenCalledWith("preview_mission_completion", { request: expect.objectContaining({
    uncertainty: [
      { ordinal: 0, kind: "unverified_claim", conditionOrdinal: 1, summary: "First" },
      { ordinal: 1, kind: "conflicting_evidence", conditionOrdinal: 0, summary: "Last" },
    ],
  }) });
  expect(await screen.findByRole("alert")).toHaveTextContent("Check unfinished work and uncertainty");
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  await expectNoWcagViolations(document.body);
});

it("Draft rows retire a pending preview when the last unfinished item is removed", async () => {
  const user = userEvent.setup();
  const pending = held();
  let preview: unknown;
  invokeMock.mockImplementation((_command, args) => {
    preview = previewFor((args as { request: unknown }).request);
    return pending.promise;
  });
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  await fillMinimum(user);
  const add = draftButton("Add unfinished work item");
  await user.click(add);
  await choose(user, "Unfinished work kind 1", "Known defect");
  draftText("Unfinished work summary 1", "Recheck");
  await user.click(draftButton("Review completion"));
  await screen.findByText("Deriving the completion for review");
  await user.click(draftButton("Remove unfinished work item 1"));
  expect(add).toHaveFocus();
  await act(async () => { pending.settle.resolve(preview); });
  expect(screen.queryByLabelText("Unfinished work summary 1")).toBeNull();
  expect(screen.queryByLabelText("Completion review")).toBeNull();
  expect(draftButton("Review completion")).toBeEnabled();
  expect(invokeMock).toHaveBeenCalledTimes(1);
  await expectNoWcagViolations(document.body);
});

it.each([
  ["support to condition 1", 8, "support 8 from condition 1", "support to condition 2"],
  ["unfinished work item", 32, "unfinished work item 32", "uncertainty item"],
  ["uncertainty item", 32, "uncertainty item 32", "unfinished work item"],
] as const)("Draft rows cap %s at %i and release the slot on removal", async (label, limit, last, other) => {
  render(<MissionCompletionCompose mission={mission()} onRecorded={vi.fn()} />);
  const add = draftButton(`Add ${label}`);
  for (let i = 0; i < limit; i++) fireEvent.click(add);
  expect(add).toBeDisabled();
  expect(draftButton(`Add ${other}`)).toBeEnabled();
  fireEvent.click(draftButton(`Remove ${last}`));
  expect(add).toBeEnabled();
  expect(add).toHaveFocus();
  expect(invokeMock).not.toHaveBeenCalled();
  await expectNoWcagViolations(document.body);
}, 20000);

it("Draft rows stay locked through recording, read-back and a closed Mission", async () => {
  const user = userEvent.setup();
  const write = held();
  const read = held();
  const onRecorded = vi.fn();
  invokeMock.mockImplementation((command, args) => {
    if (command === "record_mission_completion") return write.promise;
    if (command === "get_mission_completion_intent") return read.promise;
    return Promise.resolve(previewFor((args as { request: unknown }).request));
  });
  const { rerender } = render(<MissionCompletionCompose mission={mission()} onRecorded={onRecorded} />);
  await fillMinimum(user);
  await user.click(draftButton("Add unfinished work item"));
  await choose(user, "Unfinished work kind 1", "Deferred scope");
  draftText("Unfinished work summary 1", "Next release");
  const locked = () => {
    const actions = screen.getAllByRole("button", { name: /^(Add|Remove) / });
    expect(actions).toHaveLength(5);
    for (const action of actions) expect(action).toBeDisabled();
    expect(screen.getByLabelText("Unfinished work summary 1")).toHaveValue("Next release");
  };
  await user.click(draftButton("Review completion"));
  await user.click(await screen.findByRole("button", { name: "Confirm this record cannot be replaced" }));
  await user.click(draftButton("Record completion"));
  await screen.findByText("Recording the completion");
  locked();
  await act(async () => { write.settle.reject({ code: "mission_completion_unavailable" }); });
  await screen.findByText("Reading back what was recorded");
  locked();
  await act(async () => { read.settle.resolve({ intentSha256: TOKEN }); });
  expect(onRecorded).toHaveBeenCalledTimes(1);
  rerender(<MissionCompletionCompose mission={mission()} onRecorded={onRecorded} closed />);
  locked();
  expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
    "preview_mission_completion", "record_mission_completion", "get_mission_completion_intent",
  ]);
  await expectNoWcagViolations(document.body);
});
