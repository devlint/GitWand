// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { effectScope } from "vue";

vi.mock("../../utils/backend", async (original) => ({
  ...(await original<object>()),
  terminalOpen: vi.fn(async () => 1),
  terminalClose: vi.fn(async () => {}),
}));
import { MAX_TABS, setTabRules, useRepoTabs } from "../useRepoTabs";
import { useTerminalSessions, __resetForTests } from "../useTerminalSessions";
import { offerUnsavedWork } from "../../utils/unsavedWork";
import { TERMINAL_TABS_KEY } from "../../utils/terminalTabRecord";

describe("useRepoTabs.selectWorktree", () => {
  beforeEach(() => {
    // Reset the singleton: close every open tab.
    const { tabs, closeTab } = useRepoTabs();
    for (const t of [...tabs.value]) closeTab(t.id);
  });

  it("switches the active checkout in place without opening a tab", () => {
    const { openTab, selectWorktree, activeRepoPath, tabs } = useRepoTabs();
    const project = openTab("/repos/myrepo")!;

    selectWorktree(project.id, "/repos/gitwand-scratch-1");

    expect(activeRepoPath.value).toBe("/repos/gitwand-scratch-1");
    // No new tab — the project is still the only chip.
    expect(tabs.value.map((t) => t.path)).toEqual(["/repos/myrepo"]);
  });

  it("clears the selection (back to main) when the project path is chosen", () => {
    const { openTab, selectWorktree, activeRepoPath } = useRepoTabs();
    const project = openTab("/repos/myrepo")!;

    selectWorktree(project.id, "/repos/gitwand-scratch-1");
    selectWorktree(project.id, "/repos/myrepo");

    expect(activeRepoPath.value).toBe("/repos/myrepo");
  });

  it("activeRepoPath follows the selection of whichever tab is active", () => {
    const { openTab, selectWorktree, switchTab, activeRepoPath } = useRepoTabs();
    const a = openTab("/repos/a")!;
    const b = openTab("/repos/b")!;

    selectWorktree(a.id, "/repos/a-scratch");
    // b is active and has no selection → its own path.
    expect(activeRepoPath.value).toBe("/repos/b");

    switchTab(a.id);
    expect(activeRepoPath.value).toBe("/repos/a-scratch");
  });

  it("drops the selection when the tab is closed", () => {
    const { openTab, selectWorktree, closeTab, activeRepoPath } = useRepoTabs();
    const project = openTab("/repos/myrepo")!;
    selectWorktree(project.id, "/repos/gitwand-scratch-1");

    closeTab(project.id);

    expect(activeRepoPath.value).toBeNull();
  });
});

describe("useRepoTabs.forgetCheckout", () => {
  beforeEach(() => {
    const { tabs, closeTab } = useRepoTabs();
    for (const t of [...tabs.value]) closeTab(t.id);
  });

  it("closes the tab opened on a removed worktree", () => {
    const { openTab, forgetCheckout, tabs, activeRepoPath } = useRepoTabs();
    openTab("/repos/myrepo");
    openTab("/repos/myrepo.worktrees/feat-a/");

    forgetCheckout("/repos/myrepo.worktrees/feat-a");

    expect(tabs.value.map((t) => t.path)).toEqual(["/repos/myrepo"]);
    expect(activeRepoPath.value).toBe("/repos/myrepo");
  });

  it("sends a project tab that had the worktree selected back to its main checkout", () => {
    const { openTab, selectWorktree, forgetCheckout, tabs, activeRepoPath } = useRepoTabs();
    const project = openTab("/repos/myrepo")!;
    selectWorktree(project.id, "/repos/myrepo.worktrees/feat-a");

    forgetCheckout("/repos/myrepo.worktrees/feat-a/");

    expect(tabs.value.map((t) => t.path)).toEqual(["/repos/myrepo"]);
    expect(activeRepoPath.value).toBe("/repos/myrepo");
  });
});

describe("useRepoTabs.openTab when no more tab fits", () => {
  let scope = effectScope();
  const full = vi.fn();
  let onScreen: string | null = null;
  let unsaved: string[] = [];
  const TEN = Array.from({ length: MAX_TABS }, (_, i) => `/r${i}`);
  const open = () => useRepoTabs().tabs.value.map((t) => t.path);
  const run = (path: string) => useTerminalSessions().openTab(path, path, () => {});
  const cleanSlate = () => { for (const t of [...useRepoTabs().tabs.value]) useRepoTabs().closeTab(t.id); };

  beforeEach(() => {
    __resetForTests();
    sessionStorage.clear();
    full.mockClear();
    onScreen = null;
    unsaved = [];
    useTerminalSessions().beginRestore(Promise.resolve());
    scope = effectScope();
    scope.run(() => {
      setTabRules({ onScreen: () => [onScreen], full });
      offerUnsavedWork({ folders: () => unsaved, mayForget: async () => null });
    });
    cleanSlate();
    for (const p of TEN) useRepoTabs().openTab(p);
  });
  afterEach(() => { scope.stop(); cleanSlate(); });

  it("the oldest goes, by age and not by place", () => {
    useRepoTabs().reorderTabs(0, 5);
    expect(useRepoTabs().openTab("/new")!.path).toBe("/new");
    expect(open()).not.toContain("/r0");
    expect(open()).toHaveLength(MAX_TABS);
    expect(full).not.toHaveBeenCalled();
  });

  it("one that holds something stays: a terminal, in it or in a worktree of it, a text not saved, what is on screen", async () => {
    await useTerminalSessions().whenRestored();
    await run("/r0");
    useTerminalSessions().rememberRepo("/r1-wt", "/r1");
    await run("/r1-wt");
    useTerminalSessions().rememberRepo("/r2-wt", "/r2");
    unsaved = ["/r2-wt", "/r3"];
    onScreen = "/r4";
    useTerminalSessions().setUnclaimed([{ id: 9, cwd: "/r5/sub", kind: "shell", alive: true, exitCode: null, cols: 80, rows: 24 }]);
    useRepoTabs().openTab("/new");
    expect(TEN.filter((p) => !open().includes(p))).toEqual(["/r6"]);
  });

  it("a terminal that has ended holds nothing, and goes with its tab", async () => {
    await useTerminalSessions().whenRestored();
    (await run("/r0")).alive = false;
    useRepoTabs().openTab("/new");
    expect(open()).not.toContain("/r0");
    expect(useTerminalSessions().hasTabs("/r0")).toBe(false);
  });

  it("all of them hold something: nothing is opened or closed, and it is said; one already open still shows", () => {
    unsaved = [...TEN];
    expect(useRepoTabs().openTab("/new")).toBeNull();
    expect(open()).toEqual(TEN);
    expect(useRepoTabs().activeRepoPath.value).toBe("/r9");
    expect(full).toHaveBeenCalledTimes(1);
    expect(useRepoTabs().openTab("/r3")!.path).toBe("/r3");
    expect(full).toHaveBeenCalledTimes(1);
  });

  it("at launch, before the terminals are put back, those that were saved count", () => {
    __resetForTests();
    useTerminalSessions().beginRestore(new Promise(() => {}));
    const tab = { sessionId: 1, type: "shell", title: "s", titleManual: false, readOnly: false, cwd: "/" };
    sessionStorage.setItem(TERMINAL_TABS_KEY, JSON.stringify({
      v: 1, scopes: [{ scope: "/r0", tabs: [tab] }, { scope: "/r1-wt", repo: "/r1", tabs: [tab] }, null],
    }));
    useRepoTabs().openTab("/new");
    expect(TEN.filter((p) => !open().includes(p))).toEqual(["/r2"]);
  });
});
