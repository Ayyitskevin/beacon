import { Button, makeStyles, shorthands, tokens } from "@fluentui/react-components";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { APPENDIX_REQUEST_LABEL } from "./MissionOutcomePreparation";
import { OutcomeCandidateDocument } from "./OutcomeCandidateDocument";
import type { CompletionObservation } from "./ProjectMissions";
import { ReviewPreview } from "./ReviewPreview";
import {
  type OutcomeCandidatePage,
  type PreparedOutcomeCandidate,
  describeLocalAccountError,
  listOutcomeCandidates,
} from "./session";

const useStyles = makeStyles({
  list: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    paddingInlineStart: tokens.spacingHorizontalXXL,
  },
  pair: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 17rem), 1fr))",
    gap: tokens.spacingHorizontalM,
    marginBottom: tokens.spacingVerticalM,
  },
  record: {
    minWidth: 0,
    userSelect: "text",
    backgroundColor: tokens.colorNeutralBackground1,
    ...shorthands.padding(tokens.spacingVerticalS, tokens.spacingHorizontalM),
    "& dd": { margin: 0, marginBottom: tokens.spacingVerticalS },
    "& dt": { color: tokens.colorNeutralForeground2 },
  },
  fingerprint: { fontFamily: tokens.fontFamilyMonospace, overflowWrap: "anywhere" },
});

type CandidateList =
  | { status: "loading" }
  | { status: "unavailable"; message: string }
  | { status: "loaded"; page: OutcomeCandidatePage };

const ACCOUNT_OR_MISSION_FAILURES: ReadonlySet<string> = new Set([
  "not_authenticated",
  "authentication_failed",
  "authentication_throttled",
  "credential_disabled",
  "invalid_session_timeout",
  "account_service_unavailable",
  "local_request_failed",
  "mission_not_found",
  "mission_unavailable",
]);

function recallError(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (typeof code === "string" && ACCOUNT_OR_MISSION_FAILURES.has(code)) {
    return describeLocalAccountError(error);
  }
  if (code === "outcome_candidate_not_found") {
    return "This candidate page is no longer available. Return to the previous page.";
  }
  return "Beacon could not verify the prepared candidates for this Mission.";
}

function CandidateRecord({ label, candidate }: { label: string; candidate: PreparedOutcomeCandidate }) {
  const styles = useStyles();
  const headingId = useId();
  return (
    <div className={styles.record} role="group" aria-labelledby={headingId}>
      <h6 id={headingId}>{label}</h6>
      <p>
        {APPENDIX_REQUEST_LABEL[candidate.appendixRequest]} ·{" "}
        {candidate.appendixMode === "included" ? "Appendix included" : "Appendix not included"}
      </p>
      <dl>
        <dt>Manifest SHA-256</dt>
        <dd className={styles.fingerprint}>{candidate.manifestDigest.value}</dd>
        <dt>Artifact SHA-256</dt>
        <dd className={styles.fingerprint}>{candidate.candidateArtifactDigest.value}</dd>
        <dt>Content SHA-256 · {candidate.candidateContentBytes} bytes</dt>
        <dd className={styles.fingerprint}>{candidate.candidateContentDigest.value}</dd>
      </dl>
    </div>
  );
}

function CandidateComparison({ selected, other, completion, onClose }: {
  selected: PreparedOutcomeCandidate;
  other: PreparedOutcomeCandidate;
  completion?: CompletionObservation;
  onClose: () => void;
}) {
  const styles = useStyles();
  const headingId = useId();
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const section = panel.current;
    if (!section) return;
    section.focus({ preventScroll: true });
    // At narrow widths the records stack. Keep the heading in view on entry.
    const block = section.getBoundingClientRect().height > window.innerHeight ? "start" : "center";
    section.scrollIntoView?.({ block, inline: "nearest" });
  }, [other]);

  const sameArtifact = selected.candidateArtifactDigest.value === other.candidateArtifactDigest.value;
  const content = selected.candidateContentDigest.value !== other.candidateContentDigest.value
    ? "Recorded content digests differ."
    : selected.candidateContentBytes === other.candidateContentBytes
      ? "Recorded content digest and size match."
      : "Recorded content digests match but the sizes disagree.";
  return (
    <section ref={panel} tabIndex={-1} aria-labelledby={headingId}>
      <h5 id={headingId}>Candidate comparison</h5>
      <p>Different manifests. {sameArtifact ? "Artifact digests match." : "Artifact digests differ."} {content}</p>
      <p>You can read both saved documents. The review preview applies only to the selected candidate.</p>
      <div className={styles.pair}>
        <CandidateRecord label="Selected candidate" candidate={selected} />
        <CandidateRecord label="Comparison candidate" candidate={other} />
      </div>
      <Button onClick={onClose}>Close comparison</Button>
      <OutcomeCandidateDocument key={other.manifestId} receipt={other} completion={completion} comparison />
    </section>
  );
}

/** The parent keys this view by Mission and preparation generation. Lock removes the Mission
 *  view entirely, so a later unlock starts both reads and selection from a fresh lifetime. */
export function MissionCandidateRecall({ missionId, completion }: {
  missionId: string;
  completion?: CompletionObservation;
}): React.JSX.Element {
  const styles = useStyles();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const returnTarget = useRef<HTMLButtonElement>(null);
  const [list, setList] = useState<CandidateList>({ status: "loading" });
  const [selected, setSelected] = useState<PreparedOutcomeCandidate | null>(null);
  const [comparison, setComparison] = useState<PreparedOutcomeCandidate | null>(null);
  const comparisonButton = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const afterManifestDigest = cursors.at(-1) ?? null;
  const next = list.status === "loaded" ? list.page.nextAfterManifestDigest : null;

  const count = list.status === "loaded" ? list.page.candidates.length : 0;
  let notice = "";
  if (list.status === "loading") {
    notice = "Looking up prepared candidates…";
  } else if (list.status === "loaded") {
    if (count === 0) {
      notice = afterManifestDigest === null
        ? "No candidates were found for this Mission at the last check."
        : "No more candidates were found for this Mission.";
    } else if (attempt > 0) {
      notice = `${count} candidate${count === 1 ? "" : "s"} on this page.`;
    }
  }

  // Only explicit Return or Close captures a button. Wait for the panel to collapse
  // before positioning that control in the shorter page.
  useLayoutEffect(() => {
    const target = returnTarget.current;
    returnTarget.current = null;
    if (!target?.isConnected) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [selected, comparison]);

  function select(candidate: PreparedOutcomeCandidate | null) {
    setComparison(null);
    setSelected(candidate);
  }

  function moveToPage(nextCursors: (string | null)[]): void {
    select(null);
    setList({ status: "loading" });
    setCursors(nextCursors);
    heading.current?.focus();
  }

  useEffect(() => {
    let active = true;
    listOutcomeCandidates(missionId, afterManifestDigest).then(
      (page) => {
        if (active) setList({ status: "loaded", page });
      },
      (error: unknown) => {
        if (active) setList({ status: "unavailable", message: recallError(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [missionId, afterManifestDigest, attempt]);

  return (
    <section aria-labelledby={headingId}>
      <h4 ref={heading} id={headingId} tabIndex={-1}>
        Prepared candidates
      </h4>
      {notice && <p role="status">{notice}</p>}
      {list.status === "unavailable" && (
        <>
          <p role="alert">{list.message}</p>
          <Button
            onClick={() => {
              setList({ status: "loading" });
              setAttempt((current) => current + 1);
            }}
          >
            Retry candidate lookup
          </Button>
        </>
      )}
      {list.status === "loaded" && count > 0 && (
          <ul className={styles.list}>
            {list.page.candidates.map((candidate) => {
              const request = APPENDIX_REQUEST_LABEL[candidate.appendixRequest];
              const mode =
                candidate.appendixMode === "included" ? "appendix included" : "appendix not included";
              const isSelected = selected?.manifestId === candidate.manifestId;
              const comparing = comparison?.manifestId === candidate.manifestId;
              return (
                <li key={candidate.manifestId}>
                  <Button
                    ref={isSelected ? selectedButton : null}
                    aria-label={`Select candidate: ${request}, ${mode}, manifest ${candidate.manifestDigest.value}`}
                    aria-pressed={isSelected}
                    appearance={isSelected ? "primary" : "secondary"}
                    onClick={() => select(candidate)}
                  >
                    Select candidate: {request}, {mode}
                  </Button>{" "}
                  {selected && !isSelected && (
                    <Button
                      ref={comparing ? comparisonButton : null}
                      aria-label={`Compare with selection: ${request}, ${mode}, manifest ${candidate.manifestDigest.value}`}
                      aria-expanded={comparing}
                      onClick={() => setComparison(comparing ? null : candidate)}
                    >
                      Compare with selection
                    </Button>
                  )}{" "}
                  Manifest{" "}
                  <span className={styles.fingerprint}>{candidate.manifestDigest.value}</span>
                </li>
              );
            })}
          </ul>
      )}
      {list.status === "loaded" && selected === null && (
        <Button
          onClick={() => {
            moveToPage([null]);
            setAttempt((current) => current + 1);
          }}
        >
          Refresh prepared candidates
        </Button>
      )}
      {cursors.length > 1 && (
        <Button disabled={list.status === "loading"} onClick={() => moveToPage(cursors.slice(0, -1))}>
          Previous candidate page
        </Button>
      )}
      {next !== null && (
        <Button onClick={() => moveToPage([...cursors, next])}>Next candidate page</Button>
      )}
      {selected && comparison && (
        <CandidateComparison
          selected={selected}
          other={comparison}
          completion={comparison.missionId === missionId ? completion : undefined}
          onClose={() => {
            returnTarget.current = comparisonButton.current;
            setComparison(null);
          }}
        />
      )}
      {selected !== null && (
        <>
          <dl>
            <dt>Selected manifest fingerprint</dt>
            <dd className={styles.fingerprint}>{selected.manifestDigest.value}</dd>
            <dt>Recorded content SHA-256</dt>
            <dd className={styles.fingerprint}>{selected.candidateContentDigest.value}</dd>
            <dt>Recorded content size</dt>
            <dd>{selected.candidateContentBytes} bytes</dd>
          </dl>
          <OutcomeCandidateDocument
            key={selected.manifestId}
            receipt={selected}
            completion={selected.missionId === missionId ? completion : undefined}
          >
            <ReviewPreview candidate={selected} />
          </OutcomeCandidateDocument>
          <Button
            onClick={() => {
              returnTarget.current = selectedButton.current;
              select(null);
            }}
          >
            Return to candidate list
          </Button>
        </>
      )}
    </section>
  );
}
