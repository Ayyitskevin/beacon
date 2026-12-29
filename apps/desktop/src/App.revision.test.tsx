import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { CharterHistory } from "./Projects";
import { ProjectPolicySection } from "./ProjectPolicy";
import type { ProjectPolicy } from "./session";
import { expectNoWcag22Violations, expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  acceptedOrganization,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
  n15Charter,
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
  bcn300Policy,
  alphaCharterRev2,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  it.each([
    "before",
    "during-ok",
    "during-lost",
    "after-ok",
    "after-lost",
    "during-save-rejected",
    "after-save-rejected",
    "after-bravo-error-save-rejected",
    "bravo-editor-open",
  ] as const)(
    "scopes Charter publication to the owning Project selection across Bravo overlap (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const revisedAlpha = alphaCharterRev2();
      const saveRejected = mode.endsWith("save-rejected");
      const bravoPreflightLost =
        mode === "during-lost" || mode === "after-lost" || mode === "after-bravo-error-save-rejected";
      const bravoEditorOpen = mode === "bravo-editor-open";
      const bravoSettlesFirst =
        mode === "after-ok" || mode === "after-lost" || mode === "after-save-rejected" || mode === "after-bravo-error-save-rejected";

      let resolveCharter!: (value: typeof revisedAlpha) => void;
      let rejectCharter!: (reason: unknown) => void;
      const heldCharter = new Promise<typeof revisedAlpha>((resolve, reject) => {
        resolveCharter = resolve;
        rejectCharter = reject;
      });
      let resolveBravo!: (value: ReturnType<typeof bcn300Receipt>) => void;
      let rejectBravo!: (reason: Error) => void;
      const heldBravo = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
        resolveBravo = resolve;
        rejectBravo = reject;
      });

      const charterRequests: unknown[] = [];
      const preflightRequests: unknown[] = [];
      const { counts, rows, recentReadArgs } = installBcn300Adapter({
        onPreflight: (_attempt, projectId) => {
          preflightRequests.push({ projectId });
          return heldBravo;
        },
      });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (command === "project_policy") {
          return Promise.resolve(bcn300Policy(projectId ?? N15_A));
        }
        if (command === "project_policy_history") {
          return Promise.resolve([bcn300Policy(projectId ?? N15_A)]);
        }
        if (command === "revise_project_charter") {
          charterRequests.push(args);
          return heldCharter;
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Revise Charter" }));
      const purpose = screen.getByLabelText("Purpose");
      await user.clear(purpose);
      await user.type(purpose, "New Alpha purpose.");
      await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
      expect(charterRequests).toHaveLength(1);
      expect(charterRequests[0]).toMatchObject({
        projectId: N15_A,
        expectedCurrentRevision: 1,
      });

      const settleCharter = async () => {
        await act(async () => {
          if (saveRejected) {
            rejectCharter({ code: "stale_charter_revision", message: "newer charter" });
          } else {
            resolveCharter(revisedAlpha);
          }
          await heldCharter.catch(() => {});
        });
      };
      const settleBravo = async () => {
        await act(async () => {
          if (bravoPreflightLost) {
            rejectBravo(new Error("bravo preflight lost"));
          } else {
            rows.unshift(
              bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_B, "Bravo Project"),
            );
            resolveBravo(bcn300Receipt(N15_B, BCN300_RUN_1, N15_B_COMMAND));
          }
          await heldBravo.catch(() => {});
        });
      };

      if (mode === "before") {
        await settleCharter();
        expect(await screen.findByText("Charter revision 2")).toBeVisible();
        expect(
          screen.getByText(
            "The Charter is now revision 2. Bind a new Repository revision before planning work against it.",
          ),
        ).toBeVisible();
        expect(
          screen.getByText(
            "The Charter is now revision 2. Publish a new Policy revision before evaluating candidates.",
          ),
        ).toBeVisible();
      }

      await openProjectByLink(user, N15_B, "Bravo Project");
      expect(screen.getByText("Charter revision 1")).toBeVisible();
      expect(screen.getByText(/gate: n15-bravo-only-command/)).toBeVisible();

      if (bravoEditorOpen) {
        await user.click(screen.getByRole("button", { name: "Revise Charter" }));
        expect(screen.getByRole("form", { name: "Revise Project Charter" })).toBeVisible();
        expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
        await settleCharter();
        expect(screen.getByRole("form", { name: "Revise Project Charter" })).toBeVisible();
        expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.getByText("Charter revision 1")).toBeVisible();
        expect(screen.getByText("1 preserved revision")).toBeVisible();
        expect(screen.queryByText(/The Charter is now revision 2/)).toBeNull();
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findByRole("button", { name: /Alpha Project.*revision 2/i })).toBeVisible();
        expect(screen.getByRole("button", { name: /Bravo Project.*revision 1/i })).toBeVisible();
        expect(counts.recentReads).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      const preflightRegion = () => within(screen.getByRole("region", { name: "Check preflight" }));
      await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
      expect(await preflightRegion().findByRole("button", { name: "Preflighting…" })).toBeDisabled();
      expect(preflightRequests).toEqual([{ projectId: N15_B }]);

      if (bravoSettlesFirst) {
        await settleBravo();
        await settleCharter();
      } else {
        if (mode !== "before") {
          await settleCharter();
          expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
          expect(screen.getByText("Charter revision 1")).toBeVisible();
          expect(screen.getByText("1 preserved revision")).toBeVisible();
          expect(screen.queryByText(/The Charter is now revision 2/)).toBeNull();
          expect(preflightRegion().getByRole("button", { name: "Preflighting…" })).toBeDisabled();
          expect(screen.getByRole("button", { name: "Revise Charter" })).toBeDisabled();
          expect(screen.getByRole("button", { name: "All Projects" })).toBeDisabled();
          expect(screen.queryByRole("alert")).toBeNull();
        }
        await settleBravo();
      }

      expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(screen.getByText("Charter revision 1")).toBeVisible();
      expect(screen.getByText("1 preserved revision")).toBeVisible();
      expect(screen.getByText(/gate: n15-bravo-only-command/)).toBeVisible();
      expect(screen.queryByText(/The Charter is now revision 2/)).toBeNull();
      expect(preflightRegion().getByRole("button", { name: "Preflight checks" })).toBeEnabled();
      expect(preflightRegion().queryByText(N15_A_COMMAND)).toBeNull();

      if (bravoPreflightLost) {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Beacon could not complete that local request.",
        );
        expect(
          screen.queryByText("This Charter changed. Reload the current revision before publishing."),
        ).toBeNull();
        expect(preflightRegion().queryByText(N15_B_COMMAND)).toBeNull();
      } else {
        expect(preflightRegion().getByText(N15_B_COMMAND)).toBeVisible();
        expect(screen.queryByRole("alert")).toBeNull();
      }

      // Portfolio stays accurate when returning to All Projects.
      await user.click(screen.getByRole("button", { name: "All Projects" }));
      expect(
        await screen.findByRole("button", {
          name: new RegExp(`Alpha Project.*revision ${saveRejected ? 1 : 2}`, "i"),
        }),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: /Bravo Project.*revision 1/i })).toBeVisible();

      // Workspace-scoped Briefing notice reflects Bravo's preflight cleanly.
      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(
        panel.getByText(
          bravoPreflightLost
            ? "Preflight status unknown. Refresh Receipts to check."
            : "Preflight recorded. Refresh Receipts to update this list.",
        ),
      ).toBeVisible();
      expect(recentReadArgs).toEqual([{ window: 50 }]);
      expect(preflightRequests).toEqual([{ projectId: N15_B }]);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each(["refused-switch-ok", "refused-switch-rejected-then-retry"] as const)(
    "keeps current-view Charter saves, refused switches, and legitimate retries working (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const revisedAlpha = alphaCharterRev2();
      let resolveFirst!: (value: typeof revisedAlpha) => void;
      let rejectFirst!: (reason: unknown) => void;
      const heldFirst = new Promise<typeof revisedAlpha>((resolve, reject) => {
        resolveFirst = resolve;
        rejectFirst = reject;
      });
      let charterAttempts = 0;

      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (command === "project" && projectId === N15_B) {
          return Promise.reject({ code: "project_not_found", message: "unavailable" });
        }
        if (command === "project_policy") {
          return Promise.resolve(bcn300Policy(projectId ?? N15_A));
        }
        if (command === "project_policy_history") {
          return Promise.resolve([bcn300Policy(projectId ?? N15_A)]);
        }
        if (command === "revise_project_charter") {
          charterAttempts += 1;
          return charterAttempts === 1 ? heldFirst : Promise.resolve(revisedAlpha);
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);

      await user.click(screen.getByRole("button", { name: "Revise Charter" }));
      const purpose = screen.getByLabelText("Purpose");
      await user.clear(purpose);
      await user.type(purpose, "New Alpha purpose.");
      await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
      expect(charterAttempts).toBe(1);

      // Refused switch leaves Alpha selected.
      const linkInput = screen.getByLabelText("Beacon link");
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(
        await screen.findByText("Beacon could not open the Project named by that link."),
      ).toBeVisible();
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();

      await act(async () => {
        if (mode === "refused-switch-rejected-then-retry") {
          rejectFirst({ code: "stale_charter_revision", message: "stale" });
        } else {
          resolveFirst(revisedAlpha);
        }
        await heldFirst.catch(() => {});
      });

      if (mode === "refused-switch-rejected-then-retry") {
        expect(
          screen.getByText("This Charter changed. Reload the current revision before publishing."),
        ).toBeVisible();
        expect(screen.getByRole("form", { name: "Revise Project Charter" })).toBeVisible();
        const retryButton = screen.getByRole("button", { name: "Publish revision 2" });
        expect(retryButton).toBeEnabled();
        await user.click(retryButton);
        expect(charterAttempts).toBe(2);
      }

      expect(await screen.findByText("Charter revision 2")).toBeVisible();
      expect(screen.getByText("2 preserved revisions")).toBeVisible();
      expect(
        screen.getByText(
          "The Charter is now revision 2. Bind a new Repository revision before planning work against it.",
        ),
      ).toBeVisible();
      expect(
        screen.getByText(
          "The Charter is now revision 2. Publish a new Policy revision before evaluating candidates.",
        ),
      ).toBeVisible();
      await user.click(screen.getByRole("button", { name: "All Projects" }));
      expect(await screen.findByRole("button", { name: /Alpha Project.*revision 2/i })).toBeVisible();
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each([
    "reopen-alpha-ok",
    "reopen-alpha-rejected",
    "all-projects-ok",
    "all-projects-rejected",
    "create-form-ok",
    "blur-refocus",
    "lock-unlock",
    "workspace-change",
  ] as const)(
    "discards a delayed Alpha Charter save on same-ID reopen, portfolio/create leave, and session or Workspace change (%s)",
    async (mode) => {
      const user = userEvent.setup();
      let currentWorkspaceId: string = acceptedOrganization.workspaceId;
      const revisedAlpha = alphaCharterRev2(acceptedOrganization.workspaceId);
      let resolveCharter!: (value: typeof revisedAlpha) => void;
      let rejectCharter!: (reason: unknown) => void;
      const heldCharter = new Promise<typeof revisedAlpha>((resolve, reject) => {
        resolveCharter = resolve;
        rejectCharter = reject;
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
        if (command === "project_policy") {
          return Promise.resolve(bcn300Policy(projectId ?? N15_A, currentWorkspaceId));
        }
        if (command === "project_policy_history") {
          return Promise.resolve([bcn300Policy(projectId ?? N15_A, currentWorkspaceId)]);
        }
        if (command === "revise_project_charter") {
          return heldCharter;
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);

      await user.click(screen.getByRole("button", { name: "Revise Charter" }));
      const purpose = screen.getByLabelText("Purpose");
      await user.clear(purpose);
      await user.type(purpose, "New Alpha purpose.");
      await user.click(screen.getByRole("button", { name: "Publish revision 2" }));

      const releaseBusyViaFailedLink = async () => {
        const linkInput = screen.getByLabelText("Beacon link");
        await user.clear(linkInput);
        await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(
          await screen.findByText("Beacon could not open the Project named by that link."),
        ).toBeVisible();
      };

      if (mode === "reopen-alpha-ok" || mode === "reopen-alpha-rejected") {
        await releaseBusyViaFailedLink();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
        await screen.findByRole("heading", { name: "Alpha Project" });
      } else if (mode === "all-projects-ok" || mode === "all-projects-rejected") {
        await releaseBusyViaFailedLink();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await user.click(screen.getByRole("button", { name: "Projects" }));
      } else if (mode === "create-form-ok") {
        await releaseBusyViaFailedLink();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await user.click(screen.getByRole("button", { name: "Create Project" }));
        expect(await screen.findByLabelText("Project name")).toBeVisible();
      } else if (mode === "blur-refocus" || mode === "workspace-change") {
        fireEvent.blur(window);
        expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        if (mode === "workspace-change") {
          currentWorkspaceId = "99999999-9999-4999-8999-999999999999";
        }
        fireEvent.focus(window);
        await screen.findByRole("heading", { name: "Briefing" });
        expect(await screen.findByRole("button", { name: "Refresh Receipts" })).toBeEnabled();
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
          rejectCharter({ code: "stale_charter_revision", message: "stale" });
        } else {
          resolveCharter(revisedAlpha);
        }
        await heldCharter.catch(() => {});
      });

      if (mode === "all-projects-ok" || mode === "all-projects-rejected") {
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(screen.queryByText("Charter revision 2")).toBeNull();
        expect(
          screen.getByRole("button", {
            name: new RegExp(`Alpha Project.*revision ${mode === "all-projects-ok" ? 2 : 1}`, "i"),
          }),
        ).toBeVisible();
        expect(
          screen.queryByText("This Charter changed. Reload the current revision before publishing."),
        ).toBeNull();
        expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
      } else if (mode === "create-form-ok") {
        expect(screen.getByLabelText("Project name")).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByRole("button", { name: /Alpha Project.*revision 2/i })).toBeVisible();
      } else {
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.getByText("Charter revision 1")).toBeVisible();
        expect(screen.getByText("1 preserved revision")).toBeVisible();
        expect(screen.queryByText(/The Charter is now revision 2/)).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        const expectedPortfolioRev =
          mode === "reopen-alpha-ok" || mode === "blur-refocus" ? 2 : 1;
        expect(
          await screen.findByRole("button", {
            name: new RegExp(`Alpha Project.*revision ${expectedPortfolioRev}`, "i"),
          }),
        ).toBeVisible();
      }
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each([
    "charter-mid",
    "binding-mid",
    "preflight-mid",
    "preflight-mid-then-bravo-error",
    "charter-late-after-bravo-error",
    "charter-stay",
    "binding-stay",
    "preflight-stay",
    "preflight-stay-valid",
  ] as const)(
    "clears prior Project action alerts on Bravo adoption while preserving refused switches and Bravo errors (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const kind = mode.startsWith("charter")
        ? "charter"
        : mode.startsWith("binding")
          ? "binding"
          : "preflight";
      const isStay = mode.includes("-stay");
      const isMid = mode.includes("-mid");
      const alphaCommand =
        kind === "charter"
          ? "revise_project_charter"
          : kind === "binding"
            ? "bind_project_repository"
            : "preflight_project_checks";

      let resolveAlpha!: (value: unknown) => void;
      let rejectAlpha!: (reason: unknown) => void;
      const heldAlpha = new Promise<unknown>((resolve, reject) => {
        resolveAlpha = resolve;
        rejectAlpha = reject;
      });
      let releaseBravoOpen!: () => void;
      let refuseBravoOpen!: (reason: unknown) => void;
      const heldBravoOpen = new Promise<void>((resolve, reject) => {
        releaseBravoOpen = resolve;
        refuseBravoOpen = reject;
      });

      const alphaRequests: string[] = [];
      const bravoOpenings: string[] = [];
      const { recentReadArgs } = installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (command === "project" && projectId === N15_B) {
          bravoOpenings.push(projectId);
          return heldBravoOpen.then(() => base(command, args));
        }
        if (command === alphaCommand && projectId === N15_A) {
          alphaRequests.push(projectId);
          return heldAlpha;
        }
        if (mode === "preflight-mid-then-bravo-error" && command === "preflight_project_checks" && projectId === N15_B) {
          return Promise.reject(new Error("Bravo preflight failed"));
        }
        if (mode === "charter-late-after-bravo-error" && command === "revise_project_charter" && projectId === N15_B) {
          return Promise.reject({ code: "stale_charter_revision", message: "bravo charter changed" });
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      await openAlphaFromBriefing(user);

      if (kind === "charter") {
        await user.click(screen.getByRole("button", { name: "Revise Charter" }));
        const purpose = screen.getByLabelText("Purpose");
        await user.clear(purpose);
        await user.type(purpose, "New Alpha purpose.");
        await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
      } else if (kind === "binding") {
        await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
        await user.type(screen.getByLabelText("Check 1 arguments"), "alpha-updated");
        await user.click(screen.getByRole("button", { name: "Bind Repository revision 2" }));
      } else {
        await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      }
      expect(alphaRequests).toEqual([N15_A]);

      const alphaError =
        kind === "charter"
          ? { code: "stale_charter_revision", message: "newer charter" }
          : kind === "binding"
            ? { code: "stale_project_repository", message: "newer binding" }
            : new Error("Synthetic Alpha preflight failure");
      const expectedAlphaAlert =
        kind === "charter"
          ? "This Charter changed. Reload the current revision before publishing."
          : kind === "binding"
            ? "This binding changed. Reload the current revision before binding."
            : "Beacon could not complete that local request.";

      const settleAlpha = async () => {
        await act(async () => {
          if (mode === "preflight-stay-valid") {
            resolveAlpha(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
          } else {
            rejectAlpha(alphaError);
          }
          await heldAlpha.catch(() => {});
        });
      };

      const linkInput = screen.getByLabelText("Beacon link");
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(bravoOpenings).toEqual([N15_B]);
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();

      if (isMid || mode === "preflight-stay-valid") {
        await settleAlpha();
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
        if (mode === "preflight-stay-valid") {
          expect(screen.getByText(N15_A_COMMAND)).toBeVisible();
        } else {
          expect(screen.getByRole("alert")).toHaveTextContent(expectedAlphaAlert);
        }
      }

      if (isStay) {
        await act(async () => {
          refuseBravoOpen({ code: "project_not_found", message: "unavailable" });
          await heldBravoOpen.catch(() => {});
        });
        expect(
          await screen.findByText("Beacon could not open the Project named by that link."),
        ).toBeVisible();
        if (mode !== "preflight-stay-valid") {
          await settleAlpha();
          expect(screen.getByRole("alert")).toHaveTextContent(expectedAlphaAlert);
          expect(screen.getByText("That Project is no longer available in this Workspace.")).toBeVisible();
          expect(screen.getByText("Beacon could not open the Project named by that link.")).toBeVisible();
        } else {
          expect(screen.getByText(N15_A_COMMAND)).toBeVisible();
          expect(screen.getByText("Execution would be admissible")).toBeVisible();
          expect(screen.getByRole("alert")).toHaveTextContent(
            "That Project is no longer available in this Workspace.",
          );
        }
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      } else {
        await act(async () => {
          releaseBravoOpen();
          await heldBravoOpen;
        });
        expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);

        if (mode === "preflight-mid-then-bravo-error") {
          const preflightRegion = within(screen.getByRole("region", { name: "Check preflight" }));
          await user.click(preflightRegion.getByRole("button", { name: "Preflight checks" }));
          expect(await screen.findByRole("alert")).toHaveTextContent(
            "Beacon could not complete that local request.",
          );
        } else if (mode === "charter-late-after-bravo-error") {
          await user.click(screen.getByRole("button", { name: "Revise Charter" }));
          const purpose = screen.getByLabelText("Purpose");
          await user.clear(purpose);
          await user.type(purpose, "New Bravo purpose.");
          await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
          expect(await screen.findByRole("alert")).toHaveTextContent(
            "This Charter changed. Reload the current revision before publishing.",
          );
          await settleAlpha();
          expect(screen.getByRole("alert")).toHaveTextContent(
            "This Charter changed. Reload the current revision before publishing.",
          );
        }
      }

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      if (kind === "preflight") {
        expect(
          panel.getByText(
            mode === "preflight-stay-valid"
              ? "Preflight recorded. Refresh Receipts to update this list."
              : "Preflight status unknown. Refresh Receipts to check.",
          ),
        ).toBeVisible();
      } else {
        expect(panel.getByText("No Receipts yet.")).toBeVisible();
      }
      expect(recentReadArgs).toEqual([{ window: 50 }]);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each([
    "accepted-displayed",
    "pending-ok",
    "pending-lost",
    "pending-lost-mid-save",
    "canceled",
    "failed-save",
    "abandoned-save-on-bravo",
  ] as const)(
    "retires prior preflight state when a displayed Charter advances while preserving canceled, failed, and abandoned saves (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const revisedAlpha = alphaCharterRev2();
      const isPending = mode.startsWith("pending");
      const holdCharter = mode === "pending-lost-mid-save" || mode === "abandoned-save-on-bravo";

      let resolvePreflight!: (value: ReturnType<typeof bcn300Receipt>) => void;
      let rejectPreflight!: (reason: Error) => void;
      const heldPreflight = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
        resolvePreflight = resolve;
        rejectPreflight = reject;
      });
      let resolveCharter!: (value: typeof revisedAlpha) => void;
      const heldCharter = new Promise<typeof revisedAlpha>((resolve) => {
        resolveCharter = resolve;
      });

      const charterRequests: string[] = [];
      const preflightRequests: string[] = [];
      const { recentReadArgs } = installBcn300Adapter({
        onPreflight: (_attempt, projectId) => {
          preflightRequests.push(projectId);
          if (projectId === N15_A && isPending) return heldPreflight;
          return Promise.resolve(
            projectId === N15_B
              ? bcn300Receipt(N15_B, BCN300_RUN_2, N15_B_COMMAND)
              : bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND),
          );
        },
      });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (command === "project" && projectId === N15_B && mode !== "abandoned-save-on-bravo") {
          return Promise.reject({ code: "project_not_found", message: "unavailable" });
        }
        if (command === "revise_project_charter") {
          charterRequests.push(String(projectId));
          if (mode === "failed-save") {
            return Promise.reject({ code: "stale_charter_revision", message: "newer charter" });
          }
          return holdCharter ? heldCharter : Promise.resolve(revisedAlpha);
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      await openAlphaFromBriefing(user);

      const preflightRegion = () => within(screen.getByRole("region", { name: "Check preflight" }));
      if (mode !== "abandoned-save-on-bravo") {
        await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
        if (isPending) {
          expect(
            await preflightRegion().findByRole("button", { name: "Preflighting…" }),
          ).toBeDisabled();
          const linkInput = screen.getByLabelText("Beacon link");
          await user.clear(linkInput);
          await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
          await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
          expect(
            await screen.findByText("Beacon could not open the Project named by that link."),
          ).toBeVisible();
        } else {
          expect(await preflightRegion().findByText(N15_A_COMMAND)).toBeVisible();
        }
      }

      await user.click(screen.getByRole("button", { name: "Revise Charter" }));
      const purpose = screen.getByLabelText("Purpose");
      await user.clear(purpose);
      await user.type(purpose, "New Alpha purpose.");

      if (mode === "canceled") {
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByText("Charter revision 1")).toBeVisible();
        expect(screen.queryByText(/The Charter is now revision 2/)).toBeNull();
        expect(preflightRegion().getByText(N15_A_COMMAND)).toBeVisible();
        expect(preflightRegion().getByText("Execution would be admissible")).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(charterRequests).toEqual([]);
      } else if (mode === "failed-save") {
        await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "This Charter changed. Reload the current revision before publishing.",
        );
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByText("Charter revision 1")).toBeVisible();
        expect(screen.queryByText(/The Charter is now revision 2/)).toBeNull();
        expect(preflightRegion().getByText(N15_A_COMMAND)).toBeVisible();
        expect(preflightRegion().getByText("Execution would be admissible")).toBeVisible();
        expect(charterRequests).toEqual([N15_A]);
      } else if (mode === "abandoned-save-on-bravo") {
        await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
        await openProjectByLink(user, N15_B, "Bravo Project");
        await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
        expect(await preflightRegion().findByText(N15_B_COMMAND)).toBeVisible();
        await act(async () => {
          resolveCharter(revisedAlpha);
          await heldCharter;
        });
        expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.getByText("Charter revision 1")).toBeVisible();
        expect(screen.queryByText(/The Charter is now revision 2/)).toBeNull();
        expect(preflightRegion().getByText(N15_B_COMMAND)).toBeVisible();
        expect(preflightRegion().getByText("Execution would be admissible")).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findByRole("button", { name: /Alpha Project.*revision 2/i })).toBeVisible();
        expect(screen.getByRole("button", { name: /Bravo Project.*revision 1/i })).toBeVisible();
      } else {
        await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
        if (mode === "pending-lost-mid-save") {
          await act(async () => {
            rejectPreflight(new Error("mid-save prior preflight failure"));
            await heldPreflight.catch(() => {});
          });
          expect(screen.getByRole("alert")).toHaveTextContent(
            "Beacon could not complete that local request.",
          );
          await act(async () => {
            resolveCharter(revisedAlpha);
            await heldCharter;
          });
        }

        expect(await screen.findByText("Charter revision 2")).toBeVisible();
        expect(
          screen.getByText(
            "The Charter is now revision 2. Bind a new Repository revision before planning work against it.",
          ),
        ).toBeVisible();
        if (mode === "pending-ok" || mode === "pending-lost") {
          expect(preflightRegion().getByRole("button", { name: "Preflighting…" })).toBeDisabled();
          expect(preflightRequests).toEqual([N15_A]);
          await act(async () => {
            if (mode === "pending-lost") {
              rejectPreflight(new Error("delayed prior preflight failure"));
            } else {
              resolvePreflight(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
            }
            await heldPreflight.catch(() => {});
          });
        }

        expect(preflightRegion().queryByText(N15_A_COMMAND)).toBeNull();
        expect(preflightRegion().queryByText("Execution would be admissible")).toBeNull();
        expect(preflightRegion().getByRole("button", { name: "Preflight checks" })).toBeEnabled();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        if (mode === "pending-lost" || mode === "pending-lost-mid-save") {
          expect(preflightRegion().getByText(/Preflight status unknown/)).toBeVisible();
        }
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findByRole("button", { name: /Alpha Project.*revision 2/i })).toBeVisible();
      }

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(
        panel.getByText(
          mode === "pending-lost" || mode === "pending-lost-mid-save"
            ? "Preflight status unknown. Refresh Receipts to check."
            : "Preflight recorded. Refresh Receipts to update this list.",
        ),
      ).toBeVisible();
      expect(recentReadArgs).toEqual([{ window: 50 }]);
      expect(preflightRequests).toEqual([mode === "abandoned-save-on-bravo" ? N15_B : N15_A]);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each([
    "early-refused",
    "early-lost",
    "pending-refused",
    "pending-lost",
    "settled-refused",
    "settled-lost",
    "stale-binding-rejected",
    "newer-c2-binding-won",
  ] as const)(
    "preserves newer Charter preflight, stale binding warning, and newer bindings when an older C1 binding settles (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const revisedAlpha = alphaCharterRev2();
      const rev2Command = "n15-alpha-rev2-command";
      const rev3Command = "n15-alpha-rev3-command";
      const bindingC1Rev2 = {
        ...n15Repository(N15_A, rev2Command),
        revision: 2,
        authoredAtMs: 301,
      };
      const bindingC2Rev3 = {
        ...n15Repository(N15_A, rev3Command),
        revision: 3,
        charterRevision: 2,
        authoredAtMs: 305,
        appliesToCurrentCharter: true,
      };
      const baseReceipt = n15Receipt(N15_A, BCN300_RUN_1, rev2Command);
      const staleRefusalReceipt = {
        ...baseReceipt,
        outcome: "binding_stale_for_charter",
        charterRevision: 2,
        repositoryRevision: 2,
        policyCharterRevision: 2,
        policyRepositoryRevision: 2,
        notVerified: ["binding is stale"],
        resolvedChecks: baseReceipt.resolvedChecks.map((row) => ({
          ...row,
          resolvedWorkingDirectory: { kind: "absent", reason: "the step was not reached" },
        })),
      };

      let resolveOldBinding!: (value: typeof bindingC1Rev2) => void;
      let rejectOldBinding!: (reason: unknown) => void;
      const heldOldBinding = new Promise<typeof bindingC1Rev2>((resolve, reject) => {
        resolveOldBinding = resolve;
        rejectOldBinding = reject;
      });
      let resolvePreflight!: (value: unknown) => void;
      let rejectPreflight!: (reason: Error) => void;
      const heldPreflight = new Promise<unknown>((resolve, reject) => {
        resolvePreflight = resolve;
        rejectPreflight = reject;
      });

      const bindRequests: unknown[] = [];
      const charterRequests: string[] = [];
      const preflightRequests: string[] = [];
      let storedRepositoryRevision = 1;
      const { recentReadArgs } = installBcn300Adapter({
        onPreflight: (_attempt, projectId) => {
          preflightRequests.push(projectId);
          if (mode === "newer-c2-binding-won") {
            return Promise.resolve({
              ...bcn300Receipt(N15_A, BCN300_RUN_2, rev3Command, "verified", 3),
              charterRevision: 2,
              policyCharterRevision: 2,
            });
          }
          if (mode === "stale-binding-rejected") {
            return Promise.resolve(staleRefusalReceipt);
          }
          return heldPreflight;
        },
      });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (command === "project" && projectId === N15_B) {
          return Promise.reject({ code: "project_not_found", message: "unavailable" });
        }
        if (command === "bind_project_repository") {
          const request = args as {
            projectId: string;
            expectedCharterRevision: number;
            expectedPriorRepositoryRevision: number | null;
          };
          bindRequests.push(args);
          if (bindRequests.length === 1) {
            if (
              request.expectedCharterRevision !== 1 ||
              request.expectedPriorRepositoryRevision !== storedRepositoryRevision
            ) {
              return Promise.reject({
                code: "stale_project_repository",
                message: "newer revision",
              });
            }
            if (mode !== "stale-binding-rejected") {
              storedRepositoryRevision = 2;
            }
            return heldOldBinding;
          }
          // Enforce project_repository.rs revision validation: once R2 exists, prior 1 is stale
          // and only an explicit prior 2 under Charter 2 may advance to R3.
          if (
            request.expectedCharterRevision === 2 &&
            request.expectedPriorRepositoryRevision === storedRepositoryRevision &&
            storedRepositoryRevision === 2
          ) {
            storedRepositoryRevision = 3;
            return Promise.resolve(bindingC2Rev3);
          }
          return Promise.reject({ code: "stale_project_repository", message: "newer revision" });
        }
        if (command === "revise_project_charter") {
          charterRequests.push(String(projectId));
          return Promise.resolve(revisedAlpha);
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      await openAlphaFromBriefing(user);

      // Start binding R2 under Charter 1 and hold its reply.
      await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
      await user.clear(screen.getByLabelText("Check 1 arguments"));
      await user.type(screen.getByLabelText("Check 1 arguments"), rev2Command);
      await user.click(screen.getByRole("button", { name: "Bind Repository revision 2" }));
      expect(bindRequests).toEqual([
        expect.objectContaining({
          projectId: N15_A,
          expectedCharterRevision: 1,
          expectedPriorRepositoryRevision: 1,
        }),
      ]);

      // Refused Bravo link leaves Alpha open and releases global busy.
      const linkInput = screen.getByLabelText("Beacon link");
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(
        await screen.findByText("Beacon could not open the Project named by that link."),
      ).toBeVisible();

      const preflightRegion = () => within(screen.getByRole("region", { name: "Check preflight" }));
      const settleOldBinding = async () => {
        await act(async () => {
          if (mode === "stale-binding-rejected") {
            rejectOldBinding({ code: "stale_project_repository", message: "newer revision" });
          } else {
            resolveOldBinding(bindingC1Rev2);
          }
          await heldOldBinding.catch(() => {});
        });
      };

      const isEarly = mode.startsWith("early-");
      const isPending = mode.startsWith("pending-");
      const isSettled = mode.startsWith("settled-");
      const isLost = mode.endsWith("-lost");

      if (isEarly) await settleOldBinding();

      // Advance displayed Charter to revision 2.
      await user.click(screen.getByRole("button", { name: "Revise Charter" }));
      const purpose = screen.getByLabelText("Purpose");
      await user.clear(purpose);
      await user.type(purpose, "New Alpha purpose.");
      await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
      expect(await screen.findByText("Charter revision 2")).toBeVisible();
      expect(
        screen.getByText(/The Charter is now revision 2\. Bind a new Repository/),
      ).toBeVisible();

      if (mode === "newer-c2-binding-won") {
        // The operator must see R2 before preparing a valid R3 binding against prior 2.
        await settleOldBinding();
        expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
        expect(
          screen.getByText(/The Charter is now revision 2\. Bind a new Repository/),
        ).toBeVisible();

        await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
        await user.clear(screen.getByLabelText("Check 1 arguments"));
        await user.type(screen.getByLabelText("Check 1 arguments"), rev3Command);
        await user.click(screen.getByRole("button", { name: "Bind Repository revision 3" }));
        expect(bindRequests[1]).toEqual(
          expect.objectContaining({
            projectId: N15_A,
            expectedCharterRevision: 2,
            expectedPriorRepositoryRevision: 2,
          }),
        );
        expect(await screen.findByText(/Repository revision 3 · Charter revision 2/)).toBeVisible();
        expect(screen.queryByText(/The Charter is now revision 2\. Bind a new Repository/)).toBeNull();

        await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
        expect(await preflightRegion().findByText("Execution would be admissible")).toBeVisible();
        expect(preflightRegion().getByText(rev3Command)).toBeVisible();

        expect(screen.getByText(/Repository revision 3 · Charter revision 2/)).toBeVisible();
        expect(screen.queryByText(/Repository revision 2 · Charter revision 1/)).toBeNull();
        expect(screen.queryByText(/The Charter is now revision 2\. Bind a new Repository/)).toBeNull();
        expect(screen.getByText("3 preserved Repository revisions")).toBeVisible();
        expect(screen.getByText(/Revision 2 · Charter revision 1/)).toBeInTheDocument();
        expect(screen.getByText(/Revision 3 · Charter revision 2/)).toBeInTheDocument();
        expect(preflightRegion().getByText("Execution would be admissible")).toBeVisible();
        expect(preflightRegion().getByText(rev3Command)).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(charterRequests).toEqual([N15_A]);
        expect(preflightRequests).toEqual([N15_A]);
        expect(recentReadArgs).toEqual([{ window: 50 }]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "stale-binding-rejected") {
        await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
        expect(preflightRegion().getByText(/Preflight recorded for a different revision/)).toBeVisible();
        expect(preflightRegion().queryByText("Refused — binding is stale")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);

        await settleOldBinding();
        expect(screen.getByText("Charter revision 2")).toBeVisible();
        expect(
          screen.getByText(/The Charter is now revision 2\. Bind a new Repository/),
        ).toBeVisible();
        expect(screen.getByText(/Repository revision 1 · Charter revision 1/)).toBeVisible();
        expect(preflightRegion().getByText(/Preflight recorded for a different revision/)).toBeVisible();
        expect(preflightRegion().queryByText("Refused — binding is stale")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(charterRequests).toEqual([N15_A]);
        expect(preflightRequests).toEqual([N15_A]);
        expect(recentReadArgs).toEqual([{ window: 50 }]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      await user.click(preflightRegion().getByRole("button", { name: "Preflight checks" }));
      expect(await preflightRegion().findByRole("button", { name: "Preflighting…" })).toBeDisabled();

      if (isPending) {
        await settleOldBinding();
        const stillPendingButton = preflightRegion().getByRole("button");
        expect(stillPendingButton).toHaveTextContent("Preflighting…");
        expect(stillPendingButton).toBeDisabled();
        expect(
          screen.getByText(/The Charter is now revision 2\. Bind a new Repository/),
        ).toBeVisible();
        expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
        if (!(stillPendingButton as HTMLButtonElement).disabled) {
          await user.click(stillPendingButton);
        }
      }

      await act(async () => {
        if (isLost) {
          rejectPreflight(new Error("unconfirmed current request"));
        } else {
          resolvePreflight(staleRefusalReceipt);
        }
        await heldPreflight.catch(() => {});
      });

      if (isSettled) await settleOldBinding();

      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.getByText("Charter revision 2")).toBeVisible();
      expect(
        screen.getByText(/The Charter is now revision 2\. Bind a new Repository/),
      ).toBeVisible();
      expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
      expect(screen.getByText("2 preserved Repository revisions")).toBeVisible();
      expect(preflightRegion().getByRole("button", { name: "Preflight checks" })).toBeEnabled();
      if (isLost) {
        expect(preflightRegion().queryByText("Refused — binding is stale")).toBeNull();
        expect(screen.queryAllByRole("alert").map((node) => node.textContent)).toEqual([
          "Beacon could not complete that local request.",
        ]);
      } else {
        expect(preflightRegion().getByText("Refused — binding is stale")).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
      }
      expect(charterRequests).toEqual([N15_A]);
      expect(preflightRequests).toEqual([N15_A]);

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(
        panel.getByText(
          isLost
            ? "Preflight status unknown. Refresh Receipts to check."
            : "Preflight recorded. Refresh Receipts to update this list.",
        ),
      ).toBeVisible();
      expect(recentReadArgs).toEqual([{ window: 50 }]);
      await act(async () => expectNoWcagViolations(container));
    },
    15000,
  );
});

describe("Charter inspection", () => {
  resetDesktopBetweenTests();

  const purpose = "Maintain the  tracker.\nKeep it local.";
  const original = {
    ...n15Charter, purpose, autonomyProfile: "observe" as const,
    desiredOutcomes: ["List  tasks", "완료된 작업 표시", "Keep IDs stable"],
    constraints: ["Keep the CLI"], prohibitions: ["Never publish"],
  };
  const second = {
    ...n15Charter, purpose, revision: 2, authoredAtMs: 124, desiredOutcomes: ["Mark tasks complete"],
    constraints: [], prohibitions: [],
  };
  const current = {
    ...second, revision: 3, authoredAtMs: 125, desiredOutcomes: ["Keep IDs stable", "Reopen tasks"],
    constraints: ["Keep the format"], prohibitions: ["No new dependencies"],
  };
  const inspect = (n: number) => screen.getByRole("button", { name: `Inspect Charter revision ${n}` });
  const earlier = () => screen.queryByRole("group", { name: /Saved Charter revision/ });

  async function openHistory() {
    const user = userEvent.setup();
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    const alpha = [original, second, current];
    const bravo = [{ ...original, desiredOutcomes: ["Bravo only"] }, second, current];
    invokeMock.mockImplementation((cmd, args) => {
      const other = (args as { projectId?: string } | undefined)?.projectId === N15_B;
      const history = other ? bravo : alpha;
      if (cmd === "project") {
        const project = other ? n15Project(N15_B, "Bravo Project") : n15Project(N15_A, "Alpha Project");
        return Promise.resolve({ ...project, charter: history.at(-1) });
      }
      if (cmd === "project_charter_history") return Promise.resolve(history);
      if (cmd === "current_project_repository") return Promise.resolve(null);
      if (cmd === "project_repository_history") return Promise.resolve([]);
      return base(cmd, args);
    });
    const { container } = render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    const summary = await screen.findByText("3 preserved revisions");
    return { user, container, summary };
  }

  it("reads the exact earlier brief by keyboard without a request or edit", async () => {
    // Hold only the independent session polls while counting desktop commands.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { user, container, summary } = await openHistory();
    expect(invokeMock).toHaveBeenCalledWith("project_charter_history", { projectId: N15_A });
    invokeMock.mockClear();
    await user.click(summary);
    expect(screen.getByText("Revision 3 (current)")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Inspect Charter revision 3" })).toBeNull();
    expect(screen.queryByText("Never publish")).toBeNull();
    const first = inspect(1);
    expect(first).toHaveAttribute("aria-expanded", "false");
    first.focus();
    await user.keyboard("{Enter}");
    const panel = screen.getByRole("group", { name: "Saved Charter revision 1" });
    expect(panel).toBeVisible();
    expect(panel.id).not.toBe("");
    expect(first).toHaveAttribute("aria-controls", panel.id);
    expect(first).toHaveAttribute("aria-expanded", "true");
    expect(first).toHaveAccessibleName("Hide Charter revision 1");
    expect(first).toHaveFocus();
    const ids = Array.from(container.querySelectorAll("[id]"), (element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
    const saved = within(panel);
    expect(panel.textContent).toContain(purpose);
    for (const name of ["Desired outcomes", "Constraints", "Prohibitions", "Authority envelope"]) {
      expect(saved.getByRole("heading", { name })).toBeVisible();
    }
    expect(saved.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      ...original.desiredOutcomes, ...original.constraints, ...original.prohibitions,
    ]);
    for (const text of ["Observe", "No spend", "External effects prohibited", "The Charter itself starts no work."]) {
      expect(saved.getByText(text)).toBeVisible();
    }
    expect(saved.queryByText("Reopen tasks")).toBeNull();
    expect(screen.getByText("Reopen tasks")).toBeVisible();
    expect(screen.queryByRole("form", { name: "Revise Project Charter" })).toBeNull();
    await user.keyboard(" ");
    expect(earlier()).toBeNull();
    expect(inspect(1)).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(earlier()).toBeVisible();
    expect(invokeMock).not.toHaveBeenCalled();
    vi.useRealTimers();
    await expectNoWcag22Violations(container);
  });

  it("switches between matching purposes, names empty sections and clears on collapse", async () => {
    const { user, summary } = await openHistory();
    await user.click(summary);
    await user.click(inspect(1));
    expect(earlier()).toHaveTextContent("Never publish");
    await user.click(inspect(2));
    expect(inspect(1)).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Never publish")).toBeNull();
    const panel = screen.getByRole("group", { name: "Saved Charter revision 2" });
    expect(earlier()).toBe(panel);
    expect(panel).toHaveTextContent("Mark tasks complete");
    expect(panel).toHaveTextContent("Supervised");
    for (const name of ["Constraints", "Prohibitions"]) {
      const section = within(panel).getByRole("region", { name: `${name} · Charter revision 2` });
      expect(section).toHaveTextContent("None recorded.");
    }
    await expectNoWcag22Violations(document.body);
    await user.click(summary);
    await user.click(summary);
    expect(earlier()).toBeNull();
    expect(inspect(2)).toHaveAttribute("aria-expanded", "false");
  });

  it("dismisses inspection when the open Project receives a replacement history", async () => {
    const user = userEvent.setup();
    const history = [original, second, current];
    const { container, rerender } = render(<CharterHistory history={[...history]} current={current} />);
    await user.click(screen.getByText("3 preserved revisions"));
    await user.click(inspect(1));
    expect(earlier()).toHaveTextContent("Never publish");
    await expectNoWcag22Violations(container);
    // Retain the same Project, revision numbers and Charter data. Only the read was replaced.
    rerender(<CharterHistory history={[...history]} current={current} />);
    expect(earlier()).toBeNull();
    expect(inspect(1)).toHaveAttribute("aria-expanded", "false");
    await expectNoWcag22Violations(container);
  });

  it("forgets selection when switching Projects at the same revision", async () => {
    const { user, summary } = await openHistory();
    await user.click(summary);
    await user.click(inspect(1));
    expect(earlier()).toHaveTextContent("Never publish");
    await openProjectByLink(user, N15_B, "Bravo Project");
    await user.click(screen.getByText("3 preserved revisions"));
    expect(earlier()).toBeNull();
    await user.click(inspect(1));
    expect(earlier()).toHaveTextContent("Bravo only");
    expect(earlier()).not.toHaveTextContent("List  tasks", { normalizeWhitespace: false });
    await expectNoWcag22Violations(document.body);
  });

  it("keeps the current-only history readable without inventing an earlier entry", async () => {
    const user = userEvent.setup();
    installBcn300Adapter();
    render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    const only = await screen.findByText("1 preserved revision");
    await user.click(only);
    expect(screen.getByText("Revision 1 (current)")).toBeVisible();
    expect(earlier()).toBeNull();
    expect(screen.queryByRole("button", { name: /Inspect Charter revision/ })).toBeNull();
    await expectNoWcag22Violations(document.body);
  });
});

describe("Preserved Policy revisions", () => {
  resetDesktopBetweenTests();

  function saved(revision: number, projectId: string = N15_A): ProjectPolicy {
    const initial = bcn300Policy(projectId);
    return {
      ...initial,
      revision,
      authoredAtMs: initial.authoredAtMs + revision,
      teamLeadSelection: {
        ...initial.teamLeadSelection,
        requiredCapabilities: revision === 3
          ? ["work.coordinate_mission", "artifact.evaluate"] : ["work.coordinate_mission"],
        trackRecordRequirements: revision === 2
          ? [{ evidenceKind: "evaluation", minimumCount: 1 }, { evidenceKind: "receipt", minimumCount: 12 }]
          : [{ evidenceKind: "mission_outcome", minimumCount: revision }],
      },
    };
  }

  const inspect = (n: number) => screen.getByRole("button", { name: "Inspect Policy revision " + n });
  const earlier = () => screen.queryByRole("group", { name: /Historical Policy revision/ });

  it("opens preserved Policy criteria from the Project without a command or a draft change", async () => {
    const user = userEvent.setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    const history = [saved(1), saved(2), saved(3)];
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "project_policy") return Promise.resolve(history[2]);
      if (cmd === "project_policy_history") return Promise.resolve(history);
      return base(cmd, args);
    });
    const { container } = render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    const summary = await screen.findByText("3 preserved Policy revisions");
    expect(earlier()).toBeNull();
    expect(screen.queryByText(/Receipts: 12/)).toBeNull();
    invokeMock.mockClear();
    await user.click(summary);
    expect(screen.getAllByRole("button", { name: /Inspect Policy revision/ })).toEqual([inspect(2), inspect(1)]);
    const current = within(summary.closest("details")!).getAllByText(/\(current\)/);
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent("Revision 3 · Charter revision 1 (current)");
    const first = inspect(1);
    first.focus();
    await user.keyboard("{Enter}");
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-expanded", "true");
    expect(first).toHaveAttribute("aria-controls", earlier()!.id);
    const group = within(earlier()!);
    expect(group.getByText("Mission outcomes: 1")).toBeVisible();
    expect(group.getByText("Coordinate Missions")).toBeVisible();
    expect(group.queryByText(/Evaluate Artifacts/)).toBeNull();
    expect(group.getByText(/no appointment or authority/i)).toBeVisible();
    expect(group.getByText("No declared leadership conflict")).toBeVisible();
    expect(group.getByText("Operator adjudication")).toBeVisible();
    expect(screen.getByText("Mission outcomes: 3")).toBeVisible();
    expect(screen.getByText("Coordinate Missions, Evaluate Artifacts")).toBeVisible();
    await user.click(inspect(2));
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Mission outcomes: 1")).toBeNull();
    expect(within(earlier()!).getByText("Evaluations: 1 · Receipts: 12")).toBeVisible();
    expect(invokeMock).not.toHaveBeenCalled();
    vi.useRealTimers();
    await expectNoWcagViolations(container);
    await user.keyboard(" ");
    expect(earlier()).toBeNull();
    expect(inspect(2)).toHaveFocus();
    await user.click(inspect(1));
    await user.click(screen.getByRole("button", { name: "Revise Team Lead Policy" }));
    expect(earlier()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Mission outcomes: 1")).toBeNull();
  });

  it("clears preserved Policy selection on collapse, replacement and navigation", async () => {
    const user = userEvent.setup();
    const initial = [saved(1), saved(2)];
    const renderSection = (history: ProjectPolicy[] | null) => (
      <ProjectPolicySection
        projectId={history?.[0]?.projectId ?? N15_A}
        charterRevision={1}
        policy={history?.at(-1) ?? null}
        history={history}
        draft={null}
        busy={false}
        onOpenComposer={vi.fn()}
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
      />
    );
    const { container, rerender } = render(renderSection(initial));
    const summary = () => screen.getByText("2 preserved Policy revisions");
    await user.click(summary());
    await user.click(inspect(1));
    expect(earlier()).toBeVisible();
    await user.click(summary());
    await user.click(summary());
    expect(earlier()).toBeNull();
    await user.click(inspect(1));
    expect(earlier()).toBeVisible();
    rerender(renderSection([...initial]));
    expect(earlier()).toBeNull();
    await user.click(inspect(1));
    rerender(renderSection([saved(1, N15_B), saved(2, N15_B)]));
    expect(screen.queryByText("Historical Policy revision 1")).toBeNull();
    expect(screen.queryByText("Mission outcomes: 1")).toBeNull();
    rerender(renderSection(null));
    expect(screen.queryByText(/preserved Policy/)).toBeNull();
    expect(screen.getByText("No Team Lead Policy has been published.")).toBeVisible();
    expect(invokeMock).not.toHaveBeenCalled();
    await expectNoWcagViolations(container);
  });

  it("distinguishes the latest preserved Policy from one that applies to the current Charter", async () => {
    const user = userEvent.setup();
    const latest = { ...saved(2), appliesToCurrentCharter: false };
    const { container } = render(
      <ProjectPolicySection projectId={N15_A} charterRevision={2} policy={latest}
        history={[saved(1), latest]} draft={null} busy={false}
        onOpenComposer={vi.fn()} onCancel={vi.fn()} onSubmit={vi.fn()} />,
    );
    await user.click(screen.getByText("2 preserved Policy revisions"));
    expect(screen.getByText(/The Charter is now revision 2/)).toBeVisible();
    expect(screen.queryByText(/\(current\)/)).toBeNull();
    expect(screen.getByText(/Revision 2 · Charter revision 1 \(latest, earlier Charter\)/)).toBeVisible();
    await user.click(inspect(1));
    expect(within(earlier()!).getByText("Mission outcomes: 1")).toBeVisible();
    expect(screen.queryByText(/\(current\)/)).toBeNull();
    await expectNoWcagViolations(container);
  });
});
