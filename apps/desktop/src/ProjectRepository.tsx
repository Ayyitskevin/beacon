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
import { type FormEvent, useId, useRef, useState } from "react";

import type { DeclaredCheck, ProjectRepository, RepositoryDraft, RepositorySourceKind } from "./session";
import { argumentCount, commandText } from "./declaredCommand";
import { CharterDraftNotice } from "./CharterDraftNotice";
import type { CheckRow, RepositoryInput } from "./projectDrafts";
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
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    textTransform: "uppercase",
    letterSpacing: "0.08em",
  },
  summary: {
    display: "grid",
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    columnGap: tokens.spacingHorizontalXL,
    rowGap: tokens.spacingVerticalM,
    marginTop: tokens.spacingVerticalL,
    ...shorthands.padding(tokens.spacingVerticalM, 0),
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderBottom(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  summaryHeading: { margin: 0, fontWeight: tokens.fontWeightSemibold },
  summaryDetail: { margin: 0, color: tokens.colorNeutralForeground2, wordBreak: "break-word" },
  declaredList: {
    listStyleType: "none",
    margin: 0,
    padding: 0,
    "& li": { marginTop: tokens.spacingVerticalS },
  },
  command: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    overflowWrap: "anywhere",
    whiteSpace: "pre-wrap",
  },
  form: {
    display: "grid",
    rowGap: tokens.spacingVerticalL,
    maxWidth: "680px",
    marginTop: tokens.spacingVerticalL,
  },
  checkRow: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    ...shorthands.padding(tokens.spacingVerticalM, 0),
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  actions: { display: "flex", columnGap: tokens.spacingHorizontalS },
  review: { display: "grid", rowGap: tokens.spacingVerticalS, overflowWrap: "anywhere" },
  history: { marginTop: tokens.spacingVerticalL },
  historyRow: {
    display: "flex",
    columnGap: tokens.spacingHorizontalM,
    rowGap: tokens.spacingVerticalXS,
    flexWrap: "wrap",
    alignItems: "center",
    marginBottom: tokens.spacingVerticalS,
  },
  historySummary: {
    cursor: "pointer",
    fontWeight: tokens.fontWeightSemibold,
    minHeight: "44px",
    display: "flex",
    alignItems: "center",
  },
});

const sourceKindChoices: readonly { value: RepositorySourceKind; label: string }[] = [
  { value: "local_path", label: "Local path" },
  { value: "git_url", label: "Git URL" },
];

const declarationBoundary =
  "This binding records which checks to run. It does not report their results.";

export function ProjectRepositorySection({
  projectId,
  charterRevision,
  repository,
  history,
  draft,
  busy,
  onOpenComposer,
  onCancel,
  onSubmit,
}: {
  projectId: string;
  charterRevision: number;
  repository: ProjectRepository | null;
  history: ProjectRepository[] | null;
  draft: Draft<"repository"> | null;
  busy: boolean;
  onOpenComposer: () => void;
  onCancel: () => void;
  onSubmit: (draft: RepositoryDraft) => void;
}) {
  const classes = useStyles();
  const composerBaseRevision = draft?.baseRevision ?? (repository?.revision ?? 0);
  const nextRevision = composerBaseRevision + 1;
  const savedRepositoryAdvanced =
    draft !== null && repository !== null && repository.revision > composerBaseRevision;

  function renderSavedRepository(saved: ProjectRepository) {
    return (
      <>
        <p className={classes.meta}>
          Repository revision {saved.revision} · Charter revision {saved.charterRevision}
        </p>
        {!saved.appliesToCurrentCharter && (
          <p className={classes.warning}>
            The Charter is now revision {charterRevision}. Bind a new Repository revision before
            planning work against it.
          </p>
        )}
        <BindingDetails saved={saved} label="Repository binding" />
        {history !== null && history.length > 0 && (
          <RepositoryHistory key={projectId} history={history} saved={saved} />
        )}
      </>
    );
  }

  return (
    <section className={classes.section} aria-labelledby="project-repository-heading">
      <div className={classes.header}>
        <div>
          <h3 id="project-repository-heading" className={classes.heading}>
            Repository Binding
          </h3>
          <p className={classes.body}>
            The repository this Project works on, its pinned base revision, and the deterministic
            checks it already carries. Binding records a declaration: nothing is cloned, fetched, or
            run.
          </p>
        </div>
        {!draft && (
          <Button onClick={onOpenComposer} disabled={busy}>
            {repository ? "Revise Repository Binding" : "Bind Repository"}
          </Button>
        )}
      </div>

      {draft ? (
        <>
          {savedRepositoryAdvanced && repository !== null && (
            <>
              <p className={classes.warning} role="status">
                {composerBaseRevision === 0
                  ? `Repository revision ${repository.revision} was saved while this draft was open. Your draft below was not changed.`
                  : `Repository revision ${repository.revision} was saved while this draft was open. Your draft below is still based on revision ${composerBaseRevision} and was not changed.`}
              </p>
              {renderSavedRepository(repository)}
            </>
          )}
          <ProjectRepositoryComposer
            key={projectId}
            draft={draft}
            nextRevision={nextRevision}
            saved={repository?.projectId === projectId && repository.revision === composerBaseRevision
              ? repository : null}
            busy={busy}
            onCancel={onCancel}
            onSubmit={onSubmit}
            charterRevision={charterRevision}
          />
        </>
      ) : repository === null ? (
        <p className={classes.body}>No repository has been bound to this Project.</p>
      ) : (
        renderSavedRepository(repository)
      )}
    </section>
  );
}

function BindingDetails({ saved, label }: { saved: ProjectRepository; label: string }) {
  const classes = useStyles();
  return (
    <div className={classes.summary} aria-label={label}>
      <div>
        <p className={classes.summaryHeading}>{sourceKindLabel(saved.sourceKind)} source</p>
        <p className={classes.command}>{commandText([saved.source])}</p>
      </div>
      <div>
        <p className={classes.summaryHeading}>Pinned base revision</p>
        <p className={classes.summaryDetail}>{saved.baseRevision}</p>
      </div>
      <div>
        <p className={classes.summaryHeading}>Declared checks</p>
        <ul className={classes.declaredList}>
          {saved.declaredChecks.map((check) => (
            <li key={check.name}>
              <code className={classes.command}>{check.name}: {commandText(check.argv)}</code>
              <p className={classes.summaryDetail}>
                {argumentCount(check.argv)} · Working directory:{" "}
                <span className={classes.command}>{commandText([check.workingDirectory])}</span>
              </p>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className={classes.summaryHeading}>Check results</p>
        <p className={classes.summaryDetail}>{declarationBoundary}</p>
      </div>
    </div>
  );
}

function RepositoryHistory({ history, saved }: {
  history: ProjectRepository[];
  saved: ProjectRepository;
}) {
  const classes = useStyles();
  const panel = useId();
  // An earlier revision belongs to one loaded history. A later save can fill
  // a gap or replace that history without switching the selected Project.
  const [selection, setSelection] = useState<{
    history: ProjectRepository[];
    revision: number;
  } | null>(null);
  const selected = selection?.history === history ? selection.revision : null;

  return (
    <details
      className={classes.history}
      onToggle={(event) => { if (!event.currentTarget.open) setSelection(null); }}
    >
      <summary className={classes.historySummary}>
        {history.length} preserved Repository {history.length === 1 ? "revision" : "revisions"}
      </summary>
      <ol>
        {[...history].reverse().map((entry) => {
          const current = entry.revision === saved.revision;
          const revision = current ? saved : entry;
          const number = revision.revision;
          const expanded = !current && number === selected;
          return (
            <li key={number}>
              <div className={classes.historyRow}>
                <span>
                  Revision {number} · Charter revision {revision.charterRevision} ·{" "}
                  {revision.baseRevision.slice(0, 7)}
                  {current ? " (current)" : ""}
                </span>
                {number < saved.revision && (
                  <Button
                    size="small"
                    aria-expanded={expanded}
                    aria-controls={expanded ? panel : undefined}
                    onClick={() => setSelection(expanded ? null : { history, revision: number })}
                  >
                    {expanded ? "Hide" : "Inspect"} revision {number}
                  </Button>
                )}
              </div>
              {expanded && (
                <div id={panel} role="group" aria-label={`Saved declarations for revision ${number}`}>
                  <p className={classes.summaryHeading}>Saved declarations · revision {number}</p>
                  <BindingDetails saved={revision} label={`Earlier binding ${number}`} />
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </details>
  );
}

function ProjectRepositoryComposer({
  draft,
  saved,
  nextRevision,
  busy,
  onCancel,
  onSubmit,
  charterRevision,
}: {
  draft: Draft<"repository">;
  saved: ProjectRepository | null;
  nextRevision: number;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (draft: RepositoryDraft) => void;
  charterRevision: number;
}) {
  const classes = useStyles();
  const changed = draft.charterRevision !== charterRevision;
  const { sourceKind, source, baseRevision, checkRows } = draft.fields;
  const setCheckRows = (next: CheckRow[]) => draft.onEdited({ checkRows: next });

  function updateRow(index: number, patch: Partial<CheckRow>) {
    setCheckRows(checkRows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  }

  // Compare the exact trimmed, sorted payload that the Operator can submit.
  const declaration: RepositoryDraft | null = isSubmittable(source, baseRevision, checkRows)
    ? {
        sourceKind,
        source: pathValue(source),
        baseRevision: baseRevision.trim(),
        declaredChecks: [...checkRows]
          .map((row) => ({
            name: row.name.trim(),
            argv: argumentsOf(row.argumentsText),
            workingDirectory: pathValue(row.workingDirectory),
          }))
          .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
      }
    : null;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || changed || !declaration) return;
    onSubmit(declaration);
  }

  return (
    <form className={classes.form} aria-label="Bind Repository" onSubmit={submit}>
      <CharterDraftNotice
        draft={draft}
        revision={charterRevision}
        busy={busy}
        className={classes.warning}
      />
      <fieldset>
        <legend>Repository</legend>
        <RadioGroup
          aria-label="Source kind"
          value={sourceKind}
          disabled={busy || typeof source !== "string"}
          onChange={(_, data) => {
            draft.onEdited({ sourceKind: data.value as RepositorySourceKind });
          }}
        >
          {sourceKindChoices.map((choice) => (
            <Radio key={choice.value} value={choice.value} label={choice.label} />
          ))}
        </RadioGroup>
        <RepositoryField
          label="Repository source"
          value={source}
          busy={busy}
          onChange={(value) => draft.onEdited({ source: value })}
        />
        <Field label="Pinned base revision" required>
          <Input
            aria-label="Pinned base revision"
            value={baseRevision}
            disabled={busy}
            required
            onChange={(_, data) => {
              draft.onEdited({ baseRevision: data.value });
            }}
          />
        </Field>
        <p className={classes.body}>{declarationBoundary}</p>
      </fieldset>

      <fieldset>
        <legend>Declared checks</legend>
        <p className={classes.body}>
          Name each deterministic check and its arguments, one argument per line. Beacon stores the
          argument vector; it never runs a shell.
        </p>
        {checkRows.map((row, index) => (
          <div className={classes.checkRow} key={index}>
            <Field label={`Check ${index + 1} name`} required>
              <Input
                aria-label={`Check ${index + 1} name`}
                value={row.name}
                disabled={busy}
                required
                onChange={(_, data) => updateRow(index, { name: data.value })}
              />
            </Field>
            <RepositoryField
              label={`Check ${index + 1} arguments`}
              value={row.argumentsText}
              busy={busy}
              multiline
              onChange={(value) => updateRow(index, { argumentsText: value })}
            />
            <RepositoryField
              label={`Check ${index + 1} working directory`}
              value={row.workingDirectory}
              busy={busy}
              onChange={(value) => updateRow(index, { workingDirectory: value })}
            />
            {checkRows.length > 1 && (
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  setCheckRows(checkRows.filter((_, position) => position !== index));
                }}
              >
                Remove check {index + 1}
              </Button>
            )}
          </div>
        ))}
        <Button
          type="button"
          disabled={busy}
          onClick={() => {
            setCheckRows([...checkRows, { name: "", argumentsText: "", workingDirectory: "." }]);
          }}
        >
          Add another check
        </Button>
      </fieldset>

      {saved && !changed && declaration && (
        <BindingReview saved={saved} declaration={declaration} charterRevision={charterRevision} />
      )}
      <div className={classes.actions}>
        <Button
          appearance="primary"
          type="submit"
          disabled={busy || changed || !declaration}
        >
          Bind Repository revision {nextRevision}
        </Button>
        <Button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function BindingReview({ saved, declaration, charterRevision }: {
  saved: ProjectRepository;
  declaration: RepositoryDraft;
  charterRevision: number;
}) {
  const classes = useStyles();
  const previous = new Map(saved.declaredChecks.map((check) => [check.name, check]));
  const proposed = new Map(declaration.declaredChecks.map((check) => [check.name, check]));
  if (proposed.size !== declaration.declaredChecks.length) {
    return <p className={classes.warning}>Use a different name for each check to compare the binding.</p>;
  }

  const sourceChanged = saved.sourceKind !== declaration.sourceKind || saved.source !== declaration.source;
  const baseChanged = saved.baseRevision !== declaration.baseRevision;
  const changes = Array.from(new Set([...previous.keys(), ...proposed.keys()])).map((name) => {
    const before = previous.get(name);
    const after = proposed.get(name);
    if (before && after &&
      before.workingDirectory === after.workingDirectory &&
      before.argv.length === after.argv.length &&
      before.argv.every((arg, index) => arg === after.argv[index])
    ) return null;

    return (
      <li key={name}>
        <p className={classes.summaryHeading}>
          {before ? (after ? "Changed" : "Removed") : "Added"} check {commandText([name])}
        </p>
        {before && checkLine("Saved", before)}
        {after && checkLine("Proposed", after)}
      </li>
    );
  }).filter(Boolean);
  const unchanged = !sourceChanged && !baseChanged && changes.length === 0;
  const newCharter = saved.charterRevision !== charterRevision;

  function checkLine(label: string, check: DeclaredCheck) {
    return (
      <p className={classes.summaryDetail}>
        {label} · <code className={classes.command}>{commandText(check.argv)}</code> · Directory{" "}
        <code className={classes.command}>{commandText([check.workingDirectory])}</code>
      </p>
    );
  }

  return (
    <section aria-label="Binding review" className={classes.review}>
      <h4 className={classes.summaryHeading}>Binding review</h4>
      <p className={classes.summaryDetail}>
        Repository revision {saved.revision}
        {(!unchanged || newCharter) && ` → ${saved.revision + 1}`}
        {" · "}Charter revision {saved.charterRevision}{newCharter && ` → ${charterRevision}`}
      </p>
      {sourceChanged && (
        <div>
          <p className={classes.summaryHeading}>Source changed</p>
          <div className={classes.command}>{sourceKindLabel(saved.sourceKind)} · {commandText([saved.source])}</div>
          <div className={classes.command}>→ {sourceKindLabel(declaration.sourceKind)} · {commandText([declaration.source])}</div>
        </div>
      )}
      {baseChanged && (
        <div>
          <p className={classes.summaryHeading}>Pinned base changed</p>
          <div className={classes.command}>{saved.baseRevision} → {commandText([declaration.baseRevision])}</div>
        </div>
      )}
      {changes.length > 0 && <ul className={classes.declaredList}>{changes}</ul>}
      {unchanged && (
        <p className={classes.summaryHeading}>Source, pinned base and checks unchanged.</p>
      )}
      {unchanged && !newCharter && (
        <p className={classes.warning}>Change the source, pinned base or checks to save a new revision.</p>
      )}
      <p className={classes.summaryDetail}>Binding alone runs no checks.</p>
    </section>
  );
}

function RepositoryField({
  label, value, busy, multiline, onChange,
}: {
  label: string;
  value: RepositoryInput<string | string[]>;
  busy: boolean;
  multiline?: boolean;
  onChange: (value: string) => void;
}) {
  const classes = useStyles();
  const replacing = useRef(false);
  if (typeof value !== "string") {
    const words = Array.isArray(value.saved) ? value.saved : [value.saved];
    return (
      <div>
        <p className={classes.summaryHeading}>{label}</p>
        <code className={classes.command}>{commandText(words)}</code>
        <p className={classes.body}>
          The editor cannot preserve this spacing or line break.
          Beacon will keep the saved value unless you replace it.
        </p>
        <Button
          type="button"
          disabled={busy}
          onClick={() => {
            replacing.current = true;
            onChange("");
          }}
        >
          Replace {label.toLowerCase()}
        </Button>
      </div>
    );
  }

  function focusReplacement(field: HTMLInputElement | HTMLTextAreaElement | null) {
    if (field && replacing.current) {
      replacing.current = false;
      field.focus();
    }
  }

  return (
    <Field label={label} required>
      {multiline ? (
        <Textarea
          ref={focusReplacement}
          aria-label={label}
          value={value}
          disabled={busy}
          required
          onChange={(_, data) => onChange(data.value)}
        />
      ) : (
        <Input
          ref={focusReplacement}
          aria-label={label}
          value={value}
          disabled={busy}
          required
          onChange={(_, data) => onChange(data.value)}
        />
      )}
    </Field>
  );
}

function pathValue(input: RepositoryInput<string>): string {
  return typeof input === "string" ? input.trim() : input.saved;
}

function argumentsOf(argumentsText: CheckRow["argumentsText"]): string[] {
  if (typeof argumentsText !== "string") return argumentsText.saved;
  return argumentsText
    .split("\n")
    .map((argument) => argument.trim())
    .filter((argument) => argument.length > 0);
}

function isSubmittable(
  source: RepositoryInput<string>,
  baseRevision: string,
  checkRows: CheckRow[],
): boolean {
  return (
    pathValue(source).length > 0 &&
    baseRevision.trim().length > 0 &&
    checkRows.length > 0 &&
    checkRows.every(
      (row) =>
        row.name.trim().length > 0 &&
        pathValue(row.workingDirectory).length > 0 &&
        argumentsOf(row.argumentsText).length > 0,
    )
  );
}

function sourceKindLabel(kind: RepositorySourceKind): string {
  return sourceKindChoices.find((choice) => choice.value === kind)?.label ?? kind;
}
