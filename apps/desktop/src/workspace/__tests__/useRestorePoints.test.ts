/**
 * useRestorePoints (v4 restore points): the backend is injected as fakes
 * (the real git behaviour of list, compare and restore is covered by the
 * backend's own tests).
 */
import { describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import { useRestorePoints } from "../useRestorePoints";
import type { SnapshotCompare, SnapshotMeta } from "../../utils/backend";

const WT = "/repo/wt";

function turn(id: string, ts: number, n: number): SnapshotMeta {
  return {
    id, commit: "c" + id, kind: "agent-turn", label: `turn ${n}`, timestampMs: ts, headSha: "h", headRef: "main", mergeHead: null,
    worktree: { path: WT, branch: "main", name: "wt" },
    session: { key: "k", ptySession: 1, agent: "claude", startedAtMs: 100, turn: n },
  };
}

const PRE: SnapshotMeta = { ...turn("pre", 900, 0), kind: "pre-restore", session: undefined, worktree: undefined };
const PRE2: SnapshotMeta = { ...PRE, id: "pre2" };
const CMP: SnapshotCompare = { files: ["a.ts"], fileCount: 1, commits: [{ sha: "s", subject: "work" }], commitCount: 1, branchChange: null };

function setup(over: { busy?: () => string | null; confirm?: () => Promise<boolean>; restore?: (cwd: string, id: string) => Promise<SnapshotMeta> } = {}) {
  const api = {
    list: vi.fn(async () => [turn("t1", 300, 1), turn("t0", 100, 0)]),
    compare: vi.fn(async () => CMP),
    restore: vi.fn(over.restore ?? (async () => PRE)),
  };
  const confirm = vi.fn(over.confirm ?? (async () => true));
  const rp = useRestorePoints({ cwd: () => WT, busyReason: over.busy ?? (() => null), api, confirm });
  return { rp, api, confirm };
}

describe("useRestorePoints", () => {
  it("lists the worktree's sessions", async () => {
    const { rp } = setup();
    await rp.refresh();
    expect(rp.sessions.value).toHaveLength(1);
    expect(rp.sessions.value[0].points.map((p) => p.id)).toEqual(["t1", "t0"]);
    expect(rp.loading.value).toBe(false);
  });

  it("a failed listing sets the error", async () => {
    const { rp, api } = setup();
    api.list.mockRejectedValueOnce(new Error("boom"));
    await rp.refresh();
    expect(rp.error.value).toContain("boom");
  });

  it("compareOf reads once per id and caches until the next refresh", async () => {
    const { rp, api } = setup();
    await rp.refresh();
    const r = rp.compareOf("t1");
    rp.compareOf("t1");
    await vi.waitFor(() => expect(r.value).toEqual(CMP));
    expect(api.compare).toHaveBeenCalledTimes(1);
    await rp.refresh();
    rp.compareOf("t1");
    expect(api.compare).toHaveBeenCalledTimes(2);
  });

  it("refused when an agent is busy at the click: no confirmation, no restore", async () => {
    const { rp, api, confirm } = setup({ busy: () => "An agent is working" });
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("refused");
    expect(confirm).not.toHaveBeenCalled();
    expect(api.restore).not.toHaveBeenCalled();
    expect(rp.error.value).toBe("An agent is working");
  });

  it("refused when an agent starts working before the confirmation is answered", async () => {
    let busy: string | null = null;
    const { rp, api } = setup({
      busy: () => busy,
      confirm: async () => {
        busy = "An agent is working";
        return true;
      },
    });
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("refused");
    expect(api.restore).not.toHaveBeenCalled();
    expect(rp.error.value).toBe("An agent is working");
  });

  it("cancelled confirmation: no restore", async () => {
    const { rp, api } = setup({ confirm: async () => false });
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("cancelled");
    expect(api.restore).not.toHaveBeenCalled();
    expect(rp.undoTarget.value).toBeNull();
  });

  it("the confirmation says what goes away", async () => {
    const { rp, confirm } = setup();
    await rp.refresh();
    await rp.goBack("t1");
    const o = (confirm.mock.calls[0] as unknown as [{ title: string; message: string }])[0];
    expect(o.title).toContain("turn 1");
    expect(o.message).toContain("a.ts");
    expect(o.message).toContain("work");
  });

  it("success: undoTarget is the pre-restore; undo restores it and clears it", async () => {
    const { rp, api } = setup();
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("restored");
    expect(api.restore).toHaveBeenCalledWith(WT, "t1");
    expect(rp.undoTarget.value?.id).toBe("pre");
    expect(rp.restored.value?.id).toBe("t1");
    expect(api.list).toHaveBeenCalledTimes(2);
    await rp.undo();
    expect(api.restore).toHaveBeenLastCalledWith(WT, "pre");
    expect(rp.undoTarget.value).toBeNull();
    expect(rp.restored.value).toBeNull();
  });

  it("restore throws: failed, error set, undoTarget unchanged", async () => {
    let n = 0;
    const { rp } = setup({
      restore: async () => {
        n++;
        if (n === 2) throw new Error("locked");
        return n === 1 ? PRE : PRE2;
      },
    });
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("restored");
    expect(rp.undoTarget.value?.id).toBe("pre");
    expect(await rp.goBack("t0")).toBe("failed");
    expect(rp.error.value).toContain("locked");
    expect(rp.undoTarget.value?.id).toBe("pre");
  });

  it("undo that fails keeps its target and sets the error", async () => {
    let n = 0;
    const { rp } = setup({
      restore: async () => {
        if (++n === 2) throw new Error("nope");
        return PRE;
      },
    });
    await rp.refresh();
    await rp.goBack("t1");
    await rp.undo();
    expect(rp.error.value).toContain("nope");
    expect(rp.undoTarget.value?.id).toBe("pre");
  });

  it("undo refused while an agent is busy", async () => {
    let busy: string | null = null;
    const { rp, api } = setup({ busy: () => busy });
    await rp.refresh();
    await rp.goBack("t1");
    busy = "An agent is working";
    await rp.undo();
    expect(api.restore).toHaveBeenCalledTimes(1);
    expect(rp.undoTarget.value?.id).toBe("pre");
    expect(rp.error.value).toBe("An agent is working");
  });

  it("a later refresh keeps the done line and the undo; dismissDone closes the line only", async () => {
    const { rp } = setup();
    await rp.refresh();
    await rp.goBack("t1");
    await rp.refresh();
    expect(rp.restored.value?.id).toBe("t1");
    rp.dismissDone();
    expect(rp.restored.value).toBeNull();
    expect(rp.undoTarget.value?.id).toBe("pre");
  });

  it("a focus refresh while the restore's own reload is pending keeps the done line", async () => {
    const { rp, api } = setup();
    await rp.refresh();
    // The post-restore reload waits on this deferred.
    let releaseReload!: (l: SnapshotMeta[]) => void;
    api.list.mockImplementationOnce(() => new Promise<SnapshotMeta[]>((r) => (releaseReload = r)));
    const going = rp.goBack("t1");
    // The reload has started (second listing): the restore is done and the line is set.
    await vi.waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    expect(rp.restored.value?.id).toBe("t1");
    // A focus refresh now, before the reload answers.
    const focus = rp.refresh();
    expect(rp.restored.value?.id).toBe("t1");
    releaseReload([turn("t1", 300, 1), turn("t0", 100, 0)]);
    await going;
    await focus;
    expect(rp.restored.value?.id).toBe("t1");
    expect(rp.undoTarget.value?.id).toBe("pre");
  });

  it("the confirmation reads the compare afresh, not the cached one, and caches it", async () => {
    const { rp, api, confirm } = setup();
    await rp.refresh();
    const cached = rp.compareOf("t1");
    await vi.waitFor(() => expect(cached.value).toEqual(CMP));
    const B: SnapshotCompare = { files: ["b.ts", "c.ts"], fileCount: 2, commits: [{ sha: "s2", subject: "later turn" }], commitCount: 2, branchChange: null };
    api.compare.mockResolvedValue(B);
    await rp.goBack("t1");
    const { message } = (confirm.mock.calls[0] as unknown as [{ message: string }])[0];
    expect(message).toContain("b.ts");
    expect(message).toContain("later turn");
    expect(message).not.toContain("a.ts");
    expect(cached.value).toEqual(B);
  });

  it("a point no longer listed: failed with a reason, nothing asked; the next listing clears it", async () => {
    const { rp, api, confirm } = setup();
    await rp.refresh();
    expect(await rp.goBack("gone")).toBe("failed");
    expect(rp.error.value).toBe("This restore point is no longer there.");
    expect(confirm).not.toHaveBeenCalled();
    expect(api.restore).not.toHaveBeenCalled();
    await rp.refresh();
    expect(rp.error.value).toBeNull();
  });

  it("a failed restore's error survives a listing and goes with dismissError", async () => {
    const { rp } = setup({
      restore: async () => {
        throw new Error("locked");
      },
    });
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("failed");
    await rp.refresh();
    expect(rp.error.value).toContain("locked");
    rp.dismissError();
    expect(rp.error.value).toBeNull();
  });

  it("the refusal's reason leaves once no agent is busy; other errors stay", async () => {
    const busy = ref<string | null>("An agent is working");
    const { rp } = setup({ busy: () => busy.value });
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("refused");
    expect(rp.error.value).toBe("An agent is working");
    busy.value = null;
    await nextTick();
    expect(rp.error.value).toBeNull();
  });

  it("a failed listing is a load error (Retry), cleared by the next listing", async () => {
    const { rp, api } = setup();
    api.list.mockRejectedValueOnce(new Error("boom"));
    await rp.refresh();
    expect(rp.loadFailed.value).toBe(true);
    await rp.refresh();
    expect(rp.loadFailed.value).toBe(false);
    expect(rp.error.value).toBeNull();
  });
});
