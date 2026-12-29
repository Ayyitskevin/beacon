import { Button, makeStyles, shorthands, tokens } from "@fluentui/react-components";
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
  blocker: {
    ...shorthands.margin(tokens.spacingVerticalM, 0),
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    ...shorthands.borderLeft(tokens.strokeWidthThicker, "solid", tokens.colorPaletteDarkOrangeBorderActive),
    backgroundColor: tokens.colorNeutralBackground2,
  },
  headline: { fontSize: tokens.fontSizeBase400, fontWeight: tokens.fontWeightSemibold },
  line: { margin: 0, marginTop: tokens.spacingVerticalXS, maxWidth: "72ch" },
  detail: { marginTop: tokens.spacingVerticalM, overflowWrap: "anywhere" },
  reviewerOptions: { minWidth: 0, marginTop: tokens.spacingVerticalM },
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

const RECORD_LABELS: Record<CandidateReviewPreview["evidence"][number]["kind"], string> = {
  candidate_artifact: "Candidate Artifact",
  candidate_content: "Exact document content",
  completion: "Mission completion",
  manifest: "Candidate manifest",
  mission: "Mission record",
  policy: "Mission impact classification",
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
    if (read.status === "unavailable") onRetry();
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
}: {
  read: PreviewRead;
  retry?: () => void;
  context: ReactNode;
  targetScope: string;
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
      <p>{historyNote}</p>
      <p>This read failure gives no Evaluation verdict.</p>
      {retry && <Button onClick={retry}>Retry review preview</Button>}
    </>
  );
}

function RequestHistory({ history }: { history: CandidateReviewPreview["requestHistory"] }) {
  return (
    <div role="group" aria-label="Prior review sends">
      <p><strong>Prior review sends</strong></p>
      {history !== "history_unavailable" && (
        <p>
          This ordinary Beacon installation cannot send review requests and has no request or
          disclosure authority for this Workspace.
        </p>
      )}
      {history === "none_recorded_sending_unavailable" ? (
        <>
          <p>
            At the time of this verified candidate read, no review requests are recorded for
            this candidate in this Workspace.
          </p>
          <p>
            This snapshot covers this Workspace only. Beacon cannot tell whether anyone later
            sent a request or shared or reviewed the candidate outside Beacon.
          </p>
        </>
      ) : (
        <>
          {history === "history_unavailable_sending_unavailable" ? (
            <p>
              Prior review request history for this candidate is unavailable in this preview
              because local Mission or Project records cannot establish what happened to this candidate.
            </p>
          ) : (
            <p>Prior review request history for this candidate is unavailable in this preview.</p>
          )}
          <p>
            Beacon cannot confirm from this preview whether a review request was previously
            recorded or sent, and cannot rule out external delivery.
          </p>
        </>
      )}
    </div>
  );
}

function PreviewSources({ preview }: { preview: CandidateReviewPreview }) {
  const styles = useStyles();
  return (
    <>
      <details className={styles.detail}>
        <summary>
          {preview.prospectiveReviewerId === null ? "Candidate evidence" : "Selected local evidence"}{" "}
          ({preview.evidence.length} records)
        </summary>
        <p>Each entry shows its size, record identity and SHA-256 digest. These identify the inputs to the preview.</p>
        <ul>
          {preview.evidence.map((record) => (
            <li key={record.kind}>
              <strong>{RECORD_LABELS[record.kind]}</strong> · {record.byteCount} bytes
              <div className={styles.digest}>{record.recordIdentity} · {record.sha256}</div>
            </li>
          ))}
        </ul>
      </details>
      <details className={styles.detail}>
        <summary>What would show that a reviewer acted?</summary>
        <p>
          The local preview identifies the candidate and excludes its author from the reviewer list.
          Selecting a name only inspects records.
        </p>
        <ul>
          <li>Verify that the reviewer was independent of the work and authorized for this exact candidate.</li>
          <li>Match the reviewer’s Run, Invocation and Receipt to the same document and approved rubric.</li>
          <li>Check the original findings and any dissent against the Evaluation and its sources.</li>
        </ul>
        <p>These records of a reviewer’s work are outside this preview.</p>
      </details>
      <dl>
        <dt>{preview.prospectiveReviewerId === null ? "Candidate preview" : "Reviewer preview"} evidence SHA-256</dt>
        <dd className={styles.digest}>{preview.evidenceDigest.value}</dd>
        <dt>Draft rubric</dt>
        <dd>{preview.rubric.id} · version {preview.rubric.version}</dd>
        <dt>Draft rubric SHA-256</dt>
        <dd className={styles.digest}>{preview.rubric.digest.value}</dd>
      </dl>
      <p className={styles.line}>The preview digest excludes request history.</p>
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
  const { read, retry } = usePreview(candidate, selectedReviewer.residentId, onRetry);
  // Keep one control mounted so a keyboard refresh retains focus through loading and failure.
  const action = (
    <Button disabledFocusable={read.status === "loading"} onClick={retry}>
      {read.status === "unavailable" ? "Retry review preview" : "Refresh reviewer evidence"}
    </Button>
  );
  if (read.status !== "verified") {
    return (
      <>
        {action}
        <ReadStatus
          read={read}
          context={
            <>
              Preview failed for prospective reviewer {selectedReviewer.name} ·{" "}
              <span className={styles.digest}>{selectedReviewer.residentId}</span>.
            </>
          }
          targetScope="this same candidate and reviewer"
        />
      </>
    );
  }
  const { preview } = read;
  const reviewer = preview.reviewers.find((entry) => entry.residentId === selectedReviewer.residentId);
  if (reviewer === undefined) return null;

  return (
    <>
      {action}
      <p role="status">
        <strong>Prospective reviewer {reviewer.name}</strong>
        {" · "}{reviewer.gaps.length === 1 ? "1 recorded gap" : `${reviewer.gaps.length} recorded gaps`}
      </p>
      {reviewer.gaps.length === 0 ? (
        <p>No gaps were found in the records checked.</p>
      ) : (
        <ul aria-label="Recorded reviewer gaps">
          {reviewer.gaps.map((gap) => <li key={gap}>{GAPS[gap]}</li>)}
        </ul>
      )}
      <p>Current eligibility has not been measured.</p>
      <p>These checks compare the Mission’s reviewer admission with local Resident and model records.</p>
      <dl>
        <dt>Admitted reviewer configuration</dt>
        <dd className={styles.digest}>{reviewer.admittedConfigurationId}</dd>
        <dt>Current reviewer configuration</dt>
        <dd className={styles.digest}>{reviewer.currentConfigurationId}</dd>
      </dl>
      <PreviewSources preview={preview} />
      <RequestHistory history={preview.requestHistory} />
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
  // A cleared selection must not restore an older claim about request history.
  const [reviewerId, setReviewerId] = useState<string | null>(null);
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
      />
    );
  }
  const { preview } = result.read;
  const selectedReviewer = preview.reviewers.find((entry) => entry.residentId === reviewerId) ?? null;
  return (
    <>
      <div className={styles.blocker} role="group" aria-label="Why review is unavailable">
        <div className={styles.headline}>Why review is unavailable</div>
        <p className={styles.line}>
          <strong>Request and disclosure authority</strong> is missing. The local preview shows no
          permission to ask a reviewer or share this candidate.
        </p>
        <p className={styles.line}>The review packet is withheld.</p>
        <p className={styles.line}>This preview reports no Evaluation verdict.</p>
      </div>
      <p className={styles.line}>
        The local preview shows a draft rubric. This preview cannot establish approval of the rubric
        or review profile. Provider identity and reachability remain unchecked.
      </p>
      <p className={styles.line}>Evidence stays in this Workspace. This preview creates no review request.</p>
      {preview.reviewers.length === 0 ? (
        <p>This Mission has no recorded non-author reviewers.</p>
      ) : (
        <>
          <fieldset className={styles.reviewerOptions}>
            <legend>Prospective reviewer</legend>
            <label className={styles.reviewerChoice}>
              <input type="radio" name={reviewerGroup} checked={!reviewerId} onChange={() => setReviewerId("")} />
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
      {selectedReviewer === null && <PreviewSources preview={preview} />}
      {reviewerId === null && <RequestHistory history={preview.requestHistory} />}
      {reviewerId === "" && <p>Close and reopen this preview to check request history again.</p>}
      <dl>
        <dt>Previewed candidate manifest</dt>
        <dd className={styles.digest}>{preview.manifestDigest.value}</dd>
        <dt>Candidate Artifact SHA-256</dt>
        <dd className={styles.digest}>{preview.candidateArtifactDigest.value}</dd>
        <dt>Candidate content SHA-256</dt>
        <dd className={styles.digest}>{preview.candidateContentDigest.value}</dd>
        <dt>Candidate author · Resident ID</dt>
        <dd className={styles.digest}>{preview.authorResidentId}</dd>
      </dl>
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
