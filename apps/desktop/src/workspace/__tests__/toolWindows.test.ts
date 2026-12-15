// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createToolWindows, setupTabOf, type ToolWindowDeps } from "../toolWindows";
import ToolWindows from "../ToolWindows.vue";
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
    archiveRefusal: vi.fn(() => null),
    report: vi.fn(),
    closed: vi.fn(),
  } as never;
}

/** The cwd each mounted TagsPanel stub received, in order. */
const tagsCwds = vi.hoisted(() => [] as string[]);
vi.mock("../../components/TagsPanel.vue", async () => {
  const { defineComponent, h: hh } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { cwd: { type: String, required: true }, hideCreate: Boolean },
      setup(props) {
        return () => {
          tagsCwds.push(props.cwd);
          return hh("div", { class: "tags-stub", "data-cwd": props.cwd });
        };
      },
    }),
  };
});

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
  tagsCwds.length = 0;
});

const A = task("/repo/.worktrees/a");
const B = task("/repo/.worktrees/b");

describe("createToolWindows", () => {
  it("show captures task.path as cwd", () => {
    const w = createToolWindows(fakeDeps());
    w.show("stash", A);
    expect(w.open.value).toEqual({ id: expect.any(Number), action: "stash", cwd: A.path, repoPath: "/repo", where: "modal" });
  });

  it("show defaults to modal, and keeps where", () => {
    const w = createToolWindows(fakeDeps());
    w.show("stash", A);
    expect(w.open.value?.where).toBe("modal");
    w.show("tags", A, "pane");
    expect(w.open.value?.where).toBe("pane");
  });

  it("close tells closed with the window; hide does not", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("tags", A, "pane");
    const opened = w.open.value;
    w.close();
    expect(w.open.value).toBeNull();
    expect(deps.closed).toHaveBeenCalledTimes(1);
    expect(deps.closed).toHaveBeenCalledWith(opened);
    w.show("tags", A, "pane");
    w.hide();
    expect(w.open.value).toBeNull();
    expect(deps.closed).toHaveBeenCalledTimes(1);
  });

  it("close with nothing open tells nothing", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.close();
    expect(deps.closed).not.toHaveBeenCalled();
  });

  it("a handler that leaves to a task tells closed, before selecting", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A, "pane");
    const opened = w.open.value;
    w.handlers.worktreeOpenTab(B.path);
    expect(deps.closed).toHaveBeenCalledTimes(1);
    expect(deps.closed).toHaveBeenCalledWith(opened);
    expect(deps.closed.mock.invocationCallOrder[0]).toBeLessThan(deps.selectTask.mock.invocationCallOrder[0]);
  });

  it("worktreeRemove and worktreeCreated (open) tell closed", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A, "pane");
    w.handlers.worktreeRemove(B.path);
    expect(deps.closed).toHaveBeenCalledTimes(1);
    w.show("worktrees", A, "pane");
    w.handlers.worktreeCreated({ open: true, cwd: B.path } as unknown as WorktreeCreatedEvent);
    expect(deps.closed).toHaveBeenCalledTimes(2);
  });

  it("worktreeCreated without open keeps the window", () => {
    const deps = fakeDeps();
    const w = createToolWindows(deps);
    w.show("worktrees", A, "pane");
    const opened = w.open.value;
    w.handlers.worktreeCreated({ open: false, cwd: B.path } as unknown as WorktreeCreatedEvent);
    expect(w.open.value).toEqual(opened);
    expect(deps.closed).not.toHaveBeenCalled();
    expect(deps.afterCreated).toHaveBeenCalledTimes(1);
  });

  it("the window keeps the cwd it opened with when the selection changes", async () => {
    const w = createToolWindows(fakeDeps());
    const selection = ref<Task>(A);
    const host = document.createElement("div");
    document.body.appendChild(host);
    // The parent re-renders with the selection, as WorkspaceBody does.
    app = createApp({
      render: () =>
        h("div", { "data-selected": selection.value.path }, [
          h(ToolWindows, { windows: w, where: "modal" }),
        ]),
    });
    app.mount(host);
    w.show("tags", selection.value);
    await vi.dynamicImportSettled();
    await nextTick();
    expect(host.querySelector(".tags-stub")?.getAttribute("data-cwd")).toBe(A.path);
    selection.value = B;
    await nextTick();
    expect(host.querySelector("[data-selected]")?.getAttribute("data-selected")).toBe(B.path);
    expect(host.querySelector(".tags-stub")?.getAttribute("data-cwd")).toBe(A.path);
    expect(tagsCwds.length).toBeGreaterThan(0);
    expect(tagsCwds.every((c) => c === A.path)).toBe(true);
  });

  it("ToolWindows renders only the windows of its where", async () => {
    const w = createToolWindows(fakeDeps());
    const paneHost = document.createElement("div");
    const modalHost = document.createElement("div");
    document.body.append(paneHost, modalHost);
    const a1 = createApp({ render: () => h(ToolWindows, { windows: w, where: "pane" }) });
    const a2 = createApp({ render: () => h(ToolWindows, { windows: w, where: "modal" }) });
    a1.mount(paneHost);
    a2.mount(modalHost);
    try {
      w.show("tags", A, "pane");
      await vi.dynamicImportSettled();
      await nextTick();
      expect(paneHost.querySelector(".tags-stub")).not.toBeNull();
      expect(modalHost.querySelector(".tags-stub")).toBeNull();
      w.show("tags", A);
      await vi.dynamicImportSettled();
      await nextTick();
      expect(paneHost.querySelector(".tags-stub")).toBeNull();
      expect(modalHost.querySelector(".tags-stub")).not.toBeNull();
    } finally {
      a1.unmount();
      a2.unmount();
    }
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

  it("worktreeRemove reports why the archive cannot run now, instead of doing nothing", () => {
    const deps = fakeDeps();
    deps.taskAt.mockReturnValue(B);
    deps.archiveRefusal.mockReturnValue("busy");
    const w = createToolWindows(deps);
    w.show("worktrees", A);
    w.handlers.worktreeRemove(B.path);
    expect(deps.archiveRefusal).toHaveBeenCalledWith(B);
    expect(deps.archive).not.toHaveBeenCalled();
    expect(deps.report).toHaveBeenCalledWith("busy");
    expect(w.open.value).toBeNull();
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

  describe("pane windows kept while hidden", () => {
    it("hide keeps a pane window; showing it again gives the same window back", () => {
      const w = createToolWindows(fakeDeps());
      w.show("stash", A, "pane");
      const first = w.open.value!;
      w.hide();
      expect(w.kept.value).toEqual([first]);
      w.show("stash", A, "pane");
      expect(w.open.value).toBe(first);
      expect(w.kept.value).toHaveLength(1);
    });

    it("a hidden window's handlers act on its own folder and close only it", () => {
      const deps = fakeDeps();
      const w = createToolWindows(deps);
      w.show("worktrees", A, "pane");
      const hidden = w.open.value!;
      w.hide();
      w.show("stash", B, "pane");
      const onScreen = w.open.value!;
      const on = w.handlersFor(hidden);
      on.worktreeCreated({ open: true, cwd: A.path } as unknown as WorktreeCreatedEvent);
      expect(deps.closed).toHaveBeenCalledWith(hidden);
      expect(deps.afterCreated).toHaveBeenCalledTimes(1);
      expect(w.open.value).toBe(onScreen);
      expect(w.kept.value).toEqual([onScreen]);
      w.handlersFor(onScreen).stashRefresh();
      expect(deps.refreshTask).toHaveBeenLastCalledWith(B.path);
    });

    it("a hidden window's branches land on it, not on the window on screen", async () => {
      const deps = fakeDeps();
      let resolve!: (v: unknown) => void;
      deps.loadBranches.mockReturnValue(new Promise((r) => (resolve = r)));
      const w = createToolWindows(deps);
      w.show("worktrees", A, "pane");
      const hidden = w.open.value!;
      const loading = w.handlersFor(hidden).worktreeLoadBranches();
      w.hide();
      w.show("worktrees", B, "pane");
      resolve([{ name: "main" }]);
      await loading;
      expect(w.branchesOf(hidden)).toEqual([{ name: "main" }]);
      expect(w.branches.value).toEqual([]);
    });

    it("close drops the window: shown again, it is a new one", () => {
      const w = createToolWindows(fakeDeps());
      w.show("stash", A, "pane");
      const first = w.open.value!;
      w.close(first);
      expect(w.kept.value).toEqual([]);
      w.show("stash", A, "pane");
      expect(w.open.value!.id).not.toBe(first.id);
    });

    it("closing an already closed window tells nothing", () => {
      const deps = fakeDeps();
      const w = createToolWindows(deps);
      w.show("stash", A, "pane");
      const first = w.open.value!;
      w.close(first);
      w.close(first);
      expect(deps.closed).toHaveBeenCalledTimes(1);
    });

    it("forgetExcept drops the windows of tasks no longer listed, untold", () => {
      const deps = fakeDeps();
      const w = createToolWindows(deps);
      w.show("stash", A, "pane");
      w.hide();
      w.show("tags", B, "pane");
      w.forgetExcept([B.path]);
      expect(w.kept.value.map((k) => k.cwd)).toEqual([B.path]);
      expect(w.paneWindowAt(A.path, "stash")).toBeNull();
      expect(w.paneWindowAt(B.path, "tags")).not.toBeNull();
      expect(deps.closed).not.toHaveBeenCalled();
    });

    it("a modal is never kept", () => {
      const w = createToolWindows(fakeDeps());
      w.show("stash", A);
      w.hide();
      expect(w.kept.value).toEqual([]);
    });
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
