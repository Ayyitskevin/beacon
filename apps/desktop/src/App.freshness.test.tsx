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
  createDeferred,
  linkLifecycleSampleAvailable,
  linkStatusTexts,
  RECOVERY_GAMMA,
  RECOVERY_DELTA,
  RECOVERY_ABSENT,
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

  it.each([
    "returned-list-and-status-finish-before-install",
    "slow-earlier-read-and-waiting-sample-link",
    "install-completes-while-concealed",
    "install-completes-while-unverified",
    "install-completes-while-locked",
    "replacement-read-refuses-and-slow-earlier-read-ignored",
    "different-workspace-ignores-old-install",
  ] as const)(
    "BCN-299 Project freshness: Sample install across blur/return refreshes verified Workspace without stale rows, extra installs, or unsolicited reads (%s)",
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
      const secondProjectsDeferred = createDeferred<unknown>();
      const thirdProjectsDeferred = createDeferred<unknown>();
      const returnOrgDeferred = createDeferred<unknown>();
      let orgCalls = 0;
      let projectsCalls = 0;
      let sampleStatusCalls = 0;
      let installCalls = 0;
      let lockedNow = false;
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
          if (orgCalls >= 2 && mode === "different-workspace-ignores-old-install") {
            return Promise.resolve(ws2Org);
          }
          if (orgCalls === 2 && mode === "install-completes-while-unverified") {
            return returnOrgDeferred.promise;
          }
          return Promise.resolve(acceptedOrganization);
        }
        if (cmd === "sample_project_status") {
          sampleStatusCalls += 1;
          if (mode === "different-workspace-ignores-old-install") {
            return Promise.resolve(linkLifecycleSampleAvailable);
          }
          if (
            mode === "install-completes-while-concealed" ||
            mode === "install-completes-while-unverified" ||
            mode === "install-completes-while-locked"
          ) {
            return Promise.resolve(
              sampleStatusCalls >= 2 ? sampleInstalledStatus : linkLifecycleSampleAvailable,
            );
          }
          return Promise.resolve(
            sampleStatusCalls >= 3 ? sampleInstalledStatus : linkLifecycleSampleAvailable,
          );
        }
        if (cmd === "install_sample_project") {
          installCalls += 1;
          return installDeferred.promise;
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            return Promise.resolve([alphaSummary, bravoSummary]);
          }
          if (projectsCalls === 2) {
            if (mode === "different-workspace-ignores-old-install") {
              return Promise.resolve([deltaSummary]);
            }
            if (
              mode === "install-completes-while-concealed" ||
              mode === "install-completes-while-unverified" ||
              mode === "install-completes-while-locked"
            ) {
              return Promise.resolve([alphaSummary, bravoSummary, sampleSummary]);
            }
            if (
              mode === "slow-earlier-read-and-waiting-sample-link" ||
              mode === "replacement-read-refuses-and-slow-earlier-read-ignored"
            ) {
              return secondProjectsDeferred.promise;
            }
            return Promise.resolve([alphaSummary, bravoSummary]);
          }
          return thirdProjectsDeferred.promise;
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (id === SETTLEMENT_SAMPLE_ID) return Promise.resolve(sampleProject);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      const nav = screen.getByRole("navigation", { name: "Beacon applications" });
      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });

      // Start one Sample install on Projects.
      await user.click(await screen.findByRole("button", { name: "Install Sample Project" }));
      expect(installCalls).toBe(1);
      expect(projectsCalls).toBe(1);
      expect(sampleStatusCalls).toBe(1);

      if (mode === "install-completes-while-locked") {
        await user.click(within(nav).getByRole("button", { name: "Briefing" }));
        await screen.findByRole("heading", { name: "Briefing" });
        await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
        expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();

        // Install completes while locked: never initiate a read or navigate while locked.
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        expect(projectsCalls).toBe(1);
        expect(sampleStatusCalls).toBe(1);
        expect(screen.getByRole("heading", { name: "Welcome back" })).toBeVisible();

        await user.type(screen.getByLabelText("Password"), "correct horse battery staple");
        await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(projectsCalls).toBe(1);

        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(
          1,
        );
        expect(
          await screen.findByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
        expect(installCalls).toBe(1);
        expect(projectsCalls).toBe(2);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Blur while install is still pending.
      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();

      if (mode === "install-completes-while-concealed") {
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        // Never initiate a read or publish rows while concealed.
        expect(projectsCalls).toBe(1);
        expect(sampleStatusCalls).toBe(1);
        expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();

        fireEvent.focus(window);
        // No unsolicited navigation on return: stay on Briefing until user visits Projects.
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(projectsCalls).toBe(1);

        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(
          1,
        );
        expect(screen.getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(
          await screen.findByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();

        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${SETTLEMENT_SAMPLE_ID}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(await screen.findByRole("heading", { name: "Sample Task Tracker" })).toBeVisible();
        expect(projectReads).toEqual([SETTLEMENT_SAMPLE_ID]);
        expect(installCalls).toBe(1);
        expect(projectsCalls).toBe(2);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      fireEvent.focus(window);

      if (mode === "install-completes-while-unverified") {
        expect(await screen.findByText("Loading Briefing")).toBeVisible();
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        // Never initiate a read while Workspace identity is still unverified.
        expect(projectsCalls).toBe(1);
        expect(sampleStatusCalls).toBe(1);

        await act(async () => {
          returnOrgDeferred.resolve(acceptedOrganization);
          await returnOrgDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(projectsCalls).toBe(1);

        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(
          1,
        );
        expect(
          await screen.findByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
        expect(installCalls).toBe(1);
        expect(projectsCalls).toBe(2);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();

      if (mode === "different-workspace-ignores-old-install") {
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(await screen.findByRole("button", { name: /Delta Project/i })).toBeVisible();
        expect(await screen.findByRole("button", { name: "Install Sample Project" })).toBeVisible();
        expect(projectsCalls).toBe(2);
        expect(sampleStatusCalls).toBe(2);

        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });

        // Old W1 install must never refresh or disturb W2's list or Sample card.
        expect(projectsCalls).toBe(2);
        expect(sampleStatusCalls).toBe(2);
        expect(screen.getAllByRole("button", { name: /Delta Project/i })).toHaveLength(1);
        expect(screen.queryByRole("button", { name: /Sample Task Tracker/i })).toBeNull();
        expect(screen.queryByRole("button", { name: /Alpha Project/i })).toBeNull();
        expect(screen.getByRole("button", { name: "Install Sample Project" })).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(installCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "slow-earlier-read-and-waiting-sample-link") {
        // Submit Sample link on return: moves to Projects with slow read #2 still pending.
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${SETTLEMENT_SAMPLE_ID}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(await screen.findByRole("button", { name: "Install Sample Project" })).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        // Original install now succeeds: must invalidate slow read #2 and start replacement read #3.
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        await waitFor(() => expect(projectsCalls).toBe(3));
        expect(
          await screen.findByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();

        // Slow earlier read #2 arrives without Sample: must never publish old rows or reject link.
        await act(async () => {
          secondProjectsDeferred.resolve([alphaSummary, bravoSummary]);
          await secondProjectsDeferred.promise;
        });
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
        expect(screen.queryByRole("button", { name: /Alpha Project/i })).toBeNull();
        expect(projectReads).toEqual([]);

        // Replacement authoritative read #3 arrives with Sample: opens Sample once.
        await act(async () => {
          thirdProjectsDeferred.resolve([alphaSummary, bravoSummary, sampleSummary]);
          await thirdProjectsDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Sample Task Tracker" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(projectReads).toEqual([SETTLEMENT_SAMPLE_ID]);

        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(
          1,
        );
        expect(screen.getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();
        expect(installCalls).toBe(1);
        expect(projectsCalls).toBe(3);
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Return to Projects in the same verified Workspace.
      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(2));
      expect(await screen.findByRole("button", { name: "Install Sample Project" })).toBeVisible();

      if (mode === "replacement-read-refuses-and-slow-earlier-read-ignored") {
        await act(async () => {
          installDeferred.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
          await installDeferred.promise;
        });
        await waitFor(() => expect(projectsCalls).toBe(3));
        expect(
          await screen.findByText(
            "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();

        await act(async () => {
          thirdProjectsDeferred.reject({
            code: "project_unavailable",
            message: "replacement list failed",
          });
          await thirdProjectsDeferred.promise.catch(() => {});
        });
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();

        // Slow earlier read #2 resolving afterward must never publish stale rows or clear the refusal.
        await act(async () => {
          secondProjectsDeferred.resolve([alphaSummary, bravoSummary]);
          await secondProjectsDeferred.promise;
        });
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();
        expect(screen.queryByRole("button", { name: /Alpha Project/i })).toBeNull();
        expect(installCalls).toBe(1);
        expect(projectsCalls).toBe(3);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // returned-list-and-status-finish-before-install: stale list & available card already visible.
      expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
      expect(screen.queryByRole("button", { name: /Sample Task Tracker/i })).toBeNull();

      await act(async () => {
        installDeferred.resolve({
          outcome: "installed",
          installation: settlementSampleInstallation,
        });
        await installDeferred.promise;
      });

      await waitFor(() => expect(projectsCalls).toBe(3));
      expect(
        await screen.findByText(
          "Installed as a Supervised Project with two declared checks. Installation itself ran neither check.",
        ),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "Install Sample Project" })).toBeNull();

      await act(async () => {
        thirdProjectsDeferred.resolve([alphaSummary, bravoSummary, sampleSummary]);
        await thirdProjectsDeferred.promise;
      });
      expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);

      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${SETTLEMENT_SAMPLE_ID}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(await screen.findByRole("heading", { name: "Sample Task Tracker" })).toBeVisible();
      expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
      expect(projectReads).toEqual([SETTLEMENT_SAMPLE_ID]);
      expect(installCalls).toBe(1);
      expect(projectsCalls).toBe(3);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "successful-save-timeout-preserves-list-refusal",
    "refused-save-timeout-and-second-failed-list-show-both-until-independent-recovery",
    "list-recovers-while-timeout-error-remains",
    "focus-return-recovery-and-discarded-context",
  ] as const)(
    "BCN-299 Project freshness: Project list refusal stays independent of other errors and successes until its own recovery (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const secondListDeferred = createDeferred<unknown>();
      const thirdListDeferred = createDeferred<unknown>();
      let projectsCalls = 0;
      let timeoutCalls = 0;
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "set_session_timeout") {
          timeoutCalls += 1;
          if (
            (mode ===
              "refused-save-timeout-and-second-failed-list-show-both-until-independent-recovery" ||
              mode === "list-recovers-while-timeout-error-remains") &&
            timeoutCalls === 1
          ) {
            return Promise.reject({ code: "invalid_session_timeout", message: "bad timeout" });
          }
          return Promise.resolve({
            inactivityTimeoutMinutes: (arg as { inactivityTimeoutMinutes: number })
              .inactivityTimeoutMinutes,
          });
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            return Promise.reject({ code: "project_unavailable", message: "list 1 failed" });
          }
          if (projectsCalls === 2) {
            return secondListDeferred.promise;
          }
          return thirdListDeferred.promise;
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      const nav = screen.getByRole("navigation", { name: "Beacon applications" });

      if (mode === "focus-return-recovery-and-discarded-context") {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();
        expect(projectsCalls).toBe(1);

        // Successful Save timeout must not erase the list failure or read Projects.
        await user.click(screen.getByRole("button", { name: "Save timeout" }));
        expect(timeoutCalls).toBe(1);
        expect(projectsCalls).toBe(1);
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

        // Ordinary focus-return recovery keeps failure visible during retry, then clears on success.
        fireEvent.blur(window);
        expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(projectReads).toEqual([N15_A]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      expect(await screen.findByText("Beacon could not verify the Project state.")).toBeVisible();
      expect(projectsCalls).toBe(1);

      if (mode === "successful-save-timeout-preserves-list-refusal") {
        await user.click(screen.getByRole("button", { name: "Save timeout" }));
        expect(timeoutCalls).toBe(1);
        expect(projectsCalls).toBe(1);
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

        // Deliberate Projects rail retry keeps failure visible until list succeeds.
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
        expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Refused Save timeout must show BOTH real errors simultaneously.
      await user.click(screen.getByRole("button", { name: "Save timeout" }));
      expect(
        await screen.findByText("Choose a timeout from 1 to 1,440 minutes."),
      ).toBeVisible();
      expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

      // Deliberate Projects rail retry keeps both visible while pending.
      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(2));
      expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();
      expect(screen.getByText("Choose a timeout from 1 to 1,440 minutes.")).toBeVisible();

      if (mode === "list-recovers-while-timeout-error-remains") {
        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
        expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
        expect(screen.getByText("Choose a timeout from 1 to 1,440 minutes.")).toBeVisible();

        // Save timeout now recovers independently.
        await user.click(screen.getByRole("button", { name: "Save timeout" }));
        await waitFor(() =>
          expect(screen.queryByText("Choose a timeout from 1 to 1,440 minutes.")).toBeNull(),
        );
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Second failed Projects read must keep BOTH the list error and the timeout error visible.
      await act(async () => {
        secondListDeferred.reject({ code: "project_unavailable", message: "list 2 failed" });
        await secondListDeferred.promise.catch(() => {});
      });
      expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();
      expect(screen.getByText("Choose a timeout from 1 to 1,440 minutes.")).toBeVisible();

      // Timeout recovers independently without erasing the Project list failure or reading Projects.
      await user.click(screen.getByRole("button", { name: "Save timeout" }));
      await waitFor(() =>
        expect(screen.queryByText("Choose a timeout from 1 to 1,440 minutes.")).toBeNull(),
      );
      expect(projectsCalls).toBe(2);
      expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

      // Deliberate valid link retry recovers the list and opens Alpha once.
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      await waitFor(() => expect(projectsCalls).toBe(3));
      expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

      await act(async () => {
        thirdListDeferred.resolve([alphaSummary, bravoSummary]);
        await thirdListDeferred.promise;
      });
      expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(projectReads).toEqual([N15_A]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "absent-link-list-resolves-before-create-refusal",
    "absent-link-create-refuses-before-list-resolves",
    "absent-link-simultaneous-list-refusal",
    "competing-valid-link-failure-preserved",
    "competing-valid-link-opens-alpha",
    "newer-form-protected-across-delayed-list",
  ] as const)(
    "BCN-299 Project freshness: delayed first list keeps Create refusal with absent link while preserving competing valid navigation and newer forms (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const firstListDeferred = createDeferred<unknown>();
      const createDeferredObj = createDeferred<unknown>();
      let projectsCalls = 0;
      let createCalls = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "projects") {
          projectsCalls += 1;
          return firstListDeferred.promise;
        }
        if (cmd === "create_project") {
          createCalls += 1;
          return createDeferredObj.promise;
        }
        if (cmd === "project" && id === N15_A && mode === "competing-valid-link-failure-preserved") {
          return Promise.reject({ code: "project_not_found", message: "alpha missing" });
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(1));

      await user.click(screen.getByRole("button", { name: "Create Project" }));
      await fillAndSubmitProjectComposer(user, "Gamma Project");
      expect(createCalls).toBe(1);
      expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();

      if (mode === "newer-form-protected-across-delayed-list") {
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await screen.findByRole("heading", { name: "Briefing" });
        await user.click(screen.getByRole("button", { name: "Projects" }));
        await user.click(screen.getByRole("button", { name: "Create Project" }));
        await user.type(screen.getByLabelText("Project name"), "Delta Draft");
        const purposeField = screen.getByLabelText("Purpose");
        await user.type(purposeField, "Newer form draft purpose");
        expect(purposeField).toHaveFocus();

        await act(async () => {
          firstListDeferred.resolve([alphaSummary, bravoSummary]);
          await firstListDeferred.promise;
        });
        await act(async () => {
          createDeferredObj.reject({ code: "invalid_project", message: "old gamma rejected" });
          await createDeferredObj.promise.catch(() => {});
        });

        expect(screen.getByRole("form", { name: "Create Project" })).toBeVisible();
        expect(screen.getByLabelText("Project name")).toHaveValue("Delta Draft");
        expect(purposeField).toHaveValue("Newer form draft purpose");
        expect(purposeField).toHaveFocus();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      const targetId =
        mode === "competing-valid-link-failure-preserved" ||
        mode === "competing-valid-link-opens-alpha"
          ? N15_A
          : RECOVERY_ABSENT;
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${targetId}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(linkStatusTexts()).toEqual([
        "Beacon has not evaluated projects yet. The saved link will open after it loads.",
      ]);
      expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();

      if (mode === "absent-link-create-refuses-before-list-resolves") {
        await act(async () => {
          createDeferredObj.reject({ code: "invalid_project", message: "gamma rejected" });
          await createDeferredObj.promise.catch(() => {});
        });
        expect(
          await screen.findByText("Review the Project name and every Charter field."),
        ).toBeVisible();
        expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
        expect(screen.getByLabelText("Purpose")).toHaveValue("Purpose for Gamma Project.");
        expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        await act(async () => {
          firstListDeferred.resolve([alphaSummary, bravoSummary]);
          await firstListDeferred.promise;
        });
        expect(linkStatusTexts()).toEqual([
          "No Project with that identity exists in this Workspace.",
        ]);
        expect(
          screen.getByText("Review the Project name and every Charter field."),
        ).toBeVisible();
        expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
        expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "absent-link-simultaneous-list-refusal") {
        await act(async () => {
          firstListDeferred.reject({ code: "project_unavailable", message: "list failed" });
          createDeferredObj.reject({ code: "invalid_project", message: "gamma rejected" });
          await Promise.allSettled([firstListDeferred.promise, createDeferredObj.promise]);
        });
        expect(
          await screen.findByText("Review the Project name and every Charter field."),
        ).toBeVisible();
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();
        expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
        expect(screen.getByLabelText("Purpose")).toHaveValue("Purpose for Gamma Project.");
        expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Resolve the first list before creation settles.
      await act(async () => {
        firstListDeferred.resolve([alphaSummary, bravoSummary]);
        await firstListDeferred.promise;
      });

      if (mode === "competing-valid-link-failure-preserved") {
        expect(
          await screen.findByText("That Project is no longer available in this Workspace."),
        ).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Beacon could not open the Project named by that link.",
        ]);

        await act(async () => {
          createDeferredObj.reject({ code: "invalid_project", message: "gamma rejected" });
          await createDeferredObj.promise.catch(() => {});
        });
        expect(
          screen.getByText("That Project is no longer available in this Workspace."),
        ).toBeVisible();
        expect(screen.queryByText("Review the Project name and every Charter field.")).toBeNull();
        expect(linkStatusTexts()).toEqual([
          "Beacon could not open the Project named by that link.",
        ]);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "competing-valid-link-opens-alpha") {
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);

        await act(async () => {
          createDeferredObj.reject({ code: "invalid_project", message: "gamma rejected" });
          await createDeferredObj.promise.catch(() => {});
        });
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // absent-link-list-resolves-before-create-refusal
      expect(linkStatusTexts()).toEqual([
        "No Project with that identity exists in this Workspace.",
      ]);
      expect(screen.getByRole("form", { name: "Create Project" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();

      await act(async () => {
        createDeferredObj.reject({ code: "invalid_project", message: "gamma rejected" });
        await createDeferredObj.promise.catch(() => {});
      });

      expect(
        await screen.findByText("Review the Project name and every Charter field."),
      ).toBeVisible();
      expect(linkStatusTexts()).toEqual([
        "No Project with that identity exists in this Workspace.",
      ]);
      expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
      expect(screen.getByLabelText("Purpose")).toHaveValue("Purpose for Gamma Project.");
      expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
      expect(createCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "older-list-without-gamma",
    "older-list-with-gamma-revision-1",
    "genuinely-newer-listed-revision-3",
    "concurrent-list-and-create-no-duplicate-row",
  ] as const)(
    "BCN-299 Project freshness: confirmed pending Charter revision merges into Project list without regressing newer revisions or duplicating rows (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const gammaRev1 = makeWorkspaceProject(
        RECOVERY_GAMMA,
        "Gamma Project",
        acceptedOrganization.workspaceId,
      );
      const gammaRev2 = {
        ...gammaRev1,
        charter: {
          ...gammaRev1.charter,
          revision: 2,
          purpose: "Updated Gamma purpose for revision 2.",
          desiredOutcomes: ["Outcome 2"],
          autonomyProfile: "observe" as const,
          authoredAtMs: 125,
        },
      } as const;
      const gammaSummaryRev1 = {
        id: RECOVERY_GAMMA,
        name: "Gamma Project",
        charterRevision: 1,
        autonomyProfile: "supervised" as const,
        createdAtMs: 124,
      } as const;
      const gammaSummaryRev3 = {
        id: RECOVERY_GAMMA,
        name: "Gamma Project",
        charterRevision: 3,
        autonomyProfile: "supervised" as const,
        createdAtMs: 124,
      } as const;

      const firstListDeferred = createDeferred<unknown>();
      const createDeferredObj = createDeferred<unknown>();
      let projectsCalls = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "projects") {
          projectsCalls += 1;
          return firstListDeferred.promise;
        }
        if (cmd === "create_project") {
          return mode === "concurrent-list-and-create-no-duplicate-row"
            ? createDeferredObj.promise
            : Promise.resolve(gammaRev1);
        }
        if (cmd === "revise_project_charter") {
          return Promise.resolve(gammaRev2);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(1));

      await user.click(screen.getByRole("button", { name: "Create Project" }));
      await fillAndSubmitProjectComposer(user, "Gamma Project");

      if (mode === "concurrent-list-and-create-no-duplicate-row") {
        await act(async () => {
          firstListDeferred.resolve([alphaSummary, gammaSummaryRev1, bravoSummary]);
          await firstListDeferred.promise;
        });
        await act(async () => {
          createDeferredObj.resolve(gammaRev1);
          await createDeferredObj.promise;
        });
      }

      expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
      expect(screen.getByText("Charter revision 1")).toBeVisible();

      // Confirm revision 2 via the existing Revise Charter save flow.
      await user.click(screen.getByRole("button", { name: "Revise Charter" }));
      await user.click(screen.getByRole("radio", { name: /Observe/i }));
      await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
      expect(await screen.findByText("Charter revision 2")).toBeVisible();

      if (mode !== "concurrent-list-and-create-no-duplicate-row") {
        await act(async () => {
          if (mode === "older-list-without-gamma") {
            firstListDeferred.resolve([alphaSummary, bravoSummary]);
          } else if (mode === "older-list-with-gamma-revision-1") {
            firstListDeferred.resolve([alphaSummary, gammaSummaryRev1, bravoSummary]);
          } else {
            firstListDeferred.resolve([alphaSummary, gammaSummaryRev3, bravoSummary]);
          }
          await firstListDeferred.promise;
        });
      }

      await user.click(screen.getByRole("button", { name: "All Projects" }));
      const portfolio = await screen.findByLabelText("Project portfolio");
      const rows = within(portfolio).getAllByRole("button");
      expect(within(portfolio).getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
      expect(within(portfolio).getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      expect(within(portfolio).getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
      expect(rows).toHaveLength(3);

      const gammaButton = within(portfolio).getByRole("button", { name: /Gamma Project/i });
      if (mode === "genuinely-newer-listed-revision-3") {
        expect(gammaButton).toHaveTextContent(/supervised · revision 3/i);
        expect(rows.map((button) => button.textContent)).toEqual([
          expect.stringContaining("Alpha Project"),
          expect.stringContaining("Gamma Project"),
          expect.stringContaining("Bravo Project"),
        ]);
      } else {
        expect(gammaButton).toHaveTextContent(/observe · revision 2/i);
        if (mode !== "older-list-without-gamma") {
          expect(rows.map((button) => button.textContent)).toEqual([
            expect.stringContaining("Alpha Project"),
            expect.stringContaining("Gamma Project"),
            expect.stringContaining("Bravo Project"),
          ]);
        }
      }

      expect(projectsCalls).toBe(1);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "alpha-link-gamma-succeeds-before-list",
    "missing-link-gamma-succeeds-before-list",
    "missing-link-list-resolves-before-gamma-succeeds",
    "alpha-link-list-resolves-before-gamma-succeeds",
    "loaded-list-known-absent-link-still-selects-gamma",
  ] as const)(
    "BCN-299 Project freshness: waiting same-Workspace link supersedes Create selection on success without blocking row addition or already-known invalid input (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const gamma = makeWorkspaceProject(
        RECOVERY_GAMMA,
        "Gamma Project",
        acceptedOrganization.workspaceId,
      );
      const firstListDeferred = createDeferred<unknown>();
      const createDeferredObj = createDeferred<unknown>();
      const projectReads: string[] = [];
      const gammaDetailReads: string[] = [];
      let projectsCalls = 0;
      let createCalls = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "projects") {
          projectsCalls += 1;
          return mode === "loaded-list-known-absent-link-still-selects-gamma"
            ? Promise.resolve([alphaSummary, bravoSummary])
            : firstListDeferred.promise;
        }
        if (cmd === "create_project") {
          createCalls += 1;
          return createDeferredObj.promise;
        }
        if (cmd === "project" && id) {
          projectReads.push(id);
        }
        if ((cmd === "teams" || cmd === "missions") && id === RECOVERY_GAMMA) {
          gammaDetailReads.push(cmd);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(1));
      if (mode === "loaded-list-known-absent-link-still-selects-gamma") {
        await screen.findByRole("button", { name: /Alpha Project/i });
      }

      await user.click(screen.getByRole("button", { name: "Create Project" }));
      await fillAndSubmitProjectComposer(user, "Gamma Project");
      expect(createCalls).toBe(1);
      expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();

      const targetId = mode.startsWith("alpha-link-") ? N15_A : RECOVERY_ABSENT;
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${targetId}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      if (mode === "loaded-list-known-absent-link-still-selects-gamma") {
        expect(linkStatusTexts()).toEqual([
          "No Project with that identity exists in this Workspace.",
        ]);
        await act(async () => {
          createDeferredObj.resolve(gamma);
          await createDeferredObj.promise;
        });
        expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
        expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
        expect(projectReads).toEqual([]);
        expect(createCalls).toBe(1);
        expect(projectsCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      expect(linkStatusTexts()).toEqual([
        "Beacon has not evaluated projects yet. The saved link will open after it loads.",
      ]);

      if (
        mode === "alpha-link-gamma-succeeds-before-list" ||
        mode === "missing-link-gamma-succeeds-before-list"
      ) {
        await act(async () => {
          createDeferredObj.resolve(gamma);
          await createDeferredObj.promise;
        });

        // Gamma must not be selected even momentarily while the submitted link is waiting.
        expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
        expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
        expect(gammaDetailReads).toEqual([]);
        expect(projectReads).toEqual([]);
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        await act(async () => {
          firstListDeferred.resolve([alphaSummary, bravoSummary]);
          await firstListDeferred.promise;
        });

        if (mode === "alpha-link-gamma-succeeds-before-list") {
          expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
          expect(projectReads).toEqual([N15_A]);
          expect(gammaDetailReads).toEqual([]);
          await user.click(screen.getByRole("button", { name: "All Projects" }));
        } else {
          expect(linkStatusTexts()).toEqual([
            "No Project with that identity exists in this Workspace.",
          ]);
          expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
          expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
          expect(projectReads).toEqual([]);
          expect(gammaDetailReads).toEqual([]);
        }
      } else {
        // Resolve the first list before Gamma creation succeeds.
        await act(async () => {
          firstListDeferred.resolve([alphaSummary, bravoSummary]);
          await firstListDeferred.promise;
        });

        if (mode === "alpha-link-list-resolves-before-gamma-succeeds") {
          expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
          expect(projectReads).toEqual([N15_A]);
        } else {
          expect(linkStatusTexts()).toEqual([
            "No Project with that identity exists in this Workspace.",
          ]);
          expect(screen.getByRole("form", { name: "Create Project" })).toBeVisible();
          expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();
        }

        await act(async () => {
          createDeferredObj.resolve(gamma);
          await createDeferredObj.promise;
        });

        if (mode === "alpha-link-list-resolves-before-gamma-succeeds") {
          expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
          expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
          expect(projectReads).toEqual([N15_A]);
          expect(gammaDetailReads).toEqual([]);
          await user.click(screen.getByRole("button", { name: "All Projects" }));
        } else {
          expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
          expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
          expect(linkStatusTexts()).toEqual([
            "No Project with that identity exists in this Workspace.",
          ]);
          expect(projectReads).toEqual([]);
          expect(gammaDetailReads).toEqual([]);
        }
      }

      const portfolio = await screen.findByLabelText("Project portfolio");
      const rows = within(portfolio).getAllByRole("button");
      expect(within(portfolio).getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      expect(within(portfolio).getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
      expect(within(portfolio).getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
      expect(rows).toHaveLength(3);
      expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(createCalls).toBe(1);
      expect(projectsCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );
});
