import { describe, it, expect } from "vitest";
import { TERMINAL_TABS_KEY, buildRecord, writeRecord, terminalPanelWasOpen, rememberTerminalPanel } from "../terminalTabRecord";
import type { TerminalTab } from "../../composables/useTerminalSessions";

function tab(id: number, sessionId: number, extra: Partial<TerminalTab> = {}): TerminalTab {
  return {
    id,
    sessionId,
    title: `t${id}`,
    titleManual: false,
    alive: true,
    exitCode: null,
    type: "shell",
    hasUnread: false,
    cwd: "/r",
    readOnly: false,
    status: "unknown",
    statusSource: null,
    statusSince: 0,
    agentSeen: null,
    hooked: false,
    lastActiveAt: 0,
    ...extra,
  };
}

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe("terminalTabRecord", () => {
  it("buildRecord keeps order, the active session id and the six fields", () => {
    const tabs = new Map<string, TerminalTab[]>([
      ["/a", [
        tab(1, 10, { type: "claude", title: "Claude Code", cwd: "/a" }),
        tab(2, 11, { title: "mine", titleManual: true, readOnly: true, cwd: "/a/wt" }),
      ]],
      ["/b", [tab(3, 12, { cwd: "/b" })]],
    ]);
    const active = new Map<string, number | null>([["/a", 2], ["/b", 3]]);
    expect(buildRecord(tabs, active)).toEqual({
      v: 1,
      scopes: [
        {
          scope: "/a",
          tabs: [
            { sessionId: 10, type: "claude", title: "Claude Code", titleManual: false, readOnly: false, cwd: "/a" },
            { sessionId: 11, type: "shell", title: "mine", titleManual: true, readOnly: true, cwd: "/a/wt" },
          ],
          activeSessionId: 11,
        },
        {
          scope: "/b",
          tabs: [{ sessionId: 12, type: "shell", title: "t3", titleManual: false, readOnly: false, cwd: "/b" }],
          activeSessionId: 12,
        },
      ],
    });
  });

  it("buildRecord keeps the agent seen in a tab, and writes nothing for none", () => {
    const tabs = new Map<string, TerminalTab[]>([["/a", [tab(1, 10, { agentSeen: "claude" }), tab(2, 11)]]]);
    const [scope] = buildRecord(tabs, new Map([["/a", 1]])).scopes;
    expect(scope.tabs[0]).toEqual({ sessionId: 10, type: "shell", title: "t1", titleManual: false, readOnly: false, cwd: "/r", agentSeen: "claude" });
    expect("agentSeen" in scope.tabs[1]).toBe(false);
  });

  it("buildRecord skips a tab still spawning and drops empty scopes", () => {
    const tabs = new Map<string, TerminalTab[]>([
      ["/a", [tab(1, 10), tab(2, -1)]],
      ["/b", [tab(3, -1)]],
      ["/c", []],
    ]);
    const active = new Map<string, number | null>([["/a", 2], ["/b", 3], ["/c", null]]);
    expect(buildRecord(tabs, active)).toEqual({
      v: 1,
      scopes: [{
        scope: "/a",
        tabs: [{ sessionId: 10, type: "shell", title: "t1", titleManual: false, readOnly: false, cwd: "/r" }],
        activeSessionId: null,
      }],
    });
  });

  it("writeRecord stores the record as JSON under its key", () => {
    const s = fakeStorage();
    const record = buildRecord(
      new Map([["/a", [tab(1, 10, { type: "codex" })]]]),
      new Map([["/a", 1]]),
    );
    writeRecord(record, s);
    expect(s.map.has(TERMINAL_TABS_KEY)).toBe(true);
    expect(JSON.parse(s.map.get(TERMINAL_TABS_KEY)!)).toEqual(record);
  });

  it("writeRecord swallows a failing or absent storage", () => {
    const record = { v: 1 as const, scopes: [] };
    expect(() => writeRecord(record, { setItem: () => { throw new Error("quota"); } })).not.toThrow();
    expect(() => writeRecord(record, null)).not.toThrow();
  });

  it("remembers whether the classic terminal panel was open", () => {
    const st = fakeStorage();
    expect(terminalPanelWasOpen(st)).toBe(false);
    rememberTerminalPanel(true, st);
    expect(terminalPanelWasOpen(st)).toBe(true);
    rememberTerminalPanel(false, st);
    expect(terminalPanelWasOpen(st)).toBe(false);
    expect(terminalPanelWasOpen(null)).toBe(false);
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } };
    expect(() => rememberTerminalPanel(true, throwing)).not.toThrow();
    expect(terminalPanelWasOpen(throwing)).toBe(false);
  });
});
