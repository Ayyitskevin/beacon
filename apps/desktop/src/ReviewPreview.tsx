import { Button, makeStyles, tokens } from "@fluentui/react-components";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import {
  type CandidateReviewPreview,
  type PreparedOutcomeCandidate,
  type ReviewPreviewReviewer,
  describeLocalAccountError,
  loadCandidateReviewPreview,
} from "./session";

const useStyles = makeStyles({
  digest: { fontFamily: tokens.fontFamilyMonospace, overflowWrap: "anywhere" },
  reviewerOptions: { minWidth: 0 },
  reviewerChoice: {
    display: "flex",
    alignItems: "baseline",
    columnGap: tokens.spacingHorizontalS,
    overflowWrap: "anywhere",
  },
});

const REFUSALS: Record<string, string> = {
  outcome_candidate_not_found: "This candidate is no longer available in this Workspace.",
  review_mission_mismatch: "This candidate belongs to a different Mission.",
  review_self_refused: "The candidate’s author cannot be selected as the independent reviewer.",
  review_reviewer_not_admitted: "The selected Resident was not admitted as a reviewer for this Mission.",
  review_evidence_unavailable: "Beacon could not verify the local evidence for this preview.",
};

const FORWARDED_CODES: ReadonlySet<string> = new Set([
  "not_authenticated",
  "authentication_failed",
  "authentication_throttled",
  "credential_disabled",
  "invalid_session_timeout",
  "account_service_unavailable",
  "local_request_failed",
]);

const GAPS: Record<ReviewPreviewReviewer["gaps"][number], string> = {
  resident_not_active: "The Resident is not active.",
  configuration_cleared: "The Resident’s configuration was cleared.",
  configuration_changed: "The Resident’s current configuration differs from the admitted one.",
  missing_artifact_evaluate: "The current configuration lacks the Evaluation capability.",
  activation_superseded: "A newer model activation superseded the recorded one.",
  activation_inactive: "The recorded model activation is inactive.",
};

function codeOf(error: unknown): string | undefined {
  const code =
    typeof error === "object" && error !== null && !Array.isArray(error)
      ? (error as Record<string, unknown>).code
      : undefined;
  return typeof code === "string" ? code : undefined;
}

function explainFailure(error: unknown): string {
  const code = codeOf(error);
  if (code !== undefined && Object.hasOwn(REFUSALS, code)) return REFUSALS[code];
  if (code !== undefined && FORWARDED_CODES.has(code)) {
    return describeLocalAccountError(error);
  }
  return "Beacon could not verify the review preview.";
}

type PreviewRead =
  | { status: "loading" }
  | { status: "unavailable"; message: string; incompleteLocalRead: boolean }
  | { status: "verified"; preview: CandidateReviewPreview };

function usePreview(
  candidate: PreparedOutcomeCandidate,
  reviewerId: string | null,
  onRetry: () => void,
) {
  const [read, setRead] = useState<PreviewRead>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setRead({ status: "loading" });
    loadCandidateReviewPreview(candidate, reviewerId).then(
      (preview) => {
        if (active) setRead({ status: "verified", preview });
      },
      (error: unknown) => {
        if (active) {
          setRead({
            status: "unavailable",
            message: explainFailure(error),
            incompleteLocalRead: codeOf(error) === "local_request_failed",
          });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [candidate, reviewerId, attempt]);

  function retry() {
    if (read.status === "loading") return;
    onRetry();
    setRead({ status: "loading" });
    setAttempt((current) => current + 1);
  }
  return { read, retry };
}

function ReadStatus({
  read,
  retry,
  context,
  targetScope,
  includeHistoryNote = false,
}: ReturnType<typeof usePreview> & {
  context: ReactNode;
  targetScope: string;
  includeHistoryNote?: boolean;
}) {
  if (read.status === "loading") return <p role="status">Checking local review evidence…</p>;
  if (read.status === "verified") return null;
  const guidance = read.incompleteLocalRead
    ? `The local preview read did not complete, so the verification outcome is unknown. This preview did not request a review. Retry checks ${targetScope} locally.`
    : `This preview did not request a review. Retry checks ${targetScope} locally.`;
  const historyNote = read.incompleteLocalRead
    ? "Prior review request history could not be checked because the local preview did not complete."
    : "Prior review request history could not be checked because this preview could not be verified.";
  return (
    <>
      <p>{context}</p>
      <p role="alert">{read.message}</p>
      <p>{guidance}</p>
      {includeHistoryNote && <p>{historyNote}</p>}
      <Button onClick={retry}>Retry review preview</Button>
    </>
  );
}

function SelectedPreview({
  candidate,
  selectedReviewer,
  onRetry,
}: {
  candidate: PreparedOutcomeCandidate;
  selectedReviewer: ReviewPreviewReviewer;
  onRetry: () => void;
}) {
  const styles = useStyles();
  const result = usePreview(candidate, selectedReviewer.residentId, onRetry);
  if (result.read.status !== "verified") {
    return (
      <ReadStatus
        {...result}
        context={
          <>
            Preview failed for prospective reviewer {selectedReviewer.name} ·{" "}
            <span className={styles.digest}>{selectedReviewer.residentId}</span>.
          </>
        }
        targetScope="this same candidate and reviewer"
      />
    );
  }
  const { preview } = result.read;
  const reviewer = preview.reviewers.find((entry) => entry.residentId === selectedReviewer.residentId);
  if (reviewer === undefined) return null;

  return (
    <>
      <p>Prospective reviewer {reviewer.name}</p>
      <p>Current eligibility has not been measured.</p>
      {reviewer.gaps.length === 0 ? (
        <p>No gaps were found in the records checked.</p>
      ) : (
        <ul aria-label="Recorded reviewer gaps">
          {reviewer.gaps.map((gap) => <li key={gap}>{GAPS[gap]}</li>)}
        </ul>
      )}
      <dl>
        <dt>Admitted reviewer configuration</dt>
        <dd className={styles.digest}>{reviewer.admittedConfigurationId}</dd>
        <dt>Current reviewer configuration</dt>
        <dd className={styles.digest}>{reviewer.currentConfigurationId}</dd>
        <dt>Preview evidence SHA-256</dt>
        <dd className={styles.digest}>{preview.evidenceDigest.value}</dd>
        <dt>Draft rubric</dt>
        <dd>{preview.rubric.id} · version {preview.rubric.version}</dd>
        <dt>Draft rubric SHA-256</dt>
        <dd className={styles.digest}>{preview.rubric.digest.value}</dd>
      </dl>
      <p>This summary covers the local records listed below. Other sources are outside this preview.</p>
      <details>
        <summary>Selected local evidence ({preview.evidence.length} records)</summary>
        <ul>
          {preview.evidence.map((record) => (
            <li key={`${record.kind}/${record.recordIdentity}`}>
              {record.kind.replaceAll("_", " ")} · {record.byteCount} bytes ·{" "}
              <span className={styles.digest}>{record.recordIdentity} · {record.sha256}</span>
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

function ReviewPreviewPicker({
  candidate,
  onRetry,
}: {
  candidate: PreparedOutcomeCandidate;
  onRetry: () => void;
}) {
  const styles = useStyles();
  const reviewerGroup = useId();
  const result = usePreview(candidate, null, onRetry);
  const [reviewerId, setReviewerId] = useState("");
  if (result.read.status !== "verified") {
    return (
      <ReadStatus
        {...result}
        context={
          <>
            Preview failed for candidate manifest{" "}
            <span className={styles.digest}>{candidate.manifestDigest.value}</span>.
          </>
        }
        targetScope="this same candidate"
        includeHistoryNote
      />
    );
  }
  const { preview } = result.read;
  const selectedReviewer = preview.reviewers.find((entry) => entry.residentId === reviewerId) ?? null;
  return (
    <>
      <dl>
        <dt>Previewed candidate manifest</dt>
        <dd className={styles.digest}>{preview.manifestDigest.value}</dd>
        <dt>Candidate Artifact SHA-256</dt>
        <dd className={styles.digest}>{preview.candidateArtifactDigest.value}</dd>
        <dt>Candidate content SHA-256</dt>
        <dd className={styles.digest}>{preview.candidateContentDigest.value}</dd>
        <dt>Prior review sends</dt>
        <dd>
          {preview.requestHistory === "none_recorded_sending_unavailable" ? (
            <>
              <p>
                This ordinary Beacon installation cannot send review requests and has no request or
                disclosure authority for this Workspace.
              </p>
              <p>
                At the time of this verified candidate read, no review requests are recorded for
                this candidate in this Workspace.
              </p>
              <p>
                This reflects this Workspace’s local store at that read only, not continuous
                monitoring or another store; Beacon cannot prove whether this candidate was shared,
                sent, or reviewed outside Beacon.
              </p>
            </>
          ) : preview.requestHistory === "history_unavailable_sending_unavailable" ? (
            <>
              <p>
                This ordinary Beacon installation cannot send review requests and has no request or
                disclosure authority for this Workspace.
              </p>
              <p>
                Prior review request history for this candidate is unavailable in this preview
                because this Workspace store contains unverified request or model-invocation
                records for this Mission.
              </p>
              <p>
                Beacon cannot confirm from this preview whether a review request was previously
                recorded or sent, and cannot rule out external delivery.
              </p>
            </>
          ) : (
            <>
              <p>Prior review request history for this candidate is unavailable in this preview.</p>
              <p>
                Beacon cannot confirm from this preview whether a review request was previously
                recorded or sent, and cannot rule out external delivery.
              </p>
            </>
          )}
        </dd>
      </dl>
      <p>Evidence stays in this Workspace. This preview creates no review request.</p>
      <p>Still to establish before a review</p>
      <ul>
        <li>Request and disclosure authority</li>
        <li>Approved rubric and review profile</li>
        <li>Provider identity and reachability</li>
      </ul>
      <p>The review packet is withheld.</p>
      {preview.reviewers.length === 0 ? (
        <p>This Mission has no recorded non-author reviewers.</p>
      ) : (
        <>
          <fieldset className={styles.reviewerOptions}>
            <legend>Prospective reviewer</legend>
            <label className={styles.reviewerChoice}>
              <input type="radio" name={reviewerGroup} checked={reviewerId === ""} onChange={() => setReviewerId("")} />
              <span>No reviewer selected</span>
            </label>
            {preview.reviewers.map((reviewer) => (
              <label key={reviewer.residentId} className={styles.reviewerChoice}>
                <input
                  type="radio"
                  name={reviewerGroup}
                  checked={reviewerId === reviewer.residentId}
                  onChange={() => setReviewerId(reviewer.residentId)}
                />
                <span>{reviewer.name} · {reviewer.residentId}</span>
              </label>
            ))}
          </fieldset>
          {selectedReviewer !== null && (
            <SelectedPreview
              key={selectedReviewer.residentId}
              candidate={candidate}
              selectedReviewer={selectedReviewer}
              onRetry={onRetry}
            />
          )}
        </>
      )}
    </>
  );
}

export function ReviewPreview({ candidate }: { candidate: PreparedOutcomeCandidate }) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const candidateKey = `${candidate.missionId}/${candidate.manifestDigest.value}`;
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const open = openedFor === candidateKey;

  useEffect(() => {
    setOpenedFor((current) => (current === candidateKey ? current : null));
  }, [candidateKey]);

  return (
    <section aria-labelledby={headingId}>
      <h6 ref={headingRef} id={headingId} tabIndex={-1}>
        Independent review preview
      </h6>
      <Button
        ref={toggleRef}
        aria-expanded={open}
        onClick={() => {
          setOpenedFor(open ? null : candidateKey);
          if (open) toggleRef.current?.focus();
        }}
      >
        {open ? "Close review preview" : "Preview independent review"}
      </Button>
      {open && (
        <ReviewPreviewPicker
          key={candidateKey}
          candidate={candidate}
          onRetry={() => headingRef.current?.focus()}
        />
      )}
    </section>
  );
}
