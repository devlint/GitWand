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
import { createBotStore } from "../../workspace/botStore";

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

  it("a folder already open under another spelling keeps its tab", () => {
    const { openTab, tabs } = useRepoTabs();
    const first = openTab("C:\\r/sub")!;
    expect(openTab("c:\\r\\sub\\")!.id).toBe(first.id);
    expect(tabs.value).toHaveLength(1);
  });

  it("elsewhere than on Windows, `a\\b` and `a/b` are two folders", () => {
    const { openTab } = useRepoTabs();
    expect(openTab("/r/a/b")!.id).not.toBe(openTab("/r/a\\b")!.id);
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

  it("the way back to a checkout is its tab, with that worktree selected; none once it is closed or removed", () => {
    const { openTab, selectWorktree, closeTab, forgetCheckout, wayBack, activeRepoPath } = useRepoTabs();
    const a = openTab("/repos/back")!;
    selectWorktree(a.id, "/repos/back-wt");
    openTab("/repos/other-back");
    wayBack("/repos/back-wt")!();
    expect(activeRepoPath.value).toBe("/repos/back-wt");
    selectWorktree(a.id, "/repos/back");
    wayBack("/repos/back-wt")!();
    expect(activeRepoPath.value).toBe("/repos/back-wt");
    wayBack("/repos/back")!();
    expect(activeRepoPath.value).toBe("/repos/back");
    forgetCheckout("/repos/back-wt");
    expect(wayBack("/repos/back-wt")).toBeNull();
    closeTab(a.id);
    expect(wayBack("/repos/back")).toBeNull();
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
  const closed = vi.fn();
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
    closed.mockClear();
    localStorage.removeItem("gitwand-bots");
    onScreen = null;
    unsaved = [];
    useTerminalSessions().beginRestore(Promise.resolve());
    scope = effectScope();
    scope.run(() => {
      setTabRules({ onScreen: () => [onScreen], full, closed });
      offerUnsavedWork({ folders: () => unsaved, what: () => ({ files: [], merge: false, prText: false }), mayForget: async () => null });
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

  it("a repository with a Bot on stays: closing it would end its CI watch", () => {
    const bots = createBotStore({ store: localStorage, now: () => 1 });
    const on = { level: "read", botHash: "a".repeat(64), actionId: "fix-ci", trigger: "ci-failed", name: "Fix" } as const;
    bots.enable("/r0", "fix.md", on);
    bots.enable("/r1", "fix.md", on);
    bots.disable("/r1", "fix.md");
    useRepoTabs().openTab("/new");
    expect(TEN.filter((p) => !open().includes(p))).toEqual(["/r1"]);
  });

  it("a linked worktree opened as a repository: the Bots of its main checkout count", () => {
    createBotStore({ store: localStorage, now: () => 1 })
      .enable("/main", "fix.md", { level: "read", botHash: "a".repeat(64), actionId: "x", trigger: "ci-failed", name: "Fix" });
    scope.run(() => setTabRules({ onScreen: () => [], full, closed, mainOf: (p) => (p === "/r0" ? "/main" : null) }));
    useRepoTabs().openTab("/new");
    expect(TEN.filter((p) => !open().includes(p))).toEqual(["/r1"]);
  });

  it("a Bot list that cannot be read holds nothing", () => {
    for (const raw of ["{", "null", '{"v":1,"repos":{"/r0":null}}', '{"v":1,"repos":{"/r0":{"at":1,"bots":{"a":null}}}}']) {
      localStorage.setItem("gitwand-bots", raw);
      expect(() => useRepoTabs().openTab(`/new${raw.length}`)).not.toThrow();
    }
    expect(open()).not.toContain("/r0");
  });

  it("the one closed is named, and only then", () => {
    useRepoTabs().openTab("/new");
    expect(closed.mock.calls).toEqual([["r0"]]);
    useRepoTabs().openTab("/r3");
    useRepoTabs().closeTab(useRepoTabs().tabs.value[0].id);
    useRepoTabs().openTab("/fits");
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("a saved list of more than ten: the message has the real number", () => {
    useRepoTabs().tabs.value.push({ id: 9001, path: "/a", name: "a" }, { id: 9002, path: "/b", name: "b" });
    unsaved = useRepoTabs().tabs.value.map((t) => t.path);
    expect(useRepoTabs().openTab("/new")).toBeNull();
    expect(full.mock.calls).toEqual([[MAX_TABS + 2]]);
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
