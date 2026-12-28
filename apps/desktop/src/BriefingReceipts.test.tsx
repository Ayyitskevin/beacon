import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { expectNoWcagViolations } from "./test/axe";

import { BriefingReceipts } from "./BriefingReceipts";
import type { RecentReceipt, RecentReceiptPage } from "./session";

function receipt(
  runId: string,
  startedAtMs: number,
  outcome: RecentReceipt["outcome"],
  projectName = "Task tracker",
): RecentReceipt {
  return {
    runId,
    projectId: "2b3c4d5e-6f7a-4b8c-9d0e-2f3a4b5c6d7e",
    projectName,
    version: outcome.kind === "check_preflight" ? 1 : 2,
    outcome,
    startedAtMs,
    endedAtMs: startedAtMs + 1,
    recordedAtMs: startedAtMs + 1,
  };
}

function page(overrides: Partial<RecentReceiptPage> = {}): RecentReceiptPage {
  return {
    receipts: [],
    runsInFlightInWindow: 0,
    runsUnconfirmedInWindow: 0,
    runsVerifiedExcludedInWindow: 0,
    runWindowApplied: 50,
    moreRunsExist: false,
    ...overrides,
  };
}

const preflight = (runId: string, at: number, outcome: "verified" | "preflight_failed") =>
  receipt(runId, at, { kind: "check_preflight", outcome });
const execution = (runId: string, at: number, summary: "completed" | "not_admissible") =>
  receipt(runId, at, { kind: "declared_checks", summary });

it("lists Receipts of every kind in the order the daemon sent them", async () => {
  // The panel adds no ordering. The daemon defines it and the adapter refuses a
  // page that is not in it; re-sorting here would put the ordering policy back
  // in the interface, which is what this Query exists to remove.
  const rows = [
    execution("cccccccc-3333-4333-8333-333333333333", 300, "completed"),
    preflight("bbbbbbbb-2222-4222-8222-222222222222", 200, "preflight_failed"),
    preflight("aaaaaaaa-1111-4111-8111-111111111111", 100, "verified"),
  ];
  render(
    <BriefingReceipts
      page={page({ receipts: rows })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  const list = screen.getByRole("list", { name: "Recent Receipts" });
  const items = within(list).getAllByRole("listitem");
  expect(items).toHaveLength(3);
  expect(items[0].textContent).toMatch(/Declared checks/);
  expect(items[1].textContent).toMatch(/Check preflight/);
  expect(items[2].textContent).toMatch(/Check preflight/);
});

it("only a v2 completed Receipt confirms every check ran, and neither version proves success", () => {
  // ADR 0031 allows a v1 completed Receipt to include a check that never started.
  const current = execution("cccccccc-3333-4333-8333-333333333333", 300, "completed");
  const historical = {
    ...execution("bbbbbbbb-2222-4222-8222-222222222222", 200, "completed"),
    version: 1,
  };
  render(
    <BriefingReceipts
      page={page({ receipts: [current, historical] })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  const list = screen.getByRole("list", { name: "Recent Receipts" });
  const [row, legacy] = within(list).getAllByRole("listitem");
  expect(legacy).toHaveTextContent(/recorded as completed/i);
  expect(legacy).toHaveTextContent(/unknown whether every check ran/i);
  expect(legacy.textContent).not.toMatch(/every Declared Check ran|passed|succeeded/i);
  expect(row.textContent).toMatch(/every Declared Check ran/);
  // A word match cannot tell a claim from its denial, and both this row and the
  // standing copy above the list deny one. So: the only occurrence in the row is
  // the denial, and there is exactly one.
  const upgrades = (row.textContent ?? "").match(/passed|succeeded|success/gi) ?? [];
  expect(upgrades).toHaveLength(1);
  expect(row.textContent).toMatch(/this does not say they passed/);
  expect(screen.getByText(/Only individual results tell you whether the checks passed/)).toBeVisible();
  // Preflight never looks for a check's program: it can be admissible while no command can start.
  const standing = screen.getByText(/Only individual results tell you/).textContent;
  expect(standing).toMatch(/does not run them or confirm that they can start/);
  expect(standing).not.toMatch(/whether commands can run|a completed execution means the checks ran/i);
});

it("states every count the reading carries, not a bare 'and more'", async () => {
  // The page knows how many Runs it walked, how many recorded no Receipt, how
  // many are recorded as open, and whether Older Runs exist. A bool where the
  // page has a count throws away what the daemon measured.
  render(
    <BriefingReceipts
      page={page({
        receipts: [preflight("aaaaaaaa-1111-4111-8111-111111111111", 100, "verified")],
        runWindowApplied: 50,
        runsUnconfirmedInWindow: 3,
        runsInFlightInWindow: 46,
        moreRunsExist: true,
      })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  const reading = screen.getByText(/up to 50 recent Runs/);
  expect(reading).toBeVisible();
  expect(reading.textContent).toMatch(/found 1 Receipt/);
  expect(reading.textContent).toMatch(/3 ended without a Receipt/);
  expect(reading.textContent).toMatch(/46 recorded as open/);
  // Runs, not Receipts: whether another RECEIPT exists is not something this
  // reading established, and an older receiptless Run sets the same flag.
  expect(reading.textContent).toMatch(/Older Runs exist/);
  expect(reading.textContent).not.toMatch(/more Receipts/);
});

it("omits the counts it does not have rather than printing zeros", async () => {
  render(
    <BriefingReceipts
      page={page({ receipts: [preflight("aaaaaaaa-1111-4111-8111-111111111111", 100, "verified")] })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  const reading = screen.getByText(/up to 50 recent Runs/);
  expect(reading.textContent).toMatch(/found 1 Receipt for checks and preflights\./);
  expect(reading.textContent).not.toMatch(/ended without a Receipt/);
  expect(reading.textContent).not.toMatch(/recorded as open/);
  expect(reading.textContent).not.toMatch(/verified but not shown/);
  expect(reading.textContent).not.toMatch(/Older Runs exist/);
});

it("discloses verified exclusions without turning an exclusion-only window into an empty Workspace", async () => {
  const { rerender } = render(
    <BriefingReceipts
      page={page({ receipts: [], runsVerifiedExcludedInWindow: 1 })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  expect(screen.getByText("No check Receipts to display.")).toBeVisible();
  expect(screen.queryByText("No Receipts yet.")).toBeNull();
  let reading = screen.getByText(/up to 50 recent Runs/);
  expect(reading.textContent).toContain("1 recent Run is verified but not shown in this view.");
  expect(reading.textContent).not.toMatch(/dispatch|success|succeeded/i);

  rerender(
    <BriefingReceipts
      page={page({ receipts: [], runsVerifiedExcludedInWindow: 2 })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );
  reading = screen.getByText(/up to 50 recent Runs/);
  expect(reading.textContent).toContain("2 recent Runs are verified but not shown in this view.");
});

it("renders mixed check rows, recorded-open, unconfirmed, and verified exclusions without inferring outcomes", async () => {
  const { container } = render(
    <BriefingReceipts
      page={page({
        receipts: [
          execution("cccccccc-3333-4333-8333-333333333333", 300, "completed"),
          preflight("aaaaaaaa-1111-4111-8111-111111111111", 100, "verified"),
        ],
        runsUnconfirmedInWindow: 1,
        runsInFlightInWindow: 1,
        runsVerifiedExcludedInWindow: 2,
      })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  const list = screen.getByRole("list", { name: "Recent Receipts" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  const reading = screen.getByText(/up to 50 recent Runs/);
  expect(reading.textContent).toContain("found 2 Receipts");
  expect(reading.textContent).toContain("1 ended without a Receipt");
  expect(reading.textContent).toContain("1 recorded as open");
  expect(reading.textContent).toContain("2 recent Runs are verified but not shown in this view");
  expect(reading.textContent).not.toMatch(/still running|dispatch|success|succeeded/i);
  await expectNoWcagViolations(container);
});

it("caps displayed receipts at five independently of verified exclusions", async () => {
  const sixReceipts = [
    execution("66666666-6666-4666-8666-666666666666", 600, "completed"),
    execution("55555555-5555-4555-8555-555555555555", 500, "completed"),
    preflight("44444444-4444-4444-8444-444444444444", 400, "verified"),
    preflight("33333333-3333-4333-8333-333333333333", 300, "verified"),
    preflight("22222222-2222-4222-8222-222222222222", 200, "verified"),
    preflight("11111111-1111-4111-8111-111111111111", 100, "verified"),
  ];
  const { container } = render(
    <BriefingReceipts
      page={page({ receipts: sixReceipts, runsVerifiedExcludedInWindow: 1 })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  const list = screen.getByRole("list", { name: "Recent Receipts" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(5);
  expect(
    screen.getByText(/Showing the 5 most recent of 6 in this reading\./),
  ).toBeVisible();
  const reading = screen.getByText(/up to 50 recent Runs/);
  expect(reading.textContent).toContain("found 6 Receipts");
  expect(reading.textContent).toContain("1 recent Run is verified but not shown in this view.");
  await expectNoWcagViolations(container);
});

it("does not call an empty window an empty Workspace", async () => {
  // The honest-absence case: the window found no Receipts, and it saw Runs that
  // recorded none plus older Runs beyond it. "No Receipts yet" would be an
  // absolute claim this reading did not earn.
  render(
    <BriefingReceipts
      page={page({ receipts: [], runsUnconfirmedInWindow: 50, moreRunsExist: true })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  expect(screen.getByText("No check Receipts to display.")).toBeVisible();
  expect(screen.queryByText("No Receipts yet.")).toBeNull();
  const reading = screen.getByText(/up to 50 recent Runs/);
  expect(reading.textContent).toMatch(/found 0 Receipts/);
  expect(reading.textContent).toMatch(/50 ended without a Receipt/);
  expect(reading.textContent).toMatch(/Older Runs exist/);
});

it("earns the absolute empty sentence only when the window saw every Run", async () => {
  render(
    <BriefingReceipts
      page={page()}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
    />,
  );

  expect(screen.getByText("No Receipts yet.")).toBeVisible();
  expect(screen.queryByText("No check Receipts to display.")).toBeNull();
});

it("keeps loading, empty and failed apart, and stays accessible", async () => {
  const user = userEvent.setup();
  const onRefresh = vi.fn();
  const { container, rerender } = render(
    <BriefingReceipts
      page={page({ runsVerifiedExcludedInWindow: 1 })}
      loading
      failure=""
      disabled={false}
      onRefresh={onRefresh}
      onOpenProject={vi.fn()}
    />,
  );
  expect(screen.getByText("Loading Receipts")).toBeVisible();
  expect(screen.queryByText("No Receipts yet.")).toBeNull();
  expect(screen.queryByText(/verified but not shown/)).toBeNull();

  rerender(
    <BriefingReceipts
      page={page({ runsVerifiedExcludedInWindow: 1 })}
      loading={false}
      failure="Beacon could not read recent Run and Receipt state."
      disabled={false}
      onRefresh={onRefresh}
      onOpenProject={vi.fn()}
    />,
  );
  // A read that failed is not a Workspace with no Receipts.
  expect(screen.getByText(/could not be read/)).toBeVisible();
  expect(screen.queryByText("No Receipts yet.")).toBeNull();
  expect(screen.queryByText(/verified but not shown/)).toBeNull();

  rerender(
    <BriefingReceipts
      page={page({ receipts: [preflight("aaaaaaaa-1111-4111-8111-111111111111", 100, "verified")] })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={onRefresh}
      onOpenProject={vi.fn()}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Refresh Receipts" }));
  expect(onRefresh).toHaveBeenCalledTimes(1);

  await expectNoWcagViolations(container);
});

it("keeps Refresh disabled while busy or loading and keyboard-operable otherwise", async () => {
  const user = userEvent.setup();
  const onRefresh = vi.fn();
  const { rerender } = render(
    <BriefingReceipts
      page={page()}
      loading={false}
      failure=""
      disabled
      onRefresh={onRefresh}
      onOpenProject={vi.fn()}
    />,
  );
  expect(screen.getByRole("button", { name: "Refresh Receipts" })).toBeDisabled();

  rerender(
    <BriefingReceipts
      page={page()}
      loading
      failure=""
      disabled={false}
      onRefresh={onRefresh}
      onOpenProject={vi.fn()}
    />,
  );
  expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled();

  rerender(
    <BriefingReceipts
      page={page()}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={onRefresh}
      onOpenProject={vi.fn()}
    />,
  );
  const ready = screen.getByRole("button", { name: "Refresh Receipts" });
  ready.focus();
  expect(ready).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onRefresh).toHaveBeenCalledTimes(1);
});

it("does not take the panel down on an instant it cannot render", async () => {
  // opus's P1-1, from the other side. The adapter is the primary guard and
  // refuses a page carrying one of these, so this value cannot arrive through
  // the Query -- but `toISOString` RAISES on it rather than returning "Invalid
  // Date", and App's try/catch is around the fetch, not the render. An uncaught
  // throw here does not degrade the panel, it removes it, and the failure copy
  // that exists for exactly this case never appears.
  //
  // 9e15 is inside the gap the merged fix `4e1ff8b` named: a safe non-negative
  // integer that is not a representable instant.
  const unrenderable = receipt("aaaaaaaa-1111-4111-8111-111111111111", 9e15, {
    kind: "check_preflight",
    outcome: "verified",
  });

  expect(() =>
    render(
      <BriefingReceipts
        page={page({ receipts: [unrenderable] })}
        loading={false}
        failure=""
        disabled={false}
        onRefresh={vi.fn()}
        onOpenProject={vi.fn()}
      />,
    ),
  ).not.toThrow();

  // And it says so rather than showing a plausible wrong time.
  const list = screen.getByRole("list", { name: "Recent Receipts" });
  expect(within(list).getAllByRole("listitem")[0].textContent).toMatch(/time not renderable/);
});

// ---------------------------------------------------------------------------------------------
// N11: open the Project behind a Receipt
// ---------------------------------------------------------------------------------------------

it("offers a keyboard-operable control per Receipt that names its Project", async () => {
  const user = userEvent.setup();
  const onOpenProject = vi.fn();
  const rows = [execution("cccccccc-3333-4333-8333-333333333333", 300, "completed")];
  render(
    <BriefingReceipts
      page={page({ receipts: rows })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={onOpenProject}
    />,
  );

  const open = screen.getByRole("button", { name: "Open Task tracker Project" });
  // A real control, reached and activated the way a keyboard user reaches it.
  open.focus();
  expect(open, "N11.OPEN.EXACT_PROJECT").toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onOpenProject, "N11.OPEN.EXACT_PROJECT").toHaveBeenCalledTimes(1);
  expect(onOpenProject, "N11.OPEN.EXACT_PROJECT").toHaveBeenCalledWith(rows[0].projectId);
});

it("opens the Project the Receipt holds, not the one its name matches", async () => {
  // Two Receipts whose Projects share a display name and differ only by id. A control that
  // navigated by name would be right half the time and undetectably wrong the other half.
  const user = userEvent.setup();
  const onOpenProject = vi.fn();
  const sameName = "Task tracker";
  const first = { ...execution("aaaaaaaa-1111-4111-8111-111111111111", 100, "completed"), projectId: "11111111-aaaa-4aaa-8aaa-111111111111", projectName: sameName };
  const second = { ...execution("bbbbbbbb-2222-4222-8222-222222222222", 200, "completed"), projectId: "22222222-bbbb-4bbb-8bbb-222222222222", projectName: sameName };
  render(
    <BriefingReceipts
      page={page({ receipts: [second, first] })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={onOpenProject}
    />,
  );

  const list = screen.getByRole("list", { name: "Recent Receipts" });
  const items = within(list).getAllByRole("listitem");
  await user.click(within(items[1]).getByRole("button", { name: `Open ${sameName} Project` }));
  expect(onOpenProject, "N11.OPEN.IDENTITY_NOT_NAME").toHaveBeenCalledWith(first.projectId);
  expect(onOpenProject, "N11.OPEN.IDENTITY_NOT_NAME").not.toHaveBeenCalledWith(second.projectId);
});

it("disables opening a Project while other work is in flight", async () => {
  const onOpenProject = vi.fn();
  render(
    <BriefingReceipts
      page={page({ receipts: [execution("cccccccc-3333-4333-8333-333333333333", 300, "completed")] })}
      loading={false}
      failure=""
      disabled
      onRefresh={vi.fn()}
      onOpenProject={onOpenProject}
    />,
  );
  expect(
    screen.getByRole("button", { name: "Open Task tracker Project" }),
    "N11.OPEN.BUSY_DISABLED",
  ).toBeDisabled();
});

it("does not re-read Receipts when a Project is opened", async () => {
  const user = userEvent.setup();
  const onRefresh = vi.fn();
  const onOpenProject = vi.fn();
  render(
    <BriefingReceipts
      page={page({ receipts: [execution("cccccccc-3333-4333-8333-333333333333", 300, "completed")] })}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={onRefresh}
      onOpenProject={onOpenProject}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Open Task tracker Project" }));
  expect(onRefresh, "N11.OPEN.NO_RECEIPT_RELOAD").not.toHaveBeenCalled();
  expect(onOpenProject, "N11.OPEN.NO_RECEIPT_RELOAD").toHaveBeenCalledTimes(1);
});
