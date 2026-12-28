import {
  Button,
  Checkbox,
  Field,
  Input,
  makeStyles,
  shorthands,
  tokens,
} from "@fluentui/react-components";
import { type FormEvent, useMemo, useState } from "react";

import type {
  ResidentAgentView,
  TeamDraft,
  TeamView,
} from "./session";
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
  body: { color: tokens.colorNeutralForeground2, maxWidth: "58ch" },
  list: { display: "grid", rowGap: tokens.spacingVerticalM, marginTop: tokens.spacingVerticalL },
  team: {
    ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
  },
  teamName: { margin: 0, fontWeight: tokens.fontWeightSemibold },
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    textTransform: "uppercase",
    letterSpacing: "0.08em",
  },
  members: { marginBottom: 0 },
  warning: { color: tokens.colorPaletteDarkOrangeForeground1 },
  form: {
    display: "grid",
    rowGap: tokens.spacingVerticalM,
    maxWidth: "680px",
    marginTop: tokens.spacingVerticalL,
  },
  roster: {
    display: "grid",
    rowGap: tokens.spacingVerticalXS,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderBottom(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.padding(tokens.spacingVerticalS, 0),
  },
  actions: { display: "flex", columnGap: tokens.spacingHorizontalS },
});

export function ProjectTeams({
  projectId,
  teams,
  teamsCurrent,
  readFailure,
  onRetryRead,
  residents,
  draft,
  busy,
  onOpenComposer,
  onCancel,
  onSubmit,
}: {
  projectId: string;
  /** The Teams+Missions read's own failure, already projected by the owner. Empty means no
   *  failure. This panel never interpolates a raw rejection, a path or any user data. */
  readFailure: string;
  /** Ask the owner to re-run that one bundled read. Runs no Command. */
  onRetryRead: () => void;
  teams: TeamView[] | null;
  teamsCurrent: boolean;
  residents: ResidentAgentView[] | null;
  draft: Draft<"team"> | null;
  busy: boolean;
  onOpenComposer: () => void;
  onCancel: () => void;
  onSubmit: (draft: TeamDraft) => void;
}) {
  const classes = useStyles();
  const residentById = useMemo(
    () => new Map((residents ?? []).map((resident) => [resident.id, resident])),
    [residents],
  );

  return (
    <section className={classes.section} aria-labelledby="project-teams-heading">
      <div className={classes.header}>
        <div>
          <h3 id="project-teams-heading" className={classes.heading}>
            Teams
          </h3>
          <p className={classes.body}>
            Named groups for this Project. A Team has no permanent lead and formation grants no
            authority.
          </p>
        </div>
        {!draft && (
          <Button onClick={onOpenComposer} disabled={busy}>
            Form Team
          </Button>
        )}
      </div>
      {draft ? (
        <TeamComposer
          projectId={projectId}
          residents={residents}
          draft={draft}
          onRecheck={onOpenComposer}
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
      ) : teams === null ? (
        <p role="status">Loading Teams</p>
      ) : teams.length === 0 ? (
        <p className={classes.body}>No Teams have been formed for this Project.</p>
      ) : (
        <div className={classes.list} aria-label="Project Teams">
          {!teamsCurrent && <p role="status">Checking Team member eligibility…</p>}
          {teams.map((team) => (
            <article className={classes.team} key={team.id}>
              <p className={classes.teamName}>{team.name}</p>
              <p className={classes.meta}>
                Operator formed · {team.members.length} {team.members.length === 1 ? "member" : "members"}
              </p>
              <ul className={classes.members}>
                {team.members.map((member) => {
                  const resident = residentById.get(member.residentId);
                  return (
                    <li key={member.residentId}>
                      {resident?.displayName ?? resident?.role ?? "Resident"}
                      {teamsCurrent && !member.eligibleNow && (
                        <span className={classes.warning}> — needs configuration attention</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function TeamComposer({
  onRecheck,
  projectId,
  residents,
  draft,
  busy,
  onCancel,
  onSubmit,
}: {
  projectId: string;
  residents: ResidentAgentView[] | null;
  draft: Draft<"team">;
  onRecheck: () => void;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (draft: TeamDraft) => void;
}) {
  const classes = useStyles();
  const { name, selected } = draft.fields;
  const { roster } = draft;
  const checking = roster.status === "checking";
  const [keyboardRecheck, setKeyboardRecheck] = useState(false);
  const residentById = new Map((residents ?? []).map((resident) => [resident.id, resident]));
  const eligible = roster.status === "ready" ? roster.eligible : [];
  const members = eligible
    .filter((configuration) => selected.has(configuration.residentId))
    .map((configuration) => ({
      residentId: configuration.residentId,
      expectedConfigurationId: configuration.id,
    }));
  const canSubmit = !busy && name.trim() !== "" && members.length > 0 && members.length === selected.size;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (canSubmit) onSubmit({ projectId, name: name.trim(), members });
  }

  return (
    <form className={classes.form} aria-label="Form Team" onSubmit={submit}>
      <Field label="Team name" required>
        <Input
          aria-label="Team name"
          // Disabling the focused input on Enter drops focus in WebKit.
          readOnly={draft.submitting}
          value={name}
          maxLength={120}
          onChange={(_, data) => draft.onEdited({ name: data.value })}
          required={!draft.submitting}
        />
      </Field>
      {roster.status === "checking" ? (
        <p role="status">Checking Resident eligibility…</p>
      ) : roster.status === "failed" ? (
        <p role="alert">Beacon could not check Resident eligibility. Your Team draft is still here.</p>
      ) : eligible.length === 0 ? (
        <p className={classes.body}>
          No Resident is currently eligible. Activate and configure one from Briefing first.
        </p>
      ) : (
        <fieldset className={classes.roster}>
          <legend>Eligible Residents</legend>
          {eligible.map((configuration) => {
            const resident = residentById.get(configuration.residentId);
            const label = resident?.displayName
              ? `${resident.displayName} — ${resident.role}`
              : (resident?.role ?? "Resident");
            return (
              <Checkbox
                key={configuration.residentId}
                label={label}
                disabled={draft.submitting}
                checked={selected.has(configuration.residentId)}
                onChange={(_, data) => {
                  const next = new Set(selected);
                  if (data.checked === true) next.add(configuration.residentId);
                  else next.delete(configuration.residentId);
                  draft.onEdited({ selected: next });
                }}
              />
            );
          })}
        </fieldset>
      )}
      {roster.status === "ready" && roster.refreshed && eligible.length > 0 && (
        <p role="status">Eligibility updated. Review the selected Residents before forming this Team.</p>
      )}
      <p className={classes.body}>
        Beacon records each selected Resident’s exact current configuration. This starts no
        Mission, Run, spending, model invocation, or external effect.
      </p>
      <div className={classes.actions}>
        <Button
          appearance="primary"
          type="submit"
          disabled={!canSubmit}
        >
          Form Team
        </Button>
        <Button
          type="button"
          disabled={busy || checking}
          disabledFocusable={checking && keyboardRecheck && !busy}
          onBlur={() => setKeyboardRecheck(false)}
          onClick={(event) => {
            if (busy || checking) return;
            setKeyboardRecheck(event.detail === 0 && document.activeElement === event.currentTarget);
            onRecheck();
          }}
        >
          Recheck eligibility
        </Button>
        <Button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
