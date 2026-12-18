import { describe, it, expect, vi } from "vitest";
import { agentEntryFor, notificationFor, trayTasks } from "../agentAttention";
import type { SessionSummary } from "../taskSummary";
import { taskGroup, type Task, type TaskGroup } from "../useTasks";
import type { AgentStatus } from "../../utils/agentStatus";

const hook = (prev: AgentStatus, next: AgentStatus) => ({ prev, next, source: "hook" as const });
const ctx = { enabled: true, focused: true, shown: false, notified: false };

describe("agentEntryFor", () => {
  const rec = { recorded: false };
  it("a live hook or OSC change into a waiting state, once per episode", () => {
    expect(agentEntryFor({ next: "blocked", source: "hook" }, rec)).toBe("blocked");
    expect(agentEntryFor({ next: "blocked", source: "osc" }, rec)).toBe("blocked");
    expect(agentEntryFor({ next: "yourTurn", source: "hook" }, rec)).toBe("your-turn");
    expect(agentEntryFor({ next: "yourTurn", source: "osc" }, rec)).toBe("your-turn");
  });
  it("nothing from a title, a replay, an episode already recorded, or another state", () => {
    expect(agentEntryFor({ next: "blocked", source: "title" }, rec)).toBeNull();
    expect(agentEntryFor({ next: "blocked", source: null }, rec)).toBeNull();
    expect(agentEntryFor({ next: "blocked", source: "hook", replay: true }, rec)).toBeNull();
    expect(agentEntryFor({ next: "blocked", source: "hook" }, { recorded: true })).toBeNull();
    expect(agentEntryFor({ next: "working", source: "hook" }, rec)).toBeNull();
    expect(agentEntryFor({ next: "exited", source: "process" }, rec)).toBeNull();
  });
});

describe("notificationFor", () => {
  it("blocked notifies unless the task is on screen in a focused window", () => {
    expect(notificationFor(hook("working", "blocked"), ctx)).toBe("blocked");
    expect(notificationFor(hook("working", "blocked"), { ...ctx, shown: true })).toBeNull();
    expect(notificationFor(hook("working", "blocked"), { ...ctx, shown: true, focused: false })).toBe("blocked");
  });
  it("your turn notifies only when the window is not focused", () => {
    expect(notificationFor(hook("working", "yourTurn"), ctx)).toBeNull();
    expect(notificationFor(hook("working", "yourTurn"), { ...ctx, focused: false })).toBe("yourTurn");
    const osc = (prev: AgentStatus, next: AgentStatus) => ({ prev, next, source: "osc" as const });
    expect(notificationFor(osc("working", "blocked"), ctx)).toBe("blocked");
    expect(notificationFor(osc("working", "blocked"), { ...ctx, shown: true })).toBeNull();
    expect(notificationFor(osc("working", "yourTurn"), { ...ctx, focused: false })).toBe("yourTurn");
  });
  it("never from the title, never when off, once per episode", () => {
    expect(notificationFor({ prev: "idle", next: "blocked", source: "title" }, ctx)).toBeNull();
    expect(notificationFor({ prev: "idle", next: "blocked", source: null }, ctx)).toBeNull();
    expect(notificationFor(hook("working", "blocked"), { ...ctx, enabled: false })).toBeNull();
    expect(notificationFor(hook("blocked", "yourTurn"), { ...ctx, focused: false, notified: true })).toBeNull();
  });
  it("never notifies for an exited tab", () => {
    expect(notificationFor({ prev: "blocked", next: "exited", source: "process" }, { ...ctx, focused: false })).toBeNull();
  });
});

describe("trayTasks", () => {
  const mk = (repoPath: string, name: string): Task => ({
    repoPath,
    path: `/wt/${name}`,
    branch: name,
    head: "",
    isMain: false,
    isLocked: false,
    error: null,
    id: null,
    name: null,
    owned: false,
    dismissedPr: null,
  });
  const sum = (status: SessionSummary["status"], since: number, tabId: number): SessionSummary => ({
    live: 1,
    unread: false,
    agents: ["claude"],
    status,
    since,
    tabId,
  });
  const groups: TaskGroup[] = [
    taskGroup("/r", "GitWand", [mk("/r", "a"), mk("/r", "b"), mk("/r", "c"), mk("/r", "d")]),
    taskGroup("/r2", "Other", [mk("/r2", "d")]),
  ];
  const sums: Record<string, SessionSummary> = {
    "/wt/a": sum("idle", 1, 1),
    "/wt/b": sum("yourTurn", 20, 2),
    "/wt/c": sum("working", 5, 3),
    "/wt/d": sum("blocked", 30, 4),
  };

  it("lists waiting then working tasks once, oldest first", () => {
    expect(trayTasks(groups, sums, () => "Claude Code")).toEqual([
      { taskPath: "/wt/d", tabId: 4, label: "d · GitWand · Claude Code", section: "blocked" },
      { taskPath: "/wt/b", tabId: 2, label: "b · GitWand · Claude Code", section: "yourTurn" },
      { taskPath: "/wt/c", tabId: 3, label: "c · GitWand · Claude Code", section: "working" },
    ]); // an idle task is left out; a worktree listed in two repositories appears once
  });

  it("orders each section oldest first and names the deciding tab's agent", () => {
    const many: Record<string, SessionSummary> = {
      "/wt/a": sum("yourTurn", 50, 1),
      "/wt/b": sum("yourTurn", 10, 2),
      "/wt/c": sum("working", 9, 3),
      "/wt/d": sum("working", 2, 4),
    };
    const agent = vi.fn((tabId: number, path: string) => `agent-${tabId}-${path}`);
    expect(trayTasks(groups, many, agent).map((t) => t.label)).toEqual([
      "b · GitWand · agent-2-/wt/b",
      "a · GitWand · agent-1-/wt/a",
      "d · GitWand · agent-4-/wt/d",
      "c · GitWand · agent-3-/wt/c",
    ]);
  });

  it("leaves out a task without a summary, a status or a deciding tab", () => {
    const sparse: Record<string, SessionSummary> = {
      "/wt/a": { ...sum("working", 1, 1), tabId: null },
      "/wt/b": sum(null, 1, 2),
    };
    expect(trayTasks(groups, sparse, () => "x")).toEqual([]);
  });
});

describe("background runs (source run)", () => {
  it("a run's change into a waiting state makes a feed entry, as a hook's does", () => {
    expect(agentEntryFor({ next: "yourTurn", source: "run" }, { recorded: false })).toBe("your-turn");
    expect(agentEntryFor({ next: "blocked", source: "run" }, { recorded: false })).toBe("blocked");
    expect(agentEntryFor({ next: "yourTurn", source: "run", replay: true }, { recorded: false })).toBeNull();
    expect(agentEntryFor({ next: "yourTurn", source: "run" }, { recorded: true })).toBeNull();
  });
  it("notificationFor behaves as with a hook", () => {
    const run = (prev: AgentStatus, next: AgentStatus) => ({ prev, next, source: "run" as const });
    expect(notificationFor(run("working", "yourTurn"), ctx)).toBeNull();
    expect(notificationFor(run("working", "yourTurn"), { ...ctx, focused: false })).toBe("yourTurn");
    expect(notificationFor(run("working", "blocked"), ctx)).toBe("blocked");
    expect(notificationFor(run("working", "blocked"), { ...ctx, shown: true })).toBeNull();
    expect(notificationFor(run("working", "yourTurn"), { ...ctx, focused: false, notified: true })).toBeNull();
  });
});
