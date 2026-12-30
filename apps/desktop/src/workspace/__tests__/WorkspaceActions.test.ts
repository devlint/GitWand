// @vitest-environment jsdom
/**
 * Actions in the shell: the launcher, the "+" menu and the task row menu open the picker;
 * choosing an Action opens the run form with its preset or starts directly; a repository
 * write Action asks before it starts; the keymap is held while the picker is open.
 * Harness: `workspaceShellHarness.ts`, as `WorkspaceRuns.test.ts` mounts the shell.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";

vi.mock("../../utils/backend-runs", async () => (await import("./workspaceActionsMocks")).runsBackendMock());
vi.mock("../../utils/backend-actions", async (importOriginal) =>
  (await import("./workspaceActionsMocks")).actionsBackendMock(await importOriginal<typeof import("../../utils/backend-actions")>()),
);
vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await (await import("./workspaceActionsMocks")).shellBackendMock(await importOriginal<typeof import("../../utils/backend")>())),
  gitRemoteInfo: vi.fn(async () => ({ provider: "github" })),
}));
// A pull request with one failing check, for the built-in Fix the CI.
vi.mock("../../utils/backend-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-pr")>()),
  ghBranchPr: vi.fn(async () => ({ number: 7, url: "https://github.com/o/r/pull/7", base: "main", head_ref_oid: "abc", merged_at: null, merge_commit_oid: null, is_draft: false })),
  ghPrChecks: vi.fn(async () => [{ name: "build", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1/job/9", commitSha: "abc" }]),
  ghJobLogTail: vi.fn(async () => "boom"),
}));
vi.mock("../../utils/backend-task-changes", () => ({
  taskChanges: vi.fn(async () => ({
    target: { ref: "main", source: "default-branch" }, mergeBase: "dead", diffBase: "dead", files: [], truncated: false, uncommittedOnly: false, reason: null,
  })),
}));
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/focusVisible", async (importOriginal) => {
  const { focusState } = await import("./workspaceShellMocks");
  return { ...(await importOriginal<typeof import("../../utils/focusVisible")>()), focusIsVisible: () => focusState.visible };
});
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { X, container, key, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { loadSettings, saveSettings } from "../../composables/useSettings";
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { __resetRunsForTests } from "../useRuns";
import { sharedRunRecords } from "../runRecords";
import { personalKey } from "../personalActions";
import { escape, palette, paletteKey, picker, warmPalette } from "./workspaceActionsHarness";
import { actionsFake as fake, resetActionsFake } from "./workspaceActionsMocks";
import { sharedActionTrust } from "../actionTrust";
import { CONFIRM_GUARD_MS } from "../runLaunch";
import { tw } from "../../utils/workspaceStrings";
import { resetSharedBotStore, sharedBotStore } from "../botStore";
import { runBotsList } from "../../utils/backend-actions";

useShellHarness();
beforeEach(() => {
  resetActionsFake();
  __resetRunsForTests();
  resetSharedBotStore();
  sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

const modal = () => document.querySelector<HTMLElement>(".base-modal");
const launcher = (what: string) => container.querySelector<HTMLElement>(`.ws-launcher [data-launch="${what}"]`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function seedPersonal(over: Record<string, unknown> = {}) {
  saveSettings({
    ...loadSettings(),
    runActions: [
      { id: "p1", name: "Tidy", instruction: "Tidy the code", agent: "codex", level: "read", maxTurns: 12, maxBudgetUsd: null, startWithoutAsking: false, ...over },
    ],
  });
}
async function selectX() {
  useTasks().select(X);
  await settle();
}
async function openFromLauncher() {
  await selectX();
  launcher("action")!.click();
  await vi.waitFor(() => expect(picker()).not.toBeNull(), { timeout: 5000 });
  await settle();
}
const rowByName = (name: string) => [...document.querySelectorAll<HTMLElement>(".ws-picker__row")].find((r) => r.textContent!.includes(name))!;

describe("WorkspaceShell: Actions", () => {
  it("the launcher's button opens the picker for the selected task", async () => {
    await mountShell();
    await openFromLauncher();
    expect(modal()!.textContent).toContain(tw("action.pickerTitle"));
  });

  it("the + menu item opens the picker", async () => {
    await mountShell();
    await selectX();
    launcher("shell")!.click();
    await settle();
    container.querySelector<HTMLButtonElement>(".tp__new")!.click();
    await settle();
    const item = [...container.querySelectorAll<HTMLButtonElement>('.tp__menu [role="menuitem"]')].find((b) => b.textContent!.includes(tw("action.menuItem")))!;
    expect(item).toBeDefined();
    item.click();
    await vi.waitFor(() => expect(picker()).not.toBeNull(), { timeout: 5000 });
  });

  it("the row menu item selects the task and opens the picker", async () => {
    await mountShell();
    useTasks().select("/r1");
    await settle();
    const rowEl = container.querySelector<HTMLElement>(`.ws-row[data-path="${X}"]`)!;
    rowEl.parentElement!.querySelector<HTMLButtonElement>(".ws-row__more")!.click();
    await settle();
    container.querySelector<HTMLButtonElement>('[data-action="run-action"]')!.click();
    await vi.waitFor(() => expect(picker()).not.toBeNull(), { timeout: 5000 });
    expect(useTasks().selected.value?.path).toBe(X);
  });

  it("the main task offers no Action: no launcher button, no menu item", async () => {
    await mountShell();
    useTasks().select("/r1");
    await settle();
    expect(launcher("action")).toBeNull();
    launcher("shell")!.click();
    await settle();
    container.querySelector<HTMLButtonElement>(".tp__new")!.click();
    await settle();
    const items = [...container.querySelectorAll<HTMLButtonElement>('.tp__menu [role="menuitem"]')];
    expect(items.some((b) => b.textContent!.includes(tw("action.menuItem")))).toBe(false);
  });

  it("choosing a personal Action opens the form with its preset; Start sends its agent, level and limit", async () => {
    seedPersonal();
    await mountShell();
    await openFromLauncher();
    rowByName("Tidy").querySelector<HTMLButtonElement>("button[data-run]")!.click();
    await vi.waitFor(() => expect(picker()).toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(modal()).not.toBeNull(), { timeout: 5000 });
    await settle();
    expect(modal()!.textContent).toContain(tw("action.formTitle", "Tidy"));
    expect(modal()!.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Tidy the code");
    modal()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await settle();
    expect(fake.started).toHaveLength(1);
    expect(fake.started[0]).toMatchObject({ taskPath: X, agent: "codex", level: "read", maxTurns: 12 });
  });

  it("a start-without-asking personal Action opens a Run tab with no form", async () => {
    seedPersonal({ startWithoutAsking: true });
    await mountShell();
    await openFromLauncher();
    rowByName("Tidy").querySelector<HTMLButtonElement>("button[data-run]")!.click();
    await vi.waitFor(() => expect(fake.started).toHaveLength(1), { timeout: 5000 });
    await settle();
    expect(fake.started[0]).toMatchObject({ taskPath: X, agent: "codex", level: "read", maxTurns: 12 });
    expect(modal()).toBeNull();
    expect(useTerminalSessions().tabsFor(X).filter((t) => t.type === "run")).toHaveLength(1);
  });

  it("starting from an Action's form records that Action as the run's origin", async () => {
    seedPersonal();
    await mountShell();
    await openFromLauncher();
    rowByName("Tidy").querySelector<HTMLButtonElement>("button[data-run]")!.click();
    await vi.waitFor(() => expect(picker()).toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(modal() && modal()!.querySelector("textarea")).toBeTruthy(), { timeout: 5000 });
    await settle();
    modal()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await vi.waitFor(() => expect(fake.started).toHaveLength(1), { timeout: 5000 });
    await settle();
    const rec = sharedRunRecords().all().find((r) => r.taskPath === X)!;
    expect(rec.origin).toEqual({ kind: "action", key: personalKey({ id: "p1", name: "Tidy" }), source: "personal", name: "Tidy" });
  });

  it("starting from the built-in Fix the CI's form records it as the run's origin", async () => {
    await mountShell();
    await openFromLauncher();
    rowByName("Fix the CI").querySelector<HTMLButtonElement>("button[data-run]")!.click();
    await vi.waitFor(() => expect(picker()).toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(modal() && modal()!.querySelector("textarea")).toBeTruthy(), { timeout: 5000 });
    await settle();
    modal()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await vi.waitFor(() => expect(fake.started).toHaveLength(1), { timeout: 5000 });
    await settle();
    const rec = sharedRunRecords().all().find((r) => r.taskPath === X)!;
    expect(rec.origin).toEqual({ kind: "action", key: "fix-ci", source: "builtin", name: "Fix the CI" });
  });

  it("Run without an Action opens the empty form", async () => {
    await mountShell();
    await openFromLauncher();
    [...modal()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.includes(tw("action.blankRun")))!.click();
    await vi.waitFor(() => expect(picker()).toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(modal()).not.toBeNull(), { timeout: 5000 });
    expect(modal()!.textContent).toContain(tw("run.formTitle"));
    expect(modal()!.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
  });

  it("a trusted repository write Action asks for confirmation before it starts", async () => {
    fake.listing = {
      repoRoot: "/main-root",
      truncated: false,
      files: [{ name: "fix.md", size: 20, hash: "ab".repeat(32), text: "---\nlevel: write\n---\nFix it now", error: null }],
    };
    sharedActionTrust().trust("/main-root", [{ name: "fix.md", hash: "ab".repeat(32) }]);
    await mountShell();
    await openFromLauncher();
    const row = rowByName("Suggests: may change files");
    row.querySelector<HTMLButtonElement>("button[data-run]")!.click();
    await vi.waitFor(() => expect(modal() && modal()!.querySelector("textarea")).toBeTruthy(), { timeout: 5000 });
    await settle();
    expect(modal()!.textContent).toContain(tw("action.formTitle", "Fix"));
    modal()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await settle();
    expect(fake.started).toHaveLength(0);
    await wait(CONFIRM_GUARD_MS + 30);
    modal()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await settle();
    expect(fake.started).toHaveLength(1);
    expect(fake.started[0]).toMatchObject({ taskPath: X, level: "write" });
  });

  it("an untrusted repository Action is reviewed from the picker: cancel keeps it untrusted, trusting makes Run available", { timeout: 20000 }, async () => {
    fake.listing = {
      repoRoot: "/main-root",
      truncated: false,
      files: [{ name: "fix.md", size: 20, hash: "cd".repeat(32), text: "---\nlevel: read\n---\nLook around", error: null }],
    };
    await mountShell();
    await openFromLauncher();
    const trustDialog = () => [...document.querySelectorAll<HTMLElement>(".base-modal")].find((m) => m.textContent!.includes(tw("action.trustTitle")));
    const review = () => [...picker()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.includes(tw("action.reviewTrust")))!;
    expect(rowByName("Suggests").querySelector<HTMLButtonElement>("button[data-run]")!.disabled).toBe(true);
    review().click();
    await vi.waitFor(() => expect(trustDialog()).toBeDefined(), { timeout: 5000 });
    expect(trustDialog()!.textContent).toContain("Look around");
    trustDialog()!.querySelector<HTMLButtonElement>(".bm-btn--ghost")!.click();
    await vi.waitFor(() => expect(trustDialog()).toBeUndefined(), { timeout: 5000 });
    await settle();
    expect(rowByName("Suggests").querySelector<HTMLButtonElement>("button[data-run]")!.disabled).toBe(true);
    // asking again works: the first question did not leave anything locked
    review().click();
    await vi.waitFor(() => expect(trustDialog()).toBeDefined(), { timeout: 5000 });
    await wait(CONFIRM_GUARD_MS + 30);
    trustDialog()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await vi.waitFor(() => expect(trustDialog()).toBeUndefined(), { timeout: 5000 });
    await settle();
    const run = rowByName("Suggests").querySelector<HTMLButtonElement>("button[data-run]")!;
    expect(run.disabled).toBe(false);
    run.click();
    await vi.waitFor(() => expect(document.querySelector(".ws-run")).not.toBeNull(), { timeout: 5000 });
    expect(fake.started).toHaveLength(0);
  });

  it("Escape on the editor closes only the editor; the picker stays", async () => {
    await mountShell();
    await openFromLauncher();
    [...modal()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.includes(tw("action.newAction")))!.click();
    const editor = () => document.querySelector<HTMLElement>(".ws-ae");
    await vi.waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 });
    escape();
    await settle();
    expect(editor()).toBeNull();
    expect(picker()).not.toBeNull();
  });

  it("Escape on the trust dialog closes only the dialog; the picker stays", async () => {
    fake.listing = {
      repoRoot: "/main-root",
      truncated: false,
      files: [{ name: "fix.md", size: 20, hash: "ef".repeat(32), text: "---\nlevel: read\n---\nLook around", error: null }],
    };
    await mountShell();
    await openFromLauncher();
    const trustDialog = () => [...document.querySelectorAll<HTMLElement>(".base-modal")].find((m) => m.textContent!.includes(tw("action.trustTitle")));
    [...picker()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.includes(tw("action.reviewTrust")))!.click();
    await vi.waitFor(() => expect(trustDialog()).toBeDefined(), { timeout: 5000 });
    escape();
    await settle();
    expect(trustDialog()).toBeUndefined();
    expect(picker()).not.toBeNull();
  });

  it("Escape on the delete confirmation leaves the picker open", async () => {
    seedPersonal();
    await mountShell();
    await openFromLauncher();
    rowByName("Tidy").querySelector<HTMLButtonElement>("button[data-delete]")!.click();
    const confirmDialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
    await vi.waitFor(() => expect(confirmDialog()).not.toBeNull(), { timeout: 5000 });
    escape();
    await settle();
    expect(confirmDialog()).toBeNull();
    expect(picker()).not.toBeNull();
  });

  it("the keymap is held while the picker is open: Cmd/Ctrl+K opens no palette", async () => {
    await mountShell();
    // The palette's own chunk is loaded first: its absence below cannot be a slow load.
    await warmPalette();
    await openFromLauncher();
    key(paletteKey());
    await settle();
    expect(palette()).toBeNull();
    expect(picker()).not.toBeNull();
  });
  it("opening the picker lists the Bots; Turn on in the dialog stores the Bot and kicks the engine", async () => {
    const text = "---\nname: CI fixer\non: ci-failed\naction: fix-ci\n---\n";
    const hash = createHash("sha256").update(text, "utf8").digest("hex");
    fake.bots = [{ name: "fix-ci-bot.md", size: text.length, hash, text, error: null }];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await mountShell();
    await openFromLauncher();
    const row = () => document.querySelector<HTMLElement>('[data-bot="fix-ci-bot.md"]');
    await vi.waitFor(() => expect(row()).not.toBeNull(), { timeout: 5000 });
    expect(row()!.textContent).toContain(tw("bot.state.off"));
    row()!.querySelector<HTMLButtonElement>("[data-bot-enable]")!.click();
    const dialog = () => [...document.querySelectorAll<HTMLElement>(".base-modal")].find((m) => m.textContent!.includes(tw("bot.enableTitle")));
    await vi.waitFor(() => expect(dialog()).toBeDefined(), { timeout: 5000 });
    // Escape reaches the picker too: it stays open under the dialog.
    expect(picker()).not.toBeNull();
    await wait(CONFIRM_GUARD_MS + 30);
    const turnOn = [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim() === tw("bot.enableButton"))!;
    turnOn.click();
    await vi.waitFor(() => expect(sharedBotStore().enabled("/main-root", "fix-ci-bot.md")).not.toBeNull(), { timeout: 5000 });
    expect(sharedBotStore().enabled("/main-root", "fix-ci-bot.md")).toMatchObject({ level: "write", botHash: hash, actionId: "builtin:fix-ci", name: "CI fixer" });
    await vi.waitFor(() => expect(dialog()).toBeUndefined(), { timeout: 5000 });
    expect(row()!.textContent).toContain(tw("bot.state.onWrite"));
    // The engine's kick: a pass 5 s later lists the task's Bots.
    const before = vi.mocked(runBotsList).mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    await vi.waitFor(() => expect(vi.mocked(runBotsList).mock.calls.length).toBeGreaterThan(before), { timeout: 5000 });
  });

  it("a refresh of the task list leaves the open Bot dialog alone", async () => {
    const text = "---\non: ci-failed\naction: fix-ci\n---\n";
    fake.bots = [{ name: "b.md", size: text.length, hash: createHash("sha256").update(text, "utf8").digest("hex"), text, error: null }];
    await mountShell();
    await openFromLauncher();
    await vi.waitFor(() => expect(document.querySelector("[data-bot-enable]")).not.toBeNull(), { timeout: 5000 });
    document.querySelector<HTMLButtonElement>("[data-bot-enable]")!.click();
    const dialog = () => [...document.querySelectorAll<HTMLElement>(".base-modal")].find((m) => m.textContent!.includes(tw("bot.enableTitle")));
    await vi.waitFor(() => expect(dialog()).toBeDefined(), { timeout: 5000 });
    const calls = vi.mocked(runBotsList).mock.calls.length;
    await useTasks().refreshAll();
    await settle();
    expect(dialog()).toBeDefined();
    expect(vi.mocked(runBotsList).mock.calls.length).toBe(calls);
  });

  it("Escape on the Bot dialog closes it and leaves the picker open", async () => {
    const text = "---\non: ci-failed\naction: fix-ci\n---\n";
    fake.bots = [{ name: "b.md", size: text.length, hash: createHash("sha256").update(text, "utf8").digest("hex"), text, error: null }];
    await mountShell();
    await openFromLauncher();
    await vi.waitFor(() => expect(document.querySelector("[data-bot-enable]")).not.toBeNull(), { timeout: 5000 });
    document.querySelector<HTMLButtonElement>("[data-bot-enable]")!.click();
    const dialog = () => [...document.querySelectorAll<HTMLElement>(".base-modal")].find((m) => m.textContent!.includes(tw("bot.enableTitle")));
    await vi.waitFor(() => expect(dialog()).toBeDefined(), { timeout: 5000 });
    escape();
    await settle();
    expect(dialog()).toBeUndefined();
    expect(picker()).not.toBeNull();
    expect(sharedBotStore().enabled("/main-root", "b.md")).toBeNull();
  });
});
