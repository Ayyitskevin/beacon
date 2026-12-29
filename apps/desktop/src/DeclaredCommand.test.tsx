import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { ProjectRepositorySection } from "./ProjectRepository";
import { repositoryEditor } from "./projectDrafts";
import type { ProjectRepository } from "./session";
import { expectNoWcagViolations } from "./test/axe";
import { invokeMock, resetDesktopBetweenTests } from "./test/desktopFixtures";
import {
  BCN300_RUN_1,
  N15_A,
  N15_B,
  bcn300Receipt,
  installBcn300Adapter,
  n15Repository,
  openAlphaFromBriefing,
} from "./test/projectFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Declared commands", () => {
  resetDesktopBetweenTests();

  async function openChecks(vectors: string[][], refused = false, resolved = vectors) {
    const user = userEvent.setup();
    const declaredChecks = vectors.map((argv, i) => ({
      name: `check-${i}`, argv, workingDirectory: ".",
    }));
    const repository = { ...n15Repository(N15_A, "unused"), declaredChecks };
    const { counts } = installBcn300Adapter({
      onPreflight: () => Promise.resolve({
        ...bcn300Receipt(N15_A, BCN300_RUN_1, "unused", refused ? "repository_unreadable" : "verified"),
        resolvedChecks: resolved.map((argv, i) => ({
          name: declaredChecks[i].name, argv, declaredWorkingDirectory: ".",
          resolvedWorkingDirectory: refused
            ? { kind: "absent", reason: "repository unavailable" }
            : { kind: "present", value: "/srv/repo" },
        })),
      }),
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "current_project_repository") return Promise.resolve(repository);
      if (command === "project_repository_history") return Promise.resolve([repository]);
      return base(command, args);
    });

    const { container } = render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    const binding = within(await screen.findByRole("region", { name: "Repository Binding" }));
    await binding.findByText("Declared checks");
    expect(counts.preflightCalls).toBe(0);
    await user.click(screen.getByRole("button", { name: "Preflight checks" }));
    const panel = within(screen.getByRole("region", { name: "Check preflight" }));
    await panel.findByText(`Run ${BCN300_RUN_1}`);
    expect(counts.preflightCalls).toBe(1);
    return { binding, panel, container };
  }

  // These are different executable inputs. Plain space joining shows the same command twice.
  const pair = [["cargo", "test", "--locked"], ["cargo", "test --locked"]];

  it("preserves argument boundaries in the saved Repository Binding", async () => {
    const { binding } = await openChecks(pair);
    expect(binding.getByText("check-0: cargo test --locked")).toBeVisible();
    expect(binding.getByText('check-1: cargo "test --locked"')).toBeVisible();
    expect(binding.getByText(/2 arguments/)).toBeVisible();
    expect(binding.getByText(/1 argument\b/)).toBeVisible();
  });

  it("shows the same distinction and the limits of a verified preflight", async () => {
    const { panel, container } = await openChecks(pair);
    expect(panel.getByText("cargo test --locked")).toBeVisible();
    expect(panel.getByText('cargo "test --locked"')).toBeVisible();
    expect(panel.getByText(/2 arguments/)).toBeVisible();
    expect(panel.getByText(/1 argument\b/)).toBeVisible();
    expect(panel.getByText(/whether the declared check commands can start or pass/)).toBeVisible();
    expect(panel.getAllByText("/srv/repo")).toHaveLength(2);
    await expectNoWcagViolations(container);
  });

  it("does not promise that refused declarations would run", async () => {
    const { panel, container } = await openChecks([["cargo"]], true);
    expect(panel.queryByText(/commands that would run/i)).toBeNull();
    expect(panel.getByText(/Declared commands · sandbox sandbox-1 · repository revision 1/)).toBeVisible();
    expect(panel.getByText(/0 arguments/)).toBeVisible();
    expect(panel.getByText("Not available — repository unavailable")).toBeVisible();
    expect(panel.getByText(/whether the declared check commands can start or pass/)).toBeVisible();
    await expectNoWcagViolations(container);
  });

  it("does not invent a program or a zero count for an empty recorded vector", async () => {
    // The Receipt adapter permits an empty vector. Never borrow a program from the binding.
    const { binding, panel } = await openChecks([["cargo"]], true, [[]]);
    expect(binding.getByText("check-0: cargo")).toBeVisible();
    expect(panel.getByText("No command recorded")).toBeVisible();
    expect(panel.getByText("Argument count unavailable")).toBeVisible();
    expect(panel.queryByText("cargo")).toBeNull();
  });

  it("isolates adjacent right-to-left arguments in both panels", async () => {
    const { binding, panel } = await openChecks([["tool", "א", "ב"]]);
    for (const region of [binding, panel]) {
      for (const word of ['"א"', '"ב"']) {
        const token = region.getByText(word);
        expect(token.tagName).toBe("BDI");
        expect(token).toHaveAttribute("dir", "ltr");
      }
    }
  });

  it("preserves repeated spaces and separates literal escape sequences from control characters", async () => {
    const { binding, panel } = await openChecks([
      ["tool name", "a  b", "a\tb", "a\\tb", '"quoted"', "line\nbreak", "x\u200by"],
    ]);
    const text = String.raw`"tool name" "a  b" "a\tb" "a\\tb" "\"quoted\"" "line\nbreak" "x\u200by"`;
    // Keep raw spacing. Testing Library's normal text match folds double spaces.
    const exact = { normalizer: (value: string) => value };
    expect(binding.getByText(`check-0: ${text}`, exact)).toBeVisible();
    expect(panel.getByText(text, exact)).toBeVisible();
  });
});

describe("Binding review", () => {
  resetDesktopBetweenTests();

  const check = { name: "test", argv: ["cargo", "test", "--locked"], workingDirectory: "." };
  const saved: ProjectRepository = {
    ...n15Repository(N15_A, "unused"), declaredChecks: [check], appliesToCurrentCharter: false,
  };
  const original = repositoryEditor(2, 1, saved);
  const unchanged = "Source, pinned base and checks unchanged.";
  const review = () => screen.getByRole("region", { name: "Binding review" });
  const maybeReview = () => screen.queryByRole("region", { name: "Binding review" });

  function composer(
    editor = original, repository: ProjectRepository | null = saved, charterRevision = 2, onSubmit = vi.fn(),
  ) {
    return (
      <ProjectRepositorySection
        projectId={N15_A} charterRevision={charterRevision} repository={repository} history={null}
        draft={{ ...editor, submitting: false, onEdited: vi.fn(), onUseCurrent: vi.fn() }}
        busy={false} onOpenComposer={vi.fn()} onCancel={vi.fn()} onSubmit={onSubmit}
      />
    );
  }

  it("carries the unchanged declaration to a new Charter only on explicit submission", async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    render(composer(original, saved, 2, submit));
    expect(review()).toBeVisible();
    expect(review()).toHaveTextContent("Repository revision 1 → 2");
    expect(review()).toHaveTextContent("Charter revision 1 → 2");
    expect(review()).toHaveTextContent(unchanged);
    expect(submit).not.toHaveBeenCalled();
    const save = screen.getByRole("button", { name: "Bind Repository revision 2" });
    save.focus();
    await user.keyboard("{Enter}");
    expect(submit.mock.calls).toEqual([[{
      sourceKind: "local_path", source: "/srv/repo", baseRevision: "0".repeat(40), declaredChecks: [check],
    }]]);
  });

  it("shows no new revision for an unchanged declaration on the same Charter", () => {
    const current = { ...saved, appliesToCurrentCharter: true };
    const draft = repositoryEditor(1, 1, current);
    const { rerender } = render(composer(draft, current, 1));
    const hint = "Change the source, pinned base or checks to save a new revision.";
    expect(review()).not.toHaveTextContent("Repository revision 1 → 2");
    expect(review()).toHaveTextContent(hint);
    // The existing explicit submit path still owns validation.
    expect(screen.getByRole("button", { name: "Bind Repository revision 2" })).toBeEnabled();
    const fields = { ...draft.fields, baseRevision: "a".repeat(40) };
    rerender(composer({ ...draft, fields }, current, 1));
    expect(review()).toHaveTextContent("Repository revision 1 → 2");
    expect(review()).not.toHaveTextContent(hint);
  });

  it("shows the prior and proposed source and pin until the original fields return", () => {
    const { rerender } = render(composer());
    const fields = {
      ...original.fields, sourceKind: "git_url" as const,
      source: "  https://example.test/repo.git  ", baseRevision: "a".repeat(40),
    };
    rerender(composer({ ...original, fields }));
    for (const detail of [
      "Source changed", "Local path", "/srv/repo", "Git URL", "https://example.test/repo.git",
      "Pinned base changed", saved.baseRevision, fields.baseRevision,
    ]) expect(review()).toHaveTextContent(detail);
    expect(review()).not.toHaveTextContent(unchanged);
    expect(review()).not.toHaveTextContent(/(Changed|Added|Removed) check /);
    rerender(composer());
    expect(review()).toHaveTextContent(unchanged);
    expect(review()).not.toHaveTextContent(/Source changed|Pinned base changed/);
  });

  it.each([
    ["argument boundaries", "cargo\ntest --locked", 'cargo "test --locked"'],
    ["argument order", "cargo\n--locked\ntest", "cargo --locked test"],
  ])("preserves both commands for a change in %s", (_, argumentsText, expected) => {
    const checkRows = [{ ...original.fields.checkRows[0], argumentsText }];
    render(composer({ ...original, fields: { ...original.fields, checkRows } }));
    expect(review()).toHaveTextContent("Changed check test");
    expect(review()).toHaveTextContent("cargo test --locked");
    expect(review()).toHaveTextContent(expected);
    expect(review()).not.toHaveTextContent(/Added check|Removed check|Source changed|Pinned base changed/);
    expect(review()).not.toHaveTextContent(unchanged);
  });

  it("detects a working directory change even when the command stays identical", () => {
    const checkRows = [{ ...original.fields.checkRows[0], workingDirectory: "  task  tracker  " }];
    render(composer({ ...original, fields: { ...original.fields, checkRows } }));
    expect(review()).toHaveTextContent("Changed check test");
    expect(review().textContent).toContain('"task  tracker"');
    expect(review()).not.toHaveTextContent(unchanged);
  });

  it("withholds a comparison for a duplicate trimmed name or an incomplete check", () => {
    const { rerender } = render(composer());
    expect(review()).toHaveTextContent(unchanged);
    const extra = { name: " test ", argumentsText: "cargo\nfmt", workingDirectory: "." };
    for (const row of [extra, { ...extra, name: "format", argumentsText: " \n " }]) {
      const fields = { ...original.fields, checkRows: [...original.fields.checkRows, row] };
      rerender(composer({ ...original, fields }));
      expect(maybeReview()?.textContent ?? "").not.toMatch(/unchanged|(?:Added|Removed|Changed) check /);
    }
    rerender(composer());
    expect(review()).toHaveTextContent(unchanged);
  });

  it("retires the comparison for stale Charter, superseded draft basis and missing binding", () => {
    const { rerender } = render(composer());
    expect(review()).toHaveTextContent(unchanged);
    rerender(composer(original, saved, 3));
    expect(screen.getByRole("button", { name: "Bind Repository revision 2" })).toBeDisabled();
    expect(maybeReview()).toBeNull();
    rerender(composer(original, { ...saved, revision: 2, appliesToCurrentCharter: true, charterRevision: 2 }));
    expect(screen.getByText(/Repository revision 2 was saved while this draft was open/)).toBeVisible();
    expect(maybeReview()).toBeNull();
    rerender(composer(original, null));
    expect(maybeReview()).toBeNull();
    rerender(composer({ ...original, baseRevision: 0 }, null));
    expect(screen.getByRole("button", { name: "Bind Repository revision 1" })).toBeEnabled();
    expect(maybeReview()).toBeNull();
  });
});

describe("Preserved Repository revisions", () => {
  resetDesktopBetweenTests();

  function revision(number: number, name: string, project = N15_A): ProjectRepository {
    return {
      ...n15Repository(project, "unused"),
      revision: number,
      authoredAtMs: 200 + number,
      source: "/srv/my  repo",
      declaredChecks: [
        { name, argv: ["cargo", "test --locked", "x\ny"], workingDirectory: " dist " },
      ],
    };
  }

  function section(history: ProjectRepository[], current = history.at(-1)!) {
    return (
      <ProjectRepositorySection
        projectId={current.projectId} charterRevision={current.charterRevision}
        repository={current} history={history} draft={null} busy={false}
        onOpenComposer={vi.fn()} onCancel={vi.fn()} onSubmit={vi.fn()}
      />
    );
  }

  const prior = () => screen.queryByRole("group", { name: /Saved declarations/ });
  const see = (n: number) => screen.getByRole("button", { name: `Inspect revision ${n}` });

  it("inspects a same-pin rename from the real Project without another command", async () => {
    // The unlocked App polls independently of the history control. Hold only its
    // interval clock, leaving user input, DOM waits and the accessibility scan real.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const user = userEvent.setup();
    const first = revision(1, "format");
    const current = revision(2, "format-next");
    installBcn300Adapter();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "current_project_repository") return Promise.resolve(current);
      if (cmd === "project_repository_history") return Promise.resolve([first, current]);
      return base(cmd, args);
    });
    const { container } = render(<App />);
    await screen.findByText("No Receipts yet.");
    await openAlphaFromBriefing(user);
    const summary = await screen.findByText("2 preserved Repository revisions");
    expect(screen.queryByText(/^format:/)).toBeNull();
    invokeMock.mockClear();
    await user.click(summary);
    const button = see(1);
    button.focus();
    await user.keyboard("{Enter}");
    const panel = within(prior()!);
    expect(panel.getByText(first.baseRevision)).toBeVisible();
    expect(panel.getByText('"/srv/my  repo"', { normalizer: (text) => text })).toBeVisible();
    expect(panel.getByText(String.raw`format: cargo "test --locked" "x\ny"`)).toBeVisible();
    expect(panel.getByText(/2 arguments/)).toBeVisible();
    expect(panel.getByText(/" dist "/)).toBeVisible();
    expect(panel.getByText(/does not report their results/)).toBeVisible();
    expect(screen.getByText(/^format-next:/)).toBeVisible();
    expect(button).toHaveFocus();
    expect(invokeMock).not.toHaveBeenCalled();

    // Isolate the two background reads without allowing any during inspection.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(invokeMock.mock.calls).toEqual([
      ["session_status"],
      ["platform_session_monitor_status"],
    ]);
    invokeMock.mockClear();
    vi.useRealTimers();
    await expectNoWcagViolations(container);
    await user.keyboard(" ");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(prior()).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
    await user.click(button);
    await user.click(screen.getByRole("button", { name: "Revise Repository Binding" }));
    expect(prior()).toBeNull();
    await user.click(within(screen.getByRole("form", { name: "Bind Repository" }))
      .getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/^format:/)).toBeNull();
  });

  it("renders only one earlier revision and forgets it when closed or replaced", async () => {
    const user = userEvent.setup();
    const history = [revision(1, "first"), revision(2, "second"), revision(3, "latest")];
    const { rerender } = render(section(history));
    const summary = screen.getByText("3 preserved Repository revisions");
    await user.click(summary);
    expect(screen.queryByText(/^first:/)).toBeNull();
    await user.click(see(1));
    expect(screen.getByText(/^first:/)).toBeVisible();
    await user.click(see(2));
    expect(screen.getByText(/^second:/)).toBeVisible();
    expect(screen.queryByText(/^first:/)).toBeNull();
    await user.click(summary);
    await user.click(summary);
    expect(prior()).toBeNull();
    await user.click(see(2));
    rerender(section([...history, revision(4, "next")]));
    expect(prior()).toBeNull();
    expect(screen.queryByText(/^second:/)).toBeNull();
    expect(screen.getByText(/^next:/)).toBeVisible();
  });

  it("keeps padding visible on current paths and never substitutes history for the current record", () => {
    const saved = { ...revision(2, "actual"), source: "/srv/a\nb", baseRevision: "b".repeat(40) };
    render(section([revision(1, "first"), revision(2, "other")], saved));
    expect(screen.getByText(/" dist "/)).toBeVisible();
    expect(screen.getByText(String.raw`"/srv/a\nb"`)).toBeVisible();
    expect(screen.getByText(/^actual:/)).toBeVisible();
    expect(screen.queryByText(/^other:/)).toBeNull();
    expect(screen.getByText(/Revision 2 · Charter revision 1/)).toHaveTextContent("bbbbbbb");
  });

  it("drops an open revision on another Project even when both histories have the same length", async () => {
    const user = userEvent.setup();
    const { rerender } = render(section([revision(1, "private-first"), revision(2, "next")]));
    await user.click(screen.getByText("2 preserved Repository revisions"));
    await user.click(see(1));
    expect(screen.getByText(/^private-first:/)).toBeVisible();
    rerender(section([revision(1, "other-first", N15_B), revision(2, "next", N15_B)]));
    expect(prior()).toBeNull();
    expect(screen.queryByText(/^private-first:/)).toBeNull();
    expect(screen.queryByText(/^other-first:/)).toBeNull();
  });
});
