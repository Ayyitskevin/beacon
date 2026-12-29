import { Button, Field, Radio, RadioGroup, makeStyles, shorthands, tokens } from "@fluentui/react-components";
import { type FocusEvent, useId, useLayoutEffect, useRef, useState } from "react";

import type { MissionClosures, VisitSource } from "./ProjectMissions";
import {
  describeLocalAccountError,
  loadMissionLeadEvidence,
  type LeadMember,
  type MissionLeadEvidence as Evidence,
  type MissionView,
} from "./session";

// Fluent draws the radio focus border two pixels outside the label wrapper.
// Arrow navigation can otherwise leave the checked indicator outside the list.
const focusInset = 2;

function showChoice(event: FocusEvent<HTMLSpanElement>) {
  const row = event.currentTarget;
  const list = row.parentElement;
  const oversized = list && row.offsetHeight + 2 * focusInset > list.clientHeight;
  row.scrollIntoView?.({ block: oversized ? "start" : "nearest", inline: "nearest" });
}

const useStyles = makeStyles({
  section: {
    marginTop: tokens.spacingVerticalL,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    paddingTop: tokens.spacingVerticalM,
    overflowWrap: "anywhere",
  },
  heading: { margin: 0, fontSize: tokens.fontSizeBase300 },
  fields: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 18rem), 1fr))",
    gap: tokens.spacingHorizontalM,
    marginTop: tokens.spacingVerticalS,
    marginBottom: tokens.spacingVerticalS,
  },
  choices: {
    minWidth: 0,
    maxHeight: "12rem",
    boxSizing: "border-box",
    overflowY: "auto",
    ...shorthands.padding(`${focusInset}px`),
  },
  choice: {
    maxWidth: "100%",
    minWidth: 0,
    flexShrink: 0,
    overflowWrap: "anywhere",
    scrollMarginBlock: `${focusInset}px`,
  },
  record: {
    userSelect: "text",
    marginTop: tokens.spacingVerticalS,
    backgroundColor: tokens.colorNeutralBackground1,
    ...shorthands.padding(tokens.spacingVerticalS, tokens.spacingHorizontalM),
    "& code": { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
  },
  outcomes: { margin: 0, paddingLeft: tokens.spacingHorizontalXL },
  condition: { whiteSpace: "pre-wrap" },
});

type Inspection =
  | { kind: "loading" }
  | { kind: "failure"; message: string }
  | { kind: "ready"; evidence: Evidence; conditions: readonly string[] };

function matchesKnownCompletion(known: ReturnType<MissionClosures["get"]>, completion: Evidence["completion"]) {
  if (!known) return true;
  if (!completion || known === "conflict") return false;
  return known === "recorded" ||
    (known.completionId === completion.completionId && known.disposition === completion.disposition);
}

export function MissionLeadEvidence({ mission, missions, members, policyRevision, minimumCount, closures, visitSource }: {
  visitSource: VisitSource;
  mission: MissionView;
  missions: MissionView[];
  members: LeadMember[];
  policyRevision: number;
  minimumCount: number;
  closures: MissionClosures;
}) {
  const classes = useStyles();
  const heading = useId();
  const [residentId, setResidentId] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const request = useRef(0);
  const sources = missions.filter((item) =>
    item.workspaceId === mission.workspaceId && item.projectId === mission.projectId && item.id !== mission.id,
  );
  const member = members.find((item) => item.residentId === residentId);
  const source = sources.find((item) => item.id === sourceId);
  const known = source && closures.get(source);

  // The requirements panel unmounts this comparison on refresh, collapse or target closure.
  // Invalidate both legs of a pending read even if the Operator switches back to the same pair.
  useLayoutEffect(() => {
    setInspection(null);
    return () => { request.current++; };
  }, [missions, members, policyRevision, minimumCount, residentId, sourceId]);

  useLayoutEffect(() => {
    if (!known) return;
    request.current++;
    setInspection((previous) => {
      if (previous?.kind === "loading") return null;
      if (previous?.kind !== "ready") return previous;
      if (matchesKnownCompletion(known, previous.evidence.completion)) return previous;
      return { kind: "failure", message: "Beacon could not verify the source Completion." };
    });
  }, [known]);

  async function inspect() {
    if (!member || !source || inspection?.kind === "loading") return;
    const current = ++request.current;
    setInspection({ kind: "loading" });
    try {
      const evidence = await loadMissionLeadEvidence(mission, member, source, policyRevision, minimumCount);
      if (current !== request.current) return;
      const { completion } = evidence;
      if (!matchesKnownCompletion(known, completion)) {
        setInspection({ kind: "failure", message: "Beacon could not verify the source Completion." });
      } else {
        if (completion) closures.record(source, completion);
        // Keep the conditions from the exact admission validated with this response.
        setInspection({ kind: "ready", evidence, conditions: source.successConditions });
      }
    } catch (error) {
      if (current !== request.current) return;
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      const message = code === "not_authenticated" || code === "mission_not_found"
        ? describeLocalAccountError(error)
        : "Beacon could not verify this evidence. Retry or refresh requirements.";
      setInspection({ kind: "failure", message });
    }
  }

  return (
    <div role="group" aria-labelledby={heading} className={classes.section}>
      <h5 className={classes.heading} id={heading}>Compare prior Mission</h5>
      {sources.length === 0 ? (
        <p>
          No other Mission is listed in this Project. A new Workspace needs a prior record to
          inspect. This list cannot establish how much prior experience a Resident has.
        </p>
      ) : (
        <>
          <div className={classes.fields}>
            {/* Native popups can blur WebKitGTK and trigger Beacon's Workspace concealment. */}
            <Field label="Resident to compare">
              <RadioGroup
                className={classes.choices}
                value={residentId}
                onChange={(_, data) => setResidentId(data.value)}
              >
                {members.map((item) => (
                  <Radio
                    key={item.residentId}
                    root={{ className: classes.choice, onFocus: showChoice }}
                    value={item.residentId}
                    label={item.residentId}
                  />
                ))}
              </RadioGroup>
            </Field>
            <Field label="Source Mission">
              <RadioGroup
                className={classes.choices}
                value={sourceId}
                onChange={(_, data) => setSourceId(data.value)}
              >
                {sources.map((item) => (
                  <Radio
                    key={item.id}
                    root={{ className: classes.choice, onFocus: showChoice }}
                    value={item.id}
                    label={<>{item.id} · <bdi>{item.desiredOutcome}</bdi></>}
                  />
                ))}
              </RadioGroup>
            </Field>
          </div>
          <Button
            type="button"
            size="small"
            disabled={!source || !member}
            disabledFocusable={inspection?.kind === "loading"}
            onClick={inspect}
          >
            Inspect evidence
          </Button>
          {inspection?.kind === "loading" && <p role="status">Reading evidence…</p>}
          {inspection?.kind === "failure" && <p role="alert">{inspection.message}</p>}
          {inspection?.kind === "ready" && (
            <EvidenceRecord
              evidence={inspection.evidence}
              conditions={inspection.conditions}
              visitSource={visitSource}
            />
          )}
        </>
      )}
    </div>
  );
}

const outcomeLabels = {
  met: "Met",
  not_met: "Not met",
  not_assessed: "Not assessed",
  assessment_inconclusive: "Assessment inconclusive",
};

function EvidenceRecord({ evidence, conditions, visitSource }: {
  evidence: Evidence;
  conditions: readonly string[];
  visitSource: VisitSource;
}) {
  const retire = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => retire.current?.(), [evidence]);
  const classes = useStyles();
  const { completion, targetAdmissionEvent, admissionConfigurationId, currentConfigurationId } = evidence;
  return (
    <div className={classes.record}>
      <p role="status">
        <strong>{completion ? "Operator attribution" : "No Completion recorded"}</strong>
        {" · "}History remains unavailable. This record cannot establish individual performance.
      </p>
      <p>Target Mission <code>{evidence.target.missionId}</code> · admission Event {targetAdmissionEvent}</p>
      <p>Source Mission <code>{evidence.source.missionId}</code> · admission Event {evidence.sourceAdmissionEvent}</p>
      <Button
        type="button"
        size="small"
        onClick={(event) => {
          retire.current = visitSource(evidence.source.missionId, event.currentTarget);
        }}
      >
        Jump to source Mission
      </Button>
      <p>Selected Resident <code>{evidence.residentId}</code></p>
      <p>Configuration at target admission <code>{admissionConfigurationId}</code></p>
      <p>
        Current configuration <code>{currentConfigurationId}</code>
        {admissionConfigurationId !== currentConfigurationId && " · Configuration changed since target admission"}
      </p>
      {completion && (
        <>
          <p>
            <strong>{completion.disposition === "abandoned" ? "Abandoned" : "Concluded"}</strong>
            {" · "}Recorded {completion.recordedEvent < targetAdmissionEvent ? "before" : "after"} target admission
            {" · "}Event {completion.recordedEvent}
          </p>
          <p>Completion <code>{completion.completionId}</code></p>
          <p>Completion digest <code>{completion.digest}</code></p>
          <p>
            Accountable Resident <code>{completion.accountableResidentId}</code>
            {" · "}{completion.accountableResidentId === evidence.residentId ? "Same Resident" : "Different Resident"}
          </p>
          <p>Configuration at source admission <code>{completion.accountableConfigurationId}</code></p>
          <p>
            {completion.accountableConfigurationId === admissionConfigurationId ? "Matches" : "Differs from"}
            {" "}the configuration at target admission ·{" "}
            {completion.accountableConfigurationId === currentConfigurationId ? "Matches" : "Differs from"}
            {" "}the current configuration
          </p>
          <p>Source condition results in admission order</p>
          <ol className={classes.outcomes} aria-label="Source condition results">
            {completion.outcomes.map((outcome, index) => (
              <li key={index}>
                <bdi className={classes.condition}>{conditions[index]}</bdi>
                {" — "}
                <strong>{outcomeLabels[outcome]}</strong>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}
