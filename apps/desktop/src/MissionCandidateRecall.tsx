import { Button, makeStyles, tokens } from "@fluentui/react-components";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { APPENDIX_REQUEST_LABEL } from "./MissionOutcomePreparation";
import { OutcomeCandidateDocument } from "./OutcomeCandidateDocument";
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

/** The parent keys this view by Mission and preparation generation. Lock removes the Mission
 *  view entirely, so a later unlock starts both reads and selection from a fresh lifetime. */
export function MissionCandidateRecall({ missionId }: { missionId: string }): React.JSX.Element {
  const styles = useStyles();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const returnTarget = useRef<HTMLButtonElement>(null);
  const [list, setList] = useState<CandidateList>({ status: "loading" });
  const [selected, setSelected] = useState<PreparedOutcomeCandidate | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const afterManifestDigest = cursors.at(-1) ?? null;
  const next = list.status === "loaded" ? list.page.nextAfterManifestDigest : null;

  // Only explicit Return captures a button. Wait for the document and preview to
  // collapse before positioning it in the shorter page.
  useLayoutEffect(() => {
    const target = returnTarget.current;
    returnTarget.current = null;
    if (selected !== null || !target?.isConnected) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [selected]);

  function moveToPage(nextCursors: (string | null)[]): void {
    setSelected(null);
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
      {list.status === "loading" && <p role="status">Looking up prepared candidates…</p>}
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
      {list.status === "loaded" &&
        (list.page.candidates.length === 0 ? (
          <p>
            {afterManifestDigest === null
              ? "No candidates have been prepared for this Mission."
              : "No more candidates were found for this Mission."}
          </p>
        ) : (
          <ul className={styles.list}>
            {list.page.candidates.map((candidate) => {
              const request = APPENDIX_REQUEST_LABEL[candidate.appendixRequest];
              const mode =
                candidate.appendixMode === "included" ? "appendix included" : "appendix not included";
              const isSelected = selected?.manifestId === candidate.manifestId;
              return (
                <li key={candidate.manifestId}>
                  <Button
                    ref={isSelected ? selectedButton : null}
                    aria-label={`Select candidate: ${request}, ${mode}, manifest ${candidate.manifestDigest.value}`}
                    aria-pressed={isSelected}
                    appearance={isSelected ? "primary" : "secondary"}
                    onClick={() => setSelected(candidate)}
                  >
                    Select candidate: {request}, {mode}
                  </Button>{" "}
                  Manifest{" "}
                  <span className={styles.fingerprint}>{candidate.manifestDigest.value}</span>
                </li>
              );
            })}
          </ul>
        ))}
      {cursors.length > 1 && (
        <Button disabled={list.status === "loading"} onClick={() => moveToPage(cursors.slice(0, -1))}>
          Previous candidate page
        </Button>
      )}
      {next !== null && (
        <Button onClick={() => moveToPage([...cursors, next])}>Next candidate page</Button>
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
          <OutcomeCandidateDocument key={selected.manifestId} receipt={selected}>
            <ReviewPreview candidate={selected} />
          </OutcomeCandidateDocument>
          <Button
            onClick={() => {
              returnTarget.current = selectedButton.current;
              setSelected(null);
            }}
          >
            Return to candidate list
          </Button>
        </>
      )}
    </section>
  );
}
