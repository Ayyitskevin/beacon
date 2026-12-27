import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  acceptedOrganization,
  status,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
  N15_A,
  N15_B,
  installN16ProjectAdapter,
  installBcn300Adapter,
  openAlphaFromBriefing,
  alphaCharterRev2,
  createDeferred,
  linkLifecycleSampleAvailable,
  linkStatusTexts,
  RECOVERY_GAMMA,
  RECOVERY_DELTA,
  RECOVERY_WS2,
  makeProjectSummary,
  makeWorkspaceProject,
  fillAndSubmitProjectComposer,
  SETTLEMENT_SAMPLE_ID,
  settlementSampleInstallation,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  it.each(["missing row", "listed already", "retry list"] as const)(
    "reconciles a Sample confirmed by status after a lost install reply (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const sample = makeProjectSummary(SETTLEMENT_SAMPLE_ID, "Sample Task Tracker");
      const alpha = makeProjectSummary(N15_A, "Alpha Project");
      const held = createDeferred<unknown>();
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      let installed = false;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "sample_project_status") {
          return Promise.resolve(installed
            ? { state: "installed", installation: settlementSampleInstallation }
            : linkLifecycleSampleAvailable);
        }
        if (cmd === "install_sample_project") {
          installed = true;
          return Promise.reject(new Error("reply lost"));
        }
        if (cmd === "projects") {
          if (!installed) return Promise.resolve(mode === "listed already" ? [alpha, sample] : [alpha]);
          if (count("projects") === 2) return held.promise;
          return Promise.resolve([alpha, sample]);
        }
        if (cmd === "project" && (args as { projectId: string }).projectId === sample.id) {
          return Promise.resolve(makeWorkspaceProject(sample.id, sample.name, acceptedOrganization.workspaceId));
        }
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await click("Projects");
      await screen.findByRole("button", { name: /Alpha Project/i });
      await click("Install Sample Project");
      expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm whether/);
      await click("Briefing");
      expect(count("projects")).toBe(1);
      await click("Projects");
      await screen.findByText(/Installed as a Supervised Project/);
      expect(screen.queryByRole("alert")).toBeNull();
      if (mode !== "listed already") {
        expect(await screen.findByText(/Showing the previous Project list/)).toBeVisible();
        expect(count("projects")).toBe(2);
        expect(screen.queryByRole("button", { name: /Sample Task Tracker/i })).toBeNull();
        await act(async () => {
          if (mode === "retry list") held.reject({ code: "project_unavailable", message: "read failed" });
          else held.resolve([alpha, sample]);
          await held.promise.catch(() => {});
        });
        if (mode === "retry list") {
          expect(screen.getByRole("alert")).toHaveTextContent("Beacon could not verify the Project state.");
          await click("Projects");
        }
      }
      expect(await screen.findByRole("button", { name: /Sample Task Tracker/i })).toBeVisible();
      expect(screen.getByRole("button", { name: /Alpha Project/i })).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(count("projects")).toBe(mode === "listed already" ? 1 : mode === "retry list" ? 3 : 2);
      await click("Briefing");
      await click("Projects");
      await screen.findByText(/Installed as a Supervised Project/);
      expect(count("projects")).toBe(mode === "listed already" ? 1 : mode === "retry list" ? 3 : 2);
      expect(count("project")).toBe(0);
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${sample.id}`,
      );
      await click("Open Beacon link");
      expect(await screen.findByRole("heading", { name: sample.name })).toBeVisible();
      expect(count("project")).toBe(1);
      expect(count("install_sample_project")).toBe(1);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each(["refused", "unconfirmed", "while editing", "installed on return", "check status"] as const)(
    "keeps Sample feedback across Create without claiming an unconfirmed outcome (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const pending = createDeferred<unknown>();
      let installs = 0;
      let lists = 0;
      let statuses = 0;
      let installed = false;
      invokeMock.mockImplementation((command, arg) => {
        if (command === "install_sample_project") {
          installs += 1;
          if (installs === 1) return pending.promise;
          return Promise.resolve({ outcome: "installed", installation: settlementSampleInstallation });
        }
        if (command === "sample_project_status") {
          statuses += 1;
          return Promise.resolve(installed
            ? { state: "installed", installation: settlementSampleInstallation }
            : linkLifecycleSampleAvailable);
        }
        if (command === "projects") lists += 1;
        return base(command, arg);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await click("Projects");
      await click("Install Sample Project");
      await click("Create Project");
      const editing = mode === "while editing" || mode === "installed on return";
      if (!editing) {
        await click("Cancel");
        const install = await screen.findByRole("button", { name: "Install Sample Project" });
        expect(install).toBeDisabled();
        act(() => screen.getByRole("button", { name: "Create Project" }).focus());
      } else {
        await user.type(screen.getByLabelText("Project name"), "Keep editing");
      }
      const selected = document.activeElement;
      const refused = mode === "refused" || mode === "while editing";
      await act(async () => {
        pending.reject(refused ? { code: "sample_project_unavailable" } : new Error("No reply"));
        await pending.promise.catch(() => {});
      });
      expect(installs).toBe(1);
      expect(lists).toBe(1);
      expect(document.activeElement).toBe(selected);
      if (editing) {
        expect(screen.getByLabelText("Project name")).toHaveValue("Keep editing");
        expect(screen.queryByRole("alert")).toBeNull();
        installed = mode === "installed on return";
        await click("Cancel");
      }
      if (mode === "check status") {
        const instruction = screen.getByRole("alert").textContent;
        installed = true;
        await click("Projects");
        expect(statuses).toBe(2);
        await click("Briefing");
        await click("Projects");
        expect(await screen.findByText(/Installed as a Supervised Project/)).toBeVisible();
        expect(statuses).toBe(3);
        expect(installs).toBe(1);
        expect(instruction).toContain("Open Briefing, then return to Projects to check its status.");
      }
      if (installed) {
        expect(await screen.findByText(/Installed as a Supervised Project/)).toBeVisible();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
      } else {
        const install = await screen.findByRole("button", { name: "Install Sample Project" });
        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent(refused
          ? "Beacon refused the Sample Project installation. No Project was published."
          : "Beacon could not confirm whether the Sample Project was installed.");
        expect(install).toBeEnabled();
        expect(installs).toBe(1);
        expect(statuses).toBe(2);
        await user.click(install);
        expect(await screen.findByText("Sample Project installed")).toBeVisible();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(installs).toBe(2);
      }
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each([
    "after-loaded-list",
    "during-overlapping-older-list",
    "list-already-at-2",
    "preserves-higher-rev-3",
    "different-workspace-no-transfer",
    "refused-after-refocus-stays-silent",
  ] as const)(
    "BCN-299 Portfolio: brief refocus reconciles confirmed Charter row for originating verified Workspace without altering detail, editor, or newer rows (%s)",
    async (mode) => {
      const user = userEvent.setup();
      let currentWorkspaceId: string = acceptedOrganization.workspaceId;
      const revisedAlpha = alphaCharterRev2(acceptedOrganization.workspaceId);
      const charterDeferred = createDeferred<typeof revisedAlpha>();
      const returnListDeferred = createDeferred<unknown>();
      const alphaSummaryRev1 = makeProjectSummary(N15_A, "Alpha Project");
      const alphaSummaryRev2 = { ...alphaSummaryRev1, charterRevision: 2 };
      const alphaSummaryRev3 = { ...alphaSummaryRev1, charterRevision: 3 };
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      let projectsCalls = 0;
      let charterCalls = 0;

      installBcn300Adapter({
        lockable: true,
        getWorkspaceId: () => currentWorkspaceId,
      });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        if (command === "sample_project_status") {
          return Promise.resolve(linkLifecycleSampleAvailable);
        }
        if (command === "revise_project_charter") {
          charterCalls += 1;
          return charterDeferred.promise;
        }
        if (command === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            return Promise.resolve([alphaSummaryRev1, bravoSummary]);
          }
          if (mode === "during-overlapping-older-list") {
            return returnListDeferred.promise;
          }
          if (mode === "list-already-at-2") {
            return Promise.resolve([alphaSummaryRev2, bravoSummary]);
          }
          if (mode === "preserves-higher-rev-3") {
            return Promise.resolve([alphaSummaryRev3, bravoSummary]);
          }
          return Promise.resolve([alphaSummaryRev1, bravoSummary]);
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
      await waitFor(() => expect(charterCalls).toBe(1));

      // Brief blur and refocus into the same or different verified Workspace (no lock).
      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
      if (mode === "different-workspace-no-transfer") {
        currentWorkspaceId = RECOVERY_WS2;
      }
      fireEvent.focus(window);
      await screen.findByRole("heading", { name: "Briefing" });
      const nav = screen.getByRole("navigation", { name: "Beacon applications" });
      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(2));
      if (mode !== "during-overlapping-older-list") {
        await screen.findByRole("button", { name: /Alpha Project/i });
      }

      // Settle the pre-refocus Charter save.
      await act(async () => {
        if (mode === "refused-after-refocus-stays-silent") {
          charterDeferred.reject({ code: "stale_charter_revision", message: "stale" });
        } else {
          charterDeferred.resolve(revisedAlpha);
        }
        await charterDeferred.promise.catch(() => {});
      });

      if (mode === "during-overlapping-older-list") {
        await act(async () => {
          returnListDeferred.resolve([alphaSummaryRev1, bravoSummary]);
          await returnListDeferred.promise;
        });
      }

      const portfolio = await screen.findByLabelText("Project portfolio");
      expect(within(portfolio).getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      expect(within(portfolio).getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
      expect(within(portfolio).getAllByRole("button")).toHaveLength(2);

      const expectedRevision =
        mode === "preserves-higher-rev-3"
          ? 3
          : mode === "different-workspace-no-transfer" ||
              mode === "refused-after-refocus-stays-silent"
            ? 1
            : 2;
      expect(within(portfolio).getByRole("button", { name: /Alpha Project/i })).toHaveTextContent(
        new RegExp(`revision ${expectedRevision}`, "i"),
      );
      expect(within(portfolio).getByRole("button", { name: /Bravo Project/i })).toHaveTextContent(
        /revision 1/i,
      );
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(screen.queryByRole("form", { name: "Revise Project Charter" })).toBeNull();
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(charterCalls).toBe(1);
      expect(projectsCalls).toBe(2);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "completes-after-current-list",
    "completes-before-unlock",
    "completes-during-in-flight-list-ignores-obsolete-read",
    "refresh-fails-no-false-absence-then-latest-read-heals",
    "completes-on-briefing-after-visited-projects-no-unsolicited-read",
    "post-lock-failure-does-not-invalidate-or-alert",
    "different-workspace-ignores-old-create",
    "completes-while-unverified-before-first-list",
  ] as const)(
    "BCN-299 Portfolio: post-lock Create Project invalidates inadequate verified Workspace reads without adopting old payload (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const ws2Org = { ...acceptedOrganization, workspaceId: RECOVERY_WS2 };
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const deltaSummary = makeProjectSummary(RECOVERY_DELTA, "Delta Project");
      const gamma = makeWorkspaceProject(
        RECOVERY_GAMMA,
        "Gamma Project",
        acceptedOrganization.workspaceId,
      );
      // Distinct pre-lock payload so any post-lock adoption of stale returned state is caught.
      const staleReturnedGamma = {
        ...gamma,
        name: "Stale Pre-Lock Gamma",
        charter: { ...gamma.charter, revision: 99 },
      };
      const gammaSummary = {
        id: RECOVERY_GAMMA,
        name: "Gamma Project",
        charterRevision: 1,
        autonomyProfile: "supervised" as const,
        createdAtMs: 129,
      } as const;

      const createDeferredObj = createDeferred<unknown>();
      const secondListDeferred = createDeferred<unknown>();
      const thirdListDeferred = createDeferred<unknown>();
      const fourthListDeferred = createDeferred<unknown>();
      const unlockOrgDeferred = createDeferred<unknown>();
      let lockedNow = false;
      let orgCalls = 0;
      let projectsCalls = 0;
      let createCalls = 0;
      let createdOnBackend = false;
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "session_status") {
          return Promise.resolve(status(lockedNow ? "locked" : "unlocked"));
        }
        if (cmd === "lock_session") {
          lockedNow = true;
          return Promise.resolve(status("locked"));
        }
        if (cmd === "authenticate_password") {
          lockedNow = false;
          return Promise.resolve(status("unlocked"));
        }
        if (cmd === "starter_organization") {
          orgCalls += 1;
          if (orgCalls >= 2 && mode === "different-workspace-ignores-old-create") {
            return Promise.resolve(ws2Org);
          }
          if (orgCalls === 2 && mode === "completes-while-unverified-before-first-list") {
            return unlockOrgDeferred.promise;
          }
          return Promise.resolve(acceptedOrganization);
        }
        if (cmd === "sample_project_status") {
          return Promise.resolve(linkLifecycleSampleAvailable);
        }
        if (cmd === "create_project") {
          createCalls += 1;
          return createDeferredObj.promise;
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            return Promise.resolve([alphaSummary, bravoSummary]);
          }
          if (projectsCalls === 2) {
            if (mode === "different-workspace-ignores-old-create") {
              return Promise.resolve([deltaSummary]);
            }
            if (mode === "completes-during-in-flight-list-ignores-obsolete-read") {
              return secondListDeferred.promise;
            }
            return Promise.resolve(
              createdOnBackend ? [alphaSummary, bravoSummary, gammaSummary] : [alphaSummary, bravoSummary],
            );
          }
          if (projectsCalls === 3) {
            if (
              mode === "completes-during-in-flight-list-ignores-obsolete-read" ||
              mode === "refresh-fails-no-false-absence-then-latest-read-heals"
            ) {
              return thirdListDeferred.promise;
            }
            return Promise.resolve([alphaSummary, bravoSummary, gammaSummary]);
          }
          return fourthListDeferred.promise;
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (id === RECOVERY_GAMMA && createdOnBackend) {
            return Promise.resolve(gamma);
          }
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      const nav = screen.getByRole("navigation", { name: "Beacon applications" });
      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });

      await user.click(screen.getByRole("button", { name: "Create Project" }));
      await fillAndSubmitProjectComposer(user, "Gamma Project");
      expect(createCalls).toBe(1);
      expect(projectsCalls).toBe(1);

      // Lock Beacon while Create Project is still in flight.
      await user.click(within(nav).getByRole("button", { name: "Briefing" }));
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
      expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();

      if (mode === "completes-before-unlock") {
        createdOnBackend = true;
        await act(async () => {
          createDeferredObj.resolve(staleReturnedGamma);
          await createDeferredObj.promise;
        });
        expect(projectsCalls).toBe(1);
      }

      await user.type(screen.getByLabelText("Password"), "correct horse battery staple");
      await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));

      if (mode === "completes-while-unverified-before-first-list") {
        expect(await screen.findByText("Loading Briefing")).toBeVisible();
        createdOnBackend = true;
        await act(async () => {
          createDeferredObj.resolve(staleReturnedGamma);
          await createDeferredObj.promise;
        });
        expect(projectsCalls).toBe(1);
        await act(async () => {
          unlockOrgDeferred.resolve(acceptedOrganization);
          await unlockOrgDeferred.promise;
        });
        await screen.findByRole("heading", { name: "Briefing" });
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findByRole("button", { name: /Gamma Project.*revision 1/i })).toBeVisible();
        expect(screen.queryByText(/Stale Pre-Lock Gamma/i)).toBeNull();
        expect(projectsCalls).toBe(2);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      await screen.findByRole("heading", { name: "Briefing" });

      if (mode === "completes-before-unlock") {
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findByRole("button", { name: /Gamma Project.*revision 1/i })).toBeVisible();
        expect(screen.queryByText(/Stale Pre-Lock Gamma/i)).toBeNull();
        expect(projectsCalls).toBe(2);
        expect(createCalls).toBe(1);
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${RECOVERY_GAMMA}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
        expect(projectReads).toEqual([RECOVERY_GAMMA]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(2));

      if (mode === "completes-during-in-flight-list-ignores-obsolete-read") {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${RECOVERY_GAMMA}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        createdOnBackend = true;
        await act(async () => {
          createDeferredObj.resolve(staleReturnedGamma);
          await createDeferredObj.promise;
        });
        await waitFor(() => expect(projectsCalls).toBe(3));
        expect(screen.queryByText(/Stale Pre-Lock Gamma/i)).toBeNull();

        // Obsolete read #2 arrives without Gamma: must be ignored, never inferring absence.
        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary]);
          await secondListDeferred.promise;
        });
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
        expect(projectReads).toEqual([]);

        // Fresh read #3 arrives with Gamma: opens Gamma once.
        await act(async () => {
          thirdListDeferred.resolve([alphaSummary, bravoSummary, gammaSummary]);
          await thirdListDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(projectReads).toEqual([RECOVERY_GAMMA]);
        expect(createCalls).toBe(1);
        expect(projectsCalls).toBe(3);
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "different-workspace-ignores-old-create") {
        expect(await screen.findByRole("button", { name: /Delta Project/i })).toBeVisible();
        createdOnBackend = true;
        await act(async () => {
          createDeferredObj.resolve(staleReturnedGamma);
          await createDeferredObj.promise;
        });
        expect(projectsCalls).toBe(2);
        expect(screen.getAllByRole("button", { name: /Delta Project/i })).toHaveLength(1);
        expect(screen.queryByRole("button", { name: /Gamma Project/i })).toBeNull();
        expect(screen.queryByText(/Stale Pre-Lock Gamma/i)).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
      expect(screen.queryByRole("button", { name: /Gamma Project/i })).toBeNull();

      if (mode === "post-lock-failure-does-not-invalidate-or-alert") {
        await act(async () => {
          createDeferredObj.reject({ code: "invalid_project", message: "refused" });
          await createDeferredObj.promise.catch(() => {});
        });
        expect(projectsCalls).toBe(2);
        expect(screen.getByRole("button", { name: /Alpha Project/i })).toBeVisible();
        expect(screen.queryByRole("button", { name: /Gamma Project/i })).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "completes-on-briefing-after-visited-projects-no-unsolicited-read") {
        await user.click(within(nav).getByRole("button", { name: "Briefing" }));
        await screen.findByRole("heading", { name: "Briefing" });
        createdOnBackend = true;
        await act(async () => {
          createDeferredObj.resolve(staleReturnedGamma);
          await createDeferredObj.promise;
        });
        // No unsolicited projects read while on Briefing.
        expect(projectsCalls).toBe(2);
        expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();

        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findByRole("button", { name: /Gamma Project.*revision 1/i })).toBeVisible();
        expect(screen.queryByText(/Stale Pre-Lock Gamma/i)).toBeNull();
        expect(projectsCalls).toBe(3);
        expect(createCalls).toBe(1);
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // completes-after-current-list & refresh-fails-no-false-absence-then-latest-read-heals
      createdOnBackend = true;
      await act(async () => {
        createDeferredObj.resolve(staleReturnedGamma);
        await createDeferredObj.promise;
      });
      await waitFor(() => expect(projectsCalls).toBe(3));
      expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
      expect(screen.queryByText(/Stale Pre-Lock Gamma/i)).toBeNull();

      if (mode === "refresh-fails-no-false-absence-then-latest-read-heals") {
        await act(async () => {
          thirdListDeferred.reject({ code: "project_unavailable", message: "refresh failed" });
          await thirdListDeferred.promise.catch(() => {});
        });
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();
        // The last list verified after unlocking can keep its keyboard target.
        // Neither a direct click nor a link can use it as the current roster.
        const previous = screen.getByRole("button", { name: /Alpha Project/i });
        expect(previous).toHaveAttribute("aria-disabled", "true");
        expect(screen.getByText(/Showing the previous Project list/)).toBeVisible();
        const opens = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "project").length;
        const before = opens();
        await user.click(previous);
        expect(opens()).toBe(before);
        expect(projectsCalls).toBe(3);

        // Submitting Gamma link while list refresh failed must NOT infer absence; it retries.
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${RECOVERY_GAMMA}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectsCalls).toBe(4));
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

        await act(async () => {
          fourthListDeferred.resolve([alphaSummary, bravoSummary, gammaSummary]);
          await fourthListDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
        expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(projectReads).toEqual([RECOVERY_GAMMA]);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // completes-after-current-list
      const portfolio = await screen.findByLabelText("Project portfolio");
      expect(within(portfolio).getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      expect(within(portfolio).getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
      expect(
        within(portfolio).getAllByRole("button", { name: /Gamma Project.*revision 1/i }),
      ).toHaveLength(1);
      expect(screen.queryByText(/Stale Pre-Lock Gamma/i)).toBeNull();

      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${RECOVERY_GAMMA}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
      expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
      expect(projectReads).toEqual([RECOVERY_GAMMA]);
      expect(createCalls).toBe(1);
      expect(projectsCalls).toBe(3);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "completes-after-current-list-and-status",
    "completes-before-unlock",
    "completes-during-in-flight-list-and-refresh-fails-then-heals",
    "completes-on-briefing-no-unsolicited-status-or-list-read",
    "lost-reply-before-status",
    "lost-reply-after-status",
    "different-workspace-ignores-old-sample-install",
  ] as const)(
    "BCN-299 Portfolio: post-lock Sample Project install invalidates inadequate reads and refreshes Sample status only where relevant (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const ws2Org = { ...acceptedOrganization, workspaceId: RECOVERY_WS2 };
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const deltaSummary = makeProjectSummary(RECOVERY_DELTA, "Delta Project");
      const sampleSummary = makeProjectSummary(SETTLEMENT_SAMPLE_ID, "Sample Task Tracker");
      const sampleProject = makeWorkspaceProject(
        SETTLEMENT_SAMPLE_ID,
        "Sample Task Tracker",
        acceptedOrganization.workspaceId,
      );
      const sampleInstalledStatus = {
        state: "installed",
        installation: settlementSampleInstallation,
      } as const;

      const installDeferred = createDeferred<unknown>();
      const secondListDeferred = createDeferred<unknown>();
      const thirdListDeferred = createDeferred<unknown>();
      const fourthListDeferred = createDeferred<unknown>();
      const secondStatusDeferred = createDeferred<unknown>();
      const thirdStatusDeferred = createDeferred<unknown>();
      let lockedNow = false;
      let orgCalls = 0;
      let projectsCalls = 0;
      let sampleStatusCalls = 0;
      let installCalls = 0;
      let installedOnBackend = false;
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "session_status") {
          return Promise.resolve(status(lockedNow ? "locked" : "unlocked"));
        }
        if (cmd === "lock_session") {
          lockedNow = true;
          return Promise.resolve(status("locked"));
        }
        if (cmd === "authenticate_password") {
          lockedNow = false;
          return Promise.resolve(status("unlocked"));
        }
        if (cmd === "starter_organization") {
          orgCalls += 1;
          if (orgCalls >= 2 && mode === "different-workspace-ignores-old-sample-install") {
            return Promise.resolve(ws2Org);
          }
          return Promise.resolve(acceptedOrganization);
        }
        if (cmd === "install_sample_project") {
          installCalls += 1;
          return installDeferred.promise;
        }
        if (cmd === "sample_project_status") {
          sampleStatusCalls += 1;
          if (mode === "different-workspace-ignores-old-sample-install") {
            return Promise.resolve(linkLifecycleSampleAvailable);
          }
          if (mode === "completes-during-in-flight-list-and-refresh-fails-then-heals") {
            if (sampleStatusCalls === 1) return Promise.resolve(linkLifecycleSampleAvailable);
            if (sampleStatusCalls === 2) return secondStatusDeferred.promise;
            return thirdStatusDeferred.promise;
          }
          return Promise.resolve(
            installedOnBackend ? sampleInstalledStatus : linkLifecycleSampleAvailable,
          );
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            return Promise.resolve([alphaSummary, bravoSummary]);
          }
          if (projectsCalls === 2) {
            if (mode === "different-workspace-ignores-old-sample-install") {
              return Promise.resolve([deltaSummary]);
            }
            if (mode === "completes-during-in-flight-list-and-refresh-fails-then-heals") {
              return secondListDeferred.promise;
            }
            return Promise.resolve(
              installedOnBackend
                ? [alphaSummary, bravoSummary, sampleSummary]
                : [alphaSummary, bravoSummary],
            );
          }
          if (projectsCalls === 3) {
            if (mode === "completes-during-in-flight-list-and-refresh-fails-then-heals") {
              return thirdListDeferred.promise;
            }
            return Promise.resolve([alphaSummary, bravoSummary, sampleSummary]);
          }
          return fourthListDeferred.promise;
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (id === SETTLEMENT_SAMPLE_ID && installedOnBackend) {
            return Promise.resolve(sampleProject);
          }
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      const nav = screen.getByRole("navigation", { name: "Beacon applications" });
      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });

      await user.click(await screen.findByRole("button", { name: "Install Sample Project" }));
      expect(installCalls).toBe(1);
      expect(projectsCalls).toBe(1);
      expect(sampleStatusCalls).toBe(1);

      await user.click(within(nav).getByRole("button", { name: "Briefing" }));
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
      expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();

      if (mode === "completes-before-unlock") {
        installedOnBackend = true;
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        expect(projectsCalls).toBe(1);
        expect(sampleStatusCalls).toBe(1);
      }

      await user.type(screen.getByLabelText("Password"), "correct horse battery staple");
      await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
      await screen.findByRole("heading", { name: "Briefing" });

      if (mode === "completes-before-unlock") {
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findByRole("button", { name: /Sample Task Tracker/i })).toBeVisible();
        expect(
          await screen.findByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
        expect(projectsCalls).toBe(2);
        expect(sampleStatusCalls).toBe(2);
        expect(installCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(2));
      await waitFor(() => expect(sampleStatusCalls).toBe(2));

      if (mode === "lost-reply-before-status" || mode === "lost-reply-after-status") {
        await screen.findByRole("button", { name: /Alpha Project/i });
        expect(screen.getByRole("button", { name: "Install Sample Project" })).toBeDisabled();
        installedOnBackend = true;
        const loseReply = () => act(async () => {
          installDeferred.reject(new Error("reply lost"));
          await installDeferred.promise.catch(() => {});
        });
        if (mode === "lost-reply-before-status") await loseReply();
        expect(projectsCalls).toBe(2);
        await user.click(within(nav).getByRole("button", { name: "Briefing" }));
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        await screen.findByText(/Installed as a Supervised Project/);
        if (mode === "lost-reply-after-status") await loseReply();
        await waitFor(() => expect(projectsCalls).toBe(3));
        expect(await screen.findByRole("button", { name: /Sample Task Tracker/i })).toBeVisible();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByText("Sample Project installed")).toBeNull();
        expect(projectReads).toEqual([]);
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${SETTLEMENT_SAMPLE_ID}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(await screen.findByRole("heading", { name: "Sample Task Tracker" })).toBeVisible();
        expect(projectReads).toEqual([SETTLEMENT_SAMPLE_ID]);
        expect(installCalls).toBe(1);
        expect(sampleStatusCalls).toBe(3);
        expect(projectsCalls).toBe(3);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "different-workspace-ignores-old-sample-install") {
        expect(await screen.findByRole("button", { name: /Delta Project/i })).toBeVisible();
        expect(await screen.findByRole("button", { name: "Install Sample Project" })).toBeVisible();
        installedOnBackend = true;
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        expect(projectsCalls).toBe(2);
        expect(sampleStatusCalls).toBe(2);
        expect(screen.getByRole("button", { name: "Install Sample Project" })).toBeVisible();
        expect(screen.queryByRole("button", { name: /Sample Task Tracker/i })).toBeNull();
        expect(installCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "completes-during-in-flight-list-and-refresh-fails-then-heals") {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${SETTLEMENT_SAMPLE_ID}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        installedOnBackend = true;
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        await waitFor(() => expect(projectsCalls).toBe(3));
        await waitFor(() => expect(sampleStatusCalls).toBe(3));

        // Obsolete reads #2 resolve after invalidation: both must be ignored.
        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary]);
          secondStatusDeferred.resolve(linkLifecycleSampleAvailable);
          await Promise.all([secondListDeferred.promise, secondStatusDeferred.promise]);
        });
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();

        // Fresh status #3 succeeds, while fresh list #3 fails: list stays unverified (no absence).
        await act(async () => {
          thirdStatusDeferred.resolve(sampleInstalledStatus);
          thirdListDeferred.reject({ code: "project_unavailable", message: "list 3 failed" });
          await Promise.allSettled([thirdStatusDeferred.promise, thirdListDeferred.promise]);
        });
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();
        expect(
          screen.getByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        // Re-submit link to retry the failed list; read #4 heals and opens Sample once.
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectsCalls).toBe(4));
        await act(async () => {
          fourthListDeferred.resolve([alphaSummary, bravoSummary, sampleSummary]);
          await fourthListDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Sample Task Tracker" })).toBeVisible();
        expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(projectReads).toEqual([SETTLEMENT_SAMPLE_ID]);
        expect(installCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
      expect(await screen.findByRole("button", { name: "Install Sample Project" })).toBeVisible();

      if (mode === "completes-on-briefing-no-unsolicited-status-or-list-read") {
        await user.click(within(nav).getByRole("button", { name: "Briefing" }));
        await screen.findByRole("heading", { name: "Briefing" });
        installedOnBackend = true;
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        expect(projectsCalls).toBe(2);
        expect(sampleStatusCalls).toBe(2);

        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findByRole("button", { name: /Sample Task Tracker/i })).toBeVisible();
        expect(
          await screen.findByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
        expect(projectsCalls).toBe(3);
        expect(sampleStatusCalls).toBe(3);
        expect(installCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // completes-after-current-list-and-status
      const createButton = screen.getByRole("button", { name: "Create Project" });
      act(() => createButton.focus());
      expect(createButton).toHaveFocus();

      installedOnBackend = true;
      await act(async () => {
        installDeferred.resolve({
          outcome: "installed",
          installation: settlementSampleInstallation,
        });
        await installDeferred.promise;
      });
      await waitFor(() => expect(projectsCalls).toBe(3));
      await waitFor(() => expect(sampleStatusCalls).toBe(3));
      expect(await screen.findByRole("button", { name: /Sample Task Tracker/i })).toBeVisible();
      expect(
        await screen.findByText(
          "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
        ),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
      // Pre-lock outcome text is not adopted across lock, and focused Create Project DOM control stays intact.
      expect(screen.queryByText("Sample Project installed")).toBeNull();
      expect(screen.getByRole("button", { name: "Create Project" })).toBe(createButton);
      expect(document.activeElement).toBe(createButton);

      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${SETTLEMENT_SAMPLE_ID}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(await screen.findByRole("heading", { name: "Sample Task Tracker" })).toBeVisible();
      expect(projectReads).toEqual([SETTLEMENT_SAMPLE_ID]);
      expect(installCalls).toBe(1);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["success", "failed then retried", "use a link"] as const)(
    "keeps the focused portfolio row but never routes from old data during a Sample refresh (%s)",
    async (order) => {
      const user = userEvent.setup();
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      const installation = createDeferred<unknown>();
      const secondList = createDeferred<unknown>();
      const thirdList = createDeferred<unknown>();
      const alpha = makeProjectSummary(N15_A, "Alpha Project");
      const bravo = makeProjectSummary(N15_B, "Bravo Project");
      const sample = makeProjectSummary(SETTLEMENT_SAMPLE_ID, "Sample Task Tracker");
      let lists = 0;
      let installs = 0;
      const opened: string[] = [];
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "projects") {
          lists += 1;
          if (lists === 1) return Promise.resolve([alpha, bravo]);
          return lists === 2 ? secondList.promise : thirdList.promise;
        }
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "install_sample_project") {
          installs += 1;
          return installation.promise;
        }
        if (cmd === "project") opened.push((args as { projectId: string }).projectId);
        return base(cmd, args);
      });
      const { container } = render(<App />);
      const projects = await screen.findByRole("button", { name: "Projects" });
      await waitFor(() => expect(projects).toBeEnabled());
      await user.click(projects);
      const focused = await screen.findByRole("button", { name: /Alpha Project/i });
      await user.click(await screen.findByRole("button", { name: "Install Sample Project" }));
      focused.focus();
      expect(focused).toHaveFocus();
      await act(async () => {
        installation.resolve({ outcome: "installed", installation: settlementSampleInstallation });
        await installation.promise;
      });
      expect(lists).toBe(2);
      expect(focused).toHaveFocus();
      expect(focused).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Enter}");
      expect(opened).toEqual([]);
      expect(screen.getByText(/Showing the previous Project list/)).toBeVisible();
      if (order === "use a link") {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(opened).toEqual([]);
        expect(linkStatusTexts()[0]).toMatch(/will open after it loads/);
        await act(async () => {
          secondList.resolve([bravo, sample]);
          await secondList.promise;
        });
        expect(linkStatusTexts()).toEqual(["No Project with that identity exists in this Workspace."]);
        expect(screen.queryByRole("button", { name: /Alpha Project/i })).toBeNull();
      } else {
        if (order === "failed then retried") {
          await act(async () => {
            secondList.reject({ code: "project_unavailable", message: "list unavailable" });
            await secondList.promise.catch(() => {});
          });
          expect(focused).toHaveFocus();
          expect(focused).toHaveAttribute("aria-disabled", "true");
          expect(screen.queryByText("Loading Projects")).toBeNull();
          expect(screen.getByText(/Choose Projects again to retry/)).toBeVisible();
          await user.click(projects);
          expect(lists).toBe(3);
          expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();
          expect(screen.getByText("Loading Projects")).toBeVisible();
          focused.focus();
        }
        const result = order === "success" ? secondList : thirdList;
        await act(async () => {
          result.resolve([sample, alpha, bravo]);
          await result.promise;
        });
        expect(screen.getByRole("button", { name: /Alpha Project/i })).toBe(focused);
        expect(focused).toHaveFocus();
        expect(focused).not.toHaveAttribute("aria-disabled", "true");
        expect(screen.queryByText(/Showing the previous Project list/)).toBeNull();
      }
      expect(lists).toBe(order === "failed then retried" ? 3 : 2);
      expect(installs).toBe(1);
      expect(screen.getAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(1);
      expect(opened).toEqual([]);
      expect(screen.queryByRole("alert")).toBeNull();
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it("holds one Sample installation across returning to the card and announces it only once", async () => {
    const user = userEvent.setup();
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    const first = createDeferred<unknown>();
    let installed = false;
    let installs = 0;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "install_sample_project") {
        installs += 1;
        return first.promise;
      }
      if (cmd === "sample_project_status") {
        return Promise.resolve(installed
          ? { state: "installed", installation: settlementSampleInstallation }
          : linkLifecycleSampleAvailable);
      }
      if (cmd === "projects" && installed) {
        return Promise.resolve([makeProjectSummary(SETTLEMENT_SAMPLE_ID, "Sample Task Tracker")]);
      }
      return base(cmd, args);
    });
    render(<App />);
    const press = async (name: string) => user.click(await screen.findByRole("button", { name }));
    await press("Projects");
    await press("Install Sample Project");
    await press("Create Project");
    await press("Cancel");
    const again = await screen.findByRole("button", { name: "Install Sample Project" });
    await user.click(again);
    expect(installs).toBe(1);
    expect(again).toBeDisabled();
    installed = true;
    await act(async () => {
      first.resolve({ outcome: "installed", installation: settlementSampleInstallation });
      await first.promise;
    });
    expect(await screen.findByText("Sample Project installed")).toBeVisible();
    await press("Create Project");
    await press("Cancel");
    expect(await screen.findByText(/Installation itself ran neither check/)).toBeVisible();
    expect(screen.queryByText("Sample Project installed")).toBeNull();
    expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
    expect(installs).toBe(1);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it.each([
    "with-create-cancel-detour",
    "without-detour",
    "active-create-draft-keeps-focus-and-text",
    "already-installed-outcome-after-detour",
  ] as const)(
    "BCN-299 Portfolio: Sample refresh preserves focused Create Project DOM control and announces one relevant outcome in both paths (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const sampleSummary = makeProjectSummary(SETTLEMENT_SAMPLE_ID, "Sample Task Tracker");
      const sampleInstalledStatus = {
        state: "installed",
        installation: settlementSampleInstallation,
      } as const;
      const installDeferred = createDeferred<unknown>();
      let installedOnBackend = false;
      let installCalls = 0;
      let projectsCalls = 0;
      let sampleStatusCalls = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        if (cmd === "install_sample_project") {
          installCalls += 1;
          return installDeferred.promise;
        }
        if (cmd === "sample_project_status") {
          sampleStatusCalls += 1;
          return Promise.resolve(
            installedOnBackend ? sampleInstalledStatus : linkLifecycleSampleAvailable,
          );
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          return Promise.resolve(
            installedOnBackend
              ? [alphaSummary, bravoSummary, sampleSummary]
              : [alphaSummary, bravoSummary],
          );
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });

      await user.click(await screen.findByRole("button", { name: "Install Sample Project" }));
      expect(installCalls).toBe(1);
      expect(projectsCalls).toBe(1);
      expect(sampleStatusCalls).toBe(1);

      if (mode === "active-create-draft-keeps-focus-and-text") {
        await user.click(screen.getByRole("button", { name: "Create Project" }));
        await user.type(screen.getByLabelText("Project name"), "Draft Name");
        const purposeField = screen.getByLabelText("Purpose");
        await user.type(purposeField, "Draft purpose stays focused");
        expect(purposeField).toHaveFocus();

        installedOnBackend = true;
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });

        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(screen.getByRole("form", { name: "Create Project" })).toBeVisible();
        expect(screen.getByLabelText("Project name")).toHaveValue("Draft Name");
        expect(purposeField).toHaveValue("Draft purpose stays focused");
        expect(document.activeElement).toBe(purposeField);
        expect(sampleStatusCalls).toBe(1);

        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByRole("button", { name: /Sample Task Tracker/i })).toBeVisible();
        expect(
          await screen.findByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
        expect(sampleStatusCalls).toBe(2);
        expect(installCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "with-create-cancel-detour" || mode === "already-installed-outcome-after-detour") {
        await user.click(screen.getByRole("button", { name: "Create Project" }));
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await screen.findByRole("button", { name: /Alpha Project/i });
        await screen.findByRole("button", { name: "Install Sample Project" });
        expect(sampleStatusCalls).toBe(2);
      }

      const chosen = await screen.findByRole("button", { name: "Create Project" });
      act(() => chosen.focus());
      expect(chosen).toHaveFocus();

      const expectedOutcome =
        mode === "already-installed-outcome-after-detour" ? "already_installed" : "installed";
      const expectedText =
        expectedOutcome === "already_installed"
          ? "Sample Project was already installed"
          : "Sample Project installed";

      installedOnBackend = true;
      await act(async () => {
        installDeferred.resolve({
          outcome: expectedOutcome,
          installation: settlementSampleInstallation,
        });
        await installDeferred.promise;
      });

      await waitFor(() => expect(projectsCalls).toBe(2));
      expect(await screen.findByRole("button", { name: /Sample Task Tracker/i })).toBeVisible();
      expect(
        await screen.findByText(
          "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
        ),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
      expect(screen.getAllByText(expectedText)).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Create Project" })).toBe(chosen);
      expect(document.activeElement).toBe(chosen);
      expect(chosen).toHaveFocus();
      expect(installCalls).toBe(1);
      expect(sampleStatusCalls).toBe(mode === "without-detour" ? 1 : 3);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["pending", "refused", "malformed then refused", "installed", "already_installed", "both refused"] as const)(
    "distinguishes a Sample retry from the earlier installation (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const retry = createDeferred<unknown>();
      const refused = { code: "sample_project_unavailable" };
      const unknown = "Beacon could not confirm whether the Sample Project was installed.";
      const negative = "No Project was published.";
      const sample = makeProjectSummary(SETTLEMENT_SAMPLE_ID, "Sample Task Tracker");
      let installed = false;
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "projects") return Promise.resolve(installed ? [sample] : []);
        if (cmd === "sample_project_status") {
          return Promise.resolve(installed
            ? { state: "installed", installation: settlementSampleInstallation }
            : linkLifecycleSampleAvailable);
        }
        if (cmd === "install_sample_project") {
          if (count(cmd) === 2) return retry.promise;
          if (mode === "malformed then refused") return Promise.resolve({ outcome: "installed" });
          return Promise.reject(mode === "both refused" ? refused : { code: "local_request_failed" });
        }
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await click("Projects");
      await click("Install Sample Project");
      expect(screen.getByRole("alert")).toHaveTextContent(mode === "both refused" ? negative : unknown);
      expect(count("install_sample_project")).toBe(1);
      await click("Install Sample Project");
      expect(screen.getByRole("button", { name: "Installing Sample Project" })).toBeDisabled();
      expect(count("install_sample_project")).toBe(2);
      if (mode === "pending") expect(screen.getByRole("alert")).toHaveTextContent(unknown);

      const accepted = mode === "installed" || mode === "already_installed" || mode === "pending";
      await act(async () => {
        if (accepted) {
          installed = true;
          retry.resolve({ outcome: mode === "pending" ? "installed" : mode, installation: settlementSampleInstallation });
        } else {
          retry.reject(refused);
        }
        await retry.promise.catch(() => {});
      });
      expect(count("sample_project_status")).toBe(1);
      if (accepted) {
        expect(screen.getByText(mode === "already_installed"
          ? "Sample Project was already installed" : "Sample Project installed")).toBeVisible();
      } else {
        const alert = screen.getByRole("alert");
        expect(count("projects")).toBe(1);
        expect(count("install_sample_project")).toBe(2);
        expect(screen.getByRole("button", { name: "Install Sample Project" })).toBeEnabled();
        if (mode === "both refused") {
          expect(alert).toHaveTextContent(negative);
          expect(alert).not.toHaveTextContent(unknown);
          await act(async () => expectNoWcagViolations(document.body));
          return;
        }
        expect(alert).not.toHaveTextContent(negative);
        expect(alert).toHaveTextContent(unknown);
        expect(alert).toHaveTextContent("Open Briefing, then return to Projects to check its status.");
        await act(async () => expectNoWcagViolations(document.body));
        installed = true;
        await click("Briefing");
        await click("Projects");
      }
      expect(await screen.findByRole("button", { name: /Sample Task Tracker/ })).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
      expect(count("install_sample_project")).toBe(2);
      expect(count("sample_project_status")).toBe(accepted ? 1 : 2);
      expect(count("projects")).toBe(2);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each([
    "available", "retry refused", "started early", "retry pending", "read failed", "retired", "first refusal",
  ] as const)(
    "uses a fresh Sample status to answer the installation question (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const held = createDeferred<unknown>();
      const check = createDeferred<unknown>();
      const lost = { code: "local_request_failed" };
      const refused = { code: "sample_project_unavailable" };
      const instruction = "Open Briefing, then return to Projects to check its status.";
      const checked = "The latest check found no Sample Project installation in this Workspace.";
      const definite = "Beacon refused the Sample Project installation. No Project was published.";
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      const retrying = mode === "retry pending";
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "install_sample_project") {
          if (retrying && count(cmd) === 1) return Promise.reject(lost);
          if (count(cmd) === 2 && !retrying) return Promise.reject(refused);
          return held.promise;
        }
        if (cmd === "sample_project_status") {
          return count(cmd) === 2 ? check.promise : Promise.resolve(linkLifecycleSampleAvailable);
        }
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      const loseReply = async () => act(async () => {
        held.reject(mode === "first refusal" ? refused : lost);
        await held.promise.catch(() => {});
      });
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await click("Projects");
      await click("Install Sample Project");
      if (retrying) {
        expect(screen.getByRole("alert")).toHaveTextContent(instruction);
        await click("Install Sample Project");
      }
      const early = retrying || mode === "started early";
      if (!early) {
        await loseReply();
        expect(screen.getByRole("alert")).toHaveTextContent(mode === "first refusal" ? definite : instruction);
      }
      expect(count("sample_project_status")).toBe(1);
      await click("Briefing");
      await click("Projects");
      expect(count("sample_project_status")).toBe(2);
      expect(screen.getByText("Checking Sample Project status")).toBeVisible();
      if (early) await loseReply();
      if (mode === "retired") await click("Briefing");
      await act(async () => {
        if (mode === "read failed") check.reject(new Error("No status"));
        else check.resolve(linkLifecycleSampleAvailable);
        await check.promise.catch(() => {});
      });
      expect(count("install_sample_project")).toBe(retrying ? 2 : 1);
      expect(count("sample_project_status")).toBe(2);
      expect(count("projects")).toBe(1);
      if (early || mode === "first refusal") {
        expect(screen.getByRole("alert")).toHaveTextContent(early ? instruction : definite);
        expect(screen.queryByText(checked)).toBeNull();
      } else {
        if (mode === "read failed" || mode === "retired") {
          expect(screen.queryByText(checked)).toBeNull();
          if (mode === "read failed") {
            expect(screen.getByRole("alert")).toHaveTextContent("Beacon could not verify Sample Project status.");
            await click("Briefing");
          }
          await click("Projects");
          expect(count("sample_project_status")).toBe(3);
        }
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText(checked)).toHaveAttribute("role", "status");
        expect(screen.getByRole("button", { name: "Install Sample Project" })).toBeEnabled();
        if (mode === "retry refused") {
          await click("Install Sample Project");
          expect(screen.getByRole("alert")).toHaveTextContent(definite);
          expect(screen.queryByText(checked)).toBeNull();
        }
      }
      expect(count("install_sample_project")).toBe(retrying || mode === "retry refused" ? 2 : 1);
      expect(count("projects")).toBe(1);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );
});
