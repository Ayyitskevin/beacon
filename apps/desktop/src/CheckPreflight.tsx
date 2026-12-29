import { Button, makeStyles, shorthands, tokens } from "@fluentui/react-components";

import { argumentCount, commandText } from "./declaredCommand";
import { preflightOutcomeCopy } from "./preflightOutcomes";
import type { Recorded } from "./session";
import type { PreflightView } from "./useProjectPreflight";

const useStyles = makeStyles({
  section: {
    marginTop: tokens.spacingVerticalXXL,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    paddingTop: tokens.spacingVerticalL,
  },
  header: { display: "flex", justifyContent: "space-between", alignItems: "baseline" },
  heading: { fontSize: tokens.fontSizeBase400, marginTop: 0, marginBottom: tokens.spacingVerticalS },
  body: { color: tokens.colorNeutralForeground2, maxWidth: "62ch" },
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    textTransform: "uppercase",
    letterSpacing: "0.08em",
  },
  outcome: {
    marginTop: tokens.spacingVerticalL,
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    ...shorthands.borderLeft(tokens.strokeWidthThicker, "solid", tokens.colorPaletteDarkOrangeBorderActive),
    backgroundColor: tokens.colorNeutralBackground2,
  },
  outcomeHeading: { margin: 0, fontWeight: tokens.fontWeightSemibold },
  outcomeDetail: { margin: 0, marginTop: tokens.spacingVerticalXS, color: tokens.colorNeutralForeground2 },
  identity: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
    overflowWrap: "anywhere",
  },
  /* The residual-uncertainty list is the point of a preflight Receipt, so it
     sits above the resolved commands rather than below them. */
  notVerified: { marginTop: tokens.spacingVerticalL },
  notVerifiedList: { margin: 0, paddingLeft: tokens.spacingHorizontalXL, color: tokens.colorNeutralForeground1 },
  checks: { marginTop: tokens.spacingVerticalL },
  checkRow: {
    ...shorthands.padding(tokens.spacingVerticalM, 0),
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  command: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    overflowWrap: "anywhere",
    whiteSpace: "pre-wrap",
  },
  absent: { color: tokens.colorNeutralForeground3, fontStyle: "italic" },
});


function RecordedValue({ value }: { value: Recorded<string> }) {
  const styles = useStyles();
  if (value.kind === "present") return <span className={styles.command}>{value.value}</span>;
  return <span className={styles.absent}>Not available — {value.reason}</span>;
}

export function CheckPreflightSection({
  preflight,
  busy,
  canPreflight,
  onPreflight,
}: {
  preflight: PreflightView;
  busy: boolean;
  canPreflight: boolean;
  onPreflight: () => void;
}) {
  const styles = useStyles();
  const pending = preflight.kind === "pending";
  const receipt = preflight.kind === "recorded" ? preflight.receipt : null;
  const copy = receipt ? preflightOutcomeCopy[receipt.outcome] : null;

  return (
    <section className={styles.section} aria-labelledby="check-preflight-heading">
      <div className={styles.header}>
        <h2 id="check-preflight-heading" className={styles.heading}>
          Check preflight
        </h2>
        <Button appearance="secondary" disabled={!canPreflight || busy || pending} onClick={onPreflight}>
          {pending ? "Preflighting…" : "Preflight checks"}
        </Button>
      </div>
      <p className={styles.body}>
        Preflight checks whether running this Project&apos;s Declared Checks would be admissible. It
        runs no checks and cannot confirm that the commands will start.
      </p>

      {!canPreflight ? (
        <p className={styles.body}>Bind a repository to this Project to preflight its checks.</p>
      ) : null}

      {preflight.kind === "unknown" && (
        <p className={styles.body} role="status">
          Preflight status unknown. Open Briefing and refresh Receipts before trying again.
          A missing Run in the recent list does not tell you whether it was recorded.
        </p>
      )}
      {preflight.kind === "other-revision" && (
        <p className={styles.body} role="status">
          Preflight recorded for a different revision. Open Briefing, refresh Receipts and
          compare the full Run ID in Receipt details.
          <br />
          <span className={styles.identity}>Run {preflight.runId}</span>
        </p>
      )}

      {receipt && copy ? (
        <>
          <div className={styles.outcome}>
            <p className={styles.outcomeHeading}>{copy.title}</p>
            <p className={styles.outcomeDetail}>{copy.detail}</p>
            <span className={styles.identity}>Run {receipt.runId}</span>
          </div>

          <div className={styles.notVerified}>
            <p className={styles.meta}>Not verified</p>
            <ul className={styles.notVerifiedList}>
              {receipt.notVerified.map((entry) => (
                <li key={entry}>{entry}</li>
              ))}
            </ul>
          </div>

          <div className={styles.checks}>
            <p className={styles.meta}>
              Declared commands · sandbox {receipt.sandboxVersion} · repository revision{" "}
              {receipt.repositoryRevision}
            </p>
            {receipt.resolvedChecks.map((check) => (
              <div key={check.name} className={styles.checkRow}>
                <p className={styles.outcomeHeading}>{check.name}</p>
                <p className={styles.command}>{commandText(check.argv)}</p>
                <p className={styles.outcomeDetail}>{argumentCount(check.argv)}</p>
                <p className={styles.outcomeDetail}>
                  Working directory: <RecordedValue value={check.resolvedWorkingDirectory} />
                </p>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}
