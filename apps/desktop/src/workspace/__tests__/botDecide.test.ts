import { describe, it, expect } from "vitest";
import { decideBot, isActiveRun, isOpenRun, isPersonSession } from "../botDecide";
import type { BotEnable } from "../botStore";
import type { BotEntry } from "../botCatalog";
import type { TerminalTab, TerminalTabType } from "../../composables/useTerminalSessions";
import type { AgentStatus } from "../../utils/agentStatus";

const enable: BotEnable = { level: "write", botHash: "a".repeat(64), actionId: "x", trigger: "ci-failed", name: "b", at: 1 };
const entry = (state: BotEntry["state"] = "on", o: Partial<BotEntry> = {}): BotEntry => ({
  file: "b.md", hash: "a".repeat(64), text: "", name: "b", description: null, on: "ci-failed", actionKey: null,
  perDay: 3, action: null, actionId: "x", state, level: state === "on" ? "write" : null, error: null, runsToday: 0, blockedVariable: null,
  ...o,
});
const base = {
  enable, entry: entry(), headSha: "h2", handledHead: null as string | null,
  runsToday: 0, perDay: 3, limitNoticedToday: false, activeRun: false, liveSession: false,
};
const tab = (o: Partial<TerminalTab> & { type: TerminalTabType }): TerminalTab =>
  ({ alive: true, status: "idle" as AgentStatus, agentSeen: null, ...o }) as TerminalTab;

describe("decideBot", () => {
  it("is silent when not enabled", () => {
    expect(decideBot({ ...base, enable: null })).toEqual({ kind: "silent" });
  });
  it("is silent when the head is already handled, even with no entry", () => {
    expect(decideBot({ ...base, handledHead: "h2", entry: null })).toEqual({ kind: "silent" });
  });
  it("is silent when the worktree has no such Bot file (D8: such a task is not read)", () => {
    expect(decideBot({ ...base, entry: null })).toEqual({ kind: "silent" });
  });
  it("skips changed when the entry is not on", () => {
    expect(decideBot({ ...base, entry: entry("changed") })).toEqual({ kind: "skip", reason: "changed", line: true });
  });
  it("skips limit once, then without a line", () => {
    const i = { ...base, runsToday: 3, perDay: 3 };
    expect(decideBot(i)).toEqual({ kind: "skip", reason: "limit", line: true });
    expect(decideBot({ ...i, limitNoticedToday: true })).toEqual({ kind: "skip", reason: "limit", line: false });
  });
  it("starts under the limit", () => {
    expect(decideBot({ ...base, runsToday: 2 })).toEqual({ kind: "start" });
  });
  it("skips activeRun", () => {
    expect(decideBot({ ...base, activeRun: true })).toEqual({ kind: "skip", reason: "activeRun", line: true });
  });
  it("skips liveSession", () => {
    expect(decideBot({ ...base, liveSession: true })).toEqual({ kind: "skip", reason: "liveSession", line: true });
  });
  it("activeRun wins over liveSession", () => {
    expect(decideBot({ ...base, activeRun: true, liveSession: true })).toMatchObject({ reason: "activeRun" });
  });
  it("limit wins over activeRun", () => {
    expect(decideBot({ ...base, runsToday: 3, activeRun: true })).toMatchObject({ reason: "limit" });
  });
});

describe("isPersonSession", () => {
  it("counts an alive agent tab", () => expect(isPersonSession(tab({ type: "claude" }))).toBe(true));
  it("counts a shell where an agent was seen", () =>
    expect(isPersonSession(tab({ type: "shell", agentSeen: "codex" }))).toBe(true));
  it("ignores a plain shell", () => expect(isPersonSession(tab({ type: "shell" }))).toBe(false));
  it("ignores a run", () => expect(isPersonSession(tab({ type: "run" }))).toBe(false));
  it("ignores a dead agent", () => expect(isPersonSession(tab({ type: "claude", alive: false }))).toBe(false));
  it("ignores setup", () => expect(isPersonSession(tab({ type: "setup" }))).toBe(false));
});

describe("isActiveRun / isOpenRun", () => {
  it.each(["working", "blocked", "unknown"] as const)("a run at %s is active and open", (status) => {
    expect(isActiveRun(tab({ type: "run", status }))).toBe(true);
    expect(isOpenRun(tab({ type: "run", status }))).toBe(true);
  });
  it("a run at yourTurn is open but not active", () => {
    expect(isActiveRun(tab({ type: "run", status: "yourTurn" }))).toBe(false);
    expect(isOpenRun(tab({ type: "run", status: "yourTurn" }))).toBe(true);
  });
  it("a dead run is neither", () => {
    expect(isActiveRun(tab({ type: "run", status: "working", alive: false }))).toBe(false);
    expect(isOpenRun(tab({ type: "run", status: "working", alive: false }))).toBe(false);
  });
  it("a claude tab is neither", () => {
    expect(isActiveRun(tab({ type: "claude", status: "working" }))).toBe(false);
    expect(isOpenRun(tab({ type: "claude", status: "working" }))).toBe(false);
  });
});
