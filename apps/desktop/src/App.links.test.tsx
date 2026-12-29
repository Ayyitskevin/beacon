import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { expectNoWcag22Violations, expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  acceptedOrganization,
  recentPage,
  type Phase,
  status,
  mockInitialState,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
  n15Project,
  n15Repository,
  N15_A,
  N15_B,
  N15_A_COMMAND,
  N15_B_COMMAND,
  installN16ProjectAdapter,
  installBcn300Adapter,
  b12Team,
  openAlphaFromBriefing,
  createDeferred,
  makeChoiceRows,
  linkLifecycleSampleAvailable,
  linkStatusTexts,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  it.each(["same", "different"] as const)(
    "keeps a completed copy notice only in the original Workspace (%s)",
    async (mode) => {
      const user = userEvent.setup();
      let returning = false;
      const spy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "starter_organization" && returning && mode === "different") {
          return Promise.resolve({ ...acceptedOrganization, workspaceId: "22222222-2222-4222-8222-222222222222" });
        }
        return base(cmd, args);
      });
      try {
        render(<App />);
        await screen.findByRole("heading", { name: "Briefing" });
        await openAlphaFromBriefing(user);
        const text = "beacon:/" + acceptedOrganization.workspaceId + "/project/" + N15_A;
        await user.click(screen.getByRole("button", { name: "Copy Project link" }));
        expect(spy).toHaveBeenCalledExactlyOnceWith(text);
        expect(linkStatusTexts()).toEqual(["Copied Project link."]);
        fireEvent.blur(window);
        await screen.findByRole("heading", { name: "Beacon is concealed" });
        returning = true;
        fireEvent.focus(window);
        await screen.findByRole("heading", { name: "Briefing" });
        // The heading may precede the Workspace read. Measure the returned Workspace.
        await screen.findByText("No Receipts yet.");
        expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "recent_receipts")).toHaveLength(2);
        expect(screen.getByLabelText("Beacon link")).toHaveValue(text);
        expect(linkStatusTexts()).toEqual(mode === "same" ? ["Copied Project link."] : []);
        await act(async () => expectNoWcagViolations(document.body));
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([
    "copied", "failed", "finished first", "refused switch",
    "absent before copy", "absent after copy", "another Workspace",
  ] as const)(
    "keeps Alpha clipboard feedback with its selection while Bravo waits for the list (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const list = createDeferred<unknown>();
      const copied = createDeferred<void>();
      const refused = mode === "refused switch";
      const absent = mode.startsWith("absent");
      const copyFirst = mode === "finished first" || mode === "absent after copy" || mode === "another Workspace";
      let returning = false;
      const spy = vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(copied.promise);
      const link = (id: string) => `beacon:/${acceptedOrganization.workspaceId}/project/${id}`;
      const reads: string[] = [];
      installN16ProjectAdapter(refused ? { bravoProjectFailure: { code: "project_not_found", message: "gone" } } : {});
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: makeChoiceRows() }));
        if (cmd === "projects") return list.promise;
        if (cmd === "starter_organization" && returning) {
          return Promise.resolve({ ...acceptedOrganization, workspaceId: "22222222-2222-4222-8222-222222222222" });
        }
        if (cmd === "project") reads.push((args as { projectId: string }).projectId);
        return base(cmd, args);
      });
      const finishCopy = () => act(async () => {
        if (mode === "failed") copied.reject(new Error("could not write"));
        else copied.resolve();
        await copied.promise.catch(() => {});
      });
      try {
        render(<App />);
        await user.click(await screen.findByRole("button", { name: "Open Alpha Project" }));
        await screen.findByRole("heading", { name: "Alpha Project" });
        const input = screen.getByLabelText("Beacon link");
        await user.type(input, link(N15_B));
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(linkStatusTexts()[0]).toMatch(/not evaluated projects/i);
        expect(reads).toEqual([N15_A]);
        await user.click(screen.getByRole("button", { name: "Copy Project link" }));
        expect(spy).toHaveBeenCalledExactlyOnceWith(link(N15_A));
        if (copyFirst) {
          await finishCopy();
          expect(linkStatusTexts()).toEqual(["Copied Project link."]);
        }
        if (mode === "another Workspace") {
          fireEvent.blur(window);
          await screen.findByRole("heading", { name: "Beacon is concealed" });
          returning = true;
          fireEvent.focus(window);
          await screen.findByRole("heading", { name: "Briefing" });
        }
        await act(async () => {
          const rows = await base("projects") as { id: string }[];
          list.resolve(absent ? rows.filter((row) => row.id !== N15_B) : rows);
          await list.promise;
        });
        if (mode === "another Workspace") {
          expect(linkStatusTexts()).toEqual(["Refused: this Beacon link belongs to another Workspace."]);
          expect(screen.queryByText("Copied Project link.")).toBeNull();
          expect(reads).toEqual([N15_A]);
          await act(async () => expectNoWcagViolations(document.body));
          return;
        }
        if (absent) {
          if (!copyFirst) await finishCopy();
          expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
          expect(reads).toEqual([N15_A]);
          expect(input).toHaveValue(link(N15_A));
          expect(linkStatusTexts()).toEqual(["Copied Project link."]);
          const reason = /earlier link.*No Project with that identity/i;
          expect(screen.getByText(reason)).toBeVisible();
          await user.clear(input);
          expect(screen.queryByText(reason)).toBeNull();
          await act(async () => expectNoWcagViolations(document.body));
          return;
        }
        if (refused) await screen.findByText("That Project is no longer available in this Workspace.");
        else await screen.findByRole("heading", { name: "Bravo Project" });
        if (!copyFirst) await finishCopy();
        expect(reads).toEqual([N15_A, N15_B]);
        expect(screen.getByRole("heading", { name: refused ? "Alpha Project" : "Bravo Project" })).toBeVisible();
        expect(input).toHaveValue(link(N15_A));
        expect(linkStatusTexts()).toEqual([
          refused ? "Copied Project link." : "Opened the named Project from the Beacon link.",
        ]);
        await act(async () => expectNoWcagViolations(document.body));
      } finally {
        spy.mockRestore();
      }
    },
    15000,
  );

  it.each(["copied", "unavailable", "replaced", "edited", "second-copy", "abandoned"] as const)(
    "link feedback belongs to the current request (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installBcn300Adapter();
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);

      const pending = createDeferred<void>();
      const copy = vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(pending.promise);
      try {
        const button = screen.getByRole("button", { name: "Copy Project link" });
        const field = screen.getByLabelText("Beacon link");
        await user.click(button);
        expect(copy).toHaveBeenCalledExactlyOnceWith(
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );

        if (mode === "replaced" || mode === "edited") {
          await user.clear(field);
          await user.type(field, "another link");
          if (mode === "replaced") {
            await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
            expect(linkStatusTexts()[0]).toContain("did not recognize");
          }
        } else if (mode === "second-copy") {
          copy.mockResolvedValueOnce();
          await user.click(button);
          expect(linkStatusTexts()).toEqual(["Copied Project link."]);
        } else if (mode === "abandoned") {
          await user.click(screen.getByRole("button", { name: "All Projects" }));
        }
        await act(async () => {
          if (mode === "unavailable" || mode === "second-copy" || mode === "replaced") {
            pending.reject(new Error("Clipboard unavailable"));
          } else {
            pending.resolve();
          }
          await pending.promise.catch(() => {});
        });
        if (mode === "copied" || mode === "second-copy") {
          expect(linkStatusTexts()).toEqual(["Copied Project link."]);
        } else if (mode === "unavailable") {
          expect(linkStatusTexts()[0]).toContain("could not copy");
        } else if (mode === "replaced") {
          expect(linkStatusTexts()[0]).toContain("did not recognize");
        } else {
          expect(linkStatusTexts()).toEqual([]);
        }
        if (mode === "edited" || mode === "replaced") expect(field).toHaveValue("another link");
        expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "project")).toHaveLength(1);
        await act(async () => expectNoWcagViolations(document.body));
      } finally {
        copy.mockRestore();
      }
    },
  );

  function makeValidPolicyHistory(projectId: string, workspaceId: string) {
    const policy = {
      projectId,
      workspaceId,
      revision: 1,
      charterRevision: 1,
      authoredBy: "operator",
      authoredAtMs: 125,
      appliesToCurrentCharter: true,
      teamLeadSelection: {
        requiredCapabilities: ["work.coordinate_mission"],
        availabilityRule: "current_team_eligibility",
        trackRecordRequirements: [{ evidenceKind: "receipt", minimumCount: 1 }],
        conflictRule: "require_no_declared_conflict",
        ambiguityRule: "require_operator_decision",
      },
    } as const;
    return [policy];
  }

  it.each([
    "present-success",
    "present-refusal",
    "absent-after-return",
    "different-workspace",
    "pending-workspace-lookup",
  ] as const)(
    "BCN-299 link lifecycle: delayed Projects list survives window return and resolves once (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const secondWorkspaceId = "22222222-2222-4222-8222-222222222222";
      const secondWorkspaceOrg = {
        ...acceptedOrganization,
        workspaceId: secondWorkspaceId,
      };
      const firstProjectsDeferred = createDeferred<unknown>();
      const secondProjectsDeferred = createDeferred<unknown>();
      const returnOrgDeferred = createDeferred<unknown>();

      let orgCalls = 0;
      let projectsCalls = 0;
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

      const alphaSummary = {
        id: N15_A,
        name: "Alpha Project",
        charterRevision: 1,
        autonomyProfile: "supervised",
        createdAtMs: 123,
      };
      const bravoSummary = {
        id: N15_B,
        name: "Bravo Project",
        charterRevision: 1,
        autonomyProfile: "supervised",
        createdAtMs: 123,
      };

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "starter_organization") {
          orgCalls += 1;
          if (orgCalls === 1) return Promise.resolve(acceptedOrganization);
          if (mode === "different-workspace") return Promise.resolve(secondWorkspaceOrg);
          if (mode === "pending-workspace-lookup") return returnOrgDeferred.promise;
          return Promise.resolve(acceptedOrganization);
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) return firstProjectsDeferred.promise;
          return secondProjectsDeferred.promise;
        }
        if (cmd in sixReads) {
          sixReads[cmd as keyof typeof sixReads].push(String(id ?? ""));
        }
        if (cmd === "project" && id === N15_A && mode === "present-refusal") {
          return Promise.reject({ code: "project_not_found", message: "no longer available" });
        }
        if (cmd === "project_policy" && id) {
          return Promise.resolve(makeValidPolicyHistory(id, acceptedOrganization.workspaceId)[0]);
        }
        if (cmd === "project_policy_history" && id) {
          return Promise.resolve(makeValidPolicyHistory(id, acceptedOrganization.workspaceId));
        }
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
      await screen.findByRole("heading", { name: "Briefing" });

      // Submit Alpha Project link while Projects list has not loaded yet.
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
      expect(linkStatusTexts()).toEqual([
        "Beacon has not evaluated projects yet. The saved link will open after it loads.",
      ]);
      expect(projectsCalls).toBe(1);
      expect(sixReads.project).toEqual([]);

      // Leave the window before the Projects list arrives.
      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
      expect(sixReads.project).toEqual([]);

      // Return to the window.
      fireEvent.focus(window);

      if (mode === "pending-workspace-lookup") {
        expect(await screen.findByText("Loading Briefing")).toBeVisible();
        expect(projectsCalls).toBe(1);
        expect(sixReads.project).toEqual([]);
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated workspace yet. The saved link will open after it loads.",
        ]);

        // Pre-blur Projects list arriving while Workspace lookup is pending must never open Alpha.
        await act(async () => {
          firstProjectsDeferred.resolve([alphaSummary, bravoSummary]);
          await firstProjectsDeferred.promise;
        });
        expect(projectsCalls).toBe(1);
        expect(sixReads.project).toEqual([]);
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();

        // Now confirm a different Workspace.
        await act(async () => {
          returnOrgDeferred.resolve(secondWorkspaceOrg);
          await returnOrgDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(screen.getByRole("button", { name: "Briefing", current: "page" })).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Refused: this Beacon link belongs to another Workspace.",
        ]);
        expect(projectsCalls).toBe(1);
        expect(sixReads.project).toEqual([]);
        expect(writes).toEqual([]);
        expect(preflights).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "different-workspace") {
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(screen.getByRole("button", { name: "Briefing", current: "page" })).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Refused: this Beacon link belongs to another Workspace.",
        ]);
        expect(projectsCalls).toBe(1);
        expect(sixReads.project).toEqual([]);

        // Late pre-blur Projects list must not reopen Alpha in the new Workspace.
        await act(async () => {
          firstProjectsDeferred.resolve([alphaSummary, bravoSummary]);
          await firstProjectsDeferred.promise;
        });
        expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(sixReads.project).toEqual([]);
        expect(writes).toEqual([]);
        expect(preflights).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Returning to the same Workspace: link resumes waiting on the fresh Projects list.
      await waitFor(() => expect(projectsCalls).toBe(2));
      expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
      expect(linkStatusTexts()).toEqual([
        "Beacon has not evaluated projects yet. The saved link will open after it loads.",
      ]);
      // Zero Project opens before the current roster resolves.
      expect(sixReads.project).toEqual([]);

      // Late pre-blur Projects list must be ignored; still zero Project opens.
      await act(async () => {
        firstProjectsDeferred.resolve([alphaSummary, bravoSummary]);
        await firstProjectsDeferred.promise;
      });
      expect(sixReads.project).toEqual([]);

      // Resolve the current Projects list after return.
      await act(async () => {
        secondProjectsDeferred.resolve(
          mode === "absent-after-return" ? [bravoSummary] : [alphaSummary, bravoSummary],
        );
        await secondProjectsDeferred.promise;
      });

      if (mode === "present-success") {
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.getByText(new RegExp(N15_A_COMMAND))).toBeVisible();
        expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(sixReads.project).toEqual([N15_A]);
        expect(sixReads.project_charter_history).toEqual([N15_A]);
        expect(sixReads.project_policy).toEqual([N15_A]);
        expect(sixReads.project_policy_history).toEqual([N15_A]);
        expect(sixReads.current_project_repository).toEqual([N15_A]);
        expect(sixReads.project_repository_history).toEqual([N15_A]);
        await waitFor(() => {
          expect(teamsReads).toEqual([N15_A]);
          expect(missionsReads).toEqual([N15_A]);
        });
      } else if (mode === "present-refusal") {
        expect(
          await screen.findByText("Beacon could not open the Project named by that link."),
        ).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Beacon could not open the Project named by that link.",
        ]);
        expect(screen.getByRole("alert")).toHaveTextContent(
          "That Project is no longer available in this Workspace.",
        );
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
        expect(sixReads.project).toEqual([N15_A]);
        expect(teamsReads).toEqual([]);
        expect(missionsReads).toEqual([]);
      } else {
        expect(
          await screen.findByText("No Project with that identity exists in this Workspace."),
        ).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "No Project with that identity exists in this Workspace.",
        ]);
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(screen.getByRole("button", { name: /Bravo Project/i })).toBeVisible();
        expect(sixReads.project).toEqual([]);
        expect(teamsReads).toEqual([]);
        expect(missionsReads).toEqual([]);
      }

      expect(writes).toEqual([]);
      expect(preflights).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "rail-briefing-resolved",
    "rail-briefing-unavailable",
    "rail-projects-resolved",
    "rail-projects-unavailable",
    "blur-stay-briefing-resolved",
    "blur-stay-briefing-unavailable",
    "blur-choose-bravo-resolved",
    "blur-choose-bravo-unavailable",
  ] as const)(
    "BCN-299 link lifecycle: cancelled in-flight Project link clears opening status and ignores late reply (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const alphaDeferred = createDeferred<unknown>();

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
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: rows.slice() }));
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
      await screen.findByRole("heading", { name: "Briefing" });
      // Preload projects roster so Alpha Project link starts immediately.
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });
      await user.click(screen.getByRole("button", { name: "Briefing" }));
      await screen.findByRole("heading", { name: "Briefing" });

      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      await waitFor(() => expect(sixReads.project).toEqual([N15_A]));
      expect(linkStatusTexts()).toEqual(["Opening Project."]);

      let focusedControl: HTMLElement | null = null;
      if (mode.startsWith("rail-briefing-")) {
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        focusedControl = screen.getByRole("button", { name: "Refresh Receipts" });
        focusedControl.focus();
      } else if (mode.startsWith("rail-projects-")) {
        await user.click(screen.getByRole("button", { name: "Projects" }));
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeEnabled();
        focusedControl = screen.getByRole("button", { name: "Create Project" });
        focusedControl.focus();
      } else {
        fireEvent.blur(window);
        expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
        await screen.findByRole("heading", { name: "Briefing" });
        await screen.findByRole("button", { name: "Open Bravo Project" });
        // Already-started Alpha must never replay on return.
        expect(sixReads.project).toEqual([N15_A]);

        if (mode.startsWith("blur-choose-bravo-")) {
          await user.click(screen.getByRole("button", { name: "Open Bravo Project" }));
          expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
          expect(screen.getByText(new RegExp(N15_B_COMMAND))).toBeVisible();
          await waitFor(() => {
            expect(teamsReads).toEqual([N15_B]);
            expect(missionsReads).toEqual([N15_B]);
          });
          focusedControl = screen.getByRole("button", { name: "Copy Project link" });
          focusedControl.focus();
        } else {
          focusedControl = screen.getByRole("button", { name: "Refresh Receipts" });
          focusedControl.focus();
        }
      }

      // Opening status text owned by the cancelled link must already be cleared.
      expect(linkStatusTexts()).toEqual([]);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(focusedControl).toHaveFocus();

      // Now settle the old in-flight Alpha link.
      await act(async () => {
        if (mode.endsWith("-unavailable")) {
          alphaDeferred.reject({ code: "project_not_found", message: "no longer available" });
        } else {
          alphaDeferred.resolve(n15Project(N15_A, "Alpha Project"));
        }
        await alphaDeferred.promise.catch(() => {});
      });

      // Verify focus, status paragraph, alerts, page, and call counts right after late reply.
      expect(focusedControl).toHaveFocus();
      expect(linkStatusTexts()).toEqual([]);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();

      // Trigger an unrelated re-render to ensure no stale status or replay reappears.
      await user.click(screen.getByRole("button", { name: "Use dark theme" }));
      expect(linkStatusTexts()).toEqual([]);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();

      if (mode.startsWith("blur-choose-bravo-")) {
        expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
        expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(sixReads.project).toEqual([N15_A, N15_B]);
        expect(sixReads.project_charter_history).toEqual([N15_A, N15_B]);
        expect(sixReads.project_policy).toEqual([N15_A, N15_B]);
        expect(sixReads.project_policy_history).toEqual([N15_A, N15_B]);
        expect(sixReads.current_project_repository).toEqual([N15_A, N15_B]);
        expect(sixReads.project_repository_history).toEqual([N15_A, N15_B]);
        expect(teamsReads).toEqual([N15_B]);
        expect(missionsReads).toEqual([N15_B]);
      } else if (mode.startsWith("rail-projects-")) {
        expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
        expect(screen.getByRole("button", { name: /Alpha Project/i })).toBeEnabled();
        expect(sixReads.project).toEqual([N15_A]);
        expect(teamsReads).toEqual([]);
        expect(missionsReads).toEqual([]);
      } else {
        expect(screen.getByRole("button", { name: "Briefing", current: "page" })).toBeVisible();
        expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(sixReads.project).toEqual([N15_A]);
        expect(teamsReads).toEqual([]);
        expect(missionsReads).toEqual([]);
      }

      expect(writes).toEqual([]);
      expect(preflights).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  const alphaLinkMissionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const alphaLinkMission = {
    id: alphaLinkMissionId,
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

  function installLinkedMissions(onRead?: () => Promise<unknown> | undefined) {
    const team = b12Team(N15_A, "Alpha Team");
    const saved = {
      ...alphaLinkMission,
      teamId: team.id,
      members: team.members.map((member) => ({
        residentId: member.residentId,
        admissionConfigurationId: member.currentConfigurationId,
      })),
    };
    const earlier = { ...saved, id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", admittedAtMs: 125 };
    const name = `${saved.desiredOutcome}, Mission ${saved.id}`;
    installN16ProjectAdapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "teams") return Promise.resolve([team]);
      if (cmd === "missions") return onRead?.() ?? Promise.resolve([earlier, saved]);
      if (cmd === "mission_publications") return Promise.resolve([]);
      if (cmd === "get_mission_completion") return Promise.resolve(null);
      if (cmd === "list_mission_outcome_candidates") {
        return Promise.resolve({ candidates: [], nextAfterManifestDigest: null });
      }
      if (cmd === "get_mission_classification") {
        return Promise.resolve({ ...args, observedAtEventSeq: "128", publishedPolicy: null, latest: null });
      }
      return base(cmd, args);
    });
    return { earlier, saved, name };
  }

  it("lands directly on the linked Mission, including an explicit repeat, without following a refusal", async () => {
    const user = userEvent.setup();
    const { name, saved, earlier } = installLinkedMissions();
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    const field = screen.getByLabelText("Beacon link");
    const open = screen.getByRole("button", { name: "Open Beacon link" });
    const link = (id: string) => `beacon:/${saved.workspaceId}/project/${saved.projectId}/mission/${id}`;
    await user.click(field);
    await user.paste(link(saved.id));
    await user.keyboard("{Enter}");
    await screen.findByText("Opened the named Mission from the Beacon link.");
    const target = screen.getByRole("article", { name });
    expect(target).toHaveFocus();
    expect(target).toHaveAttribute("aria-current", "true");

    const reveal = vi.fn();
    target.scrollIntoView = reveal;
    await user.click(open);
    expect(target).toHaveFocus();
    expect(reveal).toHaveBeenCalledExactlyOnceWith({ block: "start" });
    // jsdom has no layout. Tabster treats a zero-sized body and null offset parents as hidden.
    // Supply geometry for this one traversal only. This checks tab order, not painted visibility.
    const body = vi.spyOn(document.body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1280, 800));
    const parent = vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) {
      return this.parentElement;
    });
    try {
      await user.tab();
      expect(within(target).getByRole("button", { name: "Copy Mission link" })).toHaveFocus();
    } finally {
      parent.mockRestore();
      body.mockRestore();
    }

    await user.clear(field);
    await user.paste(link("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"));
    await user.click(open);
    expect(linkStatusTexts()).toEqual(["No Mission with that identity exists in this Workspace."]);
    expect(open).toHaveFocus();
    expect(reveal).toHaveBeenCalledTimes(1);

    await user.clear(field);
    await user.paste(link(earlier.id));
    await user.click(open);
    expect(screen.getByRole("article", { current: true })).toHaveFocus();
    expect(document.activeElement).toHaveAttribute("id", `mission-${earlier.id}`);
    expect(reveal).toHaveBeenCalledTimes(1);
    await act(async () => expectNoWcag22Violations(document.body));
  });

  it("does not move focus into a late Mission when the Operator edited the link while waiting", async () => {
    const user = userEvent.setup();
    const read = createDeferred<unknown>();
    const { name, saved, earlier } = installLinkedMissions(() => read.promise);
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    const field = screen.getByLabelText("Beacon link");
    await user.click(field);
    await user.paste(`beacon:/${saved.workspaceId}/project/${saved.projectId}/mission/${saved.id}`);
    await user.keyboard("{Enter}");
    expect(linkStatusTexts()[0]).toMatch(/not evaluated missions/i);
    await user.clear(field);
    await user.type(field, "new address");
    await act(async () => { read.resolve([earlier, saved]); await read.promise; });
    expect(screen.getByRole("article", { name })).toHaveAttribute("aria-current", "true");
    expect(field).toHaveFocus();
    expect(field).toHaveValue("new address");
    await act(async () => expectNoWcag22Violations(document.body));
  });

  it("retires a delayed jump when focus leaves and returns, then honors a fresh opening", async () => {
    const user = userEvent.setup();
    const read = createDeferred<unknown>();
    const { name, saved, earlier } = installLinkedMissions(() => read.promise);
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    const field = screen.getByLabelText("Beacon link");
    const open = screen.getByRole("button", { name: "Open Beacon link" });
    await user.click(field);
    await user.paste(`beacon:/${saved.workspaceId}/project/${saved.projectId}/mission/${saved.id}`);
    await user.keyboard("{Enter}");
    expect(linkStatusTexts()[0]).toMatch(/not evaluated missions/i);
    open.focus();
    expect(open).toHaveFocus();
    field.focus();
    expect(field).toHaveFocus();
    await act(async () => { read.resolve([earlier, saved]); await read.promise; });
    const destination = screen.getByRole("article", { name });
    expect(destination).toHaveAttribute("aria-current", "true");
    expect(field).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(destination).toHaveFocus();
    await act(async () => expectNoWcag22Violations(document.body));
  });

  it("opens only the linked Mission beside the editable Charter draft", async () => {
    const user = userEvent.setup();
    const { saved, name } = installLinkedMissions();
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    const card = await screen.findByRole("article", { name });
    await user.click(within(card).getByRole("button", { name: "Copy Mission link" }));
    await user.click(screen.getByRole("button", { name: "Revise Charter" }));
    const purpose = screen.getByLabelText("Purpose");
    await user.clear(purpose);
    await user.type(purpose, "New purpose");
    expect(screen.queryByRole("article")).toBeNull();

    const beforeLink = invokeMock.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    expect(linkStatusTexts()).toEqual(["Opened the named Mission from the Beacon link."]);
    const destination = screen.getByRole("article");
    expect(destination).toBeVisible();
    expect(destination).toHaveFocus();
    expect(destination).toHaveAccessibleName(name);
    expect(destination).toHaveAttribute("aria-current", "true");
    expect(within(destination).getByText(saved.desiredOutcome)).toBeVisible();
    expect(within(destination).getByText(saved.id, { exact: false })).toBeVisible();
    expect(within(destination).queryByRole("button")).toBeNull();
    expect(screen.getByRole("form", { name: "Revise Project Charter" })).not.toContainElement(destination);
    expect(screen.getByLabelText("Purpose")).toBe(purpose);
    await user.type(purpose, " revised");
    expect(purpose).toHaveValue("New purpose revised");
    await act(async () => expectNoWcag22Violations(document.body));
    const ambient = ["session_status", "platform_session_monitor_status", "record_operator_activity"];
    expect(invokeMock.mock.calls.slice(beforeLink).filter(([cmd]) => !ambient.includes(cmd))).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    const restored = screen.getByRole("article", { current: true });
    expect(restored).toBe(screen.getByRole("article", { name }));
    expect(within(restored).getByRole("button", { name: "Copy Mission link" })).toBeEnabled();
    expect(invokeMock.mock.calls.filter(([cmd]) =>
      cmd === "revise_project_charter" || cmd === "admit_mission")).toEqual([]);
  });

  it("keeps the Charter draft through retry and resolves only the latest Mission link", async () => {
    const user = userEvent.setup();
    const first = createDeferred<unknown>();
    const retry = createDeferred<unknown>();
    let reads = 0;
    const { earlier, saved } = installLinkedMissions(() =>
      ++reads === 1 ? first.promise : retry.promise);
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Revise Charter" }));
    const purpose = screen.getByLabelText("Purpose");
    await user.clear(purpose);
    await user.type(purpose, "My draft");
    const openLink = async (suffix: string) => {
      await user.clear(screen.getByLabelText("Beacon link"));
      await user.paste(`beacon:/${saved.workspaceId}/project/${saved.projectId}${suffix}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    };
    await openLink(`/mission/${saved.id}`);
    expect(linkStatusTexts()[0]).toMatch(/not evaluated missions/i);
    await act(async () => {
      first.reject({ code: "mission_unavailable", message: "controlled refusal" });
      await first.promise.catch(() => {});
    });
    expect(screen.queryByText("Beacon could not verify Mission state.")).toBeVisible();
    expect(screen.queryByRole("article")).toBeNull();
    const retryButton = screen.getByRole("button", { name: "Retry Teams and Missions" });
    await act(async () => expectNoWcag22Violations(document.body));
    await user.click(retryButton);
    expect(retryButton).not.toBeInTheDocument();
    await openLink(`/mission/${earlier.id}`);
    expect(linkStatusTexts()[0]).toMatch(/not evaluated missions/i);
    await user.type(purpose, " after retry");
    await act(async () => {
      retry.resolve([earlier, saved]);
      await retry.promise;
    });
    expect(linkStatusTexts()).toEqual(["Opened the named Mission from the Beacon link."]);
    const destination = screen.getByRole("article");
    expect(destination).toHaveAccessibleName(`${earlier.desiredOutcome}, Mission ${earlier.id}`);
    expect(destination).toHaveAttribute("aria-current", "true");
    expect(destination).not.toHaveTextContent(saved.id);
    expect(screen.getByLabelText("Purpose")).toBe(purpose);
    expect(purpose).toHaveFocus();
    expect(purpose).toHaveValue("My draft after retry");
    await openLink("");
    expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
    expect(screen.queryByRole("article")).toBeNull();
    await openLink("/mission/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
    expect(linkStatusTexts()).toEqual(["No Mission with that identity exists in this Workspace."]);
    expect(screen.queryByRole("article")).toBeNull();
    expect(purpose).toHaveValue("My draft after retry");
    expect(reads).toBe(2);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "teams")).toHaveLength(2);
    expect(invokeMock.mock.calls.filter(([cmd]) =>
      cmd === "revise_project_charter" || cmd === "admit_mission")).toEqual([]);
  });

  it("opens the saved Mission from Briefing alongside the retained Mission draft", async () => {
    const user = userEvent.setup();
    const refresh = createDeferred<unknown>();
    let reads = 0;
    const { name } = installLinkedMissions(() => ++reads === 2 ? refresh.promise : undefined);

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    const card = await screen.findByRole("article", { name });
    await user.click(within(card).getByRole("button", { name: "Copy Mission link" }));
    const admit = () => screen.getByRole("button", { name: "Admit Mission" });
    await user.click(admit());
    await user.click(screen.getByRole("radio", { name: /Alpha Team/ }));
    await user.type(screen.getByLabelText("Desired outcome"), "Unsaved outcome");
    await user.type(screen.getByLabelText("Success conditions"), "Unsaved condition");
    await user.type(screen.getByLabelText("Mission constraints"), "Local only");
    await user.type(screen.getByLabelText("Mission prohibitions"), "No publication");
    expect(admit()).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    // The admitted Mission is already known. The returning Team's eligibility is not.
    const expectDestination = () => {
      expect(linkStatusTexts()).toEqual(["Opened the named Mission from the Beacon link."]);
      const destination = screen.queryByRole("article", { name });
      expect(destination).toBeVisible();
      expect(screen.getByRole("article", { current: true })).toBe(destination);
    };
    expect(reads).toBe(2);
    expectDestination();
    expect(screen.getByText("Checking Team eligibility for Mission admission.")).toBeVisible();
    expect(admit()).toBeDisabled();
    expect(screen.getByLabelText("Desired outcome")).toHaveValue("Unsaved outcome");
    await act(async () => {
      refresh.reject({ code: "mission_unavailable", message: "controlled refusal" });
      await refresh.promise.catch(() => {});
    });
    expectDestination();
    expect(screen.getByText("Beacon could not verify Mission state.")).toBeVisible();
    expect(admit()).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Retry Teams and Missions" }));
    expect(reads).toBe(3);
    expectDestination();
    expect(screen.queryByText("Beacon could not verify Mission state.")).toBeNull();
    expect(screen.getByRole("radio", { name: /Alpha Team/ })).toBeChecked();
    const draft = within(screen.getByRole("form", { name: "Admit Mission" }));
    expect(draft.getByLabelText("Desired outcome")).toHaveValue("Unsaved outcome");
    expect(draft.getByLabelText("Success conditions")).toHaveValue("Unsaved condition");
    expect(draft.getByLabelText("Mission constraints")).toHaveValue("Local only");
    expect(draft.getByLabelText("Mission prohibitions")).toHaveValue("No publication");
    expect(admit()).toBeEnabled();
    expect(invokeMock.mock.calls.filter(([cmd]) => [
      "admit_mission", "classify_mission_impact", "record_mission_completion", "preflight_project_checks",
    ].includes(cmd))).toEqual([]);
    await act(async () => expectNoWcag22Violations(document.body));
  });

  it.each([
    "copied first",
    "Mission found first",
    "copy failed first",
    "Mission missing first",
  ] as const)("preserves later clipboard feedback while staying on Alpha (%s)", async (order) => {
    const user = userEvent.setup();
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    const missions = createDeferred<unknown>();
    const copied = createDeferred<void>();
    const empty = order === "copy failed first" || order === "Mission missing first";
    const spy = vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(copied.promise);
    const projectLink = `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`;
    invokeMock.mockImplementation((cmd, args) =>
      cmd === "missions" ? missions.promise : base(cmd, args),
    );
    const settleMission = () =>
      act(async () => {
        missions.resolve(empty ? [] : [alphaLinkMission]);
        await missions.promise;
      });
    const settleCopy = () =>
      act(async () => {
        if (empty) copied.reject(new Error("clipboard unavailable"));
        else copied.resolve();
        await copied.promise.catch(() => {});
      });

    try {
      render(<App />);
      await screen.findByText("No Receipts yet.");
      const field = screen.getByLabelText("Beacon link");
      await user.type(field, `${projectLink}/mission/${alphaLinkMission.id}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      await screen.findByRole("heading", { name: "Alpha Project" });
      expect(linkStatusTexts()[0]).toMatch(/missions/i);
      await user.click(screen.getByRole("button", { name: "Copy Project link" }));
      expect(spy).toHaveBeenCalledExactlyOnceWith(projectLink);
      if (order.startsWith("Mission")) {
        await settleMission();
        await settleCopy();
      } else {
        await settleCopy();
        await settleMission();
      }

      if (empty) {
        expect(screen.getByText("No Missions have been admitted for this Project.")).toBeVisible();
        expect(screen.getByText(/earlier link.*No Mission with that identity/i)).toBeVisible();
      } else {
        expect(screen.getByRole("article", { name: /Deliver Alpha Mission outcome/ })).toHaveAttribute("aria-current", "true");
        expect(screen.queryByText(/earlier link/i)).toBeNull();
      }
      expect(field).toHaveValue(projectLink);
      expect(linkStatusTexts()).toEqual([empty
        ? "Beacon could not copy the link. You can copy it from the link field."
        : "Copied Project link."]);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "project")).toHaveLength(1);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "missions")).toHaveLength(1);
      await act(async () => expectNoWcagViolations(document.body));
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    "missions-direct-close",
    "missions-direct-create",
    "missions-copy-then-direct-close",
    "missions-copy-then-direct-create",
    "projects-direct-create",
  ] as const)(
    "BCN-299 link lifecycle: direct All Projects and Create Project cancel waiting links without rail click (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaMission = alphaLinkMission;
      const missionId = alphaMission.id;
      const projectsDeferred = createDeferred<unknown>();
      const alphaMissionsDeferred = createDeferred<unknown>();
      const projectReads: string[] = [];
      const writes: string[] = [];
      const preflights: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "projects" && mode === "projects-direct-create") {
          return projectsDeferred.promise;
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
        }
        if (cmd === "missions" && id === N15_A && mode.startsWith("missions-")) {
          return alphaMissionsDeferred.promise;
        }
        if (
          cmd === "create_project" ||
          cmd === "revise_project_charter" ||
          cmd === "bind_project_repository"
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

      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window.navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });

      if (mode === "projects-direct-create") {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
        expect(projectReads).toEqual([]);

        // Directly enter Create Project without touching the navigation rail.
        const createButton = await screen.findByRole("button", { name: "Create Project" });
        expect(createButton).toBeEnabled();
        await user.click(createButton);
        expect(await screen.findByLabelText("Project name")).toBeVisible();
        expect(linkStatusTexts()).toEqual([]);

        // Late Projects list arrives: Create Project form stays open, zero Project opens, no stale promise.
        await act(async () => {
          projectsDeferred.resolve([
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
          ]);
          await projectsDeferred.promise;
        });

        await user.click(screen.getByRole("button", { name: "Use dark theme" }));
        expect(screen.getByLabelText("Project name")).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(linkStatusTexts()).toEqual([]);
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(projectReads).toEqual([]);
        expect(writes).toEqual([]);
        expect(preflights).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Open Alpha via Mission link so Alpha is selected and waiting for its Mission list.
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}/mission/${missionId}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(linkStatusTexts()).toEqual([
        "Beacon has not evaluated missions yet. The saved link will open after it loads.",
      ]);

      if (mode.includes("-copy-")) {
        const copyButton = screen.getByRole("button", { name: "Copy Project link" });
        expect(copyButton).toBeEnabled();
        await user.click(copyButton);
        expect(linkStatusTexts()).toEqual(["Copied Project link."]);
      }

      // Directly activate All Projects or Create Project without touching the navigation rail.
      if (mode.endsWith("-close")) {
        const allProjectsButton = screen.getByRole("button", { name: "All Projects" });
        expect(allProjectsButton).toBeEnabled();
        await user.click(allProjectsButton);
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
      } else {
        const createButton = screen.getByRole("button", { name: "Create Project" });
        expect(createButton).toBeEnabled();
        await user.click(createButton);
        expect(await screen.findByLabelText("Project name")).toBeVisible();
      }

      // Status text belonging to the cancelled Mission link is removed; Copy message is preserved.
      expect(linkStatusTexts()).toEqual(mode.includes("-copy-") ? ["Copied Project link."] : []);

      // Now the old Mission list resolves late.
      await act(async () => {
        alphaMissionsDeferred.resolve([alphaMission]);
        await alphaMissionsDeferred.promise;
      });

      // Trigger an unrelated render to confirm no stale promise or reopen returns.
      await user.click(screen.getByRole("button", { name: "Use dark theme" }));

      expect(screen.getByRole("button", { name: "Projects", current: "page" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(screen.queryByText(alphaMission.desiredOutcome)).toBeNull();
      expect(linkStatusTexts()).toEqual(mode.includes("-copy-") ? ["Copied Project link."] : []);
      expect(screen.queryAllByRole("alert")).toEqual([]);
      if (mode.endsWith("-close")) {
        expect(screen.getByRole("button", { name: /Alpha Project/i })).toBeEnabled();
      } else {
        expect(screen.getByLabelText("Project name")).toBeVisible();
      }
      expect(projectReads).toEqual([N15_A]);
      expect(writes).toEqual([]);
      expect(preflights).toEqual([]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "waiting-projects-replaced-by-bravo-success",
    "waiting-projects-replaced-by-bravo-refusal",
    "in-flight-alpha-replaced-by-bravo-refusal-late-success",
    "in-flight-alpha-replaced-by-bravo-refusal-late-failure",
    "waiting-projects-superseded-by-receipt-bravo",
  ] as const)(
    "BCN-299 link lifecycle: replacing a waiting or in-flight link preserves Bravo status (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const projectsDeferred = createDeferred<unknown>();
      const alphaDeferred = createDeferred<unknown>();
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: rows.slice() }));
        if (cmd === "projects" && mode.startsWith("waiting-projects-")) {
          return projectsDeferred.promise;
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (id === N15_A && mode.startsWith("in-flight-alpha-")) return alphaDeferred.promise;
          if (id === N15_B && mode.includes("bravo-refusal")) {
            return Promise.reject({ code: "project_not_found", message: "bravo unavailable" });
          }
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });

      if (mode.startsWith("in-flight-alpha-")) {
        await user.click(screen.getByRole("button", { name: "Projects" }));
        await screen.findByRole("button", { name: /Alpha Project/i });
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await screen.findByRole("heading", { name: "Briefing" });
      }

      const linkInput = screen.getByLabelText("Beacon link");
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      if (mode === "waiting-projects-superseded-by-receipt-bravo") {
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
        // Return to Briefing via rail, then open Bravo from Receipt.
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        expect(linkStatusTexts()).toEqual([]);
        await user.click(await screen.findByRole("button", { name: "Open Bravo Project" }));
        expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();

        await act(async () => {
          projectsDeferred.resolve([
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
          ]);
          await projectsDeferred.promise;
        });

        expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(linkStatusTexts()).toEqual([]);
        expect(projectReads).toEqual([N15_B]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Replace Alpha link with Bravo link.
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      if (mode.startsWith("waiting-projects-")) {
        await act(async () => {
          projectsDeferred.resolve([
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
          ]);
          await projectsDeferred.promise;
        });

        if (mode === "waiting-projects-replaced-by-bravo-success") {
          expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
          expect(screen.queryAllByRole("alert")).toEqual([]);
        } else {
          expect(
            await screen.findByText("Beacon could not open the Project named by that link."),
          ).toBeVisible();
          expect(linkStatusTexts()).toEqual([
            "Beacon could not open the Project named by that link.",
          ]);
          expect(screen.getByRole("alert")).toHaveTextContent(
            "That Project is no longer available in this Workspace.",
          );
          expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        }
        expect(projectReads).toEqual([N15_B]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // In-flight Alpha replaced by refused Bravo: Bravo's refusal stays after late Alpha reply.
      expect(
        await screen.findByText("Beacon could not open the Project named by that link."),
      ).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "That Project is no longer available in this Workspace.",
      );

      await act(async () => {
        if (mode.endsWith("-late-failure")) {
          alphaDeferred.reject(new Error("late alpha network failure"));
        } else {
          alphaDeferred.resolve(n15Project(N15_A, "Alpha Project"));
        }
        await alphaDeferred.promise.catch(() => {});
      });

      expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
      expect(linkStatusTexts()).toEqual([
        "Beacon could not open the Project named by that link.",
      ]);
      expect(screen.getByRole("alert")).toHaveTextContent(
        "That Project is no longer available in this Workspace.",
      );
      expect(projectReads).toEqual([N15_A, N15_B]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["delayed-setup", "delayed-unlock-keyboard"] as const)(
    "BCN-299 link lifecycle: delayed setup and unlock survive blur/refocus and open Alpha once (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const alpha = n15Project(N15_A, "Alpha Project");
      const sixReads = {
        project: [] as string[],
        project_charter_history: [] as string[],
        project_policy: [] as string[],
        project_policy_history: [] as string[],
        current_project_repository: [] as string[],
        project_repository_history: [] as string[],
      };

      let currentPhase: Phase = mode === "delayed-setup" ? "operator_setup_required" : "locked";
      mockInitialState(currentPhase);
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "session_status") return Promise.resolve(status(currentPhase));
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "begin_password_setup") {
          return Promise.resolve({ recoveryKey: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567" });
        }
        if (cmd === "complete_operator_setup" || cmd === "authenticate_password") {
          currentPhase = "unlocked";
          return Promise.resolve(status("unlocked"));
        }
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
        if (cmd in sixReads) {
          sixReads[cmd as keyof typeof sixReads].push(String(id ?? ""));
        }
        if (cmd === "project") return Promise.resolve(alpha);
        if (cmd === "project_charter_history") return Promise.resolve([alpha.charter]);
        if (cmd === "project_policy") {
          return Promise.resolve(makeValidPolicyHistory(N15_A, acceptedOrganization.workspaceId)[0]);
        }
        if (cmd === "project_policy_history") {
          return Promise.resolve(makeValidPolicyHistory(N15_A, acceptedOrganization.workspaceId));
        }
        if (cmd === "current_project_repository") {
          return Promise.resolve(n15Repository(N15_A, N15_A_COMMAND));
        }
        if (cmd === "project_repository_history") {
          return Promise.resolve([n15Repository(N15_A, N15_A_COMMAND)]);
        }
        if (cmd === "teams" || cmd === "missions") return Promise.resolve([]);
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      if (mode === "delayed-setup") {
        await screen.findByRole("heading", { name: "Set up your operator account" });
      } else {
        await screen.findByRole("heading", { name: "Welcome back" });
      }

      const linkInput = screen.getByLabelText("Beacon link");
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`);
      if (mode === "delayed-unlock-keyboard") {
        await user.tab();
        expect(screen.getByRole("button", { name: "Open Beacon link" })).toHaveFocus();
        await user.keyboard("{Enter}");
      } else {
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      }

      expect(linkStatusTexts()).toEqual([
        mode === "delayed-setup"
          ? "Finish setup to open the saved Beacon link."
          : "Unlock Beacon to open the saved Beacon link.",
      ]);

      // Leave and return while waiting on setup/unlock.
      fireEvent.blur(window);
      fireEvent.focus(window);

      if (mode === "delayed-setup") {
        await screen.findByRole("heading", { name: "Set up your operator account" });
        await user.type(screen.getByLabelText("Password"), "a long local passphrase");
        await user.type(screen.getByLabelText("Confirm password"), "a long local passphrase");
        await user.click(screen.getByRole("button", { name: "Create recovery key" }));
        await user.click(screen.getByRole("checkbox", { name: /saved this Recovery Key offline/i }));
        await user.click(screen.getByRole("button", { name: "Finish setup" }));
      } else {
        await screen.findByRole("heading", { name: "Welcome back" });
        await user.type(screen.getByLabelText("Password"), "a long local passphrase");
        await user.keyboard("{Enter}");
      }

      expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
      expect(sixReads.project).toEqual([N15_A]);
      expect(sixReads.project_charter_history).toEqual([N15_A]);
      expect(sixReads.project_policy).toEqual([N15_A]);
      expect(sixReads.project_policy_history).toEqual([N15_A]);
      expect(sixReads.current_project_repository).toEqual([N15_A]);
      expect(sixReads.project_repository_history).toEqual([N15_A]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );
});
