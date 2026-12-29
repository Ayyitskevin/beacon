import {
  Button,
  Checkbox,
  Field,
  Input,
  makeStyles,
  shorthands,
  tokens,
} from "@fluentui/react-components";
import { type FormEvent, useId, useMemo, useState } from "react";

import type {
  ResidentAgentView,
  TeamDraft,
  TeamView,
} from "./session";
import { teamIneligibilityLabels } from "./teamEligibility";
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
    minWidth: 0,
    overflowWrap: "anywhere",
    ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
  },
  teamName: { margin: 0, fontWeight: tokens.fontWeightSemibold },
  identity: {
    margin: 0,
    color: tokens.colorNeutralForeground2,
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    userSelect: "all",
  },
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
    minWidth: 0,
    overflowWrap: "anywhere",
    rowGap: tokens.spacingVerticalXS,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderBottom(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.padding(tokens.spacingVerticalS, 0),
  },
  selection: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    minWidth: 0,
    margin: 0,
    paddingLeft: tokens.spacingHorizontalXL,
  },
  facts: {
    display: "flex",
    flexWrap: "wrap",
    columnGap: tokens.spacingHorizontalM,
    rowGap: tokens.spacingVerticalXS,
    marginTop: tokens.spacingVerticalXS,
    marginBottom: 0,
    color: tokens.colorNeutralForeground2,
  },
  value: {
    marginLeft: 0,
    minWidth: 0,
    fontFamily: tokens.fontFamilyMonospace,
    userSelect: "all",
  },
  actions: { display: "flex", flexWrap: "wrap", gap: tokens.spacingHorizontalS },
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
  // Formation is durable even when the paired read cannot confirm current eligibility.
  const hasTeams = teams !== null && teams.length > 0;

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
        <>
          <div role="alert">
            <p>{readFailure}</p>
            <p className={classes.body}>
              The list may be incomplete. Team member eligibility is unverified.
            </p>
          </div>
          <Button size="small" onClick={onRetryRead}>
            Retry Teams and Missions
          </Button>
        </>
      ) : teams === null || !teamsCurrent ? (
        <p role="status">{hasTeams ? "Checking Team member eligibility…" : "Loading Teams"}</p>
      ) : !hasTeams ? (
        <p className={classes.body}>No Teams have been formed for this Project.</p>
      ) : null}
      {!draft && hasTeams && (
        <div className={classes.list} aria-label="Project Teams">
          {teams.map((team) => (
            <SavedTeam
              key={team.id}
              team={team}
              residentById={residentById}
              current={teamsCurrent && !readFailure}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function SavedTeam({ team, residentById, current }: {
  team: TeamView;
  residentById: ReadonlyMap<string, ResidentAgentView>;
  current: boolean;
}) {
  const classes = useStyles();
  const roster = useId();
  const [expanded, setExpanded] = useState(false);

  return (
    <article className={classes.team}>
      <p className={classes.teamName}>{team.name}</p>
      <p className={classes.identity}>{team.id}</p>
      <p className={classes.meta}>
        Operator formed · {team.members.length} {team.members.length === 1 ? "member" : "members"}
      </p>
      <Button
        size="small"
        aria-label={`Inspect Team ${team.name} ${team.id}`}
        aria-expanded={expanded}
        aria-controls={roster}
        onClick={() => setExpanded(!expanded)}
      >
        Inspect Team
      </Button>
      <ol className={classes.members} id={roster}>
        {team.members.map((member) => {
          const resident = residentById.get(member.residentId);
          return (
            <li key={member.residentId}>
              {resident?.displayName ?? resident?.role ?? "Resident"}
              {current && !member.eligibleNow && (
                <span className={classes.warning}> — needs configuration attention</span>
              )}
              {expanded && (
                <div className={classes.roster}>
                  <dl className={classes.facts}>
                    <div>
                      <dt>Resident ID</dt>
                      <dd className={classes.value}>{member.residentId}</dd>
                    </div>
                    <div>
                      <dt>Formation configuration ID</dt>
                      <dd className={classes.value}>{member.formationConfigurationId}</dd>
                    </div>
                    {current && (
                      <div>
                        <dt>Latest decision ID</dt>
                        <dd className={classes.value}>{member.currentConfigurationId}</dd>
                      </div>
                    )}
                  </dl>
                  {current ? (
                    <>
                      <span>
                        {member.currentConfigurationId === member.formationConfigurationId
                          ? "Decision unchanged since formation"
                          : "Decision changed since formation"}
                      </span>
                      {member.eligibleNow ? (
                        <span>Eligible for Mission admission</span>
                      ) : (
                        <span className={classes.warning}>
                          Ineligible for Mission admission — {member.ineligibilityReasons
                            .map((reason) => teamIneligibilityLabels[reason]).join(", ")}
                        </span>
                      )}
                    </>
                  ) : (
                    <span>Current eligibility is unverified.</span>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </article>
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
  // Rechecking can retain a Resident while replacing the configuration to be submitted.
  // Keep the review and the command in the same order, from the same eligibility read.
  const chosen = eligible.filter((configuration) => selected.has(configuration.residentId));
  const members = chosen.map((configuration) => ({
    residentId: configuration.residentId,
    expectedConfigurationId: configuration.id,
  }));

  function memberLabel(residentId: string) {
    const resident = residentById.get(residentId);
    return resident?.displayName
      ? `${resident.displayName} — ${resident.role}`
      : (resident?.role ?? "Resident");
  }

  const labelKey = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();
  const labelCounts = new Map<string, number>();
  for (const { residentId } of eligible) {
    const key = labelKey(memberLabel(residentId));
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }

  function choiceLabel(residentId: string) {
    const label = memberLabel(residentId);
    return !residentById.has(residentId) || labelCounts.get(labelKey(label)) !== 1
      ? `${label} · ${residentId}`
      : label;
  }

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
            return (
              <Checkbox
                key={configuration.residentId}
                label={choiceLabel(configuration.residentId)}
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
      {chosen.length > 0 && (
        <div>
          <h4 className={classes.heading}>Selected members</h4>
          <ol className={classes.selection} aria-label="Selected members">
            {chosen.map((configuration) => (
              <li key={configuration.residentId} className={classes.team}>
                <p className={classes.teamName}>{memberLabel(configuration.residentId)}</p>
                <dl className={classes.facts}>
                  <div>
                    <dt>Resident ID</dt>
                    <dd className={classes.value}>{configuration.residentId}</dd>
                  </div>
                  <div>
                    <dt>Configuration ID</dt>
                    <dd className={classes.value}>{configuration.id}</dd>
                  </div>
                  <div>
                    <dt>Capabilities</dt>
                    <dd className={classes.value}>
                      {configuration.binding?.capabilities.join(", ") || "None listed"}
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ol>
        </div>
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
