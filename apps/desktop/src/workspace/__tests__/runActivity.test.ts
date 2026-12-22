/**
 * runActivity — the origin of the run working in a task (D7, D15), from its tabs and
 * the run records, and the residual lock read off it.
 */
import { describe, expect, it } from "vitest";
import type { TerminalTab, TerminalTabType } from "../../composables/useTerminalSessions";
import type { AgentStatus } from "../../utils/agentStatus";
import type { RunOrigin } from "../runRecords";
import { activeRunOrigin, isResidualLock } from "../runActivity";

const tab = (o: Partial<TerminalTab> & { type: TerminalTabType }): TerminalTab =>
  ({ alive: true, status: "working" as AgentStatus, agentSeen: null, sessionId: 1, ...o }) as TerminalTab;

const RESOLVE: RunOrigin = { kind: "action", key: "resolve-conflicts", source: "builtin", name: "Resolve the remaining conflicts" };
const FIX_CI: RunOrigin = { kind: "action", key: "fix-ci", source: "builtin", name: "Fix the CI" };
const BOT: RunOrigin = {
  kind: "bot", bot: "b", botName: "B", trigger: "ci-failed", actionKey: "resolve-conflicts", prUrl: "u", prNumber: 1, eventId: "e",
};

const origins = new Map<number, RunOrigin | null>([[1, RESOLVE], [2, FIX_CI], [3, null], [4, BOT]]);
const originOf = (id: number) => origins.get(id) ?? null;

describe("activeRunOrigin", () => {
  it("a working, blocked or unknown run gives its origin", () => {
    for (const status of ["working", "blocked", "unknown"] as AgentStatus[]) {
      expect(activeRunOrigin([tab({ type: "run", status })], originOf)).toEqual(RESOLVE);
    }
  });

  it("a run at yourTurn, a dead run, a removed tab: null", () => {
    expect(activeRunOrigin([tab({ type: "run", status: "yourTurn" })], originOf)).toBeNull();
    expect(activeRunOrigin([tab({ type: "run", alive: false })], originOf)).toBeNull();
    expect(activeRunOrigin([], originOf)).toBeNull();
  });

  it("a working tab that is not a run: null", () => {
    expect(activeRunOrigin([tab({ type: "claude" })], originOf)).toBeNull();
  });

  it("a run with no record, or started from the form: null", () => {
    expect(activeRunOrigin([tab({ type: "run", sessionId: 9 })], originOf)).toBeNull();
    expect(activeRunOrigin([tab({ type: "run", sessionId: 3 })], originOf)).toBeNull();
  });

  it("with two active runs, the one that locks the residual wins", () => {
    const tabs = [tab({ type: "run", sessionId: 2 }), tab({ type: "run", sessionId: 1 })];
    expect(activeRunOrigin(tabs, originOf)).toEqual(RESOLVE);
    expect(activeRunOrigin([tab({ type: "run", sessionId: 2 })], originOf)).toEqual(FIX_CI);
  });
});

describe("isResidualLock", () => {
  it("an Action run of resolve-conflicts locks, whatever its source", () => {
    expect(isResidualLock(RESOLVE)).toBe(true);
    expect(isResidualLock({ ...RESOLVE, source: "personal" })).toBe(true);
  });

  it("a Bot run of resolve-conflicts locks too: two writers on the conflicted files, whatever started the agent", () => {
    expect(isResidualLock(BOT)).toBe(true);
  });

  it("another Action, a Bot of another Action, no origin: no lock", () => {
    expect(isResidualLock(FIX_CI)).toBe(false);
    expect(isResidualLock({ ...BOT, actionKey: "fix-ci" })).toBe(false);
    expect(isResidualLock(null)).toBe(false);
  });
});
