import { useEffect, useRef, useState } from "react";
import { teamRoster, type Editor, type TeamRoster } from "./projectDrafts";
import { loadResidentConfigurations } from "./session";

type Editable<T extends Editor> = T extends Editor
  ? T & { submitting: boolean; onEdited: (update: Partial<T["fields"]>) => void; onUseCurrent: () => void }
  : never;

export type EditorTransition = "open" | "replace-binding" | "adopt-binding" | "close";
export type ProjectEditorView = Editable<Editor>;
export type Draft<K extends Editor["kind"]> = Extract<ProjectEditorView, { kind: K }>;
export type CharterDraftBasis = { charterRevision: number; onUseCurrent: () => void };

function updateFields<T extends Editor>(current: T, update: Partial<T["fields"]>): T {
  return { ...current, fields: { ...current.fields, ...update } };
}

// One visible editor per adopted Project. Cancelling and reopening even the same form
// creates a new owner. A late save may update the record without closing a newer draft.
export function useProjectEditor(
  onTransition: (transition: EditorTransition) => void,
  visibleWorkspace: string | null,
  busy: boolean,
) {
  const [form, setForm] = useState<Editor | null>(null);
  type Owner = { kind: Editor["kind"]; charterRevision: number | null };
  const active = useRef<Owner | null>(null);
  const replacedBinding = useRef<Owner | null>(null);
  const edit = useRef(0);
  type Operation = { kind: "prepare" | "submit" };
  const request = useRef<Operation | null>(null);
  const [pending, setPending] = useState<Operation | null>(null);

  // The draft survives a visit to Briefing. Eligibility does not. The roster
  // object owns this read across edits, but not another visit or another form.
  function recheckTeam() {
    setForm((current) => current?.kind === "team"
      ? { ...current, roster: { status: "checking" } }
      : current);
  }

  const checking = form?.kind === "team" && form.roster.status === "checking" ? form.roster : null;
  // Wait for navigation to settle before reading. Once started, only a new
  // roster or leaving this Workspace view retires the read, not unrelated work.
  const eligibilityRead = useRef<symbol | null>(null);
  useEffect(() => {
    return () => { eligibilityRead.current = null; };
  }, [checking, visibleWorkspace]);
  useEffect(() => {
    if (!checking || !visibleWorkspace || busy || eligibilityRead.current !== null) return;
    const owner = Symbol();
    eligibilityRead.current = owner;
    function settle(roster: TeamRoster) {
      if (eligibilityRead.current !== owner) return;
      setForm((current) => {
        if (current?.kind !== "team" || current.roster !== checking) return current;
        if (roster.status !== "ready") return { ...current, roster };
        const selected = new Set(roster.eligible
          .map((item) => item.residentId)
          .filter((id) => current.fields.selected.has(id)));
        return { ...current, roster, fields: { ...current.fields, selected } };
      });
    }
    void loadResidentConfigurations().then(
      (rows) => settle(rows.every((row) => row.workspaceId === visibleWorkspace)
        ? teamRoster(rows, true)
        : { status: "failed" }),
      () => settle({ status: "failed" }),
    );
  }, [checking, visibleWorkspace, busy]);

  function track(next: Operation | null) {
    request.current = next;
    setPending(next);
  }

  function select(next: Editor | null) {
    onTransition(!next ? "close" : replacedBinding.current ? "replace-binding" : "open");
    active.current = next
      ? { kind: next.kind, charterRevision: next.kind === "team" ? null : next.charterRevision }
      : null;
    track(null);
    setForm(next);
  }

  function captureDraft() {
    const owner = active.current;
    const version = edit.current;
    const revision = owner?.charterRevision;
    return {
      ownsFeedback: () => active.current === owner || (owner !== null && replacedBinding.current === owner),
      bindingAdoptedCharter: () => owner?.kind === "repository" && owner.charterRevision !== revision,
      closeIfUnchanged() {
        if (active.current !== owner || version !== edit.current) return;
        // A saved draft can close while a newer Team request is pending.
        // Only explicit cancellation should retire that request or its error.
        active.current = null;
        setForm(null);
      },
    };
  }

  // Preparation is also a request. Its result can open the Team form only if nothing
  // else has taken its place. No part of this controls navigation or command authority.
  function beginRequest(kind: Operation["kind"]) {
    if (request.current && (kind === "prepare" || request.current.kind === "submit")) return null;
    const operation = { kind };
    track(operation);
    return {
      current: () => request.current === operation,
      finish: () => {
        if (request.current === operation) track(null);
      },
    };
  }

  function view(onUseCurrent: () => void): ProjectEditorView | null {
    if (!form) return null;
    return {
      ...form,
      submitting: pending?.kind === "submit",
      onUseCurrent,
      onEdited(update: Partial<Editor["fields"]>) {
        edit.current += 1;
        if (request.current?.kind === "prepare") track(null);
        setForm((current) => current && current.kind === form.kind
          ? updateFields(current, update)
          : current);
      },
    };
  }

  function cancelPreparation() {
    if (request.current?.kind === "prepare") track(null);
  }

  return {
    form,
    view,
    cancelPreparation,
    recheckTeam,
    adoptCharter(revision: number) {
      if (!form || form.kind === "team") return;
      if (form.kind === "repository" && active.current?.kind === "repository") {
        // Adopting a Charter addresses a stale revision, not an invalid binding.
        // Keep the same owner for its reply, but never close the edited draft.
        active.current.charterRevision = revision;
        edit.current += 1;
        cancelPreparation();
        onTransition("adopt-binding");
        setForm({ ...form, charterRevision: revision });
        return;
      }
      select({ ...form, charterRevision: revision });
    },
    open(next: Editor) {
      replacedBinding.current = active.current?.kind === "repository" && next.kind !== "repository"
        ? active.current
        : null;
      select(next);
    },
    close() {
      replacedBinding.current = null;
      select(null);
    },
    // Both paths move unresolved saves out of the active alert. Accepting
    // this form, unlike Cancel, still owes the earlier Repository its reply.
    closeAfterSave: () => select(null),
    // Going to Briefing cancels a request to open another form. A submitted
    // write still belongs to this selection, even if its controls are offscreen.
    leaveProjects() {
      cancelPreparation();
      recheckTeam();
    },
    preparingTeam: pending?.kind === "prepare",
    submitting: pending?.kind === "submit",
    ownsBinding: (revision: number | null) =>
      [active.current, replacedBinding.current].some(
        (owner) => owner?.kind === "repository" && owner.charterRevision === revision,
      ),
    captureDraft,
    beginRequest,
  };
}
