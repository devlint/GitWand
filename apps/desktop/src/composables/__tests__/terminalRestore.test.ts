import { describe, it, expect, vi } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalList: vi.fn(async () => []),
  terminalAttach: vi.fn(async () => {}),
  worktreeRunHook: vi.fn(async () => 7),
}));

import { planRestore, readRecord, typeForKind, deepestContaining } from "../terminalRestore";
import { TERMINAL_TABS_KEY, buildRecord, writeRecord, type TabRecord, type SavedTab } from "../../utils/terminalTabRecord";
import type { TerminalSessionInfo } from "../../utils/backend";

function info(id: number, cwd = "/t", kind = "shell", alive = true): TerminalSessionInfo {
  return { id, cwd, kind, alive, exitCode: alive ? null : 1, cols: 80, rows: 24 };
}
function saved(sessionId: number, cwd = "/t"): SavedTab {
  return { sessionId, type: "shell", title: `s${sessionId}`, titleManual: false, readOnly: false, cwd };
}

describe("planRestore", () => {
  it("claims recorded and listed sessions in record order, with the record's scope", () => {
    const record: TabRecord = {
      v: 1,
      scopes: [
        { scope: "/a", tabs: [saved(3), saved(1)], activeSessionId: 1 },
        { scope: "/b", tabs: [saved(2)], activeSessionId: 2 },
      ],
    };
    const listed = [info(1), info(2), info(3)];
    const plan = planRestore(record, listed);
    expect(plan.claimed.map((c) => [c.scope, c.saved.sessionId, c.info.id])).toEqual([
      ["/a", 3, 3],
      ["/a", 1, 1],
      ["/b", 2, 2],
    ]);
    expect(plan.active).toEqual([{ scope: "/a", sessionId: 1 }, { scope: "/b", sessionId: 2 }]);
    expect(plan.unclaimed).toEqual([]);
  });

  it("drops a recorded id that is not listed, and its active mark", () => {
    const record: TabRecord = { v: 1, scopes: [{ scope: "/a", tabs: [saved(5), saved(1)], activeSessionId: 5 }] };
    const plan = planRestore(record, [info(1)]);
    expect(plan.claimed.map((c) => c.info.id)).toEqual([1]);
    expect(plan.active).toEqual([]);
  });

  it("leaves a listed id not recorded unclaimed, in id order", () => {
    const record: TabRecord = { v: 1, scopes: [{ scope: "/a", tabs: [saved(2)], activeSessionId: 2 }] };
    const plan = planRestore(record, [info(4), info(2), info(1)]);
    expect(plan.unclaimed.map((i) => i.id)).toEqual([1, 4]);
  });

  it("claims an ended session that is recorded", () => {
    const record: TabRecord = { v: 1, scopes: [{ scope: "/a", tabs: [saved(2)], activeSessionId: null }] };
    const plan = planRestore(record, [info(2, "/t", "shell", false)]);
    expect(plan.claimed.map((c) => c.info)).toEqual([info(2, "/t", "shell", false)]);
    expect(plan.active).toEqual([]);
  });

  it("with no record, everything is unclaimed", () => {
    const plan = planRestore(null, [info(2), info(1)]);
    expect(plan.claimed).toEqual([]);
    expect(plan.active).toEqual([]);
    expect(plan.unclaimed.map((i) => i.id)).toEqual([1, 2]);
  });
});

describe("planRestore on a damaged record", () => {
  it("skips a scope whose tabs are not a list, and a broken entry, keeping the rest", () => {
    const record = {
      v: 1,
      scopes: [
        { scope: "/bad", tabs: { length: 1 }, activeSessionId: 1 },
        null,
        { scope: "/a", tabs: [null, saved(2)], activeSessionId: 2 },
      ],
    } as unknown as TabRecord;
    const plan = planRestore(record, [info(1), info(2)]);
    expect(plan.claimed.map((c) => [c.scope, c.info.id])).toEqual([["/a", 2]]);
    expect(plan.active).toEqual([{ scope: "/a", sessionId: 2 }]);
    expect(plan.unclaimed.map((i) => i.id)).toEqual([1]);
  });
});

describe("readRecord", () => {
  const fake = () => {
    const map = new Map<string, string>();
    return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  };

  it("is tolerant", () => {
    const s = fake();
    expect(readRecord(s)).toBeNull();
    for (const bad of ["{", '{"v":2}', "null", '{"v":1,"scopes":3}']) {
      s.map.set(TERMINAL_TABS_KEY, bad);
      expect(readRecord(s), bad).toBeNull();
    }
    expect(readRecord(null)).toBeNull();
  });

  it("reads back what writeRecord wrote", () => {
    const s = fake();
    const record = buildRecord(new Map([["/a", []]]), new Map());
    writeRecord({ v: 1, scopes: [{ scope: "/a", tabs: [saved(3)], activeSessionId: 3 }] }, s);
    expect(readRecord(s)).toEqual({ v: 1, scopes: [{ scope: "/a", tabs: [saved(3)], activeSessionId: 3 }] });
    writeRecord(record, s);
    expect(readRecord(s)).toEqual({ v: 1, scopes: [] });
  });
});

describe("typeForKind", () => {
  it("maps each kind", () => {
    expect(typeForKind("shell")).toEqual({ type: "shell", readOnly: false });
    expect(typeForKind("claude")).toEqual({ type: "claude", readOnly: false });
    expect(typeForKind("codex")).toEqual({ type: "codex", readOnly: false });
    expect(typeForKind("opencode")).toEqual({ type: "opencode", readOnly: false });
    expect(typeForKind("antigravity")).toEqual({ type: "antigravity", readOnly: false });
    expect(typeForKind("command")).toEqual({ type: "shell", readOnly: true });
    expect(typeForKind("zsh")).toEqual({ type: "shell", readOnly: false });
  });
});

describe("deepestContaining", () => {
  it("picks the innermost root that contains the cwd", () => {
    const roots = ["/r", "/r/inner", "/other"];
    expect(deepestContaining("/r/inner/src", roots)).toBe("/r/inner");
    expect(deepestContaining("/r/inner", roots)).toBe("/r/inner");
    expect(deepestContaining("/r/innerx", roots)).toBe("/r");
    expect(deepestContaining("/r", ["/r/inner", "/r"])).toBe("/r");
    expect(deepestContaining("/elsewhere", roots)).toBeNull();
  });
});
