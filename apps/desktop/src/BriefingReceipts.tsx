import { Button, Field, Input, makeStyles, mergeClasses, shorthands, tokens } from "@fluentui/react-components";
import { useLayoutEffect, useRef, useState } from "react";

import { executionSummaryCopy, preflightOutcomeCopy } from "./preflightOutcomes";
import type { RecentReceipt, RecentReceiptPage } from "./session";

export type RecentReceiptFreshness =
  | "current"
  | "preflight_recorded"
  | "preflight_unknown"
  | "receipts_may_have_changed";

function freshnessNotice(freshness: Exclude<RecentReceiptFreshness, "current">): string {
  switch (freshness) {
    case "preflight_recorded":
      return "Preflight recorded. Refresh Receipts to update this list.";
    case "preflight_unknown":
      return "Preflight status unknown. Refresh Receipts to check.";
    case "receipts_may_have_changed":
      return "Receipts may have changed. Refresh Receipts to check.";
  }
}

/** How many rows Briefing draws. It "optimizes for exceptions, not activity
 *  volume" (BLUEPRINT §3). This is a presentation choice on top of a reading
 *  the daemon already bounded, and the line below says how many the reading
 *  actually held. */
export const RECENT_RECEIPT_LIMIT = 5;

const useStyles = makeStyles({
  section: { marginTop: tokens.spacingVerticalXL },
  heading: {
    fontSize: tokens.fontSizeBase400,
    marginTop: 0,
    marginBottom: tokens.spacingVerticalXS,
  },
  body: { color: tokens.colorNeutralForeground2, maxWidth: "62ch", margin: 0 },
  list: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    marginTop: tokens.spacingVerticalM,
    marginBottom: 0,
    paddingLeft: 0,
    listStyleType: "none",
  },
  row: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) fit-content(40%)",
    alignItems: "start",
    rowGap: tokens.spacingVerticalXS,
    overflowWrap: "anywhere",
    "@media (max-width: 880px)": { gridTemplateColumns: "minmax(0, 1fr)" },
    columnGap: tokens.spacingHorizontalM,
    ...shorthands.padding(tokens.spacingVerticalS, 0),
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  outcome: { margin: 0, fontWeight: tokens.fontWeightSemibold },
  detail: {
    margin: 0,
    marginTop: tokens.spacingVerticalXXS,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
  },
  details: {
    gridColumn: "1 / -1",
    "& summary": {
      cursor: "pointer",
      width: "fit-content",
      maxWidth: "100%",
      color: tokens.colorBrandForegroundLink,
      minHeight: "24px",
      lineHeight: "24px",
    },
  },
  finder: {
    marginTop: tokens.spacingVerticalS,
    "& form": {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "end",
      gap: tokens.spacingHorizontalS,
      marginTop: tokens.spacingVerticalXS,
    },
  },
  runField: { width: "min(100%, 42ch)", minWidth: 0 },
  facts: {
    display: "grid",
    gridTemplateColumns: "max-content minmax(0, 1fr)",
    columnGap: tokens.spacingHorizontalL,
    rowGap: tokens.spacingVerticalXS,
    margin: 0,
    ...shorthands.padding(tokens.spacingVerticalS, tokens.spacingHorizontalM),
    backgroundColor: tokens.colorNeutralBackground3,
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    "& dt": { fontWeight: tokens.fontWeightSemibold },
    "& dd": { margin: 0, userSelect: "text", fontFamily: tokens.fontFamilyMonospace },
    "@media (max-width: 880px)": { gridTemplateColumns: "minmax(0, 1fr)" },
  },
  identity: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
  },
  truncation: {
    margin: 0,
    marginTop: tokens.spacingVerticalS,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
  },
  actions: {
    marginTop: tokens.spacingVerticalM,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: tokens.spacingHorizontalM,
    rowGap: tokens.spacingVerticalXS,
  },
});

function runLabel(runId: string, receipts: readonly RecentReceipt[]): string {
  const prefix = runId.slice(0, 8);
  const shared = receipts.some(
    (item) => item.runId !== runId && item.runId.slice(0, 8).toLowerCase() === prefix.toLowerCase(),
  );
  return shared ? runId : prefix;
}

/** One vocabulary per kind, chosen by the tag the daemon sent. A single line
 *  for both kinds would have to invent words neither map owns. */
function outcomeLine(receipt: RecentReceipt): string {
  return receipt.outcome.kind === "check_preflight"
    ? `Check preflight — ${preflightOutcomeCopy[receipt.outcome.outcome].summary}`
    : `Declared checks — ${executionSummaryCopy(receipt.outcome.summary, receipt.version)}`;
}

/** The second line of defence on a time the interface cannot render.
 *
 *  The adapter is the primary guard and refuses a page carrying one, so this
 *  fallback is not reachable through the Query. It exists because the failure
 *  mode is not a wrong string: `toISOString` RAISES on a value outside the
 *  ECMAScript Date range, and an uncaught throw inside render removes the panel
 *  rather than degrading it -- App's try/catch is around the fetch. A surface
 *  whose whole job is to stay quietly visible must not be one bad number away
 *  from disappearing, and it must say which fact it lost rather than printing a
 *  plausible wrong one. */
function renderInstant(value: number): string {
  return Number.isFinite(value) && Math.abs(value) <= 8.64e15
    ? new Date(value).toISOString()
    : "time not renderable";
}

/** Runs in the window that do not produce a visible Receipt row. */
function windowRuns(page: RecentReceiptPage): number {
  return (
    page.runsInFlightInWindow +
    page.runsUnconfirmedInWindow +
    page.runsVerifiedExcludedInWindow
  );
}

/** What the reading covered, in the daemon's own terms.
 *
 *  Every number here is a number the page carries. The window is over RUNS, so
 *  "more" is about Runs and never claims another Receipt exists -- an older Run
 *  that recorded none sets the same flag. The two receiptless counts are stated
 *  separately because recorded-open and unconfirmed are two conditions, and
 *  because a bool where the page has a count throws away what it knows. */
function describeReading(page: RecentReceiptPage): string {
  const receipts = `${page.receipts.length} ${page.receipts.length === 1 ? "Receipt" : "Receipts"}`;
  const clauses = [
    `Beacon checked up to ${page.runWindowApplied} recent ${page.runWindowApplied === 1 ? "Run" : "Runs"} and found ${receipts} for checks and preflights`,
  ];
  if (page.runsUnconfirmedInWindow > 0) {
    clauses.push(
      `${page.runsUnconfirmedInWindow} ended without a Receipt`,
    );
  }
  if (page.runsInFlightInWindow > 0) {
    clauses.push(`${page.runsInFlightInWindow} recorded as open`);
  }
  if (page.runsVerifiedExcludedInWindow > 0) {
    clauses.push(
      page.runsVerifiedExcludedInWindow === 1
        ? "1 recent Run is verified but not shown in this view"
        : `${page.runsVerifiedExcludedInWindow} recent Runs are verified but not shown in this view`,
    );
    clauses.push(
      page.runsVerifiedExcludedInWindow === 1
        ? "Its outcome is unknown here"
        : "Their outcomes are unknown here",
    );
  }
  // Runs, not Receipts. Whether an older Receipt exists is not something this
  // reading established.
  if (page.moreRunsExist) {
    clauses.push("Older Runs exist", "Their outcomes are unknown here");
  }
  return `${clauses.join(". ")}.`;
}

/** Briefing's recent Receipts — BLUEPRINT:171's item, across every Run kind.
 *
 *  One Workspace-scoped Query answers this now. The Project-scoped fan-out this
 *  replaced made Briefing choose which Projects to open, in what order, how
 *  many rows to hold and how to merge them; this component renders what one
 *  reading answered in server order. The five-row display limit never
 *  changes the per-window totals. See `docs/implementation/phase-1-recent-receipts-query.md`.
 *
 *  Every row states the kind of Run, the outcome exactly as recorded, the Run
 *  it belongs to, and when it started. What completion establishes depends
 *  on the Receipt version (ADR 0031). Neither version establishes success.
 */
export function BriefingReceipts({
  page,
  freshness = "current",
  loading,
  failure,
  disabled,
  onRefresh,
  onOpenProject,
}: {
  /** One bounded reading, as the daemon answered it. Null before the first
   *  read and after one that failed. */
  page: RecentReceiptPage | null;
  /** Temporary Workspace-scoped freshness signal for the current unlocked session. */
  freshness?: RecentReceiptFreshness;
  loading: boolean;
  failure: string;
  /** Unrelated work in flight. Kept apart from `loading` so retiring a Resident
   *  does not label this button "Refreshing…" while no Receipt read is running. */
  disabled: boolean;
  onRefresh: () => void;
  /** Open the Project a Receipt names. The caller decides what "open" means; this panel only
   *  hands over the id the Receipt already holds and never synthesises a link or a name lookup. */
  onOpenProject: (projectId: string) => void;
}) {
  const styles = useStyles();
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null);
  const [keyboardRefresh, setKeyboardRefresh] = useState(false);
  const focusedControlRef = useRef<HTMLElement | null>(null);
  // No sort here. The daemon defines the order and the adapter refuses a page
  // that is not in it; re-establishing it would put the ordering policy back
  // in the interface, which is what this Query exists to remove.
  const showingCurrentPage = !failure && !loading && freshness === "current" && page !== null;
  // A position belongs to exactly one reading. Forget it on withdrawal, even
  // if the caller later supplies the same object again.
  const [position, setPosition] = useState<{
    page: RecentReceiptPage;
    offset: number;
    query?: string;
    notice?: string;
    match?: string;
  } | null>(null);
  const matchedDetails = useRef<HTMLDetailsElement>(null);
  const current = showingCurrentPage && position?.page === page;
  if (position && !current) setPosition(null);
  const offset = current ? position.offset : 0;
  const shown = page ? page.receipts.slice(offset, offset + RECENT_RECEIPT_LIMIT) : [];
  const end = offset + shown.length;
  const showingRows = showingCurrentPage && shown.length > 0;

  const query = current ? position.query ?? "" : "";
  function findReceipt() {
    if (!showingRows || disabled || !page) return;
    const id = query.trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
      setPosition({ page, offset, query, notice: "Enter a full Run ID, including the hyphens." });
      return;
    }
    const matches = page.receipts.filter((row) => row.runId.toLowerCase() === id);
    if (matches.length !== 1) {
      const notice = matches.length === 0
        ? "No Receipt for that Run in this reading. Its outcome is unknown here."
        : "More than one Receipt matches that Run ID. Its outcome is unknown here.";
      setPosition({ page, offset, query, notice });
      return;
    }
    const index = page.receipts.indexOf(matches[0]);
    const start = index - (index % RECENT_RECEIPT_LIMIT);
    setPosition({ page, offset: start, query, match: matches[0].runId });
  }

  // Wait for paging to mount the destination. Only a new submission should
  // reopen the disclosure or take focus, including a repeat on this page.
  useLayoutEffect(() => {
    const details = matchedDetails.current;
    if (!position?.match || !details) return;
    details.open = true;
    details.querySelector("summary")?.focus({ preventScroll: true });
    details.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [position]);

  // A full page of Receipts can push the focused button below the window.
  // Follow only a keyboard refresh whose user stayed on that button.
  useLayoutEffect(() => {
    const button = refreshButtonRef.current;
    if (showingRows && keyboardRefresh && button && document.activeElement === button) {
      button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [showingRows, keyboardRefresh]);

  useLayoutEffect(() => {
    // A replacement page can still have rows after the focused Run disappears.
    const previousControl = focusedControlRef.current;
    if (!previousControl || previousControl.isConnected) return;
    focusedControlRef.current = null;
    if (
      (document.activeElement === document.body || document.activeElement === null) &&
      refreshButtonRef.current !== null &&
      !refreshButtonRef.current.disabled
    ) {
      refreshButtonRef.current.focus();
    }
  }, [showingRows, page]);

  return (
    <section
      className={styles.section}
      aria-labelledby="briefing-receipts-heading"
      onFocus={(event) => {
        if (event.target instanceof HTMLElement) {
          focusedControlRef.current = event.target;
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          focusedControlRef.current = null;
        }
      }}
    >
      <h2 id="briefing-receipts-heading" className={styles.heading}>
        Recent Receipts
      </h2>
      <p className={styles.body}>
        Preflight checks whether Beacon would allow the checks to run. It does not run them or
        confirm that they can start. Only individual results tell you whether the checks passed.
      </p>

      {failure ? (
        <p className={styles.body} role="status">
          Recent Receipts could not be read. {failure}
        </p>
      ) : loading ? (
        <p className={styles.body} role="status">
          Loading Receipts
        </p>
      ) : freshness !== "current" || !page ? null : shown.length === 0 ? (
        <p className={styles.body} role="status">
          {/* The window is over RUNS, so an empty list is not an empty
              Workspace: Runs in this window may have recorded no Receipt, and
              older Runs may exist beyond it. Only a reading that saw every Run
              and found no Receipt has earned the absolute sentence. */}
          {page.moreRunsExist || windowRuns(page) > 0
            ? "No check Receipts to display."
            : "No Receipts yet."}
        </p>
      ) : (
        <>
          <p className={styles.truncation}>
            Most recently started Runs first. Ties sort by descending Run ID. Adjacent Runs may be
            unrelated.
          </p>
          {page.receipts.length > RECENT_RECEIPT_LIMIT ? (
            <div className={styles.actions}>
              <Button
                size="small"
                disabledFocusable={disabled || offset === 0}
                onClick={() => {
                  if (!disabled && offset > 0) setPosition({ page, offset: offset - RECENT_RECEIPT_LIMIT });
                }}
              >
                Newer Receipts
              </Button>
              <Button
                size="small"
                disabledFocusable={disabled || end === page.receipts.length}
                onClick={() => {
                  if (!disabled && end < page.receipts.length) setPosition({ page, offset: end });
                }}
              >
                Older Receipts
              </Button>
              <span className={styles.body} role="status">
                {shown.length === 1
                  ? `Showing Receipt ${end} of ${page.receipts.length} in this reading.`
                  : `Showing Receipts ${offset + 1}–${end} of ${page.receipts.length} in this reading.`}
              </span>
            </div>
          ) : null}
          <details className={mergeClasses(styles.details, styles.finder)}>
            <summary>Find Receipt by Run ID</summary>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                findReceipt();
              }}
            >
              <Field label="Full Run ID" className={styles.runField}>
                <Input
                  type="search"
                  aria-describedby="receipt-search-message"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={disabled}
                  value={query}
                  onChange={(_, data) => setPosition({ page, offset, query: data.value })}
                />
              </Field>
              <Button type="submit" disabled={disabled}>Find Receipt</Button>
            </form>
            <div id="receipt-search-message" aria-live="polite" aria-atomic="true" className={styles.body}>
              {current && position.notice}
            </div>
          </details>
          <ul className={styles.list} aria-label="Recent Receipts">
            {shown.map((receipt) => (
              <li key={receipt.runId} className={styles.row}>
                <div>
                  <p className={styles.outcome}>{outcomeLine(receipt)}</p>
                  <p className={styles.detail}>
                    {receipt.projectName} · Started {renderInstant(receipt.startedAtMs)}
                  </p>
                </div>
                {/* The Project is identified to the caller by the id the Receipt carries, never by
                    the name shown beside it: two Projects may share a display name, and a control
                    that navigated by name would be undetectably wrong for one of them. The
                    accessible name still says which Project, because a row of identical "Open"
                    buttons tells a screen reader nothing. */}
                <Button
                  size="small"
                  disabled={disabled}
                  aria-describedby={`receipt-run-${receipt.runId}`}
                  onClick={() => onOpenProject(receipt.projectId)}
                >
                  Open {receipt.projectName} Project
                </Button>
                <details
                  className={styles.details}
                  ref={current && position.match === receipt.runId ? matchedDetails : undefined}
                >
                  <summary title={receipt.runId}>
                    Receipt details ·{" "}
                    <span className={styles.identity} id={`receipt-run-${receipt.runId}`}>
                      Run {runLabel(receipt.runId, page.receipts)}
                    </span>
                  </summary>
                  <dl className={styles.facts}>
                    <dt>Run ID</dt>
                    <dd>{receipt.runId}</dd>
                    <dt>Project ID</dt>
                    <dd>{receipt.projectId}</dd>
                    <dt>Receipt version</dt>
                    <dd>{receipt.version}</dd>
                    <dt>Started (UTC)</dt>
                    <dd>{renderInstant(receipt.startedAtMs)}</dd>
                    <dt>Ended (UTC)</dt>
                    <dd>{renderInstant(receipt.endedAtMs)}</dd>
                    <dt>Recorded (UTC)</dt>
                    <dd>{renderInstant(receipt.recordedAtMs)}</dd>
                  </dl>
                </details>
              </li>
            ))}
          </ul>
        </>
      )}

      {showingCurrentPage ? (
        <p className={styles.truncation}>{describeReading(page)}</p>
      ) : null}

      <div className={styles.actions}>
        <Button
          ref={refreshButtonRef}
          size="small"
          disabled={disabled || loading}
          // Native disabled drops keyboard focus in WebKit. Keep only the
          // focused keyboard activation in place, without refocusing on reply.
          disabledFocusable={loading && keyboardRefresh && !disabled}
          onBlur={() => setKeyboardRefresh(false)}
          onClick={(event) => {
            if (disabled || loading) return;
            setKeyboardRefresh(event.detail === 0 && document.activeElement === event.currentTarget);
            onRefresh();
          }}
        >
          {loading ? "Refreshing…" : "Refresh Receipts"}
        </Button>
        {!failure && !loading && freshness !== "current" ? (
          <p className={styles.body} role="status">
            {freshnessNotice(freshness)}
          </p>
        ) : null}
      </div>
    </section>
  );
}
