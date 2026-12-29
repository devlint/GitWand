// @vitest-environment jsdom
/**
 * The home in the shell: a selection state with no task selected. The launch
 * lands on it, every terminal, Files tab and Integration view stays mounted
 * behind it, nothing reads the task left, and only a task the user asked for
 * leaves it. `FilesMode.vue` and `IntegrationMode.vue` are stand-ins.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
    ghIssueAvailable: vi.fn(async () => false),
    snapshotList: vi.fn(async () => []),
    getGitStatus: vi.fn(async () => ({
      branch: "task/fix", remote: "origin/task/fix", remoteBranchExists: true, ahead: 0, behind: 2, mainCommitCount: 0,
      pushRemote: null, aheadPush: 0, staged: [], unstaged: [], untracked: [], conflicted: [],
    })),
    gitRepoState: vi.fn(async () => ({ state: "clean", hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 })),
    gitFetch: vi.fn(async () => ({ success: true, message: "" })),
    gitRemoteInfo: vi.fn(),
    worktreeResolveBase: vi.fn(async () => ({
      base: { base_ref: "origin/main", commit: "abc123", fetched_at: null, fallback_reason: null, fallback_detail: null },
      dir: "/r1.worktrees",
    })),
    gitExec: vi.fn(async (_cwd: string, args: string[]) => ({ stdout: args[0] === "remote" ? "origin\n" : "", stderr: "", exitCode: 0 })),
    worktreeHooksTrust: vi.fn(),
    worktreeGuard: vi.fn(),
    worktreeRemovePrepare: vi.fn(),
    worktreeRemove: vi.fn(),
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
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../IntegrationMode.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { taskPath: { type: String, required: true }, shown: Boolean },
      setup(props, { expose }) {
        expose({ catchUp() {} });
        return () => h("div", { class: "im-stub", "data-scope": props.taskPath, "data-shown": String(props.shown) });
      },
    }),
  };
});
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) => ({
  ...(await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
  agentPermissionAnswer: vi.fn(async () => "answered"),
}));
vi.mock("../../utils/backend-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-pr")>()),
  ghCurrentUser: vi.fn(),
  ghListPrs: vi.fn(),
}));
vi.mock("../../utils/backend-my-prs", () => ({ ghMyPrs: vi.fn(), ghTaskPrs: vi.fn(async () => []) }));

import { fakeFiles, menu, perm } from "./workspaceShellMocks";
import { X, choose, container, entry, key, mountShell, row, settle, task, useShellHarness, world } from "./workspaceShellHarness";
import { SELECTED_TASK_KEY, useTasks } from "../useTasks";
import { useActivityFeed, __resetActivityFeedForTests } from "../activityFeed";
import { __resetPaneViewsForTests, setPaneView } from "../usePaneView";
import { resetTreePaneWidthForTests } from "../useTreePaneWidth";
import { useRepoTabs } from "../../composables/useRepoTabs";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { handleHookEvent } from "../../composables/useAgentStatus";
import {
  getGitStatus,
  gitFetch,
  gitRemoteInfo,
  gitRepoState,
  gitWorktreeList,
  repoOpenDialog,
  snapshotList,
  terminalResize,
  watchRepoStart,
  watchRepoStop,
  worktreeGuard,
  worktreeHooksTrust,
  worktreeRemove,
  worktreeRemovePrepare,
} from "../../utils/backend";
import { ghMyPrs } from "../../utils/backend-my-prs";
import { ghCurrentUser, ghListPrs } from "../../utils/backend-pr";
import { agentPermissionAnswer } from "../../utils/backend-agent";
import { gitAheadBehind } from "../../utils/backend-integration";
import { _resetRepoFetch } from "../useRepoFetchPoller";
import { t } from "../../composables/useI18n";
import { IS_MAC } from "../../utils/platform";
import { tw, twCount } from "../../utils/workspaceStrings";

useShellHarness();
/** Every ResizeObserver callback of the page: jsdom lays nothing out, the tests fire them. */
let resized: Array<() => void> = [];
beforeEach(() => {
  resized = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: (entries: unknown[]) => void) {
        resized.push(() => cb([]));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // No forge answers, unless a test says otherwise.
  for (const f of [gitRemoteInfo, ghCurrentUser, ghListPrs, ghMyPrs]) vi.mocked(f as (...a: never[]) => Promise<unknown>).mockReset().mockRejectedValue(new Error("no forge in tests"));
  __resetActivityFeedForTests();
  _resetRepoFetch();
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? 1200 : 320;
  });
});

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => container.querySelector<T>(sel);
const surface = (path: string) => $(`.ws-surface[data-scope="${path}"]`);
/** Nothing up to the shell hides it (v-show). */
const visible = (el: HTMLElement) => {
  for (let e: HTMLElement | null = el; e; e = e.parentElement) if (e.style.display === "none") return false;
  return el.isConnected;
};
/** The home's view, once its chunk is in. */
const view = () => vi.waitFor(() => {
  const el = $(".ws-home");
  expect(el).not.toBeNull();
  return el!;
}, { timeout: 5000 });
const onHome = () => {
  expect(useTasks().home.value).toBe(true);
  expect(useTasks().selected.value).toBeNull();
  expect($(".ws-home-slot")).not.toBeNull();
  expect($(".ws-centre__head")).toBeNull();
  expect($(".ws-row[aria-current]")).toBeNull();
};
async function select(path: string) {
  row(path)!.click();
  await settle();
}
async function openRepoFromSidebar() {
  $(`.ws-sidebar [aria-label="${tw("openRepo")}"]`)!.click();
  await settle();
}
async function goHome() {
  useTasks().showHome();
  await settle();
}
async function openTab(path: string, type: "shell" | "claude" = "shell") {
  const tab = await useTerminalSessions().openTab(path, path, () => {}, { type });
  await settle();
  return tab;
}

describe("launch", () => {
  it("launch lands on the home", async () => {
    localStorage.setItem(SELECTED_TASK_KEY, "t1");
    await mountShell({ home: true });
    onHome();
    expect($(".ws-centre__loading")).toBeNull();
    const tiles = [...container.querySelectorAll<HTMLElement>(".ws-body__rail [data-rail]")].filter((b) => b.dataset.rail !== "search");
    expect(tiles.length).toBeGreaterThan(3);
    for (const b of tiles) {
      expect(b.getAttribute("aria-disabled")).toBe("true");
      expect(b.getAttribute("aria-label")).toContain(tw("rail.noTask"));
    }
    expect($(".ws-tree-pane")).toBeNull();
    // The remembered task is known, its key untouched.
    expect(useTasks().resumeTask.value?.task.path).toBe(X);
    expect(localStorage.getItem(SELECTED_TASK_KEY)).toBe("t1");
  });

  it("the worktrees are being listed: said inside the home", async () => {
    let list!: (v: ReturnType<typeof entry>[]) => void;
    vi.mocked(gitWorktreeList).mockImplementation(() => new Promise((r) => (list = r)));
    await mountShell({ home: true });
    onHome();
    expect($(".ws-centre__loading")).toBeNull();
    expect((await view()).querySelector(".ws-home__listing")!.textContent).toBe(tw("loadingTasks"));
    list(world.listings["/r1"]);
    await settle();
    expect($(".ws-home__listing")!.textContent).toBe("");
    onHome();
  });

  it("no repository shows the open-repository centre", async () => {
    const tabs = useRepoTabs();
    for (const x of [...tabs.tabs.value]) tabs.closeTab(x.id);
    await mountShell({ home: true });
    expect($(".ws-centre__norepo")).not.toBeNull();
    expect($(".ws-home-slot")).toBeNull();
    expect($(".ws-centre__loading")).toBeNull();
    expect($(".ws-sidebar__home")).toBeNull();
  });

  it("sessions reattached by a window reload are mounted behind the home, hidden", async () => {
    // Listed before the shell mounts, as the restore does.
    await useTerminalSessions().openTab(X, X, () => {}, { type: "claude" });
    await mountShell({ home: true });
    onHome();
    expect(surface(X)).not.toBeNull();
    expect(visible(surface(X)!)).toBe(false);
    expect($('.ws-row[data-path="/r1.worktrees/fix"]')).not.toBeNull();
  });
});

describe("what stays mounted", () => {
  it("a terminal tab survives a trip to the home", async () => {
    await mountShell();
    await select(X);
    const tab = await openTab(X);
    const el = surface(X)!;
    expect(visible(el)).toBe(true);
    const sessionId = tab.sessionId;
    expect(sessionId).toBeGreaterThanOrEqual(0);
    $(`.ws-surface[data-scope="${X}"] .gw-vt-input`)!.focus();
    expect(useTerminalSessions().terminalFocused.value).toBe(true);
    // jsdom lays nothing out: a hidden host is given the size a browser gives it.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return visible(this) ? 640 : 0;
    });
    vi.mocked(terminalResize).mockClear();

    await goHome();
    onHome();
    expect(el.isConnected).toBe(true);
    expect(surface(X)).toBe(el);
    expect(visible(el)).toBe(false);
    expect(useTerminalSessions().tabsFor(X)[0].sessionId).toBe(sessionId);
    // No keystroke reaches it, and its size is not touched.
    expect(el.contains(document.activeElement)).toBe(false);
    expect(useTerminalSessions().terminalFocused.value).toBe(false);
    for (const f of resized) f();
    expect(terminalResize).not.toHaveBeenCalled();

    await select(X);
    expect(surface(X)).toBe(el);
    expect(visible(el)).toBe(true);
    expect(useTerminalSessions().tabsFor(X)[0].sessionId).toBe(sessionId);
  });

  it("Files tabs survive", async () => {
    await mountShell();
    await select(X);
    await choose("files");
    const fm = $(".fm-stub")!;
    expect(fm.dataset.shown).toBe("true");
    fakeFiles.tabs[X] = 2;
    fm.querySelector("input")!.focus();
    await goHome();
    expect($(".fm-stub")).toBe(fm);
    expect(fm.dataset.shown).toBe("false");
    expect(fm.contains(document.activeElement)).toBe(false);
    // Cmd+W on the home closes nothing.
    key({ key: "w", metaKey: true, ctrlKey: true });
    menu.actions!.closeTab();
    expect(fakeFiles.tabs[X]).toBe(2);
    await select(X);
    expect($(".fm-stub")).toBe(fm);
    expect(fm.dataset.shown).toBe("true");
    expect(fakeFiles.mounts).toEqual([X]);
  });

  it("the Integration view survives, not shown", async () => {
    await mountShell();
    await select(X);
    await choose("integration");
    await vi.waitFor(() => expect($(".im-stub")).not.toBeNull());
    const im = $(".im-stub")!;
    expect(im.dataset.shown).toBe("true");
    await goHome();
    expect($(".im-stub")).toBe(im);
    expect(im.dataset.shown).toBe("false");
    await select(X);
    expect($(".im-stub")).toBe(im);
    expect(im.dataset.shown).toBe("true");
  });
});

describe("nothing reads the selected task on the home", () => {
  it("feed entries of the task left stay unread until it is selected again", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    await mountShell();
    await select(X);
    const tab = await openTab(X, "claude");
    await goHome();
    // The agent blocks on X while the home shows: `shownScope` is null, so it is out of sight.
    handleHookEvent({ sessionId: tab.sessionId, event: "PermissionRequest", message: "Bash: ls" });
    const feed = useActivityFeed();
    feed.record({ kind: "ci-failed", repoPath: "/r1", taskPath: X, title: "CI", body: "" });
    window.dispatchEvent(new Event("focus"));
    await settle();
    const mine = () => feed.entries.value.filter((e) => e.taskPath === X);
    expect(mine().map((e) => e.kind)).toContain("blocked");
    expect(mine().every((e) => !e.read)).toBe(true);
    await select(X);
    expect(mine().every((e) => e.read)).toBe(true);
  });

  it("no watch, no restore-point read and no pane for the task left", async () => {
    await mountShell();
    await select(X);
    setPaneView(X, "help");
    await vi.waitFor(() => expect($(".ws-tree-pane")).not.toBeNull());
    await vi.waitFor(() => expect(watchRepoStart).toHaveBeenCalled());
    await goHome();
    expect($(".ws-tree-pane")).toBeNull();
    expect(watchRepoStop).toHaveBeenCalled();
    vi.mocked(watchRepoStart).mockClear();
    vi.mocked(snapshotList).mockClear();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(watchRepoStart).not.toHaveBeenCalled();
    expect(snapshotList).not.toHaveBeenCalled();
    // The pane is the task's: it is back with it.
    await select(X);
    await vi.waitFor(() => expect($(".ws-tree-pane")).not.toBeNull());
  });

  it("the freshness reads and the fetch poller stay silent", async () => {
    // Timers run with the real clock, and can be pushed past the poller's 30 s.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      await mountShell();
      await select(X);
      const reads = [getGitStatus, gitRepoState, gitAheadBehind, gitFetch].map((f) => vi.mocked(f as (...a: unknown[]) => unknown));
      const clear = () => reads.forEach((f) => f.mockClear());
      await vi.waitFor(() => expect(gitFetch).toHaveBeenCalled());
      await settle();
      // The task on screen: a tick fetches and reads again (what must stop below).
      clear();
      await vi.advanceTimersByTimeAsync(31_000);
      for (const f of reads) expect(f).toHaveBeenCalled();
      await goHome();
      clear();
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(65_000);
      for (const f of reads.filter((f) => f !== vi.mocked(gitAheadBehind))) expect(f).not.toHaveBeenCalled();
      // What each task will run into is shown on the home: read once on the focus, for each
      // task alike, and not again on a timer.
      const standings = vi.mocked(gitAheadBehind).mock.calls.map((c) => c.join(" "));
      expect(standings.length).toBeGreaterThan(0);
      expect(new Set(standings).size).toBe(standings.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a permission of the task left has no card in the centre, and Go to leaves the home", async () => {
    await mountShell();
    await select(X);
    const tab = await openTab(X, "claude");
    await goHome();
    await vi.waitFor(() => expect(perm.emit).not.toBeNull());
    perm.emit!({
      kind: "added",
      request: {
        requestId: "c".repeat(32),
        sessionId: tab.sessionId,
        toolName: "Bash",
        summary: { text: "ls", detail: null, lineCount: null, truncated: false },
        receivedAt: 1,
      },
    });
    await settle();
    onHome();
    expect($(".ws-perms")).toBeNull();
    expect($(".ws-frame-perms")).toBeNull();
    $(".ws-sidebar [data-requests-toggle]")!.click();
    await settle();
    onHome();
    $(".ws-requests__go")!.click();
    await settle();
    expect(useTasks().selected.value?.path).toBe(X);
    expect(container.querySelectorAll(".ws-frame-perms .ws-perm")).toHaveLength(1);
  });
});

describe("what leaves the home", () => {
  it("a new terminal and a mode shortcut do nothing there; a task clicked leaves it", async () => {
    await mountShell({ home: true });
    // Even should the flag of a focused terminal linger: no task, no session.
    useTerminalSessions().terminalFocused.value = true;
    key({ key: "t", code: "KeyT", ...(IS_MAC ? { metaKey: true } : { ctrlKey: true }) });
    await settle();
    useTerminalSessions().terminalFocused.value = false;
    key(IS_MAC ? { key: "2", code: "Digit2", ctrlKey: true, metaKey: true } : { key: "2", code: "Digit2", ctrlKey: true, shiftKey: true });
    await settle();
    onHome();
    expect(useTerminalSessions().liveCount()).toBe(0);
    expect(row(X)).not.toBeNull();
    await select(X);
    expect(useTasks().home.value).toBe(false);
    expect($(".ws-centre__head")).not.toBeNull();
    expect($(".ws-home-slot")).toBeNull();
    expect(localStorage.getItem(SELECTED_TASK_KEY)).toBe("t1");
  });

  it("the next-task shortcut and a click on a feed entry leave it", async () => {
    await mountShell({ home: true });
    // From no selection, the walk starts at the first row.
    key(IS_MAC ? { key: "ArrowDown", code: "ArrowDown", metaKey: true, altKey: true } : { key: "ArrowDown", code: "ArrowDown", ctrlKey: true, shiftKey: true });
    await settle();
    expect(useTasks().selected.value?.path).toBe("/r1");
    await goHome();
    useActivityFeed().record({ kind: "blocked", repoPath: "/r1", taskPath: X, title: "asks", body: "Fix" });
    await settle();
    $(".ws-sidebar [data-activity-toggle]")!.click();
    await settle();
    onHome();
    $(".ws-activity__row")!.click();
    await settle();
    expect(useTasks().selected.value?.path).toBe(X);
  });

  it("opening a repository on the home stays on the home", async () => {
    localStorage.setItem(SELECTED_TASK_KEY, "t1");
    world.listings["/r3"] = [entry("/r3", "main", true)];
    await mountShell({ home: true });
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
    await openRepoFromSidebar();
    await vi.waitFor(() => expect(row("/r3")).not.toBeNull());
    await settle();
    onHome();
    // Already open, picked again: still the home.
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
    await openRepoFromSidebar();
    onHome();
    expect(localStorage.getItem(SELECTED_TASK_KEY)).toBe("t1");
  });

  it("the home shown before an opened repository is listed: its main task is not selected", async () => {
    let list!: (v: ReturnType<typeof entry>[]) => void;
    vi.mocked(gitWorktreeList).mockImplementation((cwd) =>
      cwd === "/r3" ? new Promise((r) => (list = r)) : Promise.resolve(world.listings[cwd] ?? []),
    );
    await mountShell();
    await select(X);
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
    await openRepoFromSidebar();
    await goHome();
    list([entry("/r3", "main", true)]);
    await vi.waitFor(() => expect(row("/r3")).not.toBeNull());
    await settle();
    onHome();
    // Nor later, once a task is picked.
    await select(X);
    expect(useTasks().selected.value?.path).toBe(X);
  });

  it("closing a repository keeps the home and the stored key", async () => {
    localStorage.setItem(SELECTED_TASK_KEY, "t1");
    world.listings["/r3"] = [entry("/r3", "main", true)];
    const tabs = useRepoTabs();
    tabs.openTab("/r3");
    await mountShell({ home: true });
    tabs.closeTab(tabs.tabs.value.find((x) => x.path === "/r1")!.id);
    await settle();
    onHome();
    expect(useTasks().resumeTask.value).toBeNull();
    expect(localStorage.getItem(SELECTED_TASK_KEY)).toBe("t1");
  });

  it("archiving from the sidebar keeps the home", async () => {
    vi.mocked(worktreeHooksTrust).mockResolvedValue({ hooks: { setup: null, teardown: null, url: null }, hash: "h", trusted: true, repoRoot: "/r1" });
    vi.mocked(worktreeGuard).mockResolvedValue({
      untouchable: false, reasons: [], owned: true, recorded: true, teardown_required: false, branch: "task/fix", lock_reason: null, ignored: { count: 0, sample: [] },
    });
    vi.mocked(worktreeRemovePrepare).mockResolvedValue({ survivors: [], snapshot: { id: "s1" } as never });
    vi.mocked(worktreeRemove).mockImplementation(async () => {
      world.listings["/r1"] = [entry("/r1", "main", true)];
      world.registry = [task("t0", "/r1"), task("t1", X, { state: "archived", archivedAt: 1, removed: true, snapshotId: "s1" })];
      world.owned = [];
      return { branch_deleted: null, warnings: [] };
    });
    localStorage.setItem(SELECTED_TASK_KEY, "t1");
    await mountShell({ home: true });
    row(X)!.parentElement!.querySelector<HTMLElement>(".ws-row__more")!.click();
    await settle();
    row(X)!.parentElement!.querySelector<HTMLElement>('[data-action="archive"]')!.click();
    await settle();
    const dialog = () => document.querySelector<HTMLElement>(`[role=alertdialog][aria-label="${t("worktree.removeTitle", "fix")}"]`);
    await vi.waitFor(() => expect(dialog()?.querySelector<HTMLButtonElement>(".bm-btn--danger")?.disabled).toBe(false), { timeout: 5000 });
    dialog()!.querySelector<HTMLButtonElement>(".bm-btn--danger")!.click();
    await vi.waitFor(() => expect(dialog()).toBeNull(), { timeout: 5000 });
    await settle();
    expect(row(X)).toBeNull();
    onHome();
    expect(localStorage.getItem(SELECTED_TASK_KEY)).toBe("t1");
  });
});

describe("the home's view", () => {
  /** `/r1` on GitHub: `me` is known, the poll lists nothing, `requested` waits for your review. */
  function github(requested: unknown[] = []) {
    vi.mocked(gitRemoteInfo).mockResolvedValue({ provider: "github", url: "https://github.com/o/r1" } as never);
    vi.mocked(ghCurrentUser).mockResolvedValue("me");
    vi.mocked(ghListPrs).mockResolvedValue([]);
    vi.mocked(ghMyPrs).mockImplementation(async (repos) =>
      repos.map((repoPath) => ({ repoPath, authored: [], reviewRequested: requested as never, assigned: [], detailed: true, error: null })),
    );
  }
  const light812 = {
    number: 812, title: "Colleague's fix", state: "OPEN", author: "bob", branch: "", base: "", draft: false, createdAt: "2026-12-20T10:00:00Z",
    updatedAt: "2026-12-21T10:00:00Z", url: "https://github.com/o/r1/pull/812", additions: 0, deletions: 0, labels: [], assignees: [],
    reviewRequested: ["me"], reviewDecision: "", mergeStateStatus: "", checksRollup: "", commentCount: 0,
  };
  async function ask(sessionId: number, requestId = "d".repeat(32)) {
    await vi.waitFor(() => expect(perm.emit).not.toBeNull());
    perm.emit!({
      kind: "added",
      request: { requestId, sessionId, toolName: "Bash", summary: { text: "ls", detail: null, lineCount: null, truncated: false }, receivedAt: 1 },
    });
    await settle();
    return requestId;
  }
  const heading = () => $(".ws-home__title");

  it("the sidebar's Home row counts what waits at once; pull requests join once read", async () => {
    github([light812]);
    const mine = vi.mocked(ghMyPrs).getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vi.mocked(ghMyPrs).mockImplementation(async (...a) => (await held, mine(...a)));
    await mountShell();
    await select(X);
    const tab = await openTab(X, "claude");
    await ask(tab.sessionId);
    const badge = () => $(".ws-sidebar__home-badge");
    expect(badge()?.textContent?.trim()).toBe("1");
    release();
    await vi.waitFor(() => expect(badge()?.textContent?.trim()).toBe("2"));
    expect($(".ws-sidebar__home")!.getAttribute("aria-label")).toContain(twCount(2, "home.countOne", "home.countOther"));
  });

  it("an agent waiting on a permission is one item: its card, one in the badge, unread in the bell only", async () => {
    await mountShell();
    await select(X);
    const tab = await openTab(X, "claude");
    await goHome();
    await view();
    handleHookEvent({ sessionId: tab.sessionId, event: "PermissionRequest", message: "Bash: ls" });
    await settle();
    const kinds = () => [...container.querySelectorAll<HTMLElement>(".ws-home__item")].map((e) => e.dataset.kind);
    const badge = () => $(".ws-sidebar__home-badge")?.textContent?.trim();
    // Blocked with no card (yet): its line.
    expect(kinds()).toEqual(["agent"]);
    await ask(tab.sessionId);
    expect(kinds()).toEqual(["permission"]);
    expect(badge()).toBe("1");
    expect($(".ws-sidebar__activity-badge")?.textContent?.trim()).toBe("1");
    expect($('[data-section="since"]')).toBeNull();
  });

  it("Resume selects the remembered task", async () => {
    localStorage.setItem(SELECTED_TASK_KEY, "t1");
    await mountShell({ home: true });
    (await view()).querySelector<HTMLElement>(".ws-home__resume")!.click();
    await settle();
    expect(useTasks().selected.value?.path).toBe(X);
    expect($(".ws-centre__branch")!.textContent).toBe("Fix");
    expect($(".ws-home")).toBeNull();
  });

  it("the heading takes the focus at launch and on each return, out of the view that is hidden", async () => {
    await mountShell({ home: true });
    await view();
    await settle();
    expect(document.activeElement).toBe(heading());
    await select(X);
    await openTab(X);
    $(`.ws-surface[data-scope="${X}"] .gw-vt-input`)!.focus();
    await goHome();
    expect(document.activeElement).toBe(heading());
  });

  it("a dialog open while the home shows keeps the focus; its end gives it to the heading", async () => {
    await mountShell();
    await select(X);
    $(`.ws-body__rail [aria-label="${tw("rail.palette")}"]`)!.click();
    await vi.waitFor(() => expect(document.querySelector('[aria-modal="true"]')).not.toBeNull(), { timeout: 5000 });
    await settle();
    const modal = document.querySelector('[aria-modal="true"]')!;
    expect(modal.contains(document.activeElement)).toBe(true);
    await goHome();
    await view();
    await settle();
    expect(modal.contains(document.activeElement)).toBe(true);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    expect(document.activeElement).toBe(heading());
  });

  it("closing a repository on the home gives the focus to the heading", async () => {
    world.listings["/r3"] = [entry("/r3", "main", true)];
    useRepoTabs().openTab("/r3");
    await mountShell({ home: true });
    await view();
    await settle();
    const close = [...container.querySelectorAll<HTMLElement>(".ws-sidebar button")].find((b) => b.getAttribute("aria-label") === tw("closeRepoNamed", "r3"))!;
    close.focus();
    close.click();
    await vi.waitFor(() => expect(row("/r3")).toBeNull());
    await settle();
    onHome();
    expect(document.activeElement).toBe(heading());
  });

  it("opening another repository, never listed, keeps the home as it is", async () => {
    vi.mocked(gitWorktreeList).mockImplementation((cwd) => (cwd === "/r3" ? new Promise(() => {}) : Promise.resolve(world.listings[cwd] ?? [])));
    await mountShell({ home: true });
    const el = await view();
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
    await openRepoFromSidebar();
    expect($(".ws-home")).toBe(el);
    expect(el.querySelector(".ws-home__listing")!.textContent).toBe(tw("loadingTasks"));
    expect(el.querySelector('[data-section="quiet"]')).not.toBeNull();
  });

  it("answering a card on the home removes it from the Requests panel", async () => {
    await mountShell();
    await select(X);
    const tab = await openTab(X, "claude");
    await goHome();
    await view();
    const id = await ask(tab.sessionId);
    const card = () => $('.ws-home__item[data-kind="permission"]');
    expect(card()).not.toBeNull();
    expect($("[data-requests-toggle]")).not.toBeNull();
    // Allow is armed 400 ms after the card appears.
    await vi.waitFor(() => expect(card()!.querySelector(".ws-btn--primary")!.getAttribute("aria-disabled")).toBeNull());
    card()!.querySelector<HTMLElement>(".ws-btn--primary")!.click();
    await settle();
    expect(agentPermissionAnswer).toHaveBeenCalledWith(id, "allow", undefined);
    perm.emit!({ kind: "resolved", requestId: id });
    await settle();
    expect(card()).toBeNull();
    expect($("[data-requests-toggle]")).toBeNull();
    onHome();
  });

  it("an answer in the Requests panel removes the home card", async () => {
    await mountShell();
    await select(X);
    const tab = await openTab(X, "claude");
    await goHome();
    await view();
    const id = await ask(tab.sessionId);
    $("[data-requests-toggle]")!.click();
    await settle();
    const allow = () => $(".ws-requests .ws-perm .ws-btn--primary")!;
    await vi.waitFor(() => expect(allow().getAttribute("aria-disabled")).toBeNull());
    allow().click();
    await settle();
    perm.emit!({ kind: "resolved", requestId: id });
    await settle();
    expect($('.ws-home__item[data-kind="permission"]')).toBeNull();
    expect($(".ws-requests")).toBeNull();
  });

  it("Mark all as read clears the bell's badge", async () => {
    await mountShell({ home: true });
    await view();
    useActivityFeed().record({ kind: "ci-failed", repoPath: "/r1", taskPath: X, title: "CI", body: "" });
    await settle();
    expect($(".ws-sidebar__activity-badge")).not.toBeNull();
    $(".ws-home__mark-read")!.click();
    await settle();
    expect($(".ws-sidebar__activity-badge")).toBeNull();
    expect($('[data-section="since"]')).toBeNull();
  });

  it("the reading line until the first read has ended", async () => {
    let end!: (v: never[]) => void;
    github();
    vi.mocked(ghListPrs).mockImplementation(() => new Promise((r) => (end = r)));
    await mountShell({ home: true });
    await view();
    await vi.waitFor(() => expect(end).toBeDefined());
    expect($(".ws-home__notice")!.dataset.notice).toBe("reading");
    end([]);
    await settle();
    expect($(".ws-home__notice")).toBeNull();
  });

  it("a review hit opens the new-task dialog with the PR chosen", async () => {
    github([light812]);
    await mountShell({ home: true });
    await view();
    await vi.waitFor(() => expect($(".ws-home__make-task")).not.toBeNull());
    $(".ws-home__make-task")!.click();
    await vi.waitFor(() => {
      const chosen = document.querySelector('.ws-newtask__row[aria-selected="true"]');
      expect(chosen?.textContent).toContain("#812");
      expect(chosen?.textContent).toContain("Colleague's fix");
    }, { timeout: 5000 });
    onHome();
  });

  it("showing the home after a poll interval reads again", async () => {
    github();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await mountShell({ home: true });
      await vi.waitFor(() => expect(ghMyPrs).toHaveBeenCalledTimes(1));
      await settle();
      expect(ghListPrs).toHaveBeenCalledTimes(1);
      await select(X);
      await goHome();
      expect(ghListPrs).toHaveBeenCalledTimes(1);
      await select(X);
      vi.setSystemTime(Date.now() + 61_000);
      await goHome();
      expect(ghListPrs).toHaveBeenCalledTimes(2);
      await select(X);
      await goHome();
      expect(ghListPrs).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ways to the home", () => {
  const homeKey = () => key({ code: "Digit0", key: "0", metaKey: IS_MAC, ctrlKey: !IS_MAC });
  const homeRow = () => $(".ws-sidebar__home")!;

  it("Cmd+0 / Ctrl+0 from a task shows the home", async () => {
    await mountShell();
    await select(X);
    const ev = homeKey();
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    onHome();
  });

  it("on the home already, the shortcut and the row give the focus back to the heading", async () => {
    await mountShell({ home: true });
    await view();
    const heading = () => $(".ws-home__title");
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
    for (const go of [homeKey, () => homeRow().click()]) {
      row(X)!.focus();
      go();
      await settle();
      expect(document.activeElement).toBe(heading());
    }
    onHome();
  });

  it("from a focused terminal: Cmd+0 shows the home; Ctrl+0 elsewhere stays the terminal's", async () => {
    await mountShell();
    await select(X);
    await openTab(X);
    $(`.ws-surface[data-scope="${X}"] .gw-vt-input`)!.focus();
    expect(useTerminalSessions().terminalFocused.value).toBe(true);
    const ev = homeKey();
    await settle();
    expect(useTasks().home.value).toBe(IS_MAC);
    if (IS_MAC) expect(ev.defaultPrevented).toBe(true);
  });

  it("the palette's Go to Home shows the home", async () => {
    await mountShell();
    await select(X);
    key({ key: "k", metaKey: IS_MAC, ctrlKey: !IS_MAC });
    const entry = await vi.waitFor(() => {
      const el = [...document.querySelectorAll<HTMLElement>(".palette-item")].find((o) => o.textContent?.includes(tw("palette.home")));
      expect(el).toBeDefined();
      return el!;
    }, { timeout: 5000 });
    entry.click();
    await settle();
    onHome();
  });

  it("the sidebar row shows the home and is current", async () => {
    await mountShell();
    await select(X);
    expect(homeRow().hasAttribute("aria-current")).toBe(false);
    homeRow().click();
    await settle();
    onHome();
    expect(homeRow().getAttribute("aria-current")).toBe("page");
  });

  it("Cmd+1 still switches terminal tabs", async () => {
    await mountShell();
    await select(X);
    const first = await openTab(X);
    const second = await openTab(X);
    expect(useTerminalSessions().activeTabId(X)).toBe(second.id);
    $(`.ws-surface[data-scope="${X}"] .gw-vt-input`)!.focus();
    key({ key: "1", code: "Digit1", metaKey: IS_MAC, ctrlKey: !IS_MAC });
    await settle();
    expect(useTasks().home.value).toBe(false);
    expect(useTerminalSessions().activeTabId(X)).toBe(first.id);
  });
});
