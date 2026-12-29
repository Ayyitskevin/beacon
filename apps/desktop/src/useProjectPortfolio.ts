import { useEffect, useRef, useState, type RefObject } from "react";

import { describeLocalAccountError, loadProjects, type ProjectSummary, type ProjectView } from "./session";

type SummaryUpdate = { summary: ProjectSummary; insertIfMissing: boolean };
type ListRead = {
  workspaceId: string;
  phase: "requested" | "loading" | "failed" | "loaded";
  rows: ProjectSummary[] | null;
};

// A confirmed creation may add a missing row. A Charter revision may only
// advance a matching one. Neither can turn a partial list into a complete list.
function reconcile(rows: ProjectSummary[], updates: SummaryUpdate[]): ProjectSummary[] {
  if (updates.length === 0) return rows;
  const byId = new Map<string, SummaryUpdate>();
  for (const update of updates) {
    const previous = byId.get(update.summary.id);
    if (!previous) {
      byId.set(update.summary.id, update);
      continue;
    }
    byId.set(update.summary.id, {
      summary: advance(previous.summary, update.summary),
      insertIfMissing: previous.insertIfMissing || update.insertIfMissing,
    });
  }
  const updated = rows.map((row) => {
    const change = byId.get(row.id);
    if (!change) return row;
    byId.delete(row.id);
    return advance(row, change.summary);
  });
  // Match list_projects (created_at_ms DESC, id ASC) without reordering listed rows.
  for (const { summary, insertIfMissing } of byId.values()) {
    if (!insertIfMissing) continue;
    const index = updated.findIndex((row) =>
      summary.createdAtMs > row.createdAtMs ||
      (summary.createdAtMs === row.createdAtMs && summary.id < row.id),
    );
    if (index < 0) updated.push(summary);
    else updated.splice(index, 0, summary);
  }
  return updated;
}

function advance(row: ProjectSummary, changed: ProjectSummary): ProjectSummary {
  if (row.charterRevision >= changed.charterRevision) return row;
  return {
    ...row,
    charterRevision: changed.charterRevision,
    autonomyProfile: changed.autonomyProfile,
  };
}

export function useProjectPortfolio(
  visibleWorkspace: string | null,
  verifiedWorkspace: RefObject<string | null>,
) {
  const [snapshot, setSnapshot] = useState<ListRead | null>(null);
  // A name cannot prove whether a write committed. Keep uncertainty separate
  // from the roster and from the current form's own feedback.
  const [unconfirmed, setUnconfirmed] = useState<
    { workspaceId: string; attemptId: number; name: string }[]
  >([]);
  const [failure, setFailure] = useState<{ workspaceId: string; message: string } | null>(null);
  const latest = useRef<ListRead | null>(null);
  const pending = useRef<{ workspaceId: string; items: SummaryUpdate[] } | null>(null);
  const [reload, setReload] = useState(0);

  function adopt(next: ListRead | null) {
    latest.current = next;
    setSnapshot(next);
  }

  function clear() {
    pending.current = null;
    setUnconfirmed([]);
    adopt(null);
  }

  function refresh(workspaceId: string) {
    const current = latest.current;
    if (!current || current.workspaceId !== workspaceId || current.phase === "requested") return;
    // Any read already started could have preceded this confirmation. A
    // scheduled read has not started yet and can cover both confirmations.
    adopt({ ...current, phase: "requested" });
    setReload((attempt) => attempt + 1);
  }

  function confirmSample(workspaceId: string, projectId: string) {
    const current = latest.current;
    if (verifiedWorkspace.current !== workspaceId || current?.workspaceId !== workspaceId) return;
    if (current.phase === "loaded" && current.rows?.some((row) => row.id === projectId)) return;
    // Status proved existence after a lost reply, not the rest of the row.
    // Only the portfolio read can provide a selectable, up-to-date Project.
    refresh(workspaceId);
  }

  function retry() {
    const current = latest.current;
    if (current?.phase === "failed") refresh(current.workspaceId);
  }

  function contribute(workspaceId: string, summary: ProjectSummary, insertIfMissing: boolean) {
    const current = latest.current;
    const update = { summary, insertIfMissing };
    if (current?.workspaceId === workspaceId && current.phase === "loaded" && current.rows) {
      adopt({ ...current, rows: reconcile(current.rows, [update]) });
    } else {
      if (pending.current?.workspaceId !== workspaceId) pending.current = { workspaceId, items: [] };
      pending.current.items.push(update);
    }
  }

  function revised(workspaceId: string, project: ProjectView) {
    if (project.workspaceId !== workspaceId) return;
    contribute(workspaceId, {
      id: project.id,
      name: project.name,
      createdAtMs: project.createdAtMs,
      charterRevision: project.charter.revision,
      autonomyProfile: project.charter.autonomyProfile,
    }, false);
  }

  useEffect(() => {
    if (!visibleWorkspace) return;
    const previous = latest.current;
    const sameWorkspace = previous?.workspaceId === visibleWorkspace;
    if (sameWorkspace && previous.phase === "loaded") return;
    const request: ListRead = {
      workspaceId: visibleWorkspace,
      phase: "loading",
      rows: sameWorkspace ? previous.rows : null,
    };
    adopt(request);
    let active = true;
    const current = () =>
      active && latest.current === request && verifiedWorkspace.current === visibleWorkspace;
    void loadProjects().then(
      (loaded) => {
        if (!current()) return;
        const queued = pending.current?.workspaceId === visibleWorkspace ? pending.current.items : [];
        pending.current = null;
        adopt({ ...request, phase: "loaded", rows: reconcile(loaded, queued) });
        setFailure(null);
      },
      (error) => {
        if (!current()) return;
        adopt({ ...request, phase: "failed" });
        setFailure({ workspaceId: visibleWorkspace, message: describeLocalAccountError(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [visibleWorkspace, reload, verifiedWorkspace]);

  const inWorkspace = snapshot?.workspaceId === verifiedWorkspace.current;
  return {
    // Links only see complete, current lists. While refreshing, surviving rows
    // remain mounted for keyboard focus but cannot open a Project.
    projects: inWorkspace && snapshot?.phase === "loaded" ? snapshot.rows : null,
    workspaceId: inWorkspace ? snapshot?.workspaceId ?? null : null,
    previousRows: inWorkspace && snapshot?.phase !== "loaded" ? snapshot?.rows ?? null : null,
    failed: inWorkspace && snapshot?.phase === "failed",
    failure,
    setFailure,
    retry,
    confirmSample,
    unconfirmedCreate(workspaceId: string, attemptId: number, name: string) {
      setUnconfirmed((items) => [...items, { workspaceId, attemptId, name }]);
    },
    // Only the attempt already described by visible feedback can be omitted.
    // One composer can make several distinct submissions.
    earlierCreationNotes(visibleAttempt: number | null) {
      const names = unconfirmed
        .filter((item) => item.workspaceId === verifiedWorkspace.current && item.attemptId !== visibleAttempt)
        .map((item) => item.name);
      return [...new Set(names)].map((name) =>
        `An earlier request to create “${name}” is unconfirmed. The Project may already exist. Reopen Beacon and check Projects before trying again.`,
      );
    },
    clear,
    refresh,
    revised,
    created: (workspaceId: string, summary: ProjectSummary) => contribute(workspaceId, summary, true),
  };
}
