import { describe, it, expect } from "vitest";
import { agentLineVar, headerAgent, tabAgent } from "../sessionChrome";
import { summarizeSessions } from "../taskSummary";
import type { TerminalTab } from "../../composables/useTerminalSessions";

function tab(over: Partial<TerminalTab> & { id: number }): TerminalTab {
  return {
    sessionId: over.id,
    title: "t",
    titleManual: false,
    alive: true,
    exitCode: null,
    type: "shell",
    hasUnread: false,
    cwd: "/x",
    readOnly: false,
    status: "idle",
    statusSource: null,
    statusSince: 0,
    agentSeen: null,
    hooked: false,
    ...over,
  } as TerminalTab;
}

describe("tabAgent", () => {
  it("the agent seen wins", () => {
    expect(tabAgent({ type: "shell", agentSeen: "codex" })).toBe("codex");
    expect(tabAgent({ type: "claude", agentSeen: "opencode" })).toBe("opencode");
  });
  it("an agent tab without agentSeen gives its type", () => {
    expect(tabAgent({ type: "claude", agentSeen: null })).toBe("claude");
  });
  it("shell and setup give null", () => {
    expect(tabAgent({ type: "shell", agentSeen: null })).toBeNull();
    expect(tabAgent({ type: "setup", agentSeen: null })).toBeNull();
    expect(tabAgent(null)).toBeNull();
  });
});

describe("headerAgent", () => {
  it("the active agent tab", () => {
    const tabs = [tab({ id: 1, type: "claude" }), tab({ id: 2, type: "codex" })];
    expect(headerAgent(tabs, 2, summarizeSessions(tabs))).toBe("codex");
  });
  it("a shell tab active: the deciding tab's agent", () => {
    const tabs = [tab({ id: 1, type: "claude", status: "working", statusSince: 1 }), tab({ id: 2, type: "shell" })];
    expect(headerAgent(tabs, 2, summarizeSessions(tabs))).toBe("claude");
  });
  it("a dead active agent tab is skipped", () => {
    const tabs = [tab({ id: 1, type: "codex", status: "working", statusSince: 1 }), tab({ id: 2, type: "claude", alive: false })];
    expect(headerAgent(tabs, 2, summarizeSessions(tabs))).toBe("codex");
  });
  it("all agent tabs dead: no tile", () => {
    const tabs = [tab({ id: 1, type: "claude", alive: false }), tab({ id: 2, type: "codex", alive: false })];
    expect(headerAgent(tabs, 1, summarizeSessions(tabs))).toBeNull();
    // A stale summary pointing at a dead tab does not bring it back.
    expect(headerAgent(tabs, 3, { live: 0, unread: false, agents: [], status: null, since: null, tabId: 2 })).toBeNull();
  });
  it("no agent at all: null", () => {
    const tabs = [tab({ id: 1, type: "shell" })];
    expect(headerAgent(tabs, 1, summarizeSessions(tabs))).toBeNull();
    expect(headerAgent([], null, summarizeSessions([]))).toBeNull();
  });
});

describe("agentLineVar", () => {
  it("names the agent's variable", () => {
    expect(agentLineVar("claude")).toBe("var(--ws-agent-claude)");
    expect(agentLineVar(null)).toBe("var(--ws-agent-shell)");
  });
});
