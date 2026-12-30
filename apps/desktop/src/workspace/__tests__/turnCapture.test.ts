import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let listener: ((c: any) => void) | null = null;
vi.mock("../../composables/useAgentStatus", () => ({
  onStatusChange: (cb: (c: any) => void) => {
    listener = cb;
    return () => {
      listener = null;
    };
  },
}));

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
  snapshotCaptureTurn: vi.fn(async () => null),
  snapshotList: vi.fn(async () => []),
}));

import { reactive } from "vue";
import { isTurnStart, createTurnCapture, continueRestoreIdentity, restoreIdentityOf, __resetTurnCaptureForTests, SESSIONS_STORAGE_KEY } from "../turnCapture";
import { useTerminalSessions, __resetForTests, type TerminalTab } from "../../composables/useTerminalSessions";
import { terminalOpen } from "../../utils/backend";
import type { SnapshotMeta, SnapshotSession, TurnCapture } from "../../utils/backend";

const WT: { path: string; branch: string | null; name: string } = { path: "/repo/wt", branch: "task/x", name: "Task X" };

interface Call {
  cwd: string;
  worktree: typeof WT;
  session: SnapshotSession;
  label: string;
}

let seq = 0;
function metaFor(session: SnapshotSession, label: string): SnapshotMeta {
  seq++;
  return {
    id: `${1000 + seq}-abc`,
    commit: "c".repeat(40),
    kind: "agent-turn",
    label,
    timestampMs: 1000 + seq,
    headSha: "h".repeat(40),
    headRef: "task/x",
    session,
    worktree: WT,
  } as unknown as SnapshotMeta;
}

/** A fake capture recording calls; `gate` holds each call until released. */
function fakeCapture(opts: { reused?: () => boolean; delayMs?: number } = {}) {
  const calls: Call[] = [];
  const log: string[] = [];
  const capture = vi.fn(async (cwd: string, worktree: typeof WT, session: SnapshotSession, label: string): Promise<TurnCapture | null> => {
    calls.push({ cwd, worktree, session: { ...session }, label });
    log.push(`start ${session.turn}`);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    else await Promise.resolve();
    log.push(`end ${session.turn}`);
    return { meta: metaFor(session, label), reused: opts.reused?.() ?? false };
  });
  return { calls, log, capture };
}

function tab(over: Partial<TerminalTab> = {}): TerminalTab {
  return reactive({
    id: 1,
    sessionId: 7,
    title: "Claude Code",
    titleManual: false,
    alive: true,
    exitCode: null,
    type: "claude",
    hasUnread: false,
    cwd: WT.path,
    readOnly: false,
    status: "unknown",
    statusSource: null,
    statusSince: 0,
    agentSeen: "claude",
    hooked: false,
    ...over,
  }) as TerminalTab;
}

/** Emits a status change the way useAgentStatus does (the tab already carries the new status). */
function change(t: TerminalTab, next: TerminalTab["status"], extra: Record<string, unknown> = {}, scope = WT.path) {
  const prev = t.status;
  t.status = next;
  t.statusSince = Date.now();
  listener?.({ scope, tab: t, prev, event: null, source: "hook", ...extra });
}

describe("isTurnStart", () => {
  const at = (status: any, since: number, first = false) => ({ status, since, first });
  it("yourTurn → working starts a turn", () => {
    expect(isTurnStart(at("yourTurn", 0), "working", 10)).toBe(true);
  });
  it("the first status, unknown → working, starts a turn", () => {
    expect(isTurnStart(at("unknown", 0, true), "working", 10)).toBe(true);
  });
  it("idle must last 2 s", () => {
    expect(isTurnStart(at("idle", 1000), "working", 2999)).toBe(false);
    expect(isTurnStart(at("idle", 1000), "working", 3000)).toBe(true);
  });
  it("unknown (not first) held 3 s starts a turn", () => {
    expect(isTurnStart(at("unknown", 0), "working", 3000)).toBe(true);
  });
  it("blocked → working and working → working do not", () => {
    expect(isTurnStart(at("blocked", 0), "working", 100_000)).toBe(false);
    expect(isTurnStart(at("working", 0), "working", 100_000)).toBe(false);
  });
  it("only a change to working counts", () => {
    expect(isTurnStart(at("yourTurn", 0), "idle", 100_000)).toBe(false);
  });
});

describe("createTurnCapture", () => {
  let stops: Array<() => void> = [];
  const make = (deps: Partial<Parameters<typeof createTurnCapture>[0]> = {}) => {
    const tc = createTurnCapture({
      enabled: () => true,
      worktreeOf: (scope) => (scope === WT.path ? WT : null),
      list: async () => [],
      ...deps,
    });
    stops.push(() => tc.stop());
    return tc;
  };

  let store: Map<string, string>;
  const stored = () => JSON.parse(store.get(SESSIONS_STORAGE_KEY) ?? "{}");
  const storeEntry = (pty: number, e: { key: string; agent: string; startedAtMs: number }) =>
    store.set(SESSIONS_STORAGE_KEY, JSON.stringify({ ...stored(), [pty]: e }));

  beforeEach(() => {
    __resetForTests();
    __resetTurnCaptureForTests();
    listener = null;
    // sessionStorage: survives a window reload, not an app restart.
    store = new Map();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });
  afterEach(() => {
    for (const s of stops) s();
    stops = [];
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a replayed status change captures nothing", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    const t = tab();
    change(t, "working", { replay: true });
    await tc.whenIdle();
    expect(f.calls).toHaveLength(0);
  });

  it("a plain shell captures nothing", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    const t = tab({ type: "shell", agentSeen: null });
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls).toHaveLength(0);
  });

  it("three turns of one tab count 1, 2, 3 under one key, with the tab's PTY session", async () => {
    const f = fakeCapture();
    const seen: string[] = [];
    const tc = make({ capture: f.capture });
    tc.onCaptured((p) => seen.push(p));
    const t = tab();
    for (let i = 0; i < 3; i++) {
      change(t, "working");
      await tc.whenIdle();
      change(t, "yourTurn");
    }
    expect(f.calls.map((c) => c.session.turn)).toEqual([1, 2, 3]);
    expect(new Set(f.calls.map((c) => c.session.key)).size).toBe(1);
    expect(f.calls.every((c) => c.session.ptySession === 7 && c.session.agent === "claude")).toBe(true);
    expect(f.calls.map((c) => c.label)).toEqual(["Claude Code turn 1", "Claude Code turn 2", "Claude Code turn 3"]);
    expect(f.calls[0].cwd).toBe(WT.path);
    expect(f.calls[0].worktree).toEqual(WT);
    expect(seen).toEqual([WT.path, WT.path, WT.path]);
  });

  it("the pre-spawn hook captures turn 0, then the first turn is 1 under the same key", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    const s = useTerminalSessions();
    const t = await s.openTab(WT.path, WT.path, () => {}, { type: "claude" });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].session).toMatchObject({ turn: 0, ptySession: null, agent: "claude" });
    expect(f.calls[0].label).toBe("Claude Code before the session");
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls[1].session).toMatchObject({ turn: 1, ptySession: 42 });
    expect(f.calls[1].session.key).toBe(f.calls[0].session.key);
    expect(f.calls[1].session.startedAtMs).toBe(f.calls[0].session.startedAtMs);
  });

  it("a session that continues another keeps its key and its count, with no second turn 0", async () => {
    const f = fakeCapture();
    const past = { key: "k-old", startedAtMs: 5, turn: 3, agent: "claude", ptySession: 7 } as SnapshotSession;
    const tc = make({ capture: f.capture, list: async () => [metaFor(past, "turn 3")] });
    continueRestoreIdentity(WT.path, "claude", { key: "k-old", startedAtMs: 5 });
    const t = await useTerminalSessions().openTab(WT.path, WT.path, () => {}, { type: "claude", resume: "aaaaaaaa" });
    expect(f.calls).toHaveLength(0);
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls.map((c) => c.session)).toEqual([{ key: "k-old", startedAtMs: 5, turn: 4, agent: "claude", ptySession: 42 }]);
    expect(restoreIdentityOf(42)).toEqual({ key: "k-old", startedAtMs: 5 });
    // Only that launch: the next one is its own session.
    await useTerminalSessions().openTab(WT.path, WT.path, () => {}, { type: "claude" });
    expect(f.calls[f.calls.length - 1].session).toMatchObject({ turn: 0 });
    expect(f.calls[f.calls.length - 1].session.key).not.toBe("k-old");
  });

  it("a hook capture slower than 2 s does not hold the launch past 2 s", async () => {
    const f = fakeCapture({ delayMs: 5000 });
    const tc = make({ capture: f.capture });
    const s = useTerminalSessions();
    let opened: TerminalTab | null = null;
    void s.openTab(WT.path, WT.path, () => {}, { type: "claude" }).then((t) => (opened = t));
    await vi.advanceTimersByTimeAsync(1999);
    expect(opened).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).not.toBeNull();
    // The capture goes on on its own; the next turn is still 1.
    change(opened!, "working");
    await vi.advanceTimersByTimeAsync(10_000);
    await tc.whenIdle();
    expect(f.calls.map((c) => c.session.turn)).toEqual([0, 1]);
  });

  it("a shell tab gets no pre-spawn capture", async () => {
    const f = fakeCapture();
    make({ capture: f.capture });
    await useTerminalSessions().openTab(WT.path, WT.path, () => {});
    await useTerminalSessions().openTab(WT.path, WT.path, () => {}, { type: "setup" });
    expect(f.calls).toHaveLength(0);
  });

  it("two tabs of one worktree turning to working in one tick capture one at a time", async () => {
    const f = fakeCapture({ delayMs: 100 });
    const tc = make({ capture: f.capture });
    const a = tab({ id: 1, sessionId: 7 });
    const b = tab({ id: 2, sessionId: 8 });
    change(a, "working");
    change(b, "working");
    await vi.advanceTimersByTimeAsync(1000);
    await tc.whenIdle();
    expect(f.log).toEqual(["start 1", "end 1", "start 1", "end 1"]);
    expect(f.calls[0].session.key).not.toBe(f.calls[1].session.key);
  });

  it("a reattached tab continues its session's count from the listing", async () => {
    const f = fakeCapture();
    const first = make({ capture: f.capture });
    const t = tab();
    change(t, "working");
    await first.whenIdle();
    change(t, "yourTurn");
    change(t, "working");
    await first.whenIdle();
    first.stop();
    const key = f.calls[0].session.key;
    const history = f.calls.map((c) => metaFor(c.session, c.label));
    const list = vi.fn(async () => history);
    const second = make({ capture: f.capture, list });
    // After a reload: a new tab object for the same PTY session, whose
    // output is replayed first (statuses re-applied, nothing captured).
    const again = tab({ id: 99, sessionId: 7 });
    change(again, "working", { replay: true });
    change(again, "yourTurn", { replay: true });
    await second.whenIdle();
    expect(f.calls).toHaveLength(2);
    change(again, "working");
    await second.whenIdle();
    expect(list).toHaveBeenCalledWith(WT.path);
    expect(f.calls[2].session).toMatchObject({ key, turn: 3, ptySession: 7 });
    change(again, "yourTurn");
    change(again, "working");
    await second.whenIdle();
    expect(f.calls[3].session).toMatchObject({ key, turn: 4 });
  });

  it("a reattached tab with a colliding listing entry but no stored identity starts a new key", async () => {
    // An earlier app run's session had the same PTY id and agent.
    const f = fakeCapture();
    const old = metaFor({ key: "old", ptySession: 7, agent: "claude", startedAtMs: 1, turn: 5 }, "Claude Code turn 5");
    const list = vi.fn(async () => [old]);
    const tc = make({ capture: f.capture, list });
    const t = tab({ sessionId: 7 });
    change(t, "yourTurn", { replay: true });
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls[0].session.turn).toBe(1);
    expect(f.calls[0].session.key).not.toBe("old");
    expect(stored()[7].key).toBe(f.calls[0].session.key);
  });

  it("a reattached tab with a stored identity continues its key and the count of that key", async () => {
    const f = fakeCapture();
    storeEntry(7, { key: "mine", agent: "claude", startedAtMs: 50 });
    const other = metaFor({ key: "old", ptySession: 7, agent: "claude", startedAtMs: 1, turn: 9 }, "Claude Code turn 9");
    const mine = metaFor({ key: "mine", ptySession: 7, agent: "claude", startedAtMs: 50, turn: 2 }, "Claude Code turn 2");
    const tc = make({ capture: f.capture, list: async () => [mine, other] });
    const t = tab({ sessionId: 7 });
    change(t, "yourTurn", { replay: true });
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls[0].session).toMatchObject({ key: "mine", startedAtMs: 50, turn: 3 });
  });

  it("the turn-0 tab's identity is stored once its PTY session is known", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    await useTerminalSessions().openTab(WT.path, WT.path, () => {}, { type: "claude" });
    await tc.whenIdle();
    expect(stored()[42]).toMatchObject({ key: f.calls[0].session.key, agent: "claude", startedAtMs: f.calls[0].session.startedAtMs });
  });

  it("a live tab (no replay) whose PTY session has a stored identity for its agent continues it", async () => {
    // Stored this app run: PTY ids are unique within a run.
    const f = fakeCapture();
    storeEntry(7, { key: "mine", agent: "claude", startedAtMs: 50 });
    const mine = metaFor({ key: "mine", ptySession: 7, agent: "claude", startedAtMs: 50, turn: 4 }, "Claude Code turn 4");
    const tc = make({ capture: f.capture, list: async () => [mine] });
    change(tab({ sessionId: 7 }), "working");
    await tc.whenIdle();
    expect(f.calls[0].session).toMatchObject({ key: "mine", startedAtMs: 50, turn: 5 });
    expect(stored()[7].key).toBe("mine");
  });

  it("a stored identity for another agent is not continued, and is rewritten", async () => {
    const f = fakeCapture();
    storeEntry(7, { key: "codex-one", agent: "codex", startedAtMs: 50 });
    const list = vi.fn(async () => []);
    const tc = make({ capture: f.capture, list });
    change(tab({ sessionId: 7 }), "working");
    await tc.whenIdle();
    expect(list).not.toHaveBeenCalled();
    expect(f.calls[0].session.key).not.toBe("codex-one");
    expect(stored()[7]).toMatchObject({ key: f.calls[0].session.key, agent: "claude" });
  });

  it("a tab whose agent changes starts a new session and rewrites the entry", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    const t = tab({ type: "shell", agentSeen: "claude" });
    change(t, "working");
    await tc.whenIdle();
    change(t, "yourTurn");
    t.agentSeen = "codex";
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls.map((c) => [c.session.agent, c.session.turn, c.label])).toEqual([
      ["claude", 1, "Claude Code turn 1"],
      ["codex", 1, "Codex turn 1"],
    ]);
    expect(f.calls[1].session.key).not.toBe(f.calls[0].session.key);
    expect(stored()[7]).toMatchObject({ key: f.calls[1].session.key, agent: "codex" });
  });

  it("a failed listing while continuing a session starts a new key (no repeated turn numbers)", async () => {
    const f = fakeCapture();
    storeEntry(7, { key: "mine", agent: "claude", startedAtMs: 50 });
    const tc = make({ capture: f.capture, list: async () => Promise.reject(new Error("no list")) });
    const t = tab({ sessionId: 7 });
    change(t, "yourTurn", { replay: true });
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls[0].session.turn).toBe(1);
    expect(f.calls[0].session.key).not.toBe("mine");
    expect(stored()[7].key).toBe(f.calls[0].session.key);
  });

  it("a closed tab's identity is forgotten", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    const s = useTerminalSessions();
    const t = await s.openTab(WT.path, WT.path, () => {}, { type: "claude" });
    await tc.whenIdle();
    expect(stored()[42]).toBeDefined();
    await s.closeTab(WT.path, t.id);
    expect(stored()[42]).toBeUndefined();
  });

  it("an ended session's identity is forgotten", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    let exit: (code: number | null) => void = () => {};
    await useTerminalSessions().openTab(WT.path, WT.path, () => {}, {
      type: "claude",
      spawn: async (_o, onExit) => {
        exit = onExit;
        return 9;
      },
    });
    await tc.whenIdle();
    expect(stored()[9]).toBeDefined();
    exit(0);
    expect(stored()[9]).toBeUndefined();
  });

  it("after a remount, closing a tab the previous instance stored forgets its entry", async () => {
    const f = fakeCapture();
    const old = make({ capture: f.capture });
    const s = useTerminalSessions();
    const t = await s.openTab(WT.path, WT.path, () => {}, { type: "claude" });
    await old.whenIdle();
    old.stop();
    make({ capture: f.capture });
    expect(stored()[42]).toBeDefined();
    // The new instance has seen no status of this tab.
    await s.closeTab(WT.path, t.id);
    expect(stored()[42]).toBeUndefined();
  });

  it("a stopped instance writes nothing for a tab it saw, and closing that tab leaves no entry", async () => {
    const f = fakeCapture();
    for (let i = 0; i < 3; i++) make({ capture: f.capture }).stop();
    const tc = make({ capture: f.capture });
    const s = useTerminalSessions();
    const t = await s.openTab(WT.path, WT.path, () => {}, { type: "claude" });
    await tc.whenIdle();
    tc.stop();
    // A stopped instance does not write for the tab it saw.
    store.delete(SESSIONS_STORAGE_KEY);
    change(t, "yourTurn");
    change(t, "working");
    expect(stored()[42]).toBeUndefined();
    await s.closeTab(WT.path, t.id);
    expect(store.has(SESSIONS_STORAGE_KEY) ? stored()[42] : undefined).toBeUndefined();
  });

  it("no entry is written for a session that has ended (a listing failing after the exit)", async () => {
    storeEntry(7, { key: "mine", agent: "claude", startedAtMs: 50 });
    let fail: (e: Error) => void = () => {};
    const list = vi.fn(() => new Promise<SnapshotMeta[]>((_r, j) => (fail = j)));
    const f = fakeCapture();
    const tc = make({ capture: f.capture, list });
    const t = tab({ sessionId: 7 });
    change(t, "yourTurn", { replay: true });
    change(t, "working");
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalled();
    // The session ends meanwhile, and its entry is pruned.
    t.alive = false;
    t.status = "exited";
    store.delete(SESSIONS_STORAGE_KEY);
    fail(new Error("no list"));
    await tc.whenIdle();
    expect(stored()[7]).toBeUndefined();
  });

  it("a capture ending after its tab was disposed (still alive) stores nothing", async () => {
    const s = useTerminalSessions();
    // Opened before any instance: no turn 0, a live PTY session 42.
    const t = await s.openTab(WT.path, WT.path, () => {}, { type: "claude" });
    storeEntry(42, { key: "mine", agent: "claude", startedAtMs: 50 });
    let fail: (e: Error) => void = () => {};
    const list = vi.fn(() => new Promise<SnapshotMeta[]>((_r, j) => (fail = j)));
    const f = fakeCapture();
    const tc = make({ capture: f.capture, list });
    change(t, "yourTurn", { replay: true });
    change(t, "working");
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalled();
    // disposeCwd announces the removal before the close: the tab is still alive.
    const disposing = s.disposeCwd(WT.path);
    expect(t.alive).toBe(true);
    expect(stored()[42]).toBeUndefined();
    fail(new Error("no list"));
    await tc.whenIdle();
    await disposing;
    expect(stored()[42]).toBeUndefined();
  });

  it("a tab first seen dead (an ended session re-attached) forgets its entry", async () => {
    storeEntry(7, { key: "mine", agent: "claude", startedAtMs: 50 });
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    const t = tab({ sessionId: 7, alive: false });
    change(t, "idle", { replay: true });
    await tc.whenIdle();
    expect(stored()[7]).toBeUndefined();
    expect(f.calls).toHaveLength(0);
  });

  it("a stored tab whose session ends unannounced forgets its entry", async () => {
    storeEntry(7, { key: "mine", agent: "claude", startedAtMs: 50 });
    const f = fakeCapture();
    make({ capture: f.capture });
    const t = tab({ sessionId: 7 });
    change(t, "idle", { replay: true });
    expect(stored()[7].key).toBe("mine");
    // As attachSession's markExited for a session that ended before the reload.
    t.alive = false;
    t.status = "exited";
    expect(stored()[7]).toBeUndefined();
  });

  it("at most 100 identities are kept, the oldest sessions dropped first", async () => {
    for (let i = 100; i < 205; i++) storeEntry(i, { key: `k${i}`, agent: "claude", startedAtMs: i });
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    change(tab({ sessionId: 7 }), "working");
    await tc.whenIdle();
    const ids = Object.keys(stored()).map(Number);
    expect(ids).toHaveLength(100);
    expect(ids).toContain(7);
    expect(ids).toContain(204);
    expect(ids).not.toContain(105);
  });

  it("a tab not reattached (no replay) whose PTY id matches a listed turn starts a new key", async () => {
    // PTY ids restart with the app: an old session can share this tab's id.
    const f = fakeCapture();
    const old = metaFor({ key: "old", ptySession: 7, agent: "claude", startedAtMs: 1, turn: 5 }, "Claude Code turn 5");
    const list = vi.fn(async () => [old]);
    const tc = make({ capture: f.capture, list });
    change(tab({ sessionId: 7 }), "working");
    await tc.whenIdle();
    expect(list).not.toHaveBeenCalled();
    expect(f.calls[0].session.turn).toBe(1);
    expect(f.calls[0].session.key).not.toBe("old");
  });

  it("a reattached tab whose first non-replayed status is working counts a turn (mid-turn point, by the first-status rule)", async () => {
    // After a reload, the agent was already working and its replay carried no
    // status: the first status seen is a live `working`. It counts as a turn
    // start (the spec's "first status" rule), so the point is taken mid-turn.
    const f = fakeCapture();
    storeEntry(7, { key: "mine", agent: "claude", startedAtMs: 50 });
    const mine = metaFor({ key: "mine", ptySession: 7, agent: "claude", startedAtMs: 50, turn: 2 }, "Claude Code turn 2");
    const tc = make({ capture: f.capture, list: async () => [mine] });
    const again = tab({ id: 99, sessionId: 7, status: "working" });
    change(again, "working");
    await tc.whenIdle();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].session).toMatchObject({ key: "mine", turn: 3 });
    // The rest of that turn is not another turn.
    change(again, "blocked");
    change(again, "working");
    await tc.whenIdle();
    expect(f.calls).toHaveLength(1);
  });

  it("a replayed idle counts as lasted: a real working right after the reload is a turn", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    const t = tab();
    change(t, "working", { replay: true });
    change(t, "idle", { replay: true });
    vi.advanceTimersByTime(100);
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls.map((c) => c.session.turn)).toEqual([1]);
  });

  it("after a remount, the new instance waits for the old one's capture in flight", async () => {
    let release: () => void = () => {};
    const log: string[] = [];
    const slow = vi.fn(async (_c: string, _w: typeof WT, session: SnapshotSession, label: string) => {
      log.push("old start");
      await new Promise<void>((r) => (release = r));
      log.push("old end");
      return { meta: metaFor(session, label), reused: false };
    });
    const old = make({ capture: slow });
    change(tab({ id: 1, sessionId: 7 }), "working");
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["old start"]);
    old.stop();
    const list = vi.fn(async () => {
      log.push("list");
      return [];
    });
    const fresh = vi.fn(async (_c: string, _w: typeof WT, session: SnapshotSession, label: string) => {
      log.push("new start");
      return { meta: metaFor(session, label), reused: false };
    });
    const next = make({ capture: fresh, list });
    storeEntry(8, { key: "k8", agent: "claude", startedAtMs: 1 });
    const again = tab({ id: 2, sessionId: 8 });
    change(again, "yourTurn", { replay: true });
    change(again, "working");
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["old start"]);
    release();
    await old.whenIdle();
    await next.whenIdle();
    expect(log).toEqual(["old start", "old end", "list", "new start"]);
  });

  it("a tab whose session is not in the listing starts a new key", async () => {
    const f = fakeCapture();
    const other = metaFor({ key: "old", ptySession: 7, agent: "codex", startedAtMs: 1, turn: 4 }, "Codex turn 4");
    const tc = make({ capture: f.capture, list: async () => [other] });
    const t = tab();
    change(t, "yourTurn", { replay: true });
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls[0].session.turn).toBe(1);
    expect(f.calls[0].session.key).not.toBe("old");
  });

  it("disabled: no capture, and the pre-spawn hook returns at once", async () => {
    const f = fakeCapture({ delayMs: 5000 });
    const tc = make({ capture: f.capture, enabled: () => false });
    change(tab(), "working");
    await tc.whenIdle();
    vi.mocked(terminalOpen).mockClear();
    let opened = false;
    void useTerminalSessions().openTab(WT.path, WT.path, () => {}, { type: "claude" }).then(() => (opened = true));
    // No wait at all: the spawn starts in the same tick.
    expect(terminalOpen).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toBe(true);
    expect(f.calls).toHaveLength(0);
  });

  it("a reused result does not advance the turn counter", async () => {
    let reuse = true;
    const f = fakeCapture({ reused: () => reuse });
    const seen: string[] = [];
    const tc = make({ capture: f.capture });
    tc.onCaptured((p) => seen.push(p));
    const t = tab();
    change(t, "working");
    await tc.whenIdle();
    change(t, "yourTurn");
    reuse = false;
    change(t, "working");
    await tc.whenIdle();
    expect(f.calls.map((c) => c.session.turn)).toEqual([1, 1]);
    expect(seen).toEqual([WT.path]);
  });

  it("a failed capture is silent and does not advance the counter", async () => {
    let fail = true;
    const capture = vi.fn(async (_c: string, _w: typeof WT, session: SnapshotSession, label: string) => {
      if (fail) throw new Error("boom");
      return { meta: metaFor(session, label), reused: false };
    });
    const tc = make({ capture });
    const t = tab();
    change(t, "working");
    await tc.whenIdle();
    change(t, "yourTurn");
    fail = false;
    change(t, "working");
    await tc.whenIdle();
    expect(capture.mock.calls.map((c) => c[2].turn)).toEqual([1, 1]);
  });

  it("after stop, nothing is captured and the hook is gone", async () => {
    const f = fakeCapture();
    const tc = make({ capture: f.capture });
    tc.stop();
    change(tab(), "working");
    await useTerminalSessions().openTab(WT.path, WT.path, () => {}, { type: "claude" });
    expect(f.calls).toHaveLength(0);
  });
});
