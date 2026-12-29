import {
  Button,
  Field,
  Input,
  Radio,
  RadioGroup,
  Textarea,
  makeStyles,
  shorthands,
  tokens,
} from "@fluentui/react-components";
import { type FormEvent, type Ref, useId, useRef, useState } from "react";

import type {
  AutonomyProfile,
  ProjectCharter,
  ProjectCharterDraft,
  ProjectDraft,
  ProjectPolicy,
  ProjectPolicyDraft,
  ProjectRepository,
  ProjectSummary,
  ProjectView,
  MissionDraft,
  MissionView,
  ResidentAgentView,
  RepositoryDraft,
  TeamDraft,
  TeamView,
} from "./session";
import { ProjectMissions } from "./ProjectMissions";
import type { AddressableObjectLink } from "./objectLinks";
import { ProjectPolicySection } from "./ProjectPolicy";
import { CheckPreflightSection } from "./CheckPreflight";
import type { PreflightView } from "./useProjectPreflight";
import { ProjectRepositorySection } from "./ProjectRepository";
import { ProjectTeams } from "./ProjectTeams";
import { SampleProject, SampleReopenBrief, type SampleInstallation } from "./SampleProject";
import { DraftAction } from "./CharterDraftNotice";
import type { CharterFormState } from "./projectDrafts";
import type { Draft, ProjectEditorView } from "./useProjectEditor";

const useStyles = makeStyles({
  // `minWidth: 0` because this section is a GRID ITEM of App's `main`, and a grid item's default
  // `min-width: auto` is its min-content size. That is the link that carried the publication
  // table's intrinsic width all the way up: `main` is `display: grid` with no explicit columns, so
  // its single implicit track is `auto`, and an `auto` track sizes to the largest item minimum
  // contribution. The shell's own `minmax(0, 1fr)` middle track was never the constraint -- it
  // could always shrink; this item could not (B25 measured the failure, B26 located it).
  //
  // `width: min(100%, 920px)` does not help: `width` is capped by `min-width`, which was auto.
  section: { width: "min(100%, 920px)", minWidth: 0 },
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "start",
    columnGap: tokens.spacingHorizontalL,
    rowGap: tokens.spacingVerticalM,
    flexWrap: "wrap",
    marginBottom: tokens.spacingVerticalXL,
  },
  heading: {
    fontSize: tokens.fontSizeHero800,
    lineHeight: tokens.lineHeightHero800,
    letterSpacing: "-0.03em",
    marginTop: 0,
    marginBottom: tokens.spacingVerticalL,
  },
  body: {
    maxWidth: "58ch",
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
  },
  error: { color: tokens.colorPaletteRedForeground1, overflowWrap: "anywhere" },
  empty: {
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderBottom(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.padding(tokens.spacingVerticalXXL, 0),
  },
  form: {
    display: "grid",
    rowGap: tokens.spacingVerticalL,
    maxWidth: "680px",
  },
  linkedMission: {
    maxWidth: "680px",
    overflowWrap: "anywhere",
    marginBottom: tokens.spacingVerticalL,
    paddingBottom: tokens.spacingVerticalM,
    ...shorthands.borderBottom(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  guard: {
    display: "grid",
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    columnGap: tokens.spacingHorizontalM,
    rowGap: tokens.spacingVerticalS,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderBottom(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.padding(tokens.spacingVerticalM, 0),
  },
  guardLabel: { margin: 0, fontWeight: tokens.fontWeightSemibold },
  guardDetail: { margin: 0, color: tokens.colorNeutralForeground2 },
  list: {
    display: "grid",
    rowGap: tokens.spacingVerticalXS,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  listButton: {
    minWidth: 0,
    justifyContent: "space-between",
    flexWrap: "wrap",
    columnGap: tokens.spacingHorizontalM,
    rowGap: tokens.spacingVerticalXS,
    textAlign: "left",
    overflowWrap: "anywhere",
    ...shorthands.borderBottom(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderRadius(0),
    ...shorthands.padding(tokens.spacingVerticalL, tokens.spacingHorizontalS),
    '&[aria-disabled="true"]': {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      borderBottomColor: tokens.colorNeutralStroke1,
      borderBottomStyle: "dashed",
    },
  },
  previousName: {
    color: tokens.colorNeutralForeground2,
    fontWeight: tokens.fontWeightRegular,
  },
  projectId: {
    width: "100%",
    color: tokens.colorNeutralForeground2,
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightRegular,
  },
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    textTransform: "uppercase",
    letterSpacing: "0.08em",
  },
  charterSection: {
    marginTop: tokens.spacingVerticalXL,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    paddingTop: tokens.spacingVerticalL,
  },
  sectionHeading: {
    fontSize: tokens.fontSizeBase400,
    marginTop: 0,
    marginBottom: tokens.spacingVerticalS,
  },
  actions: {
    display: "flex",
    columnGap: tokens.spacingHorizontalS,
    alignItems: "center",
    marginTop: tokens.spacingVerticalS,
  },
  recordHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "start",
    columnGap: tokens.spacingHorizontalL,
    rowGap: tokens.spacingVerticalM,
    flexWrap: "wrap",
  },
  recordIdentity: { minWidth: 0, overflowWrap: "anywhere" },
  history: {
    marginTop: tokens.spacingVerticalXXL,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    paddingTop: tokens.spacingVerticalL,
  },
  historySummary: {
    cursor: "pointer",
    fontWeight: tokens.fontWeightSemibold,
    minHeight: "44px",
    display: "flex",
    alignItems: "center",
  },
  historyList: {
    display: "grid",
    rowGap: tokens.spacingVerticalL,
    paddingLeft: tokens.spacingHorizontalXL,
  },
  historyPanel: {
    ...shorthands.borderLeft(tokens.strokeWidthThick, "solid", tokens.colorNeutralStroke2),
    paddingLeft: tokens.spacingHorizontalL,
    marginTop: tokens.spacingVerticalM,
  },
  charterText: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  historyEntry: {
    minWidth: 0,
    overflowWrap: "anywhere",
    paddingLeft: tokens.spacingHorizontalS,
  },
});

type CreationDraft = {
  createdProjectName: string | null;
  onEdited: () => void;
  onUseEdits: () => void;
};

export function ProjectsWorkspace({
  projects,
  previousRows,
  listFailed,
  selectedProject,
  charterHistory,
  projectPolicy,
  projectPolicyHistory,
  projectRepository,
  projectRepositoryHistory,
  teams,
  teamsCurrent,
  missions,
  linkedMissionId,
  residents,
  editor,
  preparingTeam,
  creation,
  preflight,
  busy,
  error,
  feedbackNotes,
  onCreate,
  onCancelCreate,
  onOpenProject,
  onRefreshProjects,
  onCloseProject,
  projectReadFailure,
  onRetryProjectRead,
  onCopyObjectLink,
  onSubmitProject,
  onReviseCharter,
  onCancelEditor,
  onSubmitCharterRevision,
  onOpenPolicyComposer,
  onSubmitProjectPolicy,
  onOpenRepositoryComposer,
  onSubmitProjectRepository,
  onPreflightChecks,
  onOpenTeamComposer,
  onSubmitTeam,
  onOpenMissionComposer,
  onSubmitMission,
  sampleInstallation,
}: {
  projects: ProjectSummary[] | null;
  previousRows: ProjectSummary[] | null;
  listFailed: boolean;
  selectedProject: ProjectView | null;
  charterHistory: ProjectCharter[] | null;
  projectPolicy: ProjectPolicy | null;
  projectPolicyHistory: ProjectPolicy[] | null;
  projectRepository: ProjectRepository | null;
  projectRepositoryHistory: ProjectRepository[] | null;
  teams: TeamView[] | null;
  teamsCurrent: boolean;
  missions: MissionView[] | null;
  linkedMissionId: string | null;
  residents: ResidentAgentView[] | null;
  editor: ProjectEditorView | null;
  preparingTeam: boolean;
  creation: CreationDraft | null;
  preflight: PreflightView;
  busy: boolean;
  error: string;
  feedbackNotes: string[];
  onCreate: () => void;
  onCancelCreate: () => void;
  onOpenProject: (projectId: string) => void;
  onRefreshProjects: () => void;
  /** Leave the open Project and show the portfolio again. The workspace holds no navigation
   *  state of its own; the owner clears the selection, exactly as it sets it. */
  onCloseProject: () => void;
  /** This Project's Teams+Missions read failed, in the owner's own words. Empty means it did not.
   *  The workspace holds no read state of its own; it hands both panels the same one fact. */
  projectReadFailure: string;
  /** Re-run that one bundled read. The owner decides what retrying means. */
  onRetryProjectRead: () => void;
  onCopyObjectLink: (link: AddressableObjectLink) => void;
  onSubmitProject: (draft: ProjectDraft) => void;
  onReviseCharter: () => void;
  onCancelEditor: () => void;
  onSubmitCharterRevision: (draft: ProjectCharterDraft) => void;
  onOpenPolicyComposer: () => void;
  onSubmitProjectPolicy: (draft: ProjectPolicyDraft) => void;
  onOpenRepositoryComposer: () => void;
  onSubmitProjectRepository: (draft: RepositoryDraft) => void;
  onPreflightChecks: () => void;
  onOpenTeamComposer: () => void;
  onSubmitTeam: (draft: TeamDraft) => void;
  onOpenMissionComposer: () => void;
  onSubmitMission: (draft: MissionDraft) => void;
  sampleInstallation: SampleInstallation;
}) {
  const classes = useStyles();
  const rows = projects ?? previousRows;
  // UUID case variants refer to the same Project. Only a unique row can
  // supply the exact ID for a detail request or serve as its React key.
  const projectIds = new Map<string, string | null>();
  for (const row of rows ?? []) {
    const id = row.id.toLowerCase();
    projectIds.set(id, projectIds.has(id) ? null : row.id);
  }
  const hasProject = (id: string) => projectIds.get(id.toLowerCase()) === id;
  // A Charter draft replaces the Project record, including its Mission cards.
  const linkedMission = editor?.kind === "charter" && selectedProject && linkedMissionId
    ? missions?.find((mission) =>
        mission.id === linkedMissionId &&
        mission.projectId === selectedProject.id &&
        mission.workspaceId === selectedProject.workspaceId)
    : undefined;
  return (
    <section className={classes.section} aria-labelledby="projects-heading">
      <div className={classes.header}>
        <div>
          <h1 id="projects-heading" className={classes.heading}>
            Projects
          </h1>
          <p className={classes.body}>
            Durable bodies of work governed by an Operator-authored Charter.
          </p>
        </div>
        {!creation && !editor && (
          <Button appearance="primary" onClick={onCreate} disabled={busy}>
            Create Project
          </Button>
        )}
      </div>
      {feedbackNotes.map((message) => (
        <p key={message} role="status" className={classes.error}>{message}</p>
      ))}
      {error && (
        <p className={classes.error} role="alert">
          {error}
        </p>
      )}
      {!selectedProject && !creation && !editor && (
        <SampleProject
          installationState={sampleInstallation}
          portfolio={{
            hasProject: projects === null ? null : hasProject,
            busy,
            open: onOpenProject,
            refresh: onRefreshProjects,
          }}
        />
      )}
      {creation ? (
        <ProjectComposer
          creation={creation}
          busy={busy}
          onCancel={onCancelCreate}
          onSubmit={onSubmitProject}
        />
      ) : editor?.kind === "charter" && selectedProject ? (
        <>
          {linkedMission && (
            <article
              className={classes.linkedMission}
              id={`mission-${linkedMission.id}`}
              tabIndex={-1}
              aria-label={`${linkedMission.desiredOutcome}, Mission ${linkedMission.id}`}
              aria-current="true"
            >
              <h2 className={classes.sectionHeading}>{linkedMission.desiredOutcome}</h2>
              <p className={classes.guardDetail}>Saved Mission {linkedMission.id}</p>
            </article>
          )}
          {projectReadFailure && (
            <>
              <p role="alert">{projectReadFailure}</p>
              <Button size="small" onClick={onRetryProjectRead}>
                Retry Teams and Missions
              </Button>
            </>
          )}
          <CharterRevisionComposer
            key={selectedProject.id}
            repository={projectRepository}
            basis={editor}
            project={selectedProject}
            busy={busy}
            onCancel={onCancelEditor}
            onSubmit={onSubmitCharterRevision}
          />
        </>
      ) : selectedProject ? (
        <ProjectRecord
          onCloseProject={onCloseProject}
          projectReadFailure={projectReadFailure}
          onRetryProjectRead={onRetryProjectRead}
          project={selectedProject}
          history={charterHistory}
          policy={projectPolicy}
          policyHistory={projectPolicyHistory}
          repository={projectRepository}
          repositoryHistory={projectRepositoryHistory}
          teams={teams}
          teamsCurrent={teamsCurrent}
          missions={missions}
          linkedMissionId={linkedMissionId}
          residents={residents}
          editor={editor}
          preparingTeam={preparingTeam}
          preflight={preflight}
          busy={busy}
          onRevise={onReviseCharter}
          onCopyObjectLink={onCopyObjectLink}
          onOpenPolicyComposer={onOpenPolicyComposer}
          onCancelEditor={onCancelEditor}
          onSubmitProjectPolicy={onSubmitProjectPolicy}
          onOpenRepositoryComposer={onOpenRepositoryComposer}
          onSubmitProjectRepository={onSubmitProjectRepository}
          onPreflightChecks={onPreflightChecks}
          onOpenTeamComposer={onOpenTeamComposer}
          onSubmitTeam={onSubmitTeam}
          onOpenMissionComposer={onOpenMissionComposer}
          onSubmitMission={onSubmitMission}
        />
      ) : (
        <>
          {projects === null && (
            <p role="status">
              {listFailed ? "Project list unavailable. Choose Projects again to retry." : "Loading Projects"}
            </p>
          )}
          {previousRows && previousRows.length > 0 && (
            <p className={classes.body}>
              Showing the previous Project list.
              {!listFailed && " Wait for a current list to open a Project."}
            </p>
          )}
          {projects?.length === 0 && (
            <div className={classes.empty}>
              <h2 className={classes.sectionHeading}>No Projects yet</h2>
              <p className={classes.body}>
                Start with the purpose and boundaries. Creating a Project starts no work.
              </p>
            </div>
          )}
          {rows && rows.length > 0 && (
            <div className={classes.list} aria-label="Project portfolio">
              {projectIds.size < rows.length && (
                <p className={classes.error}>Projects with repeated IDs are hidden.</p>
              )}
              {rows.filter((project) => hasProject(project.id)).map((project) => (
                <Button
                  key={project.id}
                  className={classes.listButton}
                  appearance="subtle"
                  onClick={() => {
                    if (projects !== null) onOpenProject(project.id);
                  }}
                  disabledFocusable={projects === null}
                  disabled={busy}
                >
                  <bdi className={projects === null ? classes.previousName : undefined}>
                    {project.name}
                  </bdi>{" "}
                  <span className={classes.meta}>
                    {project.autonomyProfile} · revision {project.charterRevision}
                  </span>{" "}
                  <span className={classes.projectId}>
                    Project ID <bdi dir="ltr">{project.id}</bdi>
                  </span>
                </Button>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function ProjectComposer({
  creation,
  busy,
  onCancel,
  onSubmit,
}: {
  creation: CreationDraft;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (draft: ProjectDraft) => void;
}) {
  const classes = useStyles();
  const [name, setName] = useState("");
  const [charter, setCharter] = useState<CharterFormState>(emptyCharterForm);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || creation.createdProjectName !== null) return;
    onSubmit({
      name: name.trim(),
      charter: draftFromForm(charter),
    });
  }

  return (
    <form className={classes.form} aria-label="Create Project" onSubmit={submit}>
      {creation.createdProjectName !== null && (
        <div>
          <p className={classes.body} role="status">
            {creation.createdProjectName} was created. Your later edits are still here and have not
            been saved. Use them for a new Project or cancel to return to the list.
          </p>
          <DraftAction onUse={creation.onUseEdits}>
            Use edits for a new Project
          </DraftAction>
        </div>
      )}
      <Field label="Project name" required>
        <Input
          aria-label="Project name"
          value={name}
          maxLength={120}
          onChange={(_, data) => {
            creation.onEdited();
            setName(data.value);
          }}
          required
        />
      </Field>
      <CharterFields
        value={charter}
        onChange={(next) => {
          creation.onEdited();
          setCharter(next);
        }}
      />
      <CharterGuard />
      <p className={classes.body}>
        Revision 1 is preserved immutably. Creating it starts no Mission, Run, model, or network
        activity.
      </p>
      <div className={classes.actions}>
        <Button
          appearance="primary"
          type="submit"
          disabled={busy || creation.createdProjectName !== null}
        >
          Create Project
        </Button>
        <Button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function CharterRevisionComposer({
  repository,
  basis,
  project,
  busy,
  onCancel,
  onSubmit,
}: {
  repository: ProjectRepository | null;
  basis: Draft<"charter">;
  project: ProjectView;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (draft: ProjectCharterDraft) => void;
}) {
  const classes = useStyles();
  const charter = basis.fields;
  const outcomesRef = useRef<HTMLTextAreaElement>(null);
  const [expanded, setExpanded] = useState(false);
  const nextRevision = basis.charterRevision + 1;
  const changed = basis.charterRevision !== project.charter.revision;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || changed) return;
    onSubmit(draftFromForm(charter));
  }

  return (
    <form className={classes.form} aria-label="Revise Project Charter" onSubmit={submit}>
      <div>
        <p className={classes.meta}>
          {changed ? "Draft from Charter revision " + basis.charterRevision : "Preparing Charter revision " + nextRevision}
        </p>
        <h2 className={classes.sectionHeading}>{project.name}</h2>
        <p className={classes.body}>
          Publishing preserves the current Charter and advances the Project to a new immutable
          revision.
        </p>
      </div>
      {changed && (
        <section aria-label="Current saved Charter">
          <p className={classes.body} role="status">
            A newer Charter was saved. Compare it with your draft below before publishing.
          </p>
          <h3 className={classes.sectionHeading}>Charter revision {project.charter.revision}</h3>
          <SavedCharter charter={project.charter} />
          <DraftAction onUse={basis.onUseCurrent} disabled={busy}>
            Use Charter revision {project.charter.revision} for this draft
          </DraftAction>
        </section>
      )}
      {!changed && project.charter.revision === 1 && project.charter.autonomyProfile === "supervised" &&
        repository?.revision === 1 && repository.charterRevision === 1 &&
        repository.appliesToCurrentCharter && repository.sourceKind === "local_path" && (
          <SampleReopenBrief
            project={project}
            repository={repository}
            draft={basis}
            busy={busy}
            onApply={(desiredOutcomes) => {
              basis.onEdited({ desiredOutcomes });
              setExpanded(true);
              outcomesRef.current?.focus();
            }}
          />
        )}
      <CharterFields
        value={charter}
        outcomesRef={outcomesRef}
        expanded={expanded}
        onChange={basis.onEdited}
      />
      <CharterGuard />
      <p className={classes.body}>
        This changes Project intent only. It starts no Mission or Run and grants no spending or
        external effects.
      </p>
      <div className={classes.actions}>
        <Button appearance="primary" type="submit" disabled={busy || changed}>
          Publish revision {nextRevision}
        </Button>
        <Button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const emptyCharterForm: CharterFormState = {
  purpose: "",
  desiredOutcomes: "",
  constraints: "",
  prohibitions: "",
  autonomyProfile: "supervised",
};

function CharterFields({
  value,
  onChange,
  outcomesRef,
  expanded,
}: {
  outcomesRef?: Ref<HTMLTextAreaElement>;
  expanded?: boolean;
  value: CharterFormState;
  onChange: (value: CharterFormState) => void;
}) {
  return (
    <>
      <Field label="Purpose" hint="Why this Project exists." required>
        <Textarea
          aria-label="Purpose"
          value={value.purpose}
          maxLength={2_000}
          resize="vertical"
          onChange={(_, data) => onChange({ ...value, purpose: data.value })}
          required
        />
      </Field>
      <Field label="Desired outcomes" hint="One concrete outcome per line, up to 20." required>
        <Textarea
          aria-label="Desired outcomes"
          ref={outcomesRef}
          rows={expanded ? 10 : undefined}
          value={value.desiredOutcomes}
          resize="vertical"
          onChange={(_, data) => onChange({ ...value, desiredOutcomes: data.value })}
          required
        />
      </Field>
      <Field label="Constraints" hint="Optional. One boundary per line, up to 20.">
        <Textarea
          aria-label="Constraints"
          value={value.constraints}
          resize="vertical"
          onChange={(_, data) => onChange({ ...value, constraints: data.value })}
        />
      </Field>
      <Field label="Prohibitions" hint="Optional. One forbidden action per line, up to 20.">
        <Textarea
          aria-label="Prohibitions"
          value={value.prohibitions}
          resize="vertical"
          onChange={(_, data) => onChange({ ...value, prohibitions: data.value })}
        />
      </Field>
      <Field label="Autonomy profile">
        <RadioGroup
          value={value.autonomyProfile}
          onChange={(_, data) =>
            onChange({ ...value, autonomyProfile: data.value as AutonomyProfile })
          }
        >
          <Radio
            value="supervised"
            label="Supervised — Agents may prepare work; every external effect requires a Ruling."
          />
          <Radio
            value="observe"
            label="Observe — research and evaluation only; no external mutation."
          />
        </RadioGroup>
      </Field>
    </>
  );
}

function draftFromForm(value: CharterFormState): ProjectCharterDraft {
  return {
    purpose: value.purpose.trim(),
    desiredOutcomes: lines(value.desiredOutcomes),
    constraints: lines(value.constraints),
    prohibitions: lines(value.prohibitions),
    autonomyProfile: value.autonomyProfile,
  };
}

function SavedCharter({ charter, earlier = false }: { charter: ProjectCharter; earlier?: boolean }) {
  const classes = useStyles();
  const label = (name: string) => earlier ? `${name} · Charter revision ${charter.revision}` : name;

  function items(name: string, values: string[]) {
    if (!earlier && !values.length) return null;
    return (
      <section className={classes.charterSection} aria-label={label(name)}>
        <h3 className={classes.sectionHeading}>{name}</h3>
        {values.length ? <CharterItems values={values} /> : <p className={classes.body}>None recorded.</p>}
      </section>
    );
  }

  return (
    <>
      <p className={classes.body}><bdi className={classes.charterText}>{charter.purpose}</bdi></p>
      {items("Desired outcomes", charter.desiredOutcomes)}
      {items("Constraints", charter.constraints)}
      {items("Prohibitions", charter.prohibitions)}
      <section className={classes.charterSection} aria-label={label("Authority envelope")}>
        <h3 className={classes.sectionHeading}>Authority envelope</h3>
        <p className={classes.body}>
          {charter.autonomyProfile === "supervised" ? "Supervised" : "Observe"}
        </p>
        <CharterGuard />
        <p className={classes.body}>The Charter itself starts no work.</p>
      </section>
    </>
  );
}

export function CharterHistory({ history, current }: {
  history: ProjectCharter[] | null;
  current: ProjectCharter;
}) {
  const classes = useStyles();
  const panel = useId();
  const [selection, setSelection] = useState<{
    history: ProjectCharter[];
    revision: number;
  } | null>(null);
  const selected = selection?.history === history ? selection.revision : null;

  return (
    <section className={classes.history} aria-label="Charter revision history">
      <details onToggle={(event) => { if (!event.currentTarget.open) setSelection(null); }}>
        <summary className={classes.historySummary}>
          {history === null
            ? "Loading revision history"
            : `${history.length} preserved ${history.length === 1 ? "revision" : "revisions"}`}
        </summary>
        {history && (
          <ol className={classes.historyList}>
            {[...history].reverse().map((entry) => {
              const revision = entry.revision;
              const active = revision === current.revision;
              const saved = active ? current : entry;
              const expanded = revision < current.revision && revision === selected;
              return (
                <li className={classes.historyEntry} key={revision}>
                  <p className={classes.guardLabel}>Revision {revision}{active ? " (current)" : ""}</p>
                  <p className={classes.meta}>{formatAuthoredAt(saved.authoredAtMs)}</p>
                  {revision < current.revision && (
                    <Button
                      size="small"
                      aria-expanded={expanded}
                      aria-controls={expanded ? panel : undefined}
                      onClick={() => setSelection(expanded ? null : { history, revision })}
                    >
                      {expanded ? "Hide" : "Inspect"} Charter revision {revision}
                    </Button>
                  )}
                  {expanded ? (
                    <div
                      id={panel}
                      role="group"
                      aria-label={`Saved Charter revision ${revision}`}
                      className={classes.historyPanel}
                    >
                      <p className={classes.guardLabel}>Saved Charter revision {revision}</p>
                      <SavedCharter charter={saved} earlier />
                    </div>
                  ) : (
                    <p className={classes.guardDetail}>
                      <bdi className={classes.charterText}>{saved.purpose}</bdi>
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </details>
    </section>
  );
}

function ProjectRecord({
  onCloseProject,
  projectReadFailure,
  onRetryProjectRead,
  project,
  history,
  policy,
  policyHistory,
  repository,
  repositoryHistory,
  teams,
  teamsCurrent,
  missions,
  linkedMissionId,
  residents,
  editor,
  preparingTeam,
  preflight,
  busy,
  onRevise,
  onCopyObjectLink,
  onOpenPolicyComposer,
  onCancelEditor,
  onSubmitProjectPolicy,
  onOpenRepositoryComposer,
  onSubmitProjectRepository,
  onPreflightChecks,
  onOpenTeamComposer,
  onSubmitTeam,
  onOpenMissionComposer,
  onSubmitMission,
}: {
  project: ProjectView;
  history: ProjectCharter[] | null;
  policy: ProjectPolicy | null;
  policyHistory: ProjectPolicy[] | null;
  repository: ProjectRepository | null;
  repositoryHistory: ProjectRepository[] | null;
  teams: TeamView[] | null;
  teamsCurrent: boolean;
  missions: MissionView[] | null;
  linkedMissionId: string | null;
  residents: ResidentAgentView[] | null;
  editor: ProjectEditorView | null;
  preparingTeam: boolean;
  preflight: PreflightView;
  busy: boolean;
  onRevise: () => void;
  onCloseProject: () => void;
  projectReadFailure: string;
  onRetryProjectRead: () => void;
  onCopyObjectLink: (link: AddressableObjectLink) => void;
  onOpenPolicyComposer: () => void;
  onCancelEditor: () => void;
  onSubmitProjectPolicy: (draft: ProjectPolicyDraft) => void;
  onOpenRepositoryComposer: () => void;
  onSubmitProjectRepository: (draft: RepositoryDraft) => void;
  onPreflightChecks: () => void;
  onOpenTeamComposer: () => void;
  onSubmitTeam: (draft: TeamDraft) => void;
  onOpenMissionComposer: () => void;
  onSubmitMission: (draft: MissionDraft) => void;
}) {
  const classes = useStyles();
  const charter = project.charter;
  return (
    <article aria-labelledby="project-name">
      <div className={classes.recordHeader}>
        <div className={classes.recordIdentity}>
          <p className={classes.meta}>Charter revision {charter.revision}</p>
          <h2 id="project-name" className={classes.heading}>
            <bdi>{project.name}</bdi>
          </h2>
          <span className={classes.projectId}>
            Project ID <bdi dir="ltr">{project.id}</bdi>
          </span>
        </div>
        <div className={classes.actions}>
          <Button
            onClick={() =>
              onCopyObjectLink({
                kind: "project",
                workspaceId: project.workspaceId,
                projectId: project.id,
              })
            }
            disabled={busy}
          >
            Copy Project link
          </Button>
          <Button onClick={onRevise} disabled={busy}>
            Revise Charter
          </Button>
          {/* Returning to the list discards the open draft. Keep Cancel as its way back. */}
          {!editor && (
            <Button onClick={onCloseProject} disabled={busy}>
              All Projects
            </Button>
          )}
        </div>
      </div>
      <SavedCharter charter={charter} />
      <CharterHistory key={project.id} history={history} current={charter} />
      <ProjectPolicySection
        projectId={project.id}
        charterRevision={charter.revision}
        policy={policy}
        history={policyHistory}
        draft={editor?.kind === "policy" ? editor : null}
        busy={busy}
        onOpenComposer={onOpenPolicyComposer}
        onCancel={onCancelEditor}
        onSubmit={onSubmitProjectPolicy}
      />
      <ProjectRepositorySection
        projectId={project.id}
        charterRevision={charter.revision}
        repository={repository}
        history={repositoryHistory}
        draft={editor?.kind === "repository" ? editor : null}
        busy={busy}
        onOpenComposer={onOpenRepositoryComposer}
        onCancel={onCancelEditor}
        onSubmit={onSubmitProjectRepository}
      />
      <CheckPreflightSection
        preflight={preflight}
        busy={busy}
        canPreflight={repository !== null}
        onPreflight={onPreflightChecks}
      />
      <ProjectTeams
        projectId={project.id}
        teams={teams}
        teamsCurrent={teamsCurrent}
        readFailure={projectReadFailure}
        onRetryRead={onRetryProjectRead}
        residents={residents}
        draft={editor?.kind === "team" ? editor : null}
        busy={busy || preparingTeam}
        onOpenComposer={onOpenTeamComposer}
        onCancel={onCancelEditor}
        onSubmit={onSubmitTeam}
      />
      {/* Keep confirmed Team rows while the paired read runs, but don't
          offer a remembered Team as eligible for a new Mission. */}
      <ProjectMissions
        charterHistory={history}
        teamFormOpen={editor?.kind === "team"}
        project={project}
        policyRevision={policy?.revision}
        teams={teamsCurrent ? teams : null}
        missions={missions}
        readFailure={projectReadFailure}
        onRetryRead={onRetryProjectRead}
        linkedMissionId={linkedMissionId}
        draft={editor?.kind === "mission" ? editor : null}
        busy={busy}
        onOpenComposer={onOpenMissionComposer}
        onCancel={onCancelEditor}
        onSubmit={onSubmitMission}
        onCopyObjectLink={onCopyObjectLink}
      />
    </article>
  );
}

function CharterGuard() {
  const classes = useStyles();
  return (
    <div className={classes.guard} aria-label="Initial authority boundaries">
      <div>
        <p className={classes.guardLabel}>No spend</p>
        <p className={classes.guardDetail}>No budget is delegated.</p>
      </div>
      <div>
        <p className={classes.guardLabel}>External effects prohibited</p>
        <p className={classes.guardDetail}>No mutation may leave Beacon.</p>
      </div>
    </div>
  );
}

function CharterItems({ values }: { values: string[] }) {
  const classes = useStyles();
  return (
    <ul>
      {values.map((value) => (
        <li key={value} dir="auto" className={classes.charterText}>{value}</li>
      ))}
    </ul>
  );
}

function lines(value: string): string[] {
  return value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function formatAuthoredAt(timestampMs: number): string {
  const authoredAt = new Date(timestampMs);
  if (Number.isNaN(authoredAt.getTime())) {
    return "Recorded time unavailable";
  }

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(authoredAt);
}
