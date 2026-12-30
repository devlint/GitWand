import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalList: vi.fn(async () => []),
  terminalAttach: vi.fn(async () => {}),
  worktreeRunHook: vi.fn(async () => 7),
}));

import { planRestore, typeForKind, deepestContaining, adoptUnclaimed, attachUnclaimed, __resetRestoreForTests } from "../terminalRestore";
import { terminalAttach } from "../../utils/backend";
import { useTerminalSessions, __resetForTests } from "../useTerminalSessions";
import { TERMINAL_TABS_KEY, buildRecord, readRecord, writeRecord, type TabRecord, type SavedTab } from "../../utils/terminalTabRecord";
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
    // a background run: a read-only run tab that remembers its agent
    expect(typeForKind("run:claude")).toEqual({ type: "run", readOnly: true, agentSeen: "claude" });
    expect(typeForKind("run:nope")).toEqual({ type: "shell", readOnly: false });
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

describe("a failed attach of an unclaimed session", () => {
  beforeEach(() => {
    __resetForTests();
    __resetRestoreForTests();
    vi.mocked(terminalAttach).mockClear();
  });

  it("adoptUnclaimed puts a still-held session back, and does not try it again", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(101, "/a"), info(102, "/a")]);
    vi.mocked(terminalAttach).mockRejectedValueOnce("IPC timeout");
    await adoptUnclaimed("/a", () => true);
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([101]);
    expect(s.tabsFor("/a").map((t) => t.sessionId)).toEqual([102]);
    vi.mocked(terminalAttach).mockClear();
    await adoptUnclaimed("/a", () => true);
    expect(terminalAttach).not.toHaveBeenCalled();
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([101]);
  });

  it("adoptUnclaimed drops a session the backend no longer holds", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(103, "/a")]);
    vi.mocked(terminalAttach).mockRejectedValueOnce("session not found");
    await adoptUnclaimed("/a", () => true);
    expect(s.unclaimed.value).toEqual([]);
    expect(s.tabsFor("/a")).toEqual([]);
  });

  it("attachUnclaimed lists it, active, and takes it off the list", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(104, "/a/sub")]);
    const tab = await attachUnclaimed("/a", 104, { activate: true });
    expect(tab?.sessionId).toBe(104);
    expect(s.activeTabId("/a")).toBe(tab?.id);
    expect(s.unclaimed.value).toEqual([]);
  });

  it("attachUnclaimed puts it back, in id order, and rejects on another failure", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(105, "/a"), info(106, "/a")]);
    vi.mocked(terminalAttach).mockRejectedValueOnce(new Error("boom"));
    await expect(attachUnclaimed("/a", 105)).rejects.toThrow("boom");
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([105, 106]);
    expect(s.tabsFor("/a")).toEqual([]);
  });

  it("attachUnclaimed drops it quietly when the session is gone", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(107, "/a")]);
    vi.mocked(terminalAttach).mockRejectedValueOnce(new Error("session not found"));
    await expect(attachUnclaimed("/a", 107)).resolves.toBeNull();
    expect(s.unclaimed.value).toEqual([]);
  });

  it("attachUnclaimed does nothing for an id no longer unclaimed", async () => {
    await expect(attachUnclaimed("/a", 999)).resolves.toBeNull();
    expect(terminalAttach).not.toHaveBeenCalled();
  });

  it("the test reset forgets the failed attaches", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(110, "/a")]);
    vi.mocked(terminalAttach).mockRejectedValueOnce("IPC timeout");
    await adoptUnclaimed("/a", () => true);
    __resetRestoreForTests();
    vi.mocked(terminalAttach).mockClear();
    await adoptUnclaimed("/a", () => true);
    expect(terminalAttach).toHaveBeenCalledTimes(1);
    expect(s.unclaimed.value).toEqual([]);
  });

  it("a successful attach clears the failed mark", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(111, "/a")]);
    vi.mocked(terminalAttach).mockRejectedValueOnce("IPC timeout");
    await adoptUnclaimed("/a", () => true);
    // Open in task, by hand: this time it attaches.
    await attachUnclaimed("/a", 111);
    // Listed as unclaimed again (a later restore): adopted like any other.
    s.setUnclaimed([info(111, "/a")]);
    vi.mocked(terminalAttach).mockClear();
    await adoptUnclaimed("/a", () => true);
    expect(terminalAttach).toHaveBeenCalledTimes(1);
  });

  it("the put-back does not duplicate a row listed again meanwhile", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(112, "/a")]);
    vi.mocked(terminalAttach).mockImplementationOnce(async () => {
      s.setUnclaimed([info(112, "/a")]);
      throw new Error("boom");
    });
    await expect(attachUnclaimed("/a", 112)).rejects.toThrow("boom");
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([112]);
  });
});
