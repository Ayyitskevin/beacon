import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";

import { ResidentConfigurations } from "./ResidentConfigurations";
import type { LocalModelActivation, ResidentAgentView, ResidentConfiguration } from "./session";
import { expectNoWcag22Violations } from "./test/axe";

const resident: ResidentAgentView = {
  id: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  role: "reviewer",
  displayName: null,
  lifecycle: "active",
  latestDecisionId: "33333333-3333-4333-8333-333333333333",
  createdAtMs: 1,
  updatedAtMs: 2,
};
const model: LocalModelActivation = {
  id: "44444444-4444-4444-8444-444444444444",
  workspaceId: resident.workspaceId,
  state: "active",
  binding: {
    provider: "ollama",
    endpoint: "http://127.0.0.1:11434",
    modelName: "Example",
    modelDigest: "a".repeat(64),
    inspectionDigest: "b".repeat(64),
  },
  providerFeatures: ["completion"],
  approvedFeatures: ["completion"],
  unrecognizedFeatures: [],
  predecessorId: null,
  decidedAtMs: 3,
};
const configured: ResidentConfiguration = {
  id: "55555555-5555-4555-8555-555555555555",
  workspaceId: resident.workspaceId,
  residentId: resident.id,
  state: "configured",
  binding: { activationId: model.id, capabilities: ["artifact.evaluate"], budgetBoundary: "no_spend" },
  predecessorId: null,
  decidedAtMs: 4,
  eligibleForTeam: true,
  ineligibilityReasons: [],
};
const renewed = {
  ...configured,
  id: "66666666-6666-4666-8666-666666666666",
  predecessorId: configured.id,
  decidedAtMs: 5,
};
const cleared: ResidentConfiguration = {
  ...renewed,
  state: "cleared",
  binding: null,
  eligibleForTeam: false,
  ineligibilityReasons: ["configuration_cleared"],
};

type Props = ComponentProps<typeof ResidentConfigurations>;

function panel(initial: Partial<Props> = {}) {
  const onConfigure = vi.fn();
  const onClear = vi.fn();
  const props: Props = {
    residents: [resident],
    catalog: [
      { capability: "artifact.evaluate", label: "Evaluate", description: "Evaluate an Artifact" },
      { capability: "artifact.produce", label: "Produce", description: "Produce an Artifact" },
    ],
    configurations: [configured],
    activations: [model],
    busy: false,
    loading: false,
    onLoad: vi.fn(),
    onConfigure,
    onClear,
    ...initial,
  };
  const { container, rerender } = render(<ResidentConfigurations {...props} />);
  return {
    user: userEvent.setup(),
    container,
    onConfigure,
    onClear,
    refresh: (changes: Partial<Props>) => rerender(<ResidentConfigurations {...props} {...changes} />),
  };
}

const button = (name: string) => screen.getByRole("button", { name });
const edit = "Edit Reviewer";
const clear = "Clear configuration for Reviewer";
const save = "Save Resident configuration";
const confirm = "Clear Resident configuration";

it.each([edit, clear])("never applies %s to an identical-looking replacement", async (open) => {
  const { user, refresh, onConfigure, onClear } = panel();
  await user.click(button(open));
  const commit = open === edit ? save : confirm;
  expect(button(commit)).toBeEnabled();
  refresh({ configurations: [renewed] });
  // Exercise the previously reachable submit path if a regression leaves it open.
  const stale = screen.queryByRole("button", { name: commit });
  if (stale) {
    stale.focus();
    await user.keyboard("{Enter}");
  }
  expect(onConfigure).not.toHaveBeenCalled();
  expect(onClear).not.toHaveBeenCalled();
  expect(stale).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(/changed/i);
  await user.click(button(open));
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(button(commit));
  if (open === edit) {
    expect(onConfigure).toHaveBeenCalledExactlyOnceWith(
      resident.id, renewed.id, model.id, ["artifact.evaluate"],
    );
  } else {
    expect(onClear).toHaveBeenCalledExactlyOnceWith(resident.id, renewed.id);
  }
});

it("preserves a draft through loading and changes to a different Resident", async () => {
  const other = { ...resident, id: "77777777-7777-4777-8777-777777777777", displayName: "Riley" };
  const { user, refresh, onConfigure } = panel({ residents: [resident, other] });
  await user.click(button(edit));
  await user.click(screen.getByRole("checkbox", { name: "Produce" }));
  refresh({ loading: true, busy: true });
  expect(screen.queryByRole("button", { name: save })).toBeNull();
  refresh({
    residents: [other, resident],
    configurations: [{ ...renewed, residentId: other.id }, { ...configured }],
  });
  await user.click(button(save));
  expect(onConfigure).toHaveBeenCalledExactlyOnceWith(
    resident.id, configured.id, model.id, ["artifact.evaluate", "artifact.produce"],
  );
});

it.each([
  { state: "missing", prior: [] },
  { state: "cleared", prior: [cleared] },
])("pins a $state configuration even without a binding", async ({ prior }) => {
  const { user, refresh, onConfigure } = panel({ configurations: prior });
  await user.click(button("Configure Reviewer"));
  const next = { ...configured, predecessorId: prior[0]?.id ?? null };
  refresh({ configurations: [next] });
  expect(screen.queryByRole("button", { name: save })).toBeNull();
  expect(screen.getByRole("alert")).toBeVisible();
  refresh({});
  await user.click(button("Configure Reviewer"));
  await user.click(button(save));
  expect(onConfigure).toHaveBeenCalledExactlyOnceWith(
    resident.id, prior[0]?.id ?? null, model.id, ["artifact.evaluate"],
  );
});

it("retires a confirmation on removal and never revives it when the row returns", async () => {
  const { user, refresh, onClear } = panel();
  await user.click(button(clear));
  refresh({ loading: true, busy: true });
  expect(screen.queryByRole("alertdialog")).toBeNull();
  refresh({});
  expect(button(confirm)).toBeEnabled();
  refresh({ residents: [] });
  expect(screen.getByRole("alert")).toBeVisible();
  refresh({});
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(onClear).not.toHaveBeenCalled();
});

it("cannot save a removed activation or silently substitute a new one with the same name", async () => {
  const { user, refresh, onConfigure } = panel();
  const replacement = { ...model, id: "88888888-8888-4888-8888-888888888888" };
  await user.click(button(edit));
  refresh({ activations: [replacement] });
  expect(screen.queryByRole("button", { name: save })).toBeNull();
  expect(screen.getByRole("alert")).toBeVisible();
  await user.click(button(edit));
  expect(screen.getByRole("combobox")).toHaveValue("");
  expect(button(save)).toBeDisabled();
  expect(onConfigure).not.toHaveBeenCalled();
  await user.selectOptions(screen.getByRole("combobox"), replacement.id);
  await user.click(button(save));
  expect(onConfigure).toHaveBeenCalledExactlyOnceWith(
    resident.id, configured.id, replacement.id, ["artifact.evaluate"],
  );
});

it("identifies the exact row, editor and confirmation for colliding names and prefixes", async () => {
  const other = { ...resident, id: resident.id.slice(0, -1) + "2", displayName: "Reviewer" };
  const { user, container, onClear } = panel({
    residents: [other, resident],
    configurations: [{ ...renewed, residentId: other.id }, configured],
  });
  await user.click(button(`Edit Reviewer · ${resident.id}`));
  expect(button(save)).toHaveAccessibleDescription(expect.stringContaining(configured.id));
  expect(button(save)).toHaveAccessibleDescription(expect.stringContaining(resident.id));
  await expectNoWcag22Violations(container);
  await user.click(button(`Clear configuration for Reviewer · ${other.id}`));
  expect(screen.queryByRole("button", { name: save })).toBeNull();
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toHaveAccessibleDescription(expect.stringContaining(other.id));
  expect(dialog).toHaveAccessibleDescription(expect.stringContaining(renewed.id));
  expect(within(dialog).getByRole("button", { name: confirm })).toHaveAccessibleDescription(
    expect.stringContaining(renewed.id),
  );
  await expectNoWcag22Violations(container);
  await user.click(button(confirm));
  expect(onClear).toHaveBeenCalledExactlyOnceWith(other.id, renewed.id);
});

it.each([edit, clear])("rejects %s when the Resident retires during review", async (open) => {
  const { user, refresh, onConfigure, onClear } = panel();
  await user.click(button(open));
  refresh({ residents: [{ ...resident, lifecycle: "retired" }] });
  expect(screen.getByRole("alert")).toBeVisible();
  for (const name of [save, confirm, edit, clear]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  expect(onConfigure).not.toHaveBeenCalled();
  expect(onClear).not.toHaveBeenCalled();
});

it("distinguishes role fallbacks from case variants and describes the prior decision", async () => {
  const other = { ...resident, id: "77777777-7777-4777-8777-777777777777", displayName: "REVIEWER" };
  const { user, refresh } = panel({ residents: [resident, other] });
  expect(button("Configure REVIEWER · 77777777")).toHaveAccessibleDescription(/No prior decision/);
  await user.click(button("Edit Reviewer · 11111111"));
  refresh({ configurations: [] });
  expect(screen.getByRole("alert")).toBeVisible();
  expect(screen.queryByRole("button", { name: save })).toBeNull();
});

it.each([edit, clear])("invalidates %s on a lifecycle decision with the same configuration", async (open) => {
  const { user, refresh } = panel();
  await user.click(button(open));
  const suspended = { ...resident, lifecycle: "suspended" as const, latestDecisionId: renewed.id };
  // App updates the roster before the independently loaded configurations arrive.
  refresh({ residents: [suspended] });
  expect(screen.queryByRole("button", { name: open === edit ? save : confirm })).toBeNull();
  expect(screen.getByRole("alert")).toBeVisible();
  expect(button(open)).toBeEnabled();
});

it.each([edit, clear])("honors retirement from the configuration read while %s is open", async (open) => {
  const { user, refresh } = panel();
  await user.click(button(open));
  refresh({
    configurations: [{
      ...configured,
      eligibleForTeam: false,
      ineligibilityReasons: ["resident_retired"],
    }],
  });
  for (const name of [save, confirm, edit, clear]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  expect(screen.getByRole("alert")).toBeVisible();
});

it("requires a fresh choice if a refresh reports suspension before the roster changes", async () => {
  const { user, refresh } = panel();
  await user.click(button(clear));
  refresh({
    configurations: [{
      ...configured,
      eligibleForTeam: false,
      ineligibilityReasons: ["resident_suspended"],
    }],
  });
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByRole("alert")).toBeVisible();
  await user.click(button(clear));
  expect(button(confirm)).toBeEnabled();
});

it.each([true, false])("uses fresh loss of a model across rows (selected %s)", async (selected) => {
  const other = { ...resident, id: "77777777-7777-4777-8777-777777777777", displayName: "Riley" };
  const second = { ...model, id: "88888888-8888-4888-8888-888888888888" };
  const binding = {
    ...renewed,
    residentId: other.id,
    binding: { ...configured.binding!, activationId: second.id },
  };
  const { user, refresh } = panel({
    residents: [resident, other],
    configurations: [configured, binding],
    activations: [model, second],
  });
  await user.click(button(edit));
  if (selected) await user.selectOptions(screen.getByRole("combobox"), second.id);
  // Refresh Residents can update all configurations before the activation list.
  refresh({
    configurations: [configured, {
      ...binding,
      eligibleForTeam: false,
      ineligibilityReasons: ["model_activation_unavailable"],
    }],
  });
  if (selected) {
    expect(screen.queryByRole("button", { name: save })).toBeNull();
    expect(screen.getByRole("alert")).toBeVisible();
  } else {
    expect(button(save)).toBeEnabled();
    expect(screen.getByRole("combobox")).toHaveValue(model.id);
    expect(screen.getAllByRole("option")).toHaveLength(1);
  }
  await user.click(button("Edit Riley"));
  expect(screen.getByRole("combobox")).toHaveValue("");
  expect(button(save)).toBeDisabled();
});
