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

let exitListener: ((scope: string, tab: any, code: number | null) => void) | null = null;
vi.mock("../../composables/useTerminalSessions", () => ({
  onTabExit: (cb: (scope: string, tab: any, code: number | null) => void) => {
    exitListener = cb;
    return () => {
      exitListener = null;
    };
  },
}));

const traySetTasks = vi.fn(async (..._args: unknown[]) => {});
let trayListener: ((e: any) => void) | null = null;
const trayUnlisten = vi.fn();
vi.mock("../../utils/backend-agent", () => ({
  traySetTasks: (...args: unknown[]) => traySetTasks(...args),
  onTrayEvent: async (cb: (e: any) => void) => {
    trayListener = cb;
    return trayUnlisten;
  },
}));

import { computed, ref } from "vue";
import { startAgentNotifications, type AgentNotificationDeps } from "../useAgentAttention";
import { tw } from "../../utils/workspaceStrings";
import type { TrayLabels, TrayTask } from "../../utils/backend-agent";
import type { RunOrigin } from "../runRecords";

const LABELS: TrayLabels = {
  waiting: "Waiting",
  working: "Working",
  markAllRead: "Mark all as read",
  showWindow: "Show window",
  settings: "Settings…",
  quit: "Quit GitWand",
};

function setup(
  over: { focused?: boolean; shown?: string | null; activeTab?: number | null; enabled?: boolean } & Partial<
    Pick<AgentNotificationDeps, "trayTasks" | "trayLabels" | "tabs" | "onSelect" | "onSettings" | "runExit" | "runOrigin">
  > = {},
) {
  const notify = vi.fn();
  const record = vi.fn();
  const stop = startAgentNotifications({
    label: (s) => (s === "/wt" ? "fix-login" : null),
    repoOf: (s) => (s === "/wt" ? "/repo" : null),
    agentName: (_scope, t) => ({ codex: "Codex", vibe: "Vibe", opencode: "OpenCode" })[t.agentSeen as string] ?? "Claude Code",
    record,
    shownScope: () => over.shown ?? null,
    isVisible: (scope, tabId) => scope === over.shown && tabId === (over.activeTab ?? 1),
    enabled: () => over.enabled ?? true,
    focused: () => over.focused ?? true,
    notify,
    trayTasks: over.trayTasks ?? (() => []),
    trayLabels: over.trayLabels ?? (() => LABELS),
    tabs: over.tabs ?? (() => []),
    onSelect: over.onSelect ?? (() => {}),
    onSettings: over.onSettings ?? (() => {}),
    ...(over.runExit ? { runExit: over.runExit } : {}),
    ...(over.runOrigin ? { runOrigin: over.runOrigin } : {}),
  });
  return { notify, record, stop };
}
const tab = (status: string, alive = true, id = 1) => ({ status, alive, id }) as any;
const change = (t: any, status: string, prev: string, event: any = { event: "Stop" }) => {
  t.status = status;
  listener!({ scope: "/wt", tab: t, prev, event, source: event ? "hook" : null });
};
const oscChange = (t: any, status: string, message?: string) => {
  t.status = status;
  listener!({ scope: "/wt", tab: t, prev: "working", source: "osc", ...(message === undefined ? {} : { message }) });
};

describe("startAgentNotifications", () => {
  beforeEach(() => {
    listener = null;
  });

  it("a replayed waiting state never notifies, nor does the same state seen live next", () => {
    const { notify } = setup({ focused: false });
    const t = tab("working");
    t.status = "blocked";
    listener!({ scope: "/wt", tab: t, prev: "unknown", source: "osc", replay: true });
    expect(notify).not.toHaveBeenCalled();
    oscChange(t, "blocked");
    expect(notify).not.toHaveBeenCalled();
    oscChange(t, "working");
    oscChange(t, "blocked");
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("a replayed your-turn never notifies, nor does the same episode seen live next", () => {
    const { notify } = setup({ focused: false });
    const t = tab("working");
    t.status = "yourTurn";
    listener!({ scope: "/wt", tab: t, prev: "unknown", source: "osc", replay: true });
    expect(notify).not.toHaveBeenCalled();
    oscChange(t, "yourTurn", "done");
    expect(notify).not.toHaveBeenCalled();
    oscChange(t, "working");
    oscChange(t, "yourTurn", "done");
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("blocked: the hook message is the body, else the default one", () => {
    const { notify } = setup();
    change(tab("working"), "blocked", "working", { event: "Notification", message: "Allow Bash?" });
    expect(notify).toHaveBeenCalledWith("fix-login — Claude Code needs an answer", "Allow Bash?");
    change(tab("working"), "blocked", "working", { event: "Notification" });
    expect(notify).toHaveBeenLastCalledWith("fix-login — Claude Code needs an answer", tw("notify.blockedBody"));
  });

  it("blocked by a PermissionRequest: the body is the event message (the tool and its summary)", () => {
    const { notify } = setup();
    change(tab("working"), "blocked", "working", { event: "PermissionRequest", message: "Bash: rm -rf build" });
    expect(notify).toHaveBeenCalledWith("fix-login — Claude Code needs an answer", "Bash: rm -rf build");
  });

  it("blocked by a PermissionRequest: one line, at most 200 characters", () => {
    const { notify } = setup();
    change(tab("working"), "blocked", "working", { event: "PermissionRequest", message: "Bash: npm test\nrm -rf /" });
    expect(notify).toHaveBeenLastCalledWith("fix-login — Claude Code needs an answer", "Bash: npm test");
    change(tab("working"), "blocked", "working", { event: "PermissionRequest", message: `Bash: ${"x".repeat(494)}` });
    expect(notify.mock.lastCall![1]).toHaveLength(200);
  });

  it("OSC blocked: the first line of the record message, at most 200 characters, else the default body", () => {
    const { notify } = setup();
    oscChange(tab("working"), "blocked", "  Allow Bash?\nsecond line");
    expect(notify).toHaveBeenLastCalledWith("fix-login — Claude Code needs an answer", "Allow Bash?");
    oscChange(tab("working"), "blocked", "y".repeat(300));
    expect(notify.mock.lastCall![1]).toBe("y".repeat(200));
    oscChange(tab("working"), "blocked");
    expect(notify).toHaveBeenLastCalledWith("fix-login — Claude Code needs an answer", tw("notify.blockedBody"));
    oscChange(tab("working"), "blocked", "\nonly the second line");
    expect(notify).toHaveBeenLastCalledWith("fix-login — Claude Code needs an answer", tw("notify.blockedBody"));
  });

  it("OSC blocked: invisible, bidi and control characters are removed; a lone CR ends the line", () => {
    const { notify } = setup();
    oscChange(tab("working"), "blocked", "a\u202Eb\u200Bc\u2066d\u0007e\u009Bf\uFEFF");
    expect(notify.mock.lastCall![1]).toBe("abcdef");
    oscChange(tab("working"), "blocked", "shown\rhidden over it");
    expect(notify.mock.lastCall![1]).toBe("shown");
    oscChange(tab("working"), "blocked", "a\u2028b");
    expect(notify.mock.lastCall![1]).toBe("a");
    oscChange(tab("working"), "blocked", "a\u2029b");
    expect(notify.mock.lastCall![1]).toBe("a");
    oscChange(tab("working"), "blocked", "x\u061Cy\u180Ez");
    expect(notify.mock.lastCall![1]).toBe("xyz");
  });

  it("OSC notifications for a tab are at most one per 10 s; hook ones are not limited", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const { notify } = setup();
      const t = tab("working");
      oscChange(t, "blocked", "one");
      oscChange(t, "working");
      vi.setSystemTime(105_000);
      oscChange(t, "blocked", "two");
      expect(notify).toHaveBeenCalledTimes(1);
      oscChange(t, "working");
      vi.setSystemTime(110_000);
      oscChange(t, "blocked", "three");
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify.mock.lastCall![1]).toBe("three");
      // Another tab has its own window; hooks ignore it.
      oscChange(tab("working", true, 2), "blocked", "other");
      expect(notify).toHaveBeenCalledTimes(3);
      change(t, "working", "blocked", { event: "UserPromptSubmit" });
      change(t, "blocked", "working", { event: "Notification", message: "hook" });
      expect(notify).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("OSC your turn: the generic body", () => {
    const { notify } = setup({ focused: false });
    oscChange(tab("working"), "yourTurn", "done");
    expect(notify.mock.lastCall![1]).toBe(tw("notify.yourTurnBody"));
  });

  it("once per waiting episode, again after the tab leaves waiting", () => {
    const { notify } = setup({ focused: false });
    const t = tab("working");
    change(t, "blocked", "working", { event: "Notification" });
    change(t, "yourTurn", "blocked");
    expect(notify).toHaveBeenCalledTimes(1);
    change(t, "working", "yourTurn", { event: "UserPromptSubmit" });
    change(t, "yourTurn", "working");
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith("fix-login — Claude Code finished", tw("notify.yourTurnBody"));
  });

  it("stays quiet when focused on yourTurn, off, from a title, for an exited or unknown task", () => {
    const a = setup({ focused: true });
    change(tab("working"), "yourTurn", "working");
    expect(a.notify).not.toHaveBeenCalled();
    a.stop();
    const b = setup({ focused: false, enabled: false });
    change(tab("working"), "yourTurn", "working");
    expect(b.notify).not.toHaveBeenCalled();
    b.stop();
    const c = setup({ focused: false });
    change(tab("working"), "blocked", "working", null);
    change(tab("working", false), "blocked", "working", { event: "Notification" });
    listener!({ scope: "/other", tab: tab("blocked"), prev: "working", event: { event: "Notification" }, source: "hook" });
    expect(c.notify).not.toHaveBeenCalled();
  });

  it("blocked on the shown task in a focused window stays quiet", () => {
    const { notify } = setup({ shown: "/wt", focused: true });
    change(tab("working"), "blocked", "working", { event: "Notification", message: "Allow Bash?" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("blocked on another tab of the shown task notifies: that tab is not on screen", () => {
    const { notify } = setup({ shown: "/wt", activeTab: 1, focused: true });
    change(tab("working", true, 2), "blocked", "working", { event: "Notification", message: "Allow Bash?" });
    expect(notify).toHaveBeenCalledWith("fix-login — Claude Code needs an answer", "Allow Bash?");
  });

  it("stop unsubscribes", () => {
    const { stop } = setup();
    stop();
    expect(listener).toBeNull();
  });
});

describe("the activity feed", () => {
  beforeEach(() => {
    listener = null;
    exitListener = null;
  });
  const agentTab = (id = 1, sessionId = 40 + id) => ({ status: "working", alive: true, id, sessionId, agentSeen: "claude" }) as any;

  it("an entry even with notifications off", () => {
    const { notify, record } = setup({ enabled: false, focused: false });
    change(agentTab(), "blocked", "working", { event: "Notification" });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({
      kind: "blocked",
      repoPath: "/repo",
      taskPath: "/wt",
      title: tw("feed.blocked", "Claude Code"),
      body: "fix-login",
      sessionId: 41,
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it("your turn makes a your-turn entry, even focused (no echo then)", () => {
    const { notify, record } = setup({ focused: true });
    change(agentTab(), "yourTurn", "working");
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "your-turn", title: tw("feed.yourTurn", "Claude Code") }));
    expect(notify).not.toHaveBeenCalled();
  });

  it("one entry per episode", () => {
    const { record } = setup();
    const t = agentTab();
    change(t, "blocked", "working", { event: "Notification" });
    change(t, "blocked", "blocked", { event: "Notification" });
    change(t, "yourTurn", "blocked");
    change(t, "working", "yourTurn", { event: "UserPromptSubmit" });
    change(t, "blocked", "working", { event: "Notification" });
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("a change that makes no entry never notifies: from a title, or the episode already recorded", () => {
    const { notify, record } = setup({ shown: "/wt", focused: true });
    const t = agentTab();
    t.status = "blocked";
    listener!({ scope: "/wt", tab: t, prev: "working", source: "title" });
    expect(record).not.toHaveBeenCalled();
    t.status = "working";
    listener!({ scope: "/wt", tab: t, prev: "blocked", source: "title" });
    // Blocked on screen: an entry, no echo; then your turn in the same episode: nothing.
    change(t, "blocked", "working", { event: "Notification" });
    expect(record).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    change(t, "yourTurn", "blocked");
    expect(record).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it("the OSC cooldown limits entries", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const { record } = setup({ shown: "/wt", focused: true });
      const t = agentTab();
      oscChange(t, "blocked", "one");
      oscChange(t, "working");
      vi.setSystemTime(105_000);
      oscChange(t, "blocked", "two");
      expect(record).toHaveBeenCalledTimes(1);
      oscChange(t, "working");
      // 11 s after the first entry, 6 s after the suppressed change: an entry
      // only if the suppressed change did not restart the cooldown.
      vi.setSystemTime(111_000);
      oscChange(t, "blocked", "three");
      expect(record).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a replayed change records nothing, nor the same state seen live next", () => {
    const { notify, record } = setup({ focused: false });
    const t = agentTab();
    t.status = "blocked";
    listener!({ scope: "/wt", tab: t, prev: "unknown", source: "hook", event: { event: "Notification" }, replay: true });
    change(t, "blocked", "blocked", { event: "Notification" });
    expect(record).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("an unknown scope records nothing", () => {
    const { record } = setup();
    listener!({ scope: "/other", tab: { ...agentTab(), status: "blocked" }, prev: "working", event: { event: "Notification" }, source: "hook" });
    expect(record).not.toHaveBeenCalled();
  });

  it("Mark all as read starts a new episode for a your-turn tab", async () => {
    const t = agentTab();
    const { record, stop } = setup({ tabs: () => [t] });
    await Promise.resolve();
    change(t, "yourTurn", "working");
    trayListener!({ kind: "markAllRead" });
    change(t, "yourTurn", "idle");
    expect(record).toHaveBeenCalledTimes(2);
    stop();
  });

  it("an agent tab's exit: finished on 0, failed on a code, stopped when killed; never echoed", () => {
    const { notify, record } = setup({ focused: false });
    exitListener!("/wt", { ...agentTab(), status: "exited", alive: false }, 0);
    expect(record).toHaveBeenLastCalledWith({
      kind: "agent-finished",
      repoPath: "/repo",
      taskPath: "/wt",
      title: tw("feed.agentFinished", "Claude Code"),
      body: "fix-login",
      sessionId: 41,
    });
    exitListener!("/wt", agentTab(), 2);
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "agent-failed", title: tw("feed.agentFailed", "Claude Code", 2) }),
    );
    exitListener!("/wt", { ...agentTab(), agentSeen: "codex" }, null);
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "agent-failed", title: tw("feed.agentKilled", "Codex") }),
    );
    expect(record).toHaveBeenCalledTimes(3);
    expect(notify).not.toHaveBeenCalled();
  });

  it("no exit entry for a plain shell or an unknown scope; stop unsubscribes", () => {
    const { record, stop } = setup();
    exitListener!("/wt", { ...agentTab(), agentSeen: null, type: "shell" }, 0);
    exitListener!("/other", agentTab(), 0);
    expect(record).not.toHaveBeenCalled();
    stop();
    expect(exitListener).toBeNull();
  });
});

describe("the tray", () => {
  const task = (taskPath: string, tabId: number, section: TrayTask["section"]): TrayTask => ({
    taskPath,
    tabId,
    label: `${taskPath} · GitWand · Claude Code`,
    section,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    traySetTasks.mockClear();
    trayUnlisten.mockClear();
    trayListener = null;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("syncs the tray debounced and only on change; handles its events", async () => {
    const list = ref<TrayTask[]>([]);
    const onSelect = vi.fn();
    const onSettings = vi.fn();
    const tabs = [
      { hasUnread: true, status: "yourTurn", statusSince: 1 },
      { hasUnread: true, status: "blocked", statusSince: 1 },
      { hasUnread: false, status: "working", statusSince: 1 },
    ] as any[];
    const { stop } = setup({ trayTasks: () => list.value, tabs: () => tabs, onSelect, onSettings });

    // The first list goes out once the debounce has passed, even an empty one.
    expect(traySetTasks).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(traySetTasks).toHaveBeenCalledTimes(1);
    expect(traySetTasks).toHaveBeenLastCalledWith([], LABELS);

    // Two changes within 300 ms: one call, with the last list.
    list.value = [task("/wt/c", 3, "working")];
    await vi.advanceTimersByTimeAsync(100);
    list.value = [task("/wt/d", 4, "blocked"), task("/wt/c", 3, "working")];
    await vi.advanceTimersByTimeAsync(299);
    expect(traySetTasks).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(traySetTasks).toHaveBeenCalledTimes(2);
    expect(traySetTasks).toHaveBeenLastCalledWith(list.value, LABELS);

    // The same payload again (a new array, equal): no call.
    list.value = [task("/wt/d", 4, "blocked"), task("/wt/c", 3, "working")];
    await vi.advanceTimersByTimeAsync(300);
    expect(traySetTasks).toHaveBeenCalledTimes(2);

    // Events.
    await vi.advanceTimersByTimeAsync(0);
    trayListener!({ kind: "select", taskPath: "/wt/d", tabId: 4 });
    expect(onSelect).toHaveBeenCalledWith("/wt/d", 4);
    trayListener!({ kind: "settings" });
    expect(onSettings).toHaveBeenCalledTimes(1);
    trayListener!({ kind: "markAllRead" });
    expect(tabs.map((t) => t.hasUnread)).toEqual([false, false, false]);
    expect(tabs.map((t) => t.status)).toEqual(["idle", "blocked", "working"]);

    stop();
    expect(trayUnlisten).toHaveBeenCalledTimes(1);
  });

  it("a continual stream of changes still syncs at least every second", async () => {
    const list = ref<TrayTask[]>([]);
    const { stop } = setup({ trayTasks: () => list.value });
    await vi.advanceTimersByTimeAsync(300);
    expect(traySetTasks).toHaveBeenCalledTimes(1);
    // A change every 100 ms for 2.5 s: the 300 ms debounce alone would never fire.
    for (let i = 1; i <= 25; i++) {
      list.value = [task(`/wt/${i}`, i, "working")];
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(traySetTasks.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(traySetTasks.mock.calls.length).toBeLessThanOrEqual(4);
    stop();
  });

  it("the list is computed when the timer fires, not on every change", async () => {
    const list = ref<TrayTask[]>([]);
    const trayTasks = vi.fn(() => list.value);
    const { stop } = setup({ trayTasks });
    // Once at start (to track what it reads), once when the first sync fires.
    expect(trayTasks).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(trayTasks).toHaveBeenCalledTimes(2);
    for (let i = 1; i <= 5; i++) list.value = [task(`/wt/${i}`, i, "working")];
    expect(trayTasks).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300);
    expect(trayTasks).toHaveBeenCalledTimes(3);
    expect(traySetTasks).toHaveBeenLastCalledWith([task("/wt/5", 5, "working")], LABELS);
    stop();
  });

  it("follows a change behind a computed, again after each sync", async () => {
    const source = ref(0);
    const derived = computed(() => (source.value === 0 ? [] : [task(`/wt/${source.value}`, source.value, "working")]));
    const { stop } = setup({ trayTasks: () => derived.value });
    await vi.advanceTimersByTimeAsync(300);
    for (const n of [1, 2, 3]) {
      source.value = n;
      await vi.advanceTimersByTimeAsync(300);
      expect(traySetTasks).toHaveBeenLastCalledWith([task(`/wt/${n}`, n, "working")], LABELS);
    }
    expect(traySetTasks).toHaveBeenCalledTimes(4);
    stop();
  });

  it("a change of labels alone is sent", async () => {
    const labels = ref(LABELS);
    const { stop } = setup({ trayLabels: () => labels.value });
    await vi.advanceTimersByTimeAsync(300);
    labels.value = { ...LABELS, quit: "Quitter GitWand" };
    await vi.advanceTimersByTimeAsync(300);
    expect(traySetTasks).toHaveBeenCalledTimes(2);
    expect(traySetTasks).toHaveBeenLastCalledWith([], labels.value);
    stop();
  });

  it("stop cancels a pending sync and unlistens even before the listener is up", async () => {
    const list = ref<TrayTask[]>([]);
    const { stop } = setup({ trayTasks: () => list.value });
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(traySetTasks).not.toHaveBeenCalled();
    expect(trayUnlisten).toHaveBeenCalledTimes(1);
  });

  it("a your-turn tab marked read notifies again on its next turn", async () => {
    const t = { status: "working", alive: true, hasUnread: true, statusSince: 0 } as any;
    const { notify, stop } = setup({ focused: false, tabs: () => [t] });
    await vi.advanceTimersByTimeAsync(0);
    change(t, "yourTurn", "working");
    expect(notify).toHaveBeenCalledTimes(1);
    trayListener!({ kind: "markAllRead" });
    expect(t.status).toBe("idle");
    change(t, "yourTurn", "idle");
    expect(notify).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe("background runs (tab type run)", () => {
  const runTab = (status = "working", id = 7) => ({ status, alive: true, id, sessionId: 90 + id, agentSeen: "claude", type: "run" }) as any;
  const runChange = (t: any, status: string, prev: string, message?: string, replay = false) => {
    t.status = status;
    listener!({ scope: "/wt", tab: t, prev, event: null, source: "run", ...(message === undefined ? {} : { message }), ...(replay ? { replay: true } : {}) });
  };

  it("a run going your turn records one entry titled with the outcome", () => {
    const { record } = setup();
    const t = runTab();
    runChange(t, "yourTurn", "working", "Done in 4 turns");
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "your-turn", title: tw("feed.runYourTurn", "Claude Code", "Done in 4 turns"), body: "fix-login", sessionId: 97 }),
    );
  });

  it("a Codex run names Codex in the feed, at each turn's end", () => {
    const { record } = setup();
    const t = { ...runTab(), agentSeen: "codex" };
    runChange(t, "yourTurn", "working", "Done");
    runChange(t, "working", "yourTurn");
    runChange(t, "yourTurn", "working", "Done");
    expect(record).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ title: tw("feed.runYourTurn", "Codex", "Done") }));
  });

  it("a hook Stop just before the result does not make a second entry", () => {
    const { record } = setup();
    const t = runTab();
    change(t, "yourTurn", "working"); // the hook's Stop
    runChange(t, "yourTurn", "yourTurn", "Done in 4 turns"); // the result: nothing new
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("a blocked run records a blocked entry", () => {
    const { record } = setup();
    const t = runTab();
    change(t, "blocked", "working", { event: "PermissionRequest", message: "Bash: ls" });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "blocked", title: tw("feed.runBlocked", "Claude Code") }));
  });

  it("a replayed end records nothing, and the same state seen live next neither", () => {
    const { record, notify } = setup({ focused: false });
    const t = runTab();
    runChange(t, "yourTurn", "unknown", "Done in 4 turns", true);
    runChange(t, "yourTurn", "yourTurn", "Done in 4 turns");
    expect(record).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("with the window unfocused, your turn notifies once, with the end sentence", () => {
    const { notify } = setup({ focused: false });
    const t = runTab();
    runChange(t, "yourTurn", "working", "Done in 4 turns");
    runChange(t, "yourTurn", "yourTurn", "Done in 4 turns");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(tw("notify.runYourTurn", "fix-login"), "Done in 4 turns");
  });

  it("a stopped run's exit records agent-failed titled stopped; a crash too; a done one is finished; never echoed", () => {
    const outcomes: Record<string, { outcome: string; sentence: string }> = {
      "1": { outcome: "stopped", sentence: "you stopped it" },
      "2": { outcome: "crashed", sentence: "it ended unexpectedly" },
      "3": { outcome: "limit-turns", sentence: "Stopped at the 30-turn limit" },
    };
    const { record, notify } = setup({ focused: false, runExit: (_s, _t, code) => outcomes[String(code)] });
    exitListener!("/wt", { ...runTab(), alive: false, status: "exited" }, 1);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent-failed", title: tw("feed.runStopped", "Claude Code") }));
    exitListener!("/wt", runTab(), 2);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent-failed", title: tw("feed.runCrashed", "Claude Code") }));
    exitListener!("/wt", runTab(), 3);
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "agent-finished", title: tw("feed.runEnded", "Claude Code", "Stopped at the 30-turn limit") }),
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it("a Vibe run's turn end reads 'Vibe run: Done', at each turn", () => {
    const { record } = setup();
    const t = { ...runTab(), agentSeen: "vibe" };
    runChange(t, "yourTurn", "working", "Done");
    runChange(t, "working", "yourTurn");
    runChange(t, "yourTurn", "working", "Done");
    expect(record).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "your-turn", title: "Vibe run: Done", sessionId: 97 }));
  });

  it("an OpenCode run that hit its limit reads 'OpenCode run: Stopped at the 1-turn limit'; Stop reads 'OpenCode run stopped'; neither notifies", () => {
    const outcomes: Record<string, { outcome: string; sentence: string }> = {
      "0": { outcome: "limit-turns", sentence: "Stopped at the 1-turn limit" },
      "1": { outcome: "stopped", sentence: "you stopped it" },
    };
    const { record, notify } = setup({ focused: false, runExit: (_s, _t, code) => outcomes[String(code)] });
    const t = { ...runTab(), agentSeen: "opencode" };
    exitListener!("/wt", t, 0);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent-finished", title: "OpenCode run: Stopped at the 1-turn limit" }));
    exitListener!("/wt", t, 1);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent-failed", title: "OpenCode run stopped" }));
    expect(notify).not.toHaveBeenCalled();
  });

  const BOT: RunOrigin = {
    kind: "bot", bot: "fix-ci-bot.md", botName: "Fix the CI", trigger: "ci-failed", actionKey: "fix-ci",
    prUrl: "https://github.com/o/r/pull/7", prNumber: 7, eventId: "ci-failed:https://github.com/o/r/pull/7@abc",
  };

  it("a Bot run going blocked records a blocked entry titled with the Bot's name (B5)", () => {
    const { record } = setup({ runOrigin: (t) => (t.sessionId === 97 ? BOT : null) });
    const t = runTab();
    change(t, "blocked", "working", { event: "PermissionRequest", message: "Bash: ls" });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "blocked", title: "Bot Fix the CI's run needs an answer", body: "fix-login", sessionId: 97 }),
    );
    expect(tw("feed.botRunBlocked", "Fix the CI")).toBe("Bot Fix the CI's run needs an answer");
  });

  it("a Bot run stopped (or crashed) after a turn ended reads how it ended, not the last turn's sentence", () => {
    // The real runExit: the outcome is "stopped" (stopRequested) but the sentence is the last end's.
    const outcomes: Record<string, { outcome: string; sentence: string }> = {
      "1": { outcome: "stopped", sentence: "Done in 4 turns" },
      "2": { outcome: "crashed", sentence: "Done in 4 turns" },
    };
    const { record } = setup({ runOrigin: () => BOT, runExit: (_s, _t, code) => outcomes[String(code)] });
    exitListener!("/wt", runTab(), 1);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent-failed", title: "Bot Fix the CI's run: you stopped it" }));
    exitListener!("/wt", runTab(), 2);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent-failed", title: "Bot Fix the CI's run: it ended unexpectedly" }));
  });

  it("the OS notification of a blocked Bot run names the Bot; another run keeps its title", () => {
    const { notify } = setup({ focused: false, runOrigin: (t) => (t.id === 7 ? BOT : null) });
    change(runTab("working", 7), "blocked", "working", { event: "PermissionRequest", message: "Bash: ls" });
    expect(notify).toHaveBeenLastCalledWith("fix-login — Bot Fix the CI's run needs an answer", "Bash: ls");
    change(runTab("working", 8), "blocked", "working", { event: "PermissionRequest", message: "Bash: ls" });
    expect(notify).toHaveBeenLastCalledWith(tw("notify.blocked", "fix-login"), "Bash: ls");
  });

  it("a run with no origin, or an Action's, keeps the run title when blocked", () => {
    const action: RunOrigin = { kind: "action", key: "fix-ci", source: "builtin", name: "Fix the CI" };
    const { record } = setup({ runOrigin: (t) => (t.id === 8 ? action : null) });
    change(runTab("working", 7), "blocked", "working", { event: "PermissionRequest", message: "Bash: ls" });
    change(runTab("working", 8), "blocked", "working", { event: "PermissionRequest", message: "Bash: ls" });
    expect(record).toHaveBeenNthCalledWith(1, expect.objectContaining({ kind: "blocked", title: tw("feed.runBlocked", "Claude Code") }));
    expect(record).toHaveBeenNthCalledWith(2, expect.objectContaining({ kind: "blocked", title: tw("feed.runBlocked", "Claude Code") }));
  });

  it("a Bot run's your turn keeps the run title (only blocked and the end name the Bot)", () => {
    const { record } = setup({ runOrigin: () => BOT });
    runChange(runTab(), "yourTurn", "working", "Done in 4 turns");
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "your-turn", title: tw("feed.runYourTurn", "Claude Code", "Done in 4 turns") }));
  });

  it("a Bot run's end is titled with the Bot's name and the sentence, the kind unchanged", () => {
    const outcomes: Record<string, { outcome: string; sentence: string }> = {
      "0": { outcome: "done", sentence: "Done in 4 turns" },
      // As the real runExit: a run stopped or crashed with no turn ended reads exitText's sentence.
      "1": { outcome: "stopped", sentence: tw("run.exitStopped") },
      "2": { outcome: "crashed", sentence: tw("run.exitCrashed") },
    };
    const { record, notify } = setup({ focused: false, runOrigin: () => BOT, runExit: (_s, _t, code) => outcomes[String(code)] });
    exitListener!("/wt", runTab(), 0);
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "agent-finished", title: "Bot Fix the CI's run: Done in 4 turns", body: "fix-login", sessionId: 97 }),
    );
    exitListener!("/wt", runTab(), 1);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent-failed", title: "Bot Fix the CI's run: you stopped it" }));
    exitListener!("/wt", runTab(), 2);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent-failed", title: "Bot Fix the CI's run: it ended unexpectedly" }));
    expect(notify).not.toHaveBeenCalled();
  });

  it("a blocked OpenCode run records a blocked entry naming OpenCode", () => {
    const { record } = setup();
    const t = { ...runTab(), agentSeen: "opencode" };
    change(t, "blocked", "working", { event: "PermissionRequest", message: "shell: ls" });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "blocked", title: "OpenCode run needs an answer" }));
  });

  it("a replayed Vibe or OpenCode end records nothing, and the same state seen live next neither", () => {
    const { record, notify } = setup({ focused: false });
    for (const agent of ["vibe", "opencode"]) {
      const t = { ...runTab("working", agent === "vibe" ? 7 : 8), agentSeen: agent };
      runChange(t, "yourTurn", "unknown", "Done", true);
      runChange(t, "yourTurn", "yourTurn", "Done");
    }
    expect(record).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
