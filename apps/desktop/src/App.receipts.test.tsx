import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { expectNoWcag22Violations, expectNoWcagViolations } from "./test/axe";
import {
  acceptedOrganization,
  recentPage,
  resetDesktopBetweenTests,
} from "./test/desktopFixtures";
import {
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
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Beacon desktop shell", () => {
  resetDesktopBetweenTests();

  function expectRecordedRun(runId: string) {
    const panel = screen.getByRole("region", { name: "Check preflight" });
    expect(within(panel).getByText(/runs no checks and cannot confirm/)).toBeVisible();
    expect(panel).not.toHaveTextContent(/\b(passed|succeeded|success)\b/i);
    expect(within(panel).getByText(new RegExp(`^Run(?: ID)?:? ${runId}$`))).toBeVisible();
  }

  function expectRunAbsent(container: HTMLElement, runId: string) {
    expect(container).not.toHaveTextContent(runId);
    expect(within(container).queryByTitle(runId)).toBeNull();
  }

  it("opens the sixth Receipt's Project by ID after paging through a single reading", async () => {
    const user = userEvent.setup();
    const initialRows = Array.from({ length: 6 }, (_, index) =>
      bcn300RecentRow(
        `0000000${index}-1111-4111-8111-111111111111`, 1_756_000_000_100 - index,
        "verified", index === 5 ? N15_B : N15_A, "Shared name",
      ),
    );
    const { counts } = installBcn300Adapter({ initialRows });
    const { container } = render(<App />);
    await user.click(await screen.findByRole("button", { name: "Older Receipts" }));
    const list = screen.getByRole("list", { name: "Recent Receipts" });
    await user.click(within(list).getByTitle(initialRows[5].runId));
    expect(within(list).getByText(N15_B)).toBeVisible();
    await act(async () => expectNoWcagViolations(container));
    await user.click(within(list).getByRole("button", { name: "Open Shared name Project" }));
    expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
    expect(counts).toEqual({ recentReads: 1, preflightCalls: 0 });
  });

  it("finds a full Run ID on another page and opens its same-name Project without another read", async () => {
    const user = userEvent.setup();
    const initialRows = Array.from({ length: 7 }, (_, index) =>
      bcn300RecentRow(
        `c0ffee00-1111-4111-8111-11111111111${index}`,
        1_756_000_000_100 - index,
        "verified",
        index === 6 ? N15_B : N15_A,
        "Shared name",
      ),
    );
    const { counts } = installBcn300Adapter({ initialRows });
    const { container } = render(<App />);
    await screen.findByRole("button", { name: "Older Receipts" });
    await user.click(screen.getByText("Find Receipt by Run ID"));
    const field = screen.getByRole("searchbox", { name: "Full Run ID" });
    const run = initialRows[6].runId;
    await user.type(field, `${run}{Enter}`);
    const list = within(screen.getByRole("list", { name: "Recent Receipts" }));
    expect(list.getAllByRole("listitem")).toHaveLength(2);
    expect(list.getByTitle(run)).toHaveFocus();
    const row = within(list.getByTitle(run).closest("li")!);
    expect(row.getByText(run)).toBeVisible();
    expect(row.getByText(N15_B)).toBeVisible();
    expect(list.getByText(N15_A)).not.toBeVisible();
    await act(async () => expectNoWcagViolations(container));
    await user.click(row.getByRole("button", { name: "Open Shared name Project" }));
    expect(await screen.findByRole("heading", { name: "Bravo Project" })).toBeVisible();
    expect(counts).toEqual({ recentReads: 1, preflightCalls: 0 });
  });

  it.each([
    { label: "0 to 1", startPopulated: false, newRunId: BCN300_RUN_1, expectedPrefixes: ["Run 11111111"] },
    { label: "1 to 2", startPopulated: true, newRunId: BCN300_RUN_2, expectedPrefixes: ["Run 22222222", "Run 11111111"] },
  ])(
    "suppresses stale Briefing Receipts after preflight ($label) until explicit Refresh",
    async ({ startPopulated, newRunId, expectedPrefixes }) => {
      const user = userEvent.setup();
      const { counts } = installBcn300Adapter({
        initialRows: startPopulated ? [bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100)] : [],
        onPreflight: (_attempt, projectId, rows) => {
          rows.unshift(bcn300RecentRow(newRunId, 1_756_000_000_200, "verified", projectId));
          return Promise.resolve(bcn300Receipt(projectId, newRunId, N15_A_COMMAND));
        },
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      if (startPopulated) {
        const initialList = await screen.findByRole("list", { name: "Recent Receipts" });
        expect(within(initialList).getAllByRole("listitem")).toHaveLength(1);
        expect(screen.getByText(/found 1 Receipt for checks and preflights/)).toBeVisible();
      } else {
        expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      }
      expect(counts.recentReads).toBe(1);

      await openAlphaFromBriefing(user);
      expect(screen.getByText("Check results")).toBeVisible();
      expect(screen.queryByText("Declaration boundary")).toBeNull();
      expect(
        screen.getByText("This binding records which checks to run. It does not report their results."),
      ).toBeVisible();
      expect(screen.queryByText(/Beacon has not opened this repository/i)).toBeNull();
      expect(
        screen.getByText(/runs no checks and cannot confirm that the commands will start/i),
      ).toBeVisible();

      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      expect(await screen.findByText("Execution would be admissible")).toBeVisible();
      expect(screen.getByText(N15_A_COMMAND)).toBeVisible();
      expect(screen.queryByText(/Recorded as Run/)).toBeNull();
      expect(counts.preflightCalls).toBe(1);
      expectRecordedRun(newRunId);

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      await screen.findByRole("heading", { name: "Briefing" });
      expect(screen.queryByText("No Receipts yet.")).toBeNull();
      expect(screen.queryByRole("list", { name: "Recent Receipts" })).toBeNull();
      expect(screen.queryByText(/found (0|1) Receipt/)).toBeNull();
      if (startPopulated) expectRunAbsent(container, BCN300_RUN_1);
      expectRunAbsent(container, newRunId);
      expect(
        screen.getByText("Preflight recorded. Refresh Receipts to update this list."),
      ).toBeVisible();
      expect(counts.recentReads).toBe(1);

      await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
      const list = await screen.findByRole("list", { name: "Recent Receipts" });
      const items = within(list).getAllByRole("listitem");
      expect(items).toHaveLength(expectedPrefixes.length);
      const row = within(items[0]);
      expect(row.getByText(newRunId)).not.toBeVisible();
      await user.click(row.getByTitle(newRunId));
      expect(row.getByText(newRunId)).toBeVisible();
      expect(row.getByText(N15_A)).toBeVisible();
      expectedPrefixes.forEach((prefix, index) => {
        expect(items[index].textContent).toContain(prefix);
        expect(items[index].textContent).toContain("Alpha Project");
      });
      expect(
        screen.queryByText("Preflight recorded. Refresh Receipts to update this list."),
      ).toBeNull();
      expect(counts.recentReads).toBe(2);
      expect(counts.preflightCalls).toBe(1);

      await user.click(within(items[0]).getByRole("button", { name: "Open Alpha Project Project" }));
      expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeVisible();
      expectRunAbsent(container, newRunId);
      expect(counts.recentReads).toBe(2);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it("leaves Briefing's previous reading untouched when visiting Projects without preflighting", async () => {
    const user = userEvent.setup();
    const { counts } = installBcn300Adapter();

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();

    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();
    expect(screen.queryByText(/Refresh Receipts to (update|check)/)).toBeNull();
    expect(counts.recentReads).toBe(1);
    await act(async () => expectNoWcagViolations(container));
  });

  it("treats a validated refusal receipt as a recorded preflight without inventing success", async () => {
    const user = userEvent.setup();
    const { counts } = installBcn300Adapter({
      onPreflight: (_attempt, projectId, rows) => {
        rows.unshift(bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "sandbox_unavailable", projectId));
        return Promise.resolve(bcn300Receipt(projectId, BCN300_RUN_1, N15_A_COMMAND, "sandbox_unavailable"));
      },
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();

    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByText("Refused — no sandbox")).toBeVisible();
    expect(
      screen.getByText("whether the declared check commands can start or pass"),
    ).toBeVisible();
    expect(screen.getByText(N15_A_COMMAND)).toBeVisible();
    expect(screen.queryByText("Execution would be admissible")).toBeNull();
    expect(screen.queryByText(/Recorded as Run/)).toBeNull();
    expectRecordedRun(BCN300_RUN_1);

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    expect(screen.queryByText("No Receipts yet.")).toBeNull();
    expect(
      screen.getByText("Preflight recorded. Refresh Receipts to update this list."),
    ).toBeVisible();
    expect(counts.recentReads).toBe(1);

    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain("Check preflight — Refused — no sandbox");
    expect(items[0].textContent).toContain("Run 11111111");
    expect(counts.recentReads).toBe(2);
    expect(counts.preflightCalls).toBe(1);
    await act(async () => expectNoWcagViolations(container));
  });

  it.each([
    {
      label: "rejected reply",
      kind: "rejected" as const,
      expectedError: "Beacon could not complete that local request.",
    },
    {
      label: "refused command",
      kind: "refused" as const,
      expectedError: "Beacon could not confirm the preflight.",
    },
    {
      label: "malformed reply",
      kind: "malformed" as const,
      expectedError: "Beacon could not complete that local request.",
    },
  ])(
    "clears prior preflight success on the same Project when a repeat preflight gets a $label",
    async ({ kind, expectedError }) => {
      const user = userEvent.setup();
      const { counts } = installBcn300Adapter({
        onPreflight: (attempt) => {
          if (attempt === 1) return Promise.resolve(n15Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
          if (kind === "rejected") return Promise.reject(new Error("transport reply lost"));
          if (kind === "refused") return Promise.reject({ code: "preflight_unavailable", message: "unused" });
          return Promise.resolve({ invalid: true });
        },
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      expect(await screen.findByText("Execution would be admissible")).toBeVisible();
      expect(screen.getByText(N15_A_COMMAND)).toBeVisible();
      expect(screen.queryByText(/Recorded as Run/)).toBeNull();

      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(expectedError);
      expectRunAbsent(container, BCN300_RUN_1);
      expect(screen.queryByText("Execution would be admissible")).toBeNull();
      expect(screen.queryByText(N15_A_COMMAND)).toBeNull();
      expect(screen.queryByText(/Recorded as Run/)).toBeNull();

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      expect(
        screen.getByText("Preflight status unknown. Refresh Receipts to check."),
      ).toBeVisible();
      expect(screen.queryByText("No Receipts yet.")).toBeNull();
      expect(counts.recentReads).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it("clears the previous Project preflight result as soon as a repeat command starts", async () => {
    const user = userEvent.setup();
    let releaseSecond!: (value: ReturnType<typeof n15Receipt>) => void;
    const heldSecond = new Promise<ReturnType<typeof n15Receipt>>((resolve) => {
      releaseSecond = resolve;
    });
    installBcn300Adapter({
      onPreflight: (attempt) =>
        attempt === 1
          ? Promise.resolve(n15Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND))
          : heldSecond,
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByText("Execution would be admissible")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByRole("button", { name: "Preflighting…" })).toBeDisabled();
    expectRunAbsent(container, BCN300_RUN_1);
    expect(screen.queryByText("Execution would be admissible")).toBeNull();
    expect(screen.queryByText(N15_A_COMMAND)).toBeNull();

    await act(async () => {
      releaseSecond(n15Receipt(N15_A, BCN300_RUN_2, N15_A_COMMAND));
      await heldSecond;
    });
    expect(await screen.findByText("Execution would be admissible")).toBeVisible();
    expect(screen.getByText(/This is not a passing check\./)).toBeVisible();
    expectRunAbsent(container, BCN300_RUN_1);
    expectRecordedRun(BCN300_RUN_2);
    await act(async () => expectNoWcagViolations(container));
  });

  it("keeps only the repeat Run ID when its confirmed preflight reports a different repository revision", async () => {
    const user = userEvent.setup();
    const { counts } = installBcn300Adapter({
      onPreflight: (attempt, projectId) =>
        attempt === 1
          ? undefined
          : Promise.resolve(bcn300Receipt(projectId, BCN300_RUN_2, N15_A_COMMAND, "verified", 2)),
    });
    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByText("Execution would be admissible")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    expect(await screen.findByText(/Preflight recorded for a different revision/)).toBeVisible();
    expectRunAbsent(container, BCN300_RUN_1);
    expectRecordedRun(BCN300_RUN_2);
    const panel = screen.getByRole("region", { name: "Check preflight" });
    expect(within(panel).getByRole("status")).toHaveTextContent(BCN300_RUN_2);
    expect(panel).not.toHaveTextContent("Execution would be admissible");
    expect(panel).not.toHaveTextContent(N15_A_COMMAND);
    expect(panel).not.toHaveTextContent(/repository revision [12]\b/i);
    expect(counts).toEqual({ recentReads: 1, preflightCalls: 2 });
    await act(async () => expectNoWcagViolations(container));
  });

  it.each([
    { label: "lost reply after recording", mode: "lost" as const, initial: "empty", startPopulated: false },
    { label: "lost reply after recording", mode: "lost" as const, initial: "populated", startPopulated: true },
    { label: "invalid reply with no record", mode: "invalid" as const, initial: "empty", startPopulated: false },
    { label: "invalid reply with no record", mode: "invalid" as const, initial: "populated", startPopulated: true },
  ])(
    "handles $label neutrally when Briefing starts $initial",
    async ({ mode, startPopulated }) => {
      const user = userEvent.setup();
      const { counts } = installBcn300Adapter({
        initialRows: startPopulated ? [bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100)] : [],
        onPreflight: (_attempt, projectId, rows) => {
          if (mode === "lost") {
            rows.unshift(bcn300RecentRow(BCN300_RUN_2, 1_756_000_000_200, "verified", projectId));
            return Promise.reject(new Error("transport reply lost"));
          }
          return Promise.resolve({ invalid: true });
        },
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      if (startPopulated) {
        expect(await screen.findByRole("list", { name: "Recent Receipts" })).toBeVisible();
      } else {
        expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      }
      expect(counts.recentReads).toBe(1);

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Beacon could not complete that local request.",
      );
      expect(screen.queryByText(/Recorded as Run/)).toBeNull();

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      expect(screen.queryByText("No Receipts yet.")).toBeNull();
      expect(screen.queryByRole("list", { name: "Recent Receipts" })).toBeNull();
      expect(screen.queryByText(/up to 50 recent Runs/)).toBeNull();
      expect(
        screen.getByText("Preflight status unknown. Refresh Receipts to check."),
      ).toBeVisible();
      expect(counts.recentReads).toBe(1);

      await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
      if (mode === "lost") {
        const list = await screen.findByRole("list", { name: "Recent Receipts" });
        const items = within(list).getAllByRole("listitem");
        expect(items).toHaveLength(startPopulated ? 2 : 1);
        expect(items[0].textContent).toContain("Run 22222222");
      } else if (startPopulated) {
        const list = await screen.findByRole("list", { name: "Recent Receipts" });
        const items = within(list).getAllByRole("listitem");
        expect(items).toHaveLength(1);
        expect(items[0].textContent).toContain("Run 11111111");
      } else {
        expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      }
      expect(counts.recentReads).toBe(2);
      expect(counts.preflightCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it("offers a read-only retry when Refresh fails after preflight and never repeats preflight", async () => {
    const user = userEvent.setup();
    const { counts } = installBcn300Adapter({
      onRecentReceipts: (attempt) =>
        attempt === 2
          ? Promise.reject({ code: "preflight_unavailable", message: "unused" })
          : undefined,
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();

    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    await screen.findByText("Execution would be admissible");

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    expect(
      await screen.findByText(/Beacon could not read recent Run and Receipt state\./),
    ).toBeVisible();
    expectRunAbsent(container, BCN300_RUN_1);
    expect(screen.queryByText("No Receipts yet.")).toBeNull();
    expect(counts.recentReads).toBe(2);

    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    expect(
      await screen.findByText(/Beacon could not read recent Run and Receipt state\./),
    ).toBeVisible();
    expect(counts.recentReads).toBe(2);

    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    expect(within(list).getAllByRole("listitem")[0].textContent).toContain("Run 11111111");
    expect(counts.recentReads).toBe(3);
    expect(counts.preflightCalls).toBe(1);
    await act(async () => expectNoWcagViolations(container));
  });

  it.each([
    { settlement: "resolves" as const },
    { settlement: "rejects" as const },
  ])(
    "retires a held old Recent read that $settlement after preflight without clearing notice or stranding loading",
    async ({ settlement }) => {
      const user = userEvent.setup();
      let resolveOldRead!: (value: ReturnType<typeof recentPage>) => void;
      let rejectOldRead!: (reason: unknown) => void;
      const heldOldRead = new Promise<ReturnType<typeof recentPage>>((resolve, reject) => {
        resolveOldRead = resolve;
        rejectOldRead = reject;
      });
      const { counts } = installBcn300Adapter({
        onRecentReceipts: (attempt) => (attempt === 1 ? heldOldRead : undefined),
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("Loading Receipts")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      await screen.findByText("Execution would be admissible");

      await act(async () => {
        if (settlement === "resolves") {
          resolveOldRead(recentPage({ receipts: [] }));
          await heldOldRead;
        } else {
          rejectOldRead({ code: "preflight_unavailable", message: "stale failure" });
          await heldOldRead.catch(() => undefined);
        }
      });

      await user.click(screen.getByRole("button", { name: "Briefing" }));
      expect(
        screen.getByText("Preflight recorded. Refresh Receipts to update this list."),
      ).toBeVisible();
      expect(screen.queryByText("No Receipts yet.")).toBeNull();
      expect(screen.queryByText(/Recent Receipts could not be read/)).toBeNull();
      expect(screen.queryByText("Loading Receipts")).toBeNull();
      expect(screen.getByRole("button", { name: "Refresh Receipts" })).toBeEnabled();
      expect(counts.recentReads).toBe(1);

      await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
      const list = await screen.findByRole("list", { name: "Recent Receipts" });
      expect(within(list).getAllByRole("listitem")[0].textContent).toContain("Run 11111111");
      expect(counts.recentReads).toBe(2);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it("requires another explicit Refresh when a second preflight completes while a Refresh is pending", async () => {
    const user = userEvent.setup();
    let resolvePendingRefresh!: (value: ReturnType<typeof recentPage>) => void;
    const pendingRefresh = new Promise<ReturnType<typeof recentPage>>((resolve) => {
      resolvePendingRefresh = resolve;
    });
    const { counts } = installBcn300Adapter({
      onRecentReceipts: (attempt) => (attempt === 2 ? pendingRefresh : undefined),
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();

    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    await screen.findByText("Execution would be admissible");

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled();
    expect(counts.recentReads).toBe(2);

    await user.click(screen.getByRole("button", { name: "Projects" }));
    await user.click(await screen.findByRole("button", { name: "Preflight checks" }));
    await screen.findByText("Execution would be admissible");

    await act(async () => {
      resolvePendingRefresh(
        recentPage({ receipts: [bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100)] }),
      );
      await pendingRefresh;
    });

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    expect(
      screen.getByText("Preflight recorded. Refresh Receipts to update this list."),
    ).toBeVisible();
    expect(screen.queryByRole("list", { name: "Recent Receipts" })).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh Receipts" })).toBeEnabled();
    expect(counts.recentReads).toBe(2);

    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain("Run 22222222");
    expect(items[1].textContent).toContain("Run 11111111");
    expect(counts.recentReads).toBe(3);
    expect(counts.preflightCalls).toBe(2);
    await act(async () => expectNoWcagViolations(container));
  });

  it.each([
    {
      settlement: "resolves" as const,
      expectedNotice: "Preflight recorded. Refresh Receipts to update this list.",
    },
    {
      settlement: "rejects" as const,
      expectedNotice: "Preflight status unknown. Refresh Receipts to check.",
    },
  ])(
    "keeps Project B's preflight detail intact when Project A's held preflight $settlement late",
    async ({ settlement, expectedNotice }) => {
      const user = userEvent.setup();
      let resolveAlpha!: (value: ReturnType<typeof bcn300Receipt>) => void;
      let rejectAlpha!: (reason: unknown) => void;
      const heldAlpha = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
        resolveAlpha = resolve;
        rejectAlpha = reject;
      });
      const { counts, rows } = installBcn300Adapter({
        onPreflight: (_attempt, projectId) => (projectId === N15_A ? heldAlpha : undefined),
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      await screen.findByRole("button", { name: "Preflighting…" });

      await openProjectByLink(user, N15_B, "Bravo Project");
      await user.click(await screen.findByRole("button", { name: "Preflight checks" }));
      expect(await screen.findByText(N15_B_COMMAND)).toBeVisible();

      await act(async () => {
        if (settlement === "resolves") {
          rows.unshift(bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_300, "verified", N15_A, "Alpha Project"));
          resolveAlpha(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
          await heldAlpha;
        } else {
          rejectAlpha(new Error("late alpha reply lost"));
          await heldAlpha.catch(() => undefined);
        }
      });

      // Late reply from A must never clear or overwrite B's detail.
      expect(screen.getByText("Execution would be admissible")).toBeVisible();
      expect(screen.getByText(N15_B_COMMAND)).toBeVisible();
      expect(screen.queryByText(N15_A_COMMAND)).toBeNull();
      expectRunAbsent(container, BCN300_RUN_1);

      // Workspace-scoped freshness still marks Briefing stale without an implicit read.
      await user.click(screen.getByRole("button", { name: "Briefing" }));
      expect(screen.getByText(expectedNotice)).toBeVisible();
      expect(screen.queryByText("No Receipts yet.")).toBeNull();
      expect(counts.recentReads).toBe(1);

      await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
      const list = await screen.findByRole("list", { name: "Recent Receipts" });
      expect(within(list).getAllByRole("listitem")[0].textContent).toContain(
        settlement === "resolves" ? "Alpha Project" : "Bravo Project",
      );
      expect(counts.recentReads).toBe(2);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it("clears the freshness notice when a fresh bounded reading legitimately omits the preflight Run", async () => {
    const user = userEvent.setup();
    const { counts } = installBcn300Adapter({
      onRecentReceipts: (attempt) =>
        attempt === 2
          ? Promise.resolve(
              recentPage({ receipts: [], runsVerifiedExcludedInWindow: 50, moreRunsExist: true }),
            )
          : undefined,
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();

    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    await screen.findByText("Execution would be admissible");

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    expect(
      screen.getByText("Preflight recorded. Refresh Receipts to update this list."),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
    expect(await screen.findByText("No check Receipts to display.")).toBeVisible();
    expect(screen.queryByText("Preflight recorded. Refresh Receipts to update this list.")).toBeNull();
    expect(screen.queryByText("No Receipts yet.")).toBeNull();
    expect(screen.queryByText(/Run 11111111/)).toBeNull();
    const reading = screen.getByText(/up to 50 recent Runs/);
    expect(reading.textContent).toContain("50 recent Runs are verified but not shown in this view");
    expect(reading.textContent).toContain("Older Runs exist");
    expect(counts.recentReads).toBe(2);
    await act(async () => expectNoWcagViolations(container));
  });

  it.each([
    { label: "pre-lock recorded notice", mode: "settled" as const },
    { label: "pre-lock held resolve while locked", mode: "settled_while_locked_ok" as const },
    { label: "pre-lock held reject while locked", mode: "settled_while_locked_lost" as const },
  ])("resets freshness across lock and unlock ($label)", async ({ mode }) => {
    const user = userEvent.setup();
    let resolvePreLock!: (value: ReturnType<typeof bcn300Receipt>) => void;
    let rejectPreLock!: (reason: unknown) => void;
    const heldPreLock = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
      resolvePreLock = resolve;
      rejectPreLock = reject;
    });
    const { counts, rows } = installBcn300Adapter({
      lockable: true,
      onPreflight: mode === "settled" ? undefined : () => heldPreLock,
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();
    expect(counts.recentReads).toBe(1);

    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    if (mode === "settled") {
      await screen.findByText("Execution would be admissible");
    } else {
      await screen.findByRole("button", { name: "Preflighting…" });
      await openProjectByLink(user, N15_B, "Bravo Project");
    }

    await user.click(screen.getByRole("button", { name: "Briefing" }));
    if (mode === "settled") {
      expect(
        screen.getByText("Preflight recorded. Refresh Receipts to update this list."),
      ).toBeVisible();
    }
    await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeVisible();

    if (mode !== "settled") {
      await act(async () => {
        rows.unshift(bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_A, "Alpha Project"));
        if (mode === "settled_while_locked_lost") {
          rejectPreLock(new Error("pre-lock transport dropped"));
          await heldPreLock.catch(() => undefined);
        } else {
          resolvePreLock(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
          await heldPreLock;
        }
      });
      expect(screen.getByRole("heading", { name: "Welcome back" })).toBeVisible();
      expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
    }

    expectRunAbsent(container, BCN300_RUN_1);
    await user.type(screen.getByLabelText("Password"), "correct horse battery staple");
    await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
    await screen.findByRole("heading", { name: "Briefing" });

    // Ordinary initial read taken after settlement stands with no stale notice or error.
    const list = await screen.findByRole("list", { name: "Recent Receipts" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getAllByRole("listitem")[0].textContent).toContain("Run 11111111");
    expect(screen.queryByText(/Refresh Receipts to (update|check)/)).toBeNull();
    expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
    expect(counts.recentReads).toBe(2);
    await act(async () => expectNoWcagViolations(container));
  });

  it.each(["away-ok", "away-lost", "lock-ok", "lock-lost"] as const)(
    "invalidates same-Workspace Briefing reading when a delayed preflight settles after re-entry (%s)",
    async (mode) => {
      const user = userEvent.setup();
      let resolveHeld!: (value: ReturnType<typeof bcn300Receipt>) => void;
      let rejectHeld!: (reason: Error) => void;
      const heldPreflight = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
        resolveHeld = resolve;
        rejectHeld = reject;
      });
      const { counts, rows, recentReadArgs } = installBcn300Adapter({
        lockable: true,
        onPreflight: () => heldPreflight,
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      await screen.findByRole("button", { name: "Preflighting…" });

      const locked = mode.startsWith("lock");
      if (locked) {
        await openProjectByLink(user, N15_B, "Bravo Project");
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
        await screen.findByRole("heading", { name: "Welcome back" });
        await user.type(screen.getByLabelText("Password"), "correct horse battery staple");
        await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
      } else {
        fireEvent.blur(window);
        expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        fireEvent.focus(window);
      }

      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      expect(recentReadArgs).toEqual([{ window: 50 }, { window: 50 }]);

      await act(async () => {
        rows.unshift(bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_A, "Alpha Project"));
        if (mode.endsWith("lost")) {
          rejectHeld(new Error("simulated missing reply"));
          await heldPreflight.catch(() => undefined);
        } else {
          resolveHeld(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
          await heldPreflight;
        }
      });

      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      const notice = panel.queryAllByRole("status").map((node) => node.textContent).join(" ");
      if (locked) {
        expect(notice).toBe("Receipts may have changed. Refresh Receipts to check.");
        expect(notice).not.toMatch(/preflight/i);
        expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
      } else if (mode === "away-ok") {
        expect(notice).toBe("Preflight recorded. Refresh Receipts to update this list.");
      } else {
        expect(notice).toBe("Preflight status unknown. Refresh Receipts to check.");
        expect(notice).not.toMatch(/preflight recorded/i);
      }
      expect(panel.queryByText("No Receipts yet.")).toBeNull();
      expect(panel.queryByText(/Beacon checked up to/i)).toBeNull();
      expectRunAbsent(container, BCN300_RUN_1);
      expect(screen.queryByText("Execution would be admissible")).toBeNull();
      expect(screen.queryByText(N15_A_COMMAND)).toBeNull();
      expect(counts.recentReads).toBe(2);
      await act(async () => expectNoWcagViolations(container));

      const refresh = panel.getByRole("button", { name: "Refresh Receipts" });
      expect(refresh).not.toHaveFocus();
      let tabSteps = 0;
      while (tabSteps < 40 && document.activeElement !== refresh) {
        await user.tab();
        tabSteps += 1;
      }
      expect(tabSteps).toBeGreaterThan(0);
      expect(refresh).toHaveFocus();
      await user.keyboard("{Enter}");

      expect(await panel.findByTitle(BCN300_RUN_1)).toBeVisible();
      expect(recentReadArgs).toEqual([{ window: 50 }, { window: 50 }, { window: 50 }]);
      expect(counts.preflightCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each(["away-ok", "lock-ok"] as const)(
    "invalidates a still-pending re-entry receipt read when a delayed preflight settles (%s)",
    async (mode) => {
      const user = userEvent.setup();
      let resolveHeld!: (value: ReturnType<typeof bcn300Receipt>) => void;
      const heldPreflight = new Promise<ReturnType<typeof bcn300Receipt>>((resolve) => {
        resolveHeld = resolve;
      });
      let resolveSecondRead!: (value: ReturnType<typeof recentPage>) => void;
      const heldSecondRead = new Promise<ReturnType<typeof recentPage>>((resolve) => {
        resolveSecondRead = resolve;
      });
      const { counts, rows, recentReadArgs } = installBcn300Adapter({
        lockable: true,
        onPreflight: () => heldPreflight,
        onRecentReceipts: (attempt) => (attempt === 2 ? heldSecondRead : undefined),
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      await screen.findByRole("button", { name: "Preflighting…" });

      const locked = mode === "lock-ok";
      if (locked) {
        await openProjectByLink(user, N15_B, "Bravo Project");
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
        await screen.findByRole("heading", { name: "Welcome back" });
        await user.type(screen.getByLabelText("Password"), "correct horse battery staple");
        await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
      } else {
        fireEvent.blur(window);
        fireEvent.focus(window);
      }

      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("Loading Receipts")).toBeVisible();
      expect(counts.recentReads).toBe(2);

      await act(async () => {
        rows.unshift(bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_A, "Alpha Project"));
        resolveHeld(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
        await heldPreflight;
      });

      // Now let the older pending re-entry read resolve empty; it must stay retired.
      await act(async () => {
        resolveSecondRead(recentPage({ receipts: [] }));
        await heldSecondRead;
      });

      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(panel.getByRole("status")).toHaveTextContent(
        locked
          ? "Receipts may have changed. Refresh Receipts to check."
          : "Preflight recorded. Refresh Receipts to update this list.",
      );
      expect(panel.queryByText("Loading Receipts")).toBeNull();
      expect(panel.queryByText("No Receipts yet.")).toBeNull();
      expect(panel.getByRole("button", { name: "Refresh Receipts" })).toBeEnabled();
      expect(counts.recentReads).toBe(2);

      await user.click(panel.getByRole("button", { name: "Refresh Receipts" }));
      expect(await panel.findByTitle(BCN300_RUN_1)).toBeVisible();
      expect(recentReadArgs).toEqual([{ window: 50 }, { window: 50 }, { window: 50 }]);
      expect(counts.preflightCalls).toBe(1);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each(["resolves", "rejects"] as const)(
    "lets an ordinary initial read stand when a delayed preflight settles while still concealed (%s)",
    async (settlement) => {
      const user = userEvent.setup();
      let resolveHeld!: (value: ReturnType<typeof bcn300Receipt>) => void;
      let rejectHeld!: (reason: Error) => void;
      const heldPreflight = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
        resolveHeld = resolve;
        rejectHeld = reject;
      });
      const { counts, rows } = installBcn300Adapter({
        lockable: true,
        onPreflight: () => heldPreflight,
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      await screen.findByRole("button", { name: "Preflighting…" });

      fireEvent.blur(window);
      expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();

      await act(async () => {
        rows.unshift(bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_A, "Alpha Project"));
        if (settlement === "rejects") {
          rejectHeld(new Error("dropped while concealed"));
          await heldPreflight.catch(() => undefined);
        } else {
          resolveHeld(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
          await heldPreflight;
        }
      });

      expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
      expect(screen.queryByText(/Refresh Receipts/i)).toBeNull();
      expect(counts.recentReads).toBe(1);

      fireEvent.focus(window);
      await screen.findByRole("heading", { name: "Briefing" });
      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(await panel.findByTitle(BCN300_RUN_1)).toBeVisible();
      expect(panel.queryByText(/Refresh Receipts to (update|check)/)).toBeNull();
      expect(screen.queryByText("Execution would be admissible")).toBeNull();
      expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
      expect(counts.recentReads).toBe(2);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it.each(["away-ok", "lock-ok", "lock-lost"] as const)(
    "ignores a delayed preflight settlement when re-entry opens a different Workspace (%s)",
    async (mode) => {
      const user = userEvent.setup();
      let currentWorkspaceId: string = acceptedOrganization.workspaceId;
      let resolveHeld!: (value: ReturnType<typeof bcn300Receipt>) => void;
      let rejectHeld!: (reason: Error) => void;
      const heldPreflight = new Promise<ReturnType<typeof bcn300Receipt>>((resolve, reject) => {
        resolveHeld = resolve;
        rejectHeld = reject;
      });
      const { counts } = installBcn300Adapter({
        lockable: true,
        getWorkspaceId: () => currentWorkspaceId,
        onPreflight: () => heldPreflight,
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      await screen.findByRole("button", { name: "Preflighting…" });

      const locked = mode.startsWith("lock");
      if (locked) {
        await openProjectByLink(user, N15_B, "Bravo Project");
        await user.click(screen.getByRole("button", { name: "Briefing" }));
        await user.click(screen.getByRole("button", { name: "Lock Beacon" }));
        await screen.findByRole("heading", { name: "Welcome back" });
        currentWorkspaceId = "99999999-9999-4999-8999-999999999999";
        await user.type(screen.getByLabelText("Password"), "correct horse battery staple");
        await user.click(screen.getByRole("button", { name: "Unlock Beacon" }));
      } else {
        fireEvent.blur(window);
        expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
        currentWorkspaceId = "99999999-9999-4999-8999-999999999999";
        fireEvent.focus(window);
      }

      await screen.findByRole("heading", { name: "Briefing" });
      expect(await screen.findByText("No Receipts yet.")).toBeVisible();
      expect(counts.recentReads).toBe(2);

      await act(async () => {
        if (mode.endsWith("lost")) {
          rejectHeld(new Error("old workspace dropped"));
          await heldPreflight.catch(() => undefined);
        } else {
          resolveHeld(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
          await heldPreflight;
        }
      });

      const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
      expect(panel.getByText("No Receipts yet.")).toBeVisible();
      expect(panel.queryByText(/Refresh Receipts to (update|check)/)).toBeNull();
      expectRunAbsent(container, BCN300_RUN_1);
      expect(screen.queryByText("Execution would be admissible")).toBeNull();
      expect(screen.queryByText("Beacon could not complete that local request.")).toBeNull();
      expect(counts.recentReads).toBe(2);
      await act(async () => expectNoWcagViolations(container));
    },
  );

  it("invalidates Briefing without resurfacing stale Project detail if Alpha is reopened after refocus before settlement", async () => {
    const user = userEvent.setup();
    let resolveHeld!: (value: ReturnType<typeof bcn300Receipt>) => void;
    const heldPreflight = new Promise<ReturnType<typeof bcn300Receipt>>((resolve) => {
      resolveHeld = resolve;
    });
    const { counts, rows } = installBcn300Adapter({
      lockable: true,
      onPreflight: () => heldPreflight,
    });

    const { container } = render(<App />);
    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();

    await openAlphaFromBriefing(user);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    await screen.findByRole("button", { name: "Preflighting…" });

    fireEvent.blur(window);
    expect(screen.getByRole("heading", { name: "Beacon is concealed" })).toBeVisible();
    fireEvent.focus(window);

    await screen.findByRole("heading", { name: "Briefing" });
    expect(await screen.findByText("No Receipts yet.")).toBeVisible();
    expect(counts.recentReads).toBe(2);

    // Reopen Alpha via Beacon link before the pre-blur preflight settles.
    await openProjectByLink(user, N15_A, "Alpha Project");
    await act(async () => {
      rows.unshift(bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100, "verified", N15_A, "Alpha Project"));
      resolveHeld(bcn300Receipt(N15_A, BCN300_RUN_1, N15_A_COMMAND));
      await heldPreflight;
    });

    // Stale pre-blur Project detail must NOT resurface on Alpha.
    expect(screen.queryByText("Execution would be admissible")).toBeNull();
    expect(screen.queryByText(N15_A_COMMAND)).toBeNull();

    // Returning to Briefing must show the stale notice without an implicit read.
    await user.click(screen.getByRole("button", { name: "Briefing" }));
    const panel = within(screen.getByRole("region", { name: "Recent Receipts" }));
    expect(
      panel.getByText("Preflight recorded. Refresh Receipts to update this list."),
    ).toBeVisible();
    expect(panel.queryByText("No Receipts yet.")).toBeNull();
    expect(counts.recentReads).toBe(2);

    await user.click(panel.getByRole("button", { name: "Refresh Receipts" }));
    expect(await panel.findByTitle(BCN300_RUN_1)).toBeVisible();
    expect(counts.recentReads).toBe(3);
    await act(async () => expectNoWcagViolations(container));
  });

  it.each([
    { label: "focused row disappears", focusTarget: "row" as const },
    { label: "surviving control keeps focus", focusTarget: "briefing" as const },
  ])(
    "handles focus on Briefing when a late preflight arrives ($label)",
    async ({ focusTarget }) => {
      const user = userEvent.setup();
      let releaseAlpha!: (value: ReturnType<typeof bcn300Receipt>) => void;
      const heldAlpha = new Promise<ReturnType<typeof bcn300Receipt>>((resolve) => {
        releaseAlpha = resolve;
      });
      installBcn300Adapter({
        initialRows: [bcn300RecentRow(BCN300_RUN_1, 1_756_000_000_100)],
        onPreflight: () => heldAlpha,
      });

      const { container } = render(<App />);
      await screen.findByRole("heading", { name: "Briefing" });
      await screen.findByRole("list", { name: "Recent Receipts" });

      await openAlphaFromBriefing(user);
      await user.click(screen.getByRole("button", { name: "Preflight checks" }));
      await screen.findByRole("button", { name: "Preflighting…" });
      if (focusTarget === "row") {
        await openProjectByLink(user, N15_B, "Bravo Project");
      }

      const briefingButton = screen.getByRole("button", { name: "Briefing" });
      await user.click(briefingButton);
      const target =
        focusTarget === "row"
          ? await screen.findByRole("button", { name: "Open Alpha Project Project" })
          : briefingButton;
      target.focus();
      expect(target).toHaveFocus();

      await act(async () => {
        releaseAlpha(bcn300Receipt(N15_A, BCN300_RUN_2, N15_A_COMMAND));
        await heldAlpha;
      });

      expect(
        screen.getByText("Preflight recorded. Refresh Receipts to update this list."),
      ).not.toHaveFocus();
      if (focusTarget === "row") {
        expect(screen.getByRole("button", { name: "Refresh Receipts" })).toHaveFocus();
        await act(async () => expectNoWcag22Violations(container));
      } else {
        expect(briefingButton).toHaveFocus();
        await act(async () => expectNoWcagViolations(container));
      }
    },
  );
});
