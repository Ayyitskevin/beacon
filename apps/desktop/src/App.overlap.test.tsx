import { act, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { loadProject } from "./session";
import { useProjectPortfolio } from "./useProjectPortfolio";
import { expectNoWcag22Violations, expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  acceptedOrganization,
  recentRow,
  recentPage,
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
  RECOVERY_GAMMA,
  RECOVERY_DELTA,
  RECOVERY_ABSENT,
  createDeferred,
  fillAndSubmitProjectComposer,
  linkLifecycleSampleAvailable,
  makeProjectSummary,
  installN16ProjectAdapter,
  installBcn300Adapter,
  openAlphaFromBriefing,
  alphaCharterRev2,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  it.each(["loaded", "queued"] as const)(
    "keeps Project creation time and ID order when replies arrive in reverse (%s)",
    async (phase) => {
      const user = userEvent.setup();
      const listed = Object.freeze([
        Object.freeze(makeProjectSummary(N15_A, "Zulu")),
        Object.freeze(makeProjectSummary(RECOVERY_DELTA, "Delta")),
      ]);
      const list = createDeferred<unknown>();
      const earlier = createDeferred<unknown>();
      const submissions: string[] = [];
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        if (command === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (command === "projects") return phase === "loaded" ? Promise.resolve(listed) : list.promise;
        if (command === "create_project") {
          const { name } = (args as { draft: { name: string } }).draft;
          submissions.push(name);
          return name === "Earlier" ? earlier.promise : Promise.resolve(n15Project(N15_B, name));
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      await screen.findByRole("heading", { name: "Briefing" });
      await click("Projects");
      if (phase === "loaded") await screen.findByLabelText("Project portfolio");
      else await screen.findByText("Loading Projects");
      await click("Create Project");
      await fillAndSubmitProjectComposer(user, "Earlier");
      await click("Briefing");
      await click("Projects");
      await click("Create Project");
      await fillAndSubmitProjectComposer(user, "Amber");
      expect(submissions).toEqual(["Earlier", "Amber"]);
      await screen.findByRole("heading", { name: "Amber" });
      await act(async () => {
        earlier.resolve({ ...n15Project(RECOVERY_GAMMA, "Earlier"), createdAtMs: 122 });
        await earlier.promise;
      });
      expect(screen.getByRole("heading", { name: "Amber" })).toBeVisible();
      await click("All Projects");
      if (phase === "queued") {
        expect(screen.getByText("Loading Projects")).toBeVisible();
        expect(screen.queryByLabelText("Project portfolio")).toBeNull();
        await act(async () => {
          list.resolve(listed);
          await list.promise;
        });
      }

      const portfolio = await screen.findByLabelText("Project portfolio");
      const reads = invokeMock.mock.calls.filter(([cmd]) => cmd === "projects");
      expect(reads).toHaveLength(phase === "loaded" ? 1 : 2);
      // Zulu, Amber and Delta share a millisecond. Their IDs begin with 6, 7 and 9.
      expect(within(portfolio).getAllByRole("button").map((row) => row.textContent)).toEqual([
        expect.stringContaining("Zulu"),
        expect.stringContaining("Amber"),
        expect.stringContaining("Delta"),
        expect.stringContaining("Earlier"),
      ]);
      await act(async () => expectNoWcag22Violations(container));
    },
    15000,
  );

  it("keeps queued creations in full ID order and only advances listed or created Projects", async () => {
    const { workspaceId } = acceptedOrganization;
    const verified = { current: workspaceId };
    const alpha = Object.freeze(makeProjectSummary(N15_A, "Alpha Project"));
    const bravo = Object.freeze({ ...makeProjectSummary(N15_B, "Bravo Project"), charterRevision: 3 });
    const listed = Object.freeze([alpha, bravo]);
    const before = makeProjectSummary("66666666-6666-4666-8666-666666666665", "Before");
    const after = Object.freeze(makeProjectSummary("66666666-6666-4666-8666-666666666667", "After"));
    const newest = { ...makeProjectSummary(RECOVERY_DELTA, "Newest"), createdAtMs: 125 };
    const list = createDeferred<unknown>();
    invokeMock.mockReturnValueOnce(list.promise);
    const { result } = renderHook(() => useProjectPortfolio(workspaceId, verified));

    // Only the revision and profile may advance, even with conflicting detail fields.
    const update = alphaCharterRev2();
    invokeMock.mockResolvedValueOnce({
      ...update,
      name: "Different name",
      createdAtMs: 124,
      charter: { ...update.charter, autonomyProfile: "observe" },
    });
    const revision = await loadProject(N15_A);
    act(() => {
      result.current.created(workspaceId, after);
      result.current.created(workspaceId, before);
      result.current.created(workspaceId, newest);
      result.current.created(workspaceId, makeProjectSummary(N15_B, "Bravo Project"));
      result.current.revised(workspaceId, revision);
      result.current.revised(workspaceId, { ...revision, id: after.id });
      result.current.revised(workspaceId, { ...revision, id: RECOVERY_ABSENT });
    });
    expect(result.current.projects).toBeNull();
    await act(async () => {
      list.resolve(listed);
      await list.promise;
    });
    expect(result.current.projects).toEqual([
      newest,
      before,
      { ...alpha, charterRevision: 2, autonomyProfile: "observe" },
      { ...after, charterRevision: 2, autonomyProfile: "observe" },
      bravo,
    ]);
  });

  it.each(["before", "after"] as const)(
    "keeps a Repository refusal as Project feedback when it arrives %s Team opens",
    async (order) => {
      const user = userEvent.setup();
      const save = createDeferred<unknown>();
      const prepare = createDeferred<unknown>();
      const notice = "This binding changed. Reload the current revision before binding.";
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        if (command === "bind_project_repository") return save.promise;
        if (command === "resident_configurations") return prepare.promise;
        return base(command, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Repository Binding");
      const field = screen.getByLabelText("Check 1 arguments");
      await user.clear(field);
      await user.type(field, "Updated");
      await click("Bind Repository revision 2");
      const link = screen.getByLabelText("Beacon link");
      await user.clear(link);
      await user.type(link, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await click("Open Beacon link");
      await screen.findByText("Beacon could not open the Project named by that link.");
      await click("Form Team");
      const refuse = () => act(async () => {
        save.reject({ code: "stale_project_repository" });
        await save.promise.catch(() => {});
      });
      if (order === "before") {
        await refuse();
        expect(screen.getByRole("alert")).toHaveTextContent(notice);
      }
      await act(async () => {
        prepare.resolve([]);
        await prepare.promise;
      });
      const team = screen.getByLabelText("Team name");
      await user.type(team, "New Team");
      if (order === "after") await refuse();
      expect(screen.getByLabelText("Team name")).toBe(team);
      expect(team).toHaveValue("New Team");
      expect(team).toHaveFocus();
      expect(field).not.toBeInTheDocument();
      expect(screen.getByText(/Repository revision 1 · Charter revision 1/)).toBeVisible();
      expect(screen.getByText(notice)).toHaveAttribute("role", "status");
      expect(screen.queryByRole("alert")).toBeNull();
      const relevant = ["bind_project_repository", "resident_configurations", "form_team"];
      const calls = invokeMock.mock.calls.map(([cmd]) => cmd).filter((cmd) => relevant.includes(cmd));
      expect(calls).toEqual(["bind_project_repository", "resident_configurations"]);
      await act(async () => expectNoWcagViolations(document.body));
      await click("Cancel");
      await click("Revise Repository Binding");
      expect(screen.queryByText(notice)).toBeNull();
    },
    15000,
  );

  it.each([
    "charter-after-timeout-error",
    "binding-after-timeout-error",
    "binding-after-charter-error",
    "stale-charter-failure-after-c2",
  ] as const)(
    "preserves newer unrelated errors when a delayed Project save succeeds and drops stale Charter rejections (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const revisedAlpha = alphaCharterRev2();
      const bindingRev2 = {
        ...n15Repository(N15_A, N15_A_COMMAND),
        revision: 2,
        authoredAtMs: 301,
      };
      const startsWithBinding = mode.startsWith("binding-");
      let resolveSave!: (value: unknown) => void;
      let rejectSave!: (reason: unknown) => void;
      const heldSave = new Promise<unknown>((resolve, reject) => {
        resolveSave = resolve;
        rejectSave = reject;
      });
      let settingsCalls = 0;
      let charterCalls = 0;
      const openings: string[] = [];
      const { recentReadArgs } = installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (command === "project" && projectId === N15_B) {
          openings.push(projectId);
          return Promise.reject({ code: "project_not_found", message: "unavailable" });
        }
        if (command === "set_session_timeout") {
          settingsCalls += 1;
          return Promise.reject({ code: "account_service_unavailable", message: "unavailable" });
        }
        if (command === "bind_project_repository") {
          return heldSave;
        }
        if (command === "revise_project_charter") {
          charterCalls += 1;
          if (mode === "binding-after-charter-error") {
            return Promise.reject({ code: "stale_charter_revision", message: "newer charter" });
          }
          if (mode === "stale-charter-failure-after-c2") {
            return charterCalls === 1 ? heldSave : Promise.resolve(revisedAlpha);
          }
          return heldSave;
        }
        return base(command, args);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      await openAlphaFromBriefing(user);

      if (startsWithBinding) {
        await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
        await user.type(screen.getByLabelText("Check 1 arguments"), "alpha-updated");
        await user.click(screen.getByRole("button", { name: "Bind Repository revision 2" }));
      } else {
        await user.click(screen.getByRole("button", { name: "Revise Charter" }));
        const purpose = screen.getByLabelText("Purpose");
        await user.clear(purpose);
        await user.type(purpose, "New Alpha purpose.");
        await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
      }

      const linkInput = screen.getByLabelText("Beacon link");
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(
        await screen.findByText("Beacon could not open the Project named by that link."),
      ).toBeVisible();

      if (mode === "stale-charter-failure-after-c2") {
        await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
        expect(await screen.findByText("Charter revision 2")).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await act(async () => {
          rejectSave({ code: "stale_charter_revision", message: "newer charter" });
          await heldSave.catch(() => {});
        });
        expect(screen.getByText("Charter revision 2")).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect(charterCalls).toBe(2);
      } else if (mode === "binding-after-charter-error") {
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await user.click(screen.getByRole("button", { name: "Revise Charter" }));
        const purpose = screen.getByLabelText("Purpose");
        await user.clear(purpose);
        await user.type(purpose, "New Alpha purpose.");
        await user.click(screen.getByRole("button", { name: "Publish revision 2" }));
        const charterAlert = "This Charter changed. Reload the current revision before publishing.";
        expect(await screen.findByText(charterAlert)).toBeVisible();
        await act(async () => {
          resolveSave(bindingRev2);
          await heldSave;
        });
        expect(screen.queryAllByRole("alert").map((node) => node.textContent)).toEqual([
          charterAlert,
        ]);
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
        expect(screen.queryAllByRole("alert").map((node) => node.textContent)).toEqual([
          charterAlert,
        ]);
      } else {
        await user.click(screen.getByRole("button", { name: "Save timeout" }));
        const timeoutAlert = "The local account service is unavailable.";
        expect(await screen.findByText(timeoutAlert)).toBeVisible();
        expect(settingsCalls).toBe(1);
        await act(async () => {
          resolveSave(startsWithBinding ? bindingRev2 : revisedAlpha);
          await heldSave;
        });
        expect(
          await screen.findByText(
            startsWithBinding ? /Repository revision 2 · Charter revision 1/ : "Charter revision 2",
          ),
        ).toBeVisible();
        expect(screen.queryAllByRole("alert").map((node) => node.textContent)).toEqual([
          timeoutAlert,
        ]);
      }

      expect(openings).toEqual([N15_B]);
      expect(recentReadArgs).toEqual([{ window: 50 }]);
      await act(async () => expectNoWcagViolations(container));
    },
    15000,
  );

  it.each([
    "charter-AlphaFirst",
    "binding-AlphaFirst",
    "preflight-AlphaFirst",
    "charter-BravoFirst",
    "binding-BravoFirst",
    "preflight-BravoFirst",
    "charter-microtask",
    "binding-microtask",
    "preflight-microtask",
    "charter-RefusedBravoFirst",
    "binding-RefusedBravoFirst",
    "preflight-RefusedBravoFirst",
  ] as const)(
    "guards Project action error publication at the write site across same-turn Bravo adoption (%s)",
    async (mode) => {
      const [kind, order] = mode.split("-") as [
        "charter" | "binding" | "preflight",
        "AlphaFirst" | "BravoFirst" | "microtask" | "RefusedBravoFirst",
      ];
      const user = userEvent.setup();
      let rejectAlpha!: (reason: unknown) => void;
      const heldAlpha = new Promise<unknown>((_resolve, reject) => {
        rejectAlpha = reject;
      });
      let showBravo!: (project: unknown) => void;
      let refuseBravo!: (reason: unknown) => void;
      const heldBravo = new Promise<unknown>((resolve, reject) => {
        showBravo = resolve;
        refuseBravo = reject;
      });
      const requests: string[] = [];
      const openings: string[] = [];
      const actionCommand =
        kind === "charter"
          ? "revise_project_charter"
          : kind === "binding"
            ? "bind_project_repository"
            : "preflight_project_checks";

      const { recentReadArgs } = installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        const projectId = (args as { projectId?: string } | undefined)?.projectId;
        if (command === "project" && projectId === N15_B) {
          openings.push(projectId);
          return heldBravo;
        }
        if (command === actionCommand) {
          requests.push(String(projectId));
          return heldAlpha;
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
      expect(requests).toEqual([N15_A]);

      const staleError =
        kind === "charter"
          ? { code: "stale_charter_revision", message: "newer charter" }
          : kind === "binding"
            ? { code: "stale_project_repository", message: "newer revision" }
            : new Error("Synthetic preflight failure");
      const expectedAlphaAlert =
        kind === "charter"
          ? "This Charter changed. Reload the current revision before publishing."
          : kind === "binding"
            ? "This binding changed. Reload the current revision before binding."
            : "Beacon could not complete that local request.";

      const linkInput = screen.getByLabelText("Beacon link");
      await user.clear(linkInput);
      await user.type(linkInput, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
      expect(openings).toEqual([N15_B]);
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();

      await act(async () => {
        if (order === "AlphaFirst") rejectAlpha(staleError);
        if (order === "RefusedBravoFirst") {
          refuseBravo({ code: "project_not_found", message: "unavailable" });
        } else {
          showBravo(n15Project(N15_B, "Bravo Project"));
        }
        if (order === "microtask") await Promise.resolve();
        if (order !== "AlphaFirst") rejectAlpha(staleError);
        await Promise.allSettled([heldAlpha, heldBravo]);
      });

      if (order === "RefusedBravoFirst") {
        expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(screen.getByRole("alert")).toHaveTextContent(expectedAlphaAlert);
        expect(screen.getByText("That Project is no longer available in this Workspace.")).toBeVisible();
        expect(screen.getByText("Beacon could not open the Project named by that link.")).toBeVisible();
      } else {
        expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.queryAllByRole("alert")).toEqual([]);
      }

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(
        panel.getByText(
          kind === "preflight"
            ? "Preflight status unknown. Refresh Receipts to check."
            : "No Receipts yet.",
        ),
      ).toBeVisible();
      expect(requests).toEqual([N15_A]);
      expect(openings).toEqual([N15_B]);
      expect(recentReadArgs).toEqual([{ window: 50 }]);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "known-prior",
    "editing",
    "editing-then-submit",
    "older-first",
    "refusal-first",
  ] as const)(
    "protects newer Repository drafts and surfaces stale refusal across delayed C1 binding settlement (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter({
        bravoProjectFailure: { code: "project_not_found", message: "unavailable" },
      });
      const base = invokeMock.getMockImplementation()!;
      const c2 = {
        ...n15Project(N15_A, "Alpha Project"),
        charter: { ...n15Charter, revision: 2, purpose: "New Alpha purpose.", authoredAtMs: 302 },
      };
      const first = "older-saved-value";
      const second = "newer-draft-value";
      const prior = { ...n15Repository(N15_A, first), revision: 2, authoredAtMs: 301 };
      const updated = {
        ...n15Repository(N15_A, second),
        revision: 3,
        authoredAtMs: 303,
        charterRevision: 2,
      };
      const reads: unknown[] = [];
      const attempts: [string, number, number | null, string[]][] = [];
      const changes: unknown[] = [];
      let storedRepositoryRevision = 1;
      let deliver!: (value: unknown) => void;
      let rejectCurrent!: (why: unknown) => void;
      const older = new Promise<unknown>((yes) => {
        deliver = yes;
      });
      const denied = new Promise<unknown>((_, no) => {
        rejectCurrent = no;
      });
      let preflights = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        if (cmd === "bind_project_repository") {
          const p = arg as {
            projectId: string;
            expectedCharterRevision: number;
            expectedPriorRepositoryRevision: number | null;
            draft: { declaredChecks: { argv: string[] }[] };
          };
          attempts.push([
            p.projectId,
            p.expectedCharterRevision,
            p.expectedPriorRepositoryRevision,
            p.draft.declaredChecks[0].argv,
          ]);
          if (attempts.length === 1) {
            if (p.expectedCharterRevision !== 1 || p.expectedPriorRepositoryRevision !== 1) {
              return Promise.reject({
                code: "stale_project_repository",
                message: "newer revision",
              });
            }
            storedRepositoryRevision = 2;
            return older;
          }
          if (
            p.expectedCharterRevision === 2 &&
            p.expectedPriorRepositoryRevision === storedRepositoryRevision &&
            storedRepositoryRevision === 2
          ) {
            storedRepositoryRevision = 3;
            return Promise.resolve(updated);
          }
          if (mode === "editing-then-submit") {
            return Promise.reject({
              code: "stale_project_repository",
              message: "newer revision",
            });
          }
          return denied;
        }
        if (cmd === "revise_project_charter") {
          changes.push(arg);
          return Promise.resolve(c2);
        }
        if (cmd === "preflight_project_checks") {
          preflights += 1;
          return Promise.reject(new Error("unexpected"));
        }
        if (cmd === "recent_receipts") {
          reads.push(arg);
          return Promise.resolve(recentPage({ receipts: [] }));
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByText("No Receipts yet.");
      const press = async (name: string | RegExp) => {
        const el = await screen.findByRole("button", { name });
        expect(el).toBeEnabled();
        await user.click(el);
      };
      const edit = async (value: string) => {
        await press("Revise Repository Binding");
        const field = screen.getByLabelText("Check 1 arguments");
        await user.clear(field);
        await user.type(field, value);
      };
      const read = () => ({
        draft: (screen.queryByLabelText("Check 1 arguments") as HTMLTextAreaElement | null)?.value ?? null,
        heading: screen.getByRole("heading", { name: "Alpha Project" }).textContent,
        current: !!screen.queryByText("Charter revision 2"),
        saving: screen.queryByRole("button", { name: /Bind Repository revision [23]/ })?.textContent ?? null,
        alerts: screen.queryAllByRole("alert").map((e) => e.textContent),
        bound: !!screen.queryByText(/Repository revision 3 · Charter revision 2/),
      });
      const confirm = async () =>
        act(async () => {
          deliver(prior);
          await older;
        });
      const reject = async () =>
        act(async () => {
          rejectCurrent({ code: "stale_project_repository", message: "newer revision" });
          await denied.catch(() => {});
        });

      await press("Projects");
      await press(/Alpha Project/i);
      await edit(first);
      await press("Bind Repository revision 2");
      expect(attempts).toEqual([[N15_A, 1, 1, [first]]]);

      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
      );
      await press("Open Beacon link");
      await screen.findByText("Beacon could not open the Project named by that link.");

      if (mode === "known-prior") await confirm();

      await press("Revise Charter");
      const purpose = screen.getByLabelText("Purpose");
      await user.clear(purpose);
      await user.type(purpose, "New Alpha purpose.");
      await press("Publish revision 2");
      await screen.findByText("Charter revision 2");

      await edit(second);
      const before = read();
      expect(before.draft).toBe(second);
      expect(before.saving).toBe(
        mode === "known-prior" ? "Bind Repository revision 3" : "Bind Repository revision 2",
      );

      if (mode === "known-prior") {
        await press("Bind Repository revision 3");
        await screen.findByText(/Repository revision 3 · Charter revision 2/);
      } else if (mode === "older-first" || mode === "refusal-first") {
        await press("Bind Repository revision 2");
      }

      if (mode === "refusal-first") await reject();
      if (mode !== "known-prior") await confirm();
      if (mode === "older-first") await reject();
      if (mode === "editing-then-submit") {
        // Must still send prior 1 rather than silently rebasing onto R2.
        await press("Bind Repository revision 2");
      }

      const final = read();
      expect(changes).toHaveLength(1);
      expect(preflights).toBe(0);
      expect(reads).toEqual([{ window: 50 }]);
      expect(final.current).toBe(true);

      if (mode === "known-prior") {
        expect(attempts).toEqual([
          [N15_A, 1, 1, [first]],
          [N15_A, 2, 2, [second]],
        ]);
        expect(final.bound).toBe(true);
        expect(final.alerts).toEqual([]);
        expect(final.draft).toBeNull();
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      expect(final.draft).toBe(second);
      expect(final.saving).toBe("Bind Repository revision 2");
      expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
      expect(screen.getByText("2 preserved Repository revisions")).toBeVisible();
      expect(screen.getByText(new RegExp(first))).toBeVisible();

      if (mode === "editing") {
        expect(attempts).toEqual([[N15_A, 1, 1, [first]]]);
        expect(final.alerts).toEqual([]);
        await press("Cancel");
        expect(screen.queryByLabelText("Check 1 arguments")).toBeNull();
        expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
        await press("Revise Repository Binding");
        expect(screen.getByRole("button", { name: "Bind Repository revision 3" })).toBeVisible();
      } else {
        expect(attempts).toEqual([
          [N15_A, 1, 1, [first]],
          [N15_A, 2, 1, [second]],
        ]);
        expect(final.alerts).toEqual([
          "This binding changed. Reload the current revision before binding.",
        ]);
      }

      await act(async () => expectNoWcagViolations(container));
    },
    15000,
  );

  it.each([
    "charter-earlier-okFirst",
    "charter-earlier-errorFirst",
    "charter-later-okFirst",
    "charter-later-errorFirst",
    "binding-earlier-okFirst",
    "binding-earlier-errorFirst",
    "binding-later-okFirst",
    "binding-later-errorFirst",
    "binding-same-charter-editing-unsubmitted",
  ] as const)(
    "surfaces newer refusal and retires only older failure across competing edits on the same revision (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter({
        bravoProjectFailure: { code: "project_not_found", message: "unavailable" },
      });
      const base = invokeMock.getMockImplementation()!;
      const unsubmittedSameCharter = mode === "binding-same-charter-editing-unsubmitted";
      const [kind, winner, order] = unsubmittedSameCharter
        ? (["binding", "earlier", "okFirst"] as const)
        : (mode.split("-") as ["charter" | "binding", "earlier" | "later", "okFirst" | "errorFirst"]);
      const isCharter = kind === "charter";
      const earlier = "operator-draft-one";
      const later = "operator-draft-two";
      const accepted = winner === "earlier" ? earlier : later;
      const saved = isCharter
        ? {
            ...n15Project(N15_A, "Alpha Project"),
            charter: { ...n15Charter, revision: 2, purpose: accepted, authoredAtMs: 302 },
          }
        : { ...n15Repository(N15_A, accepted), revision: 2, authoredAtMs: 301 };
      const reads: unknown[] = [];
      const attempts: { id: string; previous: number | null; text: string }[] = [];
      const links: string[] = [];
      let deliver!: (value: unknown) => void;
      let decline!: (why: unknown) => void;
      const ok = new Promise<unknown>((yes) => {
        deliver = yes;
      });
      const no = new Promise<unknown>((_, reject) => {
        decline = reject;
      });
      let preflights = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        const a = arg as {
          projectId?: string;
          expectedCurrentRevision?: number;
          expectedPriorRepositoryRevision?: number | null;
          draft?: { purpose?: string; declaredChecks?: { argv: string[] }[] };
        };
        if (cmd === "project" && a?.projectId === N15_B) links.push(a.projectId);
        if (cmd === (isCharter ? "revise_project_charter" : "bind_project_repository")) {
          const text = isCharter
            ? String(a.draft?.purpose ?? "")
            : String(a.draft?.declaredChecks?.[0]?.argv?.[0] ?? "");
          attempts.push({
            id: String(a.projectId ?? ""),
            previous: isCharter
              ? (a.expectedCurrentRevision ?? null)
              : (a.expectedPriorRepositoryRevision ?? null),
            text,
          });
          return text === accepted ? ok : no;
        }
        if (cmd === "preflight_project_checks") {
          preflights += 1;
          return Promise.reject(new Error("unexpected"));
        }
        if (cmd === "recent_receipts") {
          reads.push(arg);
          return Promise.resolve(recentPage({ receipts: [] }));
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByText("No Receipts yet.");
      const press = async (name: string | RegExp) => {
        const el = await screen.findByRole("button", { name });
        expect(el).toBeEnabled();
        await user.click(el);
      };
      const label = isCharter ? "Purpose" : "Check 1 arguments";
      const typeDraft = async (value: string) => {
        const field = screen.getByLabelText(label);
        expect(field).toBeEnabled();
        await user.clear(field);
        await user.type(field, value);
      };
      const change = async (value: string) => {
        await typeDraft(value);
        await press(isCharter ? "Publish revision 2" : "Bind Repository revision 2");
      };
      const read = () => ({
        heading: screen.getByRole("heading", { name: "Alpha Project" }).textContent,
        editor: (screen.queryByLabelText(label) as HTMLTextAreaElement | null)?.value ?? null,
        firstVisible: screen.queryAllByText(new RegExp(earlier)).length > 0,
        secondVisible: screen.queryAllByText(new RegExp(later)).length > 0,
        advanced: !!screen.queryByText(
          isCharter ? "Charter revision 2" : /Repository revision 2 · Charter revision 1/,
        ),
        alerts: screen.queryAllByRole("alert").map((e) => e.textContent),
      });

      await press("Projects");
      await press(/Alpha Project/i);
      await press(isCharter ? "Revise Charter" : "Revise Repository Binding");
      await change(earlier);

      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
      );
      await press("Open Beacon link");
      await screen.findByText("Beacon could not open the Project named by that link.");

      if (unsubmittedSameCharter) {
        await typeDraft(later);
      } else {
        await change(later);
      }

      const confirm = async () =>
        act(async () => {
          deliver(saved);
          await ok;
        });
      const reject = async () =>
        act(async () => {
          decline({
            code: isCharter ? "stale_charter_revision" : "stale_project_repository",
            message: "newer revision",
          });
          await no.catch(() => {});
        });

      if (unsubmittedSameCharter) {
        await confirm();
      } else if (order === "okFirst") {
        await confirm();
        await reject();
      } else {
        await reject();
        await confirm();
      }

      const final = read();
      expect(links).toEqual([N15_B]);
      expect(preflights).toBe(0);
      expect(reads).toEqual([{ window: 50 }]);
      expect(final.advanced).toBe(true);

      if (unsubmittedSameCharter) {
        expect(attempts).toEqual([{ id: N15_A, previous: 1, text: earlier }]);
        expect(final.firstVisible).toBe(true);
        expect(final.editor).toBe(later);
        expect(screen.getByRole("button", { name: "Bind Repository revision 2" })).toBeVisible();
        // The delayed earlier binding must not retire the unrelated refused-link alert.
        expect(final.alerts).toEqual(["That Project is no longer available in this Workspace."]);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      expect(attempts).toEqual([
        { id: N15_A, previous: 1, text: earlier },
        { id: N15_A, previous: 1, text: later },
      ]);
      expect(winner === "earlier" ? final.firstVisible : final.secondVisible).toBe(true);
      const useful = isCharter
        ? "This Charter changed. Reload the current revision before publishing."
        : "This binding changed. Reload the current revision before binding.";
      expect(final.alerts).toEqual(winner === "earlier" ? [useful] : []);

      if (!isCharter) {
        if (winner === "earlier") {
          // Losing newer binding draft stays intact in the open composer without rebasing.
          expect(final.editor).toBe(later);
          expect(screen.getByRole("button", { name: "Bind Repository revision 2" })).toBeVisible();
        } else {
          expect(final.editor).toBeNull();
        }
      }

      await act(async () => expectNoWcagViolations(container));
    },
    15000,
  );

  it.each(["known-lost", "lost-known", "known-known", "lost-lost"] as const)(
    "keeps Briefing Workspace cue neutral across overlapping mixed preflights until a fresh read (%s)",
    async (mode) => {
      const [alpha, bravo] = mode.split("-") as ["known" | "lost", "known" | "lost"];
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const service = invokeMock.getMockImplementation()!;
      let complete!: (r: unknown) => void;
      let fail!: (e: unknown) => void;
      const held = new Promise<unknown>((ok, no) => {
        complete = ok;
        fail = no;
      });
      const starts: string[] = [];
      const reads: unknown[] = [];
      const rows: unknown[] = [];
      const aRun = "99999999-9999-4999-8999-999999999999";
      const bRun = "88888888-8888-4888-8888-888888888888";
      const row = (projectId: string, run: string, at: number) => ({
        ...recentRow(
          run,
          at,
          { kind: "check_preflight", outcome: "verified" },
          projectId === N15_A ? "Alpha Project" : "Bravo Project",
        ),
        projectId,
      });

      invokeMock.mockImplementation((cmd, arg) => {
        if (cmd === "recent_receipts") {
          reads.push(arg);
          return Promise.resolve(recentPage({ receipts: rows.slice() }));
        }
        if (cmd === "preflight_project_checks") {
          const id = (arg as { projectId: string }).projectId;
          starts.push(id);
          if (id === N15_A) return held;
          if (bravo === "lost") return Promise.reject(new Error("no reply for Bravo"));
          rows.push(row(N15_B, bRun, 1_756_000_000_500));
        }
        return service(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByText("No Receipts yet.");
      const press = async (name: string | RegExp) => {
        const el = await screen.findByRole("button", { name });
        expect(el).toBeEnabled();
        await user.click(el);
      };

      await press("Projects");
      await press(/Alpha Project/i);
      await press("Preflight checks");
      await screen.findByRole("button", { name: "Preflighting…" });

      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
      );
      await press("Open Beacon link");
      await screen.findByRole("heading", { name: "Bravo Project" });

      await press("Preflight checks");
      if (bravo === "lost") {
        await screen.findByText("Beacon could not complete that local request.");
      } else {
        await screen.findByText(N15_B_COMMAND);
      }

      await press("Briefing");
      const look = () => ({
        cue: screen.queryByText(/Refresh Receipts to/)?.textContent ?? null,
        alerts: screen.queryAllByRole("alert").map((e) => e.textContent),
        reads: reads.length,
        stale: !!screen.queryByText("No Receipts yet."),
      });
      const before = look();

      await act(async () => {
        if (alpha === "known") {
          rows.push(row(N15_A, aRun, 1_756_000_000_300));
          complete(n15Receipt(N15_A, aRun, N15_A_COMMAND));
        } else {
          fail(new Error("no reply for Alpha"));
        }
        await held.catch(() => {});
      });

      const after = look();
      const known = "Preflight recorded. Refresh Receipts to update this list.";
      const unknown = "Preflight status unknown. Refresh Receipts to check.";
      expect(before.cue).toBe(bravo === "known" ? known : unknown);
      expect(after.cue).toBe(alpha === "known" && bravo === "known" ? known : unknown);
      expect(before.reads).toBe(1);
      expect(after.reads).toBe(1);
      expect(before.stale || after.stale).toBe(false);

      await press("Refresh Receipts");
      if (rows.length > 0) {
        await screen.findByRole("list", { name: "Recent Receipts" });
      } else {
        await screen.findByText("No Receipts yet.");
      }
      const fresh = {
        ...look(),
        alpha: !!screen.queryByTitle(aRun),
        bravo: !!screen.queryByTitle(bRun),
      };
      expect(starts).toEqual([N15_A, N15_B]);
      expect(reads).toEqual([{ window: 50 }, { window: 50 }]);
      expect(fresh.alpha).toBe(alpha === "known");
      expect(fresh.bravo).toBe(bravo === "known");
      expect(fresh.cue).toBeNull();
      await act(async () => expectNoWcagViolations(container));
    },
    15000,
  );
});
