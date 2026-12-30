// @vitest-environment jsdom
/**
 * Where the keyboard focus lands when the home opens something: the home goes
 * and takes the focused element with it, so what opens takes the focus. The
 * real Files and Integration modes, in the real shell; the backend is answered.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    listRepoDir: vi.fn(async () => ({ entries: [], truncated: false })),
    detectClaudeCli: vi.fn(async () => ({ found: false, logged_in: false })),
    readGitwandrc: vi.fn(async () => ""),
    ghIssueAvailable: vi.fn(async () => false),
    snapshotList: vi.fn(async () => []),
    getGitStatus: vi.fn(),
    getGitBranches: vi.fn(async () => []),
    gitRepoState: vi.fn(async () => ({ state: "clean", hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 })),
    gitFetch: vi.fn(async () => ({ success: true, message: "" })),
    gitRemoteInfo: vi.fn(),
    gitExec: vi.fn(async (_cwd: string, args: string[]) => ({ stdout: args[0] === "remote" ? "origin\n" : "", stderr: "", exitCode: 0 })),
    worktreeResolveBase: vi.fn(),
    worktreeCreate: vi.fn(),
    worktreeHooksTrust: vi.fn(),
    worktreeHooksTrustSet: vi.fn(async () => {}),
    worktreeRunHook: vi.fn(),
    worktreeUrl: vi.fn(async () => null),
  }),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../../utils/backend-integration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-integration")>()),
  gitAheadBehind: vi.fn(async () => ({ oid: "t", headOid: "h", ahead: 0, behind: 5, localBranch: false, upstream: null, remote: "origin" })),
}));
vi.mock("../../utils/backend-task-changes", async (importOriginal) => {
  const m = await import("./workspaceShellMocks");
  return m.backendTaskChangesMock(await importOriginal<typeof import("../../utils/backend-task-changes")>(), () => ({
    ...m.emptyTaskChanges(),
    target: { ref: "origin/main", source: "upstream" },
  }));
});
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/backend-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-pr")>()),
  ghCurrentUser: vi.fn(async () => "me"),
  ghListPrs: vi.fn(),
  ghBranchPr: vi.fn(async () => null),
  ghPrChecks: vi.fn(async () => []),
}));
vi.mock("../../utils/backend-my-prs", () => ({ ghMyPrs: vi.fn(), ghTaskPrs: vi.fn(async () => []) }));

import { X, choose, container, entry, mountShell, row, settle, useShellHarness, world } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { useActivityFeed, __resetActivityFeedForTests } from "../activityFeed";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { handleHookEvent } from "../../composables/useAgentStatus";
import {
  getGitStatus,
  gitRemoteInfo,
  worktreeCreate,
  worktreeHooksTrust,
  worktreeResolveBase,
  worktreeRunHook,
} from "../../utils/backend";
import { ghMyPrs } from "../../utils/backend-my-prs";
import { ghListPrs } from "../../utils/backend-pr";
import { tw } from "../../utils/workspaceStrings";

const NEW = "/r1.worktrees/colleague";
const status = (over = {}) => ({
  branch: "task/fix", remote: "origin/task/fix", remoteBranchExists: true, ahead: 0, behind: 2, mainCommitCount: 0,
  pushRemote: null, aheadPush: 0, staged: [], unstaged: [], untracked: [], conflicted: [], ...over,
});
const pr = (number: number, over = {}) => ({
  number, title: `PR ${number}`, state: "OPEN", author: "bob", branch: "", base: "main", draft: false, createdAt: "2026-12-20T10:00:00Z",
  updatedAt: "2026-12-21T10:00:00Z", url: `https://github.com/o/r1/pull/${number}`, additions: 0, deletions: 0, labels: [], assignees: [],
  reviewRequested: [], reviewDecision: "", mergeStateStatus: "", checksRollup: "", commentCount: 0, ...over,
});
const review812 = pr(812, { reviewRequested: ["me"] });

useShellHarness();
beforeEach(() => {
  __resetActivityFeedForTests();
  vi.mocked(getGitStatus).mockImplementation(async () => status() as never);
  vi.mocked(gitRemoteInfo).mockResolvedValue({ provider: "github", url: "https://github.com/o/r1" } as never);
  vi.mocked(ghListPrs).mockResolvedValue([pr(12, { branch: "task/fix", author: "me", checksRollup: "FAILURE" })] as never);
  vi.mocked(ghMyPrs).mockImplementation(async (repos) =>
    repos.map((repoPath) => ({ repoPath, authored: [], reviewRequested: [review812] as never, assigned: [], detailed: true, error: null })),
  );
  const base = { base_ref: "origin/main", commit: "abc123", fetched_at: null, fallback_reason: null, fallback_detail: null };
  vi.mocked(worktreeResolveBase).mockResolvedValue({ base, dir: "/r1.worktrees" } as never);
  vi.mocked(worktreeHooksTrust).mockResolvedValue({ hooks: { setup: null, teardown: null, url: null }, hash: "h", trusted: true, repoRoot: "/r1" });
  vi.mocked(worktreeCreate).mockImplementation(async () => {
    world.listings["/r1"] = [...world.listings["/r1"], entry(NEW, "colleague", false)];
    return { path: NEW, branch: "colleague", name: "colleague", kind: "task", base, warnings: [], created_at: 0 } as never;
  });
  vi.mocked(worktreeRunHook).mockImplementation(async () => 900);
});

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => container.querySelector<T>(sel);
const found = <T extends HTMLElement = HTMLElement>(sel: string) => vi.waitFor(() => {
  const el = $<T>(sel);
  expect(el, sel).not.toBeNull();
  return el!;
}, { timeout: 2500 });
const focused = (what: () => HTMLElement | null) => vi.waitFor(() => {
  expect(what()).not.toBeNull();
  expect(document.activeElement).toBe(what());
}, { timeout: 2500 });
/** Enter on a For you item, as the keyboard opens it. */
function enter(el: HTMLElement) {
  el.focus();
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}
const integration = () => $(`.im[data-scope="${X}"]`);

describe("opened from the home, the focus lands in", () => {
  it("Integration's first heading for a pull request item", async () => {
    await mountShell({ home: true });
    enter(await found('.ws-home__item[data-kind="pr"]'));
    await focused(() => $(`.im[data-scope="${X}"] #im-step1`));
  });

  it("the Integration view while it loads, and nowhere later once the user has moved on", async () => {
    await mountShell({ home: true });
    const item = await found('.ws-home__item[data-kind="pr"]');
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    vi.mocked(getGitStatus).mockImplementation(async () => (await held, status() as never));
    enter(item);
    await focused(integration);
    expect(integration()!.getAttribute("aria-label")).toBe(tw("modeIntegration"));
    row(X)!.focus();
    answer();
    await vi.waitFor(() => expect($("#im-step1")).not.toBeNull(), { timeout: 5000 });
    await settle();
    expect(document.activeElement).toBe(row(X));
  });

  it("Integration again, already mounted; and a mode the user picks takes nothing", async () => {
    await mountShell();
    row(X)!.click();
    await settle();
    await choose("integration");
    await vi.waitFor(() => expect($("#im-step1")).not.toBeNull(), { timeout: 5000 });
    await settle();
    expect(document.activeElement).toBe(document.body);
    useTasks().showHome();
    enter(await found('.ws-home__item[data-kind="pr"]'));
    await focused(() => $("#im-step1"));
  });

  it("the Files view's switch for a pull request entry", async () => {
    await mountShell({ home: true });
    await found(".ws-home");
    useActivityFeed().record({ kind: "ci-failed", repoPath: "/r1", taskPath: X, title: "CI", body: "" });
    const line = await found(".ws-home__entry");
    line.focus();
    line.click();
    await focused(() => $(`.fm[data-scope="${X}"] .fm__seg-btn[aria-checked="true"]`));
  });

  it("the terminal for a session item", async () => {
    await mountShell();
    row(X)!.click();
    await settle();
    const tab = await useTerminalSessions().openTab(X, X, () => {}, { type: "claude" });
    await settle();
    useTasks().showHome();
    await settle();
    handleHookEvent({ sessionId: tab.sessionId, event: "PermissionRequest", message: "Bash: ls" });
    enter(await found('.ws-home__item[data-kind="agent"]'));
    await focused(() => $(`.ws-surface[data-scope="${X}"] .gw-vt-input`));
  });

  it("the launcher for a task with no terminal; a sidebar row clicked keeps its own", async () => {
    await mountShell({ home: true });
    (await found(".ws-home__quiet-toggle")).click();
    const quiet = await found(".ws-home__quiet-row");
    quiet.focus();
    quiet.click();
    await focused(() => $('.ws-launcher [data-launch="shell"]'));
    useTasks().showHome();
    await settle();
    row(X)!.focus();
    // A pointer's click (detail 1); with the keyboard: WorkspaceLauncherKeyboard.test.ts.
    row(X)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await settle();
    expect(document.activeElement).toBe(row(X));
  });
});

describe("a task made from the home", () => {
  async function create() {
    await mountShell({ home: true });
    const make = await found(".ws-home__make-task");
    make.focus();
    make.click();
    const button = await vi.waitFor(() => {
      const b = document.querySelector<HTMLButtonElement>(".base-modal .bm-btn--primary");
      expect(b?.disabled).toBe(false);
      return b!;
    }, { timeout: 2500 });
    vi.mocked(ghListPrs).mockClear();
    button.focus();
    button.click();
    await vi.waitFor(() => expect(useTasks().selected.value?.path).toBe(NEW), { timeout: 5000 });
  }

  it("the launcher has the focus, and its pull request is read again, once", async () => {
    await create();
    await focused(() => $('.ws-launcher [data-launch="shell"]'));
    await settle();
    expect(ghListPrs).toHaveBeenCalledTimes(1);
  });

  it.each([["the home", true], ["another task", false]])("from the sidebar's +, over %s: not back on the +", async (_, home) => {
    await mountShell({ home });
    if (!home) row(X)!.click();
    await settle();
    const plus = await found<HTMLButtonElement>(".ws-group__action");
    plus.focus();
    plus.click();
    const input = await vi.waitFor(() => {
      const i = document.querySelector<HTMLInputElement>(".base-modal .ws-newtask__input");
      expect(i).not.toBeNull();
      return i!;
    }, { timeout: 2500 });
    input.value = "colleague";
    input.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>(".base-modal .bm-btn--primary")?.disabled).toBe(false), { timeout: 2500 });
    document.querySelector<HTMLButtonElement>(".base-modal .bm-btn--primary")!.click();
    await vi.waitFor(() => expect(useTasks().selected.value?.path).toBe(NEW), { timeout: 2500 });
    await focused(() => $('.ws-launcher [data-launch="shell"]'));
  });

  it("its setup running: the terminal has it", async () => {
    vi.mocked(worktreeHooksTrust).mockResolvedValue({ hooks: { setup: "pnpm i", teardown: null, url: null }, hash: "h", trusted: true, repoRoot: "/r1" });
    await create();
    await focused(() => $(`.ws-surface[data-scope="${NEW}"] .gw-vt-input`));
  });
});
