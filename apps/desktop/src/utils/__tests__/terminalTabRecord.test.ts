import { describe, it, expect } from "vitest";
import {
  TERMINAL_TABS_KEY,
  buildRecord,
  readRecord,
  writeRecord,
  typeForKind,
} from "../terminalTabRecord";
import type { TerminalTab } from "../../composables/useTerminalSessions";

function tab(id: number, sessionId: number, extra: Partial<TerminalTab> = {}): TerminalTab {
  return {
    id,
    sessionId,
    title: `t${id}`,
    titleManual: false,
    alive: true,
    type: "shell",
    hasUnread: false,
    cwd: "/r",
    readOnly: false,
    status: "unknown",
    statusSource: null,
    statusSince: 0,
    agentSeen: null,
    hooked: false,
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

  it("readRecord is tolerant", () => {
    const s = fakeStorage();
    expect(readRecord(s)).toBeNull();
    s.map.set(TERMINAL_TABS_KEY, "{");
    expect(readRecord(s)).toBeNull();
    s.map.set(TERMINAL_TABS_KEY, '{"v":2}');
    expect(readRecord(s)).toBeNull();
    s.map.set(TERMINAL_TABS_KEY, "null");
    expect(readRecord(s)).toBeNull();
    expect(readRecord(null)).toBeNull();
  });

  it("writeRecord / readRecord round-trip", () => {
    const s = fakeStorage();
    const record = buildRecord(
      new Map([["/a", [tab(1, 10, { type: "codex" })]]]),
      new Map([["/a", 1]]),
    );
    writeRecord(record, s);
    expect(s.map.has(TERMINAL_TABS_KEY)).toBe(true);
    expect(readRecord(s)).toEqual(record);
  });

  it("writeRecord swallows a failing or absent storage", () => {
    const record = { v: 1 as const, scopes: [] };
    expect(() => writeRecord(record, { setItem: () => { throw new Error("quota"); } })).not.toThrow();
    expect(() => writeRecord(record, null)).not.toThrow();
  });

  it("typeForKind", () => {
    expect(typeForKind("shell")).toEqual({ type: "shell", readOnly: false });
    expect(typeForKind("claude")).toEqual({ type: "claude", readOnly: false });
    expect(typeForKind("codex")).toEqual({ type: "codex", readOnly: false });
    expect(typeForKind("opencode")).toEqual({ type: "opencode", readOnly: false });
    expect(typeForKind("antigravity")).toEqual({ type: "antigravity", readOnly: false });
    expect(typeForKind("command")).toEqual({ type: "shell", readOnly: true });
    expect(typeForKind("zsh")).toEqual({ type: "shell", readOnly: false });
  });
});
