import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  worktreeRunHook: vi.fn(async () => 7),
}));

import { useTerminalSessions, __resetForTests } from "../useTerminalSessions";
import {
  routeOutput,
  attachTerminal,
  openSession,
  runHookTab,
  MAX_BUFFERED_CHARS,
  __resetOutputForTests,
} from "../terminalOutput";
import { useSettings } from "../useSettings";
import { terminalOpen, worktreeRunHook } from "../../utils/backend";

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
