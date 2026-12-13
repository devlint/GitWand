import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
}));

import { useTerminalSessions, __resetForTests, onTabExit } from "../useTerminalSessions";
import { terminalAttach, terminalClose } from "../../utils/backend";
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

describe("useTerminalSessions — a clean exit closes the tab (QA 2026-12-11)", () => {
  beforeEach(() => {
    __resetForTests();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    // The interface has mounted and shows "/r".
    useTerminalSessions().setShownScope("/r");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Long enough in view to count as seen. */
  const look = () => vi.advanceTimersByTime(1000);

  /** Past the quick-exit window: the session ran a while. */
  const later = () => vi.setSystemTime(Date.now() + 5000);

  /** Opens a tab of `type` whose session exit the test fires. */
  async function open(s: ReturnType<typeof useTerminalSessions>, type: "claude" | "shell" | "setup") {
    let exit: (code: number | null) => void = () => {};
    const tab = await s.openTab("/r", "/r", () => {}, {
      type,
      spawn: async (_o, onExit) => {
        exit = onExit;
        return 7;
      },
    });
    return { tab, exit: (code: number | null) => exit(code) };
  }

  it("an agent tab that exits with 0 leaves the list, its session released, after its exit is announced", async () => {
    const s = useTerminalSessions();
    const seen: number[] = [];
    onTabExit((_s, t) => seen.push(s.tabsFor("/r").includes(t) ? 1 : 0));
    const { tab, exit } = await open(s, "claude");
    later();
    exit(0);
    await Promise.resolve();
    expect(seen).toEqual([1]); // the feed reads the tab while it is still listed
    expect(s.tabsFor("/r")).not.toContain(tab);
    expect(terminalClose).toHaveBeenCalledWith(7);
  });

  it("a shell tab that exits with 0 closes too", async () => {
    const s = useTerminalSessions();
    const { tab, exit } = await open(s, "shell");
    later();
    exit(0);
    expect(s.tabsFor("/r")).not.toContain(tab);
  });

  it("a failed or killed session stays, to read its error and code", async () => {
    const s = useTerminalSessions();
    const a = await open(s, "claude");
    a.exit(2);
    const b = await open(s, "shell");
    later();
    b.exit(null);
    expect(s.tabsFor("/r")).toEqual([a.tab, b.tab]);
    expect(a.tab).toMatchObject({ status: "exited", exitCode: 2 });
  });

  it("a hook tab stays: its output is the point", async () => {
    const s = useTerminalSessions();
    const { tab, exit } = await open(s, "setup");
    later();
    exit(0);
    expect(s.tabsFor("/r")).toContain(tab);
  });

  it("an attached session that exits live with 0 closes; one that had ended cleanly before the reload closes once seen", async () => {
    let exit: (code: number | null) => void = () => {};
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => {
      exit = opts.onExit!;
    });
    const s = useTerminalSessions();
    const live = await s.attachSession("/r", info(6), { type: "claude" }, () => {});
    later();
    exit(0);
    expect(s.tabsFor("/r")).not.toContain(live);

    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => {
      opts.onExit?.(0);
    });
    const ended = await s.attachSession("/r", info(8, false, 0), { type: "claude" }, () => {});
    expect(s.tabsFor("/r")).toContain(ended); // on screen
    look(); // seen
    s.setShownScope("/other"); // left
    expect(s.tabsFor("/r")).not.toContain(ended);

    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => {
      opts.onExit?.(1);
    });
    const failed = await s.attachSession("/r", info(9, false, 1), { type: "claude" }, () => {});
    s.setShownScope("/r");
    look();
    s.setShownScope("/other");
    expect(s.tabsFor("/r")).toContain(failed);
  });

  it("a clean exit right after the spawn keeps the tab, to read why (a wrapper that prints and exits 0)", async () => {
    const s = useTerminalSessions();
    const { tab, exit } = await open(s, "claude");
    vi.setSystemTime(Date.now() + 1000);
    exit(0);
    expect(s.tabsFor("/r")).toContain(tab);
    expect(tab).toMatchObject({ status: "exited", exitCode: 0 });
  });

  it("a reattached session that exits cleanly right after the attach keeps its tab", async () => {
    let exit: (code: number | null) => void = () => {};
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => {
      exit = opts.onExit!;
    });
    const s = useTerminalSessions();
    const tab = await s.attachSession("/r", info(11), { type: "claude" }, () => {});
    vi.setSystemTime(Date.now() + 1000);
    exit(0);
    expect(s.tabsFor("/r")).toContain(tab);
  });

  it("the quick-exit window counts from the session being up, not from a slow spawn", async () => {
    const s = useTerminalSessions();
    let exit: (code: number | null) => void = () => {};
    const tab = await s.openTab("/r", "/r", () => {}, {
      type: "claude",
      spawn: async (_o, onExit) => {
        exit = onExit;
        vi.setSystemTime(Date.now() + 5000); // the PTY took 5 s to come up
        return 9;
      },
    });
    vi.setSystemTime(Date.now() + 1000);
    exit(0);
    expect(s.tabsFor("/r")).toContain(tab);
  });

  it("a background tab that exits with 0 stays until it has been seen, then closes when left", async () => {
    const s = useTerminalSessions();
    const bg = await open(s, "claude");
    const front = await open(s, "shell"); // now the active tab
    later();
    bg.exit(0);
    expect(s.tabsFor("/r")).toContain(bg.tab);
    expect(bg.tab.status).toBe("exited");
    s.setActive("/r", front.tab.id); // still not seen
    expect(s.tabsFor("/r")).toContain(bg.tab);
    s.setActive("/r", bg.tab.id); // in view
    look(); // seen: its last output is read
    expect(s.tabsFor("/r")).toContain(bg.tab);
    s.setActive("/r", front.tab.id); // left
    expect(s.tabsFor("/r")).not.toContain(bg.tab);
    expect(s.tabsFor("/r")).toContain(front.tab);
  });

  it("an active tab whose scope is off screen waits for its scope to be shown, then left", async () => {
    const s = useTerminalSessions();
    s.setShownScope("/other");
    const t = await open(s, "claude");
    later();
    t.exit(0);
    expect(s.tabsFor("/r")).toContain(t.tab);
    s.setShownScope("/r");
    look();
    expect(s.tabsFor("/r")).toContain(t.tab);
    s.setShownScope("/other");
    expect(s.tabsFor("/r")).not.toContain(t.tab);
  });

  it("a pending tab made active by another tab's close is seen, then closes when left", async () => {
    const s = useTerminalSessions();
    s.setShownScope("/r");
    const bg = await open(s, "claude");
    const front = await open(s, "shell");
    later();
    bg.exit(0);
    await s.closeTab("/r", front.tab.id); // bg is now the active tab, on screen
    look();
    expect(s.tabsFor("/r")).toEqual([bg.tab]);
    s.setShownScope(null); // the terminal is hidden: left
    expect(s.tabsFor("/r")).toEqual([]);
  });

  it("a glimpse is not a read: a tab left within a second of coming into view stays", async () => {
    const s = useTerminalSessions();
    const bg = await open(s, "claude");
    const front = await open(s, "shell");
    later();
    bg.exit(0);
    s.setActive("/r", bg.tab.id);
    vi.advanceTimersByTime(300);
    s.setActive("/r", front.tab.id);
    look();
    expect(s.tabsFor("/r")).toContain(bg.tab);
  });

  it("before the interface says what it shows (a reload), no tab is in view", async () => {
    const s = useTerminalSessions();
    s.setShownScope(undefined);
    const t = await open(s, "claude");
    later();
    t.exit(0);
    look();
    expect(s.tabsFor("/r")).toContain(t.tab);
    s.setShownScope("/other"); // mounted, on another task: never seen
    expect(s.tabsFor("/r")).toContain(t.tab);
  });

  it("a pending tab the user closes is forgotten", async () => {
    const s = useTerminalSessions();
    const bg = await open(s, "claude");
    const front = await open(s, "shell");
    later();
    bg.exit(0);
    await s.closeTab("/r", bg.tab.id);
    s.setActive("/r", front.tab.id);
    expect(s.tabsFor("/r")).toEqual([front.tab]);
  });

  it("a close that fails is logged, not left unhandled", async () => {
    vi.mocked(terminalClose).mockRejectedValueOnce(new Error("gone"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = useTerminalSessions();
    const { exit } = await open(s, "claude");
    later();
    exit(0);
    await new Promise((r) => setImmediate(r));
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
