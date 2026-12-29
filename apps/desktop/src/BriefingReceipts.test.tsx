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
    screen.getByText(/Showing Receipts 1–5 of 6 in this reading\./),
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

// ---------------------------------------------------------------------------------------------
// BCN-300: freshness states, stale suppression, and focus behavior
// ---------------------------------------------------------------------------------------------

function renderReceipts(
  props: Partial<Parameters<typeof BriefingReceipts>[0]> = {},
) {
  return (
    <BriefingReceipts
      page={page()}
      loading={false}
      failure=""
      disabled={false}
      onRefresh={vi.fn()}
      onOpenProject={vi.fn()}
      {...props}
    />
  );
}

it.each([
  {
    freshness: "preflight_recorded" as const,
    notice: "Preflight recorded. Refresh Receipts to update this list.",
    forbiddenNotice: null,
  },
  {
    freshness: "preflight_unknown" as const,
    notice: "Preflight status unknown. Refresh Receipts to check.",
    forbiddenNotice: /recorded|refused|no receipts/i,
  },
  {
    freshness: "receipts_may_have_changed" as const,
    notice: "Receipts may have changed. Refresh Receipts to check.",
    forbiddenNotice: /preflight|recorded|refused|no receipts/i,
  },
])(
  "suppresses stale empty and populated readings for $freshness and keeps Refresh keyboard-operable",
  async ({ freshness, notice, forbiddenNotice }) => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    const sixRows = [
      execution("66666666-6666-4666-8666-666666666666", 600, "completed"),
      execution("55555555-5555-4555-8555-555555555555", 500, "completed"),
      preflight("44444444-4444-4444-8444-444444444444", 400, "verified"),
      preflight("33333333-3333-4333-8333-333333333333", 300, "verified"),
      preflight("22222222-2222-4222-8222-222222222222", 200, "verified"),
      preflight("11111111-1111-4111-8111-111111111111", 100, "verified"),
    ];
    const { container, rerender } = render(renderReceipts({ freshness, onRefresh }));

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(notice);
    if (forbiddenNotice) expect(status.textContent).not.toMatch(forbiddenNotice);
    expect(screen.queryByText("No Receipts yet.")).toBeNull();
    expect(screen.queryByText(/up to 50 recent Runs/)).toBeNull();
    await expectNoWcagViolations(container);

    rerender(
      renderReceipts({
        page: page({ receipts: sixRows, runsVerifiedExcludedInWindow: 2, moreRunsExist: true }),
        freshness,
        onRefresh,
      }),
    );

    expect(screen.getByRole("status")).toHaveTextContent(notice);
    expect(screen.queryByRole("list", { name: "Recent Receipts" })).toBeNull();
    expect(screen.queryByText(/Showing Receipt/)).toBeNull();
    expect(screen.queryByText(/up to 50 recent Runs/)).toBeNull();
    expect(screen.queryByText(/verified but not shown/)).toBeNull();

    const refresh = screen.getByRole("button", { name: "Refresh Receipts" });
    expect(refresh).not.toHaveFocus();
    await user.tab();
    expect(refresh).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await expectNoWcagViolations(container);
  },
);

it.each(["Enter", "Space", "Tab", "failure"] as const)(
  "preserves keyboard position while Refresh waits without issuing a second read (%s)",
  async (mode) => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    const panel = (loading: boolean) => (
      <>
        {renderReceipts({
          onRefresh, loading, freshness: "preflight_recorded",
          failure: !loading && mode === "failure" ? "Reading failed." : "",
        })}
        <button type="button">Next control</button>
      </>
    );
    const { rerender, container } = render(panel(false));
    const control = screen.getByRole("button", { name: "Refresh Receipts" });
    await user.tab();
    expect(control).toHaveFocus();
    await user.keyboard(mode === "Space" ? " " : "{Enter}");
    expect(onRefresh).toHaveBeenCalledTimes(1);
    rerender(panel(true));
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBe(control);
    expect(control).toHaveAttribute("aria-disabled", "true");
    // A native disabled button can still appear focused in jsdom. WebKit drops it.
    expect(control).not.toHaveAttribute("disabled");
    expect(control).toHaveFocus();
    await user.keyboard("{Enter} ");
    control.click();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    if (mode === "Tab") await user.tab();
    const expected = mode === "Tab" ? screen.getByRole("button", { name: "Next control" }) : control;
    expect(expected).toHaveFocus();
    rerender(panel(false));
    expect(expected).toHaveFocus();
    expect(control).toBeEnabled();
    expect(control).not.toHaveAttribute("aria-disabled", "true");
    if (mode === "failure") expect(screen.getByText(/Reading failed/)).toBeVisible();
    await expectNoWcagViolations(container);
    if (mode !== "Tab") {
      await user.keyboard("{Enter}");
      expect(onRefresh).toHaveBeenCalledTimes(2);
    }
  },
);

it.each(["keyboard", "tab away", "pointer"] as const)(
  "brings the refreshed control into view only for retained keyboard focus (%s)",
  async (mode) => {
    const user = userEvent.setup();
    const read = vi.fn();
    const populated = page({
      receipts: Array.from({ length: 5 }, (_, i) =>
        preflight(`aaaaaaaa-1111-4111-8111-11111111111${i}`, 500 - i, "verified"),
      ),
    });
    const panel = (loading: boolean, complete = false) => (
      <>
        {renderReceipts({
          onRefresh: read,
          loading,
          page: complete ? populated : null,
          freshness: complete ? "current" : "preflight_recorded",
        })}
        <button type="button">Continue</button>
      </>
    );
    const { rerender } = render(panel(false));
    const control = screen.getByRole("button", { name: "Refresh Receipts" });
    const scroll = vi.fn();
    Object.defineProperty(control, "scrollIntoView", { value: scroll, configurable: true });
    if (mode === "pointer") await user.click(control);
    else {
      await user.tab();
      expect(control).toHaveFocus();
      await user.keyboard("{Enter}");
    }
    rerender(panel(true));
    expect(scroll).not.toHaveBeenCalled();
    if (mode === "tab away") await user.tab();
    rerender(panel(false, true));
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    if (mode === "keyboard") {
      expect(control).toHaveFocus();
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    } else {
      expect(scroll).not.toHaveBeenCalled();
      if (mode === "tab away") expect(screen.getByRole("button", { name: "Continue" })).toHaveFocus();
    }
  },
);

it("keeps loading and failed states distinct even when freshness is stale", () => {
  const { rerender } = render(
    renderReceipts({
      page: page({ receipts: [preflight("aaaaaaaa-1111-4111-8111-111111111111", 100, "verified")] }),
      freshness: "preflight_recorded",
      loading: true,
    }),
  );

  expect(screen.getByText("Loading Receipts")).toBeVisible();
  expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled();
  expect(screen.queryByText("Preflight recorded. Refresh Receipts to update this list.")).toBeNull();

  rerender(
    renderReceipts({
      page: null,
      freshness: "preflight_recorded",
      failure: "Beacon could not read recent Run and Receipt state.",
    }),
  );

  expect(screen.getByText(/Recent Receipts could not be read\./)).toBeVisible();
  expect(screen.getByRole("button", { name: "Refresh Receipts" })).toBeEnabled();
  expect(screen.queryByText("No Receipts yet.")).toBeNull();
  expect(screen.queryByText("Preflight recorded. Refresh Receipts to update this list.")).toBeNull();
});

it.each([
  { label: "focused row disappears", focusTarget: "row" as const, nextFreshness: "preflight_recorded" as const },
  { label: "surviving control outside list", focusTarget: "surviving" as const, nextFreshness: "preflight_unknown" as const },
  { label: "no prior focus", focusTarget: "none" as const, nextFreshness: "preflight_recorded" as const },
])(
  "manages focus predictably on late freshness change ($label)",
  ({ focusTarget, nextFreshness }) => {
    const populated = page({
      receipts: [preflight("aaaaaaaa-1111-4111-8111-111111111111", 100, "verified")],
    });
    const { rerender } = render(
      <div>
        <button type="button">Surviving control</button>
        {renderReceipts({ page: populated, freshness: "current" })}
      </div>,
    );

    const surviving = screen.getByRole("button", { name: "Surviving control" });
    if (focusTarget === "row") {
      const rowButton = screen.getByRole("button", { name: "Open Task tracker Project" });
      rowButton.focus();
      expect(rowButton).toHaveFocus();
    } else if (focusTarget === "surviving") {
      surviving.focus();
      expect(surviving).toHaveFocus();
    } else {
      expect(document.activeElement).toBe(document.body);
    }

    rerender(
      <div>
        <button type="button">Surviving control</button>
        {renderReceipts({ page: populated, freshness: nextFreshness })}
      </div>,
    );

    expect(screen.getByRole("status")).not.toHaveFocus();
    if (focusTarget === "row") {
      expect(screen.getByRole("button", { name: "Refresh Receipts" })).toHaveFocus();
    } else if (focusTarget === "surviving") {
      expect(surviving).toHaveFocus();
    } else {
      expect(document.activeElement).toBe(document.body);
    }
  },
);

// The execution can start before the preflight and end after it. Each row owns
// its clocks. The page has no field linking two neighboring Runs.
const admitted = preflight("28c83674-22c7-43c1-8bd5-86465c46976a", 1_798_549_965_709, "verified");
const attempt: RecentReceipt = {
  ...receipt("b9f9bcbb-c30d-4c87-9186-01dbe59ec5f5", 1_798_549_965_706, {
    kind: "declared_checks",
    summary: "incomplete",
  }),
  endedAtMs: 1_798_549_965_772,
  recordedAtMs: 1_798_549_965_778,
};

it("exposes the selected Receipt's identities and clocks without a new read or navigation", async () => {
  const user = userEvent.setup();
  const onRefresh = vi.fn();
  const onOpenProject = vi.fn();
  const { container } = render(renderReceipts({
    page: page({ receipts: [admitted, attempt] }), onRefresh, onOpenProject,
  }));
  const [first, second] = screen.getAllByRole("listitem");
  expect(first).toHaveTextContent("Check preflight");
  expect(second).toHaveTextContent("at least one check has no established outcome");
  expect(screen.getByText(/most recently started Runs first/i)).toHaveTextContent(/descending Run ID/);
  expect(second).toHaveTextContent(`Started ${new Date(attempt.startedAtMs).toISOString()}`);
  const control = within(second).getByTitle(attempt.runId);
  expect(control).toHaveTextContent("Run b9f9bcbb");
  const field = (name: string) => within(second).getByText(name).nextElementSibling;
  expect(field("Run ID")).not.toBeVisible();
  await user.click(control);
  expect(control).toHaveFocus();
  expect(field("Run ID")).toBeVisible();
  expect(field("Run ID")?.textContent).toBe(attempt.runId);
  expect(field("Project ID")?.textContent).toBe(attempt.projectId);
  expect(field("Receipt version")?.textContent).toBe("2");
  expect(field("Started (UTC)")?.textContent).toBe(new Date(attempt.startedAtMs).toISOString());
  expect(field("Ended (UTC)")?.textContent).toBe(new Date(attempt.endedAtMs).toISOString());
  expect(field("Recorded (UTC)")?.textContent).toBe(new Date(attempt.recordedAtMs).toISOString());
  expect(within(first).getByText(admitted.runId)).not.toBeVisible();
  await expectNoWcagViolations(container);
  await user.click(control);
  expect(field("Run ID")).not.toBeVisible();
  expect(control).toHaveFocus();
  expect(onOpenProject).not.toHaveBeenCalled();
  expect(onRefresh).not.toHaveBeenCalled();
});

it("distinguishes matching prefixes at equal start times even when Projects share a name", async () => {
  const user = userEvent.setup();
  const onOpenProject = vi.fn();
  const other = {
    ...admitted,
    runId: "28c83674-ffff-43c1-8bd5-86465c46976a",
    projectId: "425da294-b0cb-42a1-8b42-49838f4638d1",
  };
  render(renderReceipts({ page: page({ receipts: [other, admitted] }), onOpenProject }));
  const items = screen.getAllByRole("listitem");
  for (const [i, value] of [other, admitted].entries()) {
    const row = within(items[i]);
    const control = row.getByTitle(value.runId);
    expect(control).toHaveTextContent(`Run ${value.runId}`);
    await user.click(control);
    expect(row.getByText(value.projectId)).toBeVisible();
    expect(row.getByText("Receipt version").nextElementSibling).toHaveTextContent("1");
    const open = row.getByRole("button", { name: "Open Task tracker Project" });
    expect(open).toHaveAccessibleDescription(expect.stringContaining(value.runId));
    await user.click(open);
    expect(onOpenProject).toHaveBeenLastCalledWith(value.projectId);
  }
});

it.each([
  { reason: "stale", change: { freshness: "preflight_recorded" as const } },
  { reason: "failed", change: { failure: "Could not read." } },
  { reason: "loading", change: { loading: true } },
  { reason: "removed", change: { page: page({ receipts: [admitted] }) } },
])("retires an expanded row when the reading is $reason", async ({ reason, change }) => {
  const user = userEvent.setup();
  const base = { page: page({ receipts: [admitted, attempt] }) };
  const { rerender } = render(renderReceipts(base));
  const control = screen.getByTitle(attempt.runId);
  await user.click(control);
  rerender(renderReceipts({ ...base, disabled: true }));
  expect(control).toHaveFocus();
  expect(screen.getByText(attempt.runId)).toBeVisible();
  rerender(renderReceipts({ ...base, ...change }));
  expect(screen.queryByText(attempt.runId)).toBeNull();
  if (reason !== "loading") {
    expect(screen.getByRole("button", { name: "Refresh Receipts" })).toHaveFocus();
  }
  rerender(renderReceipts(base));
  expect(screen.getByText(attempt.runId)).not.toBeVisible();
});

it("does not take focus from a surviving control when a neighboring disclosure disappears", async () => {
  const user = userEvent.setup();
  const { rerender } = render(renderReceipts({ page: page({ receipts: [admitted, attempt] }) }));
  await user.click(screen.getByTitle(attempt.runId));
  const other = screen.getByTitle(admitted.runId);
  other.focus();
  rerender(renderReceipts({ page: page({ receipts: [admitted] }) }));
  expect(other).toHaveFocus();
});

it("keeps hidden Receipts distinct from excluded Runs and unknown older outcomes", async () => {
  const six = Array.from({ length: 6 }, (_, i) =>
    preflight(`${6 - i}aaaaaaa-1111-4111-8111-111111111111`, 60 - i, "verified"),
  );
  const { rerender } = render(renderReceipts({ page: page({ receipts: six }) }));
  expect(screen.queryByTitle(six[5].runId)).toBeNull();
  expect(screen.queryByText(six[5].runId)).toBeNull();
  expect(screen.getAllByText("Receipt version")).toHaveLength(5);
  const reading = screen.getByText(/up to 50 recent Runs/);
  expect(reading).not.toHaveTextContent(/unknown|excluded|older/i);
  rerender(renderReceipts({ page: page({
    receipts: six,
    runsVerifiedExcludedInWindow: 1,
    runWindowApplied: 7,
    moreRunsExist: true,
  }) }));
  const counts = screen.getByText(/up to 7 recent Runs/);
  expect(counts).toHaveTextContent(/its outcome is unknown here/i);
  expect(counts).toHaveTextContent(/Older Runs exist. Their outcomes are unknown here/i);
  rerender(renderReceipts({ page: page({ runsVerifiedExcludedInWindow: 2 }) }));
  expect(screen.getByText(/up to 50 recent Runs/)).toHaveTextContent(/their outcomes are unknown here/i);
});

it("uses the full ID when even a hidden Receipt shares the prefix in a different case", () => {
  const six = Array.from({ length: 6 }, (_, i) =>
    preflight(`${6 - i}aaaaaaa-1111-4111-8111-111111111111`, 60 - i, "verified"),
  );
  six[5].runId = "6AAAAAAA-2222-4222-8222-222222222222";
  render(renderReceipts({ page: page({ receipts: six }) }));
  expect(screen.getByTitle(six[0].runId)).toHaveTextContent(`Run ${six[0].runId}`);
  expect(screen.queryByTitle(six[5].runId)).toBeNull();
  expect(screen.getByTitle(six[1].runId)).toHaveTextContent(/^Receipt details · Run 5aaaaaaa$/);
});

function readingWith(count: number) {
  return page({
    receipts: Array.from({ length: count }, (_, index) =>
      preflight(`${String(index).padStart(8, "0")}-3333-4333-8333-333333333333`, 500 - index, "verified"),
    ),
  });
}

it.each([0, 5])("omits Receipt navigation for %i results even when older Runs exist", (count) => {
  const reading = { ...readingWith(count), moreRunsExist: true, runsUnconfirmedInWindow: 50 - count };
  render(renderReceipts({ page: reading }));
  expect(screen.queryByRole("button", { name: /^(Newer|Older) Receipts/ })).toBeNull();
  expect(screen.getByText(/Older Runs exist. Their outcomes are unknown here/)).toBeVisible();
});

it.each([6, 10, 11, 50])("browses exactly %i Receipts by keyboard without another read", async (count) => {
  const user = userEvent.setup();
  const reading = readingWith(count);
  const onRefresh = vi.fn();
  const { container } = render(renderReceipts({ page: reading, onRefresh }));
  const older = screen.getByRole("button", { name: "Older Receipts" });
  const newer = screen.getByRole("button", { name: "Newer Receipts" });
  const range = screen.getByRole("status");
  const visibleRuns = () => screen.getAllByRole("listitem")
    .map((row) => within(row).getByTitle(/./).title);

  expect(newer).toHaveAttribute("aria-disabled", "true");
  await user.click(newer);
  expect(range).toHaveTextContent(`Showing Receipts 1–5 of ${count} in this reading.`);
  older.focus();
  const seen = visibleRuns();
  while (seen.length < count) {
    await user.keyboard("{Enter}");
    expect(older).toHaveFocus();
    const group = visibleRuns();
    expect(group).toEqual(reading.receipts.slice(seen.length, seen.length + 5).map((r) => r.runId));
    seen.push(...group);
  }
  expect(seen).toEqual(reading.receipts.map((r) => r.runId));
  expect(older).toHaveAttribute("aria-disabled", "true");
  await user.keyboard(" ");
  expect(range).toHaveTextContent(count % 5 === 1
    ? `Showing Receipt ${count} of ${count} in this reading.`
    : `Showing Receipts ${count - 4}–${count} of ${count} in this reading.`);
  await expectNoWcagViolations(container);
  await user.tab({ shift: true });
  expect(newer).toHaveFocus();
  for (let remaining = count; remaining > 5; remaining -= 5) {
    await user.keyboard(" ");
    expect(newer).toHaveFocus();
  }
  expect(visibleRuns()).toEqual(seen.slice(0, 5));
  expect(onRefresh).not.toHaveBeenCalled();
});

it("keeps colliding IDs distinct across pages and closes details on return", async () => {
  const user = userEvent.setup();
  const first = "abcdefab-1111-4111-8111-111111111111";
  const last = "ABCDEFAB-2222-4222-8222-222222222222";
  const reading = page({
    receipts: [execution(first, 600, "completed"), ...readingWith(4).receipts, preflight(last, 1, "verified")],
    runsVerifiedExcludedInWindow: 42, runsInFlightInWindow: 1, runsUnconfirmedInWindow: 1,
    moreRunsExist: true,
  });
  render(renderReceipts({ page: reading }));
  const totals = screen.getByText(/found 6 Receipts/);
  const initial = totals.textContent;
  expect(totals).toHaveTextContent(/42 recent Runs are verified/);
  expect(totals).toHaveTextContent(/Older Runs exist. Their outcomes are unknown here/);
  expect(screen.getByTitle(first)).toHaveTextContent(first);
  await user.click(screen.getByTitle(first));
  expect(screen.getByText(first)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Older Receipts" }));
  expect(screen.queryByTitle(first)).toBeNull();
  expect(screen.getByTitle(last)).toHaveTextContent(last);
  expect(screen.getByText(/found 6 Receipts/).textContent).toBe(initial);
  await user.click(screen.getByRole("button", { name: "Newer Receipts" }));
  expect(screen.getByText(first)).not.toBeVisible();
});

it("prevents disabled navigation and resets on a replacement reading, even at equal length", async () => {
  const user = userEvent.setup();
  const reading = readingWith(11);
  const { rerender } = render(renderReceipts({ page: reading }));
  const older = screen.getByRole("button", { name: "Older Receipts" });
  await user.click(older);
  rerender(renderReceipts({ page: reading, disabled: true }));
  const newer = screen.getByRole("button", { name: "Newer Receipts" });
  expect(older).toHaveAttribute("aria-disabled", "true");
  expect(newer).toHaveAttribute("aria-disabled", "true");
  await user.click(older);
  expect(screen.getByRole("status")).toHaveTextContent(/6–10 of 11/);
  await user.click(newer);
  expect(screen.getByRole("status")).toHaveTextContent(/6–10 of 11/);
  rerender(renderReceipts({ page: { ...reading } }));
  expect(screen.getByRole("status")).toHaveTextContent(/1–5 of 11/);
  older.focus();
  rerender(renderReceipts({ page: readingWith(5) }));
  expect(screen.getByRole("button", { name: "Refresh Receipts" })).toHaveFocus();
});

it.each([{ loading: true }, { failure: "Unavailable" }, { freshness: "preflight_unknown" as const }])(
  "drops Receipt navigation when the reading is unavailable (%o)", async (change) => {
    const user = userEvent.setup();
    const reading = readingWith(6);
    const { rerender } = render(renderReceipts({ page: reading }));
    await user.click(screen.getByRole("button", { name: "Older Receipts" }));
    rerender(renderReceipts({ page: reading, ...change }));
    expect(screen.queryByRole("button", { name: /^(Newer|Older) Receipts/ })).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
    rerender(renderReceipts({ page: reading }));
    expect(screen.getByRole("status")).toHaveTextContent(/1–5 of 6/);
  },
);

const findRun = "Find Receipt by Run ID";
const noMatch = "No Receipt for that Run in this reading. Its outcome is unknown here.";

async function runField(user: ReturnType<typeof userEvent.setup>) {
  const summary = screen.getByText(findRun);
  if (!summary.closest("details")?.open) await user.click(summary);
  const input = screen.getByRole("searchbox", { name: "Full Run ID" });
  expect(input).toBeVisible();
  return input;
}

it("opens the exact Run across pages and can find it again after closing its details", async () => {
  const user = userEvent.setup();
  const reading = readingWith(13);
  const target = "ABCDEFAB-2222-4222-8222-222222222222";
  reading.receipts[1].runId = "abcdefab-1111-4111-8111-111111111111";
  reading.receipts[7].runId = target;
  const props = { page: reading, onRefresh: vi.fn(), onOpenProject: vi.fn() };
  const { container, rerender } = render(renderReceipts(props));
  const totals = screen.getByText(/found 13 Receipts/).textContent;
  expect(screen.getByText(findRun).closest("details")).not.toHaveAttribute("open");
  expect(screen.queryByTitle(target)).toBeNull();
  const input = await runField(user);
  await user.click(input);
  await user.paste(`  ${target.toLowerCase()}  `);
  await user.keyboard("{Enter}");

  const rows = screen.getAllByRole("listitem");
  expect(rows.map((row) => within(row).getByTitle(/./).title))
    .toEqual(reading.receipts.slice(5, 10).map((row) => row.runId));
  expect(screen.getByText(/Showing Receipts 6–10 of 13/)).toBeVisible();
  expect(screen.getByText(/found 13 Receipts/).textContent).toBe(totals);
  const control = within(rows[2]).getByTitle(target);
  expect(control).toHaveFocus();
  expect(within(rows[2]).getByText(target)).toBeVisible();
  await user.click(control);
  expect(within(rows[2]).getByText(target)).not.toBeVisible();
  const again = await runField(user);
  await user.clear(again);
  await user.paste(target);
  await user.click(screen.getByRole("button", { name: "Find Receipt" }));
  expect(screen.getByTitle(target)).toHaveFocus();
  expect(within(screen.getAllByRole("listitem")[2]).getByText(target)).toBeVisible();
  await expectNoWcagViolations(container);

  const older = screen.getByRole("button", { name: "Older Receipts" });
  older.focus();
  rerender(renderReceipts(props));
  expect(older).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.getByText(/Showing Receipts 11–13 of 13/)).toBeVisible();
  expect(props.onRefresh).not.toHaveBeenCalled();
  expect(props.onOpenProject).not.toHaveBeenCalled();
});

it("rejects partial, malformed and overlong input and keeps a miss on the current page", async () => {
  const user = userEvent.setup();
  const reading = readingWith(6);
  const first = reading.receipts[0];
  reading.runsUnconfirmedInWindow = 44;
  reading.moreRunsExist = true;
  const onRefresh = vi.fn();
  const { container } = render(renderReceipts({ page: reading, onRefresh }));
  await user.click(screen.getByRole("button", { name: "Older Receipts" }));
  const input = await runField(user);
  for (const bad of [first.runId.slice(0, 8), first.runId.replace("-", "!"), first.runId + "0"]) {
    await user.clear(input);
    await user.paste(bad);
    expect(input).toHaveValue(bad);
    await user.keyboard("{Enter}");
    expect(screen.getByText(/Enter a full Run ID/i)).toBeVisible();
    expect(screen.queryByTitle(first.runId)).toBeNull();
  }
  await user.clear(input);
  await user.paste(first.projectId);
  await user.keyboard("{Enter}");
  expect(screen.getByText(noMatch)).toBeVisible();
  expect(screen.getByText(/Showing Receipt 6 of 6/)).toBeVisible();
  expect(screen.getByText(/44 ended without a Receipt/)).toHaveTextContent(/Older Runs exist/);
  expect(screen.getByText(reading.receipts[5].runId)).not.toBeVisible();
  expect(onRefresh).not.toHaveBeenCalled();
  await expectNoWcagViolations(container);
});

it("refuses a second full ID differing only by case, even when that row is off the page", async () => {
  const user = userEvent.setup();
  const reading = readingWith(6);
  reading.receipts[0].runId = admitted.runId;
  reading.receipts[5].runId = admitted.runId.toUpperCase();
  render(renderReceipts({ page: reading }));
  await user.click(await runField(user));
  await user.paste(admitted.runId);
  await user.keyboard("{Enter}");
  expect(screen.getByText(/More than one Receipt/i)).toHaveTextContent(/unknown/i);
  expect(screen.getByText(admitted.runId)).not.toBeVisible();
  expect(screen.queryByTitle(reading.receipts[5].runId)).toBeNull();
});

it("does not jump to a matching Receipt while work disables the panel", async () => {
  const user = userEvent.setup();
  const reading = readingWith(6);
  const target = reading.receipts[5].runId;
  const { rerender } = render(renderReceipts({ page: reading }));
  await user.click(await runField(user));
  await user.paste(target);
  rerender(renderReceipts({ page: reading, disabled: true }));
  const find = screen.getByRole("button", { name: "Find Receipt" });
  expect(find).toBeDisabled();
  await user.keyboard("{Enter}");
  await user.click(find);
  rerender(renderReceipts({ page: reading }));
  expect(screen.queryByTitle(target)).toBeNull();
});

it.each([
  { loading: true }, { failure: "Unavailable" }, { freshness: "preflight_unknown" as const },
  { page: page() }, { page: null }, { page: readingWith(1) },
])("forgets the Receipt query and miss when the reading changes (%o)", async (change) => {
  const user = userEvent.setup();
  const reading = readingWith(1);
  const { rerender } = render(renderReceipts({ page: reading }));
  await user.click(await runField(user));
  await user.paste(attempt.runId);
  await user.keyboard("{Enter}");
  expect(screen.getByText(noMatch)).toBeVisible();
  rerender(renderReceipts({ page: reading, ...change }));
  expect(screen.queryByText(noMatch)).toBeNull();
  if ("page" in change && change.page?.receipts.length) expect(await runField(user)).toHaveValue("");
  else expect(screen.queryByText(findRun)).toBeNull();
  rerender(renderReceipts({ page: reading }));
  expect(await runField(user)).toHaveValue("");
  expect(screen.queryByText(noMatch)).toBeNull();
});
