import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  monitorStatus,
  acceptedOrganization,
  recentPage,
  encryptionReport,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
  n15Repository,
  bcn300Policy,
  n15Charter,
  alphaCharterRev2,
  openAlphaFromBriefing,
  N15_A,
  N15_B,
  installN16ProjectAdapter,
  createDeferred,
  makeChoiceRows,
  linkLifecycleSampleAvailable,
  linkStatusTexts,
  RECOVERY_GAMMA,
  RECOVERY_DELTA,
  RECOVERY_ABSENT,
  RECOVERY_WS2,
  RECOVERY_MISSION,
  makeProjectSummary,
  makeWorkspaceProject,
  fillAndSubmitProjectComposer,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  it.each(["first", "revision", "stale", "skipped revision", "other Charter"] as const)(
    "settles an uncertain Policy only after a matching retry (%s)",
    async (outcome) => {
      const user = userEvent.setup();
      const previous = outcome === "revision" ? bcn300Policy(N15_A) : null;
      const prior = previous?.revision ?? null;
      const next = (prior ?? 0) + 1;
      const retry = createDeferred<unknown>();
      const writes: unknown[] = [];
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        if (command === "project_policy") return Promise.resolve(previous);
        if (command === "project_policy_history") return Promise.resolve(previous ? [previous] : []);
        if (command === "publish_project_policy") {
          writes.push(args);
          if (writes.length === 1) return Promise.reject({ code: "local_request_failed" });
          return retry.promise;
        }
        return base(command, args);
      });
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      const open = previous ? "Revise Team Lead Policy" : "Publish Team Lead Policy";
      await user.click(await screen.findByRole("button", { name: open }));
      if (previous) await user.click(screen.getByRole("checkbox", { name: "Evaluations" }));
      const publish = screen.getByRole("button", { name: `Publish Policy revision ${next}` });
      const warning = /could not confirm whether the Policy was published/;
      await user.click(publish);
      expect(await screen.findByRole("alert")).toHaveTextContent(warning);
      expect(writes).toHaveLength(1);
      await user.click(publish);
      expect(screen.getByText(warning)).toBeVisible();
      expect(publish).toBeDisabled();
      await act(async () => {
        if (outcome === "stale") retry.reject({ code: "stale_project_policy" });
        else retry.resolve({
          ...bcn300Policy(N15_A),
          ...(writes[1] as { draft: object }).draft,
          revision: outcome === "skipped revision" ? next + 1 : next,
          charterRevision: outcome === "other Charter" ? 2 : 1,
          authoredAtMs: 200,
        });
        await retry.promise.catch(() => {});
      });
      expect(writes).toHaveLength(2);
      expect(writes[0]).toMatchObject({ projectId: N15_A, expectedPolicyRevision: prior, expectedCharterRevision: 1 });
      expect(writes[1]).toEqual(writes[0]);
      if (outcome === "first" || outcome === "revision") {
        expect(screen.getByText(`Policy revision ${next} · Charter revision 1`)).toBeVisible();
        expect(screen.queryByText(warning)).toBeNull();
      } else {
        expect(screen.getByText(warning)).toBeVisible();
        expect(publish).toBeInTheDocument();
        expect(publish).toBeEnabled();
        if (outcome === "stale") expect(screen.getByRole("alert")).toHaveTextContent("This Policy changed.");
      }
      await act(async () => expectNoWcagViolations(document.body));
    },
  );

  it.each(["lost", "confirmed", "unchanged", "newer row"] as const)(
    "reconciles a verified Charter detail with its row (%s)",
    async (response) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const revised = alphaCharterRev2();
      const alpha = makeProjectSummary(N15_A, "Alpha Project");
      const bravo = makeProjectSummary(N15_B, "Bravo Project");
      let committed = false;
      invokeMock.mockImplementation((command, args) => {
        if (command === "projects") {
          const charterRevision = response === "newer row" ? 3 : committed ? 2 : 1;
          return Promise.resolve([{ ...alpha, charterRevision }, bravo]);
        }
        if (command === "revise_project_charter") {
          committed = response !== "unchanged";
          return response === "confirmed" ? Promise.resolve(revised) : Promise.reject({ code: "local_request_failed" });
        }
        if (committed && command === "project") return Promise.resolve(revised);
        if (committed && command === "project_charter_history") return Promise.resolve([n15Charter, revised.charter]);
        return base(command, args);
      });
      const click = async (name: string | RegExp) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Charter");
      const purpose = screen.getByLabelText("Purpose");
      await user.clear(purpose);
      await user.type(purpose, revised.charter.purpose);
      await click("Publish revision 2");
      if (response === "confirmed") {
        await screen.findByText("Charter revision 2");
      } else {
        expect(await screen.findByRole("alert")).toHaveTextContent("could not confirm whether the Charter");
        await click("Cancel");
      }
      await click("All Projects");
      const before = response === "newer row" ? 3 : response === "confirmed" ? 2 : 1;
      await click(new RegExp(`Alpha Project.*revision ${before}`, "i"));
      const detail = response === "unchanged" ? 1 : 2;
      expect(await screen.findByText(`Charter revision ${detail}`)).toBeVisible();
      await click("All Projects");
      const row = await screen.findByRole("button", { name: /Alpha Project/i });
      expect(row).toHaveTextContent(`revision ${Math.max(before, detail)}`);
      expect(screen.getByRole("button", { name: /Bravo Project/i })).toHaveTextContent("revision 1");
      const relevant = ["projects", "project", "revise_project_charter"];
      const calls = invokeMock.mock.calls.map(([cmd]) => cmd).filter((cmd) => relevant.includes(cmd));
      expect(calls).toEqual(["projects", "project", "revise_project_charter", "project"]);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each(["fresh-gamma", "already-in-list"] as const)(
    "BCN-299 Project recovery: valid creation with known list selects once without duplicate rows (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const gammaSummary = makeProjectSummary(RECOVERY_GAMMA, "Gamma Project");
      const gamma = makeWorkspaceProject(
        RECOVERY_GAMMA,
        "Gamma Project",
        acceptedOrganization.workspaceId,
      );
      let createCalls = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "projects") {
          return Promise.resolve(
            mode === "already-in-list"
              ? [alphaSummary, bravoSummary, gammaSummary]
              : [alphaSummary, bravoSummary],
          );
        }
        if (cmd === "create_project") {
          createCalls += 1;
          return Promise.resolve(gamma);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });

      await user.click(screen.getByRole("button", { name: "Create Project" }));
      await fillAndSubmitProjectComposer(user, "Gamma Project");

      expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
      expect(createCalls).toBe(1);
      expect(screen.queryAllByRole("alert")).toEqual([]);

      await user.click(screen.getByRole("button", { name: "All Projects" }));
      expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
      expect(createCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "create-then-list-pre-gamma",
    "create-then-list-with-gamma",
    "list-then-create",
    "create-then-blur-focus-same-workspace",
    "pending-create-blur-focus-list-first",
    "pending-create-blur-focus-create-first",
    "absent-id-waits-for-verified-list",
  ] as const)(
    "BCN-299 Project recovery: creation while first list is pending verifies full roster in either order and across return (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const gammaSummary = makeProjectSummary(RECOVERY_GAMMA, "Gamma Project");
      const gamma = makeWorkspaceProject(
        RECOVERY_GAMMA,
        "Gamma Project",
        acceptedOrganization.workspaceId,
      );

      const firstProjectsDeferred = createDeferred<unknown>();
      const secondProjectsDeferred = createDeferred<unknown>();
      const createDeferredObj = createDeferred<unknown>();
      let projectsCalls = 0;
      let createCalls = 0;
      const sixReads = {
        project: [] as string[],
        project_charter_history: [] as string[],
        project_policy: [] as string[],
        project_policy_history: [] as string[],
        current_project_repository: [] as string[],
        project_repository_history: [] as string[],
      };

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) return firstProjectsDeferred.promise;
          return secondProjectsDeferred.promise;
        }
        if (cmd === "create_project") {
          createCalls += 1;
          return createDeferredObj.promise;
        }
        if (cmd in sixReads) {
          sixReads[cmd as keyof typeof sixReads].push(String(id ?? ""));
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

      if (mode === "list-then-create") {
        await act(async () => {
          firstProjectsDeferred.resolve([alphaSummary, bravoSummary]);
          await firstProjectsDeferred.promise;
        });
        await act(async () => {
          createDeferredObj.resolve(gamma);
          await createDeferredObj.promise;
        });
        expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();

        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(sixReads.project).toEqual([N15_A]);
        expect(sixReads.project_charter_history).toEqual([N15_A]);
        expect(sixReads.project_policy).toEqual([N15_A]);
        expect(sixReads.project_policy_history).toEqual([N15_A]);
        expect(sixReads.current_project_repository).toEqual([N15_A]);
        expect(sixReads.project_repository_history).toEqual([N15_A]);

        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (
        mode === "pending-create-blur-focus-list-first" ||
        mode === "pending-create-blur-focus-create-first"
      ) {
        // Leave and return to the same Workspace while both list #1 and Gamma create are pending.
        fireEvent.blur(window);
        expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
        await screen.findByRole("heading", { name: "Briefing" });

        // Submit Alpha link on return: must wait for the fresh list #2.
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        // Stale list #1 arriving late must not trigger Alpha open.
        await act(async () => {
          firstProjectsDeferred.resolve([alphaSummary, bravoSummary]);
          await firstProjectsDeferred.promise;
        });
        expect(sixReads.project).toEqual([]);

        if (mode === "pending-create-blur-focus-list-first") {
          await act(async () => {
            secondProjectsDeferred.resolve([alphaSummary, bravoSummary]);
            await secondProjectsDeferred.promise;
          });
          expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);

          // Late Gamma creation contributes to the roster without hijacking Alpha.
          await act(async () => {
            createDeferredObj.resolve(gamma);
            await createDeferredObj.promise;
          });
          expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
          expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        } else {
          // Late Gamma creation arrives before list #2: must neither select Gamma nor claim Alpha absent.
          await act(async () => {
            createDeferredObj.resolve(gamma);
            await createDeferredObj.promise;
          });
          expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
          expect(linkStatusTexts()).toEqual([
            "Beacon has not evaluated projects yet. The saved link will open after it loads.",
          ]);
          expect(sixReads.project).toEqual([]);

          await act(async () => {
            secondProjectsDeferred.resolve([alphaSummary, bravoSummary]);
            await secondProjectsDeferred.promise;
          });
          expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        }

        expect(sixReads.project).toEqual([N15_A]);
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Create resolves first while list #1 is still pending.
      await act(async () => {
        createDeferredObj.resolve(gamma);
        await createDeferredObj.promise;
      });
      expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();

      const targetId = mode === "absent-id-waits-for-verified-list" ? RECOVERY_ABSENT : N15_A;
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${targetId}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      // Partial creation must NEVER be mistaken for the complete roster.
      expect(linkStatusTexts()).toEqual([
        "Beacon has not evaluated projects yet. The saved link will open after it loads.",
      ]);
      expect(sixReads.project).toEqual([]);

      if (mode === "create-then-blur-focus-same-workspace") {
        fireEvent.blur(window);
        expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        // Late list #1 is ignored.
        await act(async () => {
          firstProjectsDeferred.resolve([alphaSummary, bravoSummary]);
          await firstProjectsDeferred.promise;
        });
        expect(sixReads.project).toEqual([]);

        // Verified list #2 resolves after return.
        await act(async () => {
          secondProjectsDeferred.resolve([alphaSummary, bravoSummary, gammaSummary]);
          await secondProjectsDeferred.promise;
        });
      } else {
        await act(async () => {
          firstProjectsDeferred.resolve(
            mode === "create-then-list-with-gamma"
              ? [alphaSummary, bravoSummary, gammaSummary]
              : [alphaSummary, bravoSummary],
          );
          await firstProjectsDeferred.promise;
        });
      }

      if (mode === "absent-id-waits-for-verified-list") {
        expect(
          await screen.findByText("No Project with that identity exists in this Workspace."),
        ).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "No Project with that identity exists in this Workspace.",
        ]);
        expect(sixReads.project).toEqual([]);
        expect(screen.getByRole("heading", { name: "Gamma Project" })).toBeVisible();
      } else {
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(sixReads.project).toEqual([N15_A]);
        expect(sixReads.project_charter_history).toEqual([N15_A]);
        expect(sixReads.project_policy).toEqual([N15_A]);
        expect(sixReads.project_policy_history).toEqual([N15_A]);
        expect(sixReads.current_project_repository).toEqual([N15_A]);
        expect(sixReads.project_repository_history).toEqual([N15_A]);
      }

      await user.click(screen.getByRole("button", { name: "All Projects" }));
      expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
      expect(createCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "late-success-link-charter",
    "late-refusal-link-charter",
    "late-success-receipt-repo",
    "late-refusal-receipt-repo",
    "current-create-refusal",
  ] as const)(
    "BCN-299 Project recovery: late Gamma creation outcome respects current Alpha choice, draft text, focus, and status (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const gamma = makeWorkspaceProject(
        RECOVERY_GAMMA,
        "Gamma Project",
        acceptedOrganization.workspaceId,
      );
      const createDeferredObj = createDeferred<unknown>();
      let createCalls = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "recent_receipts") return Promise.resolve(recentPage({ receipts: rows.slice() }));
        if (cmd === "create_project") {
          createCalls += 1;
          return createDeferredObj.promise;
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });

      await user.click(screen.getByRole("button", { name: "Create Project" }));
      await fillAndSubmitProjectComposer(user, "Gamma Project");
      expect(createCalls).toBe(1);

      if (mode === "current-create-refusal") {
        await act(async () => {
          createDeferredObj.reject({ code: "invalid_project", message: "gamma rejected" });
          await createDeferredObj.promise.catch(() => {});
        });
        expect(
          await screen.findByText("Review the Project name and every Charter field."),
        ).toBeVisible();
        expect(screen.getByLabelText("Project name")).toBeVisible();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.queryByRole("button", { name: /Gamma Project/i })).toBeNull();
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      let editorField: HTMLElement;
      let expectedDraft: string;
      let expectedLinkStatus: string[];

      if (mode.includes("-link-charter")) {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expectedLinkStatus = ["Opened the named Project from the Beacon link."];
        expect(linkStatusTexts()).toEqual(expectedLinkStatus);

        await user.click(screen.getByRole("button", { name: "Revise Charter" }));
        editorField = screen.getByLabelText("Purpose");
        await user.clear(editorField);
        expectedDraft = "Operator unsaved Charter edit on Alpha";
        await user.type(editorField, expectedDraft);
      } else {
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        const openAlpha = await screen.findByRole("button", { name: "Open Alpha Project" });
        expect(openAlpha).toBeEnabled();
        await user.click(openAlpha);
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expectedLinkStatus = [];

        await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
        editorField = screen.getByLabelText("Check 1 arguments");
        await user.clear(editorField);
        expectedDraft = "operator-unsaved-repo-arg";
        await user.type(editorField, expectedDraft);
      }

      expect(editorField).toHaveFocus();
      expect(editorField).toHaveValue(expectedDraft);

      // Deliver Gamma's late creation outcome.
      await act(async () => {
        if (mode.startsWith("late-success-")) {
          createDeferredObj.resolve(gamma);
        } else {
          createDeferredObj.reject({ code: "invalid_project", message: "gamma rejected" });
        }
        await createDeferredObj.promise.catch(() => {});
      });

      // Alpha, its link status, draft text, focus, and absence of false alerts stay intact.
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
      expect(editorField).toHaveFocus();
      expect(editorField).toHaveValue(expectedDraft);
      expect(linkStatusTexts()).toEqual(expectedLinkStatus);
      expect(screen.queryAllByRole("alert")).toEqual([]);

      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await user.click(screen.getByRole("button", { name: "All Projects" }));
      expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
      if (mode.startsWith("late-success-")) {
        expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
      } else {
        expect(screen.queryByRole("button", { name: /Gamma Project/i })).toBeNull();
      }
      expect(createCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each(["late-success", "late-refusal", "mismatched-workspace-reply"] as const)(
    "BCN-299 Project recovery: Workspace change drops old Gamma outcome and verifies new Workspace list (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const ws2Org = { ...acceptedOrganization, workspaceId: RECOVERY_WS2 };
      const gammaWs1 = makeWorkspaceProject(
        RECOVERY_GAMMA,
        "Gamma Project",
        acceptedOrganization.workspaceId,
      );
      const gammaWs2 = makeWorkspaceProject(RECOVERY_GAMMA, "Gamma Project", RECOVERY_WS2);
      const deltaWs2 = makeWorkspaceProject(RECOVERY_DELTA, "Delta Project", RECOVERY_WS2);
      const deltaSummary = makeProjectSummary(RECOVERY_DELTA, "Delta Project");
      const deltaRepo = {
        ...n15Repository(RECOVERY_DELTA, "delta-only-command"),
        workspaceId: RECOVERY_WS2,
      } as const;

      const createDeferredObj = createDeferred<unknown>();
      const ws2ProjectsDeferred = createDeferred<unknown>();
      let orgCalls = 0;
      let projectsCalls = 0;
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "starter_organization") {
          orgCalls += 1;
          if (orgCalls >= 2 && mode !== "mismatched-workspace-reply") {
            return Promise.resolve(ws2Org);
          }
          return Promise.resolve(acceptedOrganization);
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            return Promise.resolve([
              makeProjectSummary(N15_A, "Alpha Project"),
              makeProjectSummary(N15_B, "Bravo Project"),
            ]);
          }
          return ws2ProjectsDeferred.promise;
        }
        if (cmd === "create_project") return createDeferredObj.promise;
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
          if (id === RECOVERY_DELTA) return Promise.resolve(deltaWs2);
        }
        if (cmd === "current_project_repository" && id === RECOVERY_DELTA) {
          return Promise.resolve(deltaRepo);
        }
        if (cmd === "project_repository_history" && id === RECOVERY_DELTA) {
          return Promise.resolve([deltaRepo]);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });

      await user.click(screen.getByRole("button", { name: "Create Project" }));
      await fillAndSubmitProjectComposer(user, "Gamma Project");

      if (mode === "mismatched-workspace-reply") {
        await act(async () => {
          createDeferredObj.resolve(gammaWs2);
          await createDeferredObj.promise;
        });
        const warning = await screen.findByRole("alert");
        expect(warning).toHaveTextContent("Beacon could not confirm whether the Project was created.");
        expect(warning).toHaveTextContent("It may already exist.");
        expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
        expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "create_project")).toHaveLength(1);
        expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.queryByRole("button", { name: /Gamma Project/i })).toBeNull();
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Return to a different Workspace (ws2).
      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
      fireEvent.focus(window);
      expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();

      // Deliver old ws1 Gamma creation outcome after switching to ws2.
      await act(async () => {
        if (mode === "late-success") {
          createDeferredObj.resolve(gammaWs1);
        } else {
          createDeferredObj.reject({ code: "invalid_project", message: "stale ws1 failure" });
        }
        await createDeferredObj.promise.catch(() => {});
      });

      expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
      expect(screen.queryByText("Review the Project name and every Charter field.")).toBeNull();
      expect(screen.queryAllByRole("alert")).toEqual([]);
      expect(linkStatusTexts()).toEqual([]);

      // Enter a fresh valid link for ws2's Delta Project.
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${RECOVERY_WS2}/project/${RECOVERY_DELTA}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      // Must verify ws2's list before opening Delta.
      await waitFor(() => expect(projectsCalls).toBe(2));
      expect(linkStatusTexts()).toEqual([
        "Beacon has not evaluated projects yet. The saved link will open after it loads.",
      ]);
      expect(projectReads).toEqual([]);

      await act(async () => {
        ws2ProjectsDeferred.resolve([deltaSummary]);
        await ws2ProjectsDeferred.promise;
      });

      expect(await screen.findByRole("heading", { name: "Delta Project" })).toBeVisible();
      expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
      expect(projectReads).toEqual([RECOVERY_DELTA]);
      expect(screen.queryAllByRole("alert")).toEqual([]);

      await user.click(screen.getByRole("button", { name: "All Projects" }));
      expect(await screen.findAllByRole("button", { name: /Delta Project/i })).toHaveLength(1);
      expect(screen.queryByRole("button", { name: /Gamma Project/i })).toBeNull();
      expect(screen.queryByRole("button", { name: /Alpha Project/i })).toBeNull();
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "recover-clears-list-error",
    "recover-keeps-unrelated-warnings",
    "recover-keeps-unrelated-action-error",
    "second-failure-stays-visible",
    "different-workspace-clears-old-list-error",
  ] as const)(
    "BCN-299 Project recovery: list read recovery retires only its own Workspace error and keeps unrelated notices (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const ws2Org = { ...acceptedOrganization, workspaceId: RECOVERY_WS2 };
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const secondProjectsDeferred = createDeferred<unknown>();

      let orgCalls = 0;
      let projectsCalls = 0;
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "live_data_encryption_status" && mode === "recover-keeps-unrelated-warnings") {
          return Promise.resolve(encryptionReport("disabled"));
        }
        if (
          cmd === "platform_session_monitor_status" &&
          mode === "recover-keeps-unrelated-warnings"
        ) {
          return Promise.resolve({
            ...monitorStatus,
            screenLock: "unavailable",
          });
        }
        if (cmd === "set_session_timeout" && mode === "recover-keeps-unrelated-action-error") {
          return Promise.reject({ code: "invalid_session_timeout", message: "bad timeout" });
        }
        if (cmd === "starter_organization") {
          orgCalls += 1;
          if (orgCalls >= 2 && mode === "different-workspace-clears-old-list-error") {
            return Promise.resolve(ws2Org);
          }
          return Promise.resolve(acceptedOrganization);
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            return Promise.reject({ code: "project_unavailable", message: "list read 1 failed" });
          }
          if (mode === "second-failure-stays-visible") {
            return Promise.reject({ code: "project_unavailable", message: "list read 2 failed" });
          }
          if (mode === "recover-keeps-unrelated-action-error") {
            return secondProjectsDeferred.promise;
          }
          return Promise.resolve([alphaSummary, bravoSummary]);
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });

      if (mode === "recover-keeps-unrelated-warnings") {
        expect(
          await screen.findByText(/Live data is not fully protected by disk encryption\./),
        ).toBeVisible();
        expect(
          screen.getByText(/Automatic OS lock monitoring is unavailable\./),
        ).toBeVisible();
      }

      // Submit Alpha link: triggers projects list read #1 which rejects.
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      expect(
        await screen.findByText("Beacon could not verify the Project state."),
      ).toBeVisible();
      expect(projectsCalls).toBe(1);
      expect(projectReads).toEqual([]);

      // Leave and return to trigger recovery (or switch Workspace).
      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
      fireEvent.focus(window);

      if (mode === "different-workspace-clears-old-list-error") {
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Refused: this Beacon link belongs to another Workspace.",
        ]);
        expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(projectReads).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "second-failure-stays-visible") {
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        expect(projectReads).toEqual([]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "recover-keeps-unrelated-action-error") {
        await waitFor(() => expect(projectsCalls).toBe(2));
        // Publish an unrelated action error before list #2 succeeds.
        await user.click(screen.getByRole("button", { name: "Save timeout" }));
        expect(
          await screen.findByText("Choose a timeout from 1 to 1,440 minutes."),
        ).toBeVisible();

        await act(async () => {
          secondProjectsDeferred.resolve([alphaSummary, bravoSummary]);
          await secondProjectsDeferred.promise;
        });

        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(projectReads).toEqual([N15_A]);
        // Unrelated action error must NOT be cleared by the recovered list read.
        expect(screen.getByText("Choose a timeout from 1 to 1,440 minutes.")).toBeVisible();
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
      expect(projectReads).toEqual([N15_A]);
      // Resolved list error must not linger beside the successful open.
      expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
      expect(screen.queryAllByRole("alert")).toEqual([]);

      if (mode === "recover-keeps-unrelated-warnings") {
        expect(
          screen.getByText(/Live data is not fully protected by disk encryption\./),
        ).toBeVisible();
        expect(
          screen.getByText(/Automatic OS lock monitoring is unavailable\./),
        ).toBeVisible();
      }
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "already-open-restores-once",
    "already-open-second-blur-after-start-does-not-replay",
    "already-open-return-different-workspace",
    "already-open-return-absent-project",
    "link-started-open-never-replays",
    "already-open-explicit-departure-all-projects",
    "already-open-explicit-departure-briefing-rail",
    "already-open-replaced-by-bravo-link",
    "already-open-replaced-by-refused-link",
  ] as const)(
    "BCN-299 Project recovery: Mission link waiting on already-open Project survives return once while started, departed, and replaced links stay bounded (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const ws2Org = { ...acceptedOrganization, workspaceId: RECOVERY_WS2 };
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const alphaMission = {
        id: RECOVERY_MISSION,
        workspaceId: acceptedOrganization.workspaceId,
        projectId: N15_A,
        teamId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        charterRevision: 1,
        desiredOutcome: "Deliver Alpha Recovery Mission",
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

      const firstMissionsDeferred = createDeferred<unknown>();
      const secondMissionsDeferred = createDeferred<unknown>();
      let orgCalls = 0;
      let projectsCalls = 0;
      let alphaMissionsCalls = 0;
      const sixReads = {
        project: [] as string[],
        project_charter_history: [] as string[],
        project_policy: [] as string[],
        project_policy_history: [] as string[],
        current_project_repository: [] as string[],
        project_repository_history: [] as string[],
      };

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "starter_organization") {
          orgCalls += 1;
          if (orgCalls >= 2 && mode === "already-open-return-different-workspace") {
            return Promise.resolve(ws2Org);
          }
          return Promise.resolve(acceptedOrganization);
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls >= 2 && mode === "already-open-return-absent-project") {
            return Promise.resolve([bravoSummary]);
          }
          return Promise.resolve([alphaSummary, bravoSummary]);
        }
        if (cmd in sixReads) {
          sixReads[cmd as keyof typeof sixReads].push(String(id ?? ""));
        }
        if (cmd === "missions" && id === N15_A) {
          alphaMissionsCalls += 1;
          if (alphaMissionsCalls === 1) return firstMissionsDeferred.promise;
          if (mode === "already-open-second-blur-after-start-does-not-replay") {
            return secondMissionsDeferred.promise;
          }
          return Promise.resolve([alphaMission]);
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await user.click(screen.getByRole("button", { name: "Projects" }));
      await screen.findByRole("button", { name: /Alpha Project/i });

      if (mode === "link-started-open-never-replays") {
        // Alpha is NOT open yet: this Mission link itself starts the Project open.
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}/mission/${RECOVERY_MISSION}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(sixReads.project).toEqual([N15_A]);
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated missions yet. The saved link will open after it loads.",
        ]);

        // Switch away and back: because this link already started its Project open, never replay.
        fireEvent.blur(window);
        expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(linkStatusTexts()).toEqual([]);
        expect(sixReads.project).toEqual([N15_A]);
        expect(screen.queryByRole("heading", { name: "Alpha Project" })).toBeNull();
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Open Alpha normally first, with its Mission list delayed.
      await user.click(screen.getByRole("button", { name: /Alpha Project/i }));
      expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(sixReads.project).toEqual([N15_A]);
      await waitFor(() => expect(alphaMissionsCalls).toBe(1));

      // Paste Alpha's Mission link while Alpha is already open and Missions are loading.
      const linkInput = screen.getByLabelText("Beacon link");
      await user.type(
        linkInput,
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}/mission/${RECOVERY_MISSION}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(linkStatusTexts()).toEqual([
        "Beacon has not evaluated missions yet. The saved link will open after it loads.",
      ]);
      expect(sixReads.project).toEqual([N15_A]);

      if (
        mode === "already-open-explicit-departure-all-projects" ||
        mode === "already-open-explicit-departure-briefing-rail"
      ) {
        if (mode === "already-open-explicit-departure-all-projects") {
          await user.click(screen.getByRole("button", { name: "All Projects" }));
          await screen.findByRole("button", { name: /Alpha Project/i });
        } else {
          await user.click(screen.getByRole("button", { name: "Briefing" }));
          await screen.findByRole("heading", { name: "Briefing" });
        }
        expect(linkStatusTexts()).toEqual([]);

        await act(async () => {
          firstMissionsDeferred.resolve([alphaMission]);
          await firstMissionsDeferred.promise;
        });

        fireEvent.blur(window);
        expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(linkStatusTexts()).toEqual([]);
        expect(sixReads.project).toEqual([N15_A]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (
        mode === "already-open-replaced-by-bravo-link" ||
        mode === "already-open-replaced-by-refused-link"
      ) {
        await user.clear(linkInput);
        await user.type(
          linkInput,
          mode === "already-open-replaced-by-bravo-link"
            ? `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`
            : `beacon:/${RECOVERY_WS2}/project/${N15_B}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

        if (mode === "already-open-replaced-by-bravo-link") {
          expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        } else {
          expect(linkStatusTexts()).toEqual([
            "Refused: this Beacon link belongs to another Workspace.",
          ]);
        }

        await act(async () => {
          firstMissionsDeferred.resolve([alphaMission]);
          await firstMissionsDeferred.promise;
        });

        if (mode === "already-open-replaced-by-bravo-link") {
          expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
          expect(screen.queryByText(alphaMission.desiredOutcome)).toBeNull();
          expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        } else {
          expect(linkStatusTexts()).toEqual([
            "Refused: this Beacon link belongs to another Workspace.",
          ]);
          const outcome = await screen.findByText(alphaMission.desiredOutcome);
          expect(outcome.closest("article")).not.toHaveAttribute("aria-current", "true");
        }

        fireEvent.blur(window);
        expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(sixReads.project).toEqual(
          mode === "already-open-replaced-by-bravo-link" ? [N15_A, N15_B] : [N15_A],
        );
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Switch away and back while the unstarted Mission link waits on already-open Alpha.
      fireEvent.blur(window);
      expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
      fireEvent.focus(window);

      if (mode === "already-open-return-different-workspace") {
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Refused: this Beacon link belongs to another Workspace.",
        ]);
        expect(sixReads.project).toEqual([N15_A]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "already-open-return-absent-project") {
        expect(
          await screen.findByText("No Project with that identity exists in this Workspace."),
        ).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "No Project with that identity exists in this Workspace.",
        ]);
        expect(sixReads.project).toEqual([N15_A]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      if (mode === "already-open-second-blur-after-start-does-not-replay") {
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(sixReads.project).toEqual([N15_A, N15_A]);
        await waitFor(() => expect(alphaMissionsCalls).toBe(2));
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated missions yet. The saved link will open after it loads.",
        ]);

        // Second blur after the restored link has now initiated its Project open must NOT replay.
        fireEvent.blur(window);
        expect(await screen.findByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
        expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(linkStatusTexts()).toEqual([]);
        expect(sixReads.project).toEqual([N15_A, N15_A]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Same Workspace return: unstarted Mission link restores once and selects the named Mission.
      expect(
        await screen.findByText("Opened the named Mission from the Beacon link."),
      ).toBeVisible();
      expect(linkStatusTexts()).toEqual(["Opened the named Mission from the Beacon link."]);
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      const outcome = screen.getByText(alphaMission.desiredOutcome);
      expect(outcome.closest("article")).toHaveAttribute("aria-current", "true");
      expect(sixReads.project).toEqual([N15_A, N15_A]);
      expect(sixReads.project_charter_history).toEqual([N15_A, N15_A]);
      expect(sixReads.project_policy).toEqual([N15_A, N15_A]);
      expect(sixReads.project_policy_history).toEqual([N15_A, N15_A]);
      expect(sixReads.current_project_repository).toEqual([N15_A, N15_A]);
      expect(sixReads.project_repository_history).toEqual([N15_A, N15_A]);

      // Late pre-blur Missions list does nothing.
      await act(async () => {
        firstMissionsDeferred.resolve([alphaMission]);
        await firstMissionsDeferred.promise;
      });
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(linkStatusTexts()).toEqual(["Opened the named Mission from the Beacon link."]);

      // Once the destination was reached it is no longer a pending link on the next return.
      fireEvent.blur(window);
      await screen.findByRole("heading", { name: "Beacon is concealed" });
      fireEvent.focus(window);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(linkStatusTexts()).toEqual([]);
      expect(sixReads.project).toEqual([N15_A, N15_A]);
      expect(alphaMissionsCalls).toBe(2);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );
});
