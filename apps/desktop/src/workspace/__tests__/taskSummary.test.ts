import { describe, it, expect } from "vitest";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import type { Task } from "../useTasks";
import { orderWaitingFirst, summarizeSessions, waitingMinutes, type SessionSummary } from "../taskSummary";

let nextId = 1;
function tab(partial: Partial<TerminalTab>): TerminalTab {
  const id = nextId++;
  return {
    id,
    sessionId: id,
    title: "tab",
    titleManual: false,
    alive: true,
    exitCode: null,
    type: "shell",
    hasUnread: false,
    cwd: "/repo",
    readOnly: false,
    status: "unknown",
    statusSource: null,
    statusSince: 0,
    agentSeen: null,
    hooked: false,
    ...partial,
  };
}

describe("summarizeSessions", () => {
  it("is empty for a task without tabs", () => {
    expect(summarizeSessions([])).toMatchObject({ live: 0, unread: false, agents: [] });
  });

  it("lists each running agent once, in tab order", () => {
    expect(summarizeSessions([tab({ type: "claude" }), tab({ type: "codex" })]).agents).toEqual(["claude", "codex"]);
    expect(
      summarizeSessions([tab({ type: "shell" }), tab({ type: "codex" }), tab({ type: "claude" })]).agents,
    ).toEqual(["codex", "claude"]);
  });

  it("two tabs of the same agent are one entry", () => {
    expect(summarizeSessions([tab({ type: "claude" }), tab({ type: "claude" })]).agents).toEqual(["claude"]);
    expect(
      summarizeSessions([tab({ type: "claude" }), tab({ type: "opencode" }), tab({ type: "claude" })]).agents,
    ).toEqual(["claude", "opencode"]);
  });

  it("leaves out a dead agent tab, and counts only live tabs", () => {
    expect(summarizeSessions([tab({ type: "claude" }), tab({ type: "codex", alive: false })])).toMatchObject({
      live: 1,
      unread: false,
      agents: ["claude"],
    });
    expect(summarizeSessions([tab({ type: "claude", alive: false }), tab({ type: "codex" })]).agents).toEqual(["codex"]);
  });

  it("never lists a shell or a setup tab", () => {
    expect(summarizeSessions([tab({ type: "shell" }), tab({ type: "setup" })]).agents).toEqual([]);
  });
  it("a run tab counts as the agent it runs, once", () => {
    expect(summarizeSessions([tab({ type: "run", agentSeen: "claude" }), tab({ type: "claude" })]).agents).toEqual(["claude"]);
    expect(summarizeSessions([tab({ type: "run", agentSeen: null })]).agents).toEqual([]);
  });

  it("lists all four agents", () => {
    const types = ["antigravity", "opencode", "codex", "claude"] as const;
    expect(summarizeSessions(types.map((type) => tab({ type }))).agents).toEqual([...types]);
  });

  it("is unread as soon as one tab is", () => {
    expect(summarizeSessions([tab({}), tab({ hasUnread: true })]).unread).toBe(true);
  });

  it("still counts unread output of a dead tab", () => {
    expect(summarizeSessions([tab({ alive: false, hasUnread: true })])).toMatchObject({
      live: 0,
      unread: true,
      agents: [],
    });
  });
});

describe("status of a row", () => {
  it("takes its most urgent tab, oldest first", () => {
    const sum = summarizeSessions([
      tab({ status: "working", statusSince: 1 }),
      tab({ status: "yourTurn", statusSince: 2 }),
      tab({ id: 30, status: "blocked", statusSince: 30 }),
      tab({ id: 10, status: "blocked", statusSince: 10 }),
    ]);
    expect(sum).toMatchObject({ status: "blocked", since: 10, tabId: 10 });
    expect(summarizeSessions([tab({ status: "working" }), tab({ status: "idle" })]).status).toBe("working");
    expect(summarizeSessions([tab({ status: "exited", alive: false }), tab({ status: "unknown" })]).status).toBeNull();
  });
  it("ignores a dead tab even when it says blocked", () => {
    expect(summarizeSessions([tab({ status: "blocked", alive: false })]).status).toBeNull();
  });
});

describe("orderWaitingFirst", () => {
  const mk = (path: string): Task => ({ repoPath: "/r", path, branch: path, head: "", isMain: false, isLocked: false, error: null, id: null, name: null, owned: false, dismissedPr: null });
  const tasks = ["a", "b", "c", "d", "e"].map(mk);
  const sum = (status: SessionSummary["status"], since: number | null): SessionSummary => ({
    live: 1, unread: false, agents: [], status, since, tabId: 1,
  });
  const sums = { a: sum("idle", 0), b: sum("yourTurn", 5), c: sum("blocked", 9), d: sum("blocked", 3), e: sum("yourTurn", 1) };
  const p = (t: Task) => t.path;
  it("orders waiting first only when on", () => {
    expect(orderWaitingFirst(tasks, sums, false).map(p)).toEqual(["a", "b", "c", "d", "e"]);
    expect(orderWaitingFirst(tasks, sums, true).map(p)).toEqual(["d", "c", "e", "b", "a"]);
  });
  it("keeps a task without a summary in the rest, and equal waits in their order", () => {
    const more = ["x", "y", "z"].map(mk);
    const s = { y: sum("blocked", 4), z: sum("blocked", 4) };
    expect(orderWaitingFirst(more, s, true).map(p)).toEqual(["y", "z", "x"]);
    expect(orderWaitingFirst([mk("z"), mk("y")], s, true).map(p)).toEqual(["z", "y"]);
  });
  it("waitingMinutes floors", () => {
    expect(waitingMinutes(0, 179_999)).toBe(2);
    expect(waitingMinutes(10, 5)).toBe(0);
  });
});
