import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  acceptedOrganization,
  recentPage,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
  N15_A,
  N15_B,
  installN16ProjectAdapter,
  createDeferred,
  makeChoiceRows,
  linkLifecycleSampleAvailable,
  linkStatusTexts,
  RECOVERY_GAMMA,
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

  it.each(["pending", "invalid", "unconfirmed"] as const)(
    "keeps an earlier unconfirmed Create visible through a second submission (%s)",
    async (outcome) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const later = createDeferred<unknown>();
      const warning = /earlier request to create “Gamma Project”/i;
      let calls = 0;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "create_project") {
          if (++calls === 1) return Promise.reject({ code: "local_request_failed", message: "no reply" });
          return later.promise;
        }
        return base(cmd, args);
      });
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      await click("Projects");
      await screen.findByRole("button", { name: /Alpha Project/i });
      await click("Create Project");
      await fillAndSubmitProjectComposer(user, "Gamma Project");
      expect(await screen.findByRole("alert")).toHaveTextContent("Gamma Project");
      expect(screen.queryByText(warning)).toBeNull();
      const name = screen.getByLabelText("Project name");
      await user.clear(name);
      await user.type(name, "Delta Project");
      await click("Create Project");
      expect(calls).toBe(2);
      if (outcome === "pending") expect(screen.getByText(warning)).toBeVisible();
      await act(async () => {
        later.reject({ code: outcome === "unconfirmed" ? "local_request_failed" : "invalid_project" });
        await later.promise.catch(() => {});
      });
      expect(screen.getByRole("alert")).toHaveTextContent(
        outcome === "unconfirmed" ? "Delta Project" : "Review the Project name",
      );
      expect(name).toHaveValue("Delta Project");
      expect(screen.getByText(warning)).toBeVisible();
      expect(screen.queryByText(/earlier request to create “Delta Project”/i)).toBeNull();
      await click("Cancel");
      expect(screen.getByText(warning)).toBeVisible();
      expect(screen.queryByText(/earlier request to create “Delta Project”/i) !== null)
        .toBe(outcome === "unconfirmed");
      expect(calls).toBe(2);
      await act(async () => expectNoWcagViolations(document.body));
    },
  );

  it.each(["Briefing", "list", "new draft", "other Project", "before departure", "refused"] as const)(
    "keeps an unanswered Create discoverable from the portfolio after leaving for %s",
    async (route) => {
      const user = userEvent.setup();
      const pending = createDeferred<unknown>();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "create_project") return pending.promise;
        return base(cmd, args);
      });
      const click = async (name: string | RegExp) => user.click(await screen.findByRole("button", { name }));
      const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
      const warning = /earlier request to create “Gamma Project”/i;
      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await click("Projects");
      await screen.findByRole("button", { name: /Alpha Project/i });
      await click("Create Project");
      await fillAndSubmitProjectComposer(user, "Gamma Project");
      expect(count("create_project")).toBe(1);
      const loseReply = () => act(async () => {
        pending.reject({ code: route === "refused" ? "invalid_project" : "local_request_failed", message: "no reply" });
        await pending.promise.catch(() => {});
      });
      if (route === "before departure") {
        await loseReply();
        expect(screen.getByRole("alert")).toHaveTextContent("Gamma Project");
        expect(screen.queryByText(warning)).toBeNull();
      }
      await click("Briefing");
      if (route !== "Briefing") await click("Projects");
      if (route === "new draft") {
        await click("Create Project");
        await user.type(screen.getByLabelText("Project name"), "Gamma Project");
        await user.type(screen.getByLabelText("Purpose"), "Keep this different text");
      } else if (route === "other Project") {
        await click(/Alpha Project/i);
        await screen.findByRole("heading", { name: "Alpha Project" });
      }
      const focused = document.activeElement;
      if (route !== "before departure") await loseReply();
      expect(document.activeElement).toBe(focused);
      if (route === "Briefing" || route === "other Project") {
        expect(screen.queryByText(warning)).toBeNull();
        await click(route === "Briefing" ? "Projects" : "All Projects");
      } else if (route === "new draft") {
        expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
        expect(screen.getByLabelText("Purpose")).toHaveValue("Keep this different text");
        expect(screen.getByLabelText("Purpose")).toHaveFocus();
        expect(screen.getByText(warning)).toHaveAttribute("role", "status");
        await click("Cancel");
      }
      expect(screen.getByRole("button", { name: /Alpha Project/i })).toBeVisible();
      expect(screen.queryByLabelText("Project name")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      if (route === "refused") expect(screen.queryByText(warning)).toBeNull();
      else {
        const note = screen.getByText(warning);
        expect(note).toHaveAttribute("role", "status");
        expect(note).toHaveTextContent(/may already exist/i);
        expect(note).toHaveTextContent(/reopen Beacon/i);
      }
      expect(count("create_project")).toBe(1);
      expect(count("projects")).toBe(1);
      expect(count("project")).toBe(route === "other Project" ? 1 : 0);
      await act(async () => expectNoWcagViolations(document.body));
    },
    15000,
  );

  it.each([
    "same-projects-rail-success",
    "same-projects-rail-refusal",
    "malformed-link-success",
    "malformed-link-refusal",
    "foreign-link-success",
    "foreign-link-refusal",
    "absent-link-success",
    "absent-link-refusal",
  ] as const)(
    "BCN-299 Project settlement: pending Create form stays single-owner across same rail and refused links (%s)",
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
      const createDeferredObj = createDeferred<unknown>();
      let createCalls = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "projects") return Promise.resolve([alphaSummary, bravoSummary]);
        if (cmd === "create_project") {
          createCalls += 1;
          return createDeferredObj.promise;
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
      expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();

      if (mode.startsWith("same-projects-rail-")) {
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
      } else if (mode.startsWith("malformed-link-")) {
        await user.type(screen.getByLabelText("Beacon link"), "not-a-beacon-link");
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(linkStatusTexts()[0]).toMatch(/^Beacon did not recognize that link/);
      } else if (mode.startsWith("foreign-link-")) {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${RECOVERY_WS2}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(linkStatusTexts()).toEqual([
          "Refused: this Beacon link belongs to another Workspace.",
        ]);
      } else {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${RECOVERY_ABSENT}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        expect(linkStatusTexts()).toEqual([
          "No Project with that identity exists in this Workspace.",
        ]);
      }

      // Same submitted form must stay protected from repeat (UI disabled + keyboard/submit guard).
      const submitButton = screen.getByRole("button", { name: "Create Project" });
      expect(submitButton).toBeDisabled();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
      await user.click(screen.getByLabelText("Project name"));
      await user.keyboard("{Enter}");
      fireEvent.submit(screen.getByRole("form", { name: "Create Project" }));
      expect(createCalls).toBe(1);

      if (mode.endsWith("-success")) {
        await act(async () => {
          createDeferredObj.resolve(gamma);
          await createDeferredObj.promise;
        });
        expect(await screen.findByRole("heading", { name: "Gamma Project" })).toBeVisible();
        expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
      } else {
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
      }
      expect(createCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "open refused first", "lost first, then refused", "open succeeds first", "lost first, then opened",
  ] as const)("keeps an unconfirmed Create with its own form during an Alpha link (%s)", async (route) => {
    const user = userEvent.setup();
    const opening = createDeferred<unknown>();
    const creating = createDeferred<unknown>();
    installN16ProjectAdapter();
    const base = invokeMock.getMockImplementation()!;
    const count = (name: string) => invokeMock.mock.calls.filter(([cmd]) => cmd === name).length;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "create_project") return creating.promise;
      if (cmd === "project") return opening.promise;
      return base(cmd, args);
    });
    const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
    const refused = route.includes("refused");
    const lostFirst = route.startsWith("lost first");
    const warning = /could not confirm whether the Project was created/i;
    const lose = async () => act(async () => {
      creating.reject({ code: "local_request_failed", message: "transport interrupted" });
      await creating.promise.catch(() => {});
    });
    const settle = async () => act(async () => {
      if (refused) opening.reject({ code: "project_not_found", message: "unavailable" });
      else opening.resolve(makeWorkspaceProject(N15_A, "Alpha Project", acceptedOrganization.workspaceId));
      await opening.promise.catch(() => {});
    });
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await click("Projects");
    await screen.findByRole("button", { name: /Alpha Project/i });
    await click("Create Project");
    await fillAndSubmitProjectComposer(user, "Gamma Project");
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
    );
    await click("Open Beacon link");
    expect(count("create_project")).toBe(1);
    expect(count("project")).toBe(1);
    if (lostFirst) {
      await lose();
      expect(screen.getByText(warning)).toHaveTextContent("Gamma Project");
      await settle();
    } else {
      await settle();
      if (refused) {
        expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();
        fireEvent.submit(screen.getByRole("form", { name: "Create Project" }));
      }
      await lose();
    }
    if (refused) {
      expect(linkStatusTexts()).toEqual(["Beacon could not open the Project named by that link."]);
      expect(screen.getByText("That Project is no longer available in this Workspace.")).toBeVisible();
      expect(screen.getByText(warning)).toHaveTextContent("Gamma Project");
      expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
      expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
      await click("Cancel");
      expect(screen.getByText("That Project is no longer available in this Workspace.")).toBeVisible();
    } else {
      expect(screen.getByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expect(screen.queryByLabelText("Project name")).toBeNull();
      expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
    }
    expect(screen.queryByText(warning)).toBeNull();
    expect(count("create_project")).toBe(1);
    expect(count("project")).toBe(1);
    expect(count("projects")).toBe(1);
    await act(async () => expectNoWcagViolations(document.body));
  }, 15000);

  it.each(["failed-alpha-open-then-gamma-success", "failed-alpha-open-then-gamma-refusal"] as const)(
    "BCN-299 Project settlement: failed superseding Project open keeps pending Create protected and avoids stranding (%s)",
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
      const createDeferredObj = createDeferred<unknown>();
      let createCalls = 0;

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "projects") return Promise.resolve([alphaSummary, bravoSummary]);
        if (cmd === "create_project") {
          createCalls += 1;
          return createDeferredObj.promise;
        }
        if (cmd === "project" && id === N15_A) {
          return Promise.reject({ code: "project_not_found", message: "alpha missing" });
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

      // Submit a valid Alpha link whose backend open fails.
      await user.type(
        screen.getByLabelText("Beacon link"),
        `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
      );
      await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

      expect(
        await screen.findByText("That Project is no longer available in this Workspace."),
      ).toBeVisible();
      expect(linkStatusTexts()).toEqual([
        "Beacon could not open the Project named by that link.",
      ]);

      // Pending Gamma form must STILL be protected from repeat until its own call settles.
      expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();
      fireEvent.submit(screen.getByRole("form", { name: "Create Project" }));
      expect(createCalls).toBe(1);

      if (mode === "failed-alpha-open-then-gamma-success") {
        await act(async () => {
          createDeferredObj.resolve(gamma);
          await createDeferredObj.promise;
        });
        // Close the submitted composer with a visible row once; keep Alpha's failure messages intact.
        expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
        expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
        expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
        expect(
          screen.getByText("That Project is no longer available in this Workspace."),
        ).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Beacon could not open the Project named by that link.",
        ]);
      } else {
        await act(async () => {
          createDeferredObj.reject({ code: "invalid_project", message: "gamma rejected" });
          await createDeferredObj.promise.catch(() => {});
        });
        // Protect the newer choice's failure messages while unlocking the settled draft.
        expect(
          screen.getByText("That Project is no longer available in this Workspace."),
        ).toBeVisible();
        expect(screen.queryByText("Review the Project name and every Charter field.")).toBeNull();
        expect(linkStatusTexts()).toEqual([
          "Beacon could not open the Project named by that link.",
        ]);
        expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
        expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
      }
      expect(createCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "leave-for-briefing-reply-before-return",
    "leave-for-briefing-return-same-name-composer-success",
    "leave-for-briefing-return-same-name-composer-refusal",
    "leave-for-briefing-enter-bravo-details-not-globally-busy",
  ] as const)(
    "BCN-299 Project settlement: leaving for Briefing keeps navigation usable, never reopens Create, and protects newer composers and Project details (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const rows = makeChoiceRows();
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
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
        if (cmd === "projects") return Promise.resolve([alphaSummary, bravoSummary]);
        if (cmd === "create_project") {
          createCalls += 1;
          return createDeferredObj.promise;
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

      // Deliberately leave for Briefing while creation is still pending.
      await user.click(within(nav).getByRole("button", { name: "Briefing" }));
      expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
      expect(await screen.findByRole("button", { name: "Open Alpha Project" })).toBeEnabled();

      if (mode === "leave-for-briefing-reply-before-return") {
        await act(async () => {
          createDeferredObj.resolve(gamma);
          await createDeferredObj.promise;
        });
        expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);

        // Returning to Projects must show the portfolio, never reopen a fresh Create form.
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
        expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Return to Projects while Gamma creation is STILL pending.
      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      expect(screen.queryByRole("form", { name: "Create Project" })).toBeNull();
      expect(await screen.findByRole("button", { name: /Bravo Project/i })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();

      if (mode === "leave-for-briefing-enter-bravo-details-not-globally-busy") {
        await user.click(screen.getByRole("button", { name: /Bravo Project/i }));
        expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.getByRole("button", { name: "Revise Charter" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Revise Repository Binding" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "All Projects" })).toBeEnabled();

        await act(async () => {
          createDeferredObj.resolve(gamma);
          await createDeferredObj.promise;
        });
        expect(screen.getByRole("heading", { name: "Bravo Project" })).toBeVisible();
        expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
        expect(createCalls).toBe(1);
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      // Open a newer composer and type the exact same Project name to rule out name-based ownership.
      await user.click(screen.getByRole("button", { name: "Create Project" }));
      expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
      await user.type(screen.getByLabelText("Project name"), "Gamma Project");
      const purposeField = screen.getByLabelText("Purpose");
      await user.type(purposeField, "Newer composer draft purpose");
      expect(purposeField).toHaveFocus();

      await act(async () => {
        if (mode.endsWith("-success")) {
          createDeferredObj.resolve(gamma);
        } else {
          createDeferredObj.reject({ code: "invalid_project", message: "old gamma rejected" });
        }
        await createDeferredObj.promise.catch(() => {});
      });

      // Newer composer, its same-name draft, focus, enabled submit, and clean alerts stay intact.
      expect(screen.getByRole("form", { name: "Create Project" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Gamma Project" })).toBeNull();
      expect(screen.getByLabelText("Project name")).toHaveValue("Gamma Project");
      expect(purposeField).toHaveValue("Newer composer draft purpose");
      expect(purposeField).toHaveFocus();
      expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled();
      expect(screen.queryAllByRole("alert")).toEqual([]);

      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(await screen.findAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
      if (mode.endsWith("-success")) {
        expect(screen.getAllByRole("button", { name: /Gamma Project/i })).toHaveLength(1);
      } else {
        expect(screen.queryByRole("button", { name: /Gamma Project/i })).toBeNull();
      }
      expect(createCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "pending-first-list-plain-roster-old-success-after-fresh",
    "pending-first-list-plain-roster-old-failure-before-fresh",
    "pending-first-list-waiting-alpha-link-old-empty-before-fresh",
    "pending-first-list-fresh-refusal-stays-visible",
    "failed-first-list-recovers-after-sample-install",
    "already-loaded-list-refreshes-once",
  ] as const)(
    "BCN-299 Project settlement: Sample Project installation triggers one controlled Project list refresh without stale adoption or duplicates (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const sampleSummary = makeProjectSummary(SETTLEMENT_SAMPLE_ID, "Sample Task Tracker");
      const firstListDeferred = createDeferred<unknown>();
      const secondListDeferred = createDeferred<unknown>();
      let projectsCalls = 0;
      let installCalls = 0;
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "install_sample_project") {
          installCalls += 1;
          return Promise.resolve({
            outcome: "installed",
            installation: settlementSampleInstallation,
          });
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            if (mode === "failed-first-list-recovers-after-sample-install") {
              return Promise.reject({ code: "project_unavailable", message: "first list failed" });
            }
            if (mode === "already-loaded-list-refreshes-once") {
              return Promise.resolve([alphaSummary, bravoSummary]);
            }
            return firstListDeferred.promise;
          }
          return secondListDeferred.promise;
        }
        if (cmd === "project") {
          projectReads.push(String(id ?? ""));
        }
        return base(cmd, arg);
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });

      if (mode === "pending-first-list-waiting-alpha-link-old-empty-before-fresh") {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectsCalls).toBe(1));
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
      } else {
        await user.click(screen.getByRole("button", { name: "Projects" }));
        await waitFor(() => expect(projectsCalls).toBe(1));
      }

      if (mode === "failed-first-list-recovers-after-sample-install") {
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();
      } else if (mode === "already-loaded-list-refreshes-once") {
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
      } else {
        expect(screen.getByText("Loading Projects")).toBeVisible();
      }

      // Install Sample Project through the ordinary Sample card control.
      const installButton = await screen.findByRole("button", { name: "Install Sample Project" });
      await user.click(installButton);
      expect(await screen.findByText("Sample Project installed")).toBeVisible();
      expect(installCalls).toBe(1);

      // Must start exactly one fresh complete list read.
      await waitFor(() => expect(projectsCalls).toBe(2));

      if (mode === "pending-first-list-plain-roster-old-success-after-fresh") {
        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary, sampleSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(
          1,
        );
        expect(screen.getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);

        // Stale first list arriving AFTER fresh must not overwrite the verified roster.
        await act(async () => {
          firstListDeferred.resolve([alphaSummary]);
          await firstListDeferred.promise;
        });
        expect(screen.getAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.queryAllByRole("alert")).toEqual([]);
      } else if (mode === "pending-first-list-plain-roster-old-failure-before-fresh") {
        await act(async () => {
          firstListDeferred.reject({ code: "project_unavailable", message: "stale list 1 failed" });
          await firstListDeferred.promise.catch(() => {});
        });
        expect(screen.queryAllByRole("alert")).toEqual([]);

        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary, sampleSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(
          1,
        );
        expect(screen.queryAllByRole("alert")).toEqual([]);
      } else if (mode === "pending-first-list-waiting-alpha-link-old-empty-before-fresh") {
        // Stale empty first list must not claim Alpha is absent.
        await act(async () => {
          firstListDeferred.resolve([]);
          await firstListDeferred.promise;
        });
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);
        expect(projectReads).toEqual([]);

        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary, sampleSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(projectReads).toEqual([N15_A]);
        await user.click(screen.getByRole("button", { name: "All Projects" }));
        expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(
          1,
        );
      } else if (mode === "pending-first-list-fresh-refusal-stays-visible") {
        await act(async () => {
          secondListDeferred.reject({ code: "project_unavailable", message: "fresh list failed" });
          await secondListDeferred.promise.catch(() => {});
        });
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();

        // Stale first list succeeding after fresh refusal must not clear the fresh refusal.
        await act(async () => {
          firstListDeferred.resolve([alphaSummary, bravoSummary]);
          await firstListDeferred.promise;
        });
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();
        expect(screen.queryByRole("button", { name: /Alpha Project/i })).toBeNull();
      } else {
        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary, sampleSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findAllByRole("button", { name: /Sample Task Tracker/i })).toHaveLength(
          1,
        );
        expect(screen.getAllByRole("button", { name: /Alpha Project/i })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: /Bravo Project/i })).toHaveLength(1);
        expect(screen.queryAllByRole("alert")).toEqual([]);
      }

      expect(projectsCalls).toBe(2);
      expect(installCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );

  it.each([
    "rail-retry-keeps-error-until-success-and-single-retry-while-loading",
    "rail-retry-second-failure-stays-visible",
    "rail-retry-preserves-unrelated-error",
    "valid-link-retries-failed-list-and-opens-alpha",
    "valid-link-retry-second-failure-stays-visible-and-allows-next-deliberate-retry",
    "loaded-list-rail-click-does-not-reload",
  ] as const)(
    "BCN-299 Project settlement: failed Project list stays visible and retries explicitly via current Projects rail or valid link (%s)",
    async (mode) => {
      const user = userEvent.setup();
      installN16ProjectAdapter();
      const base = invokeMock.getMockImplementation()!;
      const alphaSummary = makeProjectSummary(N15_A, "Alpha Project");
      const bravoSummary = makeProjectSummary(N15_B, "Bravo Project");
      const secondListDeferred = createDeferred<unknown>();
      const thirdListDeferred = createDeferred<unknown>();
      let projectsCalls = 0;
      const projectReads: string[] = [];

      invokeMock.mockImplementation((cmd, arg) => {
        const id = (arg as { projectId?: string } | undefined)?.projectId;
        if (cmd === "sample_project_status") return Promise.resolve(linkLifecycleSampleAvailable);
        if (cmd === "set_session_timeout" && mode === "rail-retry-preserves-unrelated-error") {
          return Promise.reject({ code: "invalid_session_timeout", message: "bad timeout" });
        }
        if (cmd === "projects") {
          projectsCalls += 1;
          if (mode === "loaded-list-rail-click-does-not-reload") {
            return Promise.resolve([alphaSummary, bravoSummary]);
          }
          if (projectsCalls === 1) {
            return Promise.reject({ code: "project_unavailable", message: "list 1 failed" });
          }
          if (projectsCalls === 2) {
            if (
              mode === "rail-retry-second-failure-stays-visible" ||
              mode === "valid-link-retry-second-failure-stays-visible-and-allows-next-deliberate-retry"
            ) {
              return Promise.reject({ code: "project_unavailable", message: "list 2 failed" });
            }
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
      await user.click(within(nav).getByRole("button", { name: "Projects" }));
      await waitFor(() => expect(projectsCalls).toBe(1));

      if (mode === "loaded-list-rail-click-does-not-reload") {
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(projectsCalls).toBe(1);
        expect(screen.getByRole("button", { name: /Alpha Project/i })).toBeVisible();
        expect(screen.getByRole("button", { name: /Bravo Project/i })).toBeVisible();
        await act(async () => expectNoWcagViolations(container));
        return;
      }

      expect(
        await screen.findByText("Beacon could not verify the Project state."),
      ).toBeVisible();

      if (mode === "rail-retry-keeps-error-until-success-and-single-retry-while-loading") {
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        await waitFor(() => expect(projectsCalls).toBe(2));
        // Error remains visible until the fresh read succeeds; a second click while loading does not duplicate.
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        expect(projectsCalls).toBe(2);
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();

        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
        expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
      } else if (mode === "rail-retry-second-failure-stays-visible") {
        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();
        expect(screen.queryByText("Loading Projects")).toBeNull();
        expect(screen.getByText(/Choose Projects again to retry/)).toBeVisible();
      } else if (mode === "rail-retry-preserves-unrelated-error") {
        await user.click(screen.getByRole("button", { name: "Save timeout" }));
        expect(
          await screen.findByText("Choose a timeout from 1 to 1,440 minutes."),
        ).toBeVisible();

        await user.click(within(nav).getByRole("button", { name: "Projects" }));
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(screen.getByText("Choose a timeout from 1 to 1,440 minutes.")).toBeVisible();

        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findByRole("button", { name: /Alpha Project/i })).toBeVisible();
        expect(screen.getByText("Choose a timeout from 1 to 1,440 minutes.")).toBeVisible();
      } else if (mode === "valid-link-retries-failed-list-and-opens-alpha") {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(screen.getByText("Beacon could not verify the Project state.")).toBeVisible();
        expect(linkStatusTexts()).toEqual([
          "Beacon has not evaluated projects yet. The saved link will open after it loads.",
        ]);

        await act(async () => {
          secondListDeferred.resolve([alphaSummary, bravoSummary]);
          await secondListDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(projectReads).toEqual([N15_A]);
        expect(screen.queryByText("Beacon could not verify the Project state.")).toBeNull();
        expect(screen.queryAllByRole("alert")).toEqual([]);
      } else {
        await user.type(
          screen.getByLabelText("Beacon link"),
          `beacon:/${acceptedOrganization.workspaceId}/project/${N15_A}`,
        );
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectsCalls).toBe(2));
        expect(
          await screen.findByText("Beacon could not verify the Project state."),
        ).toBeVisible();
        expect(projectReads).toEqual([]);

        // Next deliberate submit starts exactly one more retry and resolves cleanly.
        await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
        await waitFor(() => expect(projectsCalls).toBe(3));
        await act(async () => {
          thirdListDeferred.resolve([alphaSummary, bravoSummary]);
          await thirdListDeferred.promise;
        });
        expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
        expect(linkStatusTexts()).toEqual(["Opened the named Project from the Beacon link."]);
        expect(projectReads).toEqual([N15_A]);
        expect(screen.queryAllByRole("alert")).toEqual([]);
      }

      await act(async () => expectNoWcagViolations(container));
    },
    18000,
  );
});
