import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
}));

import { useTerminalSessions, __resetForTests, onTabExit } from "../useTerminalSessions";
import { terminalAttach } from "../../utils/backend";
import type { TerminalSessionInfo } from "../../utils/backend";

const info = (id: number, alive = true, exitCode: number | null = null): TerminalSessionInfo => ({
  id,
  cwd: "/r",
  kind: "claude",
  alive,
  exitCode,
  cols: 80,
  rows: 24,
});

/** Opens a tab whose session exit the test fires. */
async function openWithExit(s: ReturnType<typeof useTerminalSessions>, scope = "/r") {
  let exit: (code: number | null) => void = () => {};
  const tab = await s.openTab(scope, scope, () => {}, {
    type: "claude",
    spawn: async (_o, onExit) => {
      exit = onExit;
      return 5;
    },
  });
  return { tab, exit: (code: number | null) => exit(code) };
}

describe("useTerminalSessions — onTabExit", () => {
  beforeEach(() => {
    __resetForTests();
    vi.clearAllMocks();
  });

  it("a live exit of a listed tab is announced once, with its code", async () => {
    const s = useTerminalSessions();
    const seen: Array<[string, number, number | null]> = [];
    onTabExit((scope, tab, code) => seen.push([scope, tab.id, code]));
    const { tab, exit } = await openWithExit(s);
    expect(tab.exitCode).toBeNull();
    exit(3);
    exit(3);
    expect(seen).toEqual([["/r", tab.id, 3]]);
    expect(tab.exitCode).toBe(3);
  });

  it("a killed session has no exit code", async () => {
    const s = useTerminalSessions();
    const codes: Array<number | null> = [];
    onTabExit((_s, _t, code) => codes.push(code));
    const { tab, exit } = await openWithExit(s);
    exit(null);
    expect(codes).toEqual([null]);
    expect(tab.exitCode).toBeNull();
  });

  it("no exit entry for a tab the user closed, or a disposed scope", async () => {
    const s = useTerminalSessions();
    const cb = vi.fn();
    onTabExit(cb);
    const a = await openWithExit(s);
    await s.closeTab("/r", a.tab.id);
    a.exit(0);
    const b = await openWithExit(s, "/q");
    await s.disposeScope("/q");
    b.exit(0);
    expect(cb).not.toHaveBeenCalled();
  });

  it("an attached session that exits live is announced", async () => {
    let exit: (code: number | null) => void = () => {};
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => {
      exit = opts.onExit!;
    });
    const s = useTerminalSessions();
    const cb = vi.fn();
    onTabExit(cb);
    const tab = await s.attachSession("/r", info(6), { type: "claude" }, () => {});
    exit(0);
    expect(cb).toHaveBeenCalledWith("/r", tab, 0);
    expect(tab.exitCode).toBe(0);
  });

  it("an attach of an already-ended session after a reload is not announced", async () => {
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => {
      opts.onExit?.(3);
    });
    const s = useTerminalSessions();
    const cb = vi.fn();
    onTabExit(cb);
    const tab = await s.attachSession("/r", info(8, false, 3), { type: "claude" }, () => {});
    expect(cb).not.toHaveBeenCalled();
    expect(tab).toMatchObject({ alive: false, status: "exited", exitCode: 3 });
  });

  it("a listener that throws does not stop the others; unsubscribe stops it", async () => {
    const s = useTerminalSessions();
    const second = vi.fn();
    const off = onTabExit(() => {
      throw new Error("boom");
    });
    onTabExit(second);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await openWithExit(s);
    a.exit(0);
    expect(second).toHaveBeenCalledTimes(1);
    off();
    const b = await openWithExit(s);
    b.exit(0);
    expect(second).toHaveBeenCalledTimes(2);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});
