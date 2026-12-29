import { Button, makeStyles, shorthands, tokens } from "@fluentui/react-components";
import { useId, useLayoutEffect, useRef, useState } from "react";

import { MissionLeadEvidence } from "./MissionLeadEvidence";
import type { MissionClosures, VisitSource } from "./ProjectMissions";
import {
  describeLocalAccountError,
  loadMissionLeadRequirements,
  type BeaconCapability,
  type LeadComparisonGap,
  type LeadMember,
  type LeadPolicy,
  type MissionLeadState,
  type MissionView,
  type TrackRecordEvidenceKind,
} from "./session";

const useStyles = makeStyles({
  section: { marginTop: tokens.spacingVerticalM, overflowWrap: "anywhere" },
  heading: { fontSize: tokens.fontSizeBase300, margin: 0 },
  panel: {
    marginTop: tokens.spacingVerticalS,
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    backgroundColor: tokens.colorNeutralBackground2,
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    "& p": { marginTop: tokens.spacingVerticalXS, marginBottom: 0 },
  },
  summary: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
  },
  split: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 16rem), 1fr))",
    gap: tokens.spacingHorizontalL,
    marginTop: tokens.spacingVerticalM,
  },
  proof: {
    ...shorthands.padding(tokens.spacingVerticalS, tokens.spacingHorizontalM),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorNeutralForeground1,
  },
  members: { margin: 0, paddingLeft: tokens.spacingHorizontalXL },
  member: {
    marginTop: tokens.spacingVerticalS,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    paddingTop: tokens.spacingVerticalS,
  },
  details: { marginTop: tokens.spacingVerticalXS, color: tokens.colorNeutralForeground2 },
  disclosure: { cursor: "pointer", minHeight: "28px" },
  note: {
    marginTop: tokens.spacingVerticalM,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
  },
  identity: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
});

type Inspection =
  | { kind: "loading" }
  | { kind: "failure"; message: string }
  | { kind: "ready"; state: MissionLeadState };

function inspectionFailure(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (code === "not_authenticated" || code === "mission_not_found") {
    return describeLocalAccountError(error);
  }
  if (code === "mission_unavailable") {
    return "Beacon could not verify Team Lead requirements. Even unrelated Workspace history can exceed the read limits.";
  }
  return "Beacon could not verify Team Lead requirements.";
}

// The parent keys each admission. Collapsing retires both success and failure of the old read.
export function MissionLeadRequirements({ mission, missions, closures, closed, onClosed, visitSource }: {
  visitSource: VisitSource;
  mission: MissionView;
  missions: MissionView[] | null;
  closures: MissionClosures;
  closed: boolean;
  onClosed: (record: Extract<MissionLeadState, { kind: "closed" }>) => void;
}) {
  const classes = useStyles();
  const panel = useId();
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const request = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);

  // Reconcile only committed reads. An unmounted card cannot close its successor.
  // Retire an older open snapshot before paint, keeping the keyboard on the same card.
  useLayoutEffect(() => {
    if (inspection?.kind !== "ready") return;
    if (inspection.state.kind === "closed") {
      onClosed(inspection.state);
    } else if (closed) {
      if (content.current?.contains(document.activeElement)) trigger.current?.focus();
      setInspection(null);
    }
  }, [closed, inspection, onClosed]);

  function read() {
    const current = ++request.current;
    setInspection({ kind: "loading" });
    loadMissionLeadRequirements(mission).then(
      (state) => {
        if (current !== request.current) return;
        if (closed && state.kind !== "closed") {
          setInspection({ kind: "failure", message: "Beacon could not verify Team Lead requirements." });
        } else setInspection({ kind: "ready", state });
      },
      (error: unknown) => {
        if (current === request.current) {
          setInspection({ kind: "failure", message: inspectionFailure(error) });
        }
      },
    );
  }

  function toggle() {
    if (inspection === null) return read();
    request.current++;
    setInspection(null);
  }

  return (
    <div className={classes.section}>
      <h4 className={classes.heading}>
        <Button ref={trigger} size="small" aria-controls={panel} aria-expanded={inspection !== null} onClick={toggle}>
          <span aria-hidden="true">{inspection ? "▾" : "▸"}</span>
          Team Lead requirements
        </Button>
      </h4>
      <div
        ref={content}
        id={panel}
        hidden={!inspection}
        className={classes.panel}
        role="group"
        aria-label="Team Lead requirements snapshot"
      >
        {inspection && (
          <div className={classes.summary}>
            <span>Read only · Refresh for a new snapshot</span>
            <Button size="small" onClick={read} disabledFocusable={inspection.kind === "loading"}>
              {inspection.kind === "failure" ? "Retry requirements" : "Refresh requirements"}
            </Button>
          </div>
        )}
        {inspection?.kind === "loading" && <p role="status">Reading Team Lead requirements…</p>}
        {inspection?.kind === "failure" && <p role="alert">{inspection.message}</p>}
        {inspection?.kind === "ready" && (
          <LeadFacts
            state={inspection.state}
            mission={mission}
            missions={missions}
            closures={closures}
            visitSource={visitSource}
          />
        )}
      </div>
    </div>
  );
}

const capabilityLabel: Record<BeaconCapability, string> = {
  "work.create_mission": "Create Missions",
  "work.form_team": "Form Teams",
  "work.coordinate_mission": "Coordinate Missions",
  "work.assign_work": "Assign Work",
  "artifact.produce": "Produce Artifacts",
  "artifact.evaluate": "Evaluate Artifacts",
  "evidence.develop": "Develop Evidence",
};
const historyLabel: Record<TrackRecordEvidenceKind, string> = {
  mission_outcome: "Mission outcomes",
  evaluation: "Evaluations",
  policy_compliance: "Policy compliance",
  spend: "Spend records",
  receipt: "Receipts",
};
const gapLabel: Record<LeadComparisonGap, string> = {
  admission_charter_changed: "Admission Charter changed",
  policy_unpublished: "Policy unpublished",
  policy_charter_changed: "Policy cites an earlier Charter",
  configuration_changed: "configuration changed",
  configuration_cleared: "configuration cleared",
};

function LeadFacts({ state, mission, missions, closures, visitSource }: {
  visitSource: VisitSource;
  state: MissionLeadState;
  mission: MissionView;
  missions: MissionView[] | null;
  closures: MissionClosures;
}) {
  const classes = useStyles();
  if (state.kind === "closed") {
    return (
      <p role="status">
        Mission closed · {state.disposition === "concluded" ? "Concluded" : "Abandoned"} · Completion{" "}
        <span className={classes.identity}>{state.completionId}</span>
      </p>
    );
  }
  const { policy } = state;
  const outcome = policy.kind === "aligned"
    ? policy.history.find((item) => item.evidenceKind === "mission_outcome")?.requirement
    : undefined;
  return (
    <>
      <p role="status">No completion recorded at this read. Selection remains unevaluated.</p>
      <p>
        Current Charter revision {state.currentCharterRevision} ·{" "}
        {state.admittedCharterCurrent ? "Matches admission" : `Mission admitted under revision ${mission.charterRevision}`}
        {" · "}No spending permitted
      </p>
      <PolicyFacts policy={policy} />
      {missions && policy.kind === "aligned" && outcome?.kind === "history_unavailable" && (
        <MissionLeadEvidence
          visitSource={visitSource}
          mission={mission}
          missions={missions}
          closures={closures}
          members={state.members}
          policyRevision={policy.revision}
          minimumCount={outcome.minimumCount}
        />
      )}
      <h5 className={classes.note}>Residents in admission order</h5>
      <ol aria-label="Residents in admission order" className={classes.members}>
        {state.members.map((member) => (
          <li key={member.residentId} className={classes.member}>
            <MemberFacts member={member} policy={policy} />
          </li>
        ))}
      </ol>
      <div className={classes.note}>
        Activation records cannot confirm a running model. Availability, conflicts, independence,
        prior work, funding and a separate final reviewer remain unverified. This read grants no authority.
      </div>
    </>
  );
}

function PolicyFacts({ policy }: { policy: LeadPolicy }) {
  const classes = useStyles();
  if (policy.kind !== "aligned") {
    return (
      <>
        {policy.kind === "unpublished" ? (
          <p>No Policy published.</p>
        ) : (
          <p>
            Policy revision {policy.revision} cites Charter revision {policy.charterRevision}.
            {policy.appliesToCurrentCharter
              ? " It matches the current Charter only."
              : " It no longer matches the current Charter."}
          </p>
        )}
        <p>Capability requirements and Track Record thresholds are unknown for this Mission.</p>
      </>
    );
  }
  return (
    <div className={classes.split}>
      <div>
        <h5 className={classes.heading}>
          Policy revision {policy.revision} · Charter revision {policy.charterRevision}
        </h5>
        <p>Required capabilities · {policy.requiredCapabilities.map((c) => capabilityLabel[c]).join(", ")}</p>
        <p>
          The rule requires current Team eligibility and no declared conflict.
          The Operator resolves ambiguity.
        </p>
      </div>
      <div>
        <h5 className={classes.heading}>Track Record requirements</h5>
        {policy.history.map(({ evidenceKind, requirement }) => (
          <p key={evidenceKind}>
            {historyLabel[evidenceKind]} ·{" "}
            {requirement.kind === "no_threshold"
              ? "no threshold"
              : `minimum ${requirement.minimumCount} · history unavailable`}
          </p>
        ))}
      </div>
    </div>
  );
}

function MemberFacts({ member, policy }: { member: LeadMember; policy: LeadPolicy }) {
  const classes = useStyles();
  const { binding, capabilities } = member;
  return (
    <>
      <strong>Resident <span className={classes.identity}>{member.residentId}</span></strong>
      {" · "}{member.lifecycle}
      <p>
        {member.configurationChanged ? "Configuration changed" : "Same configuration as admission"}
        {" · "}
        {binding.kind === "cleared"
          ? "Cleared · no binding"
          : `Configured · activation ${binding.superseded ? "superseded" : "current"} · latest state ${binding.latestState}`}
      </p>
      <p>
        {capabilities.kind === "unavailable"
          ? `Comparison unavailable · ${capabilities.values.map((g) => gapLabel[g]).join(", ")}`
          : capabilities.values.length === 0
            ? "No required capabilities missing."
            : `Missing · ${capabilities.values.map((c) => capabilityLabel[c]).join(", ")}`}
      </p>
      <details className={classes.details}>
        <summary className={classes.disclosure} aria-label={`What still needs proof? Resident ${member.residentId}`}>
          What still needs proof?
        </summary>
        <ProofGaps member={member} policy={policy} />
      </details>
      <details className={classes.details}>
        <summary className={classes.disclosure}>
          {binding.kind === "configured" ? "Configuration and activation IDs" : "Configuration IDs"}
        </summary>
        <p>At admission · <span className={classes.identity}>{member.admissionConfigurationId}</span></p>
        <p>Current · <span className={classes.identity}>{member.currentConfigurationId}</span></p>
        {binding.kind === "configured" && (
          <>
            <p>Bound activation · <span className={classes.identity}>{binding.activationId}</span></p>
            <p>Latest activation · <span className={classes.identity}>{binding.latestActivationId}</span></p>
          </>
        )}
      </details>
    </>
  );
}

const proofNeeded: Record<TrackRecordEvidenceKind, string> = {
  mission_outcome: "A Completion names who was accountable. Even if every condition was met, it cannot prove who did the work.",
  evaluation: "Look for an Evaluation this Resident performed. Being the subject of an Evaluation is a different role.",
  policy_compliance: "Look for a verified action by this Resident under the applicable Policy. Publishing a rule proves no action.",
  spend: "A spending limit sets a boundary. It cannot establish actual use by this Resident.",
  receipt: "Link the Receipt to this Resident’s work. A Team or Mission match alone is insufficient.",
};

function ProofGaps({ member, policy }: { member: LeadMember; policy: LeadPolicy }) {
  const classes = useStyles();
  const { binding, capabilities } = member;
  return (
    <div className={classes.proof}>
      <strong>Current requirements</strong>
      {member.lifecycle !== "active" && <p>This Resident is {member.lifecycle}.</p>}
      {binding.kind === "cleared" ? (
        <p>The current configuration has no activation binding.</p>
      ) : (
        <>
          {binding.superseded && <p>The bound activation was superseded.</p>}
          {binding.latestState === "inactive" && <p>The latest activation is inactive.</p>}
        </>
      )}
      <p>
        {capabilities.kind === "unavailable"
          ? "The current records do not support a capability comparison. See the reasons above."
          : capabilities.values.length
            ? `Capability gap · ${capabilities.values.map((c) => capabilityLabel[c]).join(", ")}`
            : "The configuration covers the required capabilities. This alone cannot establish readiness."}
      </p>
      {policy.kind === "aligned" ? (
        <>
          <p><strong>Evidence required by Policy {policy.revision}</strong></p>
          {policy.history.map(({ evidenceKind, requirement }) =>
            requirement.kind === "history_unavailable" && (
              <div key={evidenceKind}>
                <p>{historyLabel[evidenceKind]} · minimum {requirement.minimumCount} · verified total unknown</p>
                <p>{proofNeeded[evidenceKind]}</p>
              </div>
            ),
          )}
        </>
      ) : (
        <p>{policy.kind === "unpublished" ? "No published Policy" : "No matching Policy"} · evidence requirements unknown.</p>
      )}
      <p>Availability, conflicts and independence still need separate checks.</p>
    </div>
  );
}
