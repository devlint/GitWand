import { describe, it, expect, vi } from "vitest";
import { ref, nextTick, shallowReactive, watch } from "vue";
import type { BlockedState } from "../../composables/useRepoAdmission";
import { useFileExplorer } from "../../composables/useFileExplorer";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import type { WorktreeEntry } from "../../utils/backend";
import type { TasksSnapshot, TaskEntry } from "../../utils/backend-tasks";
import {
  createTasks,
  tasksFromWorktrees,
  fallbackTask,
  taskGroup,
  resolveSelection,
  goneTasks,
  SELECTED_TASK_KEY,
  hasOpenWork,
  type TaskGroup,
} from "../useTasks";

function entry(path: string, over: Partial<WorktreeEntry> = {}): WorktreeEntry {
  return {
    path,
    branch: "",
    head: "abcdef1234567",
    is_main: false,
    is_locked: false,
    lock_reason: null,
    is_bare: false,
    is_prunable: false,
    prunable_reason: null,
    ...over,
  };
}

function memoryStorage() {
  const m = new Map<string, string>();
  const setItem = vi.fn((k: string, v: string) => void m.set(k, v));
  return {
    map: m,
    setItem,
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    removeItem: (k: string) => void m.delete(k),
  };
}

function setup(
  repos: { path: string; name: string }[],
  listing: Record<string, WorktreeEntry[] | Error>,
  stored?: string,
  withSessions: string[] = [],
  sync: (repoPath: string, listed: string[]) => Promise<TasksSnapshot> = async () => {
    throw new Error("no registry");
  },
  startOnHome?: boolean,
  access?: Parameters<typeof createTasks>[0]["access"],
) {
  const storage = memoryStorage();
  if (stored) storage.map.set(SELECTED_TASK_KEY, stored);
  const reposRef = ref(repos);
  const list = vi.fn(async (p: string) => {
    const r = listing[p];
    if (r instanceof Error) throw r;
    return r ?? [];
  });
  const disposeScope = vi.fn(async (_p: string) => {});
  const sessions = new Set(withSessions);
  const hasSessions = (p: string) => sessions.has(p);
  /** The folders with terminals, by the repository they were opened in. */
  const held = shallowReactive(new Map<string, string>());
  const remember = vi.fn();
  const report = vi.fn((_text: string) => {});
  const syncSpy = vi.fn(sync);
  const registry = {
    rename: vi.fn(async (_cwd: string, _id: string, _name: string | null) => {}),
    archive: vi.fn(async (_cwd: string, _id: string) => {}),
    restore: vi.fn(async (_cwd: string, _id: string) => {}),
    forget: vi.fn(async (_cwd: string, _id: string) => {}),
    dismissPr: vi.fn(async (_cwd: string, _id: string, _n: number) => {}),
  };
  const tasks = createTasks({
    repos: reposRef,
    list,
    disposeScope,
    hasSessions: (p) => hasSessions(p) || held.has(p),
    held: (repo) => [...held].filter(([, r]) => r === repo).map(([p]) => p),
    remember,
    storage,
    emptyMessage: () => "EMPTY",
    sync: syncSpy,
    report,
    registry,
    startOnHome,
    access,
  });
  return { tasks, repos: reposRef, list, disposeScope, storage, listing, sessions, held, remember, report, syncSpy, registry };
}

const noRegistry = { rename: async () => {}, archive: async () => {}, restore: async () => {}, forget: async () => {}, dismissPr: async () => {} };
const paths = (g: TaskGroup) => g.tasks.map((t) => t.path);

describe("pure helpers", () => {
  it("tasksFromWorktrees normalises a detached branch to an empty string", () => {
    const [t] = tasksFromWorktrees("/r", [entry("/r", { is_main: true, branch: "(detached HEAD)" })]);
    expect(t.branch).toBe("");
    expect(t.head).toBe("abcdef1234567");
  });

  it("tasksFromWorktrees treats a main path differing by a trailing slash as the repository", () => {
    const [t] = tasksFromWorktrees("/r", [entry("/r/", { is_main: true })]);
    expect(t.path).toBe("/r");
  });

  it("tasksFromWorktrees keeps the tab's spelling for a Windows main path listed with forward slashes", () => {
    const tasks = tasksFromWorktrees("C:\\Users\\x\\r", [
      entry("C:/Users/x/r", { is_main: true }),
      entry("C:/Users/x/r.worktrees/t"),
    ]);
    expect(tasks.map((t) => t.path)).toEqual(["C:\\Users\\x\\r", "C:/Users/x/r.worktrees/t"]);
  });

  it("resolveSelection and goneTasks", () => {
    const g: TaskGroup[] = [
      taskGroup("/a", "a", [fallbackTask("/a", null)]),
      taskGroup("/b", "b", [fallbackTask("/b", null)]),
    ];
    expect(resolveSelection(g, "/b", null)).toBe("/b");
    expect(resolveSelection(g, "/x", "/b")).toBe("/b");
    expect(resolveSelection(g, "/x", "/zz")).toBe("/a");
    expect(resolveSelection([], "/x", null)).toBeNull();
    expect(goneTasks(g, [g[1]])).toEqual(["/a"]);
  });
});

describe("createTasks", () => {
  it("groups by repository in the order of the open repositories, main worktree first", async () => {
    const { tasks } = setup(
      [
        { path: "/b", name: "b" },
        { path: "/a", name: "a" },
      ],
      {
        "/a": [entry("/a", { is_main: true, branch: "main" })],
        "/b": [entry("/b-wt", { branch: "x" }), entry("/b", { is_main: true, branch: "main" })],
      },
    );
    await tasks.refreshAll();
    expect(tasks.groups.value.map((g) => g.repoPath)).toEqual(["/b", "/a"]);
    expect(paths(tasks.groups.value[0])).toEqual(["/b", "/b-wt"]);
    expect(tasks.groups.value[0].tasks[1].repoPath).toBe("/b");
  });

  it("leaves out bare and prunable worktrees, whose tasks the registry keeps", async () => {
    const { tasks, syncSpy } = setup([{ path: "/a", name: "a" }], {
      "/a": [
        entry("/a", { is_main: true }),
        entry("/a-bare", { is_bare: true }),
        entry("/a-gone", { is_prunable: true }),
        entry("/a-ok"),
      ],
    });
    await tasks.refreshAll();
    expect(paths(tasks.groups.value[0])).toEqual(["/a", "/a-ok"]);
    // The disk may not be connected: dropped from the registry, the task would lose its name.
    expect(syncSpy).toHaveBeenCalledWith("/a", ["/a", "/a-gone", "/a-ok"]);
  });

  it("a task whose disk comes back has the name it had", async () => {
    // As the backend does: an active task that is not in the listing is dropped.
    let kept = [reg("/r"), reg("/r-wt", { name: "Fix login" })];
    const { tasks, listing } = setup([{ path: "/r", name: "r" }], { "/r": [entry("/r", { is_main: true }), entry("/r-wt")] }, undefined, [], async (_r, listed) => {
      kept = kept.filter((e) => listed.includes(e.path));
      for (const p of listed) if (!kept.some((e) => e.path === p)) kept.push(reg(p));
      return snap(kept);
    });
    await tasks.refreshAll();
    const wt = () => tasks.groups.value[0].tasks.find((t) => t.path === "/r-wt");
    const there = wt();
    expect(there?.name).toBe("Fix login");
    listing["/r"] = [entry("/r", { is_main: true }), entry("/r-wt", { is_prunable: true })];
    await tasks.refreshAll();
    expect(wt()).toBeUndefined();
    listing["/r"] = [entry("/r", { is_main: true }), entry("/r-wt")];
    await tasks.refreshAll();
    expect(wt()).toEqual(there);
  });

  it("a listing that fails keeps the group with one task carrying the error", async () => {
    const { tasks } = setup([{ path: "/r", name: "r" }], { "/r": new Error("boom") });
    await expect(tasks.refresh("/r")).resolves.toBeUndefined();
    expect(tasks.groups.value[0].tasks).toMatchObject([{ path: "/r", isMain: true, error: "boom" }]);
  });

  it("a first listing with no usable entry keeps the group with the repository itself, saying so", async () => {
    // A bare repository, for instance: its only entry is left out.
    const { tasks } = setup([{ path: "/r", name: "r" }], { "/r": [entry("/r", { is_main: true, is_bare: true })] });
    await tasks.refreshAll();
    expect(tasks.groups.value[0].tasks).toMatchObject([{ path: "/r", isMain: true, branch: "", error: "EMPTY" }]);
  });

  it("an empty first listing's message is cleared by a listing with usable entries", async () => {
    const { tasks, listing, disposeScope } = setup([{ path: "/r", name: "r" }], { "/r": [] });
    await tasks.refreshAll();
    expect(tasks.groups.value[0].tasks[0].error).toBe("EMPTY");
    listing["/r"] = [entry("/r", { is_main: true, branch: "main" }), entry("/wt")];
    await tasks.refresh("/r");
    expect(tasks.groups.value[0].tasks).toMatchObject([
      { path: "/r", branch: "main", error: null },
      { path: "/wt", error: null },
    ]);
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("selection: the stored path when it still exists", async () => {
    const { tasks } = setup(
      [{ path: "/a", name: "a" }],
      { "/a": [entry("/a", { is_main: true }), entry("/a-wt")] },
      "/a-wt",
    );
    await tasks.refreshAll();
    expect(tasks.selected.value?.path).toBe("/a-wt");
  });

  it("selection: first task when nothing is stored", async () => {
    const { tasks } = setup(
      [{ path: "/a", name: "a" }],
      { "/a": [entry("/a-wt"), entry("/a", { is_main: true })] },
    );
    expect(tasks.selected.value).toBeNull();
    await tasks.refreshAll();
    expect(tasks.selected.value?.path).toBe("/a");
  });

  it("selection: a worktree that disappears hands over to its repository's main worktree, and its sessions are disposed", async () => {
    const { tasks, listing, disposeScope, storage } = setup([{ path: "/r", name: "r" }], {
      "/r": [entry("/r", { is_main: true }), entry("/wt")],
    });
    await tasks.refreshAll();
    tasks.select("/wt");
    await vi.waitFor(() => expect(tasks.selected.value?.path).toBe("/wt"));
    listing["/r"] = [entry("/r", { is_main: true })];
    await tasks.refresh("/r");
    expect(tasks.selected.value?.path).toBe("/r");
    expect(disposeScope).toHaveBeenCalledTimes(1);
    expect(disposeScope).toHaveBeenCalledWith("/wt");
    expect(storage.map.get(SELECTED_TASK_KEY)).toBe("/r");
  });

  it("select refreshes the task's repository, unless told its listing is fresh", async () => {
    const { tasks, list } = setup([{ path: "/r", name: "r" }], {
      "/r": [entry("/r", { is_main: true }), entry("/wt")],
    });
    await tasks.refreshAll();
    list.mockClear();
    tasks.select("/wt", { refresh: false });
    expect(tasks.selected.value?.path).toBe("/wt");
    expect(list).not.toHaveBeenCalled();
    tasks.select("/r");
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith("/r");
  });

  it("a task that merely moves is not disposed", async () => {
    const { tasks, listing, disposeScope } = setup([{ path: "/r", name: "r" }], {
      "/r": [entry("/r", { is_main: true }), entry("/a"), entry("/b")],
    });
    await tasks.refreshAll();
    listing["/r"] = [entry("/r", { is_main: true }), entry("/b"), entry("/a")];
    await tasks.refresh("/r");
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("closing a repository removes its group, disposes each of its tasks' sessions, and reselects", async () => {
    const { tasks, repos, disposeScope } = setup(
      [
        { path: "/a", name: "a" },
        { path: "/b", name: "b" },
      ],
      {
        "/a": [entry("/a", { is_main: true })],
        "/b": [entry("/b", { is_main: true }), entry("/elsewhere/wt")],
      },
      "/elsewhere/wt",
    );
    await tasks.refreshAll();
    expect(tasks.selected.value?.path).toBe("/elsewhere/wt");
    repos.value = [{ path: "/a", name: "a" }];
    await nextTick();
    await vi.waitFor(() => expect(disposeScope).toHaveBeenCalledTimes(2));
    expect(disposeScope.mock.calls.map((c) => c[0]).sort()).toEqual(["/b", "/elsewhere/wt"]);
    expect(tasks.groups.value.map((g) => g.repoPath)).toEqual(["/a"]);
    expect(tasks.selected.value?.path).toBe("/a");
  });

  it("a repository that is opened gets a group", async () => {
    const { tasks, repos } = setup([{ path: "/a", name: "a" }], {
      "/a": [entry("/a", { is_main: true })],
      "/n": [entry("/n", { is_main: true })],
    });
    await tasks.refreshAll();
    repos.value = [...repos.value, { path: "/n", name: "n" }];
    await nextTick();
    await vi.waitFor(() => expect(tasks.groups.value.map((g) => g.repoPath)).toEqual(["/a", "/n"]));
  });

  it("select persists under SELECTED_TASK_KEY and refreshes that repository", async () => {
    const { tasks, list, storage } = setup(
      [
        { path: "/a", name: "a" },
        { path: "/b", name: "b" },
      ],
      {
        "/a": [entry("/a", { is_main: true })],
        "/b": [entry("/b", { is_main: true })],
      },
    );
    await tasks.refreshAll();
    list.mockClear();
    tasks.select("/b");
    expect(storage.map.get(SELECTED_TASK_KEY)).toBe("/b");
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith("/b");
  });

  it("a slower earlier refresh does not overwrite a later one", async () => {
    const storage = memoryStorage();
    const slow = { resolve: (_: WorktreeEntry[]) => {} };
    let call = 0;
    const list = vi.fn((_p: string) => {
      call++;
      if (call === 1) return new Promise<WorktreeEntry[]>((r) => (slow.resolve = r));
      return Promise.resolve([entry("/r", { is_main: true }), entry("/new")]);
    });
    const tasks = createTasks({
      repos: ref([{ path: "/r", name: "r" }]),
      list,
      disposeScope: async () => {},
      hasSessions: () => false,
      storage,
      emptyMessage: () => "EMPTY",
      sync: async () => {
        throw new Error("no registry");
      },
      registry: noRegistry,
    });
    const first = tasks.refresh("/r");
    await tasks.refresh("/r");
    slow.resolve([entry("/r", { is_main: true })]);
    await first;
    expect(paths(tasks.groups.value[0])).toEqual(["/r", "/new"]);
  });

  describe("refresh resolves on the latest listing", () => {
    /** Each list call waits for the test: `calls[i].resolve(...)` / `.reject(...)`. */
    function held(repos = [{ path: "/r", name: "r" }]) {
      const calls: Array<{ resolve: (v: WorktreeEntry[]) => void; reject: (e: Error) => void }> = [];
      const list = vi.fn(
        (_p: string) => new Promise<WorktreeEntry[]>((resolve, reject) => calls.push({ resolve, reject })),
      );
      const reposRef = ref(repos);
      const tasks = createTasks({
        repos: reposRef,
        list,
        disposeScope: async () => {},
        hasSessions: () => false,
        storage: memoryStorage(),
        emptyMessage: () => "EMPTY",
        sync: async () => {
          throw new Error("no registry");
        },
        registry: noRegistry,
      });
      return { tasks, calls, repos: reposRef };
    }
    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    const track = (p: Promise<void>) => {
      const state = { done: false };
      void p.then(() => (state.done = true));
      return state;
    };

    it("a refresh superseded while pending resolves only once the newer listing is applied", async () => {
      const { tasks, calls } = held();
      const first = track(tasks.refresh("/r"));
      const second = tasks.refresh("/r");
      calls[0].resolve([entry("/r", { is_main: true })]);
      await flush();
      expect(first.done).toBe(false);
      calls[1].resolve([entry("/r", { is_main: true }), entry("/new")]);
      await second;
      await flush();
      expect(first.done).toBe(true);
      expect(paths(tasks.groups.value[0])).toEqual(["/r", "/new"]);
    });

    it("a superseded refresh whose listing returns after the newer one was applied resolves at once", async () => {
      const { tasks, calls } = held();
      const first = track(tasks.refresh("/r"));
      const second = tasks.refresh("/r");
      calls[1].resolve([entry("/r", { is_main: true }), entry("/new")]);
      await second;
      calls[0].resolve([entry("/r", { is_main: true })]);
      await flush();
      expect(first.done).toBe(true);
      expect(paths(tasks.groups.value[0])).toEqual(["/r", "/new"]);
    });

    it("a superseded refresh resolves when its successor fails", async () => {
      const { tasks, calls } = held();
      const first = track(tasks.refresh("/r"));
      const second = tasks.refresh("/r");
      calls[0].resolve([entry("/r", { is_main: true })]);
      calls[1].reject(new Error("boom"));
      await second;
      await flush();
      expect(first.done).toBe(true);
    });

    it("a chain of supersessions all resolve when the last listing lands", async () => {
      const { tasks, calls } = held();
      const a = track(tasks.refresh("/r"));
      const b = track(tasks.refresh("/r"));
      const c = tasks.refresh("/r");
      calls[0].resolve([entry("/r", { is_main: true })]);
      calls[1].resolve([entry("/r", { is_main: true })]);
      await flush();
      expect(a.done || b.done).toBe(false);
      calls[2].resolve([entry("/r", { is_main: true }), entry("/c")]);
      await c;
      await flush();
      expect(a.done && b.done).toBe(true);
    });

    it("a refresh pending when its repository is closed still resolves", async () => {
      const { tasks, calls, repos } = held();
      const first = track(tasks.refresh("/r"));
      const second = track(tasks.refresh("/r"));
      calls[0].resolve([entry("/r", { is_main: true })]);
      await flush();
      repos.value = [];
      await flush();
      expect(first.done).toBe(true);
      calls[1].resolve([entry("/r", { is_main: true })]);
      await flush();
      expect(second.done).toBe(true);
      expect(tasks.groups.value).toEqual([]);
    });
  });

  it("a listing that fails after a successful one keeps the tasks, marks the main task with the error and disposes nothing", async () => {
    const { tasks, listing, disposeScope } = setup(
      [{ path: "/r", name: "r" }],
      { "/r": [entry("/r", { is_main: true }), entry("/wt")] },
      "/wt",
    );
    await tasks.refreshAll();
    listing["/r"] = new Error("locked");
    await tasks.refresh("/r");
    expect(paths(tasks.groups.value[0])).toEqual(["/r", "/wt"]);
    expect(tasks.groups.value[0].tasks.map((t) => t.error)).toEqual(["locked", null]);
    expect(disposeScope).not.toHaveBeenCalled();
    expect(tasks.selected.value?.path).toBe("/wt");
    listing["/r"] = [];
    await tasks.refresh("/r");
    expect(tasks.groups.value[0].tasks[0].error).toBe("EMPTY");
    expect(paths(tasks.groups.value[0])).toEqual(["/r", "/wt"]);
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("the next successful listing clears the error", async () => {
    const { tasks, listing } = setup([{ path: "/r", name: "r" }], {
      "/r": [entry("/r", { is_main: true })],
    });
    await tasks.refreshAll();
    listing["/r"] = new Error("boom");
    await tasks.refresh("/r");
    expect(tasks.groups.value[0].tasks[0].error).toBe("boom");
    listing["/r"] = [entry("/r", { is_main: true })];
    await tasks.refresh("/r");
    expect(tasks.groups.value[0].tasks[0].error).toBeNull();
  });

  it("a listing that fails twice then drops a worktree on success disposes only that worktree", async () => {
    const { tasks, listing, disposeScope } = setup([{ path: "/r", name: "r" }], {
      "/r": [entry("/r", { is_main: true }), entry("/a"), entry("/b")],
    });
    await tasks.refreshAll();
    listing["/r"] = new Error("x");
    await tasks.refresh("/r");
    await tasks.refresh("/r");
    expect(disposeScope).not.toHaveBeenCalled();
    listing["/r"] = [entry("/r", { is_main: true }), entry("/a")];
    await tasks.refresh("/r");
    expect(disposeScope.mock.calls).toEqual([["/b"]]);
  });

  it("a fallback task replaced by the real main worktree is not disposed", async () => {
    const { tasks, listing, disposeScope } = setup([{ path: "/r", name: "r" }], {
      "/r": new Error("boom"),
    });
    await tasks.refreshAll();
    listing["/r"] = [entry("/r/", { is_main: true, branch: "main" })];
    await tasks.refresh("/r");
    expect(tasks.groups.value[0].tasks).toMatchObject([{ path: "/r", branch: "main", error: null }]);
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("a fallback task with sessions keeps its path when the first successful listing spells the main worktree otherwise", async () => {
    // A symlinked folder: the tab is on the link, git prints the real path.
    const { tasks, listing, disposeScope } = setup([{ path: "/link", name: "r" }], { "/link": new Error("boom") }, undefined, [
      "/link",
    ]);
    await tasks.refreshAll();
    listing["/link"] = [entry("/real", { is_main: true, branch: "main" }), entry("/wt")];
    await tasks.refresh("/link");
    expect(paths(tasks.groups.value[0])).toEqual(["/link", "/wt"]);
    expect(tasks.groups.value[0].tasks[0]).toMatchObject({ branch: "main", error: null });
    expect(tasks.selected.value?.path).toBe("/link");
    expect(disposeScope).not.toHaveBeenCalled();
    // And on every later listing.
    await tasks.refresh("/link");
    expect(paths(tasks.groups.value[0])).toEqual(["/link", "/wt"]);
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("a main task with sessions keeps its spelling when a later listing re-spells it", async () => {
    const { tasks, listing, disposeScope } = setup([{ path: "/r", name: "r" }], { "/r": [entry("/r", { is_main: true, branch: "main" })] }, undefined, ["/r"]);
    await tasks.refreshAll();
    listing["/r"] = [entry("/private/r", { is_main: true, branch: "main" })];
    await tasks.refresh("/r");
    expect(paths(tasks.groups.value[0])).toEqual(["/r"]);
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("a main task with only Files tabs (no terminal) keeps its spelling too: hasOpenWork counts both", async () => {
    const explorer = useFileExplorer();
    expect(hasOpenWork("/only-files")).toBe(false);
    // The read did not create an entry.
    expect(explorer.hasTabs("/only-files")).toBe(false);
    explorer.tabsFor("/only-files").push({ id: 1, path: "a.ts", content: "", originalContent: "", pinned: true, binary: false, loading: false });
    try {
      expect(hasOpenWork("/only-files")).toBe(true);
      expect(useTerminalSessions().activeTabId("/only-files")).toBeNull();
      const listing: Record<string, WorktreeEntry[]> = { "/only-files": [entry("/only-files", { is_main: true, branch: "main" })] };
      const disposeScope = vi.fn(async (_p: string) => {});
      // What `useTasks()` injects as `hasSessions`.
      const wired = createTasks({
        repos: ref([{ path: "/only-files", name: "r" }]),
        list: async (p: string) => listing[p],
        disposeScope,
        hasSessions: hasOpenWork,
        storage: memoryStorage(),
        emptyMessage: () => "EMPTY",
        sync: async () => {
          throw new Error("no registry");
        },
        report: () => {},
        registry: noRegistry,
      });
      await wired.refreshAll();
      listing["/only-files"] = [entry("/private/only-files", { is_main: true, branch: "main" })];
      await wired.refresh("/only-files");
      expect(paths(wired.groups.value[0])).toEqual(["/only-files"]);
      expect(disposeScope).not.toHaveBeenCalled();
    } finally {
      explorer.disposeRepo("/only-files");
    }
  });

  it("without sessions, the main task takes the listing's spelling", async () => {
    const { tasks, listing } = setup([{ path: "/link", name: "r" }], { "/link": new Error("boom") });
    await tasks.refreshAll();
    listing["/link"] = [entry("/real", { is_main: true, branch: "main" })];
    await tasks.refresh("/link");
    expect(paths(tasks.groups.value[0])).toEqual(["/real"]);
  });

  it("a Windows repository whose listing spells the main path differently is one task, not two", async () => {
    const repo = "C:\\Users\\x\\r";
    const { tasks, listing, disposeScope } = setup([{ path: repo, name: "r" }], { [repo]: new Error("boom") });
    await tasks.refreshAll();
    listing[repo] = [entry("c:/users/x/r/", { is_main: true, branch: "main" })];
    await tasks.refresh(repo);
    expect(tasks.groups.value[0].tasks).toMatchObject([{ path: repo, branch: "main", error: null }]);
    expect(tasks.selected.value?.path).toBe(repo);
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("select ignores a path that is in no group", async () => {
    const { tasks, storage, list } = setup([{ path: "/a", name: "a" }], {
      "/a": [entry("/a", { is_main: true }), entry("/wt")],
    });
    await tasks.refreshAll();
    tasks.select("/wt");
    list.mockClear();
    tasks.select("/nowhere");
    expect(tasks.selected.value?.path).toBe("/wt");
    expect(storage.map.get(SELECTED_TASK_KEY)).toBe("/wt");
    expect(list).not.toHaveBeenCalled();
  });

  it("a worktree two repositories list is selected in the group it was picked in, which survives a refresh", async () => {
    const { tasks } = setup(
      [
        { path: "/a", name: "a" },
        { path: "/b", name: "b" },
      ],
      { "/a": [entry("/a", { is_main: true }), entry("/wt")], "/b": [entry("/b", { is_main: true }), entry("/wt")] },
    );
    await tasks.refreshAll();
    tasks.select("/wt", { repoPath: "/b" });
    expect(tasks.selected.value).toMatchObject({ path: "/wt", repoPath: "/b" });
    await tasks.refreshAll();
    expect(tasks.selected.value).toMatchObject({ path: "/wt", repoPath: "/b" });
    // A repository that does not list the path is ignored: the first group that does.
    tasks.select("/wt", { repoPath: "/nowhere" });
    expect(tasks.selected.value).toMatchObject({ path: "/wt", repoPath: "/a" });
  });

  it("a stored worktree two repositories list (no repository stored) resolves to the first group", async () => {
    const { tasks } = setup(
      [
        { path: "/a", name: "a" },
        { path: "/b", name: "b" },
      ],
      { "/a": [entry("/a", { is_main: true }), entry("/wt")], "/b": [entry("/b", { is_main: true }), entry("/wt")] },
      "/wt",
    );
    await tasks.refreshAll();
    expect(tasks.selected.value).toMatchObject({ path: "/wt", repoPath: "/a" });
  });

  it("a listing that fails at startup does not overwrite the stored selection", async () => {
    const { tasks, storage, listing } = setup(
      [
        { path: "/a", name: "a" },
        { path: "/b", name: "b" },
      ],
      { "/a": [entry("/a", { is_main: true })], "/b": new Error("boom") },
      "/b-wt",
    );
    await tasks.refreshAll();
    await tasks.refresh("/a");
    expect(storage.map.get(SELECTED_TASK_KEY)).toBe("/b-wt");
    listing["/b"] = [entry("/b", { is_main: true }), entry("/b-wt")];
    await tasks.refresh("/b");
    expect(tasks.selected.value?.path).toBe("/b-wt");
    expect(storage.map.get(SELECTED_TASK_KEY)).toBe("/b-wt");
  });

  it("a hanging listing does not stop the others from applying", async () => {
    const { tasks, list } = setup(
      [
        { path: "/a", name: "a" },
        { path: "/b", name: "b" },
      ],
      { "/b": [entry("/b", { is_main: true })] },
    );
    list.mockImplementation((p: string) =>
      p === "/a" ? new Promise<WorktreeEntry[]>(() => {}) : Promise.resolve([entry("/b", { is_main: true })]),
    );
    void tasks.refreshAll();
    await vi.waitFor(() => expect(tasks.groups.value.map((g) => g.repoPath)).toEqual(["/b"]));
    expect(tasks.selected.value?.path).toBe("/b");
  });

  it("an earlier refresh that fails last does not overwrite a later success", async () => {
    const storage = memoryStorage();
    const slow = { reject: (_: Error) => {} };
    let call = 0;
    const list = vi.fn((_p: string) => {
      call++;
      if (call === 1) return new Promise<WorktreeEntry[]>((_, rej) => (slow.reject = rej));
      return Promise.resolve([entry("/r", { is_main: true }), entry("/new")]);
    });
    const tasks = createTasks({
      repos: ref([{ path: "/r", name: "r" }]),
      list,
      disposeScope: async () => {},
      hasSessions: () => false,
      storage,
      emptyMessage: () => "EMPTY",
      sync: async () => {
        throw new Error("no registry");
      },
      registry: noRegistry,
    });
    const first = tasks.refresh("/r");
    await tasks.refresh("/r");
    slow.reject(new Error("late"));
    await first;
    expect(paths(tasks.groups.value[0])).toEqual(["/r", "/new"]);
    expect(tasks.groups.value[0].tasks.every((t) => t.error === null)).toBe(true);
  });

  it("a refresh that resolves after its repository was closed is dropped", async () => {
    const { tasks, repos, list } = setup([{ path: "/a", name: "a" }], {});
    let done: (e: WorktreeEntry[]) => void = () => {};
    list.mockImplementation(() => new Promise<WorktreeEntry[]>((r) => (done = r)));
    const p = tasks.refresh("/a");
    repos.value = [];
    done([entry("/a", { is_main: true })]);
    await p;
    expect(tasks.groups.value).toEqual([]);
  });

  it("does not write gitwand-open-tabs", async () => {
    const { tasks, storage } = setup([{ path: "/a", name: "a" }], {
      "/a": [entry("/a", { is_main: true })],
    });
    await tasks.refreshAll();
    tasks.select("/a");
    expect(storage.setItem.mock.calls.every((c) => c[0] !== "gitwand-open-tabs")).toBe(true);
  });
});

function reg(path: string, over: Partial<TaskEntry> = {}): TaskEntry {
  return {
    id: `id-${path}`,
    path,
    name: null,
    state: "active",
    createdAt: 1,
    archivedAt: null,
    removed: false,
    snapshotId: null,
    dismissedPr: null,
    ...over,
  };
}

function snap(entries: TaskEntry[], over: Partial<TasksSnapshot> = {}): TasksSnapshot {
  return { tasks: entries, owned: [], defaultBranch: "main", commonDir: "/common", readonlyError: null, ...over };
}

describe("registry", () => {
  const repos = [{ path: "/r", name: "r" }];
  const listing = { "/r": [entry("/r", { is_main: true, branch: "main" }), entry("/r-wt", { branch: "x" })] };

  it("names_from_the_registry_show_on_tasks", async () => {
    const { tasks, syncSpy } = setup(repos, listing, undefined, [], async () =>
      snap([reg("/r"), reg("/r-wt", { name: "Fix login" })], { owned: ["/r-wt/"] }),
    );
    await tasks.refreshAll();
    expect(syncSpy).toHaveBeenCalledWith("/r", ["/r", "/r-wt"]);
    const g = tasks.groups.value[0];
    expect(g.tasks.map((t) => [t.id, t.name, t.owned])).toEqual([
      ["id-/r", null, false],
      ["id-/r-wt", "Fix login", true],
    ]);
    expect(g.defaultBranch).toBe("main");
    expect(g.registryError).toBeNull();
  });

  it("the_registry_dismissed_pr_reaches_the_task", async () => {
    const { tasks } = setup(repos, listing, undefined, [], async () =>
      snap([reg("/r"), reg("/r-wt", { dismissedPr: 42 })]),
    );
    await tasks.refreshAll();
    expect(tasks.groups.value[0].tasks.map((t) => t.dismissedPr)).toEqual([null, 42]);
  });

  it("archived_entries_are_left_out_of_tasks_and_listed_in_archived", async () => {
    const { tasks } = setup(repos, listing, undefined, [], async () =>
      snap([
        reg("/r"),
        reg("/r-wt", { state: "archived", archivedAt: 9, name: "Old", snapshotId: "s1" }),
        reg("/gone", { state: "archived", archivedAt: 5, removed: true }),
      ]),
    );
    await tasks.refreshAll();
    const g = tasks.groups.value[0];
    expect(paths(g)).toEqual(["/r"]);
    expect(g.archived).toEqual([
      { id: "id-/r-wt", path: "/r-wt", name: "Old", archivedAt: 9, removed: false, snapshotId: "s1", gone: false },
      { id: "id-/gone", path: "/gone", name: null, archivedAt: 5, removed: true, snapshotId: null, gone: false },
    ]);
  });

  it("a hidden task whose worktree is no longer listed is gone", async () => {
    const { tasks } = setup(repos, { "/r": [entry("/r", { is_main: true }), entry("/r-wt", { is_prunable: true })] }, undefined, [], async () =>
      snap([reg("/r"), reg("/r-wt", { state: "archived", archivedAt: 9 }), reg("/elsewhere", { state: "archived", archivedAt: 3 })]),
    );
    await tasks.refreshAll();
    // Prunable counts as gone: its folder is.
    expect(tasks.groups.value[0].archived.map((a) => [a.id, a.gone])).toEqual([
      ["id-/r-wt", true],
      ["id-/elsewhere", true],
    ]);
  });

  it("a worktree re-created at a removed task's path shows as the active task", async () => {
    const { tasks } = setup(repos, listing, undefined, [], async () =>
      snap([
        reg("/r"),
        reg("/r-wt", { id: "old", state: "archived", archivedAt: 9, removed: true, snapshotId: "s1", name: "Old" }),
        reg("/r-wt", { id: "new" }),
      ]),
    );
    await tasks.refreshAll();
    const g = tasks.groups.value[0];
    expect(g.tasks.map((t) => [t.path, t.id, t.name])).toEqual([
      ["/r", "id-/r", null],
      ["/r-wt", "new", null],
    ]);
    expect(g.archived.map((a) => a.id)).toEqual(["old"]);
  });

  it("a task picked while the registry is unreadable is stored under its last known id", async () => {
    let fail = false;
    const s = setup(repos, listing, "id-/r", [], async () => {
      if (fail) throw new Error("disk full");
      return snap([reg("/r"), reg("/r-wt")]);
    });
    await s.tasks.refreshAll();
    fail = true;
    await s.tasks.refresh("/r");
    s.tasks.select("/r-wt", { refresh: false });
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("id-/r-wt");
  });

  it("ids the registry no longer has are not followed after a successful sync", async () => {
    let entries = [reg("/r"), reg("/r-wt", { id: "first" })];
    let fail = false;
    const s = setup(repos, listing, "first", [], async () => {
      if (fail) throw new Error("disk full");
      return snap(entries);
    });
    await s.tasks.refreshAll();
    expect(s.tasks.selected.value?.path).toBe("/r-wt");
    // The registry re-created the entry under another id (forgotten, then synced).
    entries = [reg("/r"), reg("/r-wt", { id: "second" })];
    await s.tasks.refresh("/r");
    // Then an outage: picking the task stores the id it has now, never "first".
    fail = true;
    await s.tasks.refresh("/r");
    s.tasks.select("/r", { refresh: false });
    s.tasks.select("/r-wt", { refresh: false });
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("second");
  });

  it("sync_failure_falls_back_to_the_listing_with_one_error", async () => {
    const { tasks, report } = setup(repos, listing, undefined, [], async () => {
      throw new Error("disk full");
    });
    await tasks.refresh("/r");
    await tasks.refresh("/r");
    const g = tasks.groups.value[0];
    expect(paths(g)).toEqual(["/r", "/r-wt"]);
    expect(g.tasks.every((t) => t.id === null && t.name === null)).toBe(true);
    expect(g.registryError).toBe("disk full");
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toContain("disk full");

    const ro = setup(repos, listing, undefined, [], async () => snap([reg("/r")], { readonlyError: "read-only" }));
    await ro.tasks.refresh("/r");
    expect(ro.tasks.groups.value[0].tasks.every((t) => t.id === null)).toBe(true);
    expect(ro.tasks.groups.value[0].registryError).toBe("read-only");
  });

  it("selection_survives_by_id_and_reads_an_old_path_value", async () => {
    const sync = async () => snap([reg("/r"), reg("/r-wt")]);
    const byId = setup(repos, listing, "id-/r-wt", [], sync);
    await byId.tasks.refreshAll();
    expect(byId.tasks.selected.value?.path).toBe("/r-wt");

    const byPath = setup(repos, listing, "/r-wt", [], sync);
    await byPath.tasks.refreshAll();
    expect(byPath.tasks.selected.value?.path).toBe("/r-wt");
    // Re-stored as the id.
    expect(byPath.storage.map.get(SELECTED_TASK_KEY)).toBe("id-/r-wt");
  });

  it("only_one_group_per_repository_shows_the_archive", async () => {
    const s = setup(
      [
        { path: "/r-wt", name: "wt" },
        { path: "/r", name: "r" },
        { path: "/other", name: "other" },
      ],
      {
        "/r": [entry("/r", { is_main: true }), entry("/r-wt")],
        "/r-wt": [entry("/r", { is_main: true }), entry("/r-wt")],
        "/other": [entry("/other", { is_main: true })],
      },
      undefined,
      [],
      async (repo) =>
        repo === "/other"
          ? snap([reg("/other")], { commonDir: "/other/.git" })
          : snap([reg("/r"), reg("/r-wt")], { commonDir: "/r/.git" }),
    );
    await s.tasks.refreshAll();
    const shows = Object.fromEntries(s.tasks.groups.value.map((g) => [g.repoPath, g.showsArchive]));
    expect(shows).toEqual({ "/r-wt": false, "/r": true, "/other": true });

    // Main checkout not open: the first group of that repository.
    s.repos.value = [
      { path: "/r-wt", name: "wt" },
      { path: "/other", name: "other" },
    ];
    await nextTick();
    expect(s.tasks.groups.value.map((g) => g.showsArchive)).toEqual([true, true]);
  });

  it("rename_calls_task_rename_then_refreshes", async () => {
    let name: string | null = null;
    const calls: string[] = [];
    const s = setup(repos, listing, undefined, [], async () => {
      calls.push("sync");
      return snap([reg("/r"), reg("/r-wt", { name })]);
    });
    await s.tasks.refreshAll();
    s.registry.rename.mockImplementation(async (_c, _i, n) => {
      calls.push("rename");
      name = n;
    });
    await s.tasks.rename(s.tasks.groups.value[0].tasks[1], "Better");
    expect(s.registry.rename).toHaveBeenCalledWith("/r", "id-/r-wt", "Better");
    expect(calls).toEqual(["sync", "rename", "sync"]);
    expect(s.tasks.groups.value[0].tasks[1].name).toBe("Better");
  });

  it("mutations are no-ops without a registry id", async () => {
    const s = setup(repos, listing);
    await s.tasks.refreshAll();
    await s.tasks.rename(s.tasks.groups.value[0].tasks[0], "x");
    expect(s.registry.rename).not.toHaveBeenCalled();
  });

  it("selection keeps following the last known id while the registry is unreadable", async () => {
    let fail = false;
    const s = setup(repos, listing, "id-/r-wt", [], async () => {
      if (fail) throw new Error("disk full");
      return snap([reg("/r"), reg("/r-wt")]);
    });
    await s.tasks.refreshAll();
    fail = true;
    await s.tasks.refresh("/r");
    expect(s.tasks.groups.value[0].registryError).toBe("disk full");
    expect(s.tasks.selected.value?.path).toBe("/r-wt");
    // Nothing persisted over the id.
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("id-/r-wt");
  });

  it("a mutation refreshes every open group of the same repository and reports failures translated", async () => {
    const s = setup(
      [
        { path: "/r", name: "r" },
        { path: "/r-wt", name: "wt" },
      ],
      {
        "/r": [entry("/r", { is_main: true }), entry("/r-wt")],
        "/r-wt": [entry("/r", { is_main: true }), entry("/r-wt")],
      },
      undefined,
      [],
      async () => snap([reg("/r"), reg("/r-wt")], { commonDir: "/r/.git" }),
    );
    await s.tasks.refreshAll();
    s.syncSpy.mockClear();
    await s.tasks.rename(s.tasks.groups.value[1].tasks[1], "X");
    expect(s.syncSpy.mock.calls.map((c) => c[0]).sort()).toEqual(["/r", "/r-wt"]);

    s.registry.rename.mockRejectedValueOnce(new Error("nope"));
    await s.tasks.rename(s.tasks.groups.value[0].tasks[0], "Y");
    expect(s.report).toHaveBeenCalledWith("nope");
  });
});

describe("the home: no task selected", () => {
  const repos = [{ path: "/r", name: "r" }];
  const listing = () => ({ "/r": [entry("/r", { is_main: true, branch: "main" }), entry("/r-x", { branch: "x" })] });
  const reg = (id: string, path: string): TaskEntry =>
    ({ id, path, name: null, state: "active", createdAt: 1, archivedAt: null, removed: false, snapshotId: null, dismissedPr: null });
  const sync = async (): Promise<TasksSnapshot> =>
    ({ tasks: [reg("t0", "/r"), reg("t1", "/r-x")], owned: [], defaultBranch: "main", commonDir: "/r/.git", readonlyError: null }) as TasksSnapshot;

  it("startOnHome: selected is null once listed", async () => {
    const s = setup(repos, listing(), undefined, [], sync, true);
    await s.tasks.refreshAll();
    expect(s.tasks.groups.value[0].tasks).toHaveLength(2);
    expect(s.tasks.home.value).toBe(true);
    expect(s.tasks.selected.value).toBeNull();
    expect(s.tasks.resumeTask.value).toBeNull();
    expect(s.storage.map.has(SELECTED_TASK_KEY)).toBe(false);
  });

  it("default startOnHome false keeps today's behaviour", async () => {
    const s = setup(repos, listing(), undefined, [], sync);
    await s.tasks.refreshAll();
    expect(s.tasks.home.value).toBe(false);
    expect(s.tasks.selected.value?.path).toBe("/r");
  });

  it("launch keeps the raw key while on home", async () => {
    const s = setup(repos, listing(), "t1", [], sync, true);
    expect(s.tasks.resumeTask.value).toBeNull(); // not listed yet
    await s.tasks.refreshAll();
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("t1");
    expect(s.storage.setItem).not.toHaveBeenCalled();
    expect(s.tasks.resumeTask.value).toMatchObject({ repoPath: "/r", task: { path: "/r-x", id: "t1" } });
  });

  it("a key stored as a path names its task too", async () => {
    const s = setup(repos, listing(), "/r-x", [], sync, true);
    await s.tasks.refreshAll();
    expect(s.tasks.resumeTask.value?.task.id).toBe("t1");
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("/r-x");
  });

  it("a deleted remembered task draws no Resume", async () => {
    const s = setup(repos, listing(), "gone", [], sync, true);
    await s.tasks.refreshAll();
    expect(s.tasks.resumeTask.value).toBeNull();
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("gone");
  });

  it("the remembered task's repository listed last: the key waits, then Resume names it", async () => {
    const s = setup(
      [{ path: "/a", name: "a" }, ...repos],
      { ...listing(), "/a": [entry("/a", { is_main: true, branch: "main" })] },
      "t1",
      [],
      async (r) => (r === "/r" ? sync() : ({ ...(await sync()), tasks: [reg("a0", "/a")], commonDir: "/a/.git" })),
      true,
    );
    await s.tasks.refresh("/a");
    expect(s.tasks.resumeTask.value).toBeNull();
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("t1");
    await s.tasks.refresh("/r");
    expect(s.tasks.resumeTask.value?.task.path).toBe("/r-x");
    // Its repository closed: no Resume, the key kept, still the home; opened again, Resume is back.
    s.repos.value = [{ path: "/a", name: "a" }];
    expect(s.tasks.resumeTask.value).toBeNull();
    expect(s.tasks.home.value).toBe(true);
    expect(s.tasks.selected.value).toBeNull();
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("t1");
    s.repos.value = [{ path: "/a", name: "a" }, ...repos];
    await vi.waitFor(() => expect(s.tasks.resumeTask.value?.task.path).toBe("/r-x"));
    expect(s.storage.setItem).not.toHaveBeenCalled();
  });

  it("Resume follows the last known id while the registry is unreadable", async () => {
    let fail = false;
    const s = setup(repos, listing(), "t1", [], async () => {
      if (fail) throw new Error("disk full");
      return sync();
    }, true);
    await s.tasks.refreshAll();
    fail = true;
    await s.tasks.refresh("/r");
    expect(s.tasks.groups.value[0].tasks[1].id).toBeNull();
    expect(s.tasks.resumeTask.value?.task.path).toBe("/r-x");
  });

  it("select leaves the home and persists", async () => {
    const s = setup(repos, listing(), "t1", [], sync, true);
    await s.tasks.refreshAll();
    s.tasks.select("/nowhere"); // not a task: the home stays
    expect(s.tasks.home.value).toBe(true);
    s.tasks.select("/r", { refresh: false });
    expect(s.tasks.home.value).toBe(false);
    expect(s.tasks.selected.value?.path).toBe("/r");
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("t0");
  });

  // The shell's reads watch `selected` synchronously: a passing value would start git for it.
  it.each([["a remembered task", "t1"], ["no remembered task", undefined]])(
    "leaving the home selects the chosen task at once: %s",
    async (_name, stored) => {
      const s = setup(
        [{ path: "/a", name: "a" }, ...repos],
        { ...listing(), "/a": [entry("/a", { is_main: true, branch: "main" }), entry("/a-y", { branch: "y" })] },
        stored,
        [],
        async (r) => (r === "/r" ? sync() : ({ ...(await sync()), tasks: [reg("a0", "/a"), reg("a1", "/a-y")], commonDir: "/a/.git" })),
        true,
      );
      await s.tasks.refreshAll();
      const seen: Array<string | null> = [];
      const stop = watch(s.tasks.selected, (t) => void seen.push(t?.path ?? null), { flush: "sync" });
      s.tasks.select("/a-y", { refresh: false });
      stop();
      expect(seen).toEqual(["/a-y"]);
    },
  );

  it("from a task to another repository's: never the task left, under the other repository", async () => {
    // Both repositories list /r-x: choosing in /a first would show it there for an instant.
    const both = [entry("/r", { is_main: true, branch: "main" }), entry("/r-x", { branch: "x" })];
    const s = setup(
      [...repos, { path: "/a", name: "a" }],
      { "/r": both, "/a": [entry("/a", { is_main: true, branch: "main" }), entry("/a-y", { branch: "y" }), entry("/r-x", { branch: "x" })] },
      "t1",
      [],
      async (r) => (r === "/r" ? sync() : ({ ...(await sync()), tasks: [reg("a0", "/a"), reg("a1", "/a-y"), reg("a2", "/r-x")], commonDir: "/a/.git" })),
    );
    await s.tasks.refreshAll();
    s.tasks.select("/r-x", { refresh: false, repoPath: "/r" });
    const seen: Array<string | null> = [];
    const stop = watch(s.tasks.selected, (t) => void seen.push(t ? `${t.repoPath} ${t.path}` : null), { flush: "sync" });
    s.tasks.select("/a-y", { refresh: false });
    stop();
    expect(seen).toEqual(["/a /a-y"]);
  });

  it("showHome keeps the key, and Resume names the task just left", async () => {
    const s = setup(repos, listing(), undefined, [], sync);
    await s.tasks.refreshAll();
    s.tasks.select("/r-x", { refresh: false });
    s.storage.setItem.mockClear();
    s.tasks.showHome();
    expect(s.tasks.selected.value).toBeNull();
    await s.tasks.refreshAll();
    expect(s.tasks.selected.value).toBeNull();
    expect(s.storage.setItem).not.toHaveBeenCalled();
    expect(s.storage.map.get(SELECTED_TASK_KEY)).toBe("t1");
    expect(s.tasks.resumeTask.value?.task.path).toBe("/r-x");
  });

  it("a worktree two repositories list resumes in the row it was picked in", async () => {
    const both = [entry("/r", { is_main: true, branch: "main" }), entry("/r-x", { branch: "x" })];
    const s = setup([{ path: "/r", name: "r" }, { path: "/r-x", name: "x" }], { "/r": both, "/r-x": both }, undefined, [], sync);
    await s.tasks.refreshAll();
    s.tasks.select("/r-x", { refresh: false, repoPath: "/r-x" });
    s.tasks.showHome();
    expect(s.tasks.resumeTask.value?.repoPath).toBe("/r-x");
  });
});

describe("a repository whose folder may not be used", () => {
  function gated(first: BlockedState | null, listing: Record<string, WorktreeEntry[] | Error>, sessions: string[] = []) {
    const states = shallowReactive(new Map<string, BlockedState | null>([["/a", first]]));
    const s = setup([{ path: "/a", name: "a" }], listing, undefined, sessions, undefined, undefined, {
      enter: async (p) => states.get(p) ?? null,
      blockOf: (p) => states.get(p) ?? null,
    });
    return { ...s, states, group: () => s.tasks.groups.value[0] };
  }
  const listing = () => ({ "/a": [entry("/a", { is_main: true, branch: "main" }), entry("/a-wt", { branch: "x" })] });

  it.each(["not-opened", "missing", "not-a-repository"] as const)("%s: the group stays, says so, and nothing is listed", async (state) => {
    const { tasks, group, list, syncSpy } = gated(state, listing());
    await tasks.refreshAll();
    expect(group()).toMatchObject({ repoPath: "/a", name: "a", blocked: state, tasks: [] });
    expect(list).not.toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();
    expect(tasks.selected.value).toBeNull();
  });

  it("opened: it is listed at once", async () => {
    const { tasks, group, states } = gated("not-opened", listing());
    await tasks.refreshAll();
    states.set("/a", null);
    await vi.waitFor(() => expect(paths(group())).toEqual(["/a", "/a-wt"]));
    expect(group().blocked).toBeNull();
  });

  it("forgotten while it is open: says so, keeps its tasks without actions, closes no session", async () => {
    const { tasks, group, states, disposeScope, list } = gated(null, listing(), ["/a-wt"]);
    await tasks.refreshAll();
    list.mockClear();
    states.set("/a", "not-opened");
    await vi.waitFor(() => expect(group().blocked).toBe("not-opened"));
    expect(paths(group())).toEqual(["/a", "/a-wt"]);
    expect(group().tasks.every((t) => t.error && t.id === null)).toBe(true);
    expect(list).not.toHaveBeenCalled();
    expect(disposeScope).not.toHaveBeenCalled();
    states.set("/a", null);
    await vi.waitFor(() => expect(group().tasks.some((t) => t.error)).toBe(false));
  });

  it("refused in the middle of its listing: blocked, not a task with an error", async () => {
    const s = gated(null, { "/a": new Error("refused") });
    s.list.mockImplementation(async () => {
      s.states.set("/a", "not-opened");
      throw new Error("refused");
    });
    await s.tasks.refreshAll();
    await vi.waitFor(() => expect(s.group()).toMatchObject({ blocked: "not-opened", tasks: [] }));
  });

  it("never listed since the window came back: its terminals have rows, by folder, until the last one is closed", async () => {
    const { tasks, group, held, disposeScope } = gated("not-opened", listing());
    held.set("/a-wt", "/a").set("/a", "/a").set("/b-wt", "/b");
    await tasks.refreshAll();
    expect(group().tasks).toMatchObject([
      { path: "/a", repoPath: "/a", isMain: true, id: null },
      { path: "/a-wt", repoPath: "/a", isMain: false, id: null, branch: "", head: "" },
    ]);
    expect(group().tasks.every((t) => t.error)).toBe(true);
    held.delete("/a-wt");
    await vi.waitFor(() => expect(paths(group())).toEqual(["/a"]));
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("terminals put back after the check still get their row; opened again, the listing takes over", async () => {
    const { tasks, group, held, states, disposeScope } = gated("not-opened", listing());
    await tasks.refreshAll();
    held.set("/a-wt", "/a").set("/a-gone", "/a");
    await vi.waitFor(() => expect(paths(group())).toEqual(["/a-wt", "/a-gone"]));
    states.set("/a", null);
    // The worktree that is not there any more keeps its row: its terminal still runs.
    await vi.waitFor(() => expect(paths(group())).toEqual(["/a", "/a-wt", "/a-gone"]));
    expect(group().tasks[1].branch).toBe("x");
    await tasks.refreshAll();
    expect(paths(group())).toEqual(["/a", "/a-wt", "/a-gone"]);
    expect(disposeScope).not.toHaveBeenCalled();
  });

  it("closed while it is blocked: the terminals of its worktrees go too", async () => {
    const { tasks, held, repos, disposeScope } = gated("not-opened", listing());
    held.set("/a-wt", "/a");
    await tasks.refreshAll();
    repos.value = [];
    expect(disposeScope.mock.calls).toEqual([["/a-wt"]]);
  });

  it("a listing that fails shows them too", async () => {
    const { tasks, group, held } = gated(null, { "/a": new Error("boom") });
    held.set("/a-wt", "/a");
    await tasks.refreshAll();
    await vi.waitFor(() => expect(paths(group())).toEqual(["/a", "/a-wt"]));
    await tasks.refreshAll();
    expect(paths(group())).toEqual(["/a", "/a-wt"]);
  });

  it("each listed task is remembered with its repository, the first one when two list it", async () => {
    const both = listing()["/a"];
    const s = setup([{ path: "/a", name: "a" }, { path: "/a-wt", name: "wt" }], { "/a": both, "/a-wt": both });
    await s.tasks.refreshAll();
    const last = new Map(s.remember.mock.calls as [string, string][]);
    expect([...last]).toEqual(expect.arrayContaining([["/a", "/a"], ["/a-wt", "/a"]]));
  });

  it("the stored task is kept while its repository is blocked", async () => {
    const { tasks, states, storage } = gated("not-opened", listing());
    storage.map.set(SELECTED_TASK_KEY, "/a-wt");
    await tasks.refreshAll();
    expect(storage.map.get(SELECTED_TASK_KEY)).toBe("/a-wt");
    expect(states.get("/a")).toBe("not-opened");
  });
});
