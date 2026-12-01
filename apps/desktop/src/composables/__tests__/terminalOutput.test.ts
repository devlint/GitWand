import { describe, it, expect, vi, beforeEach } from "vitest";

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
import { worktreeRunHook } from "../../utils/backend";

describe("terminalOutput", () => {
  beforeEach(() => {
    __resetForTests();
    __resetOutputForTests();
    vi.clearAllMocks();
  });

  it("buffers until a terminal attaches, then flushes in order and streams", () => {
    routeOutput(1, "a"); routeOutput(1, "b");
    const got: string[] = [];
    attachTerminal(1, (c) => got.push(c));
    routeOutput(1, "c");
    expect(got).toEqual(["a", "b", "c"]);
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
});
