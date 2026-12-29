import {
  Button,
  Field,
  Input,
  Textarea,
  makeStyles,
  shorthands,
  tokens,
} from "@fluentui/react-components";
import { type FormEvent, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { MissionCharterComparison, verifiedCharters } from "./MissionCharterComparison";
import { MissionClassification } from "./MissionClassification";
import { MissionCompletion } from "./MissionCompletion";
import { MissionLeadRequirements } from "./MissionLeadRequirements";
import { MissionOutcomes } from "./MissionOutcomes";
import { normalizeForFind } from "./normalizeForFind";
import type { AddressableObjectLink } from "./objectLinks";
import type { CompletionView, MissionDraft, MissionView, ProjectCharter, ProjectView, TeamView } from "./session";
import { CharterDraftNotice } from "./CharterDraftNotice";
import type { Draft } from "./useProjectEditor";

const useStyles = makeStyles({
  section: {
    marginTop: tokens.spacingVerticalXXL,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    paddingTop: tokens.spacingVerticalL,
  },
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "start",
    columnGap: tokens.spacingHorizontalL,
    rowGap: tokens.spacingVerticalM,
    flexWrap: "wrap",
  },
  heading: { fontSize: tokens.fontSizeBase400, marginTop: 0, marginBottom: tokens.spacingVerticalS },
  body: { color: tokens.colorNeutralForeground2, maxWidth: "62ch" },
  warning: { color: tokens.colorPaletteDarkOrangeForeground1 },
  list: { display: "grid", rowGap: tokens.spacingVerticalM, marginTop: tokens.spacingVerticalL },
  mission: {
    // The same grid-item rule one level down: each Mission card is an item of `list`, which is
    // itself `display: grid` with an implicit `auto` track. Without this the card's min-content
    // re-establishes the width inside a section that has just been allowed to shrink.
    minWidth: 0,
    // Keep the focus ring inside the card when a jump scrolls it flush with the viewport.
    ":focus": {
      outlineStyle: "solid",
      outlineWidth: tokens.strokeWidthThick,
      outlineColor: tokens.colorStrokeFocus2,
      outlineOffset: "-3px",
      "@media (forced-colors: active)": { outlineColor: "Highlight" },
    },
    ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
  },
  missionHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "start",
    columnGap: tokens.spacingHorizontalM,
  },
  outcome: { margin: 0, fontWeight: tokens.fontWeightSemibold },
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    textTransform: "uppercase",
    letterSpacing: "0.08em",
  },
  briefHeading: {
    fontSize: tokens.fontSizeBase300,
    marginTop: tokens.spacingVerticalM,
    marginBottom: tokens.spacingVerticalXS,
  },
  briefList: { marginTop: 0, marginBottom: 0, paddingLeft: tokens.spacingHorizontalXXL },
  details: { marginTop: tokens.spacingVerticalM, color: tokens.colorNeutralForeground2 },
  identity: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
  form: {
    display: "grid",
    rowGap: tokens.spacingVerticalM,
    maxWidth: "680px",
    marginTop: tokens.spacingVerticalL,
  },
  teamOptions: {
    minWidth: 0,
    margin: 0,
    ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke1),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    ...shorthands.padding(tokens.spacingVerticalXS, tokens.spacingHorizontalM),
  },
  // Keep the rest of the brief within reach even at the Project's Team limit.
  teamList: { maxHeight: "min(40vh, 16rem)", overflowY: "auto" },
  roster: {
    minWidth: 0,
    overflowWrap: "anywhere",
    userSelect: "text",
    backgroundColor: tokens.colorNeutralBackground1,
    ...shorthands.borderLeft("3px", "solid", tokens.colorBrandStroke1),
    ...shorthands.padding(tokens.spacingVerticalS, tokens.spacingHorizontalM),
  },
  rosterNote: { margin: 0, color: tokens.colorNeutralForeground2 },
  rosterMember: { marginTop: tokens.spacingVerticalS },
  chooser: {
    cursor: "pointer",
    fontWeight: tokens.fontWeightSemibold,
    minHeight: "32px",
  },
  choiceText: { whiteSpace: "pre-wrap" },
  teamChoice: {
    display: "flex",
    alignItems: "baseline",
    columnGap: tokens.spacingHorizontalS,
    minHeight: "32px",
    ...shorthands.padding(tokens.spacingVerticalXS, tokens.spacingHorizontalXS),
    overflowWrap: "anywhere",
    ":focus-within": {
      outlineStyle: "solid",
      outlineWidth: tokens.strokeWidthThick,
      outlineColor: tokens.colorStrokeFocus2,
      outlineOffset: "-2px",
      "@media (forced-colors: active)": { outlineColor: "Highlight" },
    },
  },
  actions: { display: "flex", columnGap: tokens.spacingHorizontalS },
  jump: { justifyContent: "start", textAlign: "left", overflowWrap: "anywhere" },
});

function admissionKey(mission: MissionView) {
  return `${mission.workspaceId}/${mission.projectId}/${mission.id}`;
}

type Closure = Pick<CompletionView, "completionId" | "disposition">;
export type CompletionObservation = Closure | "recorded" | "conflict";

export type MissionClosures = {
  get: (mission: MissionView) => CompletionObservation | undefined;
  record: (mission: MissionView, completion?: Closure) => void;
};

// A refusal can establish closure before a verified read supplies an identity.
// Contradictions retire comparisons, never reopen a draft or overwrite evidence.
function useMissionClosures(): MissionClosures {
  const [observations, setObservations] = useState<ReadonlyMap<string, CompletionObservation>>(() => new Map());
  const record = useCallback((mission: MissionView, completion?: Closure) => {
    const key = admissionKey(mission);
    setObservations((current) => {
      const previous = current.get(key);
      if (previous === "conflict" || (previous && !completion)) return current;
      let next: CompletionObservation = "recorded";
      if (completion) {
        const { completionId, disposition } = completion;
        if (previous && previous !== "recorded") {
          if (previous.completionId === completionId && previous.disposition === disposition) return current;
          next = "conflict";
        } else {
          next = { completionId, disposition };
        }
      }
      return new Map(current).set(key, next);
    });
  }, []);
  return { get: (mission) => observations.get(admissionKey(mission)), record };
}

// A comparison owns its return until the record disappears or another visit replaces it.
type Visit = { sourceId: string; origin: HTMLButtonElement };
export type VisitSource = (sourceId: string, origin: HTMLButtonElement) => () => void;

function focusMission(card: HTMLElement | null) {
  if (!card) return false;
  card.focus({ preventScroll: true });
  card.scrollIntoView?.({ block: "start" });
  return true;
}

export function ProjectMissions({
  policyRevision,
  teamFormOpen = false,
  project,
  charterHistory = null,
  teams,
  missions,
  readFailure,
  onRetryRead,
  linkedMissionId,
  draft,
  busy,
  onOpenComposer,
  onCancel,
  onSubmit,
  onCopyObjectLink,
}: {
  policyRevision?: number;
  teamFormOpen?: boolean;
  charterHistory?: ProjectCharter[] | null;
  project: ProjectView;
  teams: TeamView[] | null;
  /** The Teams+Missions read's own failure, already projected by the owner. Empty means no
   *  failure. This panel never interpolates a raw rejection, a path or any user data. */
  readFailure: string;
  /** Ask the owner to re-run that one bundled read. Runs no Command. */
  onRetryRead: () => void;
  missions: MissionView[] | null;
  linkedMissionId: string | null;
  draft: Draft<"mission"> | null;
  busy: boolean;
  onOpenComposer: () => void;
  onCancel: () => void;
  onSubmit: (draft: MissionDraft) => void;
  onCopyObjectLink: (link: AddressableObjectLink) => void;
}) {
  const classes = useStyles();
  const closures = useMissionClosures();
  const charters = useMemo(
    () => verifiedCharters(charterHistory, project.charter),
    [charterHistory, project.charter],
  );
  const [visit, setVisit] = useState<Visit | null>(null);
  const returnButton = useRef<HTMLButtonElement | null>(null);
  // A late Completion can retire a visit while the Operator is still on its return button.
  const trackReturn = useCallback((node: HTMLButtonElement | null) => {
    const previous = returnButton.current;
    if (!node && previous && previous === document.activeElement) {
      focusMission(previous.closest("article"));
    }
    returnButton.current = node;
  }, []);
  const visitSource = useCallback<VisitSource>((sourceId, origin) => {
    const next = { sourceId, origin };
    if (focusMission(document.getElementById(`mission-${sourceId}`))) setVisit(next);
    return () => setVisit((current) => current === next ? null : current);
  }, []);
  const eligibleTeams = useMemo(
    () => (teams ?? []).filter((team) => team.members.every((member) => member.eligibleNow)),
    [teams],
  );
  // The draft and a failed refresh each replace the list, but neither invalidates
  // the saved Mission already selected by a link in this Project.
  const showList = !draft && !readFailure;
  const cards = showList ? missions : missions?.filter((mission) => mission.id === linkedMissionId);

  return (
    <section className={classes.section} aria-labelledby="project-missions-heading">
      <div className={classes.header}>
        <div>
          <h3 id="project-missions-heading" className={classes.heading}>
            Missions
          </h3>
          <p className={classes.body}>
            Finite outcomes owned by one Team. Team Lead selection waits for Policy and Track
            Record evidence.
          </p>
        </div>
        {!draft && (
          <Button
            onClick={onOpenComposer}
            disabled={busy || teams === null || eligibleTeams.length === 0}
          >
            Admit Mission
          </Button>
        )}
      </div>
      {/* A refresh withholds Teams but keeps the last Missions. Only a current
          pair establishes that this Project has no Missions. */}
      {teams === null && missions !== null && !readFailure && (
        <p role="status">
          {missions.length === 0
            ? "Checking Missions and Team eligibility."
            : "Checking Team eligibility for Mission admission."}
        </p>
      )}
      {teams !== null && teams.length > 0 && eligibleTeams.length === 0 && (
        <p className={classes.warning}>
          No Team is currently eligible.
          {!teamFormOpen && " Choose Inspect Team to see which members are ineligible and why."}
        </p>
      )}
      {draft ? (
        <MissionComposer
          draft={draft}
          project={project}
          teams={eligibleTeams}
          checking={teams === null && !readFailure}
          readFailed={!!readFailure}
          onRecheck={onRetryRead}
          busy={busy}
          onCancel={onCancel}
          onSubmit={onSubmit}
        />
      ) : readFailure ? (
        // A failed read is not an empty Project and not a read still running. Both of those
        // sentences would be false, and one of them was what this panel used to say for ever.
        <>
          <p role="alert">{readFailure}</p>
          <Button size="small" onClick={onRetryRead}>
            Retry Teams and Missions
          </Button>
        </>
      ) : missions === null ? (
        <p role="status">Loading Missions</p>
      ) : missions.length === 0 && teams !== null ? (
        <p className={classes.body}>No Missions have been admitted for this Project.</p>
      ) : null}
      {cards && cards.length > 0 && (
        <div className={classes.list} aria-label="Project Missions">
          {showList && <MissionFinder key={project.id} missions={cards} />}
          {cards.map((mission) => (
            <article
              id={`mission-${mission.id}`}
              tabIndex={-1}
              className={classes.mission}
              key={mission.id}
              aria-label={`${mission.desiredOutcome}, Mission ${mission.id}`}
              aria-current={linkedMissionId === mission.id ? "true" : undefined}
            >
              {visit?.sourceId === mission.id && (
                <Button
                  ref={trackReturn}
                  size="small"
                  type="button"
                  onClick={() => {
                    setVisit(null);
                    visit.origin.focus({ preventScroll: true });
                    visit.origin.scrollIntoView?.({ block: "center" });
                  }}
                >
                  Return to comparison
                </Button>
              )}
              <div className={classes.missionHeader}>
                <p className={classes.outcome}>{mission.desiredOutcome}</p>
                <Button
                  size="small"
                  appearance="subtle"
                  disabled={busy}
                  onClick={() =>
                    onCopyObjectLink({
                      kind: "mission",
                      workspaceId: mission.workspaceId,
                      projectId: mission.projectId,
                      missionId: mission.id,
                    })
                  }
                >
                  Copy Mission link
                </Button>
              </div>
              <p className={classes.meta}>
                Operator admitted · Charter revision {mission.charterRevision} · Mission {mission.id}
              </p>
              {mission.charterRevision !== project.charter.revision && (
                <MissionCharterComparison
                  key={`${admissionKey(mission)}/${mission.charterRevision}/${mission.admittedAtMs}`}
                  history={mission.projectId === project.id && mission.workspaceId === project.workspaceId
                    ? charters : null}
                  revision={mission.charterRevision}
                />
              )}
              <p className={classes.body}>
                {mission.successConditions.length}{" "}
                {mission.successConditions.length === 1 ? "success condition" : "success conditions"}
                {" · "}{mission.members.length} {mission.members.length === 1 ? "member" : "members"}
              </p>
              {mission.desiredOutcome.includes("\n") && (
                <p className={classes.warning}>
                  Outcome document unavailable. Desired outcome contains a line break.
                  Both appendix settings require a single-line Mission title.
                </p>
              )}
              <MissionBrief mission={mission} teams={teams} />
              <MissionClassification mission={mission} />
              <MissionClosure
                key={admissionKey(mission)}
                mission={mission}
                missions={showList && teams && mission.charterRevision === project.charter.revision ? missions : null}
                closures={closures}
                visitSource={visitSource}
                ruleKey={`${project.charter.revision}/${policyRevision ?? "unpublished"}`}
              />
              <MissionOutcomes missionId={mission.id} completion={closures.get(mission)} />
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

// Preserve the editor across a Policy change. Only the requirements snapshot
// depends on that publication. A comparison on another card can also close us.
function MissionClosure({ mission, missions, closures, ruleKey, visitSource }: {
  visitSource: VisitSource;
  mission: MissionView;
  missions: MissionView[] | null;
  closures: MissionClosures;
  ruleKey: string;
}) {
  const observation = closures.get(mission);
  const known = observation !== undefined;
  const [closed, setClosed] = useState(known);
  const completion = useRef<HTMLElement>(null);
  const { record } = closures;
  const onClosed = useCallback((observed?: Closure) => {
    record(mission, observed);
  }, [mission, record]);
  useLayoutEffect(() => {
    if (!known || closed) return;
    if (completion.current?.contains(document.activeElement)) completion.current.focus();
    setClosed(true);
  }, [closed, known]);
  return (
    <>
      <MissionLeadRequirements
        key={ruleKey}
        visitSource={visitSource}
        mission={mission}
        missions={missions}
        closures={closures}
        closed={closed}
        onClosed={onClosed}
      />
      <MissionCompletion
        mission={mission}
        sectionRef={completion}
        closed={closed}
        observation={observation}
        onClosed={onClosed}
      />
    </>
  );
}

function MissionFinder({ missions }: { missions: MissionView[] }) {
  const classes = useStyles();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const term = normalizeForFind(query.trim());
  const matches = term
    ? missions.filter((mission) => normalizeForFind(mission.desiredOutcome).includes(term))
    : [];

  function clear() {
    setQuery("");
    input.current?.focus();
  }

  return (
    <form
      className={classes.form}
      onSubmit={(event) => {
        event.preventDefault();
        if (matches[0]) focusMission(document.getElementById(`mission-${matches[0].id}`));
      }}
    >
      <Field label="Find Mission by desired outcome" hint="Enter jumps to the first match. Tab to choose another.">
        <Input
          ref={input}
          type="search"
          value={query}
          onChange={(_, data) => setQuery(data.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              clear();
            }
          }}
        />
      </Field>
      <div role="status">
        {term && (matches.length === 0
          ? "No matching Missions."
          : `${matches.length} matching ${matches.length === 1 ? "Mission" : "Missions"}`)}
      </div>
      {matches.map((mission) => (
        <Button
          className={classes.jump}
          type="button"
          key={mission.id}
          onClick={() => focusMission(document.getElementById(`mission-${mission.id}`))}
        >
          Jump to {mission.desiredOutcome} · Mission {mission.id}
        </Button>
      ))}
      {query && <Button type="button" onClick={clear}>Clear search</Button>}
    </form>
  );
}

/// The saved brief, exactly as it was admitted.
///
/// Every value here comes from this Mission's own record. The Project charter carries its own
/// constraints and prohibitions and they are deliberately NOT shown here: a card that substituted
/// them would be describing a different set of boundaries under the Mission's name.
///
/// An empty optional list says so rather than disappearing, because a section that vanishes reads
/// as "not applicable" when the truth is "the Operator recorded none". `successConditions` cannot
/// be empty under the current validator, so nothing here manufactures a default for it.
///
/// The lifecycle line states the recorded value and stops. `MissionLifecycle` has one variant,
/// `Admitted` (`crates/beacond/src/mission.rs:40-53`), and it is ADMISSION metadata: an admitted
/// Mission can already carry published Outcome data, so "started no work on it" was an inference
/// this record cannot support.
function MissionBrief({ mission, teams }: { mission: MissionView; teams: TeamView[] | null }) {
  const classes = useStyles();
  // A name is shown ONLY on an exact id match. The recorded binding is the id; a lookup that finds
  // nothing in the currently loaded list says nothing about whether the admission still holds, so
  // the id is retained and never described as lost.
  const recordedTeam = (teams ?? []).find((team) => team.id === mission.teamId) ?? null;

  return (
    <section aria-label="Mission brief">
      <h4 className={classes.briefHeading}>Success conditions</h4>
      <ol className={classes.briefList} aria-label="Success conditions">
        {mission.successConditions.map((condition, index) => (
          <li key={`${condition}-${index}`} className={classes.body}>
            {condition}
          </li>
        ))}
      </ol>

      <h4 className={classes.briefHeading}>Mission constraints</h4>
      {mission.constraints.length === 0 ? (
        <p className={classes.body}>None recorded.</p>
      ) : (
        <ol className={classes.briefList} aria-label="Mission constraints">
          {mission.constraints.map((constraint, index) => (
            <li key={`${constraint}-${index}`} className={classes.body}>
              {constraint}
            </li>
          ))}
        </ol>
      )}

      <h4 className={classes.briefHeading}>Mission prohibitions</h4>
      {mission.prohibitions.length === 0 ? (
        <p className={classes.body}>None recorded.</p>
      ) : (
        <ol className={classes.briefList} aria-label="Mission prohibitions">
          {mission.prohibitions.map((prohibition, index) => (
            <li key={`${prohibition}-${index}`} className={classes.body}>
              {prohibition}
            </li>
          ))}
        </ol>
      )}

      <details className={classes.details}>
        <summary>Recorded identities</summary>
        <p className={classes.body}>Lifecycle: Admitted.</p>
        <p className={classes.body}>
          Team:{" "}
          {recordedTeam === null ? (
            <>
              <span className={classes.identity}>{mission.teamId}</span> — the recorded Team id.{" "}
              {teams === null
                ? "The Team name has not been checked yet."
                : "No Team in the loaded list matches it here."}
            </>
          ) : (
            <>
              {recordedTeam.name} <span className={classes.identity}>{mission.teamId}</span>
            </>
          )}
        </p>
        <ol className={classes.briefList} aria-label="Admitted members">
          {mission.members.map((member) => (
            <li key={member.residentId} className={classes.body}>
              Resident <span className={classes.identity}>{member.residentId}</span> under admission
              configuration <span className={classes.identity}>{member.admissionConfigurationId}</span>
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}

function MissionComposer({
  checking,
  readFailed,
  onRecheck,
  draft,
  project,
  teams,
  busy,
  onCancel,
  onSubmit,
}: {
  checking: boolean;
  readFailed: boolean;
  onRecheck: () => void;
  draft: Draft<"mission">;
  project: ProjectView;
  teams: TeamView[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (draft: MissionDraft) => void;
}) {
  const classes = useStyles();
  const changed = draft.charterRevision !== project.charter.revision;
  const { teamId, desiredOutcome, successConditions, constraints, prohibitions } = draft.fields;
  // Admission trims the edges and preserves internal line breaks. The Outcome
  // document uses this text as a table label, which cannot contain a line break.
  const multiline = desiredOutcome.trim().includes("\n");
  const teamGroup = useId();
  const conditionsField = useRef<HTMLTextAreaElement>(null);
  const selectedTeam = teams.find((team) => team.id === teamId);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || changed || !selectedTeam) return;
    onSubmit({
      projectId: project.id,
      expectedCharterRevision: draft.charterRevision,
      teamId: selectedTeam.id,
      desiredOutcome: desiredOutcome.trim(),
      successConditions: lines(successConditions),
      constraints: lines(constraints),
      prohibitions: lines(prohibitions),
      members: selectedTeam.members.map((member) => ({
        residentId: member.residentId,
        expectedConfigurationId: member.currentConfigurationId,
      })),
    });
  }

  return (
    <form className={classes.form} aria-label="Admit Mission" onSubmit={submit}>
      <CharterDraftNotice
        draft={draft}
        revision={project.charter.revision}
        busy={busy}
        className={classes.warning}
      />
      <div>
        <Button
          type="button"
          size="small"
          disabled={busy || draft.submitting || checking}
          disabledFocusable={checking && !busy && !draft.submitting}
          onClick={() => {
            if (!busy && !draft.submitting && !checking) onRecheck();
          }}
        >
          Recheck Mission Team
        </Button>
        {readFailed ? (
          <p role="status" className={classes.warning}>
            Beacon could not verify eligibility. Recheck the Mission Team to try again.
          </p>
        ) : teamId && !checking && !selectedTeam ? (
          <p role="status" className={classes.warning}>The selected Team is no longer eligible.</p>
        ) : null}
      </div>
      <fieldset className={classes.teamOptions} disabled={draft.submitting || teams.length === 0}>
        <legend>Mission Team <span aria-hidden="true">*</span></legend>
        <div className={classes.teamList}>
          {teams.map((team) => (
            <label
              key={team.id}
              className={classes.teamChoice}
              onFocus={(event) => event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            >
              <input
                type="radio"
                name={teamGroup}
                value={team.id}
                checked={team.id === teamId}
                data-draft-focus={team === (selectedTeam ?? teams[0]) ? "" : undefined}
                onChange={() => draft.onEdited({ teamId: team.id })}
                required
              />
              <span>
                <bdi>{team.name}</bdi> <span className={classes.identity}>{team.id}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {selectedTeam && (
        <section className={classes.roster} aria-label="Selected Team roster">
          <h4 className={classes.outcome}>Selected Team roster</h4>
          <p className={classes.rosterNote}>
            Team <span className={classes.identity}>{selectedTeam.id}</span>
            {" · "}{selectedTeam.members.length} {selectedTeam.members.length === 1 ? "member" : "members"}
          </p>
          <p className={classes.rosterNote}>
            These are the configurations from the last check. Beacon verifies them again at admission.
          </p>
          <ol className={classes.briefList} aria-label="Selected Team members">
            {selectedTeam.members.map((member) => (
              <li className={classes.rosterMember} key={member.residentId}>
                Resident <span className={classes.identity}>{member.residentId}</span>
                <div>
                  Current configuration <span className={classes.identity}>{member.currentConfigurationId}</span>
                </div>
                {member.formationConfigurationId !== member.currentConfigurationId && (
                  <div className={classes.rosterNote}>
                    Configuration changed · At formation{" "}
                    <span className={classes.identity}>{member.formationConfigurationId}</span>
                  </div>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      <Field
        label="Desired outcome"
        required
        validationState={multiline ? "warning" : "none"}
        validationMessage={
          multiline
            ? "Keep Desired outcome on one line to prepare an Outcome document later. You can still admit this Mission with line breaks."
            : undefined
        }
      >
        <Textarea
          aria-label="Desired outcome"
          disabled={draft.submitting}
          value={desiredOutcome}
          maxLength={2000}
          resize="vertical"
          onChange={(_, data) => draft.onEdited({ desiredOutcome: data.value })}
          required
        />
      </Field>
      <Field label="Success conditions" hint="One observable condition per line, up to 20." required>
        <Textarea
          ref={conditionsField}
          aria-label="Success conditions"
          disabled={draft.submitting}
          value={successConditions}
          rows={Math.max(2, successConditions.split("\n", 8).length)}
          resize="vertical"
          onChange={(_, data) => draft.onEdited({ successConditions: data.value })}
          required
        />
      </Field>
      {!changed && (
        <CharterOutcomes
          key={`${project.workspaceId}/${project.id}/${project.charter.revision}`}
          outcomes={project.charter.desiredOutcomes}
          fields={draft.fields}
          disabled={busy || draft.submitting}
          onAdd={(value) => {
            draft.onEdited({ successConditions: value });
            conditionsField.current?.focus();
          }}
        />
      )}
      <Field label="Mission constraints" hint="Optional. One boundary per line, up to 20.">
        <Textarea
          aria-label="Mission constraints"
          disabled={draft.submitting}
          value={constraints}
          resize="vertical"
          onChange={(_, data) => draft.onEdited({ constraints: data.value })}
        />
      </Field>
      <Field label="Mission prohibitions" hint="Optional. One forbidden action per line, up to 20.">
        <Textarea
          aria-label="Mission prohibitions"
          disabled={draft.submitting}
          value={prohibitions}
          resize="vertical"
          onChange={(_, data) => draft.onEdited({ prohibitions: data.value })}
        />
      </Field>
      <p className={classes.body}>
        Beacon binds this admission to Charter revision {draft.charterRevision} and every Team
        member’s exact current configuration. It creates no Team Lead, Assignment, Run, spending,
        model invocation, or external effect.
      </p>
      <div className={classes.actions}>
        <Button
          appearance="primary"
          type="submit"
          disabled={
            busy ||
            changed ||
            !selectedTeam ||
            !desiredOutcome.trim() ||
            lines(successConditions).length === 0
          }
        >
          Admit Mission
        </Button>
        <Button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function CharterOutcomes({ outcomes, fields, disabled, onAdd }: {
  outcomes: string[];
  fields: Draft<"mission">["fields"];
  disabled: boolean;
  onAdd: (conditions: string) => void;
}) {
  const classes = useStyles();
  const details = useRef<HTMLDetailsElement>(null);
  const description = useId();
  // Selection is a suggestion for this exact draft, never a second set of saved conditions.
  const [selection, setSelection] = useState<{ basis: typeof fields; values: string[] } | null>(null);
  const selected = selection?.basis === fields ? selection.values : [];
  const text = fields.successConditions;
  const existing = lines(text);
  const additions = outcomes.filter((line) => selected.includes(line) && !existing.includes(line));
  const count = existing.length + additions.length;
  const canAdd = !disabled && count <= 20 && additions.length > 0;

  return (
    <details ref={details}>
      <summary className={classes.chooser}>Choose Charter outcomes</summary>
      <p className={classes.body}>
        Add outcomes in Charter order after your existing conditions. You can edit them before admission.
      </p>
      <div className={classes.teamList}>
        {outcomes.map((line, index) => {
          const present = existing.includes(line);
          return (
            <label key={line} className={classes.teamChoice}>
              <input
                type="checkbox"
                aria-label={line}
                aria-describedby={present ? `${description}-${index}` : undefined}
                checked={selected.includes(line)}
                disabled={disabled || present || existing.length >= 20}
                onChange={(event) => setSelection({
                  basis: fields,
                  values: event.target.checked ? [...selected, line] : selected.filter((item) => item !== line),
                })}
              />
              <bdi className={classes.choiceText}>{line}</bdi>
              {present && <span id={`${description}-${index}`}>Already added</span>}
            </label>
          );
        })}
      </div>
      <p role="status" className={count > 20 ? classes.warning : classes.body}>
        {existing.length} existing · {additions.length} selected · 20 maximum
        {count > 20 && " · Choose fewer outcomes or edit the existing conditions."}
      </p>
      <Button
        type="button"
        disabled={!canAdd}
        onClick={() => {
          if (!canAdd) return;
          setSelection(null);
          if (details.current) details.current.open = false;
          onAdd((text ? `${text}\n` : "") + additions.join("\n"));
        }}
      >
        Add selected conditions
      </Button>
    </details>
  );
}

function lines(value: string): string[] {
  return value
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
}
