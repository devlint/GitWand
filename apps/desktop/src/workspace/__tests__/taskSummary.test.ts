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
    ...partial,
  };
}

describe("summarizeSessions", () => {
  it("is empty for a task without tabs", () => {
    expect(summarizeSessions([])).toEqual({ live: 0, unread: false, agent: null });
  });

  it("reports the first alive agent tab", () => {
    expect(
      summarizeSessions([tab({ type: "shell" }), tab({ type: "codex" }), tab({ type: "claude" })]).agent,
    ).toBe("codex");
  });

  it("ignores dead tabs for the live count and the agent", () => {
    expect(summarizeSessions([tab({ type: "claude", alive: false }), tab({ type: "shell" })])).toEqual({
      live: 1,
      unread: false,
      agent: null,
    });
  });

  it("does not take a setup tab for an agent", () => {
    expect(summarizeSessions([tab({ type: "setup" })]).agent).toBeNull();
  });

  it("is unread as soon as one tab is", () => {
    expect(summarizeSessions([tab({}), tab({ hasUnread: true })]).unread).toBe(true);
  });

  it("still counts unread output of a dead tab", () => {
    expect(summarizeSessions([tab({ alive: false, hasUnread: true })])).toEqual({
      live: 0,
      unread: true,
      agent: null,
    });
  });

  it("skips a dead agent tab for the hint", () => {
    expect(summarizeSessions([tab({ type: "claude", alive: false }), tab({ type: "codex" })]).agent).toBe("codex");
  });
});
