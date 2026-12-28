import { useRef, useState } from "react";
import type { EditorTransition } from "./useProjectEditor";

const editorWrites = {
  policy: {
    unavailable: "project_policy_unavailable",
    message: "Beacon could not confirm whether the Policy was published. Reopen this Project and check Team Lead Policy before trying again.",
  },
  team: {
    unavailable: "team_unavailable",
    message: "Beacon could not confirm whether the Team was formed. Reopen this Project and check Teams before trying again.",
  },
  mission: {
    unavailable: "mission_unavailable",
    message: "Beacon could not confirm whether the Mission was admitted. Reopen this Project and check Missions before trying again.",
  },
};

export type EditorOperation = "prepare" | keyof typeof editorWrites;

type ProjectActionOwner = {
  kind: "project";
  selectionEpoch: number;
  unconfirmed?: true;
  charterRevision: number | null;
  repositoryRevision: number | null;
  attemptId: number | null;
} & (
  | { surface: "selection" | "creation" | "charter" | "preflight" }
  | { surface: "binding"; staleCharter?: true }
  | { surface: "editor"; operation: EditorOperation }
);

export type ActionErrorOwner = ProjectActionOwner | { kind: "other" | "discovery" | "recheck" };

// A Team eligibility read cannot have written anything. Only a submitted
// change can remain unresolved when the editor closes.
export function unconfirmedSaveMessage(owner: ProjectActionOwner, code: unknown, unconfirmed: boolean) {
  if (owner.surface === "editor" && owner.operation !== "prepare") {
    const write = editorWrites[owner.operation];
    return unconfirmed || code === write.unavailable ? write.message : null;
  }
  if (!unconfirmed) return null;
  if (owner.surface === "binding") return "Beacon could not confirm whether the Repository binding was saved.";
  if (owner.surface === "charter") return "Beacon could not confirm whether the Charter revision was published.";
  return null;
}

type Failure = { order: number; owner: ActionErrorOwner; message: string };

function belongsToDraft(owner: ActionErrorOwner) {
  return owner.kind === "project" &&
    (owner.surface === "creation" || owner.surface === "editor" ||
      owner.surface === "charter" || owner.surface === "binding");
}

// A lost save reply is a fact about this selection. Keep it apart from
// the current draft's refusal and from other unresolved operations.
function unconfirmedSave(owner: ActionErrorOwner) {
  return owner.kind === "project" && owner.unconfirmed;
}

// A refused navigation can leave several operations on the same Project
// outstanding. Order their errors by the gesture, not by delivery time.
function surface(owner: ActionErrorOwner) {
  if (owner.kind !== "project") return owner.kind;
  if (!owner.unconfirmed) return owner.surface;
  return `unconfirmed-${owner.surface === "editor" ? owner.operation : owner.surface}`;
}

export function useActionFeedback() {
  const next = useRef(0);
  const [lastEditorChange, setLastEditorChange] = useState({ order: 0, replacedBinding: 0 });
  const [failures, setFailures] = useState<Failure[]>([]);
  // A clear and a rejection can share one render batch. Run the caller's
  // ownership check now, before the selection or revision changes again.
  const visible = useRef<Failure[]>([]);
  function replace(items: Failure[]) {
    visible.current = items;
    setFailures(items);
  }

  function beginFeedback() {
    const order = ++next.current;
    return (message: string, owner: ActionErrorOwner) => {
      const prior = visible.current.find((item) => surface(item.owner) === surface(owner));
      if (prior && prior.order > order) return;
      const others = visible.current.filter((item) => item !== prior);
      replace([...others, { order, owner, message }].sort((a, b) => b.order - a.order));
    };
  }

  function clearActionErrorIf(predicate: (owner: ActionErrorOwner) => boolean) {
    const kept = visible.current.filter((item) => !predicate(item.owner));
    if (kept.length !== visible.current.length) replace(kept);
  }

  const navigation = failures.find(({ owner }) => surface(owner) === "selection");
  const creation = failures.find(({ owner }) => surface(owner) === "creation")?.owner;
  // Only the submitting editor should alert. Keep a lost reply or a
  // displaced binding's refusal as a status beside the newer draft.
  const projectStatus = (item: Failure) =>
    (unconfirmedSave(item.owner) && item.order <= lastEditorChange.order) ||
    (surface(item.owner) === "binding" && item.order <= lastEditorChange.replacedBinding);
  const actions = failures.filter((item) => item !== navigation && !projectStatus(item));
  const messages = actions.map((item) => item.message);
  if (navigation) messages.push(navigation.message);
  const [actionError = "", ...projectNotes] = new Set(messages);
  for (const item of failures) {
    if (projectStatus(item)) projectNotes.push(item.message);
  }
  const briefing = actions.filter(({ owner }) => !belongsToDraft(owner));
  return {
    actionError,
    projectNotes,
    creationErrorAttempt: creation?.kind === "project" ? creation.attemptId : null,
    briefingErrors: [...new Set(briefing.map((item) => item.message))],
    briefingNavigation: navigation?.message ?? "",
    // A known refusal belongs to the submitted draft. Cancel leaves it
    // readable on the record until another editor or page takes its place.
    transitionEditor(transition: EditorTransition) {
      const order = next.current;
      setLastEditorChange((previous) => ({
        order,
        replacedBinding: transition === "replace-binding" || transition === "adopt-binding"
          ? order
          : previous.replacedBinding,
      }));
      clearActionErrorIf((owner) => {
        if (owner.kind !== "project" || owner.unconfirmed) return false;
        if (owner.surface === "editor") return true;
        if (owner.surface === "binding") {
          return transition === "open" || (transition === "adopt-binding" && owner.staleCharter === true);
        }
        return owner.surface === "charter" && transition !== "close";
      });
    },
    clearPageFeedback(retainedDraft: boolean, next?: ActionErrorOwner | (() => ActionErrorOwner)) {
      // Retrying this draft supersedes its own warning. Preparing a Team
      // while a Repository draft is still open cannot acknowledge its save.
      clearActionErrorIf((owner) => !unconfirmedSave(owner) && (
        !retainedDraft || !belongsToDraft(owner) ||
        (typeof next === "object" && surface(next) === surface(owner))
      ));
    },
    beginFeedback,
    clearActionErrorIf,
  };
}
