import { useRef, useState } from "react";

import type { PreflightReceipt, ProjectRepository, ProjectView } from "./session";

type Observation =
  | { kind: "idle" | "pending" | "unknown" }
  | { kind: "recorded"; receipt: PreflightReceipt };

export type PreflightView = Observation | { kind: "other-revision"; runId: string };

// The adapter validates shape. An identified Run also needs to belong to the
// requested Project and agree with its own policy snapshot.
export function belongsToProject(receipt: PreflightReceipt, project: ProjectView) {
  return (
    receipt.workspaceId === project.workspaceId &&
    receipt.projectId === project.id &&
    Number.isSafeInteger(receipt.charterRevision) &&
    receipt.charterRevision > 0 &&
    Number.isSafeInteger(receipt.repositoryRevision) &&
    receipt.repositoryRevision > 0 &&
    receipt.policyCharterRevision === receipt.charterRevision &&
    receipt.policyRepositoryRevision === receipt.repositoryRevision
  );
}

function forDisplay(
  observation: Observation,
  project: ProjectView | null,
  repository: ProjectRepository | null,
): PreflightView {
  if (observation.kind !== "recorded") return observation;
  const { receipt } = observation;
  if (!project || !repository || !belongsToProject(receipt, project)) return { kind: "idle" };
  // A refusal can legitimately describe a binding made under an older Charter.
  // Compare the two revisions that the supervisor actually observed separately.
  return receipt.charterRevision === project.charter.revision &&
    receipt.repositoryRevision === repository.revision
    ? observation
    : { kind: "other-revision", runId: receipt.runId };
}

export function useProjectPreflight(project: ProjectView | null, repository: ProjectRepository | null) {
  const [observation, setObservation] = useState<Observation>({ kind: "idle" });
  const active = useRef<symbol | null>(null);

  // Retire on a new selection (even the same ID), never on a revision update.
  // A reply may precede or follow the update showing its actual revisions.
  function retire() {
    active.current = null;
    setObservation({ kind: "idle" });
  }

  function begin() {
    if (!project || !repository || active.current !== null) return null;
    const id = Symbol();
    active.current = id;
    setObservation({ kind: "pending" });
    const current = () => active.current === id;
    return {
      current,
      settle: (receipt: PreflightReceipt | null) => {
        if (current()) {
          setObservation(receipt ? { kind: "recorded", receipt } : { kind: "unknown" });
        }
      },
      finish: () => {
        if (current()) active.current = null;
      },
    };
  }

  return { view: forDisplay(observation, project, repository), begin, retire };
}
