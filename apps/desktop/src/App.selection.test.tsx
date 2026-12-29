import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  acceptedOrganization,
  recentPage,
  status,
  mockInitialState,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
  n15Charter,
  n15Project,
  n15Repository,
  N15_A,
  N15_B,
  N15_A_COMMAND,
  N15_B_COMMAND,
  installN16ProjectAdapter,
  b12Team,
  openAlphaFromBriefing,
  RECOVERY_WS2,
  createDeferred,
  makeChoiceRows,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  it("announces a refused Receipt open alongside an earlier Briefing error", async () => {
    const user = userEvent.setup();
    installN16ProjectAdapter();
    const base = invokeMock.getMockImplementation()!;
    const rows = makeChoiceRows();
    const opens: string[] = [];
    let reads = 0;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "recent_receipts") {
        reads += 1;
        return Promise.resolve(recentPage({ receipts: rows.slice() }));
      }
      if (cmd === "set_session_timeout") {
        return Promise.reject({ code: "invalid_session_timeout", message: "controlled refusal" });
      }
      if (cmd === "project") {
        opens.push((args as { projectId: string }).projectId);
        return Promise.reject({ code: "project_not_found", message: "unavailable" });
      }
      return base(cmd, args);
    });
    render(<App />);
    const alpha = await screen.findByRole("button", { name: "Open Alpha Project" });
    await user.click(screen.getByRole("button", { name: "Save timeout" }));
    const existing = await screen.findByText("Choose a timeout from 1 to 1,440 minutes.");
    await user.click(alpha);
    expect(opens).toEqual([N15_A]);
    expect(reads).toBe(1);
    expect(existing).toBeVisible();
    expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
    const failure = screen.getByText("That Project is no longer available in this Workspace.");
    expect(failure).toBeVisible();
    expect(failure.closest('[role="status"],[role="alert"]')).not.toBeNull();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it.each(["resolved", "unavailable"] as const)(
    "BCN-299 Project choice: refocus then Bravo keeps Bravo, focus, counts, and usability across late Alpha (%s)",
    async (lateOutcome) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const alphaDeferred = createDeferred<unknown>();

      const recentReads: unknown[] = [];
      const sixReads = {
        project: [] as string[],
        project_charter_history: [] as string[],
        project_policy: [] as string[],
        project_policy_history: [] as string[],
        current_project_repository: [] as string[],
        project_repository_history: [] as string[],
      };
      const teamsReads: string[] = [];
      const missionsReads: string[] = [];
      const writes: string[] = [];
      const preflights: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "recent_receipts") {
          recentReads.push(arg);
          return Promise.resolve(recentPage({ receipts: rows.slice() }));
        }
        if (cmd in sixReads) {
          sixReads[cmd as keyof typeof sixReads].push(String(id ?? ""));
        }
        if (cmd === "project" && id === N15_A) return alphaDeferred.promise;
        if (cmd === "teams") {
          teamsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        if (cmd === "missions") {
          missionsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        if (
          cmd === "revise_project_charter" ||
          cmd === "bind_project_repository" ||
          cmd === "create_project"
        ) {
          writes.push(cmd);
          return Promise.reject(new Error(`unexpected write: ${cmd}`));
        }
        if (cmd === "preflight_project_checks") {
          preflights.push(String(id ?? ""));
          return Promise.reject(new Error("unexpected preflight"));
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      const alphaButton = await screen.findByRole("button", { name: "Open Alpha Project" });
      expect(alphaButton).toBeEnabled();
      await user.click(alphaButton);
      expect(sixReads.project).toEqual([N15_A]);

      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();

      fireEvent.focus(window);
      await screen.findByRole("heading", { name: "Briefing" });
      const bravoButton = await screen.findByRole("button", { name: "Open Bravo Project" });
      expect(bravoButton).toBeVisible();
      expect(bravoButton).toBeEnabled();

      await user.click(bravoButton);
      expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
      expect(screen.getByText(new RegExp(N15_B_COMMAND))).toBeVisible();
      expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Open Bravo Project" })).toBeNull();
      await waitFor(() => {
        expect(teamsReads).toEqual([N15_B]);
        expect(missionsReads).toEqual([N15_B]);
      });

      const copyButton = screen.getByRole("button", { name: "Copy Project link" });
      expect(copyButton).toBeEnabled();
      copyButton.focus();
      expect(copyButton).toHaveFocus();

      const snapshot = () => ({
        projectsPage: !!screen.queryByRole("button", { name: "Projects", current: "page" }),
        briefingPage: !!screen.queryByRole("button", { name: "Briefing", current: "page" }),
        bravoHeading: !!screen.queryByRole("heading", { name: "Bravo Project" }),
        alphaHeading: !!screen.queryByRole("heading", { name: "Alpha Project" }),
        bravoCommand: !!screen.queryByText(new RegExp(N15_B_COMMAND)),
        alphaCommand: !!screen.queryByText(new RegExp(N15_A_COMMAND)),
        alerts: screen.queryAllByRole("alert").map((el) => el.textContent),
        plainUnavailable: !!screen.queryByText(/no longer available|could not complete/i),
        linkStatuses: screen
          .queryAllByRole("status")
          .map((el) => el.textContent)
          .filter((text) => /Beacon link|Opened|Refused/i.test(text ?? "")),
        copyEnabled: !(copyButton as HTMLButtonElement).disabled,
        activeElement: document.activeElement,
      });
      const before = snapshot();
      expect(before.projectsPage).toBe(true);
      expect(before.bravoHeading).toBe(true);
      expect(before.bravoCommand).toBe(true);
      expect(before.alerts).toEqual([]);
      expect(before.plainUnavailable).toBe(false);
      expect(before.linkStatuses).toEqual([]);
      expect(before.copyEnabled).toBe(true);

      await act(async () => {
        if (lateOutcome === "unavailable") {
          alphaDeferred.reject({ code: "project_not_found", message: "no longer available" });
        } else {
          alphaDeferred.resolve(n15Project(N15_A, "Alpha Project"));
        }
        await alphaDeferred.promise.catch(() => {});
      });

      expect(snapshot()).toEqual(before);
      expect(copyButton).toHaveFocus();

      // Exact call counts after late reply.
      expect(sixReads.project).toEqual([N15_A, N15_B]);
      expect(sixReads.project_charter_history).toEqual([N15_A, N15_B]);
      expect(sixReads.project_policy).toEqual([N15_A, N15_B]);
      expect(sixReads.project_policy_history).toEqual([N15_A, N15_B]);
      expect(sixReads.current_project_repository).toEqual([N15_A, N15_B]);
      expect(sixReads.project_repository_history).toEqual([N15_A, N15_B]);
      expect(recentReads).toEqual([{ window: 50 }, { window: 50 }]);
      expect(teamsReads).toEqual([N15_B]);
      expect(missionsReads).toEqual([N15_B]);
      expect(writes).toEqual([]);
      expect(preflights).toEqual([]);

      // Verify Bravo remains usable after the late Alpha reply.
      const allProjectsButton = screen.getByRole("button", { name: "All Projects" });
      expect(allProjectsButton).toBeEnabled();
      await user.click(allProjectsButton);
      expect(await screen.findByRole("button", { name: /Bravo Project/i })).toBeVisible();
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["success", "refusal-no-prior", "refusal-preserves-prior"] as const)(
    "BCN-299 Project choice: current Alpha without interruption (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const recentReads: unknown[] = [];
      const projectReads: string[] = [];
      const teamsReads: string[] = [];
      const missionsReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "recent_receipts") {
          recentReads.push(arg);
          return Promise.resolve(recentPage({ receipts: rows.slice() }));
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (id === N15_A && mode !== "success") {
            return Promise.reject({ code: "project_not_found", message: "no longer available" });
          }
        }
        if (cmd === "teams") {
          teamsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        if (cmd === "missions") {
          missionsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });

      if (mode === "refusal-preserves-prior") {
        const bravoOpen = await screen.findByRole("button", { name: "Open Bravo Project" });
        await user.click(bravoOpen);
        expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await screen.findByRole("heading", { name: "Briefing" });
      }

      const alphaOpen = await screen.findByRole("button", { name: "Open Alpha Project" });
      expect(alphaOpen).toBeEnabled();
      await user.click(alphaOpen);

      if (mode === "success") {
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.getByText(new RegExp(N15_A_COMMAND))).toBeVisible();
        expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
        expect(projectReads).toEqual([N15_A]);
        expect(recentReads).toEqual([{ window: 50 }]);
        await waitFor(() => {
          expect(teamsReads).toEqual([N15_A]);
          expect(missionsReads).toEqual([N15_A]);
        });
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Current refusal stays on Briefing and displays the plain visible error before rail clears it.
      expect(
        await screen.findByText("That Project is no longer available in this Workspace."),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: "Briefing", current: "page" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(recentReads).toEqual([{ window: 50 }]);

      if (mode === "refusal-preserves-prior") {
        expect(projectReads).toEqual([N15_B, N15_A]);
        await user.click(screen.getByRole("button", { name: "Projects" }));
        expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.getByText("Charter revision 1")).toBeVisible();
        expect(screen.getByText(new RegExp(N15_B_COMMAND))).toBeVisible();
        // Verify exact Project ID through Copy Project link.
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(window.navigator, "clipboard", {
          configurable: true,
          value: { writeText },
        });
        await user.click(screen.getByRole("button", { name: "Copy Project link" }));
        expect(writeText).toHaveBeenCalledWith(
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
        );
      } else {
        expect(projectReads).toEqual([N15_A]);
        expect(teamsReads).toEqual([]);
        expect(missionsReads).toEqual([]);
      }
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["resolved", "unavailable"] as const)(
    "BCN-299 Project choice: no second choice after concealment preserves Briefing, focus, and empty portfolio (%s)",
    async (lateOutcome) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const alphaDeferred = createDeferred<unknown>();
      const recentReads: unknown[] = [];
      const projectReads: string[] = [];
      const teamsReads: string[] = [];
      const missionsReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "recent_receipts") {
          recentReads.push(arg);
          return Promise.resolve(recentPage({ receipts: rows.slice() }));
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (id === N15_A) return alphaDeferred.promise;
        }
        if (cmd === "teams") {
          teamsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        if (cmd === "missions") {
          missionsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await user.click(await screen.findByRole("button", { name: "Open Alpha Project" }));
      expect(projectReads).toEqual([N15_A]);

      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();

      fireEvent.focus(window);
      await screen.findByRole("heading", { name: "Briefing" });
      await screen.findByRole("button", { name: "Open Bravo Project" });

      const refreshButton = screen.getByRole("button", { name: "Refresh Receipts" });
      expect(refreshButton).toBeEnabled();
      refreshButton.focus();
      expect(refreshButton).toHaveFocus();

      await act(async () => {
        if (lateOutcome === "unavailable") {
          alphaDeferred.reject({ code: "project_not_found", message: "no longer available" });
        } else {
          alphaDeferred.resolve(n15Project(N15_A, "Alpha Project"));
        }
        await alphaDeferred.promise.catch(() => {});
      });

      expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Briefing", current: "page" })).toBeVisible();
      expect(refreshButton).toHaveFocus();
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(screen.queryByText(/no longer available|could not complete/i)).toBeNull();
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(teamsReads).toEqual([]);
      expect(missionsReads).toEqual([]);

      await user.click(screen.getByRole("button", { name: "Projects" }));
      expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
      expect(screen.getByRole("button", { name: /Bravo Project/i })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(teamsReads).toEqual([]);
      expect(missionsReads).toEqual([]);
      expect(projectReads).toEqual([N15_A]);
      expect(recentReads).toEqual([{ window: 50 }, { window: 50 }]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["resolved", "unavailable"] as const)(
    "BCN-299 Project choice: newer Bravo still loading ignores late Alpha without clearing busy (%s)",
    async (lateOutcome) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const alphaDeferred = createDeferred<unknown>();
      const bravoDeferred = createDeferred<unknown>();
      const projectReads: string[] = [];
      const teamsReads: string[] = [];
      const missionsReads: string[] = [];

      const sampleProjectAvailable = {
        state: "available",
        bundleVersion: 1,
        bundleDigest: {
          algorithm: "sha256",
          canonicalizer: "beacon.sample-project.bundle.v1",
          value: "7bdcf0a732856553c529dee2ec7dfcf9bbf691a5fb9b2558e74f05c1559dde8f",
        },
      } as const;

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(sampleProjectAvailable);
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: rows.slice() }));
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (id === N15_A) return alphaDeferred.promise;
          if (id === N15_B) return bravoDeferred.promise;
        }
        if (cmd === "teams") {
          teamsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        if (cmd === "missions") {
          missionsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      // Preload projects roster so Bravo link starts immediately.
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });
      await user.click(screen.getByRole("button", { name: "Briefing" }));

      await user.click(await screen.findByRole("button", { name: "Open Alpha Project" }));
      expect(projectReads).toEqual([N15_A]);

      // Start newer Bravo while Alpha is still pending.
      const linkInput = screen.getByLabelText("Beacon link");
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      await waitFor(() => expect(projectReads).toEqual([N15_A, N15_B]));
      // Bravo is now loading: Create Project is disabled by Bravo's busy marker.
      expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();

      // Release late Alpha while Bravo is still loading.
      await act(async () => {
        if (lateOutcome === "unavailable") {
          alphaDeferred.reject({ code: "project_not_found", message: "no longer available" });
        } else {
          alphaDeferred.resolve(n15Project(N15_A, "Alpha Project"));
        }
        await alphaDeferred.promise.catch(() => {});
      });

      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(screen.queryByText(/no longer available|could not complete/i)).toBeNull();
      // Bravo's busy marker must still be active.
      expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();

      // Now Bravo settles.
      await act(async () => {
        bravoDeferred.resolve(n15Project(N15_B, "Bravo Project"));
        await bravoDeferred.promise;
      });

      expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
      expect(screen.getByText(new RegExp(N15_B_COMMAND))).toBeVisible();
      expect(screen.getByText("Opened the named Project from the Beacon link.")).toBeVisible();
      expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
      await waitFor(() => {
        expect(teamsReads).toEqual([N15_B]);
        expect(missionsReads).toEqual([N15_B]);
      });
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["resolved", "unavailable"] as const)(
    "BCN-299 Project choice: newer refused switch preserves adopted Project draft and ignores late earlier open (%s)",
    async (lateOutcome) => {
      const user = userEvent.setup();
      const N15_C = "55555555-5555-4555-8555-555555555555";
      const N15_C_COMMAND = "n15-charlie-only-command";
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const charlie = n15Project(N15_C, "Charlie Project");
      const charlieDeferred = createDeferred<unknown>();

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "projects") {
          return Promise.resolve([
            {
              id: N15_A,
              name: "Alpha Project",
              charterRevision: 1,
              autonomyProfile: "supervised",
              createdAtMs: 123,
            },
            {
              id: N15_B,
              name: "Bravo Project",
              charterRevision: 1,
              autonomyProfile: "supervised",
              createdAtMs: 123,
            },
            {
              id: N15_C,
              name: "Charlie Project",
              charterRevision: 1,
              autonomyProfile: "supervised",
              createdAtMs: 123,
            },
          ]);
        }
        if (cmd === "project") {
          if (id === N15_C) return charlieDeferred.promise;
          if (id === N15_B) {
            return Promise.reject({ code: "project_not_found", message: "bravo unavailable" });
          }
        }
        if (cmd === "current_project_repository" && id === N15_C) {
          return Promise.resolve(n15Repository(N15_C, N15_C_COMMAND));
        }
        if (cmd === "project_repository_history" && id === N15_C) {
          return Promise.resolve([n15Repository(N15_C, N15_C_COMMAND)]);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
      await screen.findByRole("heading", { name: "Alpha Project" });

      // Open an unsaved Repository draft on adopted Alpha.
      await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
      const checkInput = screen.getByLabelText("Check 1 arguments");
      await user.clear(checkInput);
      await user.type(checkInput, "operator-unsaved-draft");

      // Start an earlier link to Charlie (held), then supersede it with a refused Bravo link.
      const linkInput = screen.getByLabelText("Beacon link");
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_C}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      expect(
        await screen.findByText("Beacon could not open the Project named by that link."),
      ).toBeVisible();
      expect(
        screen.getByRole("alert"),
      ).toHaveTextContent("That Project is no longer available in this Workspace.");
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.getByLabelText("Check 1 arguments")).toHaveValue("operator-unsaved-draft");

      // Late Charlie reply must not replace Alpha, replace Bravo's error, or discard the draft.
      await act(async () => {
        if (lateOutcome === "unavailable") {
          charlieDeferred.reject(new Error("late charlie failure"));
        } else {
          charlieDeferred.resolve(charlie);
        }
        await charlieDeferred.promise.catch(() => {});
      });

      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Charlie Project" })).toBeNull();
      expect(screen.getByLabelText("Check 1 arguments")).toHaveValue("operator-unsaved-draft");
      expect(screen.getByRole("alert")).toHaveTextContent(
        "That Project is no longer available in this Workspace.",
      );
      expect(
        screen.getByText("Beacon could not open the Project named by that link."),
      ).toBeVisible();
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "rail-resolved",
    "rail-unavailable",
    "close-resolved",
    "close-unavailable",
    "create-resolved",
    "create-unavailable",
    "link-briefing-resolved",
  ] as const)(
    "BCN-299 Project choice: superseding rail, close, create mode, or new link retires prior open without replay (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const heldDeferred = createDeferred<unknown>();
      const projectReads: string[] = [];

      const sampleProjectAvailable = {
        state: "available",
        bundleVersion: 1,
        bundleDigest: {
          algorithm: "sha256",
          canonicalizer: "beacon.sample-project.bundle.v1",
          value: "7bdcf0a732856553c529dee2ec7dfcf9bbf691a5fb9b2558e74f05c1559dde8f",
        },
      } as const;

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(sampleProjectAvailable);
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: rows.slice() }));
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (mode.startsWith("rail-") || mode.startsWith("link-")) {
            if (id === N15_A) return heldDeferred.promise;
          } else if (id === N15_B) {
            return heldDeferred.promise;
          }
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });

      if (mode.startsWith("rail-") || mode.startsWith("link-")) {
        await user.click(await screen.findByRole("button", { name: "Open Alpha Project" }));
        expect(projectReads).toEqual([N15_A]);

        if (mode.startsWith("rail-")) {
          await user.click(screen.getByRole("button", { name: "Projects" }));
          // Retiring Alpha releases its busy lockout so portfolio buttons are enabled.
          expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeEnabled();
          expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
        } else {
          await user.type(
            screen.getByLabelText("Beacon link"),
            `beacon:/${acceptedOrganization.workspaceId}/briefing`,
          );
          await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
          expect(await screen.findByText("Opened Briefing from the Beacon link.")).toBeVisible();
        }
      } else {
        // Open Alpha first, then start a held link to Bravo, then supersede via close or create.
        await user.click(screen.getByRole("button", { name: "Projects" }));
        await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
        await screen.findByRole("heading", { name: "Alpha Project" });

        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectReads).toEqual([N15_A, N15_B]));

        // Release via rail->Projects or wait: All Projects / Create Project are disabled while Bravo link is busy.
        // Instead supersede Bravo with rail -> Briefing -> Projects, or submit a malformed link to release busy,
        // wait: if Bravo link is busy, test close/create by first verifying a superseding link or rail retires it,
        // OR test when All Projects / Create Project is activated after a non-blocking choice:
        // Wait — All Projects and Create Project ARE disabled by `busy` while openProject is running,
        // so let's also prove clicking Projects rail retires held Bravo, enables All Projects / Create Project,
        // and activating close or create retires any pending link without re-render replay!
        await user.click(screen.getByRole("button", { name: "Projects" }));
        if (mode.startsWith("close-")) {
          const allProjects = await screen.findByRole("button", { name: "All Projects" });
          expect(allProjects).toBeEnabled();
          await user.click(allProjects);
          expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
        } else {
          const createBtn = await screen.findByRole("button", { name: "Create Project" });
          expect(createBtn).toBeEnabled();
          await user.click(createBtn);
          expect(await screen.findByLabelText("Project name")).toBeVisible();
        }
      }

      await act(async () => {
        if (mode.endsWith("-unavailable")) {
          heldDeferred.reject({ code: "project_not_found", message: "no longer available" });
        } else {
          heldDeferred.resolve(
            mode.startsWith("rail-") || mode.startsWith("link-")
              ? n15Project(N15_A, "Alpha Project")
              : n15Project(N15_B, "Bravo Project"),
          );
        }
        await heldDeferred.promise.catch(() => {});
      });

      // Trigger an unrelated re-render (theme toggle) to verify no superseded link replays.
      await user.click(screen.getByRole("button", { name: "Use dark theme" }));

      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(screen.queryByText(/no longer available|could not complete/i)).toBeNull();
      if (mode.startsWith("rail-") || mode.startsWith("close-")) {
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(screen.queryByRole("heading", { name: "Bravo Project" })).toBeNull();
        expect(screen.getByRole("button", { name: /Alpha Project/i })).toBeEnabled();
      } else if (mode.startsWith("create-")) {
        expect(screen.getByLabelText("Project name")).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Bravo Project" })).toBeNull();
      } else {
        expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      }
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  const missionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const alphaMission = {
    id: missionId,
    workspaceId: acceptedOrganization.workspaceId,
    projectId: N15_A,
    teamId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    charterRevision: 1,
    desiredOutcome: "Deliver Alpha Mission outcome",
    successConditions: ["Condition one"],
    constraints: [],
    prohibitions: [],
    lifecycle: "admitted",
    admittedBy: "operator",
    admittedAtMs: 126,
    members: [
      {
        residentId: "66666666-6666-4666-8666-666666666666",
        admissionConfigurationId: "77777777-7777-4777-8777-777777777777",
      },
    ],
  } as const;

  it("does not report a cached empty Mission list while checking or retrying the pair", async () => {
    const user = userEvent.setup();
    const team = b12Team(N15_A, "Alpha Team");
    const mission = {
      ...alphaMission,
      teamId: team.id,
      members: team.members.map((member) => ({
        residentId: member.residentId,
        admissionConfigurationId: member.currentConfigurationId,
      })),
    };
    const refresh = createDeferred<unknown>();
    const retry = createDeferred<unknown>();
    let teamReads = 0;
    let missionReads = 0;
    installN16ProjectAdapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "teams") {
        teamReads += 1;
        return teamReads === 3 ? retry.promise : Promise.resolve([team]);
      }
      if (cmd === "missions") {
        missionReads += 1;
        if (missionReads === 2) return refresh.promise;
        return Promise.resolve(missionReads === 1 ? [] : [mission]);
      }
      return base(cmd, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    const empty = "No Missions have been admitted for this Project.";
    const checking = "Checking Missions and Team eligibility.";
    const admit = () => screen.getByRole("button", { name: "Admit Mission" });
    expect(await screen.findByText(empty)).toBeVisible();
    expect(admit()).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    await user.click(screen.getByRole("button", { name: "Projects" }));
    expect([teamReads, missionReads]).toEqual([2, 2]);
    expect(screen.queryByText(empty)).toBeNull();
    expect(screen.getByText(checking)).toBeVisible();
    expect(admit()).toBeDisabled();
    await act(async () => expectNoWcagViolations(document.body));

    await act(async () => {
      refresh.reject({ code: "mission_unavailable" });
      await refresh.promise.catch(() => {});
    });
    expect(screen.queryByText(empty)).toBeNull();
    expect(screen.queryByText(checking)).toBeNull();
    expect(admit()).toBeDisabled();
    await user.click(screen.getAllByRole("button", { name: "Retry Teams and Missions" })[0]);
    // This time Missions has returned a row, but Teams has not answered yet.
    expect([teamReads, missionReads]).toEqual([3, 3]);
    expect(screen.getByText(checking)).toBeVisible();
    expect(screen.queryByText(empty)).toBeNull();
    expect(screen.queryByText(mission.desiredOutcome)).toBeNull();
    expect(admit()).toBeDisabled();
    await act(async () => {
      retry.resolve([team]);
      await retry.promise;
    });
    expect(screen.getByText(mission.desiredOutcome)).toBeVisible();
    expect(screen.queryByText(checking)).toBeNull();
    expect(screen.queryByText(empty)).toBeNull();
    expect(admit()).toBeEnabled();
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "form_team" || cmd === "admit_mission")).toBe(false);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it.each([
    ["teams", "projectId", N15_B],
    ["teams", "workspaceId", RECOVERY_WS2],
    ["missions", "projectId", N15_B],
    ["missions", "workspaceId", RECOVERY_WS2],
  ] as const)(
    "rejects both lists when one row in %s has the wrong %s and recovers on retry",
    async (list, field, otherId) => {
      const user = userEvent.setup();
      const team = b12Team(N15_A, "First read Team");
      const mission = { ...alphaMission, teamId: team.id, desiredOutcome: "First read Mission" };
      const otherTeam = {
        ...team, id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", name: "Mismatched Team",
        formedAtMs: 127, [field]: otherId,
      };
      const otherMission = {
        ...mission, id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", desiredOutcome: "Mismatched Mission",
        admittedAtMs: 127, [field]: otherId,
      };
      const retryTeam = { ...team, id: alphaMission.teamId, name: "Recovered Team" };
      const retryMission = {
        ...alphaMission, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", desiredOutcome: "Recovered Mission",
      };

      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const first = {
        teams: list === "teams" ? [team, otherTeam] : [team],
        missions: list === "missions" ? [mission, otherMission] : [mission],
      };
      const recovered = { teams: [retryTeam], missions: [retryMission] };
      let retry = false;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "teams" || cmd === "missions") {
          return Promise.resolve((retry ? recovered : first)[cmd]);
        }
        return base(cmd, args);
      });

      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await waitFor(() => expect(screen.queryByText("Loading Teams")).toBeNull());
      const rejectedRows = () =>
        screen.queryAllByText(/^(Mismatched|First read) /).map((row) => row.textContent);
      expect(rejectedRows()).toEqual([]);
      const listErrors = screen.getAllByText("Beacon could not complete that local request.");
      expect(listErrors).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Admit Mission" })).toBeDisabled();
      const buttons = screen.getAllByRole("button", { name: "Retry Teams and Missions" });
      expect(buttons).toHaveLength(2);
      await act(async () => expectNoWcagViolations(document.body));

      retry = true;
      await user.click(buttons[0]);
      expect(await screen.findByText(retryMission.desiredOutcome)).toBeVisible();
      expect(screen.getByText(retryTeam.name)).toBeVisible();
      // Distinct retry IDs expose any partial merge hidden behind the failure feedback.
      expect(rejectedRows()).toEqual([]);
      for (const error of listErrors) expect(error).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Retry Teams and Missions" })).toBeNull();
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Admit Mission" })).toBeEnabled();
      const pair = [["teams", { projectId: N15_A }], ["missions", { projectId: N15_A }]];
      const listCalls = invokeMock.mock.calls.filter(([cmd]) =>
        ["teams", "missions", "form_team", "admit_mission"].includes(cmd),
      );
      expect(listCalls).toEqual([...pair, ...pair]);
      await act(async () => expectNoWcagViolations(document.body));
    },
  );

  it.each([
    "waiting-unlock",
    "waiting-roster",
    "superseded-roster",
    "mission-matching",
    "mission-superseded",
  ] as const)(
    "BCN-299 Project choice: preserves delayed links waiting on unlock or roster and resolves Mission only for matching Project (%s)",
    async (mode) => {
      const user = userEvent.setup();

      if (mode === "waiting-unlock") {
        mockInitialState("locked");
        const base = invokeMock.getMockImplementation()!;
        const alpha = n15Project(N15_A, "Alpha Project");
        invokeMock.mockImplementation((cmd, arg) => {
          if (cmd === "authenticate_password") return Promise.resolve(status("unlocked"));
          if (cmd === "projects") {
            return Promise.resolve([
              {
                id: N15_A,
                name: "Alpha Project",
                charterRevision: 1,
                autonomyProfile: "supervised",
                createdAtMs: 123,
              },
            ]);
          }
          if (cmd === "project") return Promise.resolve(alpha);
          if (cmd === "project_charter_history") return Promise.resolve([alpha.charter]);
          if (cmd === "project_policy") return Promise.resolve(null);
          if (cmd === "project_policy_history") return Promise.resolve([]);
          if (cmd === "current_project_repository") return Promise.resolve(null);
          if (cmd === "project_repository_history") return Promise.resolve([]);
          if (cmd === "teams" || cmd === "missions") return Promise.resolve([]);
          return base(cmd, arg);
        });

        const { container } = render(<App />);
        await screen.findByRole("heading", { name: "Welcome back" });
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(screen.getByText("Unlock Beacon to open the saved Beacon link.")).toBeVisible();

        // Blur/refocus while locked must NOT discard an unstarted link waiting for unlock.
        fireEvent.blur(window);
        fireEvent.focus(window);
        await screen.findByRole("heading", { name: "Welcome back" });

        await user.type(screen.getByLabelText("Password"), "a long local passphrase");
        await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.getByText("Opened the named Project from the Beacon link.")).toBeVisible();
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const projectsDeferred = createDeferred<unknown>();
      const alphaMissionsDeferred = createDeferred<unknown>();
      const projectReads: string[] = [];

      let projectsCalls = 0;
      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "projects" && (mode === "waiting-roster" || mode === "superseded-roster")) {
          projectsCalls += 1;
          if (projectsCalls === 1) return projectsDeferred.promise;
          return Promise.resolve([
            {
              id: N15_A,
              name: "Alpha Project",
              charterRevision: 1,
              autonomyProfile: "supervised",
              createdAtMs: 123,
            },
          ]);
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
        }
        if (cmd === "missions") {
          if (mode === "mission-matching" && id === N15_A) return Promise.resolve([alphaMission]);
          if (mode === "mission-superseded") {
            if (id === N15_A) return alphaMissionsDeferred.promise;
            // Bravo has no Missions. Alpha's reply arrives after the switch to Bravo.
            return Promise.resolve([]);
          }
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });

      if (mode === "waiting-roster" || mode === "superseded-roster") {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(screen.getByText(/Beacon has not evaluated projects yet/)).toBeVisible();

        if (mode === "superseded-roster") {
          await user.click(screen.getByRole("button", { name: "Briefing" }));
        }

        await act(async () => {
          projectsDeferred.resolve([
            {
              id: N15_A,
              name: "Alpha Project",
              charterRevision: 1,
              autonomyProfile: "supervised",
              createdAtMs: 123,
            },
          ]);
          await projectsDeferred.promise;
        });

        if (mode === "waiting-roster") {
          expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
          expect(projectReads).toEqual([N15_A]);
        } else {
          expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
          expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
          expect(projectReads).toEqual([]);
          // Returning to Projects via the rail must show the portfolio and NOT replay the superseded link.
          await user.click(screen.getByRole("button", { name: "Projects" }));
          expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
          expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
          expect(projectReads).toEqual([]);
        }
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Mission link tests.
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}/mission/${missionId}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      if (mode === "mission-matching") {
        expect(
          await screen.findByText("Opened the named Mission from the Beacon link."),
        ).toBeVisible();
        const outcome = screen.getByText(alphaMission.desiredOutcome);
        expect(outcome.closest("article")).toHaveAttribute("aria-current", "true");
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Mission superseded by switching to Bravo before Alpha's missions resolve.
      await screen.findByRole("heading", { name: "Alpha Project" });
      const linkInput = screen.getByLabelText("Beacon link");
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
      expect(screen.getByText("Opened the named Project from the Beacon link.")).toBeVisible();

      await act(async () => {
        alphaMissionsDeferred.resolve([alphaMission]);
        await alphaMissionsDeferred.promise;
      });

      expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
      expect(screen.queryByText(alphaMission.desiredOutcome)).toBeNull();
      expect(screen.getByText("Opened the named Project from the Beacon link.")).toBeVisible();
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["resolved", "unavailable"] as const)(
    "BCN-299 Project choice: reopening same Project ID keeps newer R2 snapshot, history, and focus across late R1 (%s)",
    async (lateOutcome) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const r1Deferred = createDeferred<unknown>();

      const r1Repo = {
        ...n15Repository(N15_A, "alpha-r1-command"),
        revision: 1,
        baseRevision: "1".repeat(40),
      } as const;
      const r2Repo = {
        ...n15Repository(N15_A, "alpha-r2-command"),
        revision: 2,
        authoredAtMs: 300,
        baseRevision: "2".repeat(40),
      } as const;

      let alphaOpenCount = 0;
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: rows.slice() }));
        if (cmd === "project" && id === N15_A) {
          alphaOpenCount += 1;
          projectReads.push(id);
          if (alphaOpenCount === 1) return r1Deferred.promise;
          return Promise.resolve(n15Project(N15_A, "Alpha Project"));
        }
        if (cmd === "current_project_repository" && id === N15_A) {
          return Promise.resolve(alphaOpenCount === 1 ? r1Repo : r2Repo);
        }
        if (cmd === "project_repository_history" && id === N15_A) {
          return Promise.resolve(alphaOpenCount === 1 ? [r1Repo] : [r1Repo, r2Repo]);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await user.click(await screen.findByRole("button", { name: "Open Alpha Project" }));
      expect(projectReads).toEqual([N15_A]);

      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();

      fireEvent.focus(window);
      await screen.findByRole("heading", { name: "Briefing" });
      const reopenAlpha = await screen.findByRole("button", { name: "Open Alpha Project" });
      expect(reopenAlpha).toBeEnabled();
      await user.click(reopenAlpha);

      expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
      expect(screen.getByText(/alpha-r2-command/)).toBeVisible();
      expect(screen.getByText("2 preserved Repository revisions")).toBeVisible();

      const copyButton = screen.getByRole("button", { name: "Copy Project link" });
      copyButton.focus();
      expect(copyButton).toHaveFocus();

      await act(async () => {
        if (lateOutcome === "unavailable") {
          r1Deferred.reject({ code: "project_not_found", message: "stale R1 unavailable" });
        } else {
          r1Deferred.resolve(n15Project(N15_A, "Alpha Project"));
        }
        await r1Deferred.promise.catch(() => {});
      });

      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
      expect(screen.getByText(/alpha-r2-command/)).toBeVisible();
      expect(screen.queryByText(/alpha-r1-command/)).toBeNull();
      expect(screen.getByText("2 preserved Repository revisions")).toBeVisible();
      expect(copyButton).toHaveFocus();
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(screen.queryByText(/no longer available|could not complete/i)).toBeNull();
      expect(projectReads).toEqual([N15_A, N15_A]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "wrong-project-id",
    "wrong-workspace-id",
    "wrong-repo-project-id",
    "wrong-repo-workspace-id",
    "charter-history-mismatch",
    "repo-history-mismatch",
  ] as const)(
    "BCN-299 Project choice: inconsistent current data installs no partial Project and keeps failure visible (%s)",
    async (defect) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const wrongWorkspaceId = "99999999-9999-4999-8999-999999999999";
      const teamsReads: string[] = [];
      const missionsReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: rows.slice() }));
        if (cmd === "teams") {
          teamsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        if (cmd === "missions") {
          missionsReads.push(String(id ?? ""));
          return Promise.resolve([]);
        }
        if (cmd === "project" && id === N15_A) {
          if (defect === "wrong-project-id") {
            return Promise.resolve(n15Project(N15_B, "Bravo Project"));
          }
          if (defect === "wrong-workspace-id") {
            return Promise.resolve({
              ...n15Project(N15_A, "Alpha Project"),
              workspaceId: wrongWorkspaceId,
            });
          }
        }
        // Keep each history contiguous so only its final revision disagrees with current revision 1.
        if (cmd === "project_charter_history" && id === N15_A && defect === "charter-history-mismatch") {
          return Promise.resolve([n15Charter, { ...n15Charter, revision: 2 }]);
        }
        if (cmd === "current_project_repository" && id === N15_A) {
          if (defect === "wrong-repo-project-id") {
            return Promise.resolve(n15Repository(N15_B, N15_B_COMMAND));
          }
          if (defect === "wrong-repo-workspace-id") {
            return Promise.resolve({
              ...n15Repository(N15_A, N15_A_COMMAND),
              workspaceId: wrongWorkspaceId,
            });
          }
        }
        if (cmd === "project_repository_history" && id === N15_A) {
          if (defect === "wrong-repo-project-id") {
            return Promise.resolve([n15Repository(N15_B, N15_B_COMMAND)]);
          }
          if (defect === "wrong-repo-workspace-id") {
            return Promise.resolve([
              { ...n15Repository(N15_A, N15_A_COMMAND), workspaceId: wrongWorkspaceId },
            ]);
          }
          if (defect === "repo-history-mismatch") {
            const current = n15Repository(N15_A, N15_A_COMMAND);
            return Promise.resolve([current, { ...current, revision: 2 }]);
          }
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await user.click(await screen.findByRole("button", { name: "Open Alpha Project" }));

      expect(
        await screen.findByText("Beacon could not complete that local request."),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: "Briefing", current: "page" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "Bravo Project" })).toBeNull();
      expect(teamsReads).toEqual([]);
      expect(missionsReads).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["newer-error", "valid-preflight"] as const)(
    "BCN-299 Project choice: late earlier open leaves newer error and unrelated valid preflight untouched (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const alphaDeferred = createDeferred<unknown>();

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: rows.slice() }));
        if (cmd === "project" && id === N15_A) return alphaDeferred.promise;
        if (cmd === "preflight_project_checks" && id === N15_B && mode === "newer-error") {
          return Promise.reject({ code: "preflight_unavailable", message: "daemon offline" });
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await user.click(await screen.findByRole("button", { name: "Open Alpha Project" }));

      fireEvent.blur(window);
      await screen.findByRole("heading", { name: "Beacon is concealed" });
      fireEvent.focus(window);
      await screen.findByRole("heading", { name: "Briefing" });

      await user.click(await screen.findByRole("button", { name: "Open Bravo Project" }));
      await screen.findByRole("heading", { name: "Bravo Project" });

      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      if (mode === "newer-error") {
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "Beacon could not confirm the preflight.",
        );
      } else {
        expect(await screen.findByText("Execution would be admissible")).toBeVisible();
      }
      const alertBefore = screen.queryAllByRole("alert").map((el) => el.textContent);

      await act(async () => {
        alphaDeferred.resolve(n15Project(N15_A, "Alpha Project"));
        await alphaDeferred.promise;
      });

      expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(screen.queryAllByRole("alert").map((el) => el.textContent)).toEqual(alertBefore);
      if (mode === "valid-preflight") {
        expect(screen.getByText("Execution would be admissible")).toBeVisible();
      }
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );
});
