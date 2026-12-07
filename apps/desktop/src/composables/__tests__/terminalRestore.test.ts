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

import { planRestore } from "../terminalRestore";
import type { TabRecord, SavedTab } from "../../utils/terminalTabRecord";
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
