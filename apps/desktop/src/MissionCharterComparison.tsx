import { Button, makeStyles, shorthands, tokens } from "@fluentui/react-components";
import { useId, useState } from "react";

import type { ProjectCharter } from "./session";

const useStyles = makeStyles({
  row: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.spacingHorizontalM,
    color: tokens.colorNeutralForeground2,
  },
  panel: {
    marginTop: tokens.spacingVerticalS,
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalL),
    ...shorthands.borderLeft("3px", "solid", tokens.colorBrandStroke1),
    backgroundColor: tokens.colorNeutralBackground2,
    overflowWrap: "anywhere",
  },
  heading: { fontSize: tokens.fontSizeBase300, marginTop: 0, marginBottom: tokens.spacingVerticalS },
  pair: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 20rem), 1fr))",
    gap: tokens.spacingHorizontalL,
    marginBottom: tokens.spacingVerticalM,
  },
  caption: { color: tokens.colorNeutralForeground2, fontSize: tokens.fontSizeBase200 },
  value: { whiteSpace: "pre-wrap", marginTop: tokens.spacingVerticalXS, marginBottom: 0 },
  note: { margin: 0, color: tokens.colorNeutralForeground2 },
});

type Value = string | string[];

function same(left: Value, right: Value) {
  if (typeof left === "string" || typeof right === "string") return left === right;
  return left.length === right.length && left.every((item, i) => item === right[i]);
}

function fields(before: ProjectCharter, after: ProjectCharter): [string, Value, Value][] {
  const profile = (charter: ProjectCharter) => charter.autonomyProfile === "observe" ? "Observe" : "Supervised";
  return [
    ["Purpose", before.purpose, after.purpose],
    ["Desired outcomes", before.desiredOutcomes, after.desiredOutcomes],
    ["Constraints", before.constraints, after.constraints],
    ["Prohibitions", before.prohibitions, after.prohibitions],
    ["Autonomy", profile(before), profile(after)],
  ];
}

// A local publication can leave a partial history until the next Project read.
// Check the loaded set once for all cards before indexing it by revision.
export function verifiedCharters(history: ProjectCharter[] | null, current: ProjectCharter) {
  if (!history || history.length !== current.revision ||
    !history.every((entry, index) => entry.revision === index + 1)) return null;
  const latest = history.at(-1);
  if (!latest || latest.authoredAtMs !== current.authoredAtMs ||
    latest.externalEffects !== current.externalEffects || latest.budgetBoundary !== current.budgetBoundary ||
    !fields(latest, current).every(([, left, right]) => same(left, right))) return null;
  return history;
}

export function MissionCharterComparison({ history, revision }: {
  history: ProjectCharter[] | null;
  revision: number;
}) {
  const classes = useStyles();
  const id = useId();
  const [opened, setOpened] = useState<ProjectCharter[] | null>(null);
  const before = history?.[revision - 1];
  const current = history?.at(-1);
  if (!before || !current || revision >= current.revision) {
    return <p className={classes.note}>Charter comparison unavailable.</p>;
  }

  const expanded = opened === history;
  const changed = expanded ? fields(before, current).filter(([, left, right]) => !same(left, right)) : [];

  function value(label: string, content: Value) {
    return (
      <div>
        <div className={classes.caption}>{label}</div>
        {typeof content === "string" ? (
          <p dir="auto" className={classes.value}>{content}</p>
        ) : content.length ? (
          <ol className={classes.value}>
            {content.map((line) => <li dir="auto" key={line}>{line}</li>)}
          </ol>
        ) : <p className={classes.value}>None recorded.</p>}
      </div>
    );
  }

  return (
    <>
      <div className={classes.row}>
        <span>Admitted under Charter {revision} · Current Charter {current.revision}</span>
        <Button
          size="small"
          type="button"
          aria-controls={expanded ? id : undefined}
          aria-expanded={expanded}
          onClick={() => setOpened(expanded ? null : history)}
        >
          {expanded ? "Hide comparison" : "Compare Charters"}
        </Button>
      </div>
      {expanded && (
        <div className={classes.panel} id={id} role="group" aria-label="Admission Charter comparison">
          {changed.length === 0 && <p className={classes.heading}>Charter contents unchanged.</p>}
          {changed.map(([name, left, right]) => (
            <div key={name}>
              <h4 className={classes.heading}>{name}</h4>
              <div className={classes.pair}>
                {value(`At admission · revision ${revision}`, left)}
                {value(`Current · revision ${current.revision}`, right)}
              </div>
            </div>
          ))}
          <p className={classes.note}>Both Charters prohibit spending and external effects.</p>
        </div>
      )}
    </>
  );
}
