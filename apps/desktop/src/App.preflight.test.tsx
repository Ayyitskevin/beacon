import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  acceptedOrganization,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
  n15Project,
  n15Repository,
  n15Receipt,
  N15_A,
  N15_B,
  N15_A_COMMAND,
  N15_B_COMMAND,
  BCN300_RUN_1,
  BCN300_RUN_2,
  bcn300RecentRow,
  bcn300Receipt,
  installBcn300Adapter,
  openAlphaFromBriefing,
  openProjectByLink,
  createDeferred,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  function setupHeldAlphaAfterFailedBravoLink(
    options: {
      bindFailure?: unknown;
    } = {},
  ) {
    let resolveAlpha!: (value: ReturnType<typeof bcn300Receipt>) => void;
    let rejectAlpha!: (reason: Error) => void;
    const heldAlpha = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
      resolveAlpha = resolve;
      rejectAlpha = reject;
    });
    const gamma = n15Project("83838383-8383-4383-8383-838383838383", "Gamma Project");
    const alphaRev2 = {
      ...n15Repository(N15_A, "n15-alpha-rev2-command"),
      revision: 2,
      authoredAtMs: 300,
    };
    const { counts, rows, recentReadArgs } = installBcn300Adapter({
      onPreflight: () => heldAlpha,
    });
    const base = invokeMock.getMockImplementation()!;
    let createCalls = 0;
    let bindCalls = 0;

    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "project" && projectId === N15_B) {
        return Promise.reject({ code: "project_not_found", message: "unavailable" });
      }
      if (command === "create_project") {
        createCalls += 1;
        return Promise.resolve(gamma);
      }
      if (command === "bind_project_repository") {
        bindCalls += 1;
        if ("bindFailure" in options) return Promise.reject(options.bindFailure);
        return Promise.resolve(alphaRev2);
      }
      return base(command, args);
    });

    return {
      heldAlpha,
      resolveAlpha,
      rejectAlpha,
      counts,
      rows,
      recentReadArgs,
      getCreateCalls: () => createCalls,
      getBindCalls: () => bindCalls,
    };
  }

  async function startHeldAlphaAndFailBravoLink(user: ReturnType<typeof userEvent.setup>) {
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();

    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    await screen.findByRole("button", { name: "Preflighting…" });
    expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();

    const input = screen.getByLabelText("Beacon link");
    await user.clear(input);
    await user.type(input, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

    expect(
      await screen.findByText("Beacon could not open the Project named by that link."),
    ).toBeVisible();
    expect(
      await screen.findByText("That Project is no longer available in this Workspace."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
  }

  it.each([
    { transition: "create" as const, outcome: "ok" as const },
    { transition: "create" as const, outcome: "lost" as const },
    { transition: "rebind" as const, outcome: "ok" as const },
    { transition: "rebind" as const, outcome: "lost" as const },
    { transition: "all-projects" as const, outcome: "ok" as const },
    { transition: "all-projects" as const, outcome: "lost" as const },
    { transition: "create-form" as const, outcome: "ok" as const },
    { transition: "create-form" as const, outcome: "lost" as const },
  ])(
    "retires abandoned Alpha preflight detail and late error on $transition ($outcome) while keeping Briefing signal",
    async ({ transition, outcome }) => {
      const user = userEvent.setup();
      const harness = setupHeldAlphaAfterFailedBravoLink();
      const { container } = render(<App />);

      await startHeldAlphaAndFailBravoLink(user);

      if (transition === "create") {
        await user.click(screen.getByRole("button", { name: "Create Project" }));
        await user.type(screen.getByLabelText("Project name"), "Gamma Project");
        await user.type(screen.getByLabelText("Purpose"), "Ship the new Project.");
        await user.type(screen.getByLabelText("Desired outcomes"), "Keep preflight scoped.");
        await user.click(screen.getByRole("button", { name: "Create Project" }));
        expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
        expect(screen.getByText("No repository has been bound to this Project.")).toBeVisible();
      } else if (transition === "rebind") {
        await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
        await user.clear(screen.getByLabelText("Check 1 arguments"));
        await user.type(screen.getByLabelText("Check 1 arguments"), "n15-alpha-rev2-command");
        await user.click(screen.getByRole("button", { name: "Bind Repository revision 2" }));
        expect(await screen.findByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
      } else if (transition === "all-projects") {
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      } else {
        await user.click(screen.getByRole("button", { name: "Create Project" }));
        expect(await screen.findByLabelText("Project name")).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      }

      await act(async () => {
        if (outcome === "ok") {
          harness.rows.unshift(
            bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_A, "Alpha Project"),
          );
          harness.resolveAlpha(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
        } else {
          harness.rejectAlpha(new Error("simulated lost preflight reply"));
        }
        await harness.heldAlpha.catch(() => {});
      });

      expect(screen.queryByText("Execution would be admissible")).toBeNull();
      expect(screen.queryByText(N15_A_COMMAND)).toBeNull();
      expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
      if (transition === "rebind") {
        const panel = within(screen.getByRole("region", { name: "Check preflight" }));
        expect(panel.getByRole("status")).toHaveTextContent(
          outcome === "lost" ? /Preflight status unknown/ : /Preflight recorded for a different revision/,
        );
      }
      if (transition === "all-projects" || transition === "create-form") {
        expect(
          screen.getByText("That Project is no longer available in this Workspace."),
        ).toBeVisible();
      }
      await act(async () => expectNoWcagViolations(container));

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(
        panel.getByText(
          outcome === "ok"
            ? "Preflight recorded. Refresh Receipts to update this list."
            : "Preflight status unknown. Refresh Receipts to check.",
        ),
      ).toBeVisible();
      expect(panel.queryByText("No Receipts yet.")).toBeNull();
      expect(harness.counts.recentReads).toBe(1);
      expect(harness.recentReadArgs).toEqual([{ window: 50 }]);

      await user.click(panel.getByRole("button", { name: "Refresh Receipts" }));
      if (outcome === "ok") {
        expect(await panel.findByTitle(BCN300_RUN_1)).toBeVisible();
      } else {
        expect(await panel.findByText("No Receipts yet.")).toBeVisible();
      }
      expect(harness.counts.recentReads).toBe(2);
      expect(harness.recentReadArgs).toEqual([{ window: 50 }, { window: 50 }]);
      expect(harness.counts.preflightCalls).toBe(1);
      expect(harness.getCreateCalls()).toBe(transition === "create" ? 1 : 0);
      expect(harness.getBindCalls()).toBe(transition === "rebind" ? 1 : 0);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each([
    { mode: "stay-ok" as const },
    { mode: "stay-lost" as const },
    { mode: "binding-canceled" as const },
    { mode: "binding-rejected" as const },
  ])(
    "preserves still-valid Alpha preflight result or action error when Alpha remains current ($mode)",
    async ({ mode }) => {
      const user = userEvent.setup();
      const harness = setupHeldAlphaAfterFailedBravoLink(
        mode === "binding-rejected"
          ? { bindFailure: { code: "stale_project_repository", message: "newer revision" } }
          : {},
      );
      const { container } = render(<App />);

      await startHeldAlphaAndFailBravoLink(user);

      if (mode === "binding-canceled" || mode === "binding-rejected") {
        await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
        if (mode === "binding-rejected") {
          await user.clear(screen.getByLabelText("Check 1 arguments"));
          await user.type(screen.getByLabelText("Check 1 arguments"), "n15-alpha-rev2-command");
          await user.click(screen.getByRole("button", { name: "Bind Repository revision 2" }));
          expect(
            await screen.findByText(
              "This binding changed. Reload the current revision before binding.",
            ),
          ).toBeVisible();
        }
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByText(/Repository revision 1 · Charter revision 1/)).toBeVisible();
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      }

      await act(async () => {
        if (mode === "stay-lost") {
          harness.rejectAlpha(new Error("simulated lost preflight reply"));
        } else {
          harness.rows.unshift(
            bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_A, "Alpha Project"),
          );
          harness.resolveAlpha(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
        }
        await harness.heldAlpha.catch(() => {});
      });

      if (mode === "stay-lost") {
        expect(screen.queryByText("Execution would be admissible")).toBeNull();
        expect(screen.getByText("Beacon could not complete that local request.")).toBeVisible();
      } else {
        expect(screen.getByText("Execution would be admissible")).toBeVisible();
        expect(screen.getByText(N15_A_COMMAND)).toBeVisible();
      }
      await act(async () => expectNoWcagViolations(container));

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(
        panel.getByText(
          mode === "stay-lost"
            ? "Preflight status unknown. Refresh Receipts to check."
            : "Preflight recorded. Refresh Receipts to update this list.",
        ),
      ).toBeVisible();
      expect(harness.counts.recentReads).toBe(1);
      expect(harness.counts.preflightCalls).toBe(1);
      expect(harness.getBindCalls()).toBe(mode === "binding-rejected" ? 1 : 0);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each([
    "late-ok",
    "late-lost",
    "last-ok",
    "last-lost",
    "late-save-rejected",
    "late-editor-open",
    "stay-ok",
    "stay-lost",
  ] as const)(
    "scopes repository binding completions to the owning Project selection (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const targetBravo = !mode.startsWith("stay");
      const failedLink = !targetBravo;
      const preflightRejected = mode.endsWith("-lost");
      const saveRejected = mode === "late-save-rejected";
      const editorOpen = mode === "late-editor-open";
      const updatedArg = "alpha-updated";
      const alphaRev2 = {
        ...n15Repository(N15_A, N15_A_COMMAND),
        revision: 2,
        authoredAtMs: 300,
        declaredChecks: [
          { name: "gate", argv: [N15_A_COMMAND, updatedArg], workingDirectory: "." },
        ],
      };

      let resolveBinding!: (value: typeof alphaRev2) => void;
      let rejectBinding!: (reason: unknown) => void;
      const heldBinding = new Promise<typeof alphaRev2>((resolve, reject) => {
        resolveBinding = resolve;
        rejectBinding = reject;
      });
      let resolveFlight!: (value: ReturnType<typeof bcn300Receipt>) => void;
      let rejectFlight!: (reason: Error) => void;
      const heldFlight = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
        resolveFlight = resolve;
        rejectFlight = reject;
      });

      const preflightRequests: string[] = [];
      const bindRequests: string[] = [];
      const { counts, rows, recentReadArgs } = installBcn300Adapter({
        onPreflight: (_attempt, projectId) => {
          preflightRequests.push(projectId);
          return heldFlight;
        },
      });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (failedLink && command === "project" && projectId === N15_B) {
          return Promise.reject({ code: "project_not_found", message: "unavailable" });
        }
        if (command === "bind_project_repository") {
          bindRequests.push(String(projectId));
          return heldBinding;
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
      await user.clear(screen.getByLabelText("Check 1 arguments"));
      await user.type(screen.getByLabelText("Check 1 arguments"), `${N15_A_COMMAND}\n${updatedArg}`);
      await user.click(screen.getByRole("button", { name: "Bind Repository revision 2" }));
      expect(bindRequests).toEqual([N15_A]);

      const linkInput = screen.getByLabelText("Beacon link");
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      if (failedLink) {
        expect(
          await screen.findByText("Beacon could not open the Project named by that link."),
        ).toBeVisible();
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      } else {
        expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.getByText(/gate: n15-bravo-only-command/)).toBeVisible();
      }

      const preflightRegion = () => within(screen.getByRole("region", { name: "Check preflight" }));
      const settleBinding = async () => {
        await act(async () => {
          if (saveRejected) {
            rejectBinding({ code: "stale_project_repository", message: "newer revision" });
          } else {
            resolveBinding(alphaRev2);
          }
          await heldBinding.catch(() => {});
        });
      };
      const settleFlight = async () => {
        await act(async () => {
          if (preflightRejected) {
            rejectFlight(new Error("synthetic interruption"));
          } else {
            const targetId = targetBravo ? N15_B : N15_A;
            const targetName = targetBravo ? "Bravo Project" : "Alpha Project";
            const targetCommand = targetBravo ? N15_B_COMMAND : N15_A_COMMAND;
            rows.unshift(
              bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", targetId, targetName),
            );
            resolveFlight(bcn300Receipt(targetId, BCN300_RUN_1, targetCommand));
          }
          await heldFlight.catch(() => {});
        });
      };

      if (editorOpen) {
        await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
        expect(screen.getByRole("form", { name: "Bind Repository" })).toBeVisible();
        await settleBinding();
        expect(screen.getByRole("form", { name: "Bind Repository" })).toBeVisible();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.getByText(/Repository revision 1 · Charter revision 1/)).toBeVisible();
        expect(screen.getByText("1 preserved Repository revision")).toBeVisible();
        expect(screen.getByText(/gate: n15-bravo-only-command/)).toBeVisible();
        expect(screen.queryByText(/alpha-updated/)).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(counts.recentReads).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
      expect(await preflightRegion().findByRole("button", { name: "Preflighting…" })).toBeDisabled();

      if (mode === "last-ok" || mode === "last-lost" || saveRejected) {
        await settleFlight();
        await settleBinding();
      } else {
        await settleBinding();
        const pending = preflightRegion().getByRole("button", { name: "Preflighting…" });
        expect(pending).toBeDisabled();
        await user.click(pending);
        expect(preflightRequests).toEqual([targetBravo ? N15_B : N15_A]);
        await settleFlight();
      }

      expect(preflightRequests).toEqual([targetBravo ? N15_B : N15_A]);
      if (targetBravo) {
        expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.getByText(/Repository revision 1 · Charter revision 1/)).toBeVisible();
        expect(screen.getByText("1 preserved Repository revision")).toBeVisible();
        expect(screen.getByText(/gate: n15-bravo-only-command/)).toBeVisible();
        expect(screen.queryByText(/alpha-updated/)).toBeNull();
        expect(preflightRegion().queryByText(N15_A_COMMAND)).toBeNull();
        if (preflightRejected) {
          expect(screen.getByText("Beacon could not complete that local request.")).toBeVisible();
          expect(preflightRegion().queryByText(N15_B_COMMAND)).toBeNull();
        } else {
          expect(preflightRegion().getByText(N15_B_COMMAND)).toBeVisible();
          expect(screen.queryByRole("alert")).toBeNull();
        }
      } else {
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
        expect(screen.getByText("2 preserved Repository revisions")).toBeVisible();
        expect(screen.getByText(/gate: n15-alpha-only-command alpha-updated/)).toBeVisible();
        expect(preflightRegion().queryByText(N15_A_COMMAND)).toBeNull();
        expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
        expect(preflightRegion().getByRole("status")).toHaveTextContent(
          preflightRejected ? /Preflight status unknown/ : /Preflight recorded for a different revision/,
        );
        expect(preflightRegion().getByRole("button", { name: "Preflight checks" })).toBeEnabled();
      }

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(
        panel.getByText(
          preflightRejected
            ? "Preflight status unknown. Refresh Receipts to check."
            : "Preflight recorded. Refresh Receipts to update this list.",
        ),
      ).toBeVisible();
      expect(recentReadArgs).toEqual([{ window: 50 }]);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each([
    "reopen-alpha",
    "all-projects-rejected",
    "create-form-rejected",
    "blur-refocus",
    "lock-unlock",
    "workspace-change",
  ] as const)(
    "discards a delayed Alpha repository save across selection, session, and Workspace transitions (%s)",
    async (mode) => {
      const user = userEvent.setup();
      let currentWorkspaceId: string = acceptedOrganization.workspaceId;
      const alphaRev2 = {
        ...n15Repository(N15_A, N15_A_COMMAND),
        revision: 2,
        authoredAtMs: 300,
        declaredChecks: [
          { name: "gate", argv: [N15_A_COMMAND, "alpha-updated"], workingDirectory: "." },
        ],
      };
      let resolveBinding!: (value: typeof alphaRev2) => void;
      let rejectBinding!: (reason: unknown) => void;
      const heldBinding = new Promise<typeof alphaRev2>((resolve, reject) => {
        resolveBinding = resolve;
        rejectBinding = reject;
      });

      installBcn300Adapter({
        lockable: true,
        getWorkspaceId: () => currentWorkspaceId,
      });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (command === "project" && projectId === N15_B) {
          return Promise.reject({ code: "project_not_found", message: "unavailable" });
        }
        if (command === "bind_project_repository") {
          return heldBinding;
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);

      await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
      await user.clear(screen.getByLabelText("Check 1 arguments"));
      await user.type(screen.getByLabelText("Check 1 arguments"), `${N15_A_COMMAND}\nalpha-updated`);
      await user.click(screen.getByRole("button", { name: "Bind Repository revision 2" }));

      const releaseBusyViaFailedLink = async () => {
        const linkInput = screen.getByLabelText("Beacon link");
        await user.clear(linkInput);
        await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(
          await screen.findByText("Beacon could not open the Project named by that link."),
        ).toBeVisible();
      };

      if (mode === "reopen-alpha") {
        await releaseBusyViaFailedLink();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
        await screen.findByRole("heading", { name: "Alpha Project" });
      } else if (mode === "all-projects-rejected" || mode === "create-form-rejected") {
        await releaseBusyViaFailedLink();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        if (mode === "all-projects-rejected") {
          await user.click(screen.getByRole("button", { name: "All Projects" }));
        } else {
          await user.click(screen.getByRole("button", { name: "Create Project" }));
        }
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await user.click(screen.getByRole("button", { name: "Projects" }));
      } else if (mode === "blur-refocus" || mode === "workspace-change") {
        fireEvent.blur(window);
        expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        if (mode === "workspace-change") {
          currentWorkspaceId = "99999999-9999-4999-8999-999999999999";
        }
        fireEvent.focus(window);
        await screen.findByRole("heading", { name: "Briefing" });
        const linkInput = screen.getByLabelText("Beacon link");
        await user.clear(linkInput);
        await user.type(linkInput, `beacon:/${currentWorkspaceId}/project/${N15_A}`);
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await screen.findByRole("heading", { name: "Alpha Project" });
      } else {
        await releaseBusyViaFailedLink();
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
        await screen.findByRole("heading", { name: "Welcome back" });
        await user.type(screen.getByLabelText("Password"), "correct horse battery staple");
        await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
        await screen.findByRole("heading", { name: "Briefing" });
        await openAlphaFromBriefing(user);
      }

      await act(async () => {
        if (mode.endsWith("-rejected")) {
          rejectBinding({ code: "stale_project_repository", message: "newer revision" });
        } else {
          resolveBinding(alphaRev2);
        }
        await heldBinding.catch(() => {});
      });

      if (mode.endsWith("-rejected")) {
        expect(
          screen.queryByText("This binding changed. Reload the current revision before binding."),
        ).toBeNull();
        expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
      } else {
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.getByText(/Repository revision 1 · Charter revision 1/)).toBeVisible();
        expect(screen.getByText("1 preserved Repository revision")).toBeVisible();
        expect(screen.queryByText(/alpha-updated/)).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
      }
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each(["ok", "lost"] as const)(
    "keeps preflight pending across a failed link and never lets an old preflight unlock Bravo (%s)",
    async (oldOutcome) => {
      const user = userEvent.setup();
      let allowBravo = false;
      let resolveAlpha!: (value: ReturnType<typeof bcn300Receipt>) => void;
      let rejectAlpha!: (reason: Error) => void;
      const heldAlpha = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
        resolveAlpha = resolve;
        rejectAlpha = reject;
      });
      let resolveBravo!: (value: ReturnType<typeof bcn300Receipt>) => void;
      const heldBravo = new Promise<ReturnType<typeof bcn300Receipt>>((resolve) => {
        resolveBravo = resolve;
      });
      const requests: string[] = [];
      const { rows, recentReadArgs } = installBcn300Adapter({
        onPreflight: (_attempt, projectId) => {
          requests.push(projectId);
          return projectId === N15_A ? heldAlpha : heldBravo;
        },
      });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (!allowBravo && command === "project" && projectId === N15_B) {
          return Promise.reject({ code: "project_not_found", message: "unavailable" });
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);

      const preflightRegion = () => within(screen.getByRole("region", { name: "Check preflight" }));
      await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
      expect(await preflightRegion().findByRole("button", { name: "Preflighting…" })).toBeDisabled();

      // Failed Bravo link releases global busy, but Alpha's preflight control stays pending.
      const linkInput = screen.getByLabelText("Beacon link");
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(
        await screen.findByText("Beacon could not open the Project named by that link."),
      ).toBeVisible();

      expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "All Projects" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Revise Repository Binding" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Briefing" })).toBeEnabled();

      const alphaPendingButton = preflightRegion().getByRole("button", { name: "Preflighting…" });
      expect(alphaPendingButton).toBeDisabled();
      await user.click(alphaPendingButton);
      expect(requests).toEqual([N15_A]);

      // Navigating away to Briefing and back preserves Alpha's pending indicator.
      await user.click(screen.getByRole("button", { name: "Briefing" }));
      await user.click(screen.getByRole("button", { name: "Projects" }));
      expect(preflightRegion().getByRole("button", { name: "Preflighting…" })).toBeDisabled();

      // Switching to Bravo allows Bravo to start its own preflight while Alpha waits.
      allowBravo = true;
      await openProjectByLink(user, N15_B, "Bravo Project");
      const bravoStart = preflightRegion().getByRole("button", { name: "Preflight checks" });
      expect(bravoStart).toBeEnabled();
      await user.click(bravoStart);
      expect(await preflightRegion().findByRole("button", { name: "Preflighting…" })).toBeDisabled();
      expect(requests).toEqual([N15_A, N15_B]);

      // Settling Alpha's older preflight must never unlock Bravo's pending button.
      await act(async () => {
        if (oldOutcome === "ok") {
          rows.unshift(
            bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_A, "Alpha Project"),
          );
          resolveAlpha(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
        } else {
          rejectAlpha(new Error("old alpha preflight dropped"));
        }
        await heldAlpha.catch(() => {});
      });

      const bravoStillPending = preflightRegion().getByRole("button", { name: "Preflighting…" });
      expect(bravoStillPending).toBeDisabled();
      await user.click(bravoStillPending);
      expect(requests).toEqual([N15_A, N15_B]);
      expect(preflightRegion().queryByText(N15_A_COMMAND)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("region", { name: "Check preflight" })).not.toHaveTextContent(BCN300_RUN_1);

      await act(async () => {
        rows.unshift(
          bcn300RecentRow(BCN300_RUN_2, 1_756_000_000_200, "verified", N15_B, "Bravo Project"),
        );
        resolveBravo(bcn300Receipt(N15_B, BCN300_RUN_2, N15_B_COMMAND));
        await heldBravo;
      });

      expect(preflightRegion().getByRole("button", { name: "Preflight checks" })).toBeEnabled();
      expect(preflightRegion().getByText(N15_B_COMMAND)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(
        panel.getByText(
          oldOutcome === "lost"
            ? "Preflight status unknown. Refresh Receipts to check."
            : "Preflight recorded. Refresh Receipts to update this list.",
        ),
      ).toBeVisible();
      expect(recentReadArgs).toEqual([{ window: 50 }]);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it("keeps one Alpha preflight pending across a binding change before an intentional second request", async () => {
    const user = userEvent.setup();
    const alphaRev2 = {
      ...n15Repository(N15_A, "n15-alpha-rev2-command"),
      revision: 2,
      authoredAtMs: 300,
    };
    let resolveBinding!: (value: typeof alphaRev2) => void;
    const heldBinding = new Promise<typeof alphaRev2>((resolve) => {
      resolveBinding = resolve;
    });
    let resolveFirst!: (value: ReturnType<typeof bcn300Receipt>) => void;
    const heldFirst = new Promise<ReturnType<typeof bcn300Receipt>>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveSecond!: (value: ReturnType<typeof bcn300Receipt>) => void;
    const heldSecond = new Promise<ReturnType<typeof bcn300Receipt>>((resolve) => {
      resolveSecond = resolve;
    });
    const preflightRequests: unknown[] = [];
    const bindRequests: unknown[] = [];
    installBcn300Adapter({
      onPreflight: (attempt) => (attempt === 1 ? heldFirst : heldSecond),
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "project" && projectId === N15_B) {
        return Promise.reject({ code: "project_not_found", message: "unavailable" });
      }
      if (command === "bind_project_repository") {
        bindRequests.push(args);
        return heldBinding;
      }
      if (command === "preflight_project_checks") {
        preflightRequests.push(args);
      }
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);

    const preflightRegion = () => within(screen.getByRole("region", { name: "Check preflight" }));
    await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
    await user.clear(screen.getByLabelText("Check 1 arguments"));
    await user.type(screen.getByLabelText("Check 1 arguments"), "n15-alpha-rev2-command");
    await user.click(screen.getByRole("button", { name: "Bind Repository revision 2" }));
    expect(bindRequests).toHaveLength(1);
    expect(bindRequests[0]).toMatchObject({
      projectId: N15_A,
      expectedCharterRevision: 1,
      expectedPriorRepositoryRevision: 1,
    });

    const linkInput = screen.getByLabelText("Beacon link");
    await user.clear(linkInput);
    await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    expect(
      await screen.findByText("Beacon could not open the Project named by that link."),
    ).toBeVisible();

    await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
    expect(await preflightRegion().findByRole("button", { name: "Preflighting…" })).toBeDisabled();

    // The preflight command takes just a Project ID. A newer binding does not
    // prove the first command settled or tell us which revision it observed.
    await act(async () => {
      resolveBinding(alphaRev2);
      await heldBinding;
    });
    expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
    const firstPending = preflightRegion().getByRole("button", { name: "Preflighting…" });
    expect(firstPending).toBeDisabled();
    await user.click(firstPending);
    expect(preflightRequests).toEqual([{ projectId: N15_A }]);

    await act(async () => {
      resolveFirst(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND, "verified", 1));
      await heldFirst;
    });
    expect(preflightRegion().getByText(/Preflight recorded for a different revision/)).toBeVisible();
    const status = preflightRegion().getByRole("status");
    expect(within(status).getByText(`Run ${BCN300_RUN_1}`)).toBeVisible();
    expect(status).toHaveTextContent(/Briefing/);
    expect(status).toHaveTextContent(/Receipt details/i);
    expect(preflightRegion().queryByText(N15_A_COMMAND)).toBeNull();
    expect(preflightRequests).toEqual([{ projectId: N15_A }]);
    const startRev2 = preflightRegion().getByRole("button", { name: "Preflight checks" });
    expect(startRev2).toBeEnabled();
    await user.click(startRev2);
    expect(preflightRegion().queryByText(/different revision/)).toBeNull();
    expect(screen.getByRole("region", { name: "Check preflight" })).not.toHaveTextContent(BCN300_RUN_1);
    const rev2Pending = preflightRegion().getByRole("button", { name: "Preflighting…" });
    expect(rev2Pending).toBeDisabled();
    await user.click(rev2Pending);
    expect(preflightRequests).toEqual([{ projectId: N15_A }, { projectId: N15_A }]);
    expect(preflightRegion().queryByText(N15_A_COMMAND)).toBeNull();
    expect(preflightRegion().queryByText(/repository revision 1\b/i)).toBeNull();

    await act(async () => {
      resolveSecond(bcn300Receipt(N15_A, BCN300_RUN_2, "n15-alpha-rev2-command", "verified", 2));
      await heldSecond;
    });
    expect(preflightRegion().getByRole("button", { name: "Preflight checks" })).toBeEnabled();
    expect(preflightRegion().getByText("n15-alpha-rev2-command")).toBeVisible();
    expect(preflightRegion().getByText(`Run ${BCN300_RUN_2}`)).toBeVisible();
    expect(screen.getByRole("region", { name: "Check preflight" })).not.toHaveTextContent(BCN300_RUN_1);
    expect(preflightRegion().getByText(/repository revision 2\b/i)).toBeVisible();
    expect(preflightRegion().queryByText(/repository revision 1\b/i)).toBeNull();
    await act(async () => expectNoWcagViolations(container));
  });

  it.each([1, 2] as const)(
    "shows preflight detail only for the displayed repository revision (%s)",
    async (returnedRevision) => {
      const user = userEvent.setup();
      const preflightRequests: unknown[] = [];
      installBcn300Adapter({
        onPreflight: (_attempt, projectId) =>
          Promise.resolve(
            bcn300Receipt(projectId, BCN300_RUN_1, N15_A_COMMAND, "verified", returnedRevision),
          ),
      });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        if (command === "preflight_project_checks") preflightRequests.push(args);
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);

      const preflightRegion = () => within(screen.getByRole("region", { name: "Check preflight" }));
      await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
      expect(preflightRequests).toEqual([{ projectId: N15_A }]);
      if (returnedRevision === 1) {
        expect(preflightRegion().getByText("Execution would be admissible")).toBeVisible();
        expect(preflightRegion().getByText(/repository revision 1\b/i)).toBeVisible();
        expect(preflightRegion().getByText(N15_A_COMMAND)).toBeVisible();
      } else {
        expect(preflightRegion().getByText(/Preflight recorded for a different revision/)).toBeVisible();
        expect(preflightRegion().queryByText("Execution would be admissible")).toBeNull();
        expect(preflightRegion().queryByText(N15_A_COMMAND)).toBeNull();
        expect(preflightRegion().queryByText(/repository revision 1\b/i)).toBeNull();
      }
      expect(preflightRegion().queryByText(/repository revision 2\b/i)).toBeNull();
      await act(async () => expectNoWcagViolations(container));
      if (returnedRevision === 2) {
        expect(preflightRegion().getByText(`Run ${BCN300_RUN_1}`)).toBeVisible();
        const region = screen.getByRole("region", { name: "Check preflight" });
        expect(region).not.toHaveTextContent(/sandbox-1|\/srv\/repo/);
        // A link to the current Project keeps the selection. A fresh selection does not.
        await openProjectByLink(user, N15_A, "Alpha Project");
        expect(preflightRegion().getByText(`Run ${BCN300_RUN_1}`)).toBeVisible();
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
        await screen.findByRole("heading", { name: "Alpha Project" });
        expect(preflightRegion().queryByRole("status")).toBeNull();
        expect(screen.getByRole("region", { name: "Check preflight" })).not.toHaveTextContent(BCN300_RUN_1);
        expect(preflightRequests).toEqual([{ projectId: N15_A }]);
      }
    },
  );

  it.each([
    "before the binding",
    "after the binding",
  ] as const)("shows the matching preflight once both replies arrive, result %s", async (order) => {
    const user = userEvent.setup();
    const binding = createDeferred<unknown>();
    const receipt = createDeferred<unknown>();
    const command = "only-in-the-new-binding";
    const { counts, recentReadArgs } = installBcn300Adapter({
      onPreflight: () => receipt.promise,
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((name, data) => {
      if (name === "bind_project_repository") return binding.promise;
      if (name === "project" && (data as { projectId: string }).projectId === N15_B) {
        return Promise.reject({ code: "project_not_found", message: "unavailable" });
      }
      return base(name, data);
    });
    const acceptBinding = () =>
      act(async () => {
        binding.resolve({ ...n15Repository(N15_A, command), revision: 2, authoredAtMs: 301 });
        await binding.promise;
      });
    const acceptReceipt = () =>
      act(async () => {
        receipt.resolve(bcn300Receipt(N15_A, BCN300_RUN_1, command, "verified", 2));
        await receipt.promise;
      });
    const press = async (name: string) => user.click(await screen.findByRole("button", { name }));
    render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    await press("Revise Repository Binding");
    const field = screen.getByLabelText("Check 1 arguments");
    await user.clear(field);
    await user.type(field, command);
    await press("Bind Repository revision 2");
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
    );
    await press("Open Beacon link");
    await screen.findByText("Beacon could not open the Project named by that link.");
    await press("Preflight checks");
    const panel = within(screen.getByRole("region", { name: "Check preflight" }));
    expect(counts.preflightCalls).toBe(1);
    if (order === "before the binding") {
      await acceptReceipt();
      expect(panel.queryByText(command)).toBeNull();
      expect(panel.getByText(/Preflight recorded for a different revision/)).toBeVisible();
      expect(within(panel.getByRole("status")).getByText(`Run ${BCN300_RUN_1}`)).toBeVisible();
      await acceptBinding();
    } else {
      await acceptBinding();
      const pending = panel.getByRole("button", { name: "Preflighting…" });
      expect(pending).toBeDisabled();
      expect(screen.getByRole("region", { name: "Check preflight" })).not.toHaveTextContent(BCN300_RUN_1);
      await user.click(pending);
      expect(counts.preflightCalls).toBe(1);
      await acceptReceipt();
    }
    expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
    expect(panel.getByText(command)).toBeVisible();
    expect(panel.getByText(`Run ${BCN300_RUN_1}`)).toBeVisible();
    expect(panel.queryByText(N15_A_COMMAND)).toBeNull();
    expect(panel.queryByText(/different revision/)).toBeNull();
    expect(panel.getByRole("button", { name: "Preflight checks" })).toBeEnabled();
    await act(async () => expectNoWcagViolations(document.body));
    await press("Briefing");
    expect(screen.getByText("Preflight recorded. Refresh Receipts to update this list.")).toBeVisible();
    expect(recentReadArgs).toEqual([{ window: 50 }]);
    expect(counts.preflightCalls).toBe(1);
  }, 15000);

  it.each([
    "other Project",
    "other Workspace",
    "inconsistent Charter",
    "inconsistent Repository",
    "invalid revision",
    "invalid Run ID",
    "lost reply",
    "missing result",
    "different Charter",
  ] as const)("distinguishes an unconfirmed preflight from a revision mismatch (%s)", async (mode) => {
    const user = userEvent.setup();
    const result = n15Receipt(N15_A, BCN300_RUN_1, "unconfirmed-command");
    const { counts, recentReadArgs } = installBcn300Adapter({
      onPreflight: () => {
        switch (mode) {
          case "other Project":
            return Promise.resolve({ ...result, projectId: N15_B });
          case "other Workspace":
            return Promise.resolve({ ...result, workspaceId: BCN300_RUN_2 });
          case "inconsistent Charter":
            return Promise.resolve({ ...result, policyCharterRevision: 2 });
          case "inconsistent Repository":
            return Promise.resolve({ ...result, policyRepositoryRevision: 2 });
          case "invalid revision":
            return Promise.resolve({ ...result, policyRepositoryRevision: 0, repositoryRevision: 0 });
          case "invalid Run ID":
            return Promise.resolve({
              ...result,
              runId: `${BCN300_RUN_1}-invalid`,
              charterRevision: 2,
              policyCharterRevision: 2,
            });
          case "lost reply":
            return Promise.reject(new Error("late response"));
          case "missing result":
            return Promise.resolve({});
          case "different Charter":
            return Promise.resolve({ ...result, charterRevision: 2, policyCharterRevision: 2 });
        }
      },
    });
    const { container } = render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    const panel = within(screen.getByRole("region", { name: "Check preflight" }));
    const start = panel.getByRole("button", { name: "Preflight checks" });
    await user.click(start);
    const different = mode === "different Charter";
    expect(panel.getByRole("status")).toHaveTextContent(
      different ? /Preflight recorded for a different revision/ : /Preflight status unknown/,
    );
    expect(panel.getByRole("status")).toHaveTextContent(/Briefing/);
    if (different) {
      expect(within(panel.getByRole("status")).getByText(`Run ${BCN300_RUN_1}`)).toBeVisible();
      expect(panel.getByRole("status")).toHaveTextContent(/Receipt details/i);
    } else {
      expect(screen.getByRole("region", { name: "Check preflight" })).not.toHaveTextContent(BCN300_RUN_1);
    }
    expect(panel.queryByText("unconfirmed-command")).toBeNull();
    expect(panel.queryByText("Execution would be admissible")).toBeNull();
    expect(start).toBeEnabled();
    if (different) expect(screen.queryByRole("alert")).toBeNull();
    else expect(screen.getByRole("alert")).toBeVisible();
    await act(async () => expectNoWcagViolations(container));
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    const recent = within(screen.getByRole("region", { name: "Recent Receipts" }));
    expect(recent.getByRole("status")).toHaveTextContent(
      different ? "Preflight recorded." : "Preflight status unknown.",
    );
    expect(recent.queryByText("No Receipts yet.")).toBeNull();
    expect(recentReadArgs).toEqual([{ window: 50 }]);
    await user.click(recent.getByRole("button", { name: "Refresh Receipts" }));
    expect(await recent.findByText("No Receipts yet.")).toBeVisible();
    expect(recentReadArgs).toEqual([{ window: 50 }, { window: 50 }]);
    expect(counts.preflightCalls).toBe(1);
  });
});
