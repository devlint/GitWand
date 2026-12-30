// @vitest-environment jsdom
/**
 * The Bot engine in the shell (Task 14): an enabled Bot starts its Action as a run when the CI of
 * the task's PR fails, without switching the task's mode; a person's session makes it skip with a
 * feed line whose button opens the run form; the engine runs once for the app and stops with the
 * workspace. Harness: `workspaceShellHarness.ts`, as `WorkspaceActions.test.ts` mounts the shell.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";

vi.mock("../../utils/backend-runs", async () => (await import("./workspaceActionsMocks")).runsBackendMock());
vi.mock("../../utils/backend-actions", async (importOriginal) => {
  const { actionsBackendMock, actionsFake } = await import("./workspaceActionsMocks");
  const { botsFake } = await import("./workspaceBotsFake");
  return {
    ...actionsBackendMock(await importOriginal<typeof import("../../utils/backend-actions")>()),
    runBotsList: vi.fn(async () => ({ repoRoot: actionsFake.listing.repoRoot, files: botsFake.files, truncated: false })),
  };
});
vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await (await import("./workspaceActionsMocks")).shellBackendMock(await importOriginal<typeof import("../../utils/backend")>())),
  gitRemoteInfo: vi.fn(async () => ({ provider: "github" })),
  // The task's worktree is at the failing head abc.
  getGitLog: vi.fn(async () => [{ hash: "abc", hashFull: "abc", author: "", email: "", date: "", message: "", body: "", parents: [], refs: "" }]),
}));
// An open pull request #7 on head abc, with one failing check on abc.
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
// The feed's button goes through the workspace's ActionRun: its calls are recorded, the real one answers.
vi.mock("../useActionLaunch", async (importOriginal) => {
  const real = await importOriginal<typeof import("../useActionLaunch")>();
  const { botsFake } = await import("./workspaceBotsFake");
  return {
    ...real,
    createActionLaunch: (deps: Parameters<typeof real.createActionLaunch>[0]) => {
      const launch = real.createActionLaunch(deps);
      const runByKey = launch.run.runByKey;
      launch.run.runByKey = (...args) => {
        botsFake.runByKey.push(args);
        const refusal = botsFake.refuseNext;
        if (refusal !== null) {
          botsFake.refuseNext = null;
          return Promise.resolve(refusal);
        }
        return runByKey(...args);
      };
      botsFake.launch = launch as never;
      return launch;
    },
  };
});

import { X, container, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { actionsFake as fake, resetActionsFake } from "./workspaceActionsMocks";
import { botsFake } from "./workspaceBotsFake";
import { loadSettings, saveSettings } from "../../composables/useSettings";
import { openSession } from "../../composables/terminalOutput";
import { __resetRunsForTests } from "../useRuns";
import { sharedRunRecords } from "../runRecords";
import { sharedActionTrust } from "../actionTrust";
import { resetSharedBotStore, sharedBotStore } from "../botStore";
import { modeOf, setMode } from "../useTaskMode";
import { createGitWandApp } from "../../bootstrap";
import WorkspaceShell from "../WorkspaceShell.vue";
import { runBotsList } from "../../utils/backend-actions";
import { ghPrChecks } from "../../utils/backend-pr";
import { tw } from "../../utils/workspaceStrings";
import { __hostedBotEnginesForTests } from "../useBotEngine";
import { __resetActivityFeedForTests } from "../activityFeed";

const ROOT = "/main-root";
const BOT = "fix-ci-bot.md";
const BOT_TEXT = "---\nname: CI fixer\non: ci-failed\naction: fix-ci\n---\n";
const HASH = createHash("sha256").update(BOT_TEXT, "utf8").digest("hex");
const PR_URL = "https://github.com/o/r/pull/7";

useShellHarness();
beforeEach(() => {
  resetActionsFake();
  __resetRunsForTests();
  resetSharedBotStore();
  __resetActivityFeedForTests();
  sessionStorage.clear();
  botsFake.files = [{ name: BOT, size: BOT_TEXT.length, hash: HASH, text: BOT_TEXT, error: null }];
  botsFake.runByKey = [];
  botsFake.refuseNext = null;
  botsFake.launch = null;
  // Every earlier test's workspace was unmounted: no engine is left hosted.
  expect(__hostedBotEnginesForTests()).toBe(0);
  // Turned on as the enable dialog does: the Bot file trusted, the record stored, at the read level.
  sharedActionTrust().trust(ROOT, [{ name: `bots/${BOT}`, hash: HASH }]);
  sharedBotStore().enable(ROOT, BOT, { level: "read", botHash: HASH, actionId: "builtin:fix-ci", trigger: "ci-failed", name: "CI fixer" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

const modal = () => document.querySelector<HTMLElement>(".base-modal");
const launchButton = () => document.querySelector<HTMLButtonElement>(".ws-activity__launch");

/** The first tick, 5 s after the workspace mounted, and its pass. */
async function firstTick() {
  await vi.advanceTimersByTimeAsync(5_000);
  await settle();
}

describe("WorkspaceShell: the Bot engine", { timeout: 20000 }, () => {
  it("a failing CI starts the Bot's Action as a run, at the enabled level, with a Bot origin, the task's mode unchanged", async () => {
    await mountShell();
    setMode(X, "files");
    await settle();
    await firstTick();
    await vi.waitFor(() => expect(fake.started).toHaveLength(1), { timeout: 5000 });
    // The Action suggests "write"; the Bot was turned on at "read".
    expect(fake.started[0]).toMatchObject({ taskPath: X, level: "read" });
    const rec = sharedRunRecords().all().find((r) => r.taskPath === X)!;
    expect(rec.origin).toMatchObject({ kind: "bot", bot: BOT, botName: "CI fixer", actionKey: "fix-ci", prUrl: PR_URL, prNumber: 7, eventId: `ci-failed:${PR_URL}@abc` });
    expect(modeOf(X)).toBe("files");
    expect(sharedBotStore().handledHead(ROOT, BOT, PR_URL)).toBe("abc");
    expect(sharedBotStore().runsToday(ROOT, BOT)).toBe(1);
  });

  it("the engine does not depend on the notification level", async () => {
    saveSettings({ ...loadSettings(), notificationLevel: "none" });
    await mountShell();
    await firstTick();
    await vi.waitFor(() => expect(fake.started).toHaveLength(1), { timeout: 5000 });
    expect(fake.started[0]).toMatchObject({ taskPath: X, level: "read" });
  });

  it("a person's session in the task: no run, a feed line whose button opens the form with Fix the CI, resolved as the Bot does", async () => {
    await mountShell();
    await openSession(X, X, "claude");
    await settle();
    await firstTick();
    await vi.waitFor(() => expect(sharedBotStore().handledHead(ROOT, BOT, PR_URL)).toBe("abc"), { timeout: 5000 });
    expect(fake.started).toHaveLength(0);

    container.querySelector<HTMLButtonElement>("[data-activity-toggle]")!.click();
    await settle();
    const panel = document.querySelector<HTMLElement>(".ws-activity")!;
    expect(panel.textContent).toContain(tw("feed.botSkipLive", "CI fixer", "Fix", tw("bot.reason.ciFailed", 7)));
    const button = launchButton()!;
    expect(button.textContent!.trim()).toBe(tw("feed.launchByHand", tw("action.builtin.fixCi")));

    // Held: the button stays disabled while its call runs.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vi.mocked(ghPrChecks).mockImplementationOnce(async () => {
      await held;
      return [{ name: "build", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1/job/9", commitSha: "abc" }] as never;
    });
    button.click();
    await settle();
    // No head among the facts: the click resolves against the PR's current failure, never a stale head (M5).
    expect(botsFake.runByKey).toEqual([[X, "fix-ci", { prNumber: 7, prUrl: PR_URL }, { withoutPersonal: true }]]);
    expect(launchButton()!.disabled).toBe(true);
    button.click();
    await settle();
    expect(botsFake.runByKey).toHaveLength(1);
    release();

    await vi.waitFor(() => expect(modal() && modal()!.querySelector("textarea")).toBeTruthy(), { timeout: 5000 });
    expect(modal()!.textContent).toContain(tw("action.formTitle", tw("action.builtin.fixCi")));
    expect(modal()!.querySelector<HTMLTextAreaElement>("textarea")!.value).toContain("Find the cause in this worktree");
    // The form opened: the panel closed.
    expect(document.querySelector(".ws-activity")).toBeNull();
    expect(fake.started).toHaveLength(0);
  });

  /** A person's session skips the head; the panel is opened on its line. */
  async function skippedLine() {
    await mountShell();
    await openSession(X, X, "claude");
    await settle();
    await firstTick();
    await vi.waitFor(() => expect(sharedBotStore().handledHead(ROOT, BOT, PR_URL)).toBe("abc"), { timeout: 5000 });
    container.querySelector<HTMLButtonElement>("[data-activity-toggle]")!.click();
    await settle();
    expect(launchButton()).not.toBeNull();
  }

  it("a refusal is shown and the panel stays open", async () => {
    await skippedLine();
    botsFake.refuseNext = tw("action.noSuchKey", "fix-ci");
    launchButton()!.click();
    await settle();
    expect(container.textContent).toContain(tw("action.noSuchKey", "fix-ci"));
    expect(document.querySelector(".ws-activity")).not.toBeNull();
    expect(modal()).toBeNull();
  });

  it("another Action launch in flight: the click says so instead of doing nothing", async () => {
    await skippedLine();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vi.mocked(ghPrChecks).mockImplementationOnce(async () => {
      await held;
      return [] as never;
    });
    const other = botsFake.launch!.run.runByKey(...([X, "fix-ci", { prNumber: 7, prUrl: PR_URL }] as never[]));
    await settle();
    launchButton()!.click();
    await settle();
    expect(container.textContent).toContain(tw("action.launchBusy"));
    // Only the other launch reached runByKey.
    expect(botsFake.runByKey).toHaveLength(1);
    release();
    await other;
  });

  it("unmounting the workspace stops the engine: no pass after it", async () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const app = createGitWandApp(WorkspaceShell);
    app.mount(el);
    await vi.waitFor(() => expect(el.querySelector(".ws-body")).not.toBeNull(), { timeout: 5000 });
    await settle();
    app.unmount();
    await vi.advanceTimersByTimeAsync(70_000);
    await settle();
    expect(runBotsList).not.toHaveBeenCalled();
    expect(fake.started).toHaveLength(0);
  });

  it("a second workspace mounted at once does not add a second running engine", async () => {
    await mountShell();
    const el = document.createElement("div");
    document.body.appendChild(el);
    const second = createGitWandApp(WorkspaceShell);
    second.mount(el);
    try {
      await vi.waitFor(() => expect(el.querySelector(".ws-body")).not.toBeNull(), { timeout: 5000 });
      await settle();
      await firstTick();
      await vi.waitFor(() => expect(fake.started).toHaveLength(1), { timeout: 5000 });
      await settle();
      // One pass, one task: the Bots were listed once, and one run started.
      expect(runBotsList).toHaveBeenCalledTimes(1);
      expect(fake.started).toHaveLength(1);
    } finally {
      second.unmount();
    }
  });
});
