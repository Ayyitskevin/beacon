import { Button, makeStyles, tokens } from "@fluentui/react-components";
import { useEffect, useId, useState } from "react";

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

const GAPS: Record<ReviewPreviewReviewer["gaps"][number], string> = {
  resident_not_active: "The Resident is inactive.",
  configuration_cleared: "The Resident’s configuration was cleared.",
  configuration_changed: "The Resident’s current configuration differs from the admitted one.",
  missing_artifact_evaluate: "The current configuration lacks the Evaluation capability.",
  activation_superseded: "A newer model activation superseded the recorded one.",
  activation_inactive: "The recorded model activation is inactive.",
};

function explainFailure(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (typeof code === "string" && Object.hasOwn(REFUSALS, code)) return REFUSALS[code];
  if (code === "not_authenticated" || code === "account_service_unavailable") {
    return describeLocalAccountError(error);
  }
  return "Beacon could not verify the review preview.";
}

type PreviewRead =
  | { status: "loading" }
  | { status: "unavailable"; message: string }
  | { status: "verified"; preview: CandidateReviewPreview };

function usePreview(candidate: PreparedOutcomeCandidate, reviewerId: string | null) {
  const [read, setRead] = useState<PreviewRead>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    loadCandidateReviewPreview(candidate, reviewerId).then(
      (preview) => {
        if (active) setRead({ status: "verified", preview });
      },
      (error: unknown) => {
        if (active) setRead({ status: "unavailable", message: explainFailure(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [candidate, reviewerId, attempt]);

  function retry() {
    setRead({ status: "loading" });
    setAttempt((current) => current + 1);
  }
  return { read, retry };
}

function ReadStatus({ read, retry }: ReturnType<typeof usePreview>) {
  if (read.status === "loading") return <p role="status">Checking local review evidence…</p>;
  if (read.status === "verified") return null;
  return (
    <>
      <p role="alert">{read.message}</p>
      <Button onClick={retry}>Retry review preview</Button>
    </>
  );
}

function SelectedPreview({
  candidate,
  reviewerId,
}: {
  candidate: PreparedOutcomeCandidate;
  reviewerId: string;
}) {
  const styles = useStyles();
  const result = usePreview(candidate, reviewerId);
  if (result.read.status !== "verified") return <ReadStatus {...result} />;
  const { preview } = result.read;
  const reviewer = preview.reviewers.find((entry) => entry.residentId === reviewerId);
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

function ReviewPreviewPicker({ candidate }: { candidate: PreparedOutcomeCandidate }) {
  const styles = useStyles();
  const reviewerGroup = useId();
  const result = usePreview(candidate, null);
  const [reviewerId, setReviewerId] = useState("");
  if (result.read.status !== "verified") return <ReadStatus {...result} />;
  const { preview } = result.read;
  return (
    <>
      <dl>
        <dt>Previewed candidate manifest</dt>
        <dd className={styles.digest}>{preview.manifestDigest.value}</dd>
        <dt>Candidate Artifact SHA-256</dt>
        <dd className={styles.digest}>{preview.candidateArtifactDigest.value}</dd>
        <dt>Candidate content SHA-256</dt>
        <dd className={styles.digest}>{preview.candidateContentDigest.value}</dd>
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
          {reviewerId !== "" && (
            <SelectedPreview key={reviewerId} candidate={candidate} reviewerId={reviewerId} />
          )}
        </>
      )}
    </>
  );
}

export function ReviewPreview({ candidate }: { candidate: PreparedOutcomeCandidate }) {
  const headingId = useId();
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby={headingId}>
      <h6 id={headingId}>Independent review preview</h6>
      {open ? (
        <ReviewPreviewPicker candidate={candidate} />
      ) : (
        <Button onClick={() => setOpen(true)}>Preview independent review</Button>
      )}
    </section>
  );
}
