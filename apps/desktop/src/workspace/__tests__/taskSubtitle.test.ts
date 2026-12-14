import { describe, expect, it } from "vitest";
import { rowSubtitle, taskSubtitle, type SubtitleInput } from "../taskSubtitle";
import type { SessionSummary } from "../taskSummary";

const NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity" };

function input(summary: Partial<SessionSummary>, mergedPr: number | null = null): SubtitleInput {
  return {
    repoName: "GitWand",
    summary: { live: 0, unread: false, agents: [], status: null, since: null, tabId: null, ...summary },
    mergedPr,
    agentName: (a) => NAMES[a],
    statusLabel: (s) => s,
    mergedLabel: (n) => `#${n} merged`,
  };
}

describe("taskSubtitle", () => {
  it("repo only when nothing runs", () => {
    expect(taskSubtitle(input({}))).toBe("GitWand");
  });

  it("repo · agent · status", () => {
    expect(taskSubtitle(input({ agents: ["claude"], status: "working" }))).toBe("GitWand · Claude Code · working");
  });

  it("two agents are comma-joined", () => {
    expect(taskSubtitle(input({ agents: ["claude", "codex"], status: "blocked" }))).toBe(
      "GitWand · Claude Code, Codex · blocked",
    );
  });

  it("joins the agents with the given separator", () => {
    expect(taskSubtitle({ ...input({ agents: ["claude", "codex"] }), listSep: "，" })).toBe("GitWand · Claude Code，Codex");
  });

  it("merged hint last", () => {
    expect(taskSubtitle(input({ agents: ["codex"], status: "idle" }, 314))).toBe("GitWand · Codex · idle · #314 merged");
  });

  it("no empty parts or doubled separators", () => {
    const i = { ...input({ agents: ["claude"], status: "idle" }, 7), statusLabel: () => "", repoName: "" };
    expect(taskSubtitle(i)).toBe("Claude Code · #7 merged");
    expect(taskSubtitle({ ...input({}), repoName: "", agentName: () => "" })).toBe("");
  });
});

describe("taskSubtitle ahead", () => {
  const aheadLabel = (n: number) => `${n} commits ahead`;
  it("ahead after the repository", () => {
    expect(taskSubtitle({ ...input({ agents: ["claude"], status: "working" }), ahead: 3, aheadLabel })).toBe(
      "GitWand · 3 commits ahead · Claude Code · working",
    );
  });
  it("ahead 0 or null is left out", () => {
    for (const ahead of [0, null, undefined]) {
      expect(taskSubtitle({ ...input({ agents: ["claude"] }), ahead, aheadLabel })).toBe("GitWand · Claude Code");
    }
  });
});

describe("rowSubtitle", () => {
  const row = (summary: Partial<SessionSummary>, waited = "", listSep?: string) => ({
    summary: { live: 0, unread: false, agents: [], status: null, since: null, tabId: null, ...summary } as SessionSummary,
    agentName: (a: string) => NAMES[a],
    statusLabel: (s: string) => (s === "blocked" ? "needs an answer" : s),
    waited,
    listSep,
  });

  it("agent, status, minutes", () => {
    expect(rowSubtitle(row({ agents: ["claude"], status: "blocked" }, "4 min"))).toBe("Claude Code · needs an answer · 4 min");
  });

  it("no minutes for working", () => {
    expect(rowSubtitle(row({ agents: ["claude"], status: "working" }, "4 min"))).toBe("Claude Code · working");
  });

  it("is empty with no session", () => {
    expect(rowSubtitle(row({}))).toBe("");
  });

  it("two agents joined with listSep", () => {
    expect(rowSubtitle(row({ agents: ["claude", "codex"] }, "", "，"))).toBe("Claude Code，Codex");
  });
});
