import { Button, makeStyles, tokens } from "@fluentui/react-components";
import { type Ref, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import type { CompletionObservation } from "./ProjectMissions";
import { MissionCompletionCompose } from "./MissionCompletionCompose";

import {
  type CompletionView,
  type MissionView,
  describeLocalAccountError,
  loadMissionCompletion,
} from "./session";

const useStyles = makeStyles({
  section: { marginTop: tokens.spacingVerticalL },
  heading: {
    fontSize: tokens.fontSizeBase300,
    marginTop: 0,
    marginBottom: tokens.spacingVerticalXS,
  },
  body: { fontSize: tokens.fontSizeBase200, marginTop: 0, marginBottom: tokens.spacingVerticalXS },
  list: { marginTop: 0, marginBottom: tokens.spacingVerticalS, paddingLeft: tokens.spacingHorizontalL },
  outcome: { fontWeight: tokens.fontWeightSemibold },
  identity: { overflowWrap: "anywhere" },
});

/** This read's own closed refusal gets its fixed sentence; everything else keeps the meaning it
 *  already had. A session or authentication refusal relabelled as a completion problem would be a
 *  false explanation, so only the one C3 code is intercepted. */
function describeCompletionError(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && !Array.isArray(error)
      ? (error as Record<string, unknown>).code
      : undefined;
  if (code === "mission_completion_unavailable") {
    return "The Mission completion could not be verified.";
  }
  return describeLocalAccountError(error);
}

const OUTCOME_LABEL: Record<CompletionView["conditionResults"][number]["outcome"], string> = {
  met: "Met",
  not_met: "Not met",
  not_assessed: "Not assessed",
  assessment_inconclusive: "Assessment inconclusive",
};

/** Neutral by construction. `MissionCompletion` reports what a completion RECORDED and derives no
 *  verdict from it: neither disposition means success (`mission_completion.rs:189-197`), and a
 *  Mission with no completion has not failed -- nobody recorded one. */
const DISPOSITION_LABEL: Record<CompletionView["disposition"], string> = {
  concluded: "Concluded",
  abandoned: "Abandoned",
};

/// The verified completion of ONE Mission, read only.
///
/// Publication is a separate fact: a completion can exist with no published Outcome, and this
/// section says nothing about whether one could be prepared. Support counts are counts of CITED
/// references -- this reader opens none of them, so nothing here is described as verified.
export function MissionCompletion({
  mission,
  sectionRef,
  closed = false,
  observation,
  onClosed,
}: {
  mission: MissionView;
  sectionRef?: Ref<HTMLElement>;
  closed?: boolean;
  observation?: CompletionObservation;
  onClosed?: (record?: CompletionView) => void;
}) {
  const classes = useStyles();
  // `undefined` is "not answered yet". `null` is the owner's answer that nothing was recorded --
  // a different fact, and never produced by a failure.
  const [completion, setCompletion] = useState<CompletionView | null | undefined>(undefined);
  const [failure, setFailure] = useState("");
  // Bumped by the operator's explicit Retry and nothing else: no timer, no poll, no automatic loop.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setCompletion(undefined);
    setFailure("");
    loadMissionCompletion(mission.id).then(
      (loaded) => {
        // The same lifetime guard on BOTH legs. A response for a Mission the operator has left
        // cannot replace the current one's value, plant a failure over it, or release its pending
        // state.
        if (!active) return;
        setCompletion(loaded);
      },
      (error: unknown) => {
        if (!active) return;
        setFailure(describeCompletionError(error));
      },
    );
    return () => {
      active = false;
    };
  }, [mission.id, attempt]);

  // An explicit recheck must not reset the first read. Doing so would unmount the
  // composer and discard a draft or the read-back of an earlier submission.
  const [refresh, setRefresh] = useState<Inspection | { kind: "empty" } | null>(null);
  const request = useRef(0);
  useLayoutEffect(() => {
    setRefresh(null);
  }, [mission.id, attempt]);
  useLayoutEffect(() => () => {
    request.current++;
  }, [mission.id, attempt, closed, observation]);

  function refreshCompletion() {
    if (closed || observation || completion !== null || refresh?.kind === "loading") return;
    const current = ++request.current;
    setRefresh({ kind: "loading" });
    loadMissionCompletion(mission.id).then(
      (record) => {
        if (current !== request.current) return;
        if (!record) {
          setRefresh({ kind: "empty" });
        } else if (!matchesAdmission(mission, record)) {
          setRefresh({ kind: "failure", message: "The Mission completion could not be verified." });
        } else {
          setRefresh({ kind: "ready", completion: record });
          onClosed?.(record);
        }
      },
      (error: unknown) => {
        if (current === request.current) {
          setRefresh({ kind: "failure", message: describeCompletionError(error) });
        }
      },
    );
  }

  const pairable = completion == null || matchesAdmission(mission, completion);
  const refreshed = refresh?.kind === "ready" ? refresh.completion : null;
  const known = completion ?? refreshed;
  const expected = typeof observation === "object" ? observation : undefined;
  const conflict = observation === "conflict" ||
    (expected && known && !matchesClosure(known, expected));

  // A refused or incomplete assessment cannot establish closure for another read.
  useLayoutEffect(() => {
    if (pairable && completion?.missionId === mission.id) onClosed?.(completion);
  }, [completion, mission.id, onClosed, pairable]);

  return (
    <section ref={sectionRef} tabIndex={-1} className={classes.section} aria-label="Mission completion">
      <h4 className={classes.heading}>Completion</h4>
      {conflict && <p role="alert">The recorded Completion does not match the observed closure.</p>}
      {conflict && completion !== null ? null : failure !== "" || !pairable ? (
        <>
          <p role="alert" className={classes.body}>
            {failure !== "" ? failure : "The Mission completion could not be verified."}
          </p>
          <Button size="small" onClick={() => setAttempt((current) => current + 1)}>
            Retry Mission completion
          </Button>
        </>
      ) : completion === undefined ? (
        <p role="status" className={classes.body}>
          Loading the Mission completion
        </p>
      ) : completion === null ? (
        <>
          {refreshed && !conflict ? (
            <RefreshedCompletion mission={mission} record={refreshed} />
          ) : closed ? (
            <p className={classes.body}>A completion has since been recorded for this Mission.</p>
          ) : refresh?.kind === "failure" ? (
            <p role="alert" className={classes.body}>{refresh.message}</p>
          ) : refresh?.kind === "loading" ? (
            <p role="status" className={classes.body}>Checking for a recorded Completion…</p>
          ) : refresh?.kind === "empty" ? (
            <p role="status" className={classes.body}>Still no completion recorded for this Mission.</p>
          ) : (
            <p className={classes.body}>No completion recorded for this Mission.</p>
          )}
          {closed && observation && observation !== "conflict" && !refreshed && (
            <RecordedCompletion
              key={mission.id}
              mission={mission}
              expected={expected}
            />
          )}
          {/* Offered only after a SUCCESSFUL null read. An unavailable read never enables it: not
              knowing whether a completion exists is not the same as knowing none does. */}
          <MissionCompletionCompose
            mission={mission}
            closed={closed}
            onRefresh={onClosed ? refreshCompletion : undefined}
            refreshState={refresh?.kind}
            onClosed={onClosed}
            onRecorded={() => {
              onClosed?.();
              setAttempt((current) => current + 1);
            }}
          />
        </>
      ) : (
        <CompletionReport completion={completion} mission={mission} />
      )}
    </section>
  );
}

function matchesAdmission(mission: MissionView, completion: CompletionView) {
  // Both IDs must belong to the same historical roster entry.
  if (completion.missionId !== mission.id || !mission.members.some((member) =>
    member.residentId === completion.accountableResidentId &&
    member.admissionConfigurationId === completion.accountableResidentConfigurationId,
  )) return false;


  // The EXACT set, not "each one is in range". Uniqueness plus in-range still admits a completion
  // that simply omits a declared condition, and rendering the rest would show a partial assessment
  // as if it were whole -- the omission C3 requires to be unavailable. Every declared ordinal must
  // appear exactly once, and no others.
  return completion.conditionResults.length === mission.successConditions.length &&
    mission.successConditions.every((_condition, ordinal) =>
      completion.conditionResults.some((result) => result.ordinal === ordinal),
    );
}

type ExpectedClosure = Extract<CompletionObservation, { completionId: string }>;

function matchesClosure(record: CompletionView, expected: ExpectedClosure) {
  return record.completionId === expected.completionId && record.disposition === expected.disposition;
}

type Inspection =
  | { kind: "loading" }
  | { kind: "failure"; message: string }
  | { kind: "ready"; completion: CompletionView };

const UNVERIFIED: Inspection = { kind: "failure", message: "The recorded Completion could not be verified." };

// This query has its own lifetime. Retrying the original read would unmount
// the draft and discard any pending recovery of a submitted intent.
function RecordedCompletion({ mission, expected }: {
  mission: MissionView;
  // Absent when a refusal reported the closure but not which Completion caused it.
  expected?: ExpectedClosure;
}) {
  const panel = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const [loaded, setInspection] = useState<Inspection | null>(null);
  // An identity can be observed after this read, so every render compares them.
  const inspection: Inspection | null =
    loaded?.kind === "ready" && expected && !matchesClosure(loaded.completion, expected) ? UNVERIFIED : loaded;

  function read() {
    const current = ++request.current;
    setInspection({ kind: "loading" });
    loadMissionCompletion(mission.id).then(
      (record) => {
        if (current !== request.current) return;
        if (!record || !matchesAdmission(mission, record)) {
          setInspection(UNVERIFIED);
          return;
        }
        setInspection({ kind: "ready", completion: record });
      },
      (error: unknown) => {
        if (current === request.current) {
          setInspection({ kind: "failure", message: describeCompletionError(error) });
        }
      },
    );
  }

  function retry() {
    // The retry button disappears as soon as the next read starts.
    trigger.current?.focus();
    read();
  }

  function toggle() {
    if (inspection === null) return read();
    request.current++;
    setInspection(null);
  }

  return (
    <>
      <Button ref={trigger} size="small" aria-expanded={inspection !== null} aria-controls={panel} onClick={toggle}>
        {inspection === null ? "Inspect recorded Completion" : "Hide recorded Completion"}
      </Button>
      <div id={panel} hidden={inspection === null}>
        {inspection?.kind === "loading" && <p role="status">Reading recorded Completion…</p>}
        {inspection?.kind === "failure" && (
          <>
            <p role="alert">{inspection.message}</p>
            <Button size="small" onClick={retry}>Retry recorded Completion</Button>
          </>
        )}
        {inspection?.kind === "ready" && (
          <RefreshedCompletion mission={mission} record={inspection.completion} />
        )}
      </div>
    </>
  );
}

function RefreshedCompletion({ mission, record }: { mission: MissionView; record: CompletionView }) {
  const classes = useStyles();
  return (
    <>
      <p role="status" className={classes.body}>
        Recorded Completion <span className={classes.identity}>{record.completionId}</span>
        {" · "}Impact and publication were not refreshed.
      </p>
      <CompletionReport completion={record} mission={mission} />
    </>
  );
}

function CompletionReport({ completion, mission }: {
  completion: CompletionView;
  mission: MissionView;
}) {
  const classes = useStyles();
  const results = [...completion.conditionResults].sort((a, b) => a.ordinal - b.ordinal);
  return (
    <>
      <p className={classes.body}>
        <span className={classes.outcome}>{DISPOSITION_LABEL[completion.disposition]}</span>
        {" · Operator disposition · accountable Resident "}
        {completion.accountableResidentId}
      </p>
      <ol className={classes.list} aria-label="Recorded condition results">
        {results.map((result) => (
          <li key={result.ordinal} className={classes.body}>
            {mission.successConditions[result.ordinal]}
            {" — "}
            <span className={classes.outcome}>{OUTCOME_LABEL[result.outcome]}</span>
            {" · "}
            {result.supportCount} cited support{result.supportCount === 1 ? "" : "s"}
            {result.note !== null && ` · ${result.note}`}
          </li>
        ))}
      </ol>
      <p className={classes.body}>
        {completion.deliveredArtifactCount} delivered Artifact
        {completion.deliveredArtifactCount === 1 ? "" : "s"} recorded ·{" "}
        {completion.unfinishedWorkCount} unfinished item
        {completion.unfinishedWorkCount === 1 ? "" : "s"} recorded
      </p>
    </>
  );
}
