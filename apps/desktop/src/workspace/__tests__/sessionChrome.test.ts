import { describe, it, expect } from "vitest";
import { agentLineVar, headerAgent, modeCount, statusChips, tabAgent } from "../sessionChrome";
import type { TaskStat } from "../taskStats";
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
  it("a run tab gives no agent through its type: only the one seen", () => {
    expect(tabAgent({ type: "run", agentSeen: "claude" })).toBe("claude");
    expect(tabAgent({ type: "run", agentSeen: null })).toBeNull();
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
  it("an active shell tab's sticky agentSeen never names the tile: the live agent tab does", () => {
    const tabs = [
      tab({ id: 1, type: "shell", agentSeen: "claude", status: "working", statusSince: 1 }),
      tab({ id: 2, type: "codex", status: "blocked", statusSince: 2 }),
    ];
    const summary = summarizeSessions(tabs);
    expect(headerAgent(tabs, 1, summary)).toBe("codex");
    // Every tile agent is named in the subtitle (the summary's agents).
    expect(summary.agents).toContain("codex");
    expect(summary.agents).not.toContain("claude");
  });
  it("a shell tab with agentSeen deciding and no agent tab: no tile", () => {
    const tabs = [tab({ id: 1, type: "shell", agentSeen: "claude", status: "blocked", statusSince: 1 })];
    const summary = summarizeSessions(tabs);
    expect(summary.tabId).toBe(1);
    expect(headerAgent(tabs, 1, summary)).toBeNull();
    expect(headerAgent(tabs, null, summary)).toBeNull();
  });
  it("an agent tab is named by its type, as the subtitle names it", () => {
    const tabs = [tab({ id: 1, type: "codex", agentSeen: "claude" })];
    const summary = summarizeSessions(tabs);
    expect(headerAgent(tabs, 1, summary)).toBe("codex");
    expect(summary.agents).toEqual(["codex"]);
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

describe("modeCount", () => {
  const stat = (over: Partial<TaskStat>): TaskStat => ({ additions: 1, deletions: 1, files: 3, truncated: false, target: null, conflicts: 0, uncommitted: 0, ...over });
  it("is null while unknown", () => {
    expect(modeCount(undefined)).toBeNull();
    expect(modeCount(null)).toBeNull();
  });
  it("is null at 0 files or when truncated", () => {
    expect(modeCount(stat({ files: 0 }))).toBeNull();
    expect(modeCount(stat({ truncated: true }))).toBeNull();
  });
  it("is the file count", () => {
    expect(modeCount(stat({}))).toBe(3);
  });
  it("counts files, not lines: a binary-only change is 1", () => {
    expect(modeCount(stat({ files: 1, additions: 0, deletions: 0 }))).toBe(1);
  });
});

describe("statusChips", () => {
  const io = {
    agentName: (a: string) => ({ claude: "Claude Code", codex: "Codex" } as Record<string, string>)[a] ?? a,
    statusWord: (s: string) => ({ working: "Working", blocked: "Needs an answer", yourTurn: "Your turn", exited: "Exited" } as Record<string, string>)[s],
  };
  it("a working claude tab: its agent and \"Working\"", () => {
    expect(statusChips({ ...io, tab: tab({ id: 1, type: "claude", status: "working" }) })).toEqual({
      agent: { type: "claude", name: "Claude Code", status: "Working" },
      restorePoints: null,
    });
  });
  it("idle or unknown: the name alone", () => {
    for (const status of ["idle", "unknown"] as const) {
      expect(statusChips({ ...io, tab: tab({ id: 1, type: "codex", status }) })?.agent).toEqual({ type: "codex", name: "Codex", status: "" });
    }
  });
  it("exited: \"Exited\"", () => {
    expect(statusChips({ ...io, tab: tab({ id: 1, type: "claude", status: "exited", alive: false }) })?.agent?.status).toBe("Exited");
    expect(statusChips({ ...io, tab: tab({ id: 1, type: "claude", status: "idle", alive: false }) })?.agent?.status).toBe("Exited");
  });
  it("a shell tab and no restore count: null", () => {
    expect(statusChips({ ...io, tab: tab({ id: 1, type: "shell" }) })).toBeNull();
    expect(statusChips({ ...io, tab: tab({ id: 1, type: "shell" }), restorePoints: null })).toBeNull();
  });
  it("no tab: null", () => {
    expect(statusChips({ ...io, tab: null })).toBeNull();
  });
  it("a restore count alone keeps the bar", () => {
    expect(statusChips({ ...io, tab: tab({ id: 1, type: "shell" }), restorePoints: 3 })).toEqual({ agent: null, restorePoints: 3 });
  });
});
