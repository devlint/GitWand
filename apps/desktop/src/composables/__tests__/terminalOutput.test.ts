import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  worktreeRunHook: vi.fn(async () => 7),
  terminalList: vi.fn(async () => []),
  terminalAttach: vi.fn(async () => {}),
}));

import { useTerminalSessions, __resetForTests, defaultTabTitle } from "../useTerminalSessions";
import {
  routeOutput,
  attachTerminal,
  openSession,
  runHookTab,
  MAX_BUFFERED_CHARS,
  restoreTerminalSessions,
  __resetOutputForTests,
} from "../terminalOutput";
import { adoptUnclaimed } from "../terminalRestore";
import { useSettings } from "../useSettings";
import { terminalAttach, terminalList, terminalOpen, worktreeRunHook } from "../../utils/backend";
import type { TerminalSessionInfo } from "../../utils/backend";
import { TERMINAL_TABS_KEY, type TabRecord } from "../../utils/terminalTabRecord";

describe("terminalOutput", () => {
  beforeEach(() => {
    __resetForTests();
    __resetOutputForTests();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
    useSettings().settings.value.terminalShell = "";
  });

  it("buffers until a terminal attaches, then flushes in order and streams", () => {
    routeOutput(1, "a"); routeOutput(1, "b");
    const got: string[] = [];
    attachTerminal(1, (c) => got.push(c));
    routeOutput(1, "c");
    expect(got).toEqual(["a", "b", "c"]);
  });

  it("keeps the replay flag of each chunk, buffered or streamed", () => {
    routeOutput(1, "old", true);
    routeOutput(1, "new");
    const got: Array<[string, boolean]> = [];
    attachTerminal(1, (c, replay) => got.push([c, replay]));
    routeOutput(1, "more", true);
    routeOutput(1, "live");
    expect(got).toEqual([["old", true], ["new", false], ["more", true], ["live", false]]);
  });

  it("buffers again after detach", () => {
    const got: string[] = [];
    const detach = attachTerminal(1, (c) => got.push(c));
    detach();
    routeOutput(1, "x");
    expect(got).toEqual([]);
    attachTerminal(1, (c) => got.push(c));
    expect(got).toEqual(["x"]);
  });

  it("drops the oldest chunks past MAX_BUFFERED_CHARS", () => {
    const big = "x".repeat(MAX_BUFFERED_CHARS / 2);
    routeOutput(1, "first"); routeOutput(1, big); routeOutput(1, big); routeOutput(1, "last");
    const got: string[] = [];
    attachTerminal(1, (c) => got.push(c));
    expect(got[0]).not.toBe("first");
    expect(got[got.length - 1]).toBe("last");
    expect(got.join("").length).toBeLessThanOrEqual(MAX_BUFFERED_CHARS);
  });

  it("forgets a tab's buffer when the tab is removed", async () => {
    const s = useTerminalSessions();
    const tab = await openSession("/wt/a", "/wt/a");
    routeOutput(tab.id, "lost");
    await s.closeTab("/wt/a", tab.id);
    const got: string[] = [];
    attachTerminal(tab.id, (c) => got.push(c));
    expect(got).toEqual([]);
  });

  it("openSession opens in the given cwd under the given scope, with the agent type", async () => {
    const tab = await openSession("/wt/a", "/wt/a", "claude");
    expect(tab.type).toBe("claude");
    expect(tab.cwd).toBe("/wt/a");
    expect(useTerminalSessions().tabsFor("/wt/a")).toHaveLength(1);
  });

  it("runHookTab resolves with the hook's exit code and routes the ✓ line", async () => {
    vi.mocked(worktreeRunHook).mockImplementation(async (_c, _p, _h, _hash, o) => { queueMicrotask(() => o.onExit?.(0)); return 7; });
    const got: string[] = [];
    const done = runHookTab("setup", "/wt/a", "/repo", "/wt/a", "a", "h");
    const { code, tabId } = await done;
    attachTerminal(tabId, (c) => got.push(c));
    expect(code).toBe(0);
    expect(got.join("")).toContain("✓");
  });

  it("a stale detach after a re-attach does not unhook the new sink", () => {
    const old = attachTerminal(1, () => {});
    const got: string[] = [];
    attachTerminal(1, (c) => got.push(c));
    old();
    routeOutput(1, "x");
    expect(got).toEqual(["x"]);
  });

  it("a sink that throws mid-flush does not get the chunks delivered twice", () => {
    routeOutput(1, "a"); routeOutput(1, "b");
    expect(() => attachTerminal(1, () => { throw new Error("boom"); })).toThrow("boom");
    const got: string[] = [];
    attachTerminal(1, (c) => got.push(c));
    expect(got).toEqual([]);
  });

  it("drops a single chunk larger than MAX_BUFFERED_CHARS whole", () => {
    routeOutput(1, "x".repeat(MAX_BUFFERED_CHARS + 1));
    const got: string[] = [];
    attachTerminal(1, (c) => got.push(c));
    expect(got).toEqual([]);
  });

  it("drops output that arrives for a tab already removed", async () => {
    const s = useTerminalSessions();
    const tab = await openSession("/wt/a", "/wt/a");
    await s.closeTab("/wt/a", tab.id);
    routeOutput(tab.id, "late");
    const got: string[] = [];
    attachTerminal(tab.id, (c) => got.push(c));
    expect(got).toEqual([]);
  });

  it("drops a removed tab's sink", async () => {
    const s = useTerminalSessions();
    const tab = await openSession("/wt/a", "/wt/a");
    const sink = vi.fn();
    attachTerminal(tab.id, sink);
    await s.closeTab("/wt/a", tab.id);
    routeOutput(tab.id, "late");
    expect(sink).not.toHaveBeenCalled();
  });

  it("openSession routes output, notifies its scope, and passes the terminalShell setting", async () => {
    vi.useFakeTimers();
    useSettings().settings.value.terminalShell = "/bin/zsh";
    const refreshed: string[] = [];
    useTerminalSessions().setMutationHandler((scope) => refreshed.push(scope));
    const tab = await openSession("/repo", "/wt/a");
    expect(vi.mocked(terminalOpen).mock.calls[0][1]).toMatchObject({ shell: "/bin/zsh" });
    const onOutput = vi.mocked(terminalOpen).mock.calls[0][2];
    onOutput("out");
    const got: string[] = [];
    attachTerminal(tab.id, (c) => got.push(c));
    expect(got).toEqual(["out"]);
    vi.advanceTimersByTime(1000);
    expect(refreshed).toEqual(["/repo"]);
  });

  it("runHookTab routes the exit line when the hook exits before the tab is open", async () => {
    vi.mocked(worktreeRunHook).mockImplementationOnce(async (_c, _p, _h, _hash, o) => { o.onExit?.(3); return 7; });
    const { code, tabId } = await runHookTab("setup", "/wt/a", "/repo", "/wt/a", "a", "h");
    const got: string[] = [];
    attachTerminal(tabId, (c) => got.push(c));
    expect(code).toBe(3);
    expect(got.join("")).toContain("✗");
  });

  it("runHookTab routes the exit line when the hook exits after the tab is open", async () => {
    let exit!: (code: number | null) => void;
    vi.mocked(worktreeRunHook).mockImplementationOnce(async (_c, _p, _h, _hash, o) => { exit = o.onExit!; return 7; });
    const done = runHookTab("teardown", "/wt/a", "/repo", "/wt/a", "a", "h");
    await vi.waitFor(() => expect(useTerminalSessions().tabsFor("/wt/a")[0]?.sessionId).toBe(7));
    exit(0);
    const { code, tabId } = await done;
    const got: string[] = [];
    attachTerminal(tabId, (c) => got.push(c));
    expect(code).toBe(0);
    expect(got.join("")).toContain("✓");
  });

  it("runHookTab's exit line for a tab already closed leaves nothing behind", async () => {
    let exit!: (code: number | null) => void;
    vi.mocked(worktreeRunHook).mockImplementationOnce(async (_c, _p, _h, _hash, o) => { exit = o.onExit!; return 7; });
    const s = useTerminalSessions();
    const done = runHookTab("setup", "/wt/a", "/repo", "/wt/a", "a", "h");
    await vi.waitFor(() => expect(s.tabsFor("/wt/a")[0]?.sessionId).toBe(7));
    await s.closeTab("/wt/a", s.tabsFor("/wt/a")[0].id);
    exit(null);
    const { tabId } = await done;
    const got: string[] = [];
    attachTerminal(tabId, (c) => got.push(c));
    expect(got).toEqual([]);
  });
});

describe("terminalOutput — restore after a reload", () => {
  let store: Map<string, string>;
  const info = (id: number, kind: string, cwd: string): TerminalSessionInfo =>
    ({ id, cwd, kind, alive: true, exitCode: null, cols: 80, rows: 24 });

  beforeEach(() => {
    __resetForTests();
    __resetOutputForTests();
    vi.clearAllMocks();
    store = new Map();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("restores once per page, the record's tabs in order, the rest unclaimed", async () => {
    vi.mocked(terminalList).mockResolvedValue([info(1, "claude", "/t1"), info(2, "shell", "/t1"), info(3, "shell", "/x")]);
    const record: TabRecord = {
      v: 1,
      scopes: [{
        scope: "/t1",
        tabs: [
          { sessionId: 2, type: "shell", title: "two", titleManual: true, readOnly: false, cwd: "/t1" },
          { sessionId: 1, type: "claude", title: "Claude Code", titleManual: false, readOnly: false, cwd: "/t1" },
        ],
        activeSessionId: 1,
      }],
    };
    store.set(TERMINAL_TABS_KEY, JSON.stringify(record));
    const first = restoreTerminalSessions();
    const second = restoreTerminalSessions();
    await Promise.all([first, second]);
    expect(terminalList).toHaveBeenCalledTimes(1);
    const s = useTerminalSessions();
    const tabs = s.tabsFor("/t1");
    expect(tabs.map((t) => t.sessionId)).toEqual([2, 1]);
    expect(tabs[0]).toMatchObject({ title: "two", titleManual: true });
    expect(s.activeTabId("/t1")).toBe(tabs[1].id);
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([3]);
    expect(s.restored.value).toBe(true);
  });

  it("the repository of each folder comes back with its terminals; a damaged one, or none (an older record), gives the folder itself", async () => {
    const tab = (sessionId: number, cwd: string) => ({ sessionId, type: "shell", title: "s", titleManual: false, readOnly: false, cwd });
    const folders: [string, unknown][] = [["/a-wt", "/a"], ["/a", "/a"], ["/old", undefined], ["/bad", { path: "/a" }]];
    store.set(TERMINAL_TABS_KEY, JSON.stringify({
      v: 1,
      scopes: folders.map(([scope, repo], i) => ({ scope, repo, tabs: [tab(i + 1, scope)], activeSessionId: null })),
    }));
    vi.mocked(terminalList).mockResolvedValueOnce(folders.map(([cwd], i) => info(i + 1, "shell", cwd)));
    await restoreTerminalSessions();
    const sessions = useTerminalSessions();
    expect(sessions.scopesOf("/a")).toEqual(["/a-wt", "/a"]);
    expect(sessions.scopesOf("/old")).toEqual(["/old"]);
    expect(sessions.scopesOf("/bad")).toEqual(["/bad"]);
    // And is saved again.
    await Promise.resolve();
    const saved = JSON.parse(store.get(TERMINAL_TABS_KEY)!) as TabRecord;
    expect(saved.scopes.map((s) => [s.scope, s.repo])).toEqual([["/a-wt", "/a"], ["/a", undefined], ["/old", undefined], ["/bad", undefined]]);
    // Once its last terminal is closed, the folder is no longer held.
    await sessions.disposeScope("/a-wt");
    expect(sessions.scopesOf("/a")).toEqual(["/a"]);
  });

  it("a shell tab keeps the agent seen in it; a damaged or missing one is none", async () => {
    vi.mocked(terminalList).mockResolvedValue([info(1, "shell", "/t1"), info(2, "shell", "/t1"), info(3, "shell", "/t1")]);
    const tab = (sessionId: number, extra: object) =>
      ({ sessionId, type: "shell", title: "s", titleManual: false, readOnly: false, cwd: "/t1", ...extra });
    store.set(TERMINAL_TABS_KEY, JSON.stringify({
      v: 1,
      scopes: [{ scope: "/t1", tabs: [tab(1, { agentSeen: "claude" }), tab(2, { agentSeen: "rm -rf" }), tab(3, {})], activeSessionId: 1 }],
    }));
    await restoreTerminalSessions();
    expect(useTerminalSessions().tabsFor("/t1").map((t) => t.agentSeen)).toEqual(["claude", null, null]);
  });

  it("a replayed chunk is routed flagged and refreshes nothing", async () => {
    vi.useFakeTimers();
    vi.mocked(terminalList).mockResolvedValue([info(5, "shell", "/t1")]);
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => { opts.onReplay?.("old"); });
    store.set(TERMINAL_TABS_KEY, JSON.stringify({
      v: 1,
      scopes: [{ scope: "/t1", tabs: [{ sessionId: 5, type: "shell", title: "s", titleManual: false, readOnly: false, cwd: "/t1" }], activeSessionId: 5 }],
    }));
    const s = useTerminalSessions();
    const refreshed: string[] = [];
    s.setMutationHandler((scope) => refreshed.push(scope));
    await restoreTerminalSessions();
    const got: Array<[string, boolean]> = [];
    attachTerminal(s.tabsFor("/t1")[0].id, (c, replay) => got.push([c, replay]));
    vi.advanceTimersByTime(5000);
    expect(got).toEqual([["old", true]]);
    expect(refreshed).toEqual([]);
  });

  it("a failed list still settles restore, with no tabs", async () => {
    vi.mocked(terminalList).mockRejectedValue(new Error("down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(restoreTerminalSessions()).resolves.toBeUndefined();
    err.mockRestore();
    const s = useTerminalSessions();
    expect(s.restored.value).toBe(true);
    expect(s.tabsFor("/t1")).toEqual([]);
  });

  it("adoptUnclaimed attaches the picked sessions with the kind's look", async () => {
    vi.mocked(terminalList).mockResolvedValue([info(3, "shell", "/x"), info(4, "shell", "/y")]);
    await restoreTerminalSessions();
    const s = useTerminalSessions();
    await adoptUnclaimed("/x", (i) => i.cwd === "/x");
    expect(s.tabsFor("/x")).toHaveLength(1);
    expect(s.tabsFor("/x")[0]).toMatchObject({ sessionId: 3, type: "shell", title: defaultTabTitle("shell"), readOnly: false });
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([4]);
  });

  it("adoptUnclaimed makes a command session a read-only shell", async () => {
    vi.mocked(terminalList).mockResolvedValue([info(3, "command", "/x")]);
    await restoreTerminalSessions();
    await adoptUnclaimed("/x", () => true);
    const s = useTerminalSessions();
    expect(s.tabsFor("/x")[0]).toMatchObject({ type: "shell", readOnly: true });
    expect(s.unclaimed.value).toEqual([]);
  });

  it("a failed restore leaves the old record in place", async () => {
    vi.mocked(terminalList).mockRejectedValue(new Error("down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    store.set(TERMINAL_TABS_KEY, "kept");
    await restoreTerminalSessions();
    await new Promise((r) => setTimeout(r, 0));
    err.mockRestore();
    expect(store.get(TERMINAL_TABS_KEY)).toBe("kept");
  });

  it("a hook tab cancelled while waiting for the restore keeps no output buffered", async () => {
    let list!: (l: TerminalSessionInfo[]) => void;
    vi.mocked(terminalList).mockImplementationOnce(() => new Promise((r) => (list = r)));
    const restoring = restoreTerminalSessions();
    const s = useTerminalSessions();
    const done = runHookTab("setup", "/wt/a", "/repo", "/wt/a", "a", "h");
    await vi.waitFor(() => expect(list).toBeTypeOf("function"));
    await s.disposeScope("/wt/a");
    list([]);
    await restoring;
    const { code, tabId } = await done;
    expect(code).toBeNull();
    expect(worktreeRunHook).not.toHaveBeenCalled();
    const got: string[] = [];
    attachTerminal(tabId, (c) => got.push(c));
    expect(got).toEqual([]);
  });
});
