import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { ProjectTeams } from "./ProjectTeams";
import type { TeamIneligibilityReason } from "./session";
import { expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  acceptedOrganization,
  inactiveResident,
  activeLocalModel,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
  n15Project,
  n15Repository,
  N15_A,
  N15_B,
  installN16ProjectAdapter,
  b12Team,
  installBcn300Adapter,
  openAlphaFromBriefing,
  openProjectByLink,
  bcn300Policy,
  alphaCharterRev2,
  createDeferred,
  linkLifecycleSampleAvailable,
  RECOVERY_WS2,
  RECOVERY_GAMMA,
  RECOVERY_ABSENT,
  RECOVERY_MISSION,
  fillAndSubmitProjectComposer,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  describe("saved Repository fields", () => {
    const ordinary = { name: "format", argv: ["cargo", "fmt"], workingDirectory: "." };
    const special = {
      name: "test",
      argv: ["cargo", " test ", " ", "x\ny", "test --locked"],
      workingDirectory: " dist ",
    };

    async function revise(checks = [ordinary, special], source = "/srv/repo") {
      const user = userEvent.setup();
      const repository = { ...n15Repository(N15_A, "unused"), source, declaredChecks: checks };
      const save = createDeferred<unknown>();
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "current_project_repository") return Promise.resolve(repository);
        if (cmd === "project_repository_history") return Promise.resolve([repository]);
        if (cmd === "bind_project_repository") return save.promise;
        return base(cmd, args);
      });
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      await click("Revise Repository Binding");
      const bind = () => screen.getByRole("button", { name: "Bind Repository revision 2" });
      async function submit(declaredChecks: typeof checks, expectedSource = source) {
        expect(bind()).toBeEnabled();
        await user.click(bind());
        expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "bind_project_repository")).toEqual([
          ["bind_project_repository", {
            projectId: N15_A, expectedCharterRevision: 1, expectedPriorRepositoryRevision: 1,
            draft: {
              sourceKind: "local_path", source: expectedSource, baseRevision: repository.baseRevision,
              declaredChecks,
            },
          }],
        ]);
      }
      return { user, click, bind, submit };
    }

    it("submits the trimmed, sorted declaration shown in Binding review after cancel and reopen", async () => {
      const { user, click, submit } = await revise([ordinary, special], "/srv/a\nb");
      const form = () => within(screen.getByRole("form", { name: "Bind Repository" }));
      const review = () => form().getByRole("region", { name: "Binding review" });
      const unchanged = "Source, pinned base and checks unchanged.";
      expect(review()).toHaveTextContent(unchanged);
      expect(review()).toHaveTextContent("Charter revision 1");
      expect(review()).not.toHaveTextContent(/Charter revision 1 →/);
      await user.type(screen.getByLabelText("Check 1 arguments"), "{Enter}--all");
      expect(review()).toHaveTextContent("Changed check format");
      expect(review()).toHaveTextContent("cargo fmt --all");
      await user.click(form().getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("region", { name: "Binding review" })).toBeNull();
      await click("Revise Repository Binding");
      expect(review()).toHaveTextContent(unchanged);
      await click("Replace check 2 arguments");
      const args = screen.getByLabelText("Check 2 arguments");
      expect(args).toHaveFocus();
      await user.keyboard(" cargo {Enter}  test --locked  {Enter}{Enter}--offline ");
      expect(args).toHaveFocus();
      fireEvent.change(screen.getByLabelText("Check 1 name"), { target: { value: "  verify " } });
      expect(review()).toHaveTextContent("Removed check format");
      expect(review()).toHaveTextContent("Added check verify");
      expect(review()).toHaveTextContent("Changed check test");
      expect(review()).toHaveTextContent(String.raw`cargo " test " " " "x\ny" "test --locked"`);
      expect(review()).toHaveTextContent('cargo "test --locked" --offline');
      expect(review()).toHaveTextContent('" dist "');
      expect(review()).not.toHaveTextContent(unchanged);
      expect(review()).not.toHaveTextContent(/Source changed|Pinned base changed/);
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "bind_project_repository")).toBe(false);
      await submit([
        { ...special, argv: ["cargo", "test --locked", "--offline"] },
        { ...ordinary, name: "verify" },
      ]);
    });

    it("keeps the second check byte for byte when only the first name changes", async () => {
      const { user, submit } = await revise();
      await user.type(screen.getByLabelText("Check 1 name"), "-next");
      await submit([{ ...ordinary, name: "format-next" }, special]);
    });

    it("keeps the original argument with its row across removal and Briefing", async () => {
      const normal = { ...ordinary, argv: ["x", "y"] };
      const multiline = { ...special, argv: ["x\ny"], workingDirectory: "." };
      const { click, submit } = await revise([normal, multiline]);
      expect(screen.getByLabelText("Check 1 arguments")).toHaveValue("x\ny");
      await click("Remove check 1");
      await click("Briefing");
      await click("Projects");
      await screen.findByRole("button", { name: "Bind Repository revision 2" });
      await submit([multiline]);
    });

    it("does not treat a saved space as a missing program or directory", async () => {
      const padded = { ...special, argv: [" "], workingDirectory: " " };
      const { user, submit } = await revise([padded]);
      await user.type(screen.getByLabelText("Check 1 name"), "-next");
      await submit([{ ...padded, name: "test-next" }]);
    });

    it("requires explicit replacement and keeps the separate saved directory", async () => {
      const { user, click, bind, submit } = await revise();
      expect(screen.queryByLabelText("Check 2 arguments")).toBeNull();
      expect(screen.getByText(String.raw`cargo " test " " " "x\ny" "test --locked"`)).toBeVisible();
      expect(screen.getByText('" dist "')).toBeVisible();
      await expectNoWcagViolations(document.body);
      await click("Replace check 2 arguments");
      expect(bind()).toBeDisabled();
      const field = screen.getByLabelText("Check 2 arguments");
      expect(field).toHaveValue("");
      expect(field).toHaveFocus();
      await user.type(field, "cargo{Enter}  test --locked  {Enter}");
      await submit([ordinary, { ...special, argv: ["cargo", "test --locked"] }]);
    });

    it("can cancel replacements and reopen the original source and directory", async () => {
      const source = "/srv/a\nb";
      const cr = { ...special, argv: ["tool", "x\ry"], workingDirectory: "one\rtwo" };
      const { user, click, bind, submit } = await revise([cr], source);
      await click("Replace repository source");
      await click("Replace check 1 working directory");
      expect(bind()).toBeDisabled();
      await user.click(within(screen.getByRole("form", { name: "Bind Repository" }))
        .getByRole("button", { name: "Cancel" }));
      await click("Revise Repository Binding");
      expect(screen.getByRole("button", { name: "Replace repository source" })).toBeVisible();
      await user.type(screen.getByLabelText("Check 1 name"), "-next");
      await submit([{ ...cr, name: "test-next" }]);
    });

    it("allows replacing only the source and directory and leaves the arguments alone", async () => {
      const { user, click, submit } = await revise([special], "/srv/a\rb");
      await click("Replace repository source");
      await user.type(screen.getByLabelText("Repository source"), "/srv/other");
      await click("Replace check 1 working directory");
      await user.type(screen.getByLabelText("Check 1 working directory"), "  src  ");
      await submit([{ ...special, workingDirectory: "src" }], "/srv/other");
    });
  });

  it.each([
    "save first", "Team first", "save already refused", "same action",
    "reply lost", "reply unavailable", "reply untyped",
  ] as const)(
    "keeps independent feedback on the current Repository draft (%s)",
    async (order) => {
      const user = userEvent.setup();
      const first = createDeferred<unknown>();
      const second = createDeferred<unknown>();
      const sameAction = order === "same action";
      const stale = "This binding changed. Reload the current revision before binding.";
      const latest = sameAction
        ? "Change the source, the base revision, or a declared check before binding."
        : "Beacon could not verify Resident configuration state.";
      const calls: string[] = [];
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "bind_project_repository" || cmd === "resident_configurations") {
          calls.push(cmd);
          return calls.length === 1 ? first.promise : second.promise;
        }
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Repository Binding");
      const draft = screen.getByLabelText("Check 1 arguments");
      await user.clear(draft);
      await user.type(draft, "Retain this draft");
      const bind = "Bind Repository revision 2";
      await click(bind);
      await refuseBravo(user);
      expect(calls).toEqual(["bind_project_repository"]);
      const rejectSave = () => act(async () => {
        if (order === "reply lost") first.reject(new Error("transport interrupted"));
        else if (order === "reply unavailable") first.reject({ code: "local_request_failed" });
        else if (order === "reply untyped") first.reject("interrupted");
        else first.reject({ code: "stale_project_repository", message: "controlled refusal" });
        await first.promise.catch(() => {});
      });
      if (order === "save already refused") {
        await rejectSave();
        expect(screen.getByText(stale)).toBeVisible();
      }
      await click(sameAction ? bind : "Form Team");
      expect(calls).toEqual([
        "bind_project_repository",
        sameAction ? "bind_project_repository" : "resident_configurations",
      ]);
      if (order === "save first") await rejectSave();
      await act(async () => {
        second.reject({
          code: sameAction ? "unchanged_project_repository" : "resident_configuration_unavailable",
          message: "controlled refusal",
        });
        await second.promise.catch(() => {});
      });
      if (order !== "save first" && order !== "save already refused") await rejectSave();
      expect(screen.getByRole("alert")).toHaveTextContent(latest);
      expect(screen.getByLabelText("Check 1 arguments")).toBe(draft);
      expect(draft).toHaveValue("Retain this draft");
      expect(screen.queryByLabelText("Team name")).toBeNull();
      await act(async () => expectNoWcagViolations(document.body));
      if (sameAction) {
        expect(screen.queryByText(stale)).toBeNull();
      } else {
        const kept = order.startsWith("reply ")
          ? "Beacon could not confirm whether the Repository binding was saved."
          : stale;
        expect(screen.getByText(kept)).toBeVisible();
        expect(screen.getByText(kept)).toHaveAttribute("role", "status");
        await click("Cancel");
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(screen.queryByText(latest)).toBeNull();
        expect(screen.queryByText(kept)).toBeNull();
      }
      expect(calls).toHaveLength(2);
    },
    15000,
  );

  it.each(["save first", "read first"] as const)(
    "keeps independent feedback on Briefing and clears just the recovered read (%s)",
    async (order) => {
      const user = userEvent.setup();
      const save = createDeferred<unknown>();
      const read = createDeferred<unknown>();
      const savedMessage = "Choose a timeout from 1 to 1,440 minutes.";
      const readMessage = "Beacon could not complete that local request.";
      let reads = 0;
      let saves = 0;
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "live_data_encryption_status") {
          reads += 1;
          if (reads === 1) return Promise.reject(new Error("first read unavailable"));
          if (reads === 2) return read.promise;
        }
        if (cmd === "set_session_timeout") {
          saves += 1;
          return save.promise;
        }
        return base(cmd, args);
      });
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      const recheck = await screen.findByRole("button", { name: "Recheck" });
      await user.click(screen.getByRole("button", { name: "Save timeout" }));
      await user.click(recheck);
      expect([saves, reads]).toEqual([1, 2]);
      const rejectSave = () => act(async () => {
        save.reject({ code: "invalid_session_timeout", message: "controlled refusal" });
        await save.promise.catch(() => {});
      });
      if (order === "save first") await rejectSave();
      await act(async () => {
        read.reject(new Error("second read unavailable"));
        await read.promise.catch(() => {});
      });
      if (order === "read first") await rejectSave();
      expect(screen.getByText(readMessage)).toBeVisible();
      expect(screen.getByText(savedMessage)).toBeVisible();
      await act(async () => expectNoWcagViolations(document.body));
      await user.click(screen.getByRole("button", { name: "Recheck" }));
      expect([saves, reads]).toEqual([1, 3]);
      expect(screen.queryByText(readMessage)).toBeNull();
      expect(screen.getByText(savedMessage)).toBeVisible();
    },
    15000,
  );

  it.each([
    ["before", "ready"],
    ["before", "failed"],
    ["after", "ready"],
    ["after", "failed"],
  ] as const)(
    "keeps a newer Team request when a Repository is saved %s its reply (%s)",
    async (order, result) => {
      const user = userEvent.setup();
      const { configuration, resident } = projectEditorFixture();
      const saved = createDeferred<unknown>();
      const prepared = createDeferred<unknown>();
      const command = "bind_project_repository";
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "residents") return Promise.resolve([resident]);
        if (cmd === "resident_configurations") return prepared.promise;
        if (cmd === command) return saved.promise;
        return base(cmd, args);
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
      await refuseBravo(user);
      await click("Form Team");
      const sequence = () => invokeMock.mock.calls.map(([cmd]) => cmd)
        .filter((cmd) => cmd === command || cmd === "resident_configurations" || cmd === "form_team");
      expect(sequence()).toEqual([command, "resident_configurations"]);
      const confirm = () => act(async () => {
        saved.resolve({ ...n15Repository(N15_A, "Updated"), revision: 2, authoredAtMs: 302 });
        await saved.promise;
      });
      if (order === "before") await confirm();
      await act(async () => {
        if (result === "ready") prepared.resolve([configuration]);
        else prepared.reject({ code: "resident_configuration_unavailable" });
        await prepared.promise.catch(() => {});
      });
      if (order === "after") await confirm();
      expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
      expect(field).not.toBeInTheDocument();
      await act(async () => expectNoWcagViolations(document.body));
      if (result === "ready") {
        expect(screen.getByLabelText("Team name")).toBeVisible();
        expect(screen.getByRole("checkbox", { name: "Northstar — lead" })).toBeEnabled();
      } else {
        expect(screen.getByRole("alert")).toHaveTextContent("Beacon could not verify Resident configuration state.");
      }
      expect(sequence()).toEqual([command, "resident_configurations"]);
    },
    15000,
  );

  it.each(["Enter", "Space", "Tab away", "failed", "pointer"] as const)(
    "preserves keyboard position through an eligibility recheck (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const { configuration } = projectEditorFixture();
      const refresh = createDeferred<unknown>();
      let calls = 0;
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "resident_configurations") {
          calls += 1;
          return calls === 1 ? Promise.resolve([configuration]) : refresh.promise;
        }
        return base(cmd, args);
      });
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Form Team" }));
      const name = await screen.findByLabelText("Team name");
      await user.type(name, "Kept draft");
      const recheck = screen.getByRole("button", { name: "Recheck eligibility" });
      if (mode === "pointer") {
        await user.click(recheck);
        expect(recheck).toBeDisabled();
      } else {
        recheck.focus();
        await user.keyboard(mode === "Space" ? " " : "{Enter}");
        expect(recheck).toHaveFocus();
        expect(recheck).toHaveAttribute("aria-disabled", "true");
        expect(recheck).not.toBeDisabled();
        await user.keyboard("{Enter}{Enter} ");
        if (mode === "Tab away") await user.tab();
      }
      expect(calls).toBe(2);
      expect(screen.getByText(/Checking Resident eligibility/)).toBeVisible();
      const target = document.activeElement;
      if (mode === "Tab away") expect(target).not.toBe(recheck);
      await act(async () => {
        if (mode === "failed") refresh.reject(new Error("read interrupted"));
        else refresh.resolve([configuration]);
        await refresh.promise.catch(() => {});
      });
      expect(name).toHaveValue("Kept draft");
      expect(calls).toBe(2);
      expect(screen.getByRole("button", { name: "Recheck eligibility" })).toBe(recheck);
      expect(recheck).toBeEnabled();
      expect(recheck).not.toHaveAttribute("aria-disabled", "true");
      expect(document.activeElement).toBe(target);
      expect(screen.getByText(mode === "failed" ? /could not check Resident eligibility/ : /Eligibility updated/)).toBeVisible();
      await act(async () => expectNoWcagViolations(document.body));
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "form_team")).toBe(false);
    },
    15000,
  );

  function projectEditorFixture() {
    const resident = {
      ...inactiveResident,
      displayName: "Northstar",
      lifecycle: "active",
      latestDecisionId: RECOVERY_GAMMA,
      updatedAtMs: 110,
    };
    const configuration = {
      id: RECOVERY_ABSENT,
      workspaceId: resident.workspaceId,
      residentId: resident.id,
      state: "configured",
      binding: {
        activationId: activeLocalModel.id,
        capabilities: ["work.create_mission"],
        budgetBoundary: "no_spend",
      },
      predecessorId: null,
      decidedAtMs: 124,
      eligibleForTeam: true,
      ineligibilityReasons: [],
    };
    const team = {
      ...b12Team(N15_A, "Alpha Team"),
      members: [{
        residentId: resident.id,
        formationConfigurationId: configuration.id,
        currentConfigurationId: configuration.id,
        eligibleNow: true,
        ineligibilityReasons: [],
      }],
    };
    const mission = {
      id: RECOVERY_MISSION,
      workspaceId: resident.workspaceId,
      projectId: N15_A,
      teamId: team.id,
      charterRevision: 1,
      desiredOutcome: "Measure the workshop correction",
      successConditions: ["Record the correction"],
      constraints: [],
      prohibitions: [],
      lifecycle: "admitted",
      admittedBy: "operator",
      admittedAtMs: 126,
      members: [{ residentId: resident.id, admissionConfigurationId: configuration.id }],
    };
    return { resident, configuration, team, mission };
  }

  async function refuseBravo(user: ReturnType<typeof userEvent.setup>) {
    const link = screen.getByLabelText("Beacon link");
    await user.clear(link);
    await user.type(link, `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    await screen.findByText("Beacon could not open the Project named by that link.");
  }

  it.each(["before", "after"] as const)(
    "protects a submitted Repository draft when older Team preparation resolves %s the refusal",
    async (order) => {
      const user = userEvent.setup();
      const { configuration } = projectEditorFixture();
      const message = "This binding changed.";
      const preparation = createDeferred<unknown>();
      const save = createDeferred<unknown>();
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "resident_configurations") return preparation.promise;
        if (cmd === "bind_project_repository") return save.promise;
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Repository Binding");
      const field = screen.getByLabelText("Check 1 arguments");
      await user.clear(field);
      await user.type(field, "Keep my submitted text");
      await click("Form Team");
      expect(count("resident_configurations")).toBe(1);
      await refuseBravo(user);
      // No more typing. Submission itself is the new intent.
      await click("Bind Repository revision 2");
      expect(count("bind_project_repository")).toBe(1);
      const resolveTeam = () => act(async () => {
        preparation.resolve([configuration]);
        await preparation.promise;
      });
      if (order === "before") await resolveTeam();
      await act(async () => {
        save.reject({ code: "stale_project_repository", message });
        await save.promise.catch(() => {});
      });
      if (order === "after") {
        expect(screen.getByRole("alert")).toHaveTextContent(message);
        await resolveTeam();
      }
      expect(screen.queryByLabelText("Team name")).toBeNull();
      expect(screen.getByLabelText("Check 1 arguments")).toBe(field);
      expect(field).toHaveValue("Keep my submitted text");
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(count("bind_project_repository")).toBe(1);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each(["retry", "preparation", "failed preparation"] as const)(
    "preserves an active Repository draft through Team %s",
    async (mode) => {
      const user = userEvent.setup();
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      const { configuration } = projectEditorFixture();
      const preparation = createDeferred<unknown>();
      let reads = 0;
      let preparations = 0;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "resident_configurations") {
          preparations += 1;
          return preparation.promise;
        }
        if (cmd === "teams") {
          reads += 1;
          if (mode === "retry" && reads === 1) return Promise.reject(new Error("unavailable"));
          return Promise.resolve([]);
        }
        if (cmd === "project" && (args as { projectId: string }).projectId === N15_B) {
          return Promise.reject({ code: "project_not_found", message: "unavailable" });
        }
        return base(cmd, args);
      });
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
      if (mode !== "retry") {
        await user.click(screen.getByRole("button", { name: "Form Team" }));
        await refuseBravo(user);
      }
      const field = screen.getByLabelText("Check 1 arguments");
      await user.clear(field);
      await user.type(field, "Still editing");
      if (mode === "retry") {
        await user.click((await screen.findAllByRole("button", { name: "Retry Teams and Missions" }))[0]);
        await screen.findByText("No Teams have been formed for this Project.");
      } else {
        await act(async () => {
          if (mode === "preparation") preparation.resolve([configuration]);
          else preparation.reject(new Error("unavailable"));
          await preparation.promise.catch(() => {});
        });
        expect(field).toHaveFocus();
      }
      expect(reads).toBe(mode === "retry" ? 2 : 1);
      expect(preparations).toBe(mode === "retry" ? 0 : 1);
      expect(screen.getByLabelText("Check 1 arguments")).toBe(field);
      expect(field).toHaveValue("Still editing");
      expect(screen.queryByLabelText("Team name")).toBeNull();
      if (mode === "retry") expect(screen.queryByRole("alert")).toBeNull();
      else expect(screen.getByRole("alert")).toHaveTextContent("That Project is no longer available in this Workspace.");
      await act(async () => expectNoWcagViolations(document.body));
    },
  );

  it.each(["suspend", "reactivate"] as const)(
    "rechecks the open Team form after a Resident change in Briefing (%s)",
    async (change) => {
      const user = userEvent.setup();
      const { resident, configuration } = projectEditorFixture();
      const suspended = {
        ...resident, lifecycle: "suspended", updatedAtMs: 130, latestDecisionId: N15_B,
      };
      const suspending = change === "suspend";
      let active = suspending;
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      const member = () => screen.queryByRole("checkbox", { name: "Northstar — lead" });
      const action = () => screen.getByRole("button", { name: "Form Team" });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "residents") return Promise.resolve([active ? resident : suspended]);
        if (cmd === change + "_resident") {
          active = !suspending;
          return Promise.resolve(active ? resident : suspended);
        }
        if (cmd === "resident_configurations") return Promise.resolve([active ? configuration : {
          ...configuration, eligibleForTeam: false, ineligibilityReasons: ["resident_suspended"],
        }]);
        return base(cmd, args);
      });
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      await click("Form Team");
      const name = "Retain this name";
      await user.type(await screen.findByLabelText("Team name"), name);
      if (suspending) {
        await user.click(member()!);
        expect(action()).toBeEnabled();
      } else {
        expect(screen.getByText(/No Resident is currently eligible/)).toBeVisible();
      }
      await click("Briefing");
      const roster = screen.getByRole("list", { name: "Resident roster" });
      await user.click(within(roster).getByRole("button", { name: suspending ? "Suspend" : "Reactivate" }));
      await within(roster).findByText(suspending ? "suspended" : "active");
      await click("Projects");
      expect(screen.getByLabelText("Team name")).toHaveValue(name);
      if (suspending) {
        expect(member()).toBeNull();
        expect(action()).toBeDisabled();
        expect(await screen.findByText(/No Resident is currently eligible/)).toBeVisible();
        fireEvent.submit(screen.getByRole("form", { name: "Form Team" }));
      } else {
        expect(await screen.findByRole("checkbox", { name: "Northstar — lead" })).not.toBeChecked();
        expect(screen.queryByText(/No Resident is currently eligible/)).toBeNull();
        await user.click(member()!);
        expect(action()).toBeEnabled();
      }
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "resident_configurations")).toHaveLength(2);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "form_team")).toHaveLength(0);
      await act(async () => expectNoWcagViolations(document.body));
    },
  );

  it.each(["rejected", "selection changed", "new configuration", "cancel", "two returns"] as const)(
    "ties a Team eligibility recheck to its returning draft (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const { resident, configuration } = projectEditorFixture();
      const repeat = createDeferred<unknown>();
      const next = { ...configuration, id: N15_B, predecessorId: configuration.id, decidedAtMs: 131 };
      let reads = 0;
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "residents") return Promise.resolve([resident]);
        if (cmd === "resident_configurations") {
          reads += 1;
          if (reads === 2) return repeat.promise;
          return Promise.resolve([reads === 1 ? configuration : next]);
        }
        if (cmd === "form_team") return Promise.reject({ code: "team_unavailable" });
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      const member = () => screen.queryByRole("checkbox", { name: "Northstar — lead" });
      const action = () => screen.getByRole("button", { name: "Form Team" });
      const form = () => screen.getByRole("form", { name: "Form Team" });
      const selection = () => within(form()).queryByRole("list", { name: "Selected members" });
      const writes = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "form_team");
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      await click("Form Team");
      await user.type(await screen.findByLabelText("Team name"), "Kept");
      expect(selection()).toBeNull();
      await user.click(member()!);
      expect(selection()).toHaveTextContent(configuration.id);
      expect(selection()).toHaveTextContent(resident.id);
      expect(selection()).toHaveTextContent("work.create_mission");
      expect(action()).toBeEnabled();
      const link = screen.getByLabelText("Beacon link");
      await user.type(link, `beacon:/${acceptedOrganization.workspaceId}/briefing`);
      await click("Open Beacon link");
      await screen.findByRole("heading", { name: "Briefing" });
      await click("Projects");
      expect(action()).toBeDisabled();
      expect(member()).toBeNull();
      expect(selection()).toBeNull();
      expect(screen.getByText(/Checking Resident eligibility/)).toBeVisible();
      expect(screen.queryByText(/No Resident is currently eligible/)).toBeNull();
      fireEvent.submit(form());
      expect(writes()).toHaveLength(0);
      await user.type(screen.getByLabelText("Team name"), " draft");
      expect(reads).toBe(2);
      if (mode === "cancel") {
        await user.click(within(form()).getByRole("button", { name: "Cancel" }));
        await click("Form Team");
        await user.type(await screen.findByLabelText("Team name"), "New draft");
      } else if (mode === "two returns") {
        await click("Briefing");
        await click("Projects");
        expect(member()).toBeChecked();
        expect(selection()).toHaveTextContent(next.id);
        expect(selection()).not.toHaveTextContent(configuration.id);
        expect(selection()).toHaveTextContent(resident.id);
      }
      await act(async () => {
        if (mode === "rejected") repeat.reject(new Error("read unavailable"));
        else repeat.resolve(mode === "new configuration" ? [next] : []);
        await repeat.promise.catch(() => {});
      });
      expect(writes()).toHaveLength(0);
      expect(screen.getByLabelText("Team name")).toHaveValue(mode === "cancel" ? "New draft" : "Kept draft");
      if (mode === "cancel") {
        expect(member()).not.toBeChecked();
        expect(selection()).toBeNull();
        expect(action()).toBeDisabled();
        await act(async () => expectNoWcagViolations(document.body));
        return;
      }
      if (mode === "selection changed") {
        expect(selection()).toBeNull();
        expect(member()).toBeNull();
        expect(screen.getByText(/No Resident is currently eligible/)).toBeVisible();
        expect(action()).toBeDisabled();
        fireEvent.submit(form());
        expect(writes()).toHaveLength(0);
        await act(async () => expectNoWcagViolations(document.body));
        return;
      }
      if (mode === "rejected") {
        expect(selection()).toBeNull();
        expect(member()).toBeNull();
        expect(screen.getByText(/could not check Resident eligibility/)).toBeVisible();
        expect(screen.queryByText(/No Resident is currently eligible/)).toBeNull();
        expect(action()).toBeDisabled();
        fireEvent.submit(form());
        expect(writes()).toHaveLength(0);
        await click("Recheck eligibility");
      }
      expect(member()).toBeChecked();
      expect(selection()).toHaveTextContent(next.id);
      expect(selection()).not.toHaveTextContent(configuration.id);
      expect(selection()).toHaveTextContent(resident.id);
      expect(action()).toBeEnabled();
      expect(writes()).toHaveLength(0);
      await user.click(action());
      expect(writes()).toEqual([["form_team", { draft: {
        projectId: N15_A, name: "Kept draft",
        members: [{ residentId: resident.id, expectedConfigurationId: next.id }],
      } }]]);
      await act(async () => expectNoWcagViolations(document.body));
    },
  );

  it("shows exactly the ordered Team draft for same-name Residents and missing labels", async () => {
    const user = userEvent.setup();
    const { resident, configuration } = projectEditorFixture();
    const other = { ...resident, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" };
    const configs = [
      configuration,
      { ...configuration, id: N15_B, residentId: other.id,
        binding: { ...configuration.binding, capabilities: ["artifact.evaluate"] } },
      { ...configuration, id: RECOVERY_GAMMA, residentId: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
    ].sort((a, b) => a.residentId.localeCompare(b.residentId));
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "residents") return Promise.resolve([other, resident]);
      if (cmd === "resident_configurations") return Promise.resolve(configs);
      if (cmd === "form_team") return Promise.reject({ code: "team_unavailable" });
      return base(cmd, args);
    });
    render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    await user.click(await screen.findByRole("button", { name: "Form Team" }));
    const form = within(await screen.findByRole("form", { name: "Form Team" }));
    await user.type(form.getByLabelText("Team name"), "Autumn desk");
    const boxes = await form.findAllByRole("checkbox");
    expect(boxes).toHaveLength(3);
    for (const [i, box] of boxes.entries()) {
      expect(box).toHaveAccessibleName(new RegExp(configs[i].residentId));
    }
    boxes[2].focus();
    await user.keyboard(" ");
    expect(boxes[2]).toBeChecked();
    for (const box of [boxes[1], boxes[0]]) await user.click(box);
    const selection = () => within(form.getByRole("list", { name: "Selected members" })).getAllByRole("listitem");
    const items = selection();
    expect(items).toHaveLength(3);
    for (const [i, row] of items.entries()) {
      expect(row).toHaveTextContent(configs[i].residentId);
      expect(row).toHaveTextContent(configs[i].id);
      expect(row).toHaveTextContent(configs[i].binding.capabilities[0]);
      if (configs[i].residentId.startsWith("ffffffff")) expect(row).not.toHaveTextContent("Northstar");
      else expect(row).toHaveTextContent("Northstar — lead");
    }
    await act(async () => expectNoWcagViolations(document.body));
    await user.click(boxes[1]);
    expect(selection()).toHaveLength(2);
    expect(form.queryByText(configs[1].id)).toBeNull();
    const writes = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "form_team");
    expect(writes()).toHaveLength(0);
    await user.click(form.getByRole("button", { name: "Form Team" }));
    expect(writes()).toEqual([["form_team", { draft: {
      projectId: N15_A, name: "Autumn desk", members: [configs[0], configs[2]].map((c) => ({
        residentId: c.residentId, expectedConfigurationId: c.id,
      })),
    } }]]);
  });

  function secondTeam(name: string) {
    const team = b12Team(N15_A, name);
    return {
      ...team, id: "44444444-4444-4444-8444-444444444444", formedAtMs: 126,
      // The Resident is still eligible after a configuration change since formation.
      members: [{ ...team.members[0], currentConfigurationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
    };
  }

  function missionChoice(choice: { name: string; id: string }) {
    return screen.getByRole("radio", { name: `${choice.name} ${choice.id}` });
  }

  function selectedRoster() {
    return screen.getByRole("region", { name: "Selected Team roster" });
  }

  it("moves between same-named Mission Teams without submitting and binds the chosen roster", async () => {
    const user = userEvent.setup();
    const { team, mission } = projectEditorFixture();
    const other = secondTeam(team.name);
    // Distinct only at the last digit and deliberately out of alphabetical order.
    const firstMember = other.members[0];
    const lastMember = {
      ...firstMember,
      residentId: "88888888-8888-4888-8888-888888888887",
      formationConfigurationId: "77777777-7777-4777-8777-777777777787",
      currentConfigurationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9",
    };
    other.members.push(lastMember);
    const writes = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "admit_mission");
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "teams") return Promise.resolve([team, other]);
      if (cmd === "admit_mission") return Promise.reject({ code: "stale_mission_team" });
      return base(cmd, args);
    });
    render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    const admit = () => screen.getByRole("button", { name: "Admit Mission" });
    await user.click(admit());
    const first = missionChoice(team);
    const second = missionChoice(other);
    const outcome = screen.getByLabelText("Desired outcome");
    await user.type(screen.getByLabelText("Success conditions"), mission.successConditions[0]);
    await user.type(outcome, mission.desiredOutcome);
    expect(admit()).toBeDisabled();
    expect(first).not.toBeChecked();
    expect(second).not.toBeChecked();
    expect(screen.queryByRole("region", { name: "Selected Team roster" })).toBeNull();
    const callsBeforeSelection = invokeMock.mock.calls.length;
    await user.click(within(screen.getByRole("group", { name: "Mission Team" })).getByText(other.id));
    expect(second).toBeChecked();
    await user.tab();
    expect(outcome).toHaveFocus();
    await user.tab({ shift: true });
    expect(second).toHaveFocus();
    // WebKit can move focus past the visible end of the list. Reveal the whole labelled row.
    const revealFirst = vi.fn();
    const revealSecond = vi.fn();
    Object.defineProperty(first.closest("label")!, "scrollIntoView", { value: revealFirst });
    Object.defineProperty(second.closest("label")!, "scrollIntoView", { value: revealSecond });
    await user.keyboard("{ArrowUp}");
    expect(first).toHaveFocus();
    expect(first).toBeChecked();
    expect(second).not.toBeChecked();
    const single = selectedRoster();
    expect(single).toBeVisible();
    expect(single).toHaveTextContent(team.id);
    expect(single).toHaveTextContent(/1 member(?!s)/);
    expect(single).toHaveTextContent(team.members[0].residentId);
    expect(single).toHaveTextContent(team.members[0].currentConfigurationId);
    expect(single).not.toHaveTextContent("At formation");
    expect(single).not.toHaveTextContent(other.id);
    expect(single).not.toHaveTextContent(firstMember.residentId);
    expect(revealFirst).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(revealSecond).not.toHaveBeenCalled();
    await user.keyboard("{ArrowDown}");
    expect(second).toHaveFocus();
    expect(second).toBeChecked();
    expect(first).not.toBeChecked();
    const pair = selectedRoster();
    expect(pair).toBeVisible();
    expect(pair).toHaveTextContent(other.id);
    expect(pair).toHaveTextContent("2 members");
    expect(pair).not.toHaveTextContent(team.id);
    expect(pair).not.toHaveTextContent(team.members[0].residentId);
    const list = within(pair).getByRole("list");
    expect(list.tagName).toBe("OL");
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    for (const [index, member] of [firstMember, lastMember].entries()) {
      expect(rows[index]).toBeVisible();
      expect(rows[index]).toHaveTextContent(member.residentId);
      expect(rows[index]).toHaveTextContent(new RegExp(`Current configuration\\D*${member.currentConfigurationId}`));
      expect(rows[index]).toHaveTextContent(new RegExp(`At formation\\D*${member.formationConfigurationId}`));
    }
    expect(revealSecond).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    await user.tab();
    expect(outcome).toHaveFocus();
    expect(outcome).toHaveValue(mission.desiredOutcome);
    // user-event selects the full textarea on Tab. Move the caret before adding to the draft.
    await user.keyboard("{End}!");
    expect(outcome).toHaveValue(mission.desiredOutcome + "!");
    const sessionCalls = ["session_status", "platform_session_monitor_status", "record_operator_activity"];
    expect(invokeMock.mock.calls.slice(callsBeforeSelection).filter(([cmd]) => !sessionCalls.includes(cmd))).toEqual([]);
    expect(writes()).toHaveLength(0);
    await act(async () => expectNoWcagViolations(document.body));
    await user.click(admit());
    expect(writes()).toEqual([["admit_mission", { draft: {
      projectId: N15_A, expectedCharterRevision: 1, teamId: other.id,
      desiredOutcome: mission.desiredOutcome + "!", successConditions: mission.successConditions,
      constraints: [], prohibitions: [],
      members: [
        { residentId: firstMember.residentId, expectedConfigurationId: firstMember.currentConfigurationId },
        { residentId: lastMember.residentId, expectedConfigurationId: lastMember.currentConfigurationId },
      ],
    } }]]);
    expect(second).toBeChecked();
  });

  it("explains saved Team eligibility from the existing Project reading", async () => {
    const user = userEvent.setup();
    const { team, resident } = projectEditorFixture();
    const member = {
      ...team.members[0],
      currentConfigurationId: N15_B,
      eligibleNow: false,
      ineligibilityReasons: ["configuration_cleared"] satisfies TeamIneligibilityReason[],
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "teams") return Promise.resolve([{ ...team, members: [member] }]);
      if (cmd === "resident_configurations") return Promise.resolve([]);
      if (cmd === "residents") return Promise.resolve([resident]);
      return base(cmd, args);
    });
    const { container } = render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    const roster = within(await screen.findByRole("region", { name: "Teams" }));
    const note = await screen.findByText(/No Team is currently eligible/);
    expect(note).toHaveTextContent(/Inspect Team/);
    expect(note).not.toHaveTextContent(/Restore every member/);
    const inspect = roster.getByRole("button", { name: "Inspect Team " + team.name + " " + team.id });
    expect(roster.queryByText(member.currentConfigurationId)).toBeNull();
    invokeMock.mockClear();
    inspect.focus();
    await user.keyboard("{Enter}");
    expect(inspect).toHaveAttribute("aria-expanded", "true");
    expect(inspect).toHaveFocus();
    expect(roster.getByText("Formation configuration ID")).toBeVisible();
    expect(roster.getByText(member.formationConfigurationId)).toBeVisible();
    expect(roster.getByText("Latest decision ID")).toBeVisible();
    expect(roster.getByText(member.currentConfigurationId)).toBeVisible();
    expect(roster.getByText(/configuration cleared/)).toBeVisible();
    expect(roster.queryByText("Eligible for Mission admission")).toBeNull();
    expect(screen.getByRole("button", { name: "Admit Mission" })).toBeDisabled();
    expect(invokeMock).not.toHaveBeenCalled();
    vi.useRealTimers();
    await expectNoWcagViolations(container);
    await user.keyboard(" ");
    expect(inspect).toHaveAttribute("aria-expanded", "false");
    expect(roster.queryByText("Latest decision ID")).toBeNull();

    await user.click(roster.getByRole("button", { name: "Form Team" }));
    const form = within(await roster.findByRole("form", { name: "Form Team" }));
    expect(roster.queryByRole("button", { name: /Inspect Team/ })).toBeNull();
    expect(screen.getByText(/No Team is currently eligible/)).not.toHaveTextContent(/Inspect Team/);
    await user.click(form.getByRole("button", { name: "Cancel" }));
    expect(await roster.findByRole("button", { name: /Inspect Team/ })).toBeVisible();
    expect(screen.getByText(/No Team is currently eligible/)).toHaveTextContent(/Inspect Team/);
    expect(screen.getByRole("button", { name: "Admit Mission" })).toBeDisabled();
  });

  it("keeps saved Team eligibility tied to the ordered members across duplicate names and stale reads", async () => {
    const user = userEvent.setup();
    const fixture = projectEditorFixture();
    const team = { ...fixture.team, formedBy: "operator" as const };
    const resident = { ...fixture.resident, lifecycle: "active" as const };
    const second = { ...resident, id: N15_B };
    const members = [
      { ...team.members[0], currentConfigurationId: RECOVERY_GAMMA },
      {
        residentId: second.id,
        formationConfigurationId: N15_A,
        currentConfigurationId: RECOVERY_MISSION,
        eligibleNow: false,
        ineligibilityReasons: ["resident_suspended", "model_activation_unavailable"] satisfies TeamIneligibilityReason[],
      },
    ];
    const sameName = { ...team, id: RECOVERY_WS2 };
    const view = (teamsCurrent: boolean, readFailure = "") => (
      <ProjectTeams teams={[sameName, { ...team, members }]} projectId={N15_A} residents={[second, resident]}
        teamsCurrent={teamsCurrent} readFailure={readFailure} draft={null} busy={false}
        onRetryRead={vi.fn()} onOpenComposer={vi.fn()} onCancel={vi.fn()} onSubmit={vi.fn()} />
    );
    const { container, rerender } = render(view(true));
    const inspect = screen.getByRole("button", { name: "Inspect Team " + team.name + " " + team.id });
    const other = screen.getByRole("button", { name: "Inspect Team " + sameName.name + " " + sameName.id });
    await user.click(inspect);
    expect(other).toHaveAttribute("aria-expanded", "false");
    const group = within(inspect.closest("article")!);
    const rows = group.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    for (const [i, row] of rows.entries()) {
      expect(row).toHaveTextContent("Northstar");
      expect(row).toHaveTextContent(members[i].residentId);
      expect(row).toHaveTextContent(members[i].formationConfigurationId);
      expect(row).toHaveTextContent(members[i].currentConfigurationId);
    }
    expect(rows[0]).toHaveTextContent("Eligible for Mission admission");
    expect(rows[0]).toHaveTextContent(/changed since formation/i);
    expect(rows[1]).toHaveTextContent(/Resident suspended.*bound model activation unavailable/);
    expect(rows[1]).not.toHaveTextContent("Eligible for Mission admission");
    await expectNoWcagViolations(container);
    for (const [current, failure] of [[false, ""], [false, "Read failed"], [true, "Read failed"]] as const) {
      rerender(view(current, failure));
      expect(group.getByText(members[1].formationConfigurationId)).toBeVisible();
      expect(group.queryByText("Latest decision ID")).toBeNull();
      expect(group.queryByText(/Resident suspended/)).toBeNull();
      expect(group.queryByText("Eligible for Mission admission")).toBeNull();
      expect(group.queryByText(RECOVERY_GAMMA)).toBeNull();
      expect(group.queryByText(RECOVERY_MISSION)).toBeNull();
      expect(group.queryByText(/needs configuration attention/)).toBeNull();
    }
    rerender(view(true));
    expect(group.getByText(RECOVERY_MISSION)).toBeVisible();
    await user.click(other);
    const unchanged = within(other.closest("article")!);
    expect(unchanged.getByText(/unchanged since formation/i)).toBeVisible();
    expect(unchanged.getAllByText(team.members[0].formationConfigurationId)).toHaveLength(2);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("keeps the Team roster without a stale warning while rechecking a reactivated Resident", async () => {
    const user = userEvent.setup();
    const { team, resident } = projectEditorFixture();
    const suspended = { ...resident, lifecycle: "suspended", latestDecisionId: N15_B, updatedAtMs: 130 };
    const ineligible = { ...team, members: team.members.map((member) => ({
      ...member,
      eligibleNow: false,
      ineligibilityReasons: ["resident_suspended"] satisfies TeamIneligibilityReason[],
    })) };
    const refresh = createDeferred<unknown>();
    let active = false;
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "residents") return Promise.resolve([active ? resident : suspended]);
      if (cmd === "reactivate_resident") {
        active = true;
        return Promise.resolve({ ...resident, updatedAtMs: 140 });
      }
      if (cmd === "teams") return active ? refresh.promise : Promise.resolve([ineligible]);
      return base(cmd, args);
    });
    const teams = () => within(screen.getByRole("region", { name: "Teams" }));
    const admit = () => screen.getByRole("button", { name: "Admit Mission" });
    const warning = /needs configuration attention/;
    render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    expect(teams().getByText(warning)).toBeVisible();
    expect(admit()).toBeDisabled();
    await act(async () => expectNoWcagViolations(document.body));

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    const roster = within(screen.getByRole("list", { name: "Resident roster" }));
    await user.click(roster.getByRole("button", { name: "Reactivate" }));
    expect(await roster.findByText("active")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Projects" }));
    expect(teams().getByText(team.name)).toBeVisible();
    expect(teams().getByText(resident.displayName)).toBeVisible();
    expect(teams().queryByText(warning)).toBeNull();
    expect(teams().getByText("Checking Team member eligibility…")).toBeVisible();
    expect(admit()).toBeDisabled();
    await act(async () => expectNoWcagViolations(document.body));

    await act(async () => {
      refresh.resolve([team]);
      await refresh.promise;
    });
    expect(teams().getByText(team.name)).toBeVisible();
    expect(teams().getByText(resident.displayName)).toBeVisible();
    expect(teams().queryByText(warning)).toBeNull();
    expect(teams().queryByRole("status")).toBeNull();
    expect(admit()).toBeEnabled();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "teams")).toHaveLength(2);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "admit_mission")).toBe(false);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it.each(["omitted Team", "Teams refused", "Missions refused", "lost admission"] as const)(
    "rechecks the Mission Team without leaving the draft (%s)",
    async (route) => {
      const user = userEvent.setup();
      const { team, resident } = projectEditorFixture();
      const other = secondTeam(team.name);
      const omitted = route === "omitted Team";
      const lost = route === "lost admission";
      const refused = route === "Teams refused" || route === "Missions refused";
      const sibling = createDeferred<unknown>();
      const updatedId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeef";
      const updated = { ...team, members: [{ ...team.members[0], currentConfigurationId: updatedId }] };
      const ineligible = { ...team, members: [{
        ...team.members[0], eligibleNow: false,
        ineligibilityReasons: ["resident_suspended"] satisfies TeamIneligibilityReason[],
      }] };
      const pending = createDeferred<unknown>();
      let teams = 0;
      let missions = 0;
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "residents") return Promise.resolve([resident]);
        if (cmd === "teams") {
          teams += 1;
          if (teams === 1) return Promise.resolve([team, other]);
          // Even omitting the unselected namesake makes the paired read incomplete.
          if (teams === 2 && route === "Missions refused") return sibling.promise;
          if (teams === 2) return omitted ? Promise.resolve([team]) : pending.promise;
          return Promise.resolve([omitted ? ineligible : updated, other]);
        }
        if (cmd === "missions") {
          missions += 1;
          if (missions === 2 && route === "Teams refused") return sibling.promise;
          return missions === 2 && !lost ? pending.promise : Promise.resolve([]);
        }
        if (cmd === "admit_mission") return Promise.reject({ code: lost ? "local_request_failed" : "stale_mission_team" });
        return base(cmd, args);
      });
      const writes = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "admit_mission");
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Admit Mission" }));
      const form = screen.getByRole("form", { name: "Admit Mission" });
      const draft = within(form);
      const admit = () => draft.getByRole("button", { name: "Admit Mission" });
      const recheck = () => draft.getByRole("button", { name: "Recheck Mission Team" });
      const values = [
        ["Desired outcome", "  Ship  "], ["Success conditions", "  Check  "],
        ["Mission constraints", "  Here  "], ["Mission prohibitions", "  No  "],
      ] as const;
      const retained = () => {
        for (const [label, value] of values) expect(draft.getByLabelText(label)).toHaveValue(value);
        expect(writes()).toHaveLength(1);
      };
      const unavailable = () => {
        expect(admit()).toBeDisabled();
        expect(draft.queryByRole("radio")).toBeNull();
        expect(draft.queryByRole("region", { name: "Selected Team roster" })).toBeNull();
        fireEvent.submit(form);
        retained();
      };
      await user.click(missionChoice(team));
      await user.tab();
      expect(draft.getByLabelText("Desired outcome")).toHaveFocus();
      for (const [label, value] of values) await user.type(draft.getByLabelText(label), value);
      await user.click(admit());
      const uncertain = "Beacon could not confirm whether the Mission was admitted.";
      expect(screen.getByRole("alert")).toHaveTextContent(lost ? uncertain :
        "The previous admission was refused because the Team or a Resident configuration changed. Recheck the Mission Team before trying again.");

      const control = recheck();
      control.focus();
      await user.keyboard("{Enter}");
      expect(control).toHaveFocus();
      expect(control).toHaveAttribute("aria-disabled", "true");
      await user.keyboard(" ");
      await user.click(control);
      expect([teams, missions]).toEqual([2, 2]);
      unavailable();
      if (lost) await user.click(draft.getByLabelText("Mission constraints"));
      await act(async () => {
        if (refused) pending.reject({ code: route === "Teams refused" ? "team_unavailable" : "mission_unavailable" });
        else pending.resolve(omitted ? [] : [updated, other]);
        await pending.promise.catch(() => {});
      });
      if (refused) {
        // A refusal on either side must not start another pair while its sibling is still pending.
        expect(control).toHaveAttribute("aria-disabled", "true");
        expect(screen.queryByRole("button", { name: "Retry Teams and Missions" })).toBeNull();
        await user.click(control);
        expect([teams, missions]).toEqual([2, 2]);
        unavailable();
        await act(async () => {
          sibling.resolve(route === "Teams refused" ? [] : [updated, other]);
          await sibling.promise;
        });
      }
      if (lost) {
        expect(draft.getByLabelText("Mission constraints")).toHaveFocus();
        expect(screen.getByRole("alert")).toHaveTextContent(uncertain);
      } else {
        expect(control).toHaveFocus();
        const roster = within(screen.getByRole("region", { name: "Teams" }));
        expect(roster.getByRole("alert")).toHaveTextContent(omitted
          ? "The Team list is incomplete. Recheck Teams and Missions before admitting a Mission."
          : route === "Teams refused" ? "Beacon could not verify Team state." : "Beacon could not verify Mission state.");
        expect(roster.getByText(other.id)).toBeVisible();
        expect(roster.getByText(/eligibility is unverified/i)).toBeVisible();
        unavailable();
        await user.click(recheck());
        expect([teams, missions]).toEqual([3, 3]);
      }
      expect(recheck()).not.toHaveAttribute("aria-disabled", "true");
      if (omitted) {
        expect(draft.getByText("The selected Team is no longer eligible.")).toBeVisible();
        expect(missionChoice(other)).not.toBeChecked();
        expect(admit()).toBeDisabled();
        fireEvent.submit(form);
        retained();
        await user.click(missionChoice(other));
      } else {
        expect(missionChoice(team)).toBeChecked();
        expect(selectedRoster()).toHaveTextContent(new RegExp(`Current configuration\\D*${updatedId}`));
        expect(selectedRoster()).toHaveTextContent(new RegExp(`At formation\\D*${team.members[0].formationConfigurationId}`));
      }
      retained();
      await act(async () => expectNoWcagViolations(document.body));
      if (!lost) {
        const chosen = omitted ? other : updated;
        const { residentId, currentConfigurationId } = chosen.members[0];
        await user.click(admit());
        expect(writes()).toHaveLength(2);
        expect(writes()[1]).toEqual(["admit_mission", { draft: {
          projectId: N15_A, expectedCharterRevision: 1, teamId: chosen.id,
          desiredOutcome: "Ship", successConditions: ["Check"], constraints: ["Here"], prohibitions: ["No"],
          members: [{ residentId, expectedConfigurationId: currentConfigurationId }],
        } }]);
      }
    },
    15000,
  );

  it.each(["new Mission", "retained draft", "ineligible after retry", "another eligible Team"] as const)(
    "waits for current Team eligibility on return before admitting a Mission (%s)",
    async (route) => {
      const user = userEvent.setup();
      const { team, resident, mission } = projectEditorFixture();
      const ineligible = { ...team, members: team.members.map((member) => ({
        ...member,
        eligibleNow: false,
        ineligibilityReasons: ["resident_suspended"] satisfies TeamIneligibilityReason[],
      })) };
      const retained = route !== "new Mission";
      const replacement = route === "another eligible Team";
      const changed = route === "ineligible after retry" || replacement;
      const updatedId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeef";
      const updated = { ...team, members: [{ ...team.members[0], currentConfigurationId: updatedId }] };
      const other = secondTeam(team.name);
      const repeat = createDeferred<unknown>();
      let reads = 0;
      let submissions = 0;
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "teams") {
          reads += 1;
          if (reads === 2) return repeat.promise;
          if (reads > 2 && changed) return Promise.resolve(replacement ? [ineligible, other] : [ineligible]);
          if (reads > 2 && retained) return Promise.resolve([updated]);
          return Promise.resolve([team]);
        }
        if (cmd === "residents") return Promise.resolve([resident]);
        if (cmd === "admit_mission") {
          submissions += 1;
          return Promise.resolve({
            ...mission, members: [{ residentId: resident.id, admissionConfigurationId: updatedId }],
          });
        }
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      const button = () => screen.getByRole("button", { name: "Admit Mission" });
      const disabled = () => {
        expect(button()).toBeDisabled();
        expect(screen.queryByRole("region", { name: "Selected Team roster" })).toBeNull();
        if (retained) {
          const form = screen.getByRole("form", { name: "Admit Mission" });
          expect(screen.getByLabelText("Desired outcome")).toHaveValue(mission.desiredOutcome);
          const group = screen.getByRole("group", { name: "Mission Team" });
          expect(group).toBeDisabled();
          expect(within(group).queryByRole("radio")).toBeNull();
          fireEvent.submit(form);
        }
        expect(submissions).toBe(0);
      };
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      expect(button()).toBeEnabled();
      if (retained) {
        await click("Admit Mission");
        const outcome = screen.getByLabelText("Desired outcome");
        await user.type(outcome, mission.desiredOutcome);
        await user.tab({ shift: true });
        expect(missionChoice(team)).toHaveFocus();
        expect(missionChoice(team)).not.toBeChecked();
        await user.keyboard(" ");
        expect(missionChoice(team)).toBeChecked();
        expect(selectedRoster()).toHaveTextContent(team.members[0].currentConfigurationId);
        expect(selectedRoster()).not.toHaveTextContent(updatedId);
        await user.tab();
        expect(outcome).toHaveFocus();
        expect(submissions).toBe(0);
        await user.type(screen.getByLabelText("Success conditions"), mission.successConditions[0]);
        expect(button()).toBeEnabled();
      }
      await click("Briefing");
      await click("Projects");
      expect(reads).toBe(2);
      // Exercise both boundaries independently, including when we skip the pending frame.
      if (!changed) disabled();
      await act(async () => {
        repeat.reject({ code: "team_unavailable", message: "controlled refusal" });
        await repeat.promise.catch(() => {});
      });
      expect(screen.getAllByText("Beacon could not verify Team state.")[0]).toBeVisible();
      disabled();
      await user.click(screen.getAllByRole("button", { name: "Retry Teams and Missions" })[0]);
      expect(reads).toBe(3);
      expect(screen.queryByText("Beacon could not verify Team state.")).toBeNull();
      if (replacement) {
        const form = screen.getByRole("form", { name: "Admit Mission" });
        expect(within(form).getAllByRole("radio")).toEqual([missionChoice(other)]);
        expect(missionChoice(other)).not.toBeChecked();
        expect(screen.queryByRole("region", { name: "Selected Team roster" })).toBeNull();
        expect(button()).toBeDisabled();
        fireEvent.submit(form);
        expect(submissions).toBe(0);
        await user.click(missionChoice(other));
        expect(selectedRoster()).toHaveTextContent(other.id);
        expect(selectedRoster()).not.toHaveTextContent(resident.id);
        expect(screen.getByLabelText("Desired outcome")).toHaveValue(mission.desiredOutcome);
        expect(button()).toBeEnabled();
      } else if (changed) {
        expect(screen.getByText(/No Team is currently eligible/)).toBeVisible();
        disabled();
        await click("Cancel");
      } else {
        expect(button()).toBeEnabled();
        if (retained) {
          expect(missionChoice(team)).toBeChecked();
          expect(selectedRoster()).toHaveTextContent(new RegExp(`Current configuration\\D*${updatedId}`));
          expect(selectedRoster()).toHaveTextContent(new RegExp(`At formation\\D*${team.members[0].formationConfigurationId}`));
          expect(screen.getByLabelText("Desired outcome")).toHaveValue(mission.desiredOutcome);
          expect(submissions).toBe(0);
          await user.click(button());
          expect(submissions).toBe(1);
          expect(invokeMock).toHaveBeenCalledWith("admit_mission", { draft: expect.objectContaining({
            teamId: team.id, members: [{ residentId: resident.id, expectedConfigurationId: updatedId }],
          }) });
        } else {
          expect(submissions).toBe(0);
        }
      }
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each(["empty before", "same before", "same after", "older before", "ineligible before", "ineligible after"] as const)(
    "retains exactly one confirmed Team while the initial paired read settles (%s)",
    async (order) => {
      const user = userEvent.setup();
      const { resident, configuration, team } = projectEditorFixture();
      const formation = createDeferred<unknown>();
      const rows = createDeferred<unknown>();
      const older = { ...b12Team(N15_A, "Earlier Team"), id: RECOVERY_GAMMA, formedAtMs: 111 };
      const changed = order.startsWith("ineligible");
      const listed = changed ? {
        ...team,
        members: team.members.map((member) => ({
          ...member,
          eligibleNow: false,
          ineligibilityReasons: ["resident_suspended"] satisfies TeamIneligibilityReason[],
        })),
      } : team;
      const initial = order === "empty before" ? [] : order === "older before" ? [older] : [listed];
      let formations = 0;
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "teams") return rows.promise;
        if (cmd === "missions") return Promise.resolve([]);
        if (cmd === "residents") return Promise.resolve([resident]);
        if (cmd === "resident_configurations") return Promise.resolve([configuration]);
        if (cmd === "form_team") {
          formations += 1;
          return formation.promise;
        }
        return base(cmd, args);
      });
      const showTeams = () => act(async () => {
        rows.resolve(initial);
        await rows.promise;
      });
      const confirm = () => act(async () => {
        formation.resolve(team);
        await formation.promise;
      });
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      expect(screen.getByText("Loading Teams")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Form Team" }));
      await user.type(await screen.findByLabelText("Team name"), team.name);
      await user.click(screen.getByRole("checkbox", { name: "Northstar — lead" }));
      await user.click(screen.getByRole("button", { name: "Form Team" }));
      expect(formations).toBe(1);
      if (order.endsWith("after")) {
        await showTeams();
        // The Team editor covers the roster until confirmation. The
        // Missions section already shows the eligibility we just read.
        if (changed) expect(screen.getByText(/No Team is currently eligible/)).toBeVisible();
        await confirm();
      } else {
        await confirm();
        expect(screen.getByText(team.name)).toBeVisible();
        await showTeams();
      }
      expect(screen.getAllByText(team.name)).toHaveLength(1);
      if (order === "older before") expect(screen.getByText(older.name)).toBeVisible();
      const admit = screen.getByRole("button", { name: "Admit Mission" });
      if (changed) {
        expect(screen.getByText(/needs configuration attention/)).toBeVisible();
        expect(screen.getByText(/No Team is currently eligible/)).toBeVisible();
        expect(admit).toBeDisabled();
      } else {
        expect(admit).toBeEnabled();
      }
      expect(formations).toBe(1);
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "admit_mission")).toBe(false);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "teams")).toHaveLength(1);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "missions")).toHaveLength(1);
      await act(async () => expectNoWcagViolations(document.body));
    },
  );

  it.each(["before", "after"] as const)(
    "keeps the formed Team when the paired read fails %s confirmation",
    async (order) => {
      const user = userEvent.setup();
      const { resident, configuration, team } = projectEditorFixture();
      const formation = createDeferred<unknown>();
      const initialTeams = createDeferred<unknown>();
      const retriedMissions = createDeferred<unknown>();
      const current = order === "before" ? team : {
        ...team,
        members: team.members.map((member) => ({
          ...member,
          eligibleNow: false,
          ineligibilityReasons: ["resident_suspended"] satisfies TeamIneligibilityReason[],
        })),
      };
      let retrying = false;
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "residents") return Promise.resolve([resident]);
        if (cmd === "resident_configurations") return Promise.resolve([configuration]);
        if (cmd === "form_team") return formation.promise;
        if (cmd === "teams") return retrying ? Promise.resolve([current]) : initialTeams.promise;
        if (cmd === "missions" && retrying) return retriedMissions.promise;
        return base(cmd, args);
      });
      const roster = () => within(screen.getByRole("region", { name: "Teams" }));
      const admit = () => screen.getByRole("button", { name: "Admit Mission" });
      const confirm = () => act(async () => {
        formation.resolve(team);
        await formation.promise;
      });
      const fail = () => act(async () => {
        initialTeams.reject({ code: "team_unavailable", message: "private rejection" });
        await initialTeams.promise.catch(() => {});
      });
      const confirmed = () => {
        const card = within(roster().getByRole("article"));
        expect(card.getByText(team.name)).toBeVisible();
        expect(card.getByText(team.id)).toBeVisible();
        expect(card.getByText(resident.displayName)).toBeVisible();
      };
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      expect(roster().getByText("Loading Teams")).toBeVisible();
      await user.click(roster().getByRole("button", { name: "Form Team" }));
      await user.type(await screen.findByLabelText("Team name"), team.name);
      await user.click(screen.getByRole("checkbox", { name: "Northstar — lead" }));
      await user.click(roster().getByRole("button", { name: "Form Team" }));
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "form_team")).toHaveLength(1);
      if (order === "before") {
        await fail();
        expect(screen.getByText("Beacon could not verify Team state.")).toBeVisible();
        await confirm();
      } else {
        await confirm();
        expect(roster().getByText(team.name)).toBeVisible();
        expect(roster().getByText("Checking Team member eligibility…")).toBeVisible();
        expect(admit()).toBeDisabled();
        await fail();
      }

      confirmed();
      expect(roster().getByRole("alert")).toHaveTextContent("Beacon could not verify Team state.");
      expect(roster().getByText(/list may be incomplete.*eligibility is unverified/i)).toBeVisible();
      expect(screen.queryByText(/private rejection/)).toBeNull();
      expect(roster().queryByRole("status")).toBeNull();
      expect(admit()).toBeDisabled();
      await act(async () => expectNoWcagViolations(document.body));

      // Even a fresh Team reply must wait for the Missions half of the retry.
      const pair = [["teams", { projectId: N15_A }], ["missions", { projectId: N15_A }]];
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "teams" || cmd === "missions")).toEqual(pair);
      retrying = true;
      const mark = invokeMock.mock.calls.length;
      await user.click(roster().getByRole("button", { name: "Retry Teams and Missions" }));
      confirmed();
      expect(roster().queryByRole("alert")).toBeNull();
      expect(roster().getByText("Checking Team member eligibility…")).toBeVisible();
      expect(roster().queryByText(/needs configuration attention/)).toBeNull();
      expect(admit()).toBeDisabled();
      await act(async () => {
        retriedMissions.resolve([]);
        await retriedMissions.promise;
      });
      confirmed();
      expect(roster().queryByRole("status")).toBeNull();
      expect(roster().queryByText(/list may be incomplete/i)).toBeNull();
      if (order === "before") {
        expect(admit()).toBeEnabled();
      } else {
        expect(roster().getByText(/needs configuration attention/)).toBeVisible();
        expect(admit()).toBeDisabled();
      }
      const ambient = ["session_status", "platform_session_monitor_status", "record_operator_activity"];
      expect(invokeMock.mock.calls.slice(mark).filter(([cmd]) => !ambient.includes(cmd))).toEqual(pair);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "form_team")).toHaveLength(1);
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "admit_mission")).toBe(false);
    },
  );

  it.each([
    ["teams", "team_unavailable", "Beacon could not verify Team state."],
    ["missions", "mission_unavailable", "Beacon could not verify Mission state."],
  ] as const)(
    "waits for a current reply before declaring the Team roster empty on retry (%s)",
    async (command, code, failure) => {
      const user = userEvent.setup();
      const retry = createDeferred<unknown>();
      let reads = 0;
      installBcn300Adapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === command) {
          reads += 1;
          if (reads === 2) return Promise.reject({ code });
          if (reads === 3) return retry.promise;
        }
        return base(cmd, args);
      });
      const roster = () => within(screen.getByRole("region", { name: "Teams" }));
      const empty = "No Teams have been formed for this Project.";
      render(<App />);
      await screen.findByText("No Receipts yet.");
      await openAlphaFromBriefing(user);
      expect(roster().getByText(empty)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Briefing" }));
      await user.click(screen.getByRole("button", { name: "Projects" }));
      expect(roster().queryByText(empty)).toBeNull();
      const warning = roster().getByRole("alert");
      expect(warning).toHaveTextContent(failure);
      expect(warning).toHaveTextContent(/list may be incomplete.*eligibility is unverified/i);
      await user.click(roster().getByRole("button", { name: "Retry Teams and Missions" }));
      expect(reads).toBe(3);
      expect(roster().queryByText(empty)).toBeNull();
      expect(roster().getByText("Loading Teams")).toBeVisible();
      expect(roster().queryByRole("alert")).toBeNull();
      expect(roster().getByRole("button", { name: "Form Team" })).toBeEnabled();
      await act(async () => expectNoWcagViolations(document.body));
      await act(async () => {
        retry.resolve([]);
        await retry.promise;
      });
      expect(roster().getByText(empty)).toBeVisible();
      expect(roster().queryByRole("status")).toBeNull();
    },
  );

  it("distinguishes identical Team rosters by full ID through a failed recheck", async () => {
    const user = userEvent.setup();
    const { team, resident } = projectEditorFixture();
    const name = "W".repeat(120);
    const ids = ["abcd1234-abcd-4abc-8abc-123456789abc", "abcd1234-abcd-4abc-8abc-123456789abd"];
    const rows = ids.map((id) => ({
      ...team, id, name,
      members: team.members.map((member) => ({
        ...member,
        eligibleNow: false,
        ineligibilityReasons: ["model_activation_unavailable"] satisfies TeamIneligibilityReason[],
      })),
    }));
    let reads = 0;
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "residents") return Promise.resolve([resident]);
      if (cmd === "teams") {
        reads += 1;
        if (reads === 1) return Promise.resolve(rows);
        if (reads === 2) return Promise.reject({ code: "team_unavailable" });
      }
      return base(cmd, args);
    });
    const roster = () => within(screen.getByRole("region", { name: "Teams" }));
    const checkIdentities = () => {
      const cards = roster().getAllByRole("article");
      expect(cards).toHaveLength(2);
      cards.forEach((card, index) => {
        expect(within(card).getByText(name)).toBeVisible();
        expect(within(card).getByText(ids[index])).toBeVisible();
        expect(within(card).getByText(resident.displayName)).toBeVisible();
      });
    };
    render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    checkIdentities();
    expect(roster().getAllByText(/needs configuration attention/)).toHaveLength(2);
    await act(async () => expectNoWcagViolations(document.body));
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    await user.click(screen.getByRole("button", { name: "Projects" }));
    expect(roster().getByRole("alert")).toHaveTextContent(/eligibility is unverified/);
    checkIdentities();
    expect(roster().queryByText(/needs configuration attention/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "All Projects" }));
    await user.click(await screen.findByRole("button", { name: /Bravo Project/i }));
    expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
    expect(roster().getByText("No Teams have been formed for this Project.")).toBeVisible();
    expect(roster().queryByRole("article")).toBeNull();
    expect(roster().queryByRole("alert")).toBeNull();
    for (const id of ids) expect(screen.queryByText(id)).toBeNull();
  });

  // A mutation can outlive the view that submitted it. Include the actual Commands here so a
  // suppressed click, invalid fixture or failed Project open cannot make an ownership test pass.
  it.each([
    ["Create", "create_project", "project_unavailable"],
    ["Charter", "revise_project_charter", "stale_charter_revision"],
    ["Repository", "bind_project_repository", "stale_project_repository"],
    ["Team", "resident_configurations", "team_unavailable"],
  ] as const)("does not replace a newer action error with a late %s refusal", async (kind, command, code) => {
    const user = userEvent.setup();
    const pending = createDeferred<unknown>();
    installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === command) return pending.promise;
      if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
      if (cmd === "set_session_timeout") {
        return Promise.reject({ code: "invalid_session_timeout", message: "controlled refusal" });
      }
      return base(cmd, args);
    });
    const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    if (kind === "Create") {
      await click("Projects");
      await click("Create Project");
      await fillAndSubmitProjectComposer(user, "Gamma Project");
    } else {
      await openAlphaFromBriefing(user);
      if (kind === "Charter") {
        await click("Revise Charter");
        await user.type(screen.getByLabelText("Purpose"), " with edits");
        await click("Publish revision 2");
      } else if (kind === "Repository") {
        await click("Revise Repository Binding");
        await user.type(screen.getByLabelText("Check 1 arguments"), " updated");
        await click("Bind Repository revision 2");
      } else {
        await click("Form Team");
      }
      await refuseBravo(user);
    }
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === command)).toHaveLength(1);
    await click("Save timeout");
    const message = "Choose a timeout from 1 to 1,440 minutes.";
    expect(await screen.findByText(message)).toBeVisible();
    await act(async () => {
      pending.reject({ code, message: "controlled refusal" });
      await pending.promise.catch(() => {});
    });
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === command)).toHaveLength(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "set_session_timeout")).toHaveLength(1);
    await act(async () => expectNoWcagViolations(document.body));
  }, 15000);

  it.each(["first", "last"] as const)(
    "keeps the Team preparation error when an older Charter save completes %s",
    async (order) => {
      const user = userEvent.setup();
      const charter = createDeferred<unknown>();
      const team = createDeferred<unknown>();
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "revise_project_charter") return charter.promise;
        if (cmd === "resident_configurations") return team.promise;
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Charter");
      await user.type(screen.getByLabelText("Purpose"), " with edits");
      await click("Publish revision 2");
      await refuseBravo(user);
      await click("Cancel");
      await click("Form Team");
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "resident_configurations")).toHaveLength(1);
      const save = () => act(async () => {
        charter.resolve(alphaCharterRev2());
        await charter.promise;
      });
      if (order === "first") await save();
      await act(async () => {
        team.reject({ code: "team_unavailable", message: "controlled refusal" });
        await team.promise.catch(() => {});
      });
      const message = "Beacon could not verify Team state.";
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      if (order === "last") await save();
      expect(screen.getByText("Charter revision 2")).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(screen.queryByLabelText("Team name")).toBeNull();
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each(["Policy", "Mission"] as const)(
    "keeps the explicit Charter basis for an open %s until adopted",
    async (kind) => {
      const user = userEvent.setup();
      const { team, mission } = projectEditorFixture();
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      const charter = createDeferred<unknown>();
      const saved = alphaCharterRev2();
      const isPolicy = kind === "Policy";
      const command = isPolicy ? "publish_project_policy" : "admit_mission";
      const writes = () => invokeMock.mock.calls.filter(([cmd]) => cmd === command).map(([, args]) => args);
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "revise_project_charter") return charter.promise;
        if (cmd === "teams") {
          // The selected Mission Team is not the first available radio after Charter adoption.
          return Promise.resolve(isPolicy ? [team] : [{ ...secondTeam("Earlier"), formedAtMs: 124 }, team]);
        }
        if (cmd === command) {
          return Promise.resolve({
            ...(isPolicy ? bcn300Policy(N15_A) : mission),
            charterRevision: 2,
          });
        }
        if (cmd === "mission_publications") return Promise.resolve([]);
        if (cmd === "get_mission_completion") return Promise.resolve(null);
        if (cmd === "list_mission_outcome_candidates") return Promise.resolve({ candidates: [], nextAfterManifestDigest: null });
        if (cmd === "get_mission_classification") {
          return Promise.resolve({ missionId: mission.id, observedAtEventSeq: "128", publishedPolicy: null, latest: null });
        }
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Charter");
      await user.clear(screen.getByLabelText("Purpose"));
      await user.type(screen.getByLabelText("Purpose"), saved.charter.purpose);
      await click("Publish revision 2");
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "revise_project_charter")).toHaveLength(1);
      await refuseBravo(user);
      await click("Cancel");
      if (isPolicy) {
        await click("Publish Team Lead Policy");
        await user.click(screen.getByRole("checkbox", { name: "Evaluations" }));
      } else {
        await click("Admit Mission");
        await user.click(missionChoice(team));
        await user.type(screen.getByLabelText("Desired outcome"), mission.desiredOutcome);
      }
      const label = isPolicy ? "Evaluation minimum count" : "Success conditions";
      const input = screen.getByLabelText(label);
      await user.clear(input);
      await user.type(input, isPolicy ? "2" : mission.successConditions[0]);
      const send = screen.getByRole("button", { name: isPolicy ? "Publish Policy revision 1" : "Admit Mission" });
      expect(send).toBeEnabled();
      await act(async () => {
        charter.resolve(saved);
        await charter.promise;
      });
      expect(screen.getByText("Charter revision 2")).toBeVisible();
      expect(input).toHaveFocus();
      expect(send).toBeDisabled();
      expect(screen.getByText(/This draft uses Charter revision 1/)).toBeVisible();
      fireEvent.submit(send.closest("form")!);
      expect(writes()).toEqual([]);
      await click("Use Charter revision 2 for this draft");
      const editable = isPolicy
        ? screen.getByRole("checkbox", { name: "Create Missions" })
        : missionChoice(team);
      expect(editable).toHaveFocus();
      expect(screen.getByLabelText(label)).toBe(input);
      expect(input).toHaveValue(isPolicy ? 2 : mission.successConditions[0]);
      expect(writes()).toEqual([]);
      expect(send).toBeEnabled();
      await user.click(send);
      expect(writes()).toHaveLength(1);
      if (isPolicy) {
        expect(writes()[0]).toMatchObject({
          projectId: N15_A,
          expectedCharterRevision: 2,
          draft: { teamLeadSelection: { trackRecordRequirements: [
            { evidenceKind: "mission_outcome", minimumCount: 1 },
            { evidenceKind: "evaluation", minimumCount: 2 },
          ] } },
        });
      } else {
        expect(writes()[0]).toMatchObject({
          draft: {
            projectId: N15_A, expectedCharterRevision: 2,
            teamId: team.id, successConditions: mission.successConditions,
          },
        });
      }
      expect(input).not.toBeInTheDocument();
      if (isPolicy) {
        expect(screen.getByText(/Policy revision 1 · Charter revision 2/)).toBeVisible();
      } else {
        const conditions = screen.getByRole("list", { name: "Success conditions" });
        expect(within(conditions).getByText(mission.successConditions[0])).toBeVisible();
      }
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each([
    ["Charter", "Project"], ["Charter", "Workspace"],
    ["Repository", "Project"], ["Repository", "Workspace"],
  ] as const)("leaves the %s draft intact if the reply names another %s", async (kind, mismatch) => {
    const user = userEvent.setup();
    const charter = kind === "Charter";
    const command = charter ? "revise_project_charter" : "bind_project_repository";
    const id = mismatch === "Project" ? N15_B : N15_A;
    const workspaceId = mismatch === "Workspace" ? RECOVERY_WS2 : acceptedOrganization.workspaceId;
    installN16ProjectAdapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === command) return Promise.resolve(charter
        ? { ...alphaCharterRev2(), workspaceId, id, name: "Unrelated result" }
        : { ...n15Repository(id, "unrelated"), workspaceId, revision: 2, authoredAtMs: 301 });
      return base(cmd, args);
    });
    const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    await click(charter ? "Revise Charter" : "Revise Repository Binding");
    const field = charter ? "Purpose" : "Check 1 arguments";
    await user.clear(screen.getByLabelText(field));
    await user.type(screen.getByLabelText(field), "local edit");
    await click(charter ? "Publish revision 2" : "Bind Repository revision 2");
    const writes = invokeMock.mock.calls.filter(([cmd]) => cmd === command);
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toMatchObject({ projectId: N15_A });
    expect(screen.queryByRole("heading", { name: "Unrelated result" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
    expect(screen.getByLabelText(field)).toHaveValue("local edit");
    expect(screen.getByRole("alert")).toBeVisible();
    await click("Cancel");
    expect(screen.queryByText(/Repository revision 2 ·/)).toBeNull();
    expect(screen.queryByText("Charter revision 2")).toBeNull();
    await click("All Projects");
    const rows = within(screen.getByLabelText("Project portfolio"));
    for (const name of [/Alpha Project/i, /Bravo Project/i]) {
      expect(rows.getByRole("button", { name })).toHaveTextContent(/revision 1/i);
    }
    await act(async () => expectNoWcagViolations(document.body));
  });

  it.each([
    "settings first", "settings second", "accepted settings", "same rail", "lost reply",
    "local_request_failed", "project_unavailable", "unknown_code",
  ] as const)("keeps the result beside an open Create form through %s", async (route) => {
    const user = userEvent.setup();
    installN16ProjectAdapter();
    const base = invokeMock.getMockImplementation()!;
    const pending = createDeferred<unknown>();
    const coded = route === "local_request_failed" || route === "project_unavailable" || route === "unknown_code";
    const lost = route === "lost reply" || coded;
    const createMessage = lost ? /could not confirm whether the Project was created/i
      : "Review the Project name and every Charter field.";
    const settingsMessage = "Choose a timeout from 1 to 1,440 minutes.";
    const refused = route === "settings first" || route === "settings second" || lost;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "create_project") return pending.promise;
      if (cmd === "set_session_timeout") {
        return refused ? Promise.reject({ code: "invalid_session_timeout", message: "bad timeout" })
          : Promise.resolve({ inactivityTimeoutMinutes: 30 });
      }
      if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
      return base(cmd, args);
    });
    const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
    const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await click("Projects");
    await click("Create Project");
    await fillAndSubmitProjectComposer(user, "Gamma Project");
    expect(count("create_project")).toBe(1);
    const first = route === "settings first" || lost;
    if (first) {
      await click("Save timeout");
      expect(await screen.findByText(settingsMessage)).toBeVisible();
    }
    await act(async () => {
      if (coded) pending.reject({ code: route, message: "unconfirmed" });
      else pending.reject(lost ? new Error("No reply") : { code: "invalid_project", message: "bad Project" });
      await pending.promise.catch(() => {});
    });
    if (!first) {
      expect(screen.getByText(createMessage)).toBeVisible();
      await click(route === "same rail" ? "Projects" : "Save timeout");
    }
    expect(count("set_session_timeout")).toBe(route === "same rail" ? 0 : 1);
    if (refused) expect(screen.getByRole("alert")).toHaveTextContent(settingsMessage);
    else expect(screen.queryByText(settingsMessage)).toBeNull();
    expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
    expect(screen.getByText(createMessage)).toBeVisible();
    if (lost) {
      expect(screen.getByText(createMessage)).toHaveTextContent(/may already exist/i);
      expect(screen.getByText(createMessage)).toHaveTextContent("Gamma Project");
    }
    await click("Cancel");
    expect(screen.queryByText(createMessage)).toBeNull();
    if (refused) expect(screen.getByRole("alert")).toHaveTextContent(settingsMessage);
    expect(count("create_project")).toBe(1);
    expect(count("projects")).toBe(1);
    await act(async () => expectNoWcagViolations(document.body));
  }, 15000);

  it.each([
    ["Charter", "same form"], ["Repository", "same form"],
    ["Charter", "rail"], ["Repository", "rail"],
    ["Charter", "link"], ["Repository", "link"],
    ["Charter", "Policy"], ["Repository", "Policy"],
  ] as const)("retires the cancelled %s refusal before %s", async (kind, next) => {
    const user = userEvent.setup();
    const charter = kind === "Charter";
    const command = charter ? "revise_project_charter" : "bind_project_repository";
    const message = charter ? "Change at least one Charter field before publishing a revision."
      : "Change the source, the base revision, or a declared check before binding.";
    const form = charter ? "Revise Charter" : "Revise Repository Binding";
    installN16ProjectAdapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === command) return Promise.reject({
        code: charter ? "unchanged_charter" : "unchanged_project_repository",
        message: "unchanged",
      });
      return base(cmd, args);
    });
    const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    await click(form);
    await click(charter ? "Publish revision 2" : "Bind Repository revision 2");
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    await click("Cancel");
    // Keep immediate Project-level feedback. It cannot label a later draft.
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    if (next === "rail" || next === "link") {
      if (next === "link") {
        await user.type(screen.getByLabelText("Beacon link"), `beacon:/${acceptedOrganization.workspaceId}/briefing`);
        await click("Open Beacon link");
      } else await click("Briefing");
      await screen.findByRole("heading", { name: "Briefing" });
      await click("Projects");
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.queryByText(message)).toBeNull();
    }
    await click(next === "Policy" ? "Publish Team Lead Policy" : form);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(screen.queryByText(message)).toBeNull();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === command)).toHaveLength(1);
    await act(async () => expectNoWcagViolations(document.body));
  }, 15000);

  const refusalRoutes = (["Charter", "Repository"] as const).flatMap((kind) =>
    (["portfolio", "refocus", "timeout accepted", "timeout refused"] as const)
      .map((route) => ({ kind, route })),
  );

  it.each(refusalRoutes)(
    "scopes the $kind refusal to the retained Project after $route",
    async ({ kind, route }) => {
      const user = userEvent.setup();
      const reply = createDeferred<unknown>();
      const charter = kind === "Charter";
      const command = charter ? "revise_project_charter" : "bind_project_repository";
      const field = charter ? "Purpose" : "Check 1 arguments";
      const message = charter
        ? "This Charter changed. Reload the current revision before publishing."
        : "This binding changed. Reload the current revision before binding.";
      installN16ProjectAdapter({});
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === command) return reply.promise;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "set_session_timeout") {
          return route === "timeout refused"
            ? Promise.reject({ code: "invalid_session_timeout", message: "controlled refusal" })
            : Promise.resolve({ inactivityTimeoutMinutes: 25 });
        }
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      const count = (cmd: string) => invokeMock.mock.calls.filter(([name]) => name === cmd).length;
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click(charter ? "Revise Charter" : "Revise Repository Binding");
      const text = "retained local changes";
      await user.clear(screen.getByLabelText(field));
      await user.type(screen.getByLabelText(field), text);
      await click(charter ? "Publish revision 2" : "Bind Repository revision 2");
      expect(count(command)).toBe(1);
      const away = route.startsWith("timeout");
      if (away) await click("Briefing");
      await act(async () => {
        reply.reject({
          code: charter ? "stale_charter_revision" : "stale_project_repository",
          message: "controlled refusal",
        });
        await reply.promise.catch(() => {});
      });
      if (away) {
        expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(screen.queryByText(message)).toBeNull();
        await click("Save timeout");
        expect(count("set_session_timeout")).toBe(1);
        const refusal = "Choose a timeout from 1 to 1,440 minutes.";
        if (route === "timeout refused") expect(await screen.findByText(refusal)).toBeVisible();
        else expect(screen.queryByRole("alert")).toBeNull();
        await click("Projects");
        expect(screen.queryByText(refusal)).toBeNull();
        expect(screen.getByLabelText(field)).toHaveValue(text);
        expect(screen.getByRole("alert")).toHaveTextContent(message);
      } else {
        expect(screen.getByRole("alert")).toHaveTextContent(message);
        if (route === "refocus") {
          fireEvent.blur(window);
          await screen.findByRole("heading", { name: "Beacon is concealed" });
          fireEvent.focus(window);
        } else {
          await click("Cancel");
          await click("All Projects");
          await click("Briefing");
        }
        await screen.findByRole("heading", { name: "Briefing" });
        await click("Projects");
        expect(await screen.findByRole("button", { name: "Create Project" })).toBeVisible();
        expect(screen.queryByLabelText(field)).toBeNull();
        expect(screen.queryByText(message)).toBeNull();
      }
      expect(count(command)).toBe(1);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it("cancels pending Team preparation on a Briefing link as on the rail", async () => {
    const user = userEvent.setup();
    const { resident, configuration } = projectEditorFixture();
    const pending = createDeferred<unknown>();
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "resident_configurations") return pending.promise;
      if (cmd === "residents") return Promise.resolve([resident]);
      return base(cmd, args);
    });
    const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    await click("Form Team");
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "resident_configurations")).toHaveLength(1);
    const link = screen.getByLabelText("Beacon link");
    await user.clear(link);
    await user.type(link, `beacon:/${acceptedOrganization.workspaceId}/briefing`);
    await click("Open Beacon link");
    await screen.findByText("Opened Briefing from the Beacon link.");
    await act(async () => {
      pending.resolve([configuration]);
      await pending.promise;
    });
    await click("Projects");
    expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
    expect(screen.queryByLabelText("Team name")).toBeNull();
    expect(screen.getByRole("button", { name: "Form Team" })).toBeEnabled();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "form_team")).toHaveLength(0);
    await act(async () => expectNoWcagViolations(document.body));
  });

  const editorCases = [
    { work: "Policy", command: "publish_project_policy", code: "stale_project_policy" },
    { work: "Team", command: "form_team", code: "stale_team_member_configuration" },
    { work: "Mission", command: "admit_mission", code: "stale_mission_team" },
    { work: "Preparation", command: "resident_configurations", code: "unavailable" },
  ] as const;

  const editorTimings = editorCases.flatMap((job) =>
    ([
      "stay", "early refusal", "late refusal", "late success", "same ID",
      "failed switch", "failed switch and refusal",
      "detour success", "detour refusal", "detour returns first",
      "lost reply", "invalid reply", "unavailable store",
    ] as const).map(
      (timing) => ({ ...job, timing }),
    ),
  );
  it.each(editorTimings)("Project editor ownership for $work after $timing", async ({ work, command, code, timing }) => {
    const user = userEvent.setup();
    const { resident, configuration, team, mission } = projectEditorFixture();
    const results = { Team: team, Policy: bcn300Policy(N15_A), Mission: mission, Preparation: [configuration] };
    let formed = false;
    const reply = createDeferred<unknown>();
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === command) return reply.promise;
      if (work === "Team" && timing === "lost reply" && cmd === "publish_project_policy") {
        return Promise.reject({ code: "local_request_failed" });
      }
      if (
        timing.startsWith("failed switch") && cmd === "project" &&
        (args as { projectId: string }).projectId === N15_B
      ) return Promise.reject({ code: "project_not_found", message: "gone" });
      if (cmd === "residents") return Promise.resolve([resident]);
      if (cmd === "resident_configurations") return Promise.resolve([configuration]);
      // A fresh list after confirmed formation includes the new Team. An older
      // read started before confirmation still returns the pre-formation list.
      if (cmd === "teams" && (work === "Mission" || formed) && (args as { projectId: string }).projectId === N15_A) {
        return Promise.resolve([team]);
      }
      if (cmd === "mission_publications") return Promise.resolve([]);
      if (cmd === "get_mission_completion") return Promise.resolve(null);
      if (cmd === "list_mission_outcome_candidates") return Promise.resolve({ candidates: [], nextAfterManifestDigest: null });
      if (cmd === "get_mission_classification") {
        return Promise.resolve({ missionId: mission.id, observedAtEventSeq: "128", publishedPolicy: null, latest: null });
      }
      if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
      return base(cmd, args);
    });
    const click = async (name: string | RegExp) => user.click(await screen.findByRole("button", { name }));
    const count = () => invokeMock.mock.calls.filter(([name]) => name === command).length;
    const settle = async () => {
      await act(async () => {
        if (timing.endsWith("refusal")) reply.reject({ code, message: "controlled refusal" });
        else {
          formed = work === "Team";
          reply.resolve(results[work]);
        }
        await reply.promise.catch(() => {});
      });
    };
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    if (work === "Policy") {
      await click("Publish Team Lead Policy");
      if (timing === "detour refusal") {
        await user.click(screen.getByRole("checkbox", { name: "Evaluations" }));
      }
      await click("Publish Policy revision 1");
    } else if (work === "Mission") {
      await click("Admit Mission");
      await user.click(missionChoice(team));
      await user.type(screen.getByLabelText("Desired outcome"), mission.desiredOutcome);
      await user.type(screen.getByLabelText("Success conditions"), mission.successConditions[0]);
      await click("Admit Mission");
    } else {
      await click("Form Team");
      if (work === "Team") {
        await user.type(await screen.findByLabelText("Team name"), team.name);
        await user.click(screen.getByRole("checkbox", { name: "Northstar — lead" }));
        if (timing === "early refusal") {
          const name = screen.getByLabelText("Team name");
          await user.click(name);
          await user.keyboard("{Enter}");
          expect(count()).toBe(1);
          expect(name).toHaveAttribute("readonly");
          expect(name).toHaveFocus();
          await user.keyboard("x{Enter}");
          expect(name).toHaveValue(team.name);
        } else {
          await click("Form Team");
        }
      }
    }
    expect(count()).toBe(1);
    if (timing === "lost reply" || timing === "invalid reply" || timing === "unavailable store") {
      const unavailable = {
        Team: "team_unavailable",
        Policy: "project_policy_unavailable",
        Mission: "mission_unavailable",
        Preparation: "resident_configuration_unavailable",
      }[work];
      await act(async () => {
        if (timing === "invalid reply") reply.resolve(null);
        else reply.reject({ code: timing === "lost reply" ? "local_request_failed" : unavailable });
        await reply.promise.catch(() => {});
      });
      if (work === "Preparation") {
        expect(screen.getByRole("alert")).not.toHaveTextContent("could not confirm whether");
        expect(screen.getByRole("button", { name: "Form Team" })).toBeEnabled();
        expect(screen.queryByLabelText("Team name")).toBeNull();
        expect(invokeMock.mock.calls.some(([cmd]) => cmd === "form_team")).toBe(false);
      } else {
        const which = { Team: "Team was formed", Policy: "Policy was published", Mission: "Mission was admitted" };
        const where = { Team: "Teams", Policy: "Team Lead Policy", Mission: "Missions" };
        const message = `Beacon could not confirm whether the ${which[work]}. Reopen this Project and check ${where[work]} before trying again.`;
        expect(screen.getByRole("alert")).toHaveTextContent(message);
        if (work === "Team") expect(screen.getByLabelText("Team name")).toHaveValue(team.name);
        if (work === "Mission") expect(screen.getByLabelText("Desired outcome")).toHaveValue(mission.desiredOutcome);
        await click("Cancel");
        expect(screen.getByText(message)).toHaveAttribute("role", "status");
        if (work === "Team" && timing === "lost reply") {
          await click("Publish Team Lead Policy");
          await click("Publish Policy revision 1");
          expect(screen.getByRole("alert")).toHaveTextContent("could not confirm whether the Policy was published");
          expect(screen.getByText(message)).toHaveAttribute("role", "status");
          expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "publish_project_policy")).toHaveLength(1);
          await click("Cancel");
        }
        await click("All Projects");
        await click(/Bravo Project/i);
        await screen.findByRole("heading", { name: "Bravo Project" });
        expect(screen.queryByText(/could not confirm whether/)).toBeNull();
      }
      expect(count()).toBe(1);
      await act(async () => expectNoWcagViolations(document.body));
      return;
    }
    if (timing.startsWith("detour")) {
      await click("Briefing");
      expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
      const returnsFirst = timing === "detour returns first";
      if (returnsFirst) await click("Projects");
      await settle();
      if (!returnsFirst) {
        expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
        await click("Projects");
      }
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      if (work === "Preparation") {
        expect(screen.queryByLabelText("Team name")).toBeNull();
        expect(screen.getByRole("button", { name: "Form Team" })).toBeEnabled();
        expect(screen.queryByRole("alert")).toBeNull();
      } else if (timing === "detour refusal") {
        const message = {
          Policy: "This Policy changed. Reload the current revision before publishing.",
          Team: "A Resident configuration changed. Reload the Team form before trying again.",
          Mission: "The previous admission was refused because the Team or a Resident configuration changed. Recheck the Mission Team before trying again.",
        }[work];
        expect(screen.getByRole("alert")).toHaveTextContent(message);
        if (work === "Team") {
          expect(screen.getByLabelText("Team name")).toHaveValue(team.name);
          expect(screen.getByRole("checkbox", { name: "Northstar — lead" })).toBeChecked();
        } else if (work === "Mission") {
          expect(missionChoice(team)).toBeChecked();
          expect(screen.getByLabelText("Desired outcome")).toHaveValue(mission.desiredOutcome);
          expect(screen.getByLabelText("Success conditions")).toHaveValue(mission.successConditions[0]);
        } else {
          expect(screen.getByRole("checkbox", { name: "Evaluations" })).toBeChecked();
        }
      } else {
        expect(screen.queryByRole("alert")).toBeNull();
        if (work === "Policy") {
          expect(screen.queryByRole("button", { name: "Publish Policy revision 1" })).toBeNull();
          expect(screen.getByText(/Policy revision 1 · Charter revision 1/)).toBeVisible();
          expect(screen.queryByText("No Team Lead Policy has been published.")).toBeNull();
        } else if (work === "Team") {
          expect(screen.queryByLabelText("Team name")).toBeNull();
          expect(screen.getByText(team.name)).toBeVisible();
        } else {
          expect(screen.queryByLabelText("Desired outcome")).toBeNull();
          expect(screen.getByText(mission.desiredOutcome)).toBeVisible();
        }
      }
      expect(count()).toBe(1);
      await act(async () => expectNoWcagViolations(document.body));
      return;
    }
    if (timing === "failed switch" || timing === "failed switch and refusal") {
      await refuseBravo(user);
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      const field = work === "Team" ? screen.getByLabelText("Team name")
        : work === "Mission" ? screen.getByLabelText("Desired outcome")
        : work === "Policy" ? screen.getByRole("checkbox", { name: "Evaluations" })
        : null;
      const name = work === "Policy" ? "Publish Policy revision 1"
        : work === "Mission" ? "Admit Mission" : "Form Team";
      const action = screen.getByRole("button", { name });
      if (work === "Team") expect(field).toHaveAttribute("readonly");
      else if (field) expect(field).toBeDisabled();
      if (work === "Team") expect(screen.getByRole("checkbox", { name: "Northstar — lead" })).toBeDisabled();
      if (work === "Mission") expect(missionChoice(team)).toBeDisabled();
      expect(action).toBeDisabled();
      await user.click(action);
      expect(count()).toBe(1);
      await settle();
      expect(screen.getByText("That Project is no longer available in this Workspace.")).toBeVisible();
      if (timing === "failed switch and refusal") {
        if (field) expect(field).toBeEnabled();
        expect(action).toBeEnabled();
        if (work === "Team") expect(field).toHaveValue(team.name);
        if (work === "Mission") expect(field).toHaveValue(mission.desiredOutcome);
        expect(screen.getByRole("alert")).not.toHaveTextContent("That Project is no longer available");
      } else {
        if (field) expect(field).not.toBeInTheDocument();
        if (work === "Policy") expect(screen.getByText(/Policy revision 1 · Charter revision 1/)).toBeVisible();
        if (work === "Team") expect(screen.getByText(team.name)).toBeVisible();
        if (work === "Mission") expect(screen.getByText(mission.desiredOutcome)).toBeVisible();
        if (work === "Preparation") expect(screen.getByLabelText("Team name")).toBeEnabled();
      }
      expect(count()).toBe(1);
      await act(async () => expectNoWcagViolations(document.body));
      return;
    }

    if (timing === "stay") {
      await settle();
      if (work === "Policy") expect(await screen.findByText(/Policy revision 1 · Charter revision 1/)).toBeVisible();
      if (work === "Team") expect(await screen.findByText(team.name)).toBeVisible();
      if (work === "Mission") expect(await screen.findByText(mission.desiredOutcome)).toBeVisible();
      if (work === "Preparation") expect(await screen.findByLabelText("Team name")).toBeVisible();
    } else if (timing === "early refusal") {
      await settle();
      expect(await screen.findByRole("alert")).toBeVisible();
      if (work === "Team") {
        const name = screen.getByLabelText("Team name");
        expect(name).toHaveFocus();
        expect(name).not.toHaveAttribute("readonly");
        await user.keyboard("x");
        expect(name).toHaveValue(team.name + "x");
      }
      if (work !== "Preparation") await click("Cancel");
      await click("All Projects");
      await user.click(await screen.findByRole("button", { name: /Bravo Project/i }));
      await screen.findByRole("heading", { name: "Bravo Project" });
    } else {
      await openProjectByLink(user, N15_B, "Bravo Project");
      if (timing === "same ID") await openProjectByLink(user, N15_A, "Alpha Project");
      await click("Revise Repository Binding");
      const field = screen.getByLabelText("Check 1 arguments");
      await user.clear(field);
      await user.type(field, "Unsubmitted");
      await settle();
      expect(field).toHaveFocus();
      expect(screen.getByLabelText("Check 1 arguments")).toHaveValue("Unsubmitted");
      await click("Cancel");
      expect(screen.queryByText(mission.desiredOutcome)).toBeNull();
      expect(screen.queryByText(/Policy revision 1 · Charter revision 1/)).toBeNull();
      expect(screen.queryByLabelText("Team name")).toBeNull();
      if (work === "Team") expect(screen.queryByText(team.name)).toBeNull();
    }
    expect(count()).toBe(1);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
    await act(async () => expectNoWcagViolations(document.body));
  }, 15000);

  const interruptedSaves = (["Charter", "Repository"] as const).flatMap((kind) =>
    ([
      "cancelled", "reopened", "lost first", "refused", "replaced", "saved again", "unavailable",
      "later confirmation", "earlier refusal", "later refusal",
    ] as const)
      .map((route) => ({ kind, route })));

  it.each(interruptedSaves)(
    "keeps an unconfirmed $kind save on its Project after Cancel ($route)",
    async ({ kind, route }) => {
      const user = userEvent.setup();
      const first = createDeferred<unknown>();
      const binding = kind === "Repository";
      const command = binding ? "bind_project_repository" : "revise_project_charter";
      const open = binding ? "Revise Repository Binding" : "Revise Charter";
      const submit = binding ? "Bind Repository revision 2" : "Publish revision 2";
      const label = binding ? "Check 1 arguments" : "Purpose";
      const uncertain = binding
        ? "Beacon could not confirm whether the Repository binding was saved."
        : "Beacon could not confirm whether the Charter revision was published.";
      const stale = binding ? "stale_project_repository" : "stale_charter_revision";
      const saved = binding
        ? { ...n15Repository(N15_A, "New draft"), revision: 2, authoredAtMs: 301 }
        : alphaCharterRev2();
      let writes = 0;
      const refusedAgain = route === "earlier refusal" || route === "later refusal";
      const retry = refusedAgain || route === "later confirmation" || route === "saved again";
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === command) {
          if (++writes === 1) return first.promise;
          return refusedAgain ? Promise.reject({ code: stale }) : Promise.resolve(saved);
        }
        return base(cmd, args);
      });
      const click = (name: string) => user.click(screen.getByRole("button", { name }));
      const edit = async (text: string) => {
        await click(open);
        const field = screen.getByLabelText(label);
        await user.clear(field);
        await user.type(field, text);
        return field;
      };
      const settle = () => act(async () => {
        if (route === "refused") first.reject({ code: stale });
        else if (route === "cancelled") first.reject(new Error("interrupted"));
        else if (route === "unavailable") {
          first.reject({ code: binding ? "project_repository_unavailable" : "project_unavailable" });
        } else first.reject({ code: "local_request_failed" });
        await first.promise.catch(() => {});
      });
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await edit("Original");
      await click(submit);
      expect(writes).toBe(1);
      await refuseBravo(user);
      if (route === "lost first") {
        await settle();
        expect(screen.getByRole("alert")).toHaveTextContent(uncertain);
      }
      await click("Cancel");
      expect(screen.queryByLabelText(label)).toBeNull();
      if (route === "lost first") expect(screen.getByText(uncertain)).toHaveAttribute("role", "status");
      if (route === "replaced") await click("All Projects");
      const keep = route === "reopened" || route === "lost first" || route === "refused";
      const later = keep || retry ? await edit("New draft") : null;
      if (route === "later confirmation" || route === "later refusal") {
        await settle();
        expect(screen.getByText(uncertain)).toBeVisible();
      }
      if (retry) await click(submit);
      if (route !== "lost first" && route !== "later confirmation" && route !== "later refusal") await settle();
      if (retry && !refusedAgain) {
        expect(screen.getByText(binding ? /Repository revision 2 · Charter revision 1/ : "Charter revision 2")).toBeVisible();
      }
      if (keep) {
        expect(screen.getByLabelText(label)).toBe(later);
        expect(later).toHaveValue("New draft");
        expect(later).toHaveFocus();
      }
      expect(writes).toBe(retry ? 2 : 1);
      const staleNotice = /This (binding|Charter) changed/;
      if (refusedAgain) expect(screen.getByRole("alert")).toHaveTextContent(staleNotice);
      else expect(screen.queryByText(staleNotice)).toBeNull();
      expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
      if (route === "cancelled" || route === "reopened" || route === "lost first" ||
          route === "unavailable" || refusedAgain) {
        const note = screen.getByText(uncertain);
        expect(note).toBeVisible();
        expect(note).toHaveAttribute("role", "status");
        await act(async () => expectNoWcagViolations(document.body));
        if (keep || refusedAgain) await click("Cancel");
        await click("All Projects");
      } else {
        await act(async () => expectNoWcagViolations(document.body));
      }
      expect(screen.queryByText(uncertain)).toBeNull();
    },
    15000,
  );

  it.each(["Charter", "Repository"] as const)(
    "keeps the actual %s text when the save finishes on Briefing",
    async (kind) => {
      const user = userEvent.setup();
      const reply = createDeferred<unknown>();
      const binding = kind === "Repository";
      const command = binding ? "bind_project_repository" : "revise_project_charter";
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === command) return reply.promise;
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      const control = () => screen.getByLabelText(binding ? "Check 1 arguments" : "Purpose");
      const saved = binding
        ? { ...n15Repository(N15_A, "submitted earlier"), revision: 2, authoredAtMs: 301 }
        : alphaCharterRev2();
      const submitted = binding ? "submitted earlier" : alphaCharterRev2().charter.purpose;
      const form = binding ? "Revise Repository Binding" : "Revise Charter";
      const count = () => invokeMock.mock.calls.filter(([cmd]) => cmd === command).length;
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click(form);
      await user.clear(control());
      await user.type(control(), submitted);
      await click(binding ? "Bind Repository revision 2" : "Publish revision 2");
      expect(count()).toBe(1);
      if (binding) await refuseBravo(user);
      await user.clear(control());
      await user.type(control(), "  unsaved later  ");
      expect(control()).toHaveValue("  unsaved later  ");
      await click("Briefing");
      expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
      expect(screen.queryByLabelText(binding ? "Check 1 arguments" : "Purpose")).toBeNull();
      await act(async () => {
        reply.resolve(saved);
        await reply.promise;
      });
      await click("Projects");
      expect(control()).toHaveValue("  unsaved later  ");
      if (binding) {
        expect(screen.getByText(/Your draft below is still based on revision 1/)).toBeVisible();
        expect(screen.getByText(/Repository revision 2 · Charter revision 1/)).toBeVisible();
        expect(screen.getByRole("button", { name: "Bind Repository revision 2" })).toBeVisible();
        expect(screen.queryByRole("button", { name: "Bind Repository revision 3" })).toBeNull();
        expect(invokeMock.mock.calls.find(([cmd]) => cmd === command)?.[1]).toMatchObject({
          projectId: N15_A, expectedPriorRepositoryRevision: 1, expectedCharterRevision: 1,
        });
      } else {
        expect(screen.getByText("Draft from Charter revision 1")).toBeVisible();
        expect(screen.getByText("Charter revision 2")).toBeVisible();
        expect(screen.getByRole("button", { name: "Publish revision 2" })).toBeDisabled();
      }
      expect(count()).toBe(1);
      await click("Cancel");
      await click(form);
      expect(control()).toHaveValue(submitted);
      expect(screen.getByRole("button", {
        name: binding ? "Bind Repository revision 3" : "Publish revision 3",
      })).toBeVisible();
      expect(count()).toBe(1);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it("keeps newer Create text and requires a new decision after the Project was created", async () => {
    const user = userEvent.setup();
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    const reply = createDeferred<unknown>();
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "create_project") return reply.promise;
      if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
      return base(cmd, args);
    });
    render(<App />);
    await screen.findByText("No Receipts yet.");
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: "Create Project" }));
    await fillAndSubmitProjectComposer(user, "Gamma Project");
    const field = screen.getByLabelText("Project name");
    await user.clear(field);
    await user.type(field, "Delta Project");
    await act(async () => {
      reply.resolve(n15Project(RECOVERY_GAMMA, "Gamma Project"));
      await reply.promise;
    });
    expect(field).toHaveFocus();
    expect(screen.getByLabelText("Project name")).toHaveValue("Delta Project");
    expect(screen.getByText(/Gamma Project was created/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();
    fireEvent.submit(screen.getByRole("form", { name: "Create Project" }));
    const useEdits = screen.getByRole("button", { name: "Use edits for a new Project" });
    act(() => useEdits.focus());
    await user.keyboard("{Enter}");
    expect(field).toHaveFocus();
    expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
    expect(screen.getByLabelText("Project name")).toHaveValue("Delta Project");
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "create_project")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findAllByRole("button", { name: /Gamma Project/ })).toHaveLength(1);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it.each(["typing", "reopened", "reopened after refusal", "binding", "binding refused"] as const)(
    "preserves the original draft basis and requires explicit adoption (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      const charter = createDeferred<unknown>();
      const saved = alphaCharterRev2();
      const heldBinding = createDeferred<unknown>();
      const publishing: number[] = [];
      const binding: [number, number][] = [];
      const isBinding = mode.startsWith("binding");
      const refused = mode === "reopened after refusal";
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "revise_project_charter") {
          const { expectedCurrentRevision } = args as { expectedCurrentRevision: number };
          publishing.push(expectedCurrentRevision);
          if (publishing.length === 1) return charter.promise;
          return Promise.resolve({
            ...saved,
            charter: { ...saved.charter, revision: 3, authoredAtMs: 303, purpose: "Later text" },
          });
        }
        if (cmd === "bind_project_repository") {
          const request = args as { expectedCharterRevision: number; expectedPriorRepositoryRevision: number };
          binding.push([request.expectedCharterRevision, request.expectedPriorRepositoryRevision]);
          if (request.expectedCharterRevision === 1) return heldBinding.promise;
          return Promise.resolve({
            ...n15Repository(N15_A, "Later text"),
            charterRevision: 2,
            revision: 2,
            authoredAtMs: 303,
          });
        }
        return base(cmd, args);
      });

      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Charter");
      const purpose = screen.getByLabelText("Purpose");
      await user.clear(purpose);
      await user.type(purpose, saved.charter.purpose);
      await click("Publish revision 2");
      if (mode !== "typing") {
        await user.type(screen.getByLabelText("Beacon link"), `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
        await click("Open Beacon link");
        await screen.findByText("Beacon could not open the Project named by that link.");
        await click("Cancel");
        await click(isBinding ? "Revise Repository Binding" : "Revise Charter");
      }
      const field = screen.getByLabelText(isBinding ? "Check 1 arguments" : "Purpose");
      await user.clear(field);
      await user.type(field, "  Later text  ");
      if (mode === "binding refused") await click("Bind Repository revision 2");
      await act(async () => {
        if (refused) charter.reject({ code: "stale_charter_revision", message: "retired" });
        else charter.resolve(saved);
        await charter.promise.catch(() => {});
      });
      expect(screen.getByLabelText(isBinding ? "Check 1 arguments" : "Purpose")).toBe(field);
      expect(field).toHaveValue("  Later text  ");
      if (mode !== "binding refused") expect(field).toHaveFocus();
      if (refused) {
        expect(screen.queryByText("This Charter changed. Reload the current revision before publishing.")).toBeNull();
        expect(screen.getByRole("button", { name: "Publish revision 2" })).toBeEnabled();
        await act(async () => expectNoWcagViolations(document.body));
        return;
      }
      if (mode === "binding refused") {
        await act(async () => {
          heldBinding.reject({ code: "stale_charter_revision", message: "earlier Charter" });
          await heldBinding.promise.catch(() => {});
        });
        expect(await screen.findByText("This Charter changed. Reload the current revision before publishing.")).toBeVisible();
      }
      expect(screen.getByText("Charter revision 2")).toBeVisible();
      expect(screen.getAllByText(saved.charter.purpose)[0]).toBeVisible();
      const send = screen.getByRole("button", { name: isBinding ? "Bind Repository revision 2" : "Publish revision 2" });
      expect(send).toBeDisabled();
      fireEvent.submit(send.closest("form")!);
      expect(publishing).toEqual([1]);
      expect(binding).toEqual(mode === "binding refused" ? [[1, 1]] : []);
      await act(async () => expectNoWcagViolations(document.body));
      const useCurrent = screen.getByRole("button", { name: "Use Charter revision 2 for this draft" });
      act(() => useCurrent.focus());
      await user.keyboard("{Enter}");
      expect(screen.getByLabelText(isBinding ? "Repository source" : "Purpose")).toHaveFocus();
      expect(field).toHaveValue("  Later text  ");
      expect(publishing).toEqual([1]);
      expect(binding).toEqual(mode === "binding refused" ? [[1, 1]] : []);
      await click(isBinding ? "Bind Repository revision 2" : "Publish revision 3");
      expect(publishing).toEqual(isBinding ? [1] : [1, 2]);
      expect(binding).toEqual(!isBinding ? [] : mode === "binding" ? [[2, 1]] : [[1, 1], [2, 1]]);
      expect(screen.queryByLabelText(isBinding ? "Check 1 arguments" : "Purpose")).toBeNull();
    },
    15000,
  );

  const displacedBinding = (["Team", "Policy", "Mission"] as const).flatMap((work) =>
    (["before", "after", "after retry"] as const).map((order) => ({ work, order })));

  it.each(displacedBinding)(
    "keeps a displaced Repository refusal across a $work save ($order)",
    async ({ work, order }) => {
      const user = userEvent.setup();
      const { resident, configuration, team, mission } = projectEditorFixture();
      const binding = createDeferred<unknown>();
      const save = createDeferred<unknown>();
      const retry = order === "after retry";
      const command = { Team: "form_team", Policy: "publish_project_policy", Mission: "admit_mission" }[work];
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      const notice = "Review the repository source, the base revision, and every declared check.";
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found", message: "gone" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "bind_project_repository") return binding.promise;
        if (cmd === command) {
          if (retry && count(command) === 1) return Promise.reject({ code: "local_request_failed" });
          return save.promise;
        }
        if (cmd === "residents") return Promise.resolve([resident]);
        if (cmd === "resident_configurations") return Promise.resolve([configuration]);
        if (cmd === "teams" && work === "Mission") return Promise.resolve([team]);
        if (cmd === "mission_publications") return Promise.resolve([]);
        if (cmd === "get_mission_completion") return Promise.resolve(null);
        if (cmd === "list_mission_outcome_candidates") return Promise.resolve({ candidates: [], nextAfterManifestDigest: null });
        if (cmd === "get_mission_classification") {
          return Promise.resolve({ missionId: mission.id, observedAtEventSeq: "128", publishedPolicy: null, latest: null });
        }
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Repository Binding");
      const field = screen.getByLabelText("Pinned base revision");
      await user.clear(field);
      await user.type(field, "invalid");
      await click("Bind Repository revision 2");
      expect(count("bind_project_repository")).toBe(1);
      await refuseBravo(user);
      if (work === "Team") {
        await click("Form Team");
        await user.type(await screen.findByLabelText("Team name"), team.name);
        await user.click(screen.getByRole("checkbox", { name: "Northstar — lead" }));
        await click("Form Team");
      } else if (work === "Policy") {
        await click("Publish Team Lead Policy");
        await click("Publish Policy revision 1");
      } else {
        await click("Admit Mission");
        await user.click(missionChoice(team));
        await user.type(screen.getByLabelText("Desired outcome"), mission.desiredOutcome);
        await user.type(screen.getByLabelText("Success conditions"), mission.successConditions[0]);
        await click("Admit Mission");
      }
      expect(field).not.toBeInTheDocument();
      expect(count(command)).toBe(1);
      if (retry) {
        expect(screen.getByRole("alert")).toHaveTextContent("could not confirm whether the " + work);
        await click({ Team: "Form Team", Mission: "Admit Mission", Policy: "Publish Policy revision 1" }[work]);
        expect(count(command)).toBe(2);
      }
      const refuse = () => act(async () => {
        binding.reject({ code: "invalid_project_repository" });
        await binding.promise.catch(() => {});
      });
      if (order === "before") await refuse();
      await act(async () => {
        save.resolve({ Team: team, Policy: bcn300Policy(N15_A), Mission: mission }[work]);
        await save.promise;
      });
      const saved = { Team: team.name, Policy: /Policy revision 1 · Charter revision 1/, Mission: mission.desiredOutcome };
      expect(screen.getByText(saved[work])).toBeVisible();
      expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
      if (order !== "before") await refuse();
      expect(screen.getByText(/Repository revision 1 · Charter revision 1/)).toBeVisible();
      expect(count("bind_project_repository")).toBe(1);
      expect(count(command)).toBe(retry ? 2 : 1);
      // Only Policy compares the prior revision. A second confirmed Team or
      // Mission cannot tell us what happened to the first submission.
      const uncertain = screen.queryByText(/could not confirm whether/);
      if (retry && work !== "Policy") {
        expect(uncertain).toHaveTextContent("could not confirm whether the " + work);
        expect(uncertain).toHaveAttribute("role", "status");
      } else {
        expect(uncertain).toBeNull();
      }
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText(notice)).toHaveAttribute("role", "status");
      await act(async () => expectNoWcagViolations(document.body));
      await click("Revise Repository Binding");
      expect(screen.queryByText(notice)).toBeNull();
    },
    15000,
  );

  it.each(["plain", "foreground task", "task settles first", "declined", "repeated"] as const)(
    "keeps one eligibility recheck across an unrelated action (%s)",
    async (order) => {
      const user = userEvent.setup();
      const { configuration } = projectEditorFixture();
      const follow = createDeferred<unknown>();
      const task = createDeferred<unknown>();
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "resident_configurations") {
          return count(cmd) === 1 ? Promise.resolve([configuration]) : follow.promise;
        }
        if (cmd === "set_session_timeout") return task.promise;
        return base(cmd, args);
      });
      render(<App />);
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Form Team");
      const name = await screen.findByLabelText("Team name");
      await user.type(name, "Visible");
      await click("Recheck eligibility");
      expect(count("resident_configurations")).toBe(2);
      const answer = () => act(async () => {
        follow.resolve([configuration]);
        await follow.promise;
      });
      const finish = async () => {
        await act(async () => {
          if (order === "declined") task.reject({ code: "invalid_session_timeout" });
          else task.resolve({ inactivityTimeoutMinutes: 15 });
          await task.promise.catch(() => {});
        });
      };
      if (order !== "plain") {
        await click("Save timeout");
        expect(count("set_session_timeout")).toBe(1);
        if (order === "foreground task") await answer();
        await finish();
        if (order === "repeated") {
          await click("Save timeout");
          expect(count("set_session_timeout")).toBe(2);
        }
      }
      if (order !== "foreground task") await answer();
      expect(name).toHaveValue("Visible");
      expect(count("form_team")).toBe(0);
      expect(await screen.findByText(/Eligibility updated/)).toBeVisible();
      expect(count("resident_configurations")).toBe(2);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each(["before revision", "before adoption", "after adoption", "no adoption", "unconfirmed"] as const)(
    "keeps a displaced Repository reply when adopting a Charter (%s)",
    async (order) => {
      const user = userEvent.setup();
      const charter = createDeferred<unknown>();
      const binding = createDeferred<unknown>();
      const saved = alphaCharterRev2();
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      const notice = "This Charter changed. Reload the current revision before publishing.";
      const unknown = "Beacon could not confirm whether the Repository binding was saved.";
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "revise_project_charter") return charter.promise;
        if (cmd === "bind_project_repository") return binding.promise;
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Charter");
      await user.clear(screen.getByLabelText("Purpose"));
      await user.type(screen.getByLabelText("Purpose"), saved.charter.purpose);
      await click("Publish revision 2");
      expect(count("revise_project_charter")).toBe(1);
      await refuseBravo(user);
      await click("Cancel");
      await click("Revise Repository Binding");
      await user.type(screen.getByLabelText("Check 1 arguments"), "Changed");
      await click("Bind Repository revision 2");
      expect(count("bind_project_repository")).toBe(1);
      await refuseBravo(user);
      await click("Publish Team Lead Policy");
      await user.click(screen.getByRole("checkbox", { name: "Evaluations" }));
      const input = screen.getByLabelText("Evaluation minimum count");
      await user.clear(input);
      await user.type(input, "2");
      const tell = () => act(async () => {
        binding.reject({ code: order === "unconfirmed" ? "local_request_failed" : "stale_charter_revision" });
        await binding.promise.catch(() => {});
      });
      const message = order === "unconfirmed" ? unknown : notice;
      const expectStatus = () => expect(screen.getByText(message)).toHaveAttribute("role", "status");
      if (order === "before revision") {
        await tell();
        expectStatus();
      }
      await act(async () => {
        charter.resolve(saved);
        await charter.promise;
      });
      expect(screen.getByText("Charter revision 2")).toBeVisible();
      if (order === "before adoption") await tell();
      if (order.startsWith("before")) expectStatus();
      if (order !== "no adoption") await click("Use Charter revision 2 for this draft");
      if (!order.startsWith("before")) await tell();
      expect(input).toHaveValue(2);
      expect(count("bind_project_repository")).toBe(1);
      expect(count("revise_project_charter")).toBe(1);
      expect(count("publish_project_policy")).toBe(0);
      expectStatus();
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each(["before", "after", "stale before", "stale after", "cancel", "reopen", "unknown"] as const)(
    "retains the same Repository draft across Charter adoption (%s)",
    async (order) => {
      const user = userEvent.setup();
      const revision = createDeferred<unknown>();
      const binding = createDeferred<unknown>();
      const saved = alphaCharterRev2();
      const stale = "This Charter changed. Reload the current revision before publishing.";
      const invalid = "Review the repository source, the base revision, and every declared check.";
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      installN16ProjectAdapter({ bravoProjectFailure: { code: "project_not_found" } });
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "revise_project_charter") return revision.promise;
        if (cmd === "bind_project_repository") return binding.promise;
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click("Revise Charter");
      await user.clear(screen.getByLabelText("Purpose"));
      await user.type(screen.getByLabelText("Purpose"), saved.charter.purpose);
      await click("Publish revision 2");
      await refuseBravo(user);
      await click("Cancel");
      await click("Revise Repository Binding");
      const field = screen.getByLabelText("Pinned base revision");
      if (!order.startsWith("stale")) {
        await user.clear(field);
        await user.type(field, "invalid");
      } else {
        await user.type(screen.getByLabelText("Check 1 arguments"), " changed");
      }
      await click("Bind Repository revision 2");
      expect(count("bind_project_repository")).toBe(1);
      await refuseBravo(user);
      await act(async () => {
        revision.resolve(saved);
        await revision.promise;
      });
      const answer = () => act(async () => {
        const code = order.startsWith("stale") ? "stale_charter_revision"
          : order === "unknown" ? "local_request_failed" : "invalid_project_repository";
        binding.reject({ code });
        await binding.promise.catch(() => {});
      });
      if (order.endsWith("before")) {
        await answer();
        expect(screen.getByText(order === "before" ? invalid : stale)).toBeVisible();
      }
      await click("Use Charter revision 2 for this draft");
      if (order === "cancel" || order === "reopen") {
        await click("Cancel");
        if (order === "reopen") await click("Revise Repository Binding");
      }
      if (!order.endsWith("before")) await answer();
      expect(count("bind_project_repository")).toBe(1);
      expect(count("revise_project_charter")).toBe(1);
      expect(screen.queryByText(stale)).toBeNull();
      if (order === "cancel" || order === "reopen") {
        expect(field).not.toBeInTheDocument();
        expect(screen.queryByText(invalid)).toBeNull();
      } else {
        expect(screen.getByLabelText("Pinned base revision")).toBe(field);
        if (!order.startsWith("stale")) expect(field).toHaveValue("invalid");
        if (order === "unknown") {
          expect(screen.getByText(/could not confirm whether the Repository binding/)).toBeVisible();
        } else if (!order.startsWith("stale")) {
          expect(screen.getByText(invalid)).toHaveAttribute("role", "status");
        }
      }
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each([
    ["Mission", "preflight"], ["Team", "preflight"], ["Mission", "open"], ["Team", "open"],
  ] as const)(
    "keeps %s fields editable during a pending %s without permitting a submission",
    async (work, request) => {
      const user = userEvent.setup();
      const { configuration, resident, team } = projectEditorFixture();
      const held = createDeferred<unknown>();
      const mission = work === "Mission";
      const submit = mission ? "Admit Mission" : "Form Team";
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "teams" && mission) return Promise.resolve([team]);
        if (cmd === "residents") return Promise.resolve([resident]);
        if (cmd === "resident_configurations") return Promise.resolve([configuration]);
        if (cmd === "preflight_project_checks") return held.promise;
        if (cmd === "project" && (args as { projectId: string }).projectId === N15_B) return held.promise;
        return base(cmd, args);
      });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await openAlphaFromBriefing(user);
      await click(submit);
      const field = await screen.findByLabelText(mission ? "Desired outcome" : "Team name");
      await user.type(field, "Kept");
      if (request === "preflight") {
        await click("Preflight checks");
        expect(count("preflight_project_checks")).toBe(1);
      } else {
        await user.type(screen.getByLabelText("Beacon link"), `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`);
        await click("Open Beacon link");
        expect(count("project")).toBe(2);
      }
      await user.type(field, " draft");
      expect(field).toHaveValue("Kept draft");
      if (mission) {
        await user.click(missionChoice(team));
        for (const name of ["Success conditions", "Mission constraints", "Mission prohibitions"]) {
          await user.type(screen.getByLabelText(name), name);
          expect(screen.getByLabelText(name)).toHaveValue(name);
        }
      } else {
        const member = screen.getByRole("checkbox", { name: "Northstar — lead" });
        await user.click(member);
        expect(member).toBeChecked();
      }
      const button = screen.getByRole("button", { name: submit });
      expect(button).toBeDisabled();
      fireEvent.submit(button.closest("form")!);
      expect(count("admit_mission") + count("form_team")).toBe(0);
      await act(async () => {
        held.reject({ code: request === "open" ? "project_not_found" : "local_request_failed" });
        await held.promise.catch(() => {});
      });
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(field).toHaveValue("Kept draft");
      expect(button).toBeEnabled();
      expect(count("admit_mission") + count("form_team")).toBe(0);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );
});
