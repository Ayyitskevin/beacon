import { Button } from "@fluentui/react-components";
import type { ReactNode } from "react";

import type { CharterDraftBasis } from "./useProjectEditor";

// The action itself disappears. Keep the keyboard in this form, away
// from Submit, and do not move focus when a background reply arrives.
export function DraftAction({
  onUse,
  disabled,
  children,
}: {
  onUse: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      disabled={disabled}
      onClick={(event) => {
        // Only a group that marks its own entry point participates. Repository still starts at source.
        const field = event.currentTarget.closest("form")?.querySelector<HTMLElement>(
          'input:enabled[type="radio"][data-draft-focus], ' +
          'input:enabled:not([type="radio"]):not([type="hidden"]), textarea:enabled, select:enabled',
        );
        onUse();
        field?.focus();
      }}
    >
      {children}
    </Button>
  );
}

// Render alongside the form, so adopting a newer Charter keeps the operator's inputs.
export function CharterDraftNotice({
  draft,
  revision,
  busy,
  className,
}: {
  draft: CharterDraftBasis;
  revision: number;
  busy: boolean;
  className: string;
}) {
  if (draft.charterRevision === revision) return null;
  return (
    <div>
      <p className={className} role="status">
        This draft uses Charter revision {draft.charterRevision}. Review the current Charter above
        before continuing.
      </p>
      <DraftAction onUse={draft.onUseCurrent} disabled={busy}>
        Use Charter revision {revision} for this draft
      </DraftAction>
    </div>
  );
}
