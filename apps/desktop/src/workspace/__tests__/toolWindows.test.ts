import { describe, it, expect, vi } from "vitest";
import { ref } from "vue";
import { createToolWindows, setupTabOf, type ToolWindowDeps } from "../toolWindows";
import type { Task } from "../useTasks";
import type { WorktreeCreatedEvent } from "../../components/WorktreeManager.vue";

function task(path: string, repoPath = "/repo"): Task {
  return {
    repoPath,
    path,
    branch: "b",
    head: "abc",
    isMain: path === repoPath,
    isLocked: false,
    error: null,
    id: null,
    name: null,
    owned: false,
    dismissedPr: null,
  };
}

function fakeDeps(): ToolWindowDeps & { [K in keyof ToolWindowDeps]: ReturnType<typeof vi.fn> } {
  return {
    refreshTask: vi.fn(),
    selectTask: vi.fn(),
    openRepository: vi.fn(),
    loadBranches: vi.fn(async () => []),
    submoduleUpdates: vi.fn(async () => ({})),
    afterCreated: vi.fn(),
    taskAt: vi.fn(() => null),
    archive: vi.fn(),
    report: vi.fn(),
  } as never;
}

const A = task("/repo/.worktrees/a");
const B = task("/repo/.worktrees/b");

describe("createToolWindows", () => {
  it("show captures task.path as cwd", () => {
    const w = createToolWindows(fakeDeps());
    w.show("stash", A);
    expect(w.open.value).toEqual({ action: "stash", cwd: A.path, repoPath: "/repo" });
  });

  it("keeps the cwd it opened with", () => {
    const w = createToolWindows(fakeDeps());
    const selection = ref<Task>(A);
    w.show("tags", selection.value);
    selection.value = B;
    expect(w.open.value?.cwd).toBe(A.path);
  });

  it("stashRefresh refreshes the window's task", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("stash", A);
    w.handlers.stashRefresh();
    expect(deps.refreshTask).toHaveBeenCalledWith(A.path);
  });

  it("tagsRefresh refreshes the window's task", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("tags", A);
    w.handlers.tagsRefresh();
    expect(deps.refreshTask).toHaveBeenCalledWith(A.path);
  });

  it("worktreeOpenTab selects that task", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    w.handlers.worktreeOpenTab(B.path);
    expect(deps.selectTask).toHaveBeenCalledWith(B.path);
    expect(w.open.value).toBeNull();
  });

  it("worktreeMergeBack selects it in integration", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    w.handlers.worktreeMergeBack(B.path);
    expect(deps.selectTask).toHaveBeenCalledWith(B.path, "integration");
    expect(w.open.value).toBeNull();
  });

  it("worktreeOpenSetupLog selects it in session with the setup tab hint", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    w.handlers.worktreeOpenSetupLog(B.path);
    expect(deps.selectTask).toHaveBeenCalledWith(B.path, "session", "setup", undefined);
    expect(w.open.value).toBeNull();
  });

  it("worktreeOpenSetupLog passes the event's tab on", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    w.handlers.worktreeOpenSetupLog(B.path, 7);
    expect(deps.selectTask).toHaveBeenCalledWith(B.path, "session", "setup", 7);
  });

  it("worktreeRemove archives the task at that path and closes the window", () => {
    const deps = fakeDeps();
    deps.taskAt.mockReturnValue(B);
    let openWhenArchived: unknown = "unset";
    const w = createToolWindows(deps);
    deps.archive.mockImplementation(() => (openWhenArchived = w.open.value));
    w.show("worktrees", A);
    w.handlers.worktreeRemove(B.path);
    expect(deps.taskAt).toHaveBeenCalledWith(B.path);
    expect(deps.archive).toHaveBeenCalledWith(B);
    // Closed first: the archive's own confirmation does not stack under the manager.
    expect(openWhenArchived).toBeNull();
    expect(w.open.value).toBeNull();
    expect(deps.report).not.toHaveBeenCalled();
  });

  it("worktreeRemove refuses to archive the main checkout", () => {
    const deps = fakeDeps();
    deps.taskAt.mockReturnValue(task("/repo"));
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    w.handlers.worktreeRemove("/repo");
    expect(deps.archive).not.toHaveBeenCalled();
    expect(deps.report).toHaveBeenCalledWith(expect.stringMatching(/main/i));
  });

  it("worktreeRemove reports a path with no task", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    w.handlers.worktreeRemove("/elsewhere/x");
    expect(deps.archive).not.toHaveBeenCalled();
    expect(deps.report).toHaveBeenCalledWith(expect.stringContaining("/elsewhere/x"));
  });

  it("worktreeSetupScope is the task's own path, the given one when unlisted", () => {
    const deps = fakeDeps();
    deps.taskAt.mockImplementation((p: string) => (p === "/repo/.worktrees/b/" ? B : null));
    const w = createToolWindows(deps);
    expect(w.handlers.worktreeSetupScope("/repo/.worktrees/b/")).toBe(B.path);
    expect(w.handlers.worktreeSetupScope("/new/c")).toBe("/new/c");
  });

  it("submoduleOpenTab opens the submodule as a repository", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("submodules", A);
    w.handlers.submoduleOpenTab(`${A.path}/libs/x`);
    expect(deps.openRepository).toHaveBeenCalledWith(`${A.path}/libs/x`);
    expect(w.open.value).toBeNull();
  });

  it("worktreeCreated hands the payload to afterCreated", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    const e = { cwd: A.path, created: { path: "/repo/.worktrees/c" }, decision: {}, open: false } as unknown as WorktreeCreatedEvent;
    w.handlers.worktreeCreated(e);
    expect(deps.afterCreated).toHaveBeenCalledWith(e);
    expect(w.open.value).not.toBeNull();
  });

  it("worktreeCreated with the open flag closes the window", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    w.handlers.worktreeCreated({ cwd: A.path, created: {}, decision: {}, open: true } as unknown as WorktreeCreatedEvent);
    expect(w.open.value).toBeNull();
  });

  it("worktreeLoadBranches loads the window's repository branches", async () => {
    const deps = fakeDeps();
    const list = [{ name: "main" }];
    deps.loadBranches.mockResolvedValue(list);
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    await w.handlers.worktreeLoadBranches();
    expect(deps.loadBranches).toHaveBeenCalledWith("/repo");
    expect(w.branches.value).toEqual(list);
  });

  it("branches that arrive after the window changed are dropped", async () => {
    const deps = fakeDeps();
    let resolve!: (v: unknown) => void;
    deps.loadBranches.mockReturnValue(new Promise((r) => (resolve = r)));
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    const loading = w.handlers.worktreeLoadBranches();
    w.show("worktrees", task("/other", "/other"));
    resolve([{ name: "stale" }]);
    await loading;
    expect(w.branches.value).toEqual([]);
  });

  it("opening Submodules loads the update counts of its folder", async () => {
    const deps = fakeDeps();
    deps.submoduleUpdates.mockResolvedValue({ "libs/x": 2 });
    const w = createToolWindows(deps);
    w.show("submodules", A);
    await vi.waitFor(() => expect(w.updates.value).toEqual({ "libs/x": 2 }));
    expect(deps.submoduleUpdates).toHaveBeenCalledWith(A.path);
  });

  it("submoduleRefreshUpdates reloads the counts, empty on failure", async () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("submodules", A);
    deps.submoduleUpdates.mockRejectedValue(new Error("offline"));
    await w.handlers.submoduleRefreshUpdates();
    expect(w.updates.value).toEqual({});
  });

  it("close clears open", () => {
    const w = createToolWindows(fakeDeps());
    w.show("release-notes", A);
    w.close();
    expect(w.open.value).toBeNull();
  });
});

describe("setupTabOf", () => {
  const tabs = [
    { id: 1, type: "setup" as const },
    { id: 2, type: "shell" as const },
    { id: 3, type: "setup" as const },
  ];
  it("prefers the given tab when the task has it", () => {
    expect(setupTabOf(tabs, 1)?.id).toBe(1);
  });
  it("falls back to the newest setup tab", () => {
    expect(setupTabOf(tabs)?.id).toBe(3);
    expect(setupTabOf(tabs, 99)?.id).toBe(3);
  });
  it("finds nothing without a setup tab", () => {
    expect(setupTabOf([{ id: 2, type: "shell" as const }])).toBeUndefined();
  });
});
