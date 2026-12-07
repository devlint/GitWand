import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { watch } from "vue";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
}));

import { useTerminalSessions, __resetForTests, simulateChunkForTab, onTabRemoved } from "../useTerminalSessions";
import { terminalAttach, terminalClose, terminalOpen } from "../../utils/backend";
import type { TerminalSessionInfo } from "../../utils/backend";
import { TERMINAL_TABS_KEY, type TabRecord } from "../../utils/terminalTabRecord";

describe("useTerminalSessions", () => {
  beforeEach(() => {
    __resetForTests();
    vi.clearAllMocks();
  });

  it("starts unknown and knows its agent", async () => {
    const s = useTerminalSessions();
    const c = await s.openTab("/r", "/r", () => {}, { type: "claude" });
    expect(c).toMatchObject({ status: "unknown", statusSource: null, agentSeen: "claude", hooked: false });
    expect((await s.openTab("/r", "/r", () => {})).agentSeen).toBeNull();
  });

  it("an exit makes it exited, from the process", async () => {
    const s = useTerminalSessions();
    let exit: (code: number | null) => void = () => {};
    const t = await s.openTab("/r", "/r", () => {}, {
      spawn: async (_o, onExit) => {
        exit = onExit;
        return 5;
      },
    });
    exit(0);
    expect(t).toMatchObject({ status: "exited", statusSource: "process", alive: false });
  });

  it("finds a tab by session id", async () => {
    const s = useTerminalSessions();
    const t = await s.openTab("/r", "/r", () => {});
    expect(s.tabBySession(42)).toEqual({ scope: "/r", tab: t });
    expect(s.tabBySession(7)).toBeNull();
  });

  // The workspace's `tabsOf` (WorkspaceBody.vue) relies on it: a task whose
  // scope broke it would have running tabs and no surface.
  it("a scope has an active tab exactly when it has tabs, after every operation", async () => {
    const s = useTerminalSessions();
    const scopes = ["/repo/a", "/repo/b"];
    const check = (step: string) => {
      for (const scope of scopes) {
        expect(s.activeTabId(scope) === null, `${step} — ${scope}`).toBe(s.tabsFor(scope).length === 0);
      }
    };
    check("start");
    const a1 = await s.openTab("/repo/a", "/repo/a", () => {});
    check("open a1");
    const a2 = await s.openTab("/repo/a", "/wt/x", () => {});
    check("open a2");
    await s.openTab("/repo/b", "/wt/x/sub", () => {});
    check("open b1");
    await expect(
      s.openTab("/repo/a", "/repo/a", () => {}, { spawn: async () => Promise.reject(new Error("spawn failed")) }),
    ).rejects.toThrow("spawn failed");
    check("failed spawn next to tabs");
    await expect(
      s.openTab("/repo/c", "/repo/c", () => {}, { spawn: async () => Promise.reject(new Error("spawn failed")) }),
    ).rejects.toThrow("spawn failed");
    scopes.push("/repo/c");
    check("failed spawn in an empty scope");
    await s.closeTab("/repo/a", a1.id);
    check("close a background tab");
    s.setActive("/repo/a", a2.id);
    await s.closeTab("/repo/a", a2.id);
    check("close the last tab");
    await s.openTab("/repo/a", "/repo/a", () => {});
    await s.openTab("/repo/a", "/wt/x", () => {});
    check("reopen");
    await s.disposeCwd("/wt/x");
    check("disposeCwd across scopes");
    await s.disposeScope("/repo/a");
    check("disposeScope");
    await s.openTab("/repo/b", "/repo/b", () => {});
    await s.disposeAll();
    check("disposeAll");
  });

  it("closeTab moves the active tab before the backend answers: a second close meanwhile closes the next tab", async () => {
    const s = useTerminalSessions();
    vi.mocked(terminalOpen).mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    await s.openTab("/repo/a", "/repo/a", () => {});
    await s.openTab("/repo/a", "/repo/a", () => {});
    const last = await s.openTab("/repo/a", "/repo/a", () => {});
    const first = s.closeTab("/repo/a", last.id);
    expect(s.activeTabId("/repo/a")).toBe(s.tabsFor("/repo/a")[1].id);
    const second = s.closeTab("/repo/a", s.activeTabId("/repo/a")!);
    await Promise.all([first, second]);
    expect(s.tabsFor("/repo/a")).toHaveLength(1);
    expect(s.activeTabId("/repo/a")).toBe(s.tabsFor("/repo/a")[0].id);
  });

  it("scope les onglets par repoPath", async () => {
    const s = useTerminalSessions();
    await s.openTab("/repo/a", "/repo/a", () => {});
    expect(s.tabsFor("/repo/a")).toHaveLength(1);
    expect(s.tabsFor("/repo/b")).toHaveLength(0);
  });

  it("openTab crée un onglet actif avec un sessionId backend", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/repo/a", "/repo/a", () => {});
    expect(tab.sessionId).toBe(42);
    expect(s.activeTabId("/repo/a")).toBe(tab.id);
    expect(tab.alive).toBe(true);
  });

  it("closeTab appelle le backend et retire l'onglet", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/repo/a", "/repo/a", () => {});
    await s.closeTab("/repo/a", tab.id);
    expect(terminalClose).toHaveBeenCalledWith(42);
    expect(s.tabsFor("/repo/a")).toHaveLength(0);
  });

  it("disposeCwd ferme les onglets ouverts dans un worktree, et seulement eux", async () => {
    const s = useTerminalSessions();
    vi.mocked(terminalOpen).mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    await s.openTab("/repo/a", "/repo/a", () => {});
    const inWt = await s.openTab("/repo/a", "/wt/task/sub", () => {});
    await s.openTab("/repo/a", "/wt/task2", () => {});
    await s.disposeCwd("/wt/task");
    expect(terminalClose).toHaveBeenCalledTimes(1);
    expect(terminalClose).toHaveBeenCalledWith(2);
    expect(s.tabsFor("/repo/a").map((t) => t.cwd)).toEqual(["/repo/a", "/wt/task2"]);
    expect(s.activeTabId("/repo/a")).not.toBe(inWt.id);
  });

  it("openTab with spawn runs it instead of terminalOpen, read-only, and marks the tab dead on exit", async () => {
    const s = useTerminalSessions();
    let exit: ((code: number | null) => void) | null = null;
    const codes: (number | null)[] = [];
    const tab = await s.openTab("/repo/a", "/wt/x", () => {}, {
      type: "setup",
      title: "Setup · x",
      readOnly: true,
      onExit: (c) => codes.push(c),
      spawn: async (_onChunk, onExit) => {
        exit = onExit;
        return 7;
      },
    });
    expect(terminalOpen).not.toHaveBeenCalled();
    expect(tab.sessionId).toBe(7);
    expect(tab.title).toBe("Setup · x");
    expect(tab.readOnly).toBe(true);
    expect(tab.alive).toBe(true);
    exit!(2);
    expect(tab.alive).toBe(false);
    expect(codes).toEqual([2]);
  });

  it("setTitleFromShell n'écrase pas un titre manuel", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/repo/a", "/repo/a", () => {});
    s.renameTab("/repo/a", tab.id, "build");
    s.setTitleFromShell("/repo/a", tab.id, "vim");
    expect(s.tabsFor("/repo/a")[0].title).toBe("build");
  });

  it("notifyOutput appelle le mutation handler après debounce", async () => {
    vi.useFakeTimers();
    const s = useTerminalSessions();
    const cb = vi.fn();
    s.setMutationHandler(cb);
    await s.openTab("/repo/a", "/repo/a", () => {});
    s.notifyOutput("/repo/a");
    expect(cb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(800);
    expect(cb).toHaveBeenCalledWith("/repo/a");
    vi.useRealTimers();
  });

  it("notifyOutput coalesce : appels multiples dans la fenêtre ne déclenchent le handler qu'une fois", async () => {
    vi.useFakeTimers();
    const s = useTerminalSessions();
    const cb = vi.fn();
    s.setMutationHandler(cb);
    await s.openTab("/repo/a", "/repo/a", () => {});
    s.notifyOutput("/repo/a");
    vi.advanceTimersByTime(400);
    // second call resets the debounce window
    s.notifyOutput("/repo/a");
    // 400ms past the second call — not yet at 800ms
    vi.advanceTimersByTime(400);
    expect(cb).not.toHaveBeenCalled();
    // advance past the full 800ms window from the last call
    vi.advanceTimersByTime(401);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith("/repo/a");
    vi.useRealTimers();
  });

  it("notifyOutput : un flux continu ne peut pas repousser le refresh indéfiniment (cap maxWait)", async () => {
    vi.useFakeTimers();
    const s = useTerminalSessions();
    const cb = vi.fn();
    s.setMutationHandler(cb);
    await s.openTab("/repo/a", "/repo/a", () => {});
    // Output every 400ms — never lets the 800ms debounce window elapse, the
    // exact starvation case (tail -f, dev server, streaming agent) that would
    // otherwise prevent a post-commit refresh from ever firing.
    for (let t = 0; t < 5000; t += 400) {
      s.notifyOutput("/repo/a");
      vi.advanceTimersByTime(400);
    }
    // Despite the unbroken stream, the 4000ms maxWait cap must have fired.
    expect(cb).toHaveBeenCalledWith("/repo/a");
    vi.useRealTimers();
  });

  it("disposeScope ferme toutes les sessions du repo", async () => {
    const s = useTerminalSessions();
    await s.openTab("/repo/b", "/repo/b", () => {});
    await s.openTab("/repo/b", "/repo/b", () => {});
    await s.disposeScope("/repo/b");
    expect(s.tabsFor("/repo/b")).toHaveLength(0);
    expect(terminalClose).toHaveBeenCalled();
  });

  it("disposeScope keeps a tab whose session could not be closed listed, and fails", async () => {
    const s = useTerminalSessions();
    const gone: number[] = [];
    onTabRemoved((id) => gone.push(id));
    vi.mocked(terminalOpen).mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const ok = await s.openTab("/wt/a", "/wt/a", () => {});
    const stuck = await s.openTab("/wt/a", "/wt/a", () => {});
    vi.mocked(terminalClose).mockImplementation(async (id: number) => {
      if (id === 2) throw new Error("pty stuck");
    });
    await expect(s.disposeScope("/wt/a")).rejects.toThrow("pty stuck");
    // The closed one is gone; the stuck one still runs, so it is still listed.
    expect(s.tabsFor("/wt/a")).toEqual([stuck]);
    expect(s.activeTabId("/wt/a")).toBe(stuck.id);
    expect(gone).toEqual([ok.id]);
    vi.mocked(terminalClose).mockImplementation(async () => {});
    await s.disposeScope("/wt/a");
    expect(s.tabsFor("/wt/a")).toEqual([]);
    expect(gone).toEqual([ok.id, stuck.id]);
  });

  it("disposeScope attend et ferme un onglet dont le PTY s'ouvre encore", async () => {
    const s = useTerminalSessions();
    let spawned!: (id: number) => void;
    vi.mocked(terminalOpen).mockImplementationOnce(
      () => new Promise<number>((resolve) => { spawned = resolve; }),
    );
    const opening = s.openTab("/repo/a", "/repo/a", () => {});
    let disposed = false;
    const disposing = s.disposeScope("/repo/a").then(() => { disposed = true; });
    await Promise.resolve();
    expect(disposed).toBe(false); // still waiting for the spawn
    spawned(7);
    await disposing;
    await opening;
    expect(terminalClose).toHaveBeenCalledWith(7);
    expect(s.tabsFor("/repo/a")).toHaveLength(0);
  });

  it("openTab crée un onglet de type 'shell' par défaut", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/repo/a", "/repo/a", () => {});
    expect(tab.type).toBe("shell");
  });

  it("openTab crée un onglet de type 'claude' quand opts.type='claude'", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/repo/a", "/repo/a", () => {}, { type: "claude" });
    expect(tab.type).toBe("claude");
  });

  it("hasUnread est faux à l'ouverture", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/repo/a", "/repo/a", () => {});
    expect(tab.hasUnread).toBe(false);
  });

  it("markRead vide le flag hasUnread", async () => {
    const s = useTerminalSessions();
    const tabA = await s.openTab("/repo/a", "/repo/a", () => {});
    const tabB = await s.openTab("/repo/a", "/repo/a", () => {});
    // tabB is now active; tabA is background
    // Simulate a chunk arriving for tabA (not active)
    simulateChunkForTab("/repo/a", tabA.id);
    expect(tabA.hasUnread).toBe(true);
    s.markRead("/repo/a", tabA.id);
    expect(tabA.hasUnread).toBe(false);
  });

  it("hors écran : la sortie de l'onglet actif d'un scope non affiché le marque non lu", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/wt/a", "/wt/a", () => {});
    s.setShownScope("/wt/b");
    simulateChunkForTab("/wt/a", tab.id);
    expect(tab.hasUnread).toBe(true);
  });
  it("scope affiché non suivi (classique) : l'onglet actif ne devient jamais non lu", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/repo/a", "/repo/a", () => {});
    simulateChunkForTab("/repo/a", tab.id);
    expect(tab.hasUnread).toBe(false);
  });
  it("liveCount compte les onglets vivants de tous les scopes ; disposeAll les ferme tous", async () => {
    const s = useTerminalSessions();
    await s.openTab("/wt/a", "/wt/a", () => {});
    await s.openTab("/wt/b", "/wt/b", () => {});
    expect(s.liveCount()).toBe(2);
    await s.disposeAll();
    expect(s.liveCount()).toBe(0);
    expect(terminalClose).toHaveBeenCalledTimes(2);
  });
  it("onTabRemoved est appelé pour closeTab, disposeScope et disposeCwd", async () => {
    const s = useTerminalSessions();
    const gone: number[] = [];
    onTabRemoved((id) => gone.push(id));
    const a = await s.openTab("/wt/a", "/wt/a", () => {});
    const b = await s.openTab("/wt/b", "/wt/b", () => {});
    const c = await s.openTab("/wt/c", "/wt/c/sub", () => {});
    await s.closeTab("/wt/a", a.id);
    await s.disposeScope("/wt/b");
    await s.disposeCwd("/wt/c");
    expect(gone).toEqual([a.id, b.id, c.id]);
  });

  it("un écouteur onTabRemoved qui lève ne fuit pas la session ni ne coupe les autres écouteurs", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = useTerminalSessions();
    const gone: number[] = [];
    onTabRemoved(() => { throw new Error("boom"); });
    onTabRemoved((id) => gone.push(id));
    const tab = await s.openTab("/wt/a", "/wt/a", () => {});
    await s.closeTab("/wt/a", tab.id);
    expect(terminalClose).toHaveBeenCalledWith(42);
    expect(gone).toEqual([tab.id]);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
  it("scope suivi sans scope affiché (null) : l'onglet actif de tout scope devient non lu", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/wt/a", "/wt/a", () => {});
    s.setShownScope(null);
    simulateChunkForTab("/wt/a", tab.id);
    expect(tab.hasUnread).toBe(true);
  });
  it("scope affiché : l'onglet actif de ce scope ne devient pas non lu", async () => {
    const s = useTerminalSessions();
    const tab = await s.openTab("/wt/a", "/wt/a", () => {});
    s.setShownScope("/wt/a");
    simulateChunkForTab("/wt/a", tab.id);
    expect(tab.hasUnread).toBe(false);
  });
});

describe("useTerminalSessions — tab state changes are reactive", () => {
  beforeEach(() => {
    __resetForTests();
    vi.clearAllMocks();
  });

  /** terminalOpen that hands back the session's output and exit callbacks once it resolves. */
  function capturingOpen() {
    const cb: { output?: (chunk: string) => void; exit?: (code: number | null) => void } = {};
    let resolve!: (id: number) => void;
    vi.mocked(terminalOpen).mockImplementationOnce((_cwd, opts, onOutput) => {
      cb.output = onOutput;
      cb.exit = opts.onExit;
      return new Promise<number>((r) => (resolve = r));
    });
    return { cb, resolve: (id: number) => resolve(id) };
  }

  it("a watcher on hasUnread fires when real output reaches a background tab", async () => {
    const s = useTerminalSessions();
    const open = capturingOpen();
    const opening = s.openTab("/repo/a", "/repo/a", () => {});
    open.resolve(7);
    await opening;
    await s.openTab("/repo/a", "/repo/a", () => {}); // the first tab is now in the background
    const seen: boolean[] = [];
    const stop = watch(() => s.tabsFor("/repo/a")[0].hasUnread, (v) => seen.push(v), { flush: "sync" });
    open.cb.output!("hello");
    stop();
    expect(seen).toEqual([true]);
  });

  it("a watcher on alive fires when the session exits", async () => {
    const s = useTerminalSessions();
    const open = capturingOpen();
    const opening = s.openTab("/repo/a", "/repo/a", () => {});
    open.resolve(7);
    await opening;
    const seen: boolean[] = [];
    const stop = watch(() => s.tabsFor("/repo/a")[0].alive, (v) => seen.push(v), { flush: "sync" });
    open.cb.exit!(0);
    stop();
    expect(seen).toEqual([false]);
  });

  it("a watcher on sessionId fires when the spawn resolves", async () => {
    const s = useTerminalSessions();
    const open = capturingOpen();
    const opening = s.openTab("/repo/a", "/repo/a", () => {});
    const seen: number[] = [];
    const stop = watch(() => s.tabsFor("/repo/a")[0].sessionId, (v) => seen.push(v), { flush: "sync" });
    open.resolve(7);
    const tab = await opening;
    stop();
    expect(seen).toEqual([7]);
    // The tab openTab returns is the one listed.
    expect(s.tabsFor("/repo/a").includes(tab)).toBe(true);
    expect(s.tabsFor("/repo/a").indexOf(tab)).toBe(0);
  });
});

describe("useTerminalSessions — restore and the tab record", () => {
  let store: Map<string, string>;
  let readRecord: () => TabRecord | null;
  const flush = () => new Promise<void>((r) => setTimeout(r, 0));
  const info = (id: number, kind = "shell", cwd = "/t"): TerminalSessionInfo =>
    ({ id, cwd, kind, alive: true, exitCode: null, cols: 80, rows: 24 });

  beforeEach(() => {
    __resetForTests();
    vi.clearAllMocks();
    store = new Map();
    readRecord = () => JSON.parse(store.get(TERMINAL_TABS_KEY) ?? "null") as TabRecord | null;
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("writes the record when a tab gets its session, not while it spawns", async () => {
    const s = useTerminalSessions();
    s.beginRestore(Promise.resolve());
    await s.whenRestored();
    let resolve!: (id: number) => void;
    vi.mocked(terminalOpen).mockImplementationOnce(() => new Promise<number>((r) => (resolve = r)));
    const opening = s.openTab("/r", "/r", () => {});
    await flush();
    expect(terminalOpen).toHaveBeenCalled();
    expect(readRecord()?.scopes ?? []).toEqual([]);
    resolve(9);
    await opening;
    await flush();
    expect(readRecord()?.scopes).toEqual([{
      scope: "/r",
      tabs: [{ sessionId: 9, type: "shell", title: "shell", titleManual: false, readOnly: false, cwd: "/r" }],
      activeSessionId: 9,
    }]);
  });

  it("does not write before restore settles", async () => {
    const s = useTerminalSessions();
    let settle!: () => void;
    s.beginRestore(new Promise<void>((r) => (settle = r)));
    const tab = await s.attachSession("/r", info(4), { type: "shell" }, () => {});
    s.renameTab("/r", tab.id, "named");
    await flush();
    expect(store.has(TERMINAL_TABS_KEY)).toBe(false);
    expect(s.restored.value).toBe(false);
    settle();
    await s.whenRestored();
    await flush();
    expect(s.restored.value).toBe(true);
    expect(readRecord()?.scopes[0].tabs[0]).toMatchObject({ sessionId: 4, title: "named", titleManual: true });
  });

  it("openTab waits for restore", async () => {
    const s = useTerminalSessions();
    let settle!: () => void;
    s.beginRestore(new Promise<void>((r) => (settle = r)));
    const opening = s.openTab("/r", "/r", () => {});
    await flush();
    expect(terminalOpen).not.toHaveBeenCalled();
    settle();
    await opening;
    expect(terminalOpen).toHaveBeenCalledTimes(1);
  });

  it("openTab still opens when restore failed", async () => {
    const s = useTerminalSessions();
    s.beginRestore(Promise.reject(new Error("no")));
    await s.openTab("/r", "/r", () => {});
    expect(terminalOpen).toHaveBeenCalledTimes(1);
  });

  it("attachSession restores a tab in place", async () => {
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts, onOutput) => {
      opts.onReplay?.("old");
      onOutput("new");
    });
    const s = useTerminalSessions();
    s.setShownScope("/elsewhere"); // off screen: live output marks it unread
    const seen: Array<[number, string, boolean]> = [];
    const pending = s.attachSession(
      "/r",
      info(6, "claude", "/r/wt"),
      { type: "claude", title: "mine", titleManual: true, readOnly: false },
      (id, chunk, replay) => seen.push([id, chunk, replay]),
    );
    // Listed before the attach resolves, already holding its session.
    expect(s.tabsFor("/r")[0]).toMatchObject({ sessionId: 6, cwd: "/r/wt" });
    const tab = await pending;
    expect(terminalAttach).toHaveBeenCalledWith(6, expect.anything(), expect.any(Function));
    expect(tab).toMatchObject({
      sessionId: 6, cwd: "/r/wt", type: "claude", title: "mine", titleManual: true, readOnly: false,
      agentSeen: "claude", alive: true,
    });
    expect(seen).toEqual([[tab.id, "old", true], [tab.id, "new", false]]);
    expect(s.activeTabId("/r")).toBe(tab.id);
  });

  it("a replay alone leaves the tab read", async () => {
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => {
      opts.onReplay?.("old");
    });
    const s = useTerminalSessions();
    s.setShownScope("/elsewhere");
    const tab = await s.attachSession("/r", info(6), { type: "shell" }, () => {});
    expect(tab.hasUnread).toBe(false);
    expect(tab.title).toBe("shell");
    expect(tab.agentSeen).toBeNull();
  });

  it("an ended session comes back exited", async () => {
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => {
      opts.onReplay?.("bye");
      opts.onExit?.(3);
    });
    const s = useTerminalSessions();
    const tab = await s.attachSession("/r", { ...info(8), alive: false, exitCode: 3 }, { type: "shell" }, () => {});
    expect(tab).toMatchObject({ alive: false, status: "exited", statusSource: "process" });
  });

  it("attachSession of an unknown id removes the tab", async () => {
    vi.mocked(terminalAttach).mockRejectedValueOnce(new Error("session not found"));
    const s = useTerminalSessions();
    const removed: number[] = [];
    onTabRemoved((id) => removed.push(id));
    const pending = s.attachSession("/r", info(99), { type: "shell" }, () => {});
    const id = s.tabsFor("/r")[0].id;
    await expect(pending).rejects.toThrow("session not found");
    expect(s.tabsFor("/r")).toEqual([]);
    expect(s.activeTabId("/r")).toBeNull();
    expect(removed).toEqual([id]);
  });

  it("does not take the active tab unless asked, once the scope has one", async () => {
    const s = useTerminalSessions();
    const a = await s.attachSession("/r", info(1), { type: "shell" }, () => {});
    await s.attachSession("/r", info(2), { type: "shell" }, () => {});
    expect(s.activeTabId("/r")).toBe(a.id);
    const c = await s.attachSession("/r", info(3), { type: "shell" }, () => {}, { activate: true });
    expect(s.activeTabId("/r")).toBe(c.id);
  });

  it("unclaimed sessions are set and taken one by one", () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(1), info(2)]);
    expect(s.takeUnclaimed(2)?.id).toBe(2);
    expect(s.takeUnclaimed(2)).toBeNull();
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([1]);
  });

  it("a failed restore keeps the old record; later changes write", async () => {
    store.set(TERMINAL_TABS_KEY, "old");
    const s = useTerminalSessions();
    s.beginRestore(Promise.reject(new Error("down")));
    await s.whenRestored();
    await flush();
    expect(s.restored.value).toBe(true);
    expect(store.get(TERMINAL_TABS_KEY)).toBe("old");
    await s.openTab("/r", "/r", () => {});
    await flush();
    expect(readRecord()?.scopes[0].tabs[0].sessionId).toBe(42);
  });

  it("after restore, openTab lists its tab in the same tick: a dispose right after closes it", async () => {
    const s = useTerminalSessions();
    s.beginRestore(Promise.resolve());
    await s.whenRestored();
    const opening = s.openTab("/r", "/r", () => {});
    expect(s.tabsFor("/r")).toHaveLength(1);
    await s.disposeScope("/r");
    await opening;
    expect(terminalClose).toHaveBeenCalledWith(42);
    expect(s.tabsFor("/r")).toEqual([]);
  });

  it("a dispose while openTab waits for the restore cancels it: nothing spawns", async () => {
    const s = useTerminalSessions();
    let settle!: () => void;
    s.beginRestore(new Promise<void>((r) => (settle = r)));
    const exits: Array<number | null> = [];
    const a = s.openTab("/r", "/r", () => {}, { onExit: (c) => exits.push(c) });
    const b = s.openTab("/q", "/wt/x", () => {});
    const c = s.openTab("/k", "/k", () => {});
    const d = s.openTab("/z", "/z", () => {});
    await s.disposeScope("/r");
    await s.disposeCwd("/wt");
    settle();
    const [ta, tb] = await Promise.all([a, b]);
    expect(ta).toMatchObject({ alive: false, sessionId: -1, status: "exited" });
    expect(tb.alive).toBe(false);
    expect(exits).toEqual([null]);
    expect(s.tabsFor("/r")).toEqual([]);
    expect(s.tabsFor("/q")).toEqual([]);
    await c;
    await d;
    // Only the two not disposed spawned.
    expect(terminalOpen).toHaveBeenCalledTimes(2);
  });

  it("disposeAll cancels every openTab waiting for the restore", async () => {
    const s = useTerminalSessions();
    let settle!: () => void;
    s.beginRestore(new Promise<void>((r) => (settle = r)));
    const a = s.openTab("/r", "/r", () => {});
    await s.disposeAll();
    settle();
    expect((await a).alive).toBe(false);
    expect(terminalOpen).not.toHaveBeenCalled();
    expect(s.tabsFor("/r")).toEqual([]);
  });
});
