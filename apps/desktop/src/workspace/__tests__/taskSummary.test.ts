import { describe, it, expect } from "vitest";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import { summarizeSessions } from "../taskSummary";

let nextId = 1;
function tab(partial: Partial<TerminalTab>): TerminalTab {
  const id = nextId++;
  return {
    id,
    sessionId: id,
    title: "tab",
    titleManual: false,
    alive: true,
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
    expect(summarizeSessions([])).toEqual({ live: 0, unread: false, agents: [] });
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
    expect(summarizeSessions([tab({ type: "claude" }), tab({ type: "codex", alive: false })])).toEqual({
      live: 1,
      unread: false,
      agents: ["claude"],
    });
    expect(summarizeSessions([tab({ type: "claude", alive: false }), tab({ type: "codex" })]).agents).toEqual(["codex"]);
  });

  it("never lists a shell or a setup tab", () => {
    expect(summarizeSessions([tab({ type: "shell" }), tab({ type: "setup" })]).agents).toEqual([]);
  });

  it("lists all four agents", () => {
    const types = ["antigravity", "opencode", "codex", "claude"] as const;
    expect(summarizeSessions(types.map((type) => tab({ type }))).agents).toEqual([...types]);
  });

  it("is unread as soon as one tab is", () => {
    expect(summarizeSessions([tab({}), tab({ hasUnread: true })]).unread).toBe(true);
  });

  it("still counts unread output of a dead tab", () => {
    expect(summarizeSessions([tab({ alive: false, hasUnread: true })])).toEqual({
      live: 0,
      unread: true,
      agents: [],
    });
  });
});
