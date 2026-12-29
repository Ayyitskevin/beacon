import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import reviewFixture from "../../../crates/beacond/tests/fixtures/review-preview.json";

import { App } from "./App";
import { expectNoWcag22Violations, expectNoWcagViolations } from "./test/axe";
import {
  invokeMock,
  capabilities,
  sessionPolicy,
  monitorStatus,
  proposedOrganization,
  acceptedOrganization,
  inactiveResident,
  residentRoster,
  localModelReport,
  localModelReview,
  activeLocalModel,
  residentCapabilityCatalog,
  briefingProjects,
  recentRow,
  recentPage,
  encryptionReport,
  type Phase,
  status,
  mockInitialState,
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
  installN16ProjectAdapter,
  b12Team,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  it("moves focus to main content from the skip link", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    await user.tab();
    const skipLink = screen.getByRole("link", { name: "Skip to main content" });
    expect(skipLink).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("main")).toHaveFocus();
    await act(async () => expectNoWcag22Violations(document.body));
  });

  it.each(["{Enter}", " "])(
    "uses %s to enter Projects and continue past unavailable applications",
    async (activationKey) => {
      const user = userEvent.setup();
      mockInitialState("unlocked");
      const base = invokeMock.getMockImplementation();
      if (!base) throw new Error("initial invoke mock is unavailable");
      invokeMock.mockImplementation((command, args) => {
        if (command === "projects") return Promise.resolve([]);
        return base(command, args);
      });

      render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      const suiteNavigation = screen.getByRole("navigation", { name: "Beacon applications" });
      const briefing = within(suiteNavigation).getByRole("button", { name: "Briefing" });
      const projects = within(suiteNavigation).getByRole("button", { name: "Projects" });

      await user.tab();
      await user.tab();
      expect(briefing).toHaveFocus();
      await user.tab();
      expect(projects).toHaveFocus();
      for (const application of ["Conversations", "Knowledge", "Software"]) {
        expect(within(suiteNavigation).getByRole("button", { name: application })).toBeDisabled();
      }

      await user.keyboard(activationKey);
      expect(await screen.findByRole("heading", { name: "Projects" })).toBeVisible();
      expect(projects).toHaveAttribute("aria-current", "page");
      await user.tab();
      expect(screen.getByRole("button", { name: "Create Project" })).toHaveFocus();
      await act(async () => expectNoWcag22Violations(document.body));
    },
  );

  it("exposes the opt-in Sample Project from the authenticated Projects application", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation();
    if (!base) throw new Error("initial invoke mock is unavailable");
    invokeMock.mockImplementation((command, args) => {
      if (command === "projects") return Promise.resolve([]);
      if (command === "sample_project_status") {
        return Promise.resolve({
          state: "available",
          bundleVersion: 1,
          bundleDigest: {
            algorithm: "sha256",
            canonicalizer: "beacon.sample-project.bundle.v1",
            value: "7bdcf0a732856553c529dee2ec7dfcf9bbf691a5fb9b2558e74f05c1559dde8f",
          },
        });
      }
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));

    expect(await screen.findByText("Optional local proving project")).toBeVisible();
    expect(screen.getByRole("button", { name: "Install Sample Project" })).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("keeps Workspace material and Operator Commands closed before setup", async () => {
    mockInitialState("operator_setup_required");

    render(<App />);

    expect(
      await screen.findByRole("heading", { name: "Set up your operator account" }),
    ).toBeVisible();
    expect(invokeMock).toHaveBeenCalledWith("session_status");
    expect(await screen.findByText(/Passkeys are not available on this Linux build/i)).toBeVisible();
    expect(screen.getByText("Workspace access locked")).toBeVisible();
    const suiteNavigation = screen.getByRole("navigation", { name: "Beacon applications" });
    for (const button of within(suiteNavigation).getAllByRole("button")) {
      expect(button).toBeDisabled();
    }
    expect(screen.queryByText("Personal")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/workspace[_ -]id/i);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it.each([
    ["operator_setup_required", "Finish setup to open the saved Beacon link."],
    ["locked", "Unlock Beacon to open the saved Beacon link."],
  ] as const)("retains a pasted link while the session is %s", async (phase, message) => {
    const user = userEvent.setup();
    mockInitialState(phase);

    render(<App />);
    await screen.findByRole("heading", {
      name: phase === "locked" ? "Welcome back" : "Set up your operator account",
    });
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/44444444-4444-4444-8444-444444444444`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

    expect(screen.getByRole("status")).toHaveTextContent(message);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("opens a retained link after the operator unlocks", async () => {
    const user = userEvent.setup();
    mockInitialState("locked");
    const base = invokeMock.getMockImplementation();
    if (!base) throw new Error("initial invoke mock is unavailable");
    invokeMock.mockImplementation((command, args) => {
      if (command === "authenticate_password") return Promise.resolve(status("unlocked"));
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Welcome back" });
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/briefing`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    expect(screen.getByText("Unlock Beacon to open the saved Beacon link.")).toBeVisible();

    await user.type(screen.getByLabelText("Password"), "a long local passphrase");
    await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));

    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
    expect(await screen.findByText("Opened Briefing from the Beacon link.")).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("shows a saved Project link as not evaluated while Projects load, then opens it", async () => {
    const user = userEvent.setup();
    const project = {
      id: "44444444-4444-4444-8444-444444444444",
      workspaceId: acceptedOrganization.workspaceId,
      name: "Linked Project",
      charter: {
        revision: 1,
        purpose: "Open only after membership is evaluated.",
        desiredOutcomes: ["Reach the named Project"],
        constraints: [],
        prohibitions: [],
        autonomyProfile: "supervised",
        budgetBoundary: "no_spend",
        externalEffects: "prohibited",
        authoredAtMs: 123,
      },
      createdAtMs: 120,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: 1,
      autonomyProfile: "supervised",
      createdAtMs: 120,
    } as const;
    let resolveProjects!: (projects: (typeof summary)[]) => void;
    const loadingProjects = new Promise<(typeof summary)[]>((resolve) => {
      resolveProjects = resolve;
    });
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation();
    if (!base) throw new Error("initial invoke mock is unavailable");
    invokeMock.mockImplementation((command, args) => {
      if (command === "projects") return loadingProjects;
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") return Promise.resolve([project.charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams" || command === "missions") return Promise.resolve([]);
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/${project.id}`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

    expect(screen.getByText(/Beacon has not evaluated projects yet/)).toBeVisible();
    expect(screen.queryByText(/No Project with that identity/i)).not.toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("projects");

    await act(async () => resolveProjects([summary]));
    expect(await screen.findByRole("heading", { name: "Linked Project" })).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("visibly refuses a valid link from another Workspace", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.type(
      screen.getByLabelText("Beacon link"),
      "beacon:/99999999-9999-4999-8999-999999999999/project/44444444-4444-4444-8444-444444444444",
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

    expect(
      screen.getByText("Refused: this Beacon link belongs to another Workspace."),
    ).toBeVisible();
    expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("keeps an absent Project distinct from an unevaluated Project", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/44444444-4444-4444-8444-444444444444`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

    expect(
      await screen.findByText("No Project with that identity exists in this Workspace."),
    ).toBeVisible();
    expect(screen.queryByText(/has not evaluated projects yet/i)).not.toBeInTheDocument();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("copies canonical links from the Project and Mission that are shown", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const project = {
      id: "44444444-4444-4444-8444-444444444444",
      workspaceId: acceptedOrganization.workspaceId,
      name: "Linked Project",
      charter: {
        revision: 1,
        purpose: "Mint links from the object being shown.",
        desiredOutcomes: ["One canonical link"],
        constraints: [],
        prohibitions: [],
        autonomyProfile: "supervised",
        budgetBoundary: "no_spend",
        externalEffects: "prohibited",
        authoredAtMs: 123,
      },
      createdAtMs: 120,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: 1,
      autonomyProfile: "supervised",
      createdAtMs: 120,
    } as const;
    const mission = {
      id: "88888888-8888-4888-8888-888888888888",
      workspaceId: project.workspaceId,
      projectId: project.id,
      charterRevision: 1,
      teamId: "55555555-5555-4555-8555-555555555555",
      desiredOutcome: "Open the copied Mission",
      successConditions: ["The emitted link parses"],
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
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation();
    if (!base) throw new Error("initial invoke mock is unavailable");
    invokeMock.mockImplementation((command, args) => {
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") return Promise.resolve([project.charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([mission]);
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Linked Project/i }));
    await screen.findByText("Open the copied Mission");

    await user.click(screen.getByRole("button", { name: "Copy Project link" }));
    const projectLink = `beacon:/${project.workspaceId}/project/${project.id}`;
    expect(writeText).toHaveBeenLastCalledWith(projectLink);
    expect(screen.getByLabelText("Beacon link")).toHaveValue(projectLink);

    await user.click(screen.getByRole("button", { name: "Copy Mission link" }));
    const missionLink = `${projectLink}/mission/${mission.id}`;
    expect(writeText).toHaveBeenLastCalledWith(missionLink);
    expect(screen.getByLabelText("Beacon link")).toHaveValue(missionLink);
    expect(screen.getByText("Copied Mission link.")).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("opens a pasted Mission link after loading its Project and Mission roster", async () => {
    const user = userEvent.setup();
    const project = {
      id: "44444444-4444-4444-8444-444444444444",
      workspaceId: acceptedOrganization.workspaceId,
      name: "Mission link Project",
      charter: {
        revision: 1,
        purpose: "Resolve a Mission from the authenticated shell.",
        desiredOutcomes: ["Reach the exact Mission"],
        constraints: [],
        prohibitions: [],
        autonomyProfile: "supervised",
        budgetBoundary: "no_spend",
        externalEffects: "prohibited",
        authoredAtMs: 123,
      },
      createdAtMs: 120,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: 1,
      autonomyProfile: "supervised",
      createdAtMs: 120,
    } as const;
    const mission = {
      id: "88888888-8888-4888-8888-888888888888",
      workspaceId: project.workspaceId,
      projectId: project.id,
      charterRevision: 1,
      teamId: "55555555-5555-4555-8555-555555555555",
      desiredOutcome: "Reach this exact linked Mission",
      successConditions: ["The Mission is visibly selected"],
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
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation();
    if (!base) throw new Error("initial invoke mock is unavailable");
    invokeMock.mockImplementation((command, args) => {
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") return Promise.resolve([project.charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([mission]);
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${project.workspaceId}/project/${project.id}/mission/${mission.id}`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));

    await screen.findByText("Opened the named Mission from the Beacon link.");
    const outcome = screen.getByText(mission.desiredOutcome);
    expect(outcome.closest("article")).toHaveAttribute("aria-current", "true");
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("enrolls the Owner only after the one-time Recovery Key is confirmed saved", async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("operator_setup_required"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "begin_password_setup") {
        return Promise.resolve({ recoveryKey: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567" });
      }
      if (command === "complete_operator_setup") return Promise.resolve(status("unlocked"));
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Set up your operator account" });
    await user.type(screen.getByLabelText("Password"), "a long local passphrase");
    await user.type(screen.getByLabelText("Confirm password"), "a long local passphrase");
    await user.click(screen.getByRole("button", { name: "Create recovery key" }));

    expect(screen.getByText("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567")).toBeVisible();
    expect(screen.getByRole("button", { name: "Finish setup" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: /saved this Recovery Key offline/i }));
    await user.click(screen.getByRole("button", { name: "Finish setup" }));

    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
    expect(invokeMock).toHaveBeenCalledWith("complete_operator_setup", { recoverySaved: true });
    const suiteNavigation = screen.getByRole("navigation", { name: "Beacon applications" });
    expect(within(suiteNavigation).getByRole("button", { name: "Briefing" })).toBeEnabled();
    expect(within(suiteNavigation).getByRole("button", { name: "Projects" })).toBeEnabled();
    expect(within(suiteNavigation).getByRole("button", { name: "Conversations" })).toBeDisabled();
    expect(within(suiteNavigation).getByRole("button", { name: "Knowledge" })).toBeDisabled();
    expect(within(suiteNavigation).getByRole("button", { name: "Software" })).toBeDisabled();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("shows Briefing's recent Receipts of every kind, in the order the daemon sent", async () => {
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "recent_receipts") return Promise.resolve(recentPage());
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Run cccccccc"),
      expect.stringContaining("Run bbbbbbbb"),
      expect.stringContaining("Run aaaaaaaa"),
    ]);
    // Both kinds, each in its own vocabulary. The Project-scoped Query this
    // replaced could not carry an execution Receipt at all.
    expect(rows[0].textContent).toContain("Declared checks");
    expect(rows[1].textContent).toContain("Check preflight");
    expect(rows[1].textContent).toContain("Ledger");

    // One Query, and no fan-out: Briefing no longer opens Projects to read
    // Receipts.
    expect(invokeMock).toHaveBeenCalledWith("recent_receipts", { window: 50 });

    await act(async () => expectNoWcagViolations(container));
  });

  it("warns persistently while live-data encryption is disabled and rechecks on demand", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    let state: "enabled" | "disabled" = "disabled";
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "live_data_encryption_status") {
        return Promise.resolve(encryptionReport(state));
      }
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    expect(
      await screen.findByText(/Live data is not fully protected by disk encryption\./),
    ).toBeVisible();
    // Unobtrusive, but not dismissible: the condition, not the operator, ends it.
    expect(screen.queryByRole("button", { name: /dismiss|ignore|close/i })).toBeNull();

    await user.click(screen.getByRole("button", { name: "How to turn this on" }));
    expect(screen.getByText(/Turning on disk encryption on Linux/)).toBeVisible();
    // The destructive path is named, never handed over as a command to run.
    expect(container.textContent).not.toMatch(/reencrypt|cryptsetup-reencrypt/);
    expect(screen.getByText(/can destroy all data on the volume/)).toBeVisible();

    state = "enabled";
    await user.click(screen.getByRole("button", { name: "Recheck" }));
    expect(
      await screen.findByText(/Operating-system disk encryption detected/),
    ).toBeVisible();
    expect(
      screen.queryByText(/Live data is not fully protected by disk encryption\./),
    ).toBeNull();
    expect(invokeMock).toHaveBeenCalledWith("live_data_encryption_status");

    await act(async () => expectNoWcagViolations(container));
  });

  it("presents the ruled v1 reading as not evaluated rather than guessing", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "live_data_encryption_status") {
        return Promise.resolve(
          encryptionReport("unknown", "detection_not_evaluated", []),
        );
      }
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    expect(await screen.findByText(/Disk-encryption status is unknown\./)).toBeVisible();
    expect(screen.getByText(/detection was not evaluated in this version/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Recheck" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "How to turn this on" }));
    expect(
      screen.getByText(/records bounded Linux observations but does not evaluate LUKS coverage/),
    ).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("states the window, the receiptless Runs and the overflow the daemon reported", async () => {
    // Every number the panel shows is a number the page carries. The bound is
    // the daemon's; the interface reports it rather than choosing it.
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "recent_receipts") {
        return Promise.resolve(
          recentPage({
            runWindowApplied: 50,
            runsUnconfirmedInWindow: 3,
            runsInFlightInWindow: 42,
            runsVerifiedExcludedInWindow: 2,
            moreRunsExist: true,
          }),
        );
      }
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    const reading = await screen.findByText(/up to 50 recent Runs/);
    expect(reading.textContent).toMatch(/found 3 Receipts/);
    expect(reading.textContent).toMatch(/3 ended without a Receipt/);
    expect(reading.textContent).toMatch(/42 recorded as open/);
    expect(reading.textContent).toMatch(/2 recent Runs are verified but not shown in this view/);
    expect(reading.textContent).toMatch(/Older Runs exist/);
    // Runs, not Receipts: an older Run that recorded none sets the same flag.
    expect(reading.textContent).not.toMatch(/more Receipts/);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("does not call a window with no Receipts an empty Workspace", async () => {
    // The honest-absence case: the daemon walked 50 Runs, all of them recorded
    // no Receipt, and Older Runs exist. "No Receipts yet" would be an absolute
    // claim about the Workspace that this reading did not earn.
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "recent_receipts") {
        return Promise.resolve(
          recentPage({ receipts: [], runsUnconfirmedInWindow: 50, moreRunsExist: true }),
        );
      }
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    expect(
      await screen.findByText("No check Receipts to display."),
    ).toBeVisible();
    expect(screen.queryByText("No Receipts yet.")).toBeNull();
    const reading = screen.getByText(/up to 50 recent Runs/);
    expect(reading.textContent).toMatch(/found 0 Receipts/);
    expect(reading.textContent).toMatch(/50 ended without a Receipt/);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("says the Workspace has no Receipts only when the reading saw every Run", async () => {
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "recent_receipts") return Promise.resolve(recentPage({ receipts: [] }));
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    expect(await screen.findByText("No Receipts yet.")).toBeVisible();
    expect(screen.queryByText("No check Receipts to display.")).toBeNull();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("never presents a Receipt as work that succeeded", async () => {
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "recent_receipts") return Promise.resolve(recentPage());
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    // A Receipt records what a Run did. Preflight runs no check, and a
    // `completed` execution records that the checks RAN.
    expect(within(list).getByText(/Execution would be admissible — not a passing check/)).toBeVisible();
    expect(within(list).getByText(/every Declared Check ran — this does not say they passed/)).toBeVisible();
    // A word match cannot tell a claim from its denial, and both kinds deny
    // one. Every occurrence of an upgrade word in a row must be inside a
    // denial, so count them: one per row, and only in the two rows that deny.
    const rows = within(list).getAllByRole("listitem");
    for (const row of rows) {
      expect((row.textContent ?? "").match(/succeeded|success/gi) ?? []).toHaveLength(0);
      const passes = (row.textContent ?? "").match(/passing|passed/gi) ?? [];
      expect(passes.length).toBeLessThanOrEqual(1);
      if (passes.length === 1) {
        expect(row.textContent).toMatch(/not a passing check|does not say they passed/);
      }
    }
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("keeps a failed Receipt read apart from a Workspace with no Receipts", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    let attempts = 0;
    invokeMock.mockImplementation((command, args) => {
      if (command === "recent_receipts") {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject({ code: "preflight_unavailable", message: "unused" });
        }
        return Promise.resolve(recentPage({ receipts: [] }));
      }
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    // The shared code says "could not record the preflight", which is false for
    // a Query that records nothing. Translated at this seam.
    expect(
      await screen.findByText(/Beacon could not read recent Run and Receipt state\./),
    ).toBeVisible();
    expect(screen.queryByText("No Receipts yet.")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();
    expect(screen.queryByText(/could not be read/)).toBeNull();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("replaces verified exclusions on refresh, clears them on failure, and recovers on retry", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    let attempts = 0;
    invokeMock.mockImplementation((command, args) => {
      if (command === "recent_receipts") {
        attempts += 1;
        if (attempts === 1) {
          return Promise.resolve(recentPage({ receipts: [], runsVerifiedExcludedInWindow: 2 }));
        }
        if (attempts === 2) {
          return Promise.resolve(recentPage({ receipts: [], runsVerifiedExcludedInWindow: 0 }));
        }
        if (attempts === 3) {
          return Promise.reject({ code: "preflight_unavailable", message: "unused" });
        }
        return Promise.resolve(
          recentPage({ runsInFlightInWindow: 1, runsVerifiedExcludedInWindow: 1 }),
        );
      }
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(
      await screen.findByText(/2 recent Runs are verified but not shown in this view/),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    await vi.waitFor(() =>
      expect(screen.queryByText(/verified but not shown in this view/)).toBeNull(),
    );
    expect(screen.getByText("No Receipts yet.")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    expect(
      await screen.findByText(/Beacon could not read recent Run and Receipt state\./),
    ).toBeVisible();
    expect(screen.queryByText(/verified but not shown in this view/)).toBeNull();
    expect(screen.queryByText("No Receipts yet.")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    expect(
      await screen.findByText(/1 recent Run is verified but not shown in this view/),
    ).toBeVisible();
    expect(screen.getByText(/1 recorded as open/)).toBeVisible();
    expect(screen.queryByText(/could not be read/)).toBeNull();
    await act(async () => expectNoWcagViolations(container));
  });

  it("ignores a verified-exclusion reply that resolves after the session locks", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    let resolveRecent!: (page: ReturnType<typeof recentPage>) => void;
    const pendingRecent = new Promise<ReturnType<typeof recentPage>>((resolve) => {
      resolveRecent = resolve;
    });
    invokeMock.mockImplementation((command, args) => {
      if (command === "recent_receipts") return pendingRecent;
      if (command === "lock_session") return Promise.resolve(status("locked"));
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByRole("button", { name: "Refreshing…" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();

    await act(async () => {
      resolveRecent(recentPage({ receipts: [], runsVerifiedExcludedInWindow: 2 }));
      await Promise.resolve();
    });
    expect(screen.queryByText(/verified but not shown in this view/)).toBeNull();
    expect(screen.queryByRole("heading", { name: "Briefing" })).toBeNull();
    await act(async () => expectNoWcagViolations(container));
  });

  it("opens the exact Project from the keyboard when verified exclusions share the window", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    const alpha = n11Project(N11_A_ID, "Alpha Project", N11_A_PURPOSE);
    const bravo = n11Project(N11_B_ID, "Bravo Project", N11_B_PURPOSE);
    const asked: unknown[] = [];
    let receiptReads = 0;
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "recent_receipts") {
        receiptReads += 1;
        return Promise.resolve({ ...n11ReceiptPage(), runsVerifiedExcludedInWindow: 1 });
      }
      if (command === "project") {
        asked.push(args);
        return Promise.resolve(projectId === N11_B_ID ? bravo : alpha);
      }
      if (command === "project_charter_history") {
        return Promise.resolve([projectId === N11_B_ID ? bravo.charter : alpha.charter]);
      }
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams" || command === "missions") return Promise.resolve([]);
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(
      await screen.findByText(/1 recent Run is verified but not shown in this view/),
    ).toBeVisible();
    const list = screen.getByRole("list", { name: "Recent Receipts" });
    const readsBefore = receiptReads;

    const rows = within(list).getAllByRole("listitem");
    const open = within(rows[1]).getByRole("button", { name: "Open Bravo Project Project" });
    open.focus();
    await user.keyboard("{Enter}");

    await vi.waitFor(() => expect(asked).toEqual([{ projectId: N11_B_ID }]));
    expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
    expect(screen.getByText("Charter revision 1")).toBeVisible();
    expect(screen.getAllByText(N11_B_PURPOSE)[0]).toBeVisible();
    expect(screen.getByRole("heading", { name: "Authority envelope" })).toBeVisible();
    expect(screen.getByText("No spend")).toBeVisible();
    expect(screen.getByText("External effects prohibited")).toBeVisible();
    expect(screen.queryByText(/no work has started/i)).toBeNull();
    expect(screen.getByText("The Charter itself starts no work.")).toBeVisible();
    expect(receiptReads).toBe(readsBefore);
    await act(async () => expectNoWcagViolations(container));
  });

  it("keeps an initial live-data diagnostic failure visible and retryable", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    let attempts = 0;
    invokeMock.mockImplementation((command, args) => {
      if (command === "live_data_encryption_status") {
        attempts += 1;
        // The first read fails. Swallowing it left no status, no warning, no
        // error and no Recheck -- the operator could not even retry.
        if (attempts === 1) {
          return Promise.reject(new Error("diagnostic transport failed"));
        }
        return Promise.resolve(encryptionReport("disabled"));
      }
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });

    await screen.findByRole("heading", { name: "Live data" });
    // The failure is a REPORT now: a closed reason, and the ORIGINAL text as
    // its bounded detail. Passing it through the generic account describer
    // replaced the only text that says what actually went wrong, and carrying
    // it as a free-text prop put an unbounded string beside a bounded one.
    expect(screen.getByText(/Disk-encryption status could not be read\./)).toBeVisible();
    expect(
      screen.getByText(/the disk-encryption reading did not complete: diagnostic tra/),
    ).toBeVisible();
    const recheck = screen.getByRole("button", { name: "Recheck" });

    await user.click(recheck);
    expect(
      await screen.findByText(/Live data is not fully protected by disk encryption\./),
    ).toBeVisible();

    await act(async () => expectNoWcagViolations(container));
  });

  it("does not present a stale reading when a recheck fails", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    let attempts = 0;
    invokeMock.mockImplementation((command, args) => {
      if (command === "live_data_encryption_status") {
        attempts += 1;
        if (attempts === 1) return Promise.resolve(encryptionReport("disabled"));
        return Promise.reject(new Error("sysfs read denied"));
      }
      return base(command, args);
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(
      await screen.findByText(/Live data is not fully protected by disk encryption\./),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Recheck" }));

    // The previous reading described the host at ITS observed_at_ms and nothing
    // else. Leaving it on screen after a failed recheck presents a stale
    // reading as the current one; the failure replaces it and says why.
    expect(await screen.findByText(/Disk-encryption status could not be read\./)).toBeVisible();
    expect(
      screen.getByText(/the disk-encryption reading did not complete: sysfs read denied/),
    ).toBeVisible();
    expect(
      screen.queryByText(/Live data is not fully protected by disk encryption\./),
    ).toBeNull();
    // And it is still retryable.
    expect(screen.getByRole("button", { name: "Recheck" })).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("does not deny encryption the reading itself observed", async () => {
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "live_data_encryption_status") {
        // A mixed stack: one member encrypted, one not. Telling the operator
        // Beacon "found no encryption" here is false, and an operator who can
        // see the crypt layer in the evidence learns to disbelieve the warning.
        return Promise.resolve(
          encryptionReport("disabled", "some_paths_uncovered", [
            { role: "mapping", value: "pv0", shortened: false },
            { role: "device", value: "8:17", shortened: false },
          ]),
        );
      }
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await screen.findByRole("heading", { name: "Live data" });

    expect(container.textContent).not.toContain("found no operating-system disk encryption");
    expect(screen.getByText(/pv0 is encrypted; 8:17 is not/)).toBeVisible();
    expect(screen.getByRole("button", { name: "How to turn this on" })).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("never describes the open live store as Beacon-encrypted", async () => {
    for (const state of ["enabled", "disabled", "unknown"] as const) {
      mockInitialState("unlocked");
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        if (command === "live_data_encryption_status") {
          return Promise.resolve(encryptionReport(state));
        }
        return base(command, args);
      });

      const { container, unmount } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await screen.findByRole("heading", { name: "Live data" });
      if (state === "unknown") {
        expect(screen.getByText(/Disk-encryption status is unknown\./)).toBeVisible();
        // An unknown reading states why, rather than implying a negative.
        expect(screen.getByText(/the mount table could not be read/)).toBeVisible();
      }
      expect(container.textContent).not.toContain("Beacon-encrypted");
      expect(container.textContent).not.toMatch(/Beacon (encrypts|has encrypted) (your|the) live/);
      await act(async () => expectNoWcagViolations(document.body));
      unmount();
    }
  });

  it("discovers installed local models as inactive resources from Briefing", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    invokeMock.mockImplementation((command, args) => {
      if (command === "discover_local_models") return Promise.resolve(localModelReport);
      if (command === "local_model_activations") return Promise.resolve([]);
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "set_session_timeout") {
        return Promise.resolve({
          inactivityTimeoutMinutes: (args as { inactivityTimeoutMinutes: number })
            .inactivityTimeoutMinutes,
        });
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(screen.getByText("Not checked yet")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Check local models" }));

    expect(await screen.findByText("qwen3.8:27b")).toBeVisible();
    expect(screen.getByText("Inactive")).toBeVisible();
    expect(screen.getByText(/does not activate or run them/i)).toBeVisible();
    expect(invokeMock).toHaveBeenCalledWith("discover_local_models");
    await act(async () => expectNoWcagViolations(container));
  });

  it("reviews advertised features before activation and deactivates without running a model", async () => {
    const user = userEvent.setup();
    const inactive = {
      ...activeLocalModel,
      id: "55555555-5555-4555-8555-555555555555",
      state: "inactive",
      predecessorId: activeLocalModel.id,
      decidedAtMs: 124,
    } as const;
    mockInitialState("unlocked");
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "discover_local_models") return Promise.resolve(localModelReport);
      if (command === "local_model_activations") return Promise.resolve([]);
      if (command === "inspect_local_model") return Promise.resolve(localModelReview);
      if (command === "activate_local_model") return Promise.resolve(activeLocalModel);
      if (command === "deactivate_local_model") return Promise.resolve(inactive);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Check local models" }));
    await user.click(await screen.findByRole("button", { name: "Review qwen3.8:27b" }));

    expect(await screen.findByRole("heading", { name: "Review qwen3.8:27b" })).toBeVisible();
    expect(screen.getByText(/advertised by Ollama, not Beacon permissions/i)).toBeVisible();
    expect(screen.getByText(/future_audio.*cannot be approved/i)).toBeVisible();
    await act(async () => expectNoWcagViolations(container));
    await user.click(screen.getByRole("checkbox", { name: "Approve tools" }));
    await user.click(screen.getByRole("button", { name: "Activate for this Workspace" }));

    expect(invokeMock).toHaveBeenCalledWith("activate_local_model", {
      review: localModelReview,
      approvedFeatures: ["completion"],
    });
    expect(await screen.findByText("Active")).toBeVisible();
    expect(screen.getByText(/does not create a Route or run the model/i)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Deactivate qwen3.8:27b" }));
    expect(invokeMock).toHaveBeenCalledWith("deactivate_local_model", {
      expectedActivationId: activeLocalModel.id,
    });
    expect(await screen.findByText("Inactive")).toBeVisible();
  });

  it("keeps an active decision visible and revocable while Ollama is offline", async () => {
    const user = userEvent.setup();
    const unavailable = {
      status: "unavailable",
      endpoint: localModelReport.endpoint,
      observedAtMs: 125,
      models: [],
    } as const;
    const inactive = {
      ...activeLocalModel,
      id: "55555555-5555-4555-8555-555555555555",
      state: "inactive",
      predecessorId: activeLocalModel.id,
      decidedAtMs: 126,
    } as const;
    mockInitialState("unlocked");
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "discover_local_models") return Promise.resolve(unavailable);
      if (command === "local_model_activations") return Promise.resolve([activeLocalModel]);
      if (command === "deactivate_local_model") return Promise.resolve(inactive);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Check local models" }));

    expect(await screen.findByText("Active")).toBeVisible();
    expect(screen.getByText(/Ollama is not available/i)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Deactivate qwen3.8:27b" }));

    expect(invokeMock).toHaveBeenCalledWith("deactivate_local_model", {
      expectedActivationId: activeLocalModel.id,
    });
    expect(await screen.findByText("Inactive")).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("creates a Project from an explicit Charter without granting effects or spend", async () => {
    const user = userEvent.setup();
    const created = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: proposedOrganization.workspaceId,
      name: "Beacon Alpha",
      charter: {
        revision: 1,
        purpose: "Build a trustworthy local software product.",
        desiredOutcomes: ["Ship a verified vertical slice", "Preserve operator control"],
        constraints: ["Keep Workspace data local"],
        prohibitions: ["Do not deploy publicly"],
        autonomyProfile: "supervised",
        budgetBoundary: "no_spend",
        externalEffects: "prohibited",
        authoredAtMs: 123,
      },
      createdAtMs: 123,
    } as const;
    const revised = {
      ...created,
      charter: {
        ...created.charter,
        revision: 2,
        purpose: "Build a trustworthy local software factory.",
        desiredOutcomes: ["Publish an evaluated change"],
        autonomyProfile: "observe",
        authoredAtMs: 124,
      },
    } as const;
    mockInitialState("unlocked");
    invokeMock.mockImplementation((command, args) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "projects") return Promise.resolve([]);
      if (command === "create_project") return Promise.resolve(created);
      if (command === "revise_project_charter") return Promise.resolve(revised);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([]);
      if (command === "record_operator_activity") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${command} ${JSON.stringify(args)}`));
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeVisible();
    expect(screen.getByText("No Projects yet")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Create Project" }));

    await user.type(screen.getByLabelText("Project name"), "Beacon Alpha");
    await user.type(
      screen.getByLabelText("Purpose"),
      "Build a trustworthy local software product.",
    );
    await user.type(
      screen.getByLabelText("Desired outcomes"),
      "Ship a verified vertical slice{enter}Preserve operator control",
    );
    await user.type(screen.getByLabelText("Constraints"), "Keep Workspace data local");
    await user.type(screen.getByLabelText("Prohibitions"), "Do not deploy publicly");
    expect(screen.getByRole("radio", { name: /Supervised/i })).toBeChecked();
    expect(screen.getByText("No spend")).toBeVisible();
    expect(screen.getByText("External effects prohibited")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Create Project" }));

    expect(invokeMock).toHaveBeenCalledWith("create_project", {
      draft: {
        name: "Beacon Alpha",
        charter: {
          purpose: "Build a trustworthy local software product.",
          desiredOutcomes: ["Ship a verified vertical slice", "Preserve operator control"],
          constraints: ["Keep Workspace data local"],
          prohibitions: ["Do not deploy publicly"],
          autonomyProfile: "supervised",
        },
      },
    });
    expect(await screen.findByRole("heading", { name: "Beacon Alpha" })).toBeVisible();
    expect(screen.getByText("Charter revision 1")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Authority envelope" })).toBeVisible();
    expect(screen.getByText("No spend")).toBeVisible();
    expect(screen.getByText("External effects prohibited")).toBeVisible();
    expect(screen.queryByText(/no work has started/i)).toBeNull();
    expect(screen.getByText("The Charter itself starts no work.")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Revise Charter" }));
    const purpose = screen.getByLabelText("Purpose");
    await user.clear(purpose);
    await user.type(purpose, "Build a trustworthy local software factory.");
    const outcomes = screen.getByLabelText("Desired outcomes");
    await user.clear(outcomes);
    await user.type(outcomes, "Publish an evaluated change");
    await user.click(screen.getByRole("radio", { name: /Observe/i }));
    await user.click(screen.getByRole("button", { name: "Publish revision 2" }));

    expect(invokeMock).toHaveBeenCalledWith("revise_project_charter", {
      projectId: created.id,
      expectedCurrentRevision: 1,
      draft: {
        purpose: "Build a trustworthy local software factory.",
        desiredOutcomes: ["Publish an evaluated change"],
        constraints: ["Keep Workspace data local"],
        prohibitions: ["Do not deploy publicly"],
        autonomyProfile: "observe",
      },
    });
    expect(await screen.findByText("Charter revision 2")).toBeVisible();
    expect(screen.getByText("2 preserved revisions")).toBeVisible();
    expect(screen.getAllByText("Build a trustworthy local software factory.")).toHaveLength(2);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("opens an existing Project with its complete preserved Charter history", async () => {
    const user = userEvent.setup();
    const revisionOne = {
      revision: 1,
      purpose: "Build a trustworthy local software product.",
      desiredOutcomes: ["Ship a verified vertical slice"],
      constraints: ["Keep Workspace data local"],
      prohibitions: ["Do not deploy publicly"],
      autonomyProfile: "supervised",
      budgetBoundary: "no_spend",
      externalEffects: "prohibited",
      authoredAtMs: 9_000_000_000_000_000,
    } as const;
    const revisionTwo = {
      ...revisionOne,
      revision: 2,
      purpose: "Build a trustworthy local software factory.",
      autonomyProfile: "observe",
      authoredAtMs: 9_000_000_000_000_000,
    } as const;
    const project = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: proposedOrganization.workspaceId,
      name: "Beacon Alpha",
      charter: revisionTwo,
      createdAtMs: 123,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: 2,
      autonomyProfile: "observe",
      createdAtMs: project.createdAtMs,
    } as const;
    mockInitialState("unlocked");
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") {
        return Promise.resolve([revisionOne, revisionTwo]);
      }
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([]);
      if (command === "record_operator_activity") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Beacon Alpha/i }));

    expect(await screen.findByText("Charter revision 2")).toBeVisible();
    await user.click(screen.getByText("2 preserved revisions"));
    expect(screen.getByText("Revision 2 (current)")).toBeVisible();
    expect(screen.getByText("Revision 1")).toBeVisible();
    expect(screen.getByText("Build a trustworthy local software product.")).toBeVisible();
    expect(screen.getAllByText("Recorded time unavailable")).toHaveLength(2);
    expect(invokeMock).toHaveBeenCalledWith("project_charter_history", {
      projectId: project.id,
    });

    // A12 (grok): the Projects view that mounts CheckPreflightSection was mounted here and never measured.
    // The surface is pinned before it is measured: a bar that runs against
    // whatever the test happened to leave on screen reports a pass for a view
    // nobody chose.
    expect(screen.getByRole("heading", { name: "Check preflight" })).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("publishes Team Lead selection criteria without selecting a Lead or granting authority", async () => {
    const user = userEvent.setup();
    const charter = {
      revision: 2,
      purpose: "Build a trustworthy local software factory.",
      desiredOutcomes: ["Ship an attributable Mission"],
      constraints: ["Keep Workspace data local"],
      prohibitions: ["Do not deploy publicly"],
      autonomyProfile: "supervised",
      budgetBoundary: "no_spend",
      externalEffects: "prohibited",
      authoredAtMs: 123,
    } as const;
    const priorCharter = {
      ...charter,
      revision: 1,
      authoredAtMs: 122,
    } as const;
    const project = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: acceptedOrganization.workspaceId,
      name: "Beacon Alpha",
      charter,
      createdAtMs: 120,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: charter.revision,
      autonomyProfile: charter.autonomyProfile,
      createdAtMs: project.createdAtMs,
    } as const;
    const published = {
      workspaceId: project.workspaceId,
      projectId: project.id,
      revision: 1,
      charterRevision: charter.revision,
      authoredBy: "operator",
      authoredAtMs: 124,
      appliesToCurrentCharter: true,
      teamLeadSelection: {
        requiredCapabilities: ["work.coordinate_mission"],
        availabilityRule: "current_team_eligibility",
        trackRecordRequirements: [
          { evidenceKind: "mission_outcome", minimumCount: 1 },
          { evidenceKind: "evaluation", minimumCount: 2 },
        ],
        conflictRule: "require_no_declared_conflict",
        ambiguityRule: "require_operator_decision",
      },
    } as const;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") return Promise.resolve([priorCharter, charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "publish_project_policy") return Promise.resolve(published);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Beacon Alpha/i }));

    expect(await screen.findByText("No Team Lead Policy has been published.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Publish Team Lead Policy" }));
    expect(await screen.findByRole("form", { name: "Publish Team Lead Policy" })).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /Coordinate Missions.*required/i })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Coordinate Missions.*required/i })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Mission outcomes" })).toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: "Evaluations" }));
    const evaluationCount = screen.getByLabelText("Evaluation minimum count");
    await user.clear(evaluationCount);
    await user.type(evaluationCount, "2");
    expect(screen.getByText("This does not select a Lead or grant authority.")).toBeVisible();
    await act(async () => expectNoWcagViolations(container));
    await user.click(screen.getByRole("button", { name: "Publish Policy revision 1" }));

    expect(invokeMock).toHaveBeenCalledWith("publish_project_policy", {
      projectId: project.id,
      expectedCharterRevision: charter.revision,
      expectedPolicyRevision: null,
      draft: {
        teamLeadSelection: {
          requiredCapabilities: ["work.coordinate_mission"],
          availabilityRule: "current_team_eligibility",
          trackRecordRequirements: [
            { evidenceKind: "mission_outcome", minimumCount: 1 },
            { evidenceKind: "evaluation", minimumCount: 2 },
          ],
          conflictRule: "require_no_declared_conflict",
          ambiguityRule: "require_operator_decision",
        },
      },
    });
    expect(await screen.findByText(/^Policy revision 1/)).toBeVisible();
    expect(screen.getByText("No Lead selected")).toBeVisible();
    expect(screen.getByText(/Operator decides whenever eligible candidates remain ambiguous/i)).toBeVisible();
  });

  it("binds a Project repository and its declared checks without opening the repository", async () => {
    const user = userEvent.setup();
    const charter = {
      revision: 2,
      purpose: "Build a trustworthy local software factory.",
      desiredOutcomes: ["Ship an attributable Mission"],
      constraints: ["Keep Workspace data local"],
      prohibitions: ["Do not deploy publicly"],
      autonomyProfile: "supervised",
      budgetBoundary: "no_spend",
      externalEffects: "prohibited",
      authoredAtMs: 123,
    } as const;
    const project = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: acceptedOrganization.workspaceId,
      name: "Beacon Alpha",
      charter,
      createdAtMs: 120,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: charter.revision,
      autonomyProfile: charter.autonomyProfile,
      createdAtMs: project.createdAtMs,
    } as const;
    const bound = {
      workspaceId: project.workspaceId,
      projectId: project.id,
      revision: 1,
      charterRevision: charter.revision,
      sourceKind: "local_path",
      source: "/home/operator/projects/sample-tracker",
      baseRevision: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      declaredChecks: [
        {
          name: "pytest",
          argv: ["pytest", "tests/test_invariants.py", "-q"],
          workingDirectory: ".",
        },
      ],
      authorKind: "operator",
      authoredAtMs: 124,
      appliesToCurrentCharter: true,
    } as const;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history")
        return Promise.resolve([{ ...charter, revision: 1, authoredAtMs: 122 }, charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "bind_project_repository") return Promise.resolve(bound);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Beacon Alpha/i }));

    expect(await screen.findByText("No repository has been bound to this Project.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Bind Repository" }));
    expect(await screen.findByRole("form", { name: "Bind Repository" })).toBeVisible();
    expect(screen.getByRole("radio", { name: "Local path" })).toBeChecked();
    await user.type(screen.getByLabelText("Repository source"), bound.source);
    await user.type(screen.getByLabelText("Pinned base revision"), bound.baseRevision);
    await user.type(screen.getByLabelText("Check 1 name"), "pytest");
    await user.type(
      screen.getByLabelText("Check 1 arguments"),
      "pytest{enter}tests/test_invariants.py{enter}-q",
    );
    expect(
      screen.getAllByText(
        "This binding records which checks to run. It does not report their results.",
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/Beacon has not opened this repository/i)).toBeNull();
    await act(async () => expectNoWcagViolations(container));
    await user.click(screen.getByRole("button", { name: "Bind Repository revision 1" }));

    expect(invokeMock).toHaveBeenCalledWith("bind_project_repository", {
      projectId: project.id,
      expectedCharterRevision: charter.revision,
      expectedPriorRepositoryRevision: null,
      draft: {
        sourceKind: "local_path",
        source: bound.source,
        baseRevision: bound.baseRevision,
        declaredChecks: [
          {
            name: "pytest",
            argv: ["pytest", "tests/test_invariants.py", "-q"],
            workingDirectory: ".",
          },
        ],
      },
    });
    expect(await screen.findByText(/^Repository revision 1/)).toBeVisible();
    expect(screen.getByText(bound.baseRevision)).toBeVisible();
    expect(
      screen.getByText(
        "This binding records which checks to run. It does not report their results.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Beacon has not opened this repository/i)).toBeNull();
  });

  it("warns that a bound repository no longer applies to the current Charter", async () => {
    const user = userEvent.setup();
    const charter = {
      revision: 2,
      purpose: "Build a trustworthy local software factory.",
      desiredOutcomes: ["Ship an attributable Mission"],
      constraints: ["Keep Workspace data local"],
      prohibitions: ["Do not deploy publicly"],
      autonomyProfile: "supervised",
      budgetBoundary: "no_spend",
      externalEffects: "prohibited",
      authoredAtMs: 123,
    } as const;
    const project = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: acceptedOrganization.workspaceId,
      name: "Beacon Alpha",
      charter,
      createdAtMs: 120,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: charter.revision,
      autonomyProfile: charter.autonomyProfile,
      createdAtMs: project.createdAtMs,
    } as const;
    const stale = {
      workspaceId: project.workspaceId,
      projectId: project.id,
      revision: 1,
      charterRevision: 1,
      sourceKind: "local_path",
      source: "/home/operator/projects/sample-tracker",
      baseRevision: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      declaredChecks: [
        {
          name: "pytest",
          argv: ["pytest", "tests/test_invariants.py", "-q"],
          workingDirectory: ".",
        },
      ],
      authorKind: "operator",
      authoredAtMs: 124,
      appliesToCurrentCharter: false,
    } as const;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history")
        return Promise.resolve([{ ...charter, revision: 1, authoredAtMs: 122 }, charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(stale);
      if (command === "project_repository_history") return Promise.resolve([stale]);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Beacon Alpha/i }));

    expect(await screen.findByText(/^Repository revision 1/)).toBeVisible();
    expect(
      screen.getByText(
        "The Charter is now revision 2. Bind a new Repository revision before planning work against it.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        "This binding records which checks to run. It does not report their results.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Beacon has not opened this repository/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Revise Repository Binding" })).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("forms a Project Team from exact eligible Resident configurations without implying authority", async () => {
    const user = userEvent.setup();
    const resident = {
      ...inactiveResident,
      displayName: "Northstar",
      lifecycle: "active",
      latestDecisionId: "66666666-6666-4666-8666-666666666666",
      updatedAtMs: 110,
    } as const;
    const project = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: acceptedOrganization.workspaceId,
      name: "Beacon Alpha",
      charter: {
        revision: 1,
        purpose: "Build a trustworthy local software product.",
        desiredOutcomes: ["Form an attributable Team"],
        constraints: [],
        prohibitions: [],
        autonomyProfile: "supervised",
        budgetBoundary: "no_spend",
        externalEffects: "prohibited",
        authoredAtMs: 123,
      },
      createdAtMs: 123,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: 1,
      autonomyProfile: "supervised",
      createdAtMs: 123,
    } as const;
    const configuration = {
      id: "77777777-7777-4777-8777-777777777777",
      workspaceId: acceptedOrganization.workspaceId,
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
    } as const;
    const formed = {
      id: "55555555-5555-4555-8555-555555555555",
      workspaceId: acceptedOrganization.workspaceId,
      projectId: project.id,
      name: "Alpha Team",
      formedBy: "operator",
      formedAtMs: 125,
      members: [
        {
          residentId: resident.id,
          formationConfigurationId: configuration.id,
          currentConfigurationId: configuration.id,
          eligibleNow: true,
          ineligibilityReasons: [],
        },
      ],
    } as const;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve([resident]);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") return Promise.resolve([project.charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([]);
      if (command === "resident_configurations") return Promise.resolve([configuration]);
      if (command === "form_team") return Promise.resolve(formed);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Beacon Alpha/i }));
    expect(await screen.findByText("No Teams have been formed for this Project.")).toBeVisible();
    expect(screen.getByText(/no permanent lead/i)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Form Team" }));

    expect(await screen.findByRole("form", { name: "Form Team" })).toBeVisible();
    expect(screen.getByText(/starts no Mission, Run, spending, model invocation/i)).toBeVisible();
    await user.type(screen.getByLabelText("Team name"), "Alpha Team");
    await user.click(screen.getByRole("checkbox", { name: "Northstar — lead" }));
    await act(async () => expectNoWcagViolations(container));
    await user.click(screen.getByRole("button", { name: "Form Team" }));

    expect(invokeMock).toHaveBeenCalledWith("form_team", {
      draft: {
        projectId: project.id,
        name: "Alpha Team",
        members: [
          {
            residentId: resident.id,
            expectedConfigurationId: configuration.id,
          },
        ],
      },
    });
    expect(await screen.findByText("Alpha Team")).toBeVisible();
    expect(screen.getByText(/Operator formed · 1 member/i)).toBeVisible();
  });

  it("admits a finite Mission from the exact current Team without inventing a lead", async () => {
    const user = userEvent.setup();
    const resident = {
      ...inactiveResident,
      displayName: "Northstar",
      lifecycle: "active",
      latestDecisionId: "66666666-6666-4666-8666-666666666666",
      updatedAtMs: 110,
    } as const;
    const previousCharter = {
      revision: 1,
      purpose: "Build a trustworthy local software product.",
      desiredOutcomes: ["Form an attributable Team"],
      constraints: [],
      prohibitions: [],
      autonomyProfile: "supervised",
      budgetBoundary: "no_spend",
      externalEffects: "prohibited",
      authoredAtMs: 122,
    } as const;
    const project = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: acceptedOrganization.workspaceId,
      name: "Beacon Alpha",
      charter: {
        revision: 2,
        purpose: "Build a trustworthy local software product.",
        desiredOutcomes: ["Ship an attributable Mission"],
        constraints: [],
        prohibitions: [],
        autonomyProfile: "supervised",
        budgetBoundary: "no_spend",
        externalEffects: "prohibited",
        authoredAtMs: 123,
      },
      createdAtMs: 120,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: 2,
      autonomyProfile: "supervised",
      createdAtMs: 120,
    } as const;
    const configurationId = "77777777-7777-4777-8777-777777777777";
    const team = {
      id: "55555555-5555-4555-8555-555555555555",
      workspaceId: acceptedOrganization.workspaceId,
      projectId: project.id,
      name: "Alpha Team",
      formedBy: "operator",
      formedAtMs: 125,
      members: [
        {
          residentId: resident.id,
          formationConfigurationId: configurationId,
          currentConfigurationId: configurationId,
          eligibleNow: true,
          ineligibilityReasons: [],
        },
      ],
    } as const;
    const admitted = {
      id: "88888888-8888-4888-8888-888888888888",
      workspaceId: acceptedOrganization.workspaceId,
      projectId: project.id,
      charterRevision: project.charter.revision,
      teamId: team.id,
      desiredOutcome: "Ship one reviewed Beacon feature",
      successConditions: ["Relevant gates pass"],
      constraints: ["Keep the change reversible"],
      prohibitions: ["Do not deploy"],
      lifecycle: "admitted",
      admittedBy: "operator",
      admittedAtMs: 126,
      members: [
        {
          residentId: resident.id,
          admissionConfigurationId: configurationId,
        },
      ],
    } as const;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve([resident]);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") {
        return Promise.resolve([previousCharter, project.charter]);
      }
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams") return Promise.resolve([team]);
      if (command === "missions") return Promise.resolve([]);
      if (command === "admit_mission") return Promise.resolve(admitted);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Beacon Alpha/i }));
    expect(await screen.findByText("No Missions have been admitted for this Project.")).toBeVisible();
    expect(screen.getByText(/Team Lead selection waits for Policy/i)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Admit Mission" }));

    expect(await screen.findByRole("form", { name: "Admit Mission" })).toBeVisible();
    const choices = screen.getByRole("group", { name: "Mission Team" });
    expect(screen.queryByRole("combobox", { name: "Mission Team" })).toBeNull();
    const choice = within(choices).getByRole("radio", { name: `${team.name} ${team.id}` });
    expect(choice).toBeRequired();
    expect(choice).not.toBeChecked();
    await user.type(screen.getByLabelText("Desired outcome"), admitted.desiredOutcome);
    await user.type(screen.getByLabelText("Success conditions"), admitted.successConditions[0]);
    await user.type(screen.getByLabelText("Mission constraints"), admitted.constraints[0]);
    await user.type(screen.getByLabelText("Mission prohibitions"), admitted.prohibitions[0]);
    const admit = screen.getByRole("button", { name: "Admit Mission" });
    expect(admit).toBeDisabled();
    await user.click(within(choices).getByText(team.name));
    expect(choice).toBeChecked();
    expect(admit).toBeEnabled();
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "admit_mission")).toBe(false);
    await act(async () => expectNoWcagViolations(container));
    await user.click(admit);

    expect(invokeMock).toHaveBeenCalledWith("admit_mission", {
      draft: {
        projectId: project.id,
        expectedCharterRevision: project.charter.revision,
        teamId: team.id,
        desiredOutcome: admitted.desiredOutcome,
        successConditions: [...admitted.successConditions],
        constraints: [...admitted.constraints],
        prohibitions: [...admitted.prohibitions],
        members: [
          {
            residentId: resident.id,
            expectedConfigurationId: configurationId,
          },
        ],
      },
    });
    expect(await screen.findByText(admitted.desiredOutcome)).toBeVisible();
    expect(screen.getByText(/Operator admitted · Charter revision 2/i)).toBeVisible();
  });

  async function openStarterProposal() {
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation();
    if (!base) throw new Error("initial invoke mock is unavailable");
    invokeMock.mockImplementation((command, args) => {
      if (command === "starter_organization") return Promise.resolve(proposedOrganization);
      if (command === "residents") return Promise.resolve([]);
      return base(command, args);
    });
    render(<App />);
    return screen.findByRole("region", { name: "Build your starter organization" });
  }

  it("explains conditional Sample Project staffing without assigning duties or saving edits", async () => {
    const user = userEvent.setup();
    const proposal = await openStarterProposal();
    const roster = within(proposal);
    expect(roster.getByRole("heading", { name: "Sample Project staffing" })).toBeVisible();
    const staffing = roster.getByRole("region", { name: "Sample Project staffing" });
    const announcement = () => within(staffing).getByRole("status");
    expect(announcement()).toHaveTextContent(/3 selected/i);
    expect(announcement()).toHaveTextContent(/uncovered|unfilled|short|one more|need.*fourth/i);
    const researcher = roster.getByRole("checkbox", { name: "Include Researcher" });
    expect(researcher).not.toBeChecked();
    expect(announcement()).toHaveTextContent(/Include Researcher/);
    const originalMessage = announcement().textContent;
    const beforeEdits = invokeMock.mock.calls.length;
    const leadName = roster.getByLabelText("Lead Display Name");
    await user.type(leadName, "Northstar");
    expect(announcement().textContent).toBe(originalMessage);

    researcher.focus();
    await user.keyboard(" ");
    expect(researcher).toBeChecked();
    expect(researcher).toHaveFocus();
    expect(announcement()).toHaveTextContent(/4 selected/i);
    expect(announcement()).toHaveTextContent(/only if.*Lead.*build/i);
    expect(staffing).toHaveTextContent(/separate qualifications and permission to build/i);
    expect(staffing).toHaveTextContent(/test, review and judge, one duty each/i);
    expect(staffing).toHaveTextContent(/None may author the work/i);
    expect(staffing).toHaveTextContent(/proves no qualification/i);
    expect(staffing).toHaveTextContent(/(?:five|5) qualified Residents/i);
    await act(async () => expectNoWcag22Violations(proposal));

    const lead = roster.getByRole("checkbox", { name: "Include Lead" });
    await user.click(lead);
    expect(researcher).toBeChecked();
    expect(announcement()).toHaveTextContent(/3 selected/i);
    expect(announcement()).toHaveTextContent(/uncovered|unfilled|short|one more|need.*fourth/i);
    expect(announcement()).not.toHaveTextContent(/include Researcher/i);
    expect(leadName).toBeDisabled();
    await user.click(lead);
    await user.click(researcher);
    expect(leadName).toHaveValue("Northstar");
    expect(announcement().textContent).toBe(originalMessage);
    // The shell still polls session state and records ordinary Operator activity.
    const sessionCalls = [
      "session_status",
      "platform_session_monitor_status",
      "record_operator_activity",
    ];
    const interactionCalls = invokeMock.mock.calls.slice(beforeEdits);
    expect(interactionCalls.filter(([cmd]) => !sessionCalls.includes(cmd))).toEqual([]);
  });

  it("reports the Sample Project staffing shortfall for small subsets and guards empty admission", async () => {
    const user = userEvent.setup();
    const roster = within(await openStarterProposal());
    const admit = roster.getByRole("button", { name: "Admit selected Residents" });
    await user.click(roster.getByRole("checkbox", { name: "Include Builder" }));
    expect(roster.getByRole("status")).toHaveTextContent(/2 selected.*\b(?:2|two)\b/i);
    expect(admit).toBeEnabled();
    await user.click(roster.getByRole("checkbox", { name: "Include Lead" }));
    expect(roster.getByRole("status")).toHaveTextContent(/1 selected.*\b(?:3|three)\b/i);
    expect(admit).toBeEnabled();
    await user.click(roster.getByRole("checkbox", { name: "Include Reviewer" }));
    expect(roster.getByRole("status")).toHaveTextContent(/0 selected.*\b(?:4|four)\b/i);
    expect(admit).toBeDisabled();
    expect(roster.getByRole("button", { name: "Start without Residents" })).toBeEnabled();
    await user.click(roster.getByRole("checkbox", { name: "Include Researcher" }));
    expect(roster.getByRole("status")).toHaveTextContent(/1 selected.*\b(?:3|three)\b/i);
    expect(admit).toBeEnabled();
    expect(invokeMock).not.toHaveBeenCalledWith("accept_starter_organization", expect.anything());
  });

  it("edits and explicitly admits the recommended Starter Organization", async () => {
    const user = userEvent.setup();
    const accepted = {
      ...proposedOrganization,
      decision: "accepted",
      residents: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          role: "lead",
          displayName: "Northstar",
          lifecycle: "inactive",
        },
        {
          id: "33333333-3333-4333-8333-333333333333",
          role: "builder",
          displayName: null,
          lifecycle: "inactive",
        },
      ],
    } as const;
    const admittedResidents = accepted.residents.map((resident, index) => ({
      ...resident,
      workspaceId: accepted.workspaceId,
      latestDecisionId: null,
      createdAtMs: 100 + index,
      updatedAtMs: 100 + index,
    }));
    let admitted = false;
    mockInitialState("unlocked");
    invokeMock.mockImplementation((command, args) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "starter_organization") return Promise.resolve(proposedOrganization);
      if (command === "residents") return Promise.resolve(admitted ? admittedResidents : []);
      if (command === "accept_starter_organization") {
        admitted = true;
        return Promise.resolve(accepted);
      }
      return Promise.reject(new Error(`unexpected command: ${command} ${JSON.stringify(args)}`));
    });

    render(<App />);

    expect(
      await screen.findByRole("heading", { name: "Build your starter organization" }),
    ).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "Include Lead" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Include Builder" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Include Reviewer" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Include Researcher" })).not.toBeChecked();
    await user.type(screen.getByLabelText("Lead Display Name"), "  Northstar  ");
    await user.click(screen.getByRole("checkbox", { name: "Include Reviewer" }));
    await user.click(screen.getByRole("button", { name: "Admit selected Residents" }));

    expect(invokeMock).toHaveBeenCalledWith("accept_starter_organization", {
      proposalVersion: 1,
      residents: [
        { role: "lead", displayName: "Northstar" },
        { role: "builder", displayName: null },
      ],
    });
    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
    expect(screen.getByText("2 Residents in this Workspace")).toBeVisible();
    expect(screen.getByText(/No Resident has execution authority yet/)).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  // Start with the real proposal screen, then control only the one-time decision
  // and its reads. Count the writes independently of activity and session polling.
  const starterAdmit = "Admit selected Residents";
  const starterCheck = "Check Starter decision";
  const starterButton = (name: string) => screen.getByRole("button", { name });
  const starterWrites = () => invokeMock.mock.calls.filter(
    ([cmd]) => cmd === "accept_starter_organization" || cmd === "discard_starter_organization",
  );
  const northstar = { ...inactiveResident, displayName: "Northstar" };
  const northstarAdmission = {
    ...acceptedOrganization,
    residents: [{ ...acceptedOrganization.residents[0], displayName: northstar.displayName }],
  };
  const skippedStarter = { ...proposedOrganization, decision: "discarded" };

  async function starterRecoveryDraft() {
    const user = userEvent.setup();
    await openStarterProposal();
    await user.click(screen.getByRole("checkbox", { name: "Include Builder" }));
    await user.click(screen.getByRole("checkbox", { name: "Include Reviewer" }));
    await user.type(screen.getByLabelText("Lead Display Name"), "Northstar");
    const base = invokeMock.getMockImplementation()!;
    const decision = vi.fn<() => Promise<unknown>>().mockRejectedValue({ code: "local_request_failed" });
    const organization = vi.fn<() => Promise<unknown>>().mockResolvedValue(northstarAdmission);
    const roster = vi.fn<() => Promise<unknown>>().mockResolvedValue([northstar]);
    invokeMock.mockImplementation((command, args) => {
      if (command === "accept_starter_organization" || command === "discard_starter_organization") {
        return decision();
      }
      if (command === "starter_organization") return organization();
      if (command === "residents") return roster();
      return base(command, args);
    });
    return { user, decision, organization, roster };
  }

  function expectStarterHeld() {
    expect(starterButton(starterCheck)).toBeEnabled();
    expect(starterButton("Projects")).toBeDisabled();
    expect(screen.getByLabelText("Lead Display Name")).toHaveValue("Northstar");
    expect(screen.getByRole("checkbox", { name: "Include Builder" })).not.toBeChecked();
    for (const name of [starterAdmit, "Start without Residents", "Confirm start without Residents"]) {
      const action = screen.queryByRole("button", { name });
      if (action) expect(action).toBeDisabled();
    }
    expect(starterWrites()).toHaveLength(1);
  }

  it("Starter recovery keeps an acknowledged admission after the roster fails and checks by keyboard", async () => {
    const { user, decision, organization, roster } = await starterRecoveryDraft();
    decision.mockResolvedValueOnce(northstarAdmission);
    roster.mockRejectedValueOnce({ code: "resident_lifecycle_unavailable" });
    await user.click(starterButton(starterAdmit));
    expectStarterHeld();
    expect(organization).not.toHaveBeenCalled();
    expect(roster).toHaveBeenCalledOnce();
    expect(starterWrites()[0]).toEqual(["accept_starter_organization", {
      proposalVersion: 1, residents: [{ role: "lead", displayName: "Northstar" }],
    }]);

    // Lifecycle can advance between admission and the first successful roster read.
    roster.mockResolvedValueOnce([{
      ...northstar, lifecycle: "active", latestDecisionId: N15_A, updatedAtMs: 101,
    }]);
    starterButton(starterCheck).focus();
    await user.keyboard("{Enter}");
    const list = await screen.findByRole("list", { name: "Resident roster" });
    expect(list).toHaveTextContent("Northstar");
    expect(within(list).getByRole("button", { name: "Suspend" })).toBeEnabled();
    expect(starterButton("Projects")).toBeEnabled();
    expect(organization).toHaveBeenCalledOnce();
    expect(roster).toHaveBeenCalledTimes(2);
    expect(starterWrites()).toHaveLength(1);
  });

  it("Starter recovery never replaces an acknowledged admission with a different decision or identity", async () => {
    const { user, decision, organization, roster } = await starterRecoveryDraft();
    decision.mockResolvedValueOnce(northstarAdmission);
    roster.mockRejectedValueOnce({ code: "local_request_failed" });
    await user.click(starterButton(starterAdmit));
    for (const reply of [proposedOrganization, skippedStarter, {
      ...northstarAdmission, residents: [{ ...northstarAdmission.residents[0], id: N15_A }],
    }]) {
      organization.mockResolvedValue(reply);
      roster.mockResolvedValue(reply.decision === "accepted" ? [{ ...northstar, id: N15_A }] : []);
      await user.click(starterButton(starterCheck));
      expectStarterHeld();
    }
    expect(organization).toHaveBeenCalledTimes(3);
  });

  it("Starter recovery checks a different admission reply before adopting it", async () => {
    const { user, decision, organization, roster } = await starterRecoveryDraft();
    // The submitter entered Northstar. This response admits a Lead without that name.
    decision.mockResolvedValueOnce(acceptedOrganization);
    roster.mockResolvedValue(residentRoster);
    organization.mockResolvedValue(acceptedOrganization);
    await user.click(starterButton(starterAdmit));
    expectStarterHeld();
    expect(roster).not.toHaveBeenCalled();
    await user.click(starterButton(starterCheck));
    expect(await screen.findByRole("list", { name: "Resident roster" })).not.toHaveTextContent("Northstar");
    expect(organization).toHaveBeenCalledOnce();
    expect(roster).toHaveBeenCalledOnce();
    expect(starterWrites()).toHaveLength(1);
  });

  it.each([
    ["non-string decision", { ...proposedOrganization, decision: ["proposed"] }, []],
    ["repeated identity", {
      ...northstarAdmission,
      residents: [...northstarAdmission.residents, { ...northstarAdmission.residents[0], role: "builder" }],
    }, [northstar]],
    ["repeated identity in a different case", {
      ...northstarAdmission,
      residents: [
        { ...northstarAdmission.residents[0], id: "abcd0000-1111-4111-8111-222222222222" },
        { ...northstarAdmission.residents[0], role: "builder", id: "ABCD0000-1111-4111-8111-222222222222" },
      ],
    }, [northstar]],
    ["non-string lifecycle", northstarAdmission, [{
      ...northstar, lifecycle: ["active"], latestDecisionId: N15_A, updatedAtMs: 101,
    }]],
  ] as const)("Starter recovery rejects a %s and allows a corrected read", async (_, invalid, rows) => {
    const { user, organization, roster } = await starterRecoveryDraft();
    await user.click(starterButton(starterAdmit));
    organization.mockResolvedValueOnce(invalid);
    roster.mockResolvedValue(rows);
    await user.click(starterButton(starterCheck));
    expectStarterHeld();
    roster.mockResolvedValue([northstar]);
    await user.click(starterButton(starterCheck));
    expect(await screen.findByRole("list", { name: "Resident roster" })).toHaveTextContent("Northstar");
    expect(starterWrites()).toHaveLength(1);
  });

  it("Starter recovery only announces a check when that action is running", async () => {
    const { user, organization } = await starterRecoveryDraft();
    await user.click(starterButton(starterAdmit));
    const base = invokeMock.getMockImplementation()!;
    let release!: (result: unknown) => void;
    invokeMock.mockImplementation((command, args) =>
      command === "set_session_timeout"
        ? new Promise((resolve) => { release = resolve; })
        : base(command, args),
    );
    await user.click(starterButton("Save timeout"));
    expect(screen.queryByText(/Checking the Starter decision/)).toBeNull();
    expect(organization).not.toHaveBeenCalled();
    await act(async () => release(sessionPolicy));
    expectStarterHeld();
    organization.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    await user.click(starterButton(starterCheck));
    expect(screen.getByText(/Checking the Starter decision/)).toBeVisible();
    await act(async () => release(northstarAdmission));
    expect(await screen.findByRole("list", { name: "Resident roster" })).toHaveTextContent("Northstar");
  });

  it("Starter recovery checks another accepted roster against its Workspace, IDs, roles and names", async () => {
    const { user, decision, organization, roster } = await starterRecoveryDraft();
    decision.mockRejectedValueOnce({ code: "starter_decision_recorded" });
    await user.click(starterButton(starterAdmit));
    expectStarterHeld();
    organization.mockResolvedValueOnce({ ...acceptedOrganization, workspaceId: N15_A });
    await user.click(starterButton(starterCheck));
    expectStarterHeld();
    expect(roster).not.toHaveBeenCalled();
    // Another submission was accepted. This screen's edited display name is not evidence of it.
    organization.mockResolvedValue(acceptedOrganization);
    const badRosters = [
      [],
      [{ ...inactiveResident, workspaceId: N15_A }],
      [{ ...inactiveResident, id: N15_A }],
      [{ ...inactiveResident, role: "builder" }],
      [northstar],
      [inactiveResident, { ...inactiveResident, id: N15_A, role: "builder" }],
    ];
    for (const rows of badRosters) {
      roster.mockResolvedValueOnce(rows);
      await user.click(starterButton(starterCheck));
      expectStarterHeld();
    }
    roster.mockResolvedValueOnce(residentRoster);
    await user.click(starterButton(starterCheck));
    const list = await screen.findByRole("list", { name: "Resident roster" });
    expect(list).toHaveTextContent("Lead");
    expect(list).not.toHaveTextContent("Northstar");
    expect(starterButton("Projects")).toBeEnabled();
    expect(roster).toHaveBeenCalledTimes(badRosters.length + 1);
    expect(starterWrites()).toHaveLength(1);
  });

  it("Starter recovery restores Briefing after a lost reply and a verified discarded decision", async () => {
    const { user, organization, roster } = await starterRecoveryDraft();
    await user.click(starterButton("Start without Residents"));
    await user.click(starterButton("Confirm start without Residents"));
    expectStarterHeld();
    organization.mockRejectedValueOnce({ code: "starter_organization_unavailable" })
      .mockResolvedValue(skippedStarter);
    await user.click(starterButton(starterCheck));
    expectStarterHeld();
    expect(roster).not.toHaveBeenCalled();
    // A discarded proposal cannot account for a nonempty roster.
    await user.click(starterButton(starterCheck));
    expectStarterHeld();
    roster.mockResolvedValueOnce([]);
    await user.click(starterButton(starterCheck));
    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
    expect(screen.queryByRole("list", { name: "Resident roster" })).not.toBeInTheDocument();
    expect(starterButton("Projects")).toBeEnabled();
    expect(starterWrites()).toEqual([["discard_starter_organization", { proposalVersion: 1 }]]);
  });

  it("Starter recovery returns a pending proposal to editing without replaying discard confirmation", async () => {
    const { user, decision, organization, roster } = await starterRecoveryDraft();
    await user.click(starterButton("Start without Residents"));
    await user.click(starterButton("Confirm start without Residents"));
    organization.mockResolvedValueOnce(proposedOrganization);
    roster.mockResolvedValueOnce([]);
    await user.click(starterButton(starterCheck));
    expect(screen.queryByRole("button", { name: starterCheck })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm start without Residents" })).not.toBeInTheDocument();
    expect(starterButton("Start without Residents")).toBeEnabled();
    expect(screen.getByLabelText("Lead Display Name")).toHaveValue("Northstar");
    expect(screen.getByRole("checkbox", { name: "Include Reviewer" })).not.toBeChecked();
    expect(starterWrites()).toHaveLength(1);
    decision.mockResolvedValueOnce(northstarAdmission);
    await user.click(starterButton(starterAdmit));
    expect(await screen.findByRole("list", { name: "Resident roster" })).toHaveTextContent("Northstar");
    expect(starterWrites().map(([cmd]) => cmd)).toEqual([
      "discard_starter_organization", "accept_starter_organization",
    ]);
  });

  it("Starter recovery leaves definite roster errors editable without another read", async () => {
    const { user, decision, organization, roster } = await starterRecoveryDraft();
    decision.mockRejectedValueOnce({ code: "invalid_starter_roster" });
    await user.click(starterButton(starterAdmit));
    expect(screen.queryByRole("button", { name: starterCheck })).not.toBeInTheDocument();
    expect(starterButton(starterAdmit)).toBeEnabled();
    await user.type(screen.getByLabelText("Lead Display Name"), " II");
    expect(screen.getByLabelText("Lead Display Name")).toHaveValue("Northstar II");
    expect(organization).not.toHaveBeenCalled();
    expect(roster).not.toHaveBeenCalled();
    expect(starterWrites()).toHaveLength(1);
  });

  it("Starter recovery ignores a late accepted reply after locking and does not continue reading", async () => {
    const { user, organization, roster } = await starterRecoveryDraft();
    await user.click(starterButton(starterAdmit));
    let release!: (result: unknown) => void;
    organization.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    await user.click(starterButton(starterCheck));
    expect(organization).toHaveBeenCalledOnce();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) =>
      command === "session_status" ? Promise.resolve(status("locked")) : base(command, args),
    );
    fireEvent.blur(window);
    fireEvent.focus(window);
    await screen.findByRole("heading", { name: "Welcome back" });
    await act(async () => release(northstarAdmission));
    expect(roster).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect(screen.queryByRole("list", { name: "Resident roster" })).not.toBeInTheDocument();
    expect(starterWrites()).toHaveLength(1);
  });

  it("controls Resident availability and confirms terminal retirement", async () => {
    const user = userEvent.setup();
    const active = {
      ...inactiveResident,
      lifecycle: "active",
      latestDecisionId: "33333333-3333-4333-8333-333333333333",
      updatedAtMs: 110,
    } as const;
    const suspended = {
      ...active,
      lifecycle: "suspended",
      latestDecisionId: "44444444-4444-4444-8444-444444444444",
      updatedAtMs: 120,
    } as const;
    const reactivated = {
      ...active,
      latestDecisionId: "55555555-5555-4555-8555-555555555555",
      updatedAtMs: 130,
    } as const;
    const retired = {
      ...reactivated,
      lifecycle: "retired",
      latestDecisionId: "66666666-6666-4666-8666-666666666666",
      updatedAtMs: 140,
    } as const;
    let current:
      | typeof inactiveResident
      | typeof active
      | typeof suspended
      | typeof reactivated
      | typeof retired = inactiveResident;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve([current]);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "activate_resident") {
        current = active;
        return Promise.resolve(active);
      }
      if (command === "suspend_resident") {
        current = suspended;
        return Promise.resolve(suspended);
      }
      if (command === "reactivate_resident") {
        current = reactivated;
        return Promise.resolve(reactivated);
      }
      if (command === "retire_resident") {
        current = retired;
        return Promise.resolve(retired);
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    const roster = screen.getByRole("list", { name: "Resident roster" });
    await user.click(within(roster).getByRole("button", { name: "Activate" }));
    expect(invokeMock).toHaveBeenCalledWith("activate_resident", {
      residentId: inactiveResident.id,
      expectedDecisionId: null,
    });
    expect(await within(roster).findByText("active")).toBeVisible();

    await user.click(within(roster).getByRole("button", { name: "Suspend" }));
    expect(invokeMock).toHaveBeenCalledWith("suspend_resident", {
      residentId: active.id,
      expectedDecisionId: active.latestDecisionId,
    });
    await user.click(within(roster).getByRole("button", { name: "Reactivate" }));
    expect(invokeMock).toHaveBeenCalledWith("reactivate_resident", {
      residentId: suspended.id,
      expectedDecisionId: suspended.latestDecisionId,
    });

    await user.click(within(roster).getByRole("button", { name: "Retire" }));
    const confirmation = screen.getByRole("alertdialog", {
      name: "Permanently retire this Resident?",
    });
    expect(invokeMock).not.toHaveBeenCalledWith("retire_resident", expect.anything());
    await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    await user.click(within(roster).getByRole("button", { name: "Retire" }));
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Permanently retire",
      }),
    );
    expect(invokeMock).toHaveBeenCalledWith("retire_resident", {
      residentId: reactivated.id,
      expectedDecisionId: reactivated.latestDecisionId,
    });
    expect(await within(roster).findByText("retired")).toBeVisible();
    expect(within(roster).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByText(/Lifecycle controls availability only/)).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("configures and clears a Resident without granting execution authority", async () => {
    const user = userEvent.setup();
    const activeResident = {
      ...inactiveResident,
      lifecycle: "active",
      latestDecisionId: "33333333-3333-4333-8333-333333333333",
      updatedAtMs: 110,
    } as const;
    const configured = {
      id: "77777777-7777-4777-8777-777777777777",
      workspaceId: activeResident.workspaceId,
      residentId: activeResident.id,
      state: "configured",
      binding: {
        activationId: activeLocalModel.id,
        capabilities: [
          "work.create_mission",
          "work.form_team",
          "work.coordinate_mission",
        ],
        budgetBoundary: "no_spend",
      },
      predecessorId: null,
      decidedAtMs: 200,
      eligibleForTeam: true,
      ineligibilityReasons: [],
    } as const;
    const cleared = {
      ...configured,
      id: "88888888-8888-4888-8888-888888888888",
      state: "cleared",
      binding: null,
      predecessorId: configured.id,
      decidedAtMs: 210,
      eligibleForTeam: false,
      ineligibilityReasons: ["configuration_cleared"],
    } as const;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve([activeResident]);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "resident_capability_catalog") {
        return Promise.resolve(residentCapabilityCatalog);
      }
      if (command === "resident_configurations") return Promise.resolve([]);
      if (command === "local_model_activations") return Promise.resolve([activeLocalModel]);
      if (command === "configure_resident") return Promise.resolve(configured);
      if (command === "clear_resident_configuration") return Promise.resolve(cleared);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Review Resident configurations" }));
    await user.click(await screen.findByRole("button", { name: "Configure Lead" }));
    expect(screen.getByRole("combobox", { name: "Local model for Lead" })).toHaveValue(
      activeLocalModel.id,
    );
    await user.click(screen.getByRole("checkbox", { name: "Assign Work" }));
    await user.click(screen.getByRole("button", { name: "Save Resident configuration" }));

    expect(invokeMock).toHaveBeenCalledWith("configure_resident", {
      residentId: activeResident.id,
      expectedDecisionId: null,
      activationId: activeLocalModel.id,
      capabilities: [
        "work.create_mission",
        "work.form_team",
        "work.coordinate_mission",
      ],
    });
    expect(await screen.findByText("Eligible for Team formation")).toBeVisible();
    expect(screen.getByText(/does not grant execution authority/i)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Clear configuration for Lead" }));
    const confirmation = screen.getByRole("alertdialog", {
      name: "Clear this Resident configuration?",
    });
    await user.click(
      within(confirmation).getByRole("button", { name: "Clear Resident configuration" }),
    );
    expect(invokeMock).toHaveBeenCalledWith("clear_resident_configuration", {
      residentId: activeResident.id,
      expectedDecisionId: configured.id,
    });
    expect(await screen.findByText("Cleared; not eligible for Team formation")).toBeVisible();

    await act(async () => expectNoWcagViolations(container));
  });

  it("requires confirmation before discarding the one-time Starter Organization", async () => {
    const user = userEvent.setup();
    const discarded = { ...proposedOrganization, decision: "discarded" } as const;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "starter_organization") return Promise.resolve(proposedOrganization);
      if (command === "residents") return Promise.resolve([]);
      if (command === "discard_starter_organization") return Promise.resolve(discarded);
      // This test is about the Starter Organization, not about a diagnostic
      // that could not run; a rejected read would now correctly add a second
      // status region and make the assertion below ambiguous.
      if (command === "live_data_encryption_status") {
        return Promise.resolve(encryptionReport("enabled"));
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Build your starter organization" });
    await user.click(screen.getByRole("button", { name: "Start without Residents" }));

    expect(invokeMock).not.toHaveBeenCalledWith("discard_starter_organization", expect.anything());
    // By text, not by "the one status region on the page": the Installation
    // inspector legitimately carries its own now.
    expect(screen.getByText(/closes the one-time proposal/)).toBeVisible();
    fireEvent.submit(screen.getByRole("form", { name: "Starter Organization proposal" }));
    expect(invokeMock).not.toHaveBeenCalledWith("accept_starter_organization", expect.anything());
    await user.click(screen.getByRole("button", { name: "Keep proposal" }));
    expect(screen.queryByText(/closes the one-time proposal/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Start without Residents" }));
    await user.click(screen.getByRole("button", { name: "Confirm start without Residents" }));
    expect(invokeMock).toHaveBeenCalledWith("discard_starter_organization", {
      proposalVersion: 1,
    });
    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
    expect(screen.getByText("Starter organization skipped")).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("signs into an existing local account and can lock it again", async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("locked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "authenticate_password") return Promise.resolve(status("unlocked"));
      if (command === "lock_session") return Promise.resolve(status("locked"));
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    await screen.findByRole("heading", { name: "Welcome back" });
    await user.type(screen.getByLabelText("Password"), "a long local passphrase");
    await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();

    // A12 (grok): the LOCK view was mounted here and never measured.
    // The surface is pinned before it is measured: a bar that runs against
    // whatever the test happened to leave on screen reports a pass for a view
    // nobody chose.
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("closes Workspace access when the supervisor reports session expiry", async () => {
    vi.useFakeTimers();
    let checks = 0;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") {
        checks += 1;
        return Promise.resolve(status(checks === 1 ? "unlocked" : "locked"));
      }
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "Briefing" })).toBeVisible();

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });

    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect(screen.getByText("Workspace access locked")).toBeVisible();
    vi.useRealTimers();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("conceals Workspace material on focus loss until the supervisor is reverified", async () => {
    let sessionChecks = 0;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") {
        sessionChecks += 1;
        return Promise.resolve(status(sessionChecks === 1 ? "unlocked" : "locked"));
      }
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();

    fireEvent.blur(window);
    expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Briefing" })).not.toBeInTheDocument();
    // A12 (grok): the CONCEALED view, measured WHILE concealed. Placed here rather than at the end
    // of the test on purpose -- by the last line the window has been refocused and the surface on
    // screen is the reverify prompt, so a bar there would measure a different view and report a
    // pass for one nobody checked.
    await act(async () => expectNoWcagViolations(document.body));
    fireEvent.focus(window);

    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Briefing" })).not.toBeInTheDocument();
  });

  it("stays concealed when focus is lost during an in-flight session verification", async () => {
    let resolveForegroundCheck: ((value: ReturnType<typeof status>) => void) | undefined;
    let sessionChecks = 0;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") {
        sessionChecks += 1;
        if (sessionChecks === 1) return Promise.resolve(status("unlocked"));
        return new Promise((resolve) => {
          resolveForegroundCheck = resolve;
        });
      }
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);
    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();

    fireEvent.focus(window);
    expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
    fireEvent.blur(window);
    await act(async () => {
      resolveForegroundCheck?.(status("unlocked"));
      await Promise.resolve();
    });

    expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Briefing" })).not.toBeInTheDocument();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("explains a session check failure and can retry without reloading", async () => {
    let sessionChecks = 0;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") {
        sessionChecks += 1;
        return sessionChecks === 1
          ? Promise.reject(new Error("supervisor unavailable"))
          : Promise.resolve(status("operator_setup_required"));
      }
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });
    const user = userEvent.setup();

    render(<App />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Beacon could not verify the local session.",
    );
    // A12 (grok, round 2): the session-ERROR view, measured WHILE the error is on screen. It sat
    // below the click before, where "Check again" has already navigated to setup -- so it measured
    // the setup surface and the comment claimed otherwise. The same mistake as the concealed view,
    // in the one place I did not check for it.
    await act(async () => expectNoWcagViolations(document.body));
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(
      await screen.findByRole("heading", { name: "Set up your operator account" }),
    ).toBeVisible();
  });

  it("persists the session timeout and renews only on explicit operator activity", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");

    render(<App />);

    const timeout = await screen.findByRole("spinbutton", {
      name: "Lock after inactivity in minutes",
    });
    expect(timeout).toHaveValue(30);
    expect(await screen.findByText("OS lock monitoring active")).toBeVisible();
    expect(invokeMock).not.toHaveBeenCalledWith("record_operator_activity");

    fireEvent.keyDown(document, { key: "Tab" });
    expect(invokeMock).toHaveBeenCalledWith("record_operator_activity");
    await user.clear(timeout);
    await user.type(timeout, "60");
    await user.click(screen.getByRole("button", { name: "Save timeout" }));

    expect(invokeMock).toHaveBeenCalledWith("set_session_timeout", {
      inactivityTimeoutMinutes: 60,
    });
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("warns without claiming protection when an OS lock monitor is unavailable", async () => {
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") {
        return Promise.resolve({ screenLock: "unavailable", suspend: "active" });
      }
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "record_operator_activity") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    render(<App />);

    expect(
      await screen.findByText(/Automatic OS lock monitoring is unavailable/i),
    ).toBeVisible();
    expect(screen.queryByText("OS lock monitoring active")).not.toBeInTheDocument();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("fails closed when the command returns an undeclared field", async () => {
    invokeMock.mockResolvedValue({
      phase: "operator_setup_required",
      workspaceAccess: false,
      operatorCommands: false,
      workspaceName: "Personal",
    });

    render(<App />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Beacon could not verify the local session.",
    );
    expect(screen.queryByText("Personal")).not.toBeInTheDocument();
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("starts in light mode and lets the Operator choose dark mode", async () => {
    const user = userEvent.setup();
    mockInitialState("operator_setup_required");

    render(<App />);
    await screen.findByRole("heading", { name: "Set up your operator account" });

    expect(screen.getByRole("button", { name: "Use light theme" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Use dark theme" }));
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("tracks operating-system theme changes while following system", async () => {
    const user = userEvent.setup();
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    let dark = false;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({
        get matches() {
          return dark;
        },
        media: "(prefers-color-scheme: dark)",
        addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
          listeners.add(listener),
        removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
          listeners.delete(listener),
      })),
    });
    mockInitialState("operator_setup_required");

    render(<App />);
    await screen.findByRole("heading", { name: "Set up your operator account" });
    await user.click(screen.getByRole("button", { name: "Follow system theme" }));
    expect(document.documentElement).toHaveAttribute("data-theme", "light");

    dark = true;
    act(() => {
      for (const listener of listeners) listener({ matches: true } as MediaQueryListEvent);
    });
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("has no automated accessibility violations in the setup view", async () => {
    mockInitialState("operator_setup_required");
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Set up your operator account" });

    await act(async () => expectNoWcagViolations(container));
  });

  it("has no automated accessibility violations in the Starter Organization view", async () => {
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "starter_organization") return Promise.resolve(proposedOrganization);
      if (command === "residents") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Build your starter organization" });

    await act(async () => expectNoWcagViolations(container));
  });

  it("has no automated accessibility violations in the Project Charter composer", async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "projects") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await screen.findByText("No Projects yet");
    await user.click(screen.getByRole("button", { name: "Create Project" }));

    await act(async () => expectNoWcagViolations(container));
  });

  it("has no automated accessibility violations in the Charter revision composer", async () => {
    const user = userEvent.setup();
    const charter = {
      revision: 1,
      purpose: "Build a trustworthy local software product.",
      desiredOutcomes: ["Ship a verified vertical slice"],
      constraints: [],
      prohibitions: [],
      autonomyProfile: "supervised",
      budgetBoundary: "no_spend",
      externalEffects: "prohibited",
      authoredAtMs: 123,
    } as const;
    const project = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: proposedOrganization.workspaceId,
      name: "Beacon Alpha",
      charter,
      createdAtMs: 123,
    } as const;
    invokeMock.mockImplementation((command) => {
      if (command === "session_status") return Promise.resolve(status("unlocked"));
      if (command === "authentication_capabilities") return Promise.resolve(capabilities);
      if (command === "session_policy") return Promise.resolve(sessionPolicy);
      if (command === "platform_session_monitor_status") return Promise.resolve(monitorStatus);
      if (command === "record_operator_activity") return Promise.resolve(null);
      if (command === "starter_organization") return Promise.resolve(acceptedOrganization);
      if (command === "residents") return Promise.resolve(residentRoster);
      if (command === "projects") {
        return Promise.resolve([
          {
            id: project.id,
            name: project.name,
            charterRevision: 1,
            autonomyProfile: "supervised",
            createdAtMs: 123,
          },
        ]);
      }
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") return Promise.resolve([charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Beacon Alpha/i }));
    await user.click(await screen.findByRole("button", { name: "Revise Charter" }));

    await act(async () => expectNoWcagViolations(container));
  });

  // -------------------------------------------------------------------------------------------
  // N11: open the Project behind a Receipt
  // -------------------------------------------------------------------------------------------

  const receiptProject = {
    id: briefingProjects[0].id,
    workspaceId: acceptedOrganization.workspaceId,
    name: "Task tracker",
    charter: {
      revision: 1,
      purpose: "Track the work.",
      desiredOutcomes: ["Reach the named Project"],
      constraints: [],
      prohibitions: [],
      autonomyProfile: "supervised",
      budgetBoundary: "no_spend",
      externalEffects: "prohibited",
      authoredAtMs: 123,
    },
    createdAtMs: 120,
  } as const;

  // Held, and held SEPARATELY from anything a callback produces: the ids and purposes below are
  // the fixture's own, not read back out of `briefingProjects` or derived from the assertion under
  // test. Root's P1 and opus2's Finding 2 were both about expectations that could not tell the
  // clicked row's id from a constant.
  const N11_A_ID = "aaaa1111-1111-4111-8111-aaaaaaaaaaaa";
  const N11_B_ID = "bbbb2222-2222-4222-8222-bbbbbbbbbbbb";
  const N11_A_PURPOSE = "n11-alpha-held-purpose";
  const N11_B_PURPOSE = "n11-bravo-held-purpose";

  function n11Project(id: string, name: string, purpose: string) {
    return {
      id,
      workspaceId: acceptedOrganization.workspaceId,
      name,
      charter: { ...receiptProject.charter, purpose },
      createdAtMs: 120,
    } as const;
  }

  /** Two Receipts naming DIFFERENT Projects, newest first. The one to click is the second. */
  function n11ReceiptPage() {
    return {
      receipts: [
        { ...recentRow("cccccccc-3333-4333-8333-333333333333", 300, {
            kind: "declared_checks", summary: "completed",
          }), projectId: N11_A_ID, projectName: "Alpha Project" },
        { ...recentRow("bbbbbbbb-2222-4222-8222-222222222222", 200, {
            kind: "check_preflight", outcome: "verified",
          }), projectId: N11_B_ID, projectName: "Bravo Project" },
      ],
      runsInFlightInWindow: 0,
      runsUnconfirmedInWindow: 0,
      runsVerifiedExcludedInWindow: 0,
      runWindowApplied: 50,
      moreRunsExist: false,
    };
  }

  it("opens the exact Project a Receipt names, from the keyboard", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    const alpha = n11Project(N11_A_ID, "Alpha Project", N11_A_PURPOSE);
    const bravo = n11Project(N11_B_ID, "Bravo Project", N11_B_PURPOSE);
    const asked: unknown[] = [];
    let receiptReads = 0;
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "recent_receipts") {
        receiptReads += 1;
        return Promise.resolve(n11ReceiptPage());
      }
      if (command === "project") {
        asked.push(args);
        return Promise.resolve(projectId === N11_B_ID ? bravo : alpha);
      }
      if (command === "project_charter_history") {
        return Promise.resolve([projectId === N11_B_ID ? bravo.charter : alpha.charter]);
      }
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams" || command === "missions") return Promise.resolve([]);
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    await act(async () => expectNoWcagViolations(container));
    const readsBefore = receiptReads;

    // The SECOND row, so a control that hard-coded the first would be caught here.
    const rows = within(list).getAllByRole("listitem");
    const open = within(rows[1]).getByRole("button", { name: "Open Bravo Project Project" });
    open.focus();
    await user.keyboard("{Enter}");

    // Settle on something true under BOTH the clean code and root's dropped-adoption mutant --
    // the read is issued either way -- so every assertion below is reached and can name itself
    // rather than dying inside a `findBy*` that throws before `expect` runs.
    await vi.waitFor(() => expect(asked).toHaveLength(1));

    // The id actually asked for is the clicked row's held id, and no other row's.
    expect(asked, "N11.OPEN.EXACT_PROJECT").toEqual([{ projectId: N11_B_ID }]);
    // And a Project record was really adopted: root's P1 mutant drops exactly this.
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Bravo Project" }),
        "N11.OPEN.PROJECT_RECORD_VISIBLE",
      ).not.toBeNull(),
    );
    expect(
      screen.queryAllByText(N11_B_PURPOSE).length,
      "N11.OPEN.PROJECT_RECORD_VISIBLE",
    ).toBeGreaterThan(0);
    expect(screen.queryAllByText(N11_A_PURPOSE), "N11.OPEN.PROJECT_RECORD_VISIBLE").toHaveLength(0);
    expect(
      await screen.findByRole("button", { name: "Projects", current: "page" }),
      "N11.OPEN.EXACT_PROJECT",
    ).toBeVisible();
    // Measured through App, not through a component callback: opening read no Receipts again.
    expect(receiptReads, "N11.OPEN.NO_RECEIPT_RELOAD").toBe(readsBefore);
    expect(screen.getByText("Charter revision 1")).toBeVisible();
    expect(screen.getByText("No spend")).toBeVisible();
    expect(screen.getByText("External effects prohibited")).toBeVisible();
    expect(screen.queryByText(/no work has started/i)).toBeNull();
  });

  it("stays on Briefing and shows the error when the Project behind a Receipt cannot be read", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    const alpha = n11Project(N11_A_ID, "Alpha Project", N11_A_PURPOSE);
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "recent_receipts") return Promise.resolve(n11ReceiptPage());
      if (command === "project") {
        // A reads; B refuses. The prior successful selection is what makes the refusal meaningful.
        return projectId === N11_B_ID
          ? Promise.reject(new Error("the Project read failed"))
          : Promise.resolve(alpha);
      }
      if (command === "project_charter_history") return Promise.resolve([alpha.charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams" || command === "missions") return Promise.resolve([]);
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    const firstList = await screen.findByRole("list", { name: "Recent Receipts" });
    const firstRows = within(firstList).getAllByRole("listitem");

    // 1. A is really selected first.
    await user.click(within(firstRows[0]).getByRole("button", { name: "Open Alpha Project Project" }));
    expect(
      await screen.findByRole("heading", { name: "Alpha Project" }),
      "N11.OPEN.FAILURE_STAYS_BRIEFING",
    ).toBeVisible();

    // 2. Back to Briefing through the rail, with A still the selected Project underneath.
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    const rows = within(list).getAllByRole("listitem");

    // 3. B refuses.
    await user.click(within(rows[1]).getByRole("button", { name: "Open Bravo Project Project" }));

    // Settle on the refusal being rendered -- true under BOTH the clean code and the
    // navigate-after-failed-read mutant -- so the named rail assertions below are always reached.
    // opus2's Finding 3 was that this test died inside an ambiguous query before `expect` ran.
    await vi.waitFor(() =>
      expect(
        screen.queryAllByText("Beacon could not complete that local request.").length,
      ).toBeGreaterThan(0),
    );
    expect(
      screen.queryByRole("button", { name: "Briefing", current: "page" }),
      "N11.OPEN.FAILURE_STAYS_BRIEFING",
    ).not.toBeNull();
    expect(
      screen.queryByRole("button", { name: "Projects", current: "page" }),
      "N11.OPEN.FAILURE_STAYS_BRIEFING",
    ).toBeNull();
    // No mislabelling: B's record never appears, and A's is not drawn on Briefing either.
    expect(
      screen.queryByRole("heading", { name: "Bravo Project" }),
      "N11.OPEN.NO_MISLABELLED_PROJECT",
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Alpha Project" }),
      "N11.OPEN.NO_MISLABELLED_PROJECT",
    ).toBeNull();
    // The refusal is visible, matched exactly and scoped, not by a substring that matches twice.
    expect(
      screen.getAllByText("Beacon could not complete that local request.").length,
      "N11.OPEN.FAILURE_IS_VISIBLE",
    ).toBeGreaterThan(0);
    await act(async () => expectNoWcagViolations(container));
  });

  // -------------------------------------------------------------------------------------------
  // N15: a Project-scoped preflight display must not survive opening another Project
  // -------------------------------------------------------------------------------------------

  it("does not show one Project's preflight result under another Project", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    const alpha = n15Project(N15_A, "Alpha Project");
    const bravo = n15Project(N15_B, "Bravo Project");
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "projects") {
        return Promise.resolve([alpha, bravo].map((p) => ({
          id: p.id,
          name: p.name,
          charterRevision: 1,
          autonomyProfile: "supervised",
          createdAtMs: 123,
        })));
      }
      if (command === "project") return Promise.resolve(projectId === N15_B ? bravo : alpha);
      if (command === "project_charter_history") return Promise.resolve([n15Charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") {
        return Promise.resolve(
          n15Repository(projectId ?? N15_A, projectId === N15_B ? N15_B_COMMAND : N15_A_COMMAND),
        );
      }
      if (command === "project_repository_history") {
        return Promise.resolve([
          n15Repository(projectId ?? N15_A, projectId === N15_B ? N15_B_COMMAND : N15_A_COMMAND),
        ]);
      }
      if (command === "teams" || command === "missions") return Promise.resolve([]);
      if (command === "preflight_project_checks") {
        return Promise.resolve(
          projectId === N15_B
            ? n15Receipt(N15_B, "88888888-8888-4888-8888-888888888888", N15_B_COMMAND)
            : n15Receipt(N15_A, "99999999-9999-4999-8999-999999999999", N15_A_COMMAND),
        );
      }
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));

    // Project A, through the ordinary Projects list, then its ordinary Preflight control.
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await user.click(await screen.findByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByText(N15_A_COMMAND)).toBeVisible();
    await act(async () => expectNoWcagViolations(container));

    // Now open B the same ordinary way -- back to the Projects list through the rail, then the
    // Bravo row. Nothing is injected and no component state is reached into.
    // There is no "back to the list" control once a Project is open, so B is reached the other
    // ordinary way an operator opens a Project: a Beacon link, which runs the same `openProject`.
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    await user.type(
      await screen.findByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    expect(
      await screen.findByRole("heading", { name: "Bravo Project" }),
      "N15.PROJECT_SCOPE.OLD_PREFLIGHT_ABSENT",
    ).toBeVisible();
    expect(
      screen.queryByText(N15_A_COMMAND),
      "N15.PROJECT_SCOPE.OLD_PREFLIGHT_ABSENT",
    ).toBeNull();
  });

  it("blue shows Project B's own subsequent preflight result", async () => {
    const user = userEvent.setup();
    installN16ProjectAdapter();
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await user.click(await screen.findByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByText(N15_A_COMMAND)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    await screen.findByRole("heading", { name: "Bravo Project" });
    await user.click(await screen.findByRole("button", { name: "Preflight checks" }));
    expect(
      await screen.findByText(N15_B_COMMAND),
      "N16.PROJECT_SCOPE.B_OWN_RESULT_VISIBLE",
    ).toBeVisible();
    expect(screen.queryByText(N15_A_COMMAND)).toBeNull();
    await act(async () => expectNoWcagViolations(container));
  });

  it("blue preserves Project A's display when opening B is refused", async () => {
    const user = userEvent.setup();
    installN16ProjectAdapter({
      bravoProjectFailure: { code: "project_absent", message: "the named Project was refused" },
    });
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await user.click(await screen.findByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByText(N15_A_COMMAND)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    await screen.findByText("Beacon could not open the Project named by that link.");
    expect(
      screen.getByRole("heading", { name: "Alpha Project" }),
      "N16.PROJECT_SCOPE.REFUSED_B_PRESERVES_A",
    ).toBeVisible();
    expect(screen.getByText(N15_A_COMMAND)).toBeVisible();
    await act(async () => expectNoWcagViolations(container));
  });

  it("blue does not let a held Project A preflight result reappear under B", async () => {
    const user = userEvent.setup();
    let releaseAlpha!: (receipt: ReturnType<typeof n15Receipt>) => void;
    const heldAlpha = new Promise<ReturnType<typeof n15Receipt>>((resolve) => {
      releaseAlpha = resolve;
    });
    installN16ProjectAdapter({ alphaPreflight: heldAlpha });
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await user.click(await screen.findByRole("button", { name: "Preflight checks" }));
    await screen.findByRole("button", { name: "Preflighting…" });

    const briefing = screen.getByRole("button", { name: "Briefing" });
    expect(briefing, "N16.LATE_RESULT.BEACON_LINK_REMAINS_REACHABLE").toBeEnabled();
    await user.click(briefing);
    await user.type(
      screen.getByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
    );
    const openLink = screen.getByRole("button", { name: "Open Beacon link" });
    expect(openLink, "N16.LATE_RESULT.BEACON_LINK_REMAINS_REACHABLE").toBeEnabled();
    await user.click(openLink);
    await screen.findByRole("heading", { name: "Bravo Project" });
    expect(screen.queryByText(N15_A_COMMAND)).toBeNull();

    await act(async () => {
      releaseAlpha(n15Receipt(N15_A, "99999999-9999-4999-8999-999999999999", N15_A_COMMAND));
      await heldAlpha;
    });
    expect(
      screen.queryByText(N15_A_COMMAND),
      "N16.LATE_RESULT.HELD_A_MUST_NOT_REAPPEAR_UNDER_B",
    ).toBeNull();
    await act(async () => expectNoWcagViolations(container));
  });

  it("keeps Project B's own preflight when a held Project A result completes afterwards", async () => {
    // The fifth case of the table: A pending, B opened, B's OWN preflight completes, and only then
    // A's older observation lands. B's valid result must survive it -- a retired observation must
    // not erase a current one any more than it may replace it.
    const user = userEvent.setup();
    let releaseAlpha!: (receipt: unknown) => void;
    const heldAlpha = new Promise<unknown>((resolve) => {
      releaseAlpha = resolve;
    });
    installN16ProjectAdapter({
      alphaPreflight: heldAlpha as Promise<ReturnType<typeof n15Receipt>>,
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await user.click(await screen.findByRole("button", { name: "Preflight checks" }));

    // B is opened while A's read is still held, then B runs its own preflight to completion.
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    await user.type(
      await screen.findByLabelText("Beacon link"),
      `beacon:/${acceptedOrganization.workspaceId}/project/${N15_B}`,
    );
    await user.click(screen.getByRole("button", { name: "Open Beacon link" }));
    await screen.findByRole("heading", { name: "Bravo Project" });
    await user.click(await screen.findByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByText(N15_B_COMMAND)).toBeVisible();
    await act(async () => expectNoWcagViolations(container));

    // Now A's older observation completes.
    await act(async () => {
      releaseAlpha(n15Receipt(N15_A, "99999999-9999-4999-8999-999999999999", N15_A_COMMAND));
      await Promise.resolve();
    });

    expect(
      screen.queryByText(N15_A_COMMAND),
      "N16.LATE_RESULT.HELD_A_MUST_NOT_ERASE_B",
    ).toBeNull();
    expect(
      screen.queryByText(N15_B_COMMAND),
      "N16.LATE_RESULT.HELD_A_MUST_NOT_ERASE_B",
    ).not.toBeNull();
  });

  // -------------------------------------------------------------------------------------------
  // N17: return from an open Project to the portfolio
  // -------------------------------------------------------------------------------------------
  //
  // N15 measured that once a Project is open there is no way back to the list: the rail's Projects
  // button keeps the selection, and the only other route is a Beacon link. These bars are that
  // missing navigation, asserted on what the operator can actually see.

  const n17Charter = {
    revision: 1,
    purpose: "Ship the thing.",
    desiredOutcomes: ["Reach the named Project"],
    constraints: [],
    prohibitions: [],
    autonomyProfile: "supervised",
    budgetBoundary: "no_spend",
    externalEffects: "prohibited",
    authoredAtMs: 123,
  } as const;
  const N17_A = "aaaaaaa1-1111-4111-8111-aaaaaaaaaaaa";
  const N17_B = "bbbbbbb2-2222-4222-8222-bbbbbbbbbbbb";
  // Held fields, not derived from any callback: each Project's purpose is its own witness.
  const N17_A_PURPOSE = "n17-alpha-held-purpose";
  const N17_B_PURPOSE = "n17-bravo-held-purpose";

  function n17Project(id: string, name: string, purpose: string) {
    return {
      id,
      workspaceId: acceptedOrganization.workspaceId,
      name,
      charter: { ...n17Charter, purpose },
      createdAtMs: 123,
    } as const;
  }

  function mockN17(extra?: (command: string, args: unknown) => Promise<unknown> | undefined) {
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    const alpha = n17Project(N17_A, "Alpha Project", N17_A_PURPOSE);
    const bravo = n17Project(N17_B, "Bravo Project", N17_B_PURPOSE);
    const listReads: unknown[] = [];
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      const injected = extra?.(command, args);
      if (injected !== undefined) return injected;

      if (command === "projects") {
        listReads.push(args);
        return Promise.resolve([alpha, bravo].map((p) => ({
          id: p.id,
          name: p.name,
          charterRevision: 1,
          autonomyProfile: "supervised",
          createdAtMs: 123,
        })));
      }
      if (command === "project") return Promise.resolve(projectId === N17_B ? bravo : alpha);
      if (command === "project_charter_history") {
        return Promise.resolve([projectId === N17_B ? bravo.charter : alpha.charter]);
      }
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams" || command === "missions") return Promise.resolve([]);
      return base(command, args);
    });
    return { listReads };
  }

  it("returns from an open Project to the portfolio and opens another by its own id", async () => {
    const user = userEvent.setup();
    const { listReads } = mockN17();

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    expect((await screen.findAllByText(N17_A_PURPOSE)).length).toBeGreaterThan(0);
    const readsAfterOpen = listReads.length;

    // The new control, reached and activated from the keyboard.
    const back = await screen.findByRole("button", { name: "All Projects" });
    back.focus();
    expect(back, "N17.LIST.RETURN_VISIBLE").toHaveFocus();
    await user.keyboard("{Enter}");

    // Settle on something independent of the property under test -- Alpha's record leaving the
    // screen -- so the named assertions below are always reached. Under the removed-clear mutant
    // this waitFor is what fails, and it fails BY NAME rather than inside a findBy that throws
    // before any assertion runs.
    await vi.waitFor(() =>
      expect(
        screen.queryAllByText(N17_A_PURPOSE),
        "N17.LIST.RETURN_VISIBLE",
      ).toHaveLength(0),
    );
    expect(
      screen.queryByRole("button", { name: /Alpha Project/i }),
      "N17.LIST.RETURN_VISIBLE",
    ).not.toBeNull();
    expect(
      screen.queryByRole("button", { name: /Bravo Project/i }),
      "N17.LIST.RETURN_VISIBLE",
    ).not.toBeNull();
    await act(async () => expectNoWcagViolations(container));

    // The cached list was not re-read to get back to it.
    expect(listReads.length, "N17.LIST.NO_EXTRA_LIST_READ").toBe(readsAfterOpen);

    // And the next Project opens by its own held id, showing its own held purpose.
    await user.click(screen.getByRole("button", { name: /Bravo Project/i }));
    expect(
      (await screen.findAllByText(N17_B_PURPOSE)).length,
      "N17.LIST.NEXT_PROJECT_ID",
    ).toBeGreaterThan(0);
    expect(screen.queryAllByText(N17_A_PURPOSE), "N17.LIST.NEXT_PROJECT_ID").toHaveLength(0);
    expect(
      screen.getByRole("heading", { name: "Bravo Project" }),
      "N17.LIST.NEXT_PROJECT_ID",
    ).toBeVisible();
  });

  it("disables returning to the portfolio while other work is in flight", async () => {
    const user = userEvent.setup();
    // `Form Team` runs `prepareTeamFormation`, which loads Resident configurations inside
    // `runAction` -- so holding that read holds the shared busy state open.
    let releaseConfigurations!: (configurations: unknown[]) => void;
    mockN17((command) => {
      if (command === "resident_configurations") {
        return new Promise((resolve) => {
          releaseConfigurations = resolve as (configurations: unknown[]) => void;
        });
      }
      return undefined;
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await screen.findAllByText(N17_A_PURPOSE);
    await act(async () => expectNoWcagViolations(container));

    // A held Team read keeps the shared busy state set; the new control follows it rather than
    // inventing request semantics of its own.
    await user.click(await screen.findByRole("button", { name: "Form Team" }));
    expect(
      await screen.findByRole("button", { name: "All Projects" }),
      "N17.LIST.BUSY_DISABLED",
    ).toBeDisabled();
    await act(async () => {
      releaseConfigurations([]);
      await Promise.resolve();
    });
  });

  it("cannot silently discard an unsaved Repository draft, and Cancel restores the way back", async () => {
    const user = userEvent.setup();
    mockN17();
    const HELD_DRAFT = "n17-held-unsaved-repository-source";

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await screen.findAllByText(N17_A_PURPOSE);

    // The way back exists before any composer is open.
    expect(
      screen.queryByRole("button", { name: "All Projects" }),
      "N18.COMPOSER.DRAFT_CANNOT_BE_SILENTLY_DISCARDED",
    ).not.toBeNull();

    // Open the real Repository form and hold a real value in its own scoped input.
    await user.click(await screen.findByRole("button", { name: "Bind Repository" }));
    const form = await screen.findByRole("form", { name: "Bind Repository" });
    const source = within(form).getByLabelText("Repository source");
    await user.type(source, HELD_DRAFT);
    expect(source, "N18.COMPOSER.DRAFT_CANNOT_BE_SILENTLY_DISCARDED").toHaveValue(HELD_DRAFT);
    await act(async () => expectNoWcagViolations(container));

    // With a draft held, there is no control that would discard it without Cancel.
    expect(
      screen.queryByRole("button", { name: "All Projects" }),
      "N18.COMPOSER.DRAFT_CANNOT_BE_SILENTLY_DISCARDED",
    ).toBeNull();
    expect(
      within(await screen.findByRole("form", { name: "Bind Repository" })).getByLabelText(
        "Repository source",
      ),
      "N18.COMPOSER.DRAFT_CANNOT_BE_SILENTLY_DISCARDED",
    ).toHaveValue(HELD_DRAFT);

    // The form's own Cancel is the way out, and it brings the way back with it.
    await user.click(within(form).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "All Projects" }),
        "N17.LIST.RETURN_VISIBLE",
      ).not.toBeNull(),
    );
    await user.click(screen.getByRole("button", { name: "All Projects" }));
    await vi.waitFor(() =>
      expect(screen.queryAllByText(N17_A_PURPOSE), "N17.LIST.RETURN_VISIBLE").toHaveLength(0),
    );
    expect(
      screen.queryByRole("button", { name: /Bravo Project/i }),
      "N17.LIST.RETURN_VISIBLE",
    ).not.toBeNull();
  });

  // -------------------------------------------------------------------------------------------
  // N23: one composed operator journey across both added controls
  // -------------------------------------------------------------------------------------------
  //
  // A NEW integration witness, not a reproduced defect. N11 added the way in from a Receipt and
  // N17 added the way back to the portfolio; each is covered on its own. What no bar observes is
  // the two composed: enter by a Receipt, return, and enter a DIFFERENT Project by its own id
  // without the app re-reading Briefing. This deliberately does not restate the preflight cases or
  // any renderer coverage.

  it("walks Receipt to Project, back to the portfolio, and into the other Project", async () => {
    const user = userEvent.setup();
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    const alpha = n11Project(N11_A_ID, "Alpha Project", N11_A_PURPOSE);
    const bravo = n11Project(N11_B_ID, "Bravo Project", N11_B_PURPOSE);
    // The actual request sequence, in order, and the Briefing read count -- both observed rather
    // than inferred from a callback.
    const projectReads: string[] = [];
    let receiptReads = 0;
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "recent_receipts") {
        receiptReads += 1;
        return Promise.resolve(n11ReceiptPage());
      }
      if (command === "projects") {
        return Promise.resolve([alpha, bravo].map((project) => ({
          id: project.id,
          name: project.name,
          charterRevision: 1,
          autonomyProfile: "supervised",
          createdAtMs: 123,
        })));
      }
      if (command === "project") {
        projectReads.push(String(projectId));
        return Promise.resolve(projectId === N11_B_ID ? bravo : alpha);
      }
      if (command === "project_charter_history") {
        return Promise.resolve([projectId === N11_B_ID ? bravo.charter : alpha.charter]);
      }
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams" || command === "missions") return Promise.resolve([]);
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    const receiptsAfterBriefing = receiptReads;

    // 1. Enter by the SECOND Receipt, from the keyboard.
    const rows = within(list).getAllByRole("listitem");
    const open = within(rows[1]).getByRole("button", { name: "Open Bravo Project Project" });
    open.focus();
    await user.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Bravo Project" }),
        "N23.JOURNEY.RECEIPT_OPENS_ITS_OWN_PROJECT",
      ).not.toBeNull(),
    );
    expect(
      screen.queryAllByText(N11_B_PURPOSE).length,
      "N23.JOURNEY.RECEIPT_OPENS_ITS_OWN_PROJECT",
    ).toBeGreaterThan(0);
    await act(async () => expectNoWcagViolations(container));

    // 2. Return through the actual control. Settle on the record leaving, independently of the
    //    portfolio arriving, so the named claim below is always reached.
    await user.click(screen.getByRole("button", { name: "All Projects" }));
    await vi.waitFor(() =>
      expect(
        screen.queryAllByText(N11_B_PURPOSE),
        "N23.JOURNEY.RETURN_SHOWS_THE_PORTFOLIO",
      ).toHaveLength(0),
    );
    expect(
      screen.queryByRole("button", { name: /Alpha Project/i }),
      "N23.JOURNEY.RETURN_SHOWS_THE_PORTFOLIO",
    ).not.toBeNull();
    expect(
      screen.queryByRole("button", { name: /Bravo Project/i }),
      "N23.JOURNEY.RETURN_SHOWS_THE_PORTFOLIO",
    ).not.toBeNull();

    // 3. Enter the OTHER Project from that cached portfolio.
    await user.click(screen.getByRole("button", { name: /Alpha Project/i }));
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Alpha Project" }),
        "N23.JOURNEY.OTHER_PROJECT_BY_ITS_OWN_ID",
      ).not.toBeNull(),
    );
    expect(
      screen.queryAllByText(N11_A_PURPOSE).length,
      "N23.JOURNEY.OTHER_PROJECT_BY_ITS_OWN_ID",
    ).toBeGreaterThan(0);
    expect(
      screen.queryAllByText(N11_B_PURPOSE),
      "N23.JOURNEY.OTHER_PROJECT_BY_ITS_OWN_ID",
    ).toHaveLength(0);

    // The requests the walk actually made, in order: the Receipt's Project, then the other one.
    expect(projectReads, "N23.JOURNEY.EXACT_PROJECT_REQUEST_SEQUENCE").toEqual([
      N11_B_ID,
      N11_A_ID,
    ]);
    // And Briefing was never re-read to do any of it.
    expect(receiptReads, "N23.JOURNEY.BRIEFING_NOT_RELOADED").toBe(receiptsAfterBriefing);
  });

  // -------------------------------------------------------------------------------------------
  // B12: the Teams + Missions read bundle gets explicit failure state and an Operator Retry
  // -------------------------------------------------------------------------------------------
  //
  // `Promise.all([loadTeams, loadMissions])` wrote a GLOBAL action error and left both panel values
  // null, so both panels went on saying "Loading Teams" / "Loading Missions" with nothing the
  // operator could do. These bars are that read's own pending/failed/loaded state. The bundle stays
  // all-or-nothing: one Retry re-runs BOTH existing reads for the same Project.

  const B12_FAILURE = "Beacon could not complete that local request.";

  function installB12(
    reject: { leg: "teams" | "missions"; times: number } | null,
    held?: { leg: "teams" | "missions"; promise: Promise<unknown> },
  ) {
    installN16ProjectAdapter();
    const installed = invokeMock.getMockImplementation()!;
    const calls: { command: string; args: unknown }[] = [];
    let rejected = 0;
    invokeMock.mockImplementation((command, args) => {
      if (command === "teams" || command === "missions") {
        calls.push({ command: command as string, args });
        if (held && held.leg === command) return held.promise;
        if (reject && reject.leg === command && rejected < reject.times) {
          rejected += 1;
          return Promise.reject(new Error("the local request failed"));
        }
      }
      return installed(command, args);
    });
    return { calls };
  }

  async function openAlpha(user: ReturnType<typeof userEvent.setup>) {
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await screen.findByRole("heading", { name: "Alpha Project" });
  }

  it("shows the Teams and Missions read failure instead of loading forever, with a Retry", async () => {
    const user = userEvent.setup();
    installB12({ leg: "teams", times: 1 });
    await openAlpha(user);

    await vi.waitFor(() =>
      expect(
        screen.queryAllByText(B12_FAILURE).length,
        "B12.BUNDLE.FAILURE_IS_VISIBLE",
      ).toBeGreaterThan(0),
    );
    expect(screen.queryByText("Loading Teams"), "B12.BUNDLE.NOT_FOREVER_LOADING").toBeNull();
    expect(screen.queryByText("Loading Missions"), "B12.BUNDLE.NOT_FOREVER_LOADING").toBeNull();
    expect(
      screen.queryByText("No Teams have been formed for this Project."),
      "B12.BUNDLE.FAILED_IS_NOT_EMPTY",
    ).toBeNull();
    expect(
      screen.queryByText("No Missions have been admitted for this Project."),
      "B12.BUNDLE.FAILED_IS_NOT_EMPTY",
    ).toBeNull();
    expect(
      screen.getAllByRole("button", { name: "Retry Teams and Missions" }).length,
      "B12.BUNDLE.RETRY_OFFERED",
    ).toBeGreaterThan(0);
  });


  it("shows the same failure when it is the Missions leg that rejects", async () => {
    const user = userEvent.setup();
    installB12({ leg: "missions", times: 1 });
    await openAlpha(user);
    await vi.waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: "Retry Teams and Missions" }).length,
        "B12.BUNDLE.EITHER_LEG_FAILS_THE_BUNDLE",
      ).toBe(2),
    );
    expect(screen.queryByText("Loading Missions"), "B12.BUNDLE.EITHER_LEG_FAILS_THE_BUNDLE").toBeNull();
    expect(screen.queryByText("Loading Teams"), "B12.BUNDLE.EITHER_LEG_FAILS_THE_BUNDLE").toBeNull();
  });

  it("retries BOTH reads for the same Project from the keyboard and clears only this failure", async () => {
    const user = userEvent.setup();
    const { calls } = installB12({ leg: "teams", times: 1 });
    await openAlpha(user);
    const retry = await screen.findAllByRole("button", { name: "Retry Teams and Missions" });
    // Held Alpha id, written here. Nothing is derived from whatever the product happened to pass.
    const forAlpha = { projectId: N15_A };
    expect(calls, "B12.RETRY.FIRST_ATTEMPT_ASKED_BOTH").toEqual([
      { command: "teams", args: forAlpha },
      { command: "missions", args: forAlpha },
    ]);

    retry[0].focus();
    expect(retry[0], "B12.RETRY.KEYBOARD_REACHABLE").toHaveFocus();
    await user.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(
        screen.queryByText("No Missions have been admitted for this Project."),
        "B12.RETRY.SUCCESS_SHOWS_THE_LOADED_READ",
      ).not.toBeNull(),
    );
    expect(screen.queryAllByRole("button", { name: "Retry Teams and Missions" }),
      "B12.RETRY.SUCCESS_CLEARS_THE_FAILURE").toHaveLength(0);
    // The bundle stayed all-or-nothing: the retry asked for BOTH reads again, same Project, and
    // added no other command.
    expect(calls, "B12.RETRY.SAME_BUNDLE_SAME_PROJECT").toEqual([
      { command: "teams", args: forAlpha },
      { command: "missions", args: forAlpha },
      { command: "teams", args: forAlpha },
      { command: "missions", args: forAlpha },
    ]);
  });

  it("offers no second Retry while a retry is still in flight", async () => {
    const user = userEvent.setup();
    let release!: (teams: unknown[]) => void;
    const held = new Promise<unknown[]>((resolve) => {
      release = resolve;
    });
    // First attempt rejects; the retry's teams read is HELD open.
    installN16ProjectAdapter();
    const installed = invokeMock.getMockImplementation()!;
    const calls: string[] = [];
    let attempt = 0;
    invokeMock.mockImplementation((command, args) => {
      if (command === "teams") {
        calls.push(command);
        attempt += 1;
        if (attempt === 1) return Promise.reject(new Error("the local request failed"));
        return held;
      }
      if (command === "missions") {
        calls.push(command);
        return installed(command, args);
      }
      return installed(command, args);
    });
    await openAlpha(user);
    const retry = await screen.findAllByRole("button", { name: "Retry Teams and Missions" });
    await user.click(retry[0]);

    // The failure this control renders for is cleared, so the control is gone and a second click
    // cannot start a second live request. The panels say what is true: the read is running.
    await vi.waitFor(() =>
      expect(
        screen.queryAllByRole("button", { name: "Retry Teams and Missions" }),
        "B12.PENDING.NO_DUPLICATE_RETRY",
      ).toHaveLength(0),
    );
    expect(screen.queryByText("Loading Teams"), "B12.PENDING.TRUTHFUL_FEEDBACK").not.toBeNull();
    expect(calls.filter((c) => c === "teams").length, "B12.PENDING.ONE_LIVE_ATTEMPT").toBe(2);

    await act(async () => {
      release([]);
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(
        screen.queryByText("No Teams have been formed for this Project."),
        "B12.PENDING.HELD_READ_RESOLVES",
      ).not.toBeNull(),
    );
  });

  it("shows the failure again when the retry rejects too", async () => {
    const user = userEvent.setup();
    const { calls } = installB12({ leg: "teams", times: 2 });
    await openAlpha(user);
    const retry = await screen.findAllByRole("button", { name: "Retry Teams and Missions" });
    await user.click(retry[0]);
    await vi.waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: "Retry Teams and Missions" }).length,
        "B12.RETRY.REPEATED_REJECTION_STAYS_FAILED",
      ).toBe(2),
    );
    expect(
      calls.map((call) => call.command),
      "B12.RETRY.REPEATED_REJECTION_STAYS_FAILED",
    ).toEqual(["teams", "missions", "teams", "missions"]);
    expect(screen.queryByText("Loading Teams"), "B12.RETRY.REPEATED_REJECTION_STAYS_FAILED").toBeNull();
  });

  it("writes nothing: a failure and a retry run no Command", async () => {
    const user = userEvent.setup();
    installN16ProjectAdapter();
    const installed = invokeMock.getMockImplementation()!;
    const seen: string[] = [];
    let attempt = 0;
    invokeMock.mockImplementation((command, args) => {
      seen.push(command as string);
      if (command === "teams") {
        attempt += 1;
        if (attempt === 1) return Promise.reject(new Error("the local request failed"));
      }
      return installed(command, args);
    });
    await openAlpha(user);
    const retry = await screen.findAllByRole("button", { name: "Retry Teams and Missions" });
    // Everything the retry itself asks for, from the click onward -- an exact window, not a regex
    // over the whole session.
    const mark = seen.length;
    await user.click(retry[0]);
    await vi.waitFor(() =>
      expect(screen.queryAllByRole("button", { name: "Retry Teams and Missions" }))
        .toHaveLength(0),
    );
    // `record_operator_activity` is the shell's ambient activity ping, issued for any operator
    // input and named exactly so it cannot stand in for a Project write. Everything else the retry
    // caused must be the two reads themselves.
    const caused = seen.slice(mark).filter((c) => c !== "record_operator_activity");
    expect(caused, "B12.RETRY.NO_WRITE_COMMAND").toEqual(["teams", "missions"]);
  });

  it("loads the B12 stale-case Team payload visibly, so the stale bars mean something", async () => {
    const user = userEvent.setup();
    installN16ProjectAdapter();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "teams") return Promise.resolve([b12Team(N15_A, "Live Alpha Team")]);
      if (command === "missions") return Promise.resolve([]);
      return installed(command, args);
    });
    await openAlpha(user);
    // Through the real `loadTeams` validation, in an active control. If this payload were invalid
    // the read would reject and the panel would show the failure instead.
    await vi.waitFor(() =>
      expect(screen.queryByText("Live Alpha Team"), "B12.FIXTURE.VALID_TEAM_LOADS").not.toBeNull(),
    );
    expect(screen.queryAllByRole("button", { name: "Retry Teams and Missions" }),
      "B12.FIXTURE.VALID_TEAM_LOADS").toHaveLength(0);
  });

  /** Alpha's bundle held open, Bravo's bundle ALSO held open, so a stale write would be visible
   *  either as data or as a released pending state. Both of Alpha's legs settle; nothing is settled
   *  twice and no leg is left pending in a claimed success. */
  function installB12Stale() {
    let releaseAlphaTeams!: (teams: unknown[]) => void;
    let rejectAlphaTeams!: (cause: unknown) => void;
    let releaseAlphaMissions!: (missions: unknown[]) => void;
    const alphaTeams = new Promise<unknown[]>((resolve, reject) => {
      releaseAlphaTeams = resolve;
      rejectAlphaTeams = reject;
    });
    const alphaMissions = new Promise<unknown[]>((resolve) => {
      releaseAlphaMissions = resolve;
    });
    const bravoTeams = new Promise<unknown[]>(() => {});
    const bravoMissions = new Promise<unknown[]>(() => {});
    installN16ProjectAdapter();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "teams") return projectId === N15_A ? alphaTeams : bravoTeams;
      if (command === "missions") return projectId === N15_A ? alphaMissions : bravoMissions;
      return installed(command, args);
    });
    return { releaseAlphaTeams, rejectAlphaTeams, releaseAlphaMissions };
  }

  async function leaveAlphaForBravo(user: ReturnType<typeof userEvent.setup>) {
    await openAlpha(user);
    expect(screen.queryByText("Loading Teams"), "B12.STALE.ALPHA_STILL_RUNNING").not.toBeNull();
    await user.click(screen.getByRole("button", { name: "All Projects" }));
    await user.click(await screen.findByRole("button", { name: /Bravo Project/i }));
    await screen.findByRole("heading", { name: "Bravo Project" });
    // Bravo's own bundle is deliberately still running: a stale write would show up either as
    // Alpha's data or as this pending state being released.
    expect(screen.queryByText("Loading Teams"), "B12.STALE.BRAVO_STILL_PENDING").not.toBeNull();
  }

  it("a deferred SUCCESS from the previous Project overwrites neither data nor pending state", async () => {
    const user = userEvent.setup();
    const { releaseAlphaTeams, releaseAlphaMissions } = installB12Stale();
    await leaveAlphaForBravo(user);

    await act(async () => {
      releaseAlphaTeams([b12Team(N15_A, "Stale Alpha Team")]);
      releaseAlphaMissions([]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText("Stale Alpha Team"),
      "B12.STALE.SUCCESS_DOES_NOT_OVERWRITE_DATA").toBeNull();
    expect(screen.queryByText("Loading Teams"),
      "B12.STALE.SUCCESS_DOES_NOT_RELEASE_PENDING").not.toBeNull();
    expect(screen.queryByText("No Teams have been formed for this Project."),
      "B12.STALE.SUCCESS_DOES_NOT_RELEASE_PENDING").toBeNull();
    expect(screen.queryAllByRole("button", { name: "Retry Teams and Missions" }),
      "B12.STALE.SUCCESS_IS_NOT_A_FAILURE").toHaveLength(0);
  });

  it("a deferred ERROR from the previous Project overwrites neither data nor pending state", async () => {
    const user = userEvent.setup();
    const { rejectAlphaTeams } = installB12Stale();
    await leaveAlphaForBravo(user);

    await act(async () => {
      rejectAlphaTeams(new Error("the local request failed"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryAllByRole("button", { name: "Retry Teams and Missions" }),
      "B12.STALE.ERROR_DOES_NOT_PLANT_A_FAILURE").toHaveLength(0);
    expect(screen.queryByText("Loading Teams"),
      "B12.STALE.ERROR_DOES_NOT_RELEASE_PENDING").not.toBeNull();
  });

  it("a read still running when the Project is closed exposes nothing afterwards", async () => {
    const user = userEvent.setup();
    let releaseTeams!: (teams: unknown[]) => void;
    let releaseMissions!: (missions: unknown[]) => void;
    const heldTeams = new Promise<unknown[]>((resolve) => {
      releaseTeams = resolve;
    });
    const heldMissions = new Promise<unknown[]>((resolve) => {
      releaseMissions = resolve;
    });
    installN16ProjectAdapter();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "teams") return heldTeams;
      if (command === "missions") return heldMissions;
      return installed(command, args);
    });
    await openAlpha(user);
    await user.click(screen.getByRole("button", { name: "All Projects" }));
    await vi.waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Alpha Project" }),
        "B12.EXIT.RECORD_CLOSED").toBeNull(),
    );
    // A VALID payload: if it were rejected by validation this would prove nothing about a success.
    await act(async () => {
      releaseTeams([b12Team(N15_A, "Protected Team Name")]);
      releaseMissions([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText("Protected Team Name"),
      "B12.EXIT.LATE_READ_EXPOSES_NOTHING").toBeNull();
  });

  it("a read still running when the window is concealed exposes nothing while hidden", async () => {
    const user = userEvent.setup();
    let releaseTeams!: (teams: unknown[]) => void;
    let releaseMissions!: (missions: unknown[]) => void;
    const heldTeams = new Promise<unknown[]>((resolve) => {
      releaseTeams = resolve;
    });
    const heldMissions = new Promise<unknown[]>((resolve) => {
      releaseMissions = resolve;
    });
    installN16ProjectAdapter();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "teams") return heldTeams;
      if (command === "missions") return heldMissions;
      return installed(command, args);
    });
    await openAlpha(user);
    // The shell's existing conceal-on-blur path. No session product logic is changed here.
    fireEvent.blur(window);
    expect(screen.getByRole("heading", { name: "Beacon is concealed" }),
      "B12.HIDE.CONCEALED").toBeVisible();
    await act(async () => {
      releaseTeams([b12Team(N15_A, "Concealed Team Name")]);
      releaseMissions([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText("Concealed Team Name"),
      "B12.HIDE.LATE_READ_EXPOSES_NOTHING").toBeNull();
    expect(screen.queryByRole("heading", { name: "Alpha Project" }),
      "B12.HIDE.PROTECTED_CONTENT_STAYS_HIDDEN").toBeNull();
  });

  it("a healthy empty Project is not a failed read", async () => {
    const user = userEvent.setup();
    installB12(null);
    await openAlpha(user);
    await vi.waitFor(() =>
      expect(
        screen.queryByText("No Teams have been formed for this Project."),
        "B12.HEALTHY.EMPTY_IS_NOT_FAILED",
      ).not.toBeNull(),
    );
    expect(
      screen.queryByText("No Missions have been admitted for this Project."),
      "B12.HEALTHY.EMPTY_IS_NOT_FAILED",
    ).not.toBeNull();
    expect(screen.queryAllByRole("button", { name: "Retry Teams and Missions" }),
      "B12.HEALTHY.EMPTY_IS_NOT_FAILED").toHaveLength(0);
    expect(screen.queryAllByRole("alert").map((node) => node.textContent),
      "B12.HEALTHY.EMPTY_IS_NOT_FAILED").not.toContain(B12_FAILURE);
  });

  it("has no automated accessibility violations on the failed read surface", async () => {
    const user = userEvent.setup();
    installB12({ leg: "teams", times: 1 });
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Alpha Project/i }));
    await screen.findAllByRole("button", { name: "Retry Teams and Missions" });
    await act(async () => expectNoWcagViolations(container));
  });


  it("a successful retry clears this read's failure and leaves an unrelated Command error alone", async () => {
    const user = userEvent.setup();
    installN16ProjectAdapter();
    const installed = invokeMock.getMockImplementation()!;
    let teamsAttempt = 0;
    invokeMock.mockImplementation((command, args) => {
      if (command === "teams") {
        teamsAttempt += 1;
        if (teamsAttempt === 1) return Promise.reject(new Error("the local request failed"));
        return Promise.resolve([]);
      }
      if (command === "missions") return Promise.resolve([]);
      // A REAL Command the operator can run from this same lens, refused with a code that projects
      // to its own sentence -- so "the unrelated error survived" cannot be satisfied by the
      // bundle's own message.
      if (command === "preflight_project_checks") {
        return Promise.reject({ code: "preflight_unavailable", message: "unused" });
      }
      return installed(command, args);
    });
    await openAlpha(user);
    await screen.findAllByRole("button", { name: "Retry Teams and Missions" });

    // The small real UI operation: run this Project's Preflight checks, refused by the daemon.
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    const unrelated = /Beacon could not confirm the preflight/;
    await vi.waitFor(() =>
      expect(screen.queryByText(unrelated), "B12.RETRY.UNRELATED_ERROR_SEEDED").not.toBeNull(),
    );

    await user.click(screen.getAllByRole("button", { name: "Retry Teams and Missions" })[0]);
    await vi.waitFor(() =>
      expect(
        screen.queryByText("No Teams have been formed for this Project."),
        "B12.RETRY.SUCCESS_CLEARS_ONLY_THIS_FAILURE",
      ).not.toBeNull(),
    );
    expect(screen.queryAllByRole("button", { name: "Retry Teams and Missions" }),
      "B12.RETRY.SUCCESS_CLEARS_ONLY_THIS_FAILURE").toHaveLength(0);
    // The other error is not this read's to answer, and a successful retry must not fake it away.
    expect(screen.queryByText(unrelated),
      "B12.RETRY.UNRELATED_ERROR_PRESERVED").not.toBeNull();
  });


  // -------------------------------------------------------------------------------------------
  // C3: the read-only Mission completion view
  // -------------------------------------------------------------------------------------------
  //
  // MOCKED CONTRACT. `get_mission_completion` has no real owner until Opus's backend candidate
  // integrates, so green here proves RENDERING against the agreed DTO and nothing end to end.

  const C3_PROJECT = "44444444-4444-4444-8444-4444444c3000";
  const C3_MISSION = "88888888-8888-4888-8888-8888888c3000";
  const C3_OUTCOME = "Ship the completion view";

  function c3Completion(overrides: Record<string, unknown> = {}) {
    return {
      missionId: C3_MISSION,
      completionId: "11111111-2222-4333-8444-555555555555",
      actor: "operator",
      accountableResidentId: "66666666-6666-4666-8666-666666666666",
      accountableResidentConfigurationId: "77777777-7777-4777-8777-777777777777",
      disposition: "concluded",
      conditionResults: [
        { ordinal: 0, outcome: "met", supportCount: 2, note: null },
        { ordinal: 1, outcome: "not_met", supportCount: 0, note: "the check never ran green" },
        { ordinal: 2, outcome: "not_assessed", supportCount: 0, note: null },
        { ordinal: 3, outcome: "assessment_inconclusive", supportCount: 1, note: null },
      ],
      deliveredArtifactCount: 3,
      unfinishedWorkCount: 1,
      ...overrides,
    };
  }

  function installC3(completion: (args: unknown) => Promise<unknown>, missionId = C3_MISSION) {
    const project = {
      id: C3_PROJECT,
      workspaceId: acceptedOrganization.workspaceId,
      name: "Completion Project",
      charter: {
        revision: 1,
        purpose: "Prove the completion view.",
        desiredOutcomes: ["Show what was recorded"],
        constraints: [],
        prohibitions: [],
        autonomyProfile: "supervised",
        budgetBoundary: "no_spend",
        externalEffects: "prohibited",
        authoredAtMs: 123,
      },
      createdAtMs: 120,
    } as const;
    const summary = {
      id: project.id,
      name: project.name,
      charterRevision: 1,
      autonomyProfile: "supervised",
      createdAtMs: 120,
    };
    const mission = {
      id: missionId,
      workspaceId: project.workspaceId,
      projectId: project.id,
      charterRevision: 1,
      teamId: "55555555-5555-4555-8555-555555555555",
      desiredOutcome: C3_OUTCOME,
      successConditions: ["Gates pass", "A reviewer signs", "The view renders", "Docs updated"],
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
    mockInitialState("unlocked");
    const base = invokeMock.getMockImplementation()!;
    const asked: unknown[] = [];
    invokeMock.mockImplementation((command, args) => {
      if (command === "projects") return Promise.resolve([summary]);
      if (command === "project") return Promise.resolve(project);
      if (command === "project_charter_history") return Promise.resolve([project.charter]);
      if (command === "project_policy") return Promise.resolve(null);
      if (command === "project_policy_history") return Promise.resolve([]);
      if (command === "current_project_repository") return Promise.resolve(null);
      if (command === "project_repository_history") return Promise.resolve([]);
      if (command === "teams") return Promise.resolve([]);
      if (command === "missions") return Promise.resolve([mission]);
      if (command === "mission_publications") return Promise.resolve([]);
      // The Mission card now mounts the impact classification panel too, so this fixture has to
      // answer its read. `publishedPolicy: null` is the quietest truthful answer: the panel shows the
      // Policy prerequisite and renders no form, no alert and no status.
      if (command === "get_mission_classification") {
        return Promise.resolve({
          missionId: (args as { missionId: string }).missionId,
          observedAtEventSeq: "128",
          publishedPolicy: null,
          latest: null,
        });
      }
      if (command === "get_mission_completion") {
        asked.push(args);
        return completion(args);
      }
      return base(command, args);
    });
    return { asked, mission };
  }

  async function openC3Mission(user: ReturnType<typeof userEvent.setup>) {
    render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Completion Project/i }));
    await screen.findByText(C3_OUTCOME);
  }

  it.each([1, 2])("reloads candidate recall after locking during read %i", async (pendingRead) => {
    const user = userEvent.setup();
    installC3(() => Promise.resolve(null));
    const base = invokeMock.getMockImplementation()!;
    let phase: Phase = "unlocked";
    let resolveOld!: (reply: unknown) => void;
    const oldReply = new Promise((resolve) => {
      resolveOld = resolve;
    });
    let lists = 0;
    invokeMock.mockImplementation((command, args, options) => {
      if (command === "session_status") return Promise.resolve(status(phase));
      if (command === "authenticate_password") {
        phase = "unlocked";
        return Promise.resolve(status(phase));
      }
      if (command === "list_mission_outcome_candidates") {
        lists += 1;
        if (lists === pendingRead) return oldReply;
        return Promise.resolve({ candidates: [], nextAfterManifestDigest: null });
      }
      return base(command, args, options);
    });

    await openC3Mission(user);
    if (pendingRead === 2) {
      await user.click(await screen.findByRole("button", { name: "Refresh prepared candidates" }));
    }
    expect(await screen.findByText("Looking up prepared candidates…")).toBeVisible();
    phase = "locked";
    fireEvent.blur(window);
    fireEvent.focus(window);
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Prepared candidates" })).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("Password"), "a long local passphrase");
    await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
    expect(await screen.findByRole("heading", { name: "Briefing" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: /Completion Project/i }));
    expect(await screen.findByText("No candidates were found for this Mission at the last check.")).toBeVisible();
    await act(async () => resolveOld({ candidates: "invalid", nextAfterManifestDigest: null }));
    expect(screen.queryByText("Beacon could not verify the prepared candidates for this Mission."))
      .not.toBeInTheDocument();
    expect(lists).toBe(pendingRead + 1);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("keeps pointer selection in the Mission and conceals a pending preview on window blur", async () => {
    const user = userEvent.setup();
    const candidate = reviewFixture.candidates.primary;
    const { appendixRequest: _request, appendixMode: _mode, ...identity } = candidate;
    installC3(() => Promise.resolve(null), candidate.missionId);
    const base = invokeMock.getMockImplementation()!;
    let phase: Phase = "unlocked";
    let resolvePreview!: (reply: unknown) => void;
    const pending = new Promise((resolve) => { resolvePreview = resolve; });
    invokeMock.mockImplementation((command, args, options) => {
      if (command === "session_status") return Promise.resolve(status(phase));
      if (command === "list_mission_outcome_candidates") {
        return Promise.resolve({ candidates: [candidate], nextAfterManifestDigest: null });
      }
      if (command === "read_outcome_candidate_document") {
        // This shell test stubs document content; the review DTO is the Rust store-backed fixture.
        return Promise.resolve({ ...identity, candidateContentBase64: btoa("x".repeat(candidate.candidateContentBytes)) });
      }
      if (command === "review_preview") {
        return (args as { reviewerId: string | null }).reviewerId === null
          ? Promise.resolve(reviewFixture.discovery.response)
          : pending;
      }
      return base(command, args, options);
    });

    await openC3Mission(user);
    await user.click(await screen.findByRole("button", { name: /Select candidate/ }));
    await user.click(screen.getByRole("button", { name: "View candidate document" }));
    await user.click(await screen.findByRole("button", { name: "Preview independent review" }));
    const reviewer = await screen.findByRole("radio", { name: new RegExp(reviewFixture.selected.request.reviewerId) });
    await user.click(reviewer);
    expect(reviewer).toBeChecked();
    expect(screen.getByText(C3_OUTCOME)).toBeVisible();
    expect(screen.getByText("Checking local review evidence…")).toBeVisible();
    expect(invokeMock).toHaveBeenCalledWith("review_preview", reviewFixture.selected.request);

    fireEvent.blur(window);
    expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
    await act(async () => resolvePreview(reviewFixture.selected.response));
    expect(screen.queryByText(reviewFixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();

    phase = "locked";
    fireEvent.focus(window);
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Independent review preview" })).not.toBeInTheDocument();
    expect(screen.queryByText(reviewFixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
  });

  it("recovers from a failed review preview on retry and drops a pending retry on lock", async () => {
    const user = userEvent.setup();
    const candidate = reviewFixture.candidates.primary;
    const { appendixRequest: _request, appendixMode: _mode, ...identity } = candidate;
    installC3(() => Promise.resolve(null), candidate.missionId);
    const base = invokeMock.getMockImplementation()!;
    let phase: Phase = "unlocked";
    let selectedAttempts = 0;
    let resolveLockedRetry!: (reply: unknown) => void;
    const pendingLockedRetry = new Promise((resolve) => {
      resolveLockedRetry = resolve;
    });
    const commandsAfterOpen: string[] = [];
    let trackingPreview = false;
    invokeMock.mockImplementation((command, args, options) => {
      if (trackingPreview) commandsAfterOpen.push(command);
      if (command === "session_status") return Promise.resolve(status(phase));
      if (command === "list_mission_outcome_candidates") {
        return Promise.resolve({ candidates: [candidate], nextAfterManifestDigest: null });
      }
      if (command === "read_outcome_candidate_document") {
        return Promise.resolve({
          ...identity,
          candidateContentBase64: btoa("x".repeat(candidate.candidateContentBytes)),
        });
      }
      if (command === "review_preview") {
        if ((args as { reviewerId: string | null }).reviewerId === null) {
          return Promise.resolve(reviewFixture.discovery.response);
        }
        selectedAttempts += 1;
        if (selectedAttempts === 1) {
          return Promise.reject({
            code: "local_request_failed",
            message: "Beacon could not complete that local request.",
          });
        }
        if (selectedAttempts === 2) {
          return Promise.resolve(reviewFixture.selected.response);
        }
        if (selectedAttempts === 3) {
          return Promise.reject({
            code: "review_evidence_unavailable",
            message: "Beacon could not verify the local evidence for this preview.",
          });
        }
        return pendingLockedRetry;
      }
      return base(command, args, options);
    });

    await openC3Mission(user);
    await user.click(await screen.findByRole("button", { name: /Select candidate/ }));
    await user.click(screen.getByRole("button", { name: "View candidate document" }));
    trackingPreview = true;
    await user.click(await screen.findByRole("button", { name: "Preview independent review" }));
    const reviewer = await screen.findByRole("radio", {
      name: new RegExp(reviewFixture.selected.request.reviewerId),
    });
    await user.click(reviewer);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Beacon could not complete that local request.",
    );
    expect(reviewer).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Retry review preview" }));
    expect(await screen.findByText(reviewFixture.selected.response.evidenceDigest.value)).toBeVisible();

    // Clear and reselect to reach a second failure + pending retry, then verify genuine lock drops it.
    await user.click(screen.getByRole("radio", { name: "No reviewer selected" }));
    await user.click(reviewer);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Beacon could not verify the local evidence for this preview.",
    );
    await user.click(screen.getByRole("button", { name: "Retry review preview" }));
    expect(screen.getByText("Checking local review evidence…")).toBeVisible();

    phase = "locked";
    fireEvent.blur(window);
    expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
    await act(async () => resolveLockedRetry(reviewFixture.selected.response));
    fireEvent.focus(window);
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Independent review preview" })).not.toBeInTheDocument();
    expect(screen.queryByText(reviewFixture.selected.response.evidenceDigest.value)).not.toBeInTheDocument();
    expect(commandsAfterOpen.filter((command) => command === "review_preview")).toHaveLength(5);
    expect(
      commandsAfterOpen.every((command) =>
        command === "review_preview" ||
        command === "session_status" ||
        command === "platform_session_monitor_status" ||
        command === "record_operator_activity",
      ),
    ).toBe(true);
  });

  it("shows a recorded Mission completion with every condition outcome distinct", async () => {
    const user = userEvent.setup();
    const { asked } = installC3(() => Promise.resolve(c3Completion()));
    await openC3Mission(user);

    expect(await screen.findByText("Concluded"), "C3.UI.RECORDED_SHOWS_EACH_OUTCOME").toBeVisible();
    for (const label of ["Met", "Not met", "Not assessed", "Assessment inconclusive"]) {
      expect(screen.queryByText(label), `C3.UI.RECORDED_SHOWS_EACH_OUTCOME: ${label}`).not.toBeNull();
    }
    expect(asked, "C3.UI.EXACT_MISSION_ARGUMENT").toEqual([{ missionId: C3_MISSION }]);
  });


  it("says no completion is recorded when the owner answers with a real absence", async () => {
    const user = userEvent.setup();
    installC3(() => Promise.resolve(null));
    await openC3Mission(user);
    expect(
      await screen.findByText("No completion recorded for this Mission."),
      "C3.UI.NO_RECORD_IS_NOT_FAILURE",
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry Mission completion" }),
      "C3.UI.NO_RECORD_IS_NOT_FAILURE").toBeNull();
    expect(screen.queryByText("Concluded"), "C3.UI.NO_RECORD_IS_NOT_FAILURE").toBeNull();
  });

  it("offers Retry when the completion read fails, and never shows an empty completion", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const { asked } = installC3(() => {
      attempt += 1;
      return attempt === 1
        ? Promise.reject(new Error("the local request failed"))
        : Promise.resolve(c3Completion());
    });
    await openC3Mission(user);
    const retry = await screen.findByRole("button", { name: "Retry Mission completion" });
    expect(screen.queryByText("No completion recorded for this Mission."),
      "C3.UI.UNAVAILABLE_OFFERS_RETRY").toBeNull();
    expect(screen.queryByText("Loading the Mission completion"),
      "C3.UI.UNAVAILABLE_OFFERS_RETRY").toBeNull();

    retry.focus();
    expect(retry, "C3.UI.ACCESSIBLE_AND_KEYBOARD").toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Concluded"), "C3.UI.RETRY_REREADS_THE_SAME_MISSION").toBeVisible();
    expect(asked, "C3.UI.RETRY_REREADS_THE_SAME_MISSION").toEqual([
      { missionId: C3_MISSION },
      { missionId: C3_MISSION },
    ]);
    await act(async () => expectNoWcagViolations(document.body));
  });

  it("refuses a payload about a different Mission instead of rendering it", async () => {
    const user = userEvent.setup();
    installC3(() =>
      Promise.resolve(c3Completion({ missionId: "99999999-9999-4999-8999-999999999999" })),
    );
    await openC3Mission(user);
    expect(
      await screen.findByRole("button", { name: "Retry Mission completion" }),
      "C3.UI.WRONG_MISSION_IS_REFUSED",
    ).toBeVisible();
    expect(screen.queryByText("Concluded"), "C3.UI.WRONG_MISSION_IS_REFUSED").toBeNull();
    expect(screen.queryByText("No completion recorded for this Mission."),
      "C3.UI.WRONG_MISSION_IS_REFUSED").toBeNull();
  });

  it("refuses a completion whose condition ordinal this Mission does not declare", async () => {
    const user = userEvent.setup();
    installC3(() =>
      Promise.resolve(
        c3Completion({
          conditionResults: [{ ordinal: 9, outcome: "met", supportCount: 0, note: null }],
        }),
      ),
    );
    await openC3Mission(user);
    expect(
      await screen.findByRole("button", { name: "Retry Mission completion" }),
      "C3.UI.UNPAIRABLE_ORDINAL_IS_REFUSED",
    ).toBeVisible();
    expect(screen.queryByText("Met"), "C3.UI.UNPAIRABLE_ORDINAL_IS_REFUSED").toBeNull();
  });


  /** Two Projects, one Mission each, both completions held open. A stale write shows up either as
   *  the other Mission's data or as this one's pending state being released. The payload released
   *  below is the SAME shape `shows a recorded Mission completion` already proves renders, so its
   *  absence here is the lifetime guard and not an invalid fixture. */
  function installC3TwoProjects() {
    const second = "44444444-4444-4444-8444-4444444c3111";
    const secondMission = "88888888-8888-4888-8888-8888888c3111";
    let releaseFirst!: (value: unknown) => void;
    let rejectFirst!: (cause: unknown) => void;
    const firstCompletion = new Promise<unknown>((resolve, reject) => {
      releaseFirst = resolve;
      rejectFirst = reject;
    });
    const heldSecond = new Promise<unknown>(() => {});
    const base = installC3(() => firstCompletion);
    const installed = invokeMock.getMockImplementation()!;
    const summaries = [
      { id: C3_PROJECT, name: "Completion Project", charterRevision: 1,
        autonomyProfile: "supervised", createdAtMs: 120 },
      { id: second, name: "Second Project", charterRevision: 1,
        autonomyProfile: "supervised", createdAtMs: 121 },
    ];
    invokeMock.mockImplementation((command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      const missionId = (args as { missionId?: string } | undefined)?.missionId;
      if (command === "projects") return Promise.resolve(summaries);
      if (command === "project" && projectId === second) {
        return Promise.resolve({
          id: second, workspaceId: acceptedOrganization.workspaceId, name: "Second Project",
          charter: { revision: 1, purpose: "The other Project.", desiredOutcomes: ["Stay separate"],
            constraints: [], prohibitions: [], autonomyProfile: "supervised",
            budgetBoundary: "no_spend", externalEffects: "prohibited", authoredAtMs: 123 },
          createdAtMs: 121,
        });
      }
      if (command === "missions" && projectId === second) {
        return Promise.resolve([{
          id: secondMission, workspaceId: acceptedOrganization.workspaceId, projectId: second,
          charterRevision: 1, teamId: "55555555-5555-4555-8555-555555555555",
          desiredOutcome: "Hold the second Mission",
          successConditions: ["Stay pending"], constraints: [], prohibitions: [],
          lifecycle: "admitted", admittedBy: "operator", admittedAtMs: 127,
          members: [{ residentId: "66666666-6666-4666-8666-666666666666",
            admissionConfigurationId: "77777777-7777-4777-8777-777777777777" }],
        }]);
      }
      // The Mission card now mounts the impact classification panel too, so this fixture has to
      // answer its read. `publishedPolicy: null` is the quietest truthful answer: the panel shows the
      // Policy prerequisite and renders no form, no alert and no status.
      if (command === "get_mission_classification") {
        return Promise.resolve({
          missionId: (args as { missionId: string }).missionId,
          observedAtEventSeq: "128",
          publishedPolicy: null,
          latest: null,
        });
      }
      if (command === "get_mission_completion") {
        return missionId === C3_MISSION ? firstCompletion : heldSecond;
      }
      return installed(command, args);
    });
    return { releaseFirst, rejectFirst, base };
  }

  async function leaveForTheSecondMission(user: ReturnType<typeof userEvent.setup>) {
    await openC3Mission(user);
    expect(screen.queryByText("Loading the Mission completion"),
      "C3.UI.FIRST_MISSION_STILL_PENDING").not.toBeNull();
    await user.click(screen.getByRole("button", { name: "All Projects" }));
    await user.click(await screen.findByRole("button", { name: /Second Project/i }));
    await screen.findByText("Hold the second Mission");
    expect(screen.queryByText("Loading the Mission completion"),
      "C3.UI.SECOND_MISSION_STILL_PENDING").not.toBeNull();
  }

  // UNMOUNT path. Leaving a Project unmounts this Mission's card, so a late `setState` is a silent
  // no-op and BOTH lifetime mutants survive these two bars -- measured, not assumed. The guard
  // itself is witnessed in `MissionCompletion.test.tsx`, where the component stays mounted across a
  // Mission change. These two remain because the unmount path is worth holding too.
  it("a stale completion success after leaving the Project replaces nothing", async () => {
    const user = userEvent.setup();
    const { releaseFirst } = installC3TwoProjects();
    await leaveForTheSecondMission(user);

    await act(async () => {
      releaseFirst(c3Completion());
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText("Concluded"), "C3.UI.STALE_SUCCESS_DOES_NOT_REPLACE").toBeNull();
    expect(screen.queryByText("Loading the Mission completion"),
      "C3.UI.STALE_SUCCESS_DOES_NOT_RELEASE_PENDING").not.toBeNull();
    expect(screen.queryByText("No completion recorded for this Mission."),
      "C3.UI.STALE_SUCCESS_DOES_NOT_RELEASE_PENDING").toBeNull();
  });

  it("a stale completion rejection after leaving the Project plants no failure", async () => {
    const user = userEvent.setup();
    const { rejectFirst } = installC3TwoProjects();
    await leaveForTheSecondMission(user);

    await act(async () => {
      rejectFirst(new Error("the local request failed"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "Retry Mission completion" }),
      "C3.UI.STALE_REJECTION_PLANTS_NO_FAILURE").toBeNull();
    expect(screen.queryByText("Loading the Mission completion"),
      "C3.UI.STALE_REJECTION_DOES_NOT_RELEASE_PENDING").not.toBeNull();
  });


  // -------------------------------------------------------------------------------------------
  // C3 fold 1 — Blue's three measured P1s, reconstructed from DC3F-blue-review.md
  // -------------------------------------------------------------------------------------------
  //
  // Blue's original probe files were not yet on disk when these were written, so these are
  // RECONSTRUCTED from the report's stated counterexamples, NOT adopted verbatim.

  it("refuses a completion that omits a declared condition instead of rendering it whole", async () => {
    const user = userEvent.setup();
    // Two of this Mission's four declared conditions are simply absent from the payload.
    installC3(() =>
      Promise.resolve(
        c3Completion({
          conditionResults: [
            { ordinal: 0, outcome: "met", supportCount: 0, note: null },
            { ordinal: 1, outcome: "met", supportCount: 0, note: null },
          ],
        }),
      ),
    );
    await openC3Mission(user);
    expect(
      await screen.findByRole("button", { name: "Retry Mission completion" }),
      "C3.UI.MISSING_CONDITION_IS_UNAVAILABLE",
    ).toBeVisible();
    expect(screen.queryByText("Concluded"), "C3.UI.MISSING_CONDITION_IS_UNAVAILABLE").toBeNull();
  });

  it("gives the completion refusal its own fixed sentence, not the app-wide fallback", async () => {
    const user = userEvent.setup();
    installC3(() => Promise.reject({ code: "mission_completion_unavailable" }));
    await openC3Mission(user);
    expect(
      await screen.findByText("The Mission completion could not be verified."),
      "C3.UI.UNAVAILABLE_HAS_FIXED_COPY",
    ).toBeVisible();
    expect(
      screen.queryByText("Beacon could not complete that local request."),
      "C3.UI.UNAVAILABLE_HAS_FIXED_COPY",
    ).toBeNull();
  });

  it("keeps existing session refusals truthful rather than relabelling them", async () => {
    const user = userEvent.setup();
    installC3(() => Promise.reject({ code: "authentication_failed" }));
    await openC3Mission(user);
    expect(
      await screen.findByText("That credential was not accepted."),
      "C3.UI.EXISTING_REFUSALS_STAY_TRUTHFUL",
    ).toBeVisible();
  });

  it("accepts a note at the owner's 500-scalar bound and refuses 501", async () => {
    const user = userEvent.setup();
    // Astral text: each emoji is ONE Unicode scalar and TWO UTF-16 units, so a JS `.length` bound
    // would drift by a factor of two. `Array.from` is what the owner's scalar count means.
    const at = "\u{1F5FF}".repeat(500);
    const over = "\u{1F5FF}".repeat(501);
    expect(at.length, "C3.UI.NOTE_BOUND_IS_SCALARS_NOT_UTF16").toBe(1_000);
    installC3(() =>
      Promise.resolve(
        c3Completion({
          conditionResults: [
            { ordinal: 0, outcome: "met", supportCount: 0, note: at },
            { ordinal: 1, outcome: "met", supportCount: 0, note: null },
            { ordinal: 2, outcome: "met", supportCount: 0, note: null },
            { ordinal: 3, outcome: "met", supportCount: 0, note: null },
          ],
        }),
      ),
    );
    await openC3Mission(user);
    expect(await screen.findByText("Concluded"), "C3.UI.NOTE_AT_OWNER_BOUND_IS_ACCEPTED").toBeVisible();

    cleanup();
    invokeMock.mockReset();
    const user2 = userEvent.setup();
    installC3(() =>
      Promise.resolve(
        c3Completion({
          conditionResults: [
            { ordinal: 0, outcome: "met", supportCount: 0, note: over },
            { ordinal: 1, outcome: "met", supportCount: 0, note: null },
            { ordinal: 2, outcome: "met", supportCount: 0, note: null },
            { ordinal: 3, outcome: "met", supportCount: 0, note: null },
          ],
        }),
      ),
    );
    await openC3Mission(user2);
    expect(
      await screen.findByRole("button", { name: "Retry Mission completion" }),
      "C3.UI.NOTE_OVER_OWNER_BOUND_IS_REFUSED",
    ).toBeVisible();
  });

  it("refuses counts above the owner's own limits", async () => {
    const user = userEvent.setup();
    installC3(() => Promise.resolve(c3Completion({ deliveredArtifactCount: 33 })));
    await openC3Mission(user);
    expect(
      await screen.findByRole("button", { name: "Retry Mission completion" }),
      "C3.UI.COUNTS_USE_OWNER_LIMITS",
    ).toBeVisible();
  });
});
