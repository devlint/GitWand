/**
 * useRestorePoints (v4 restore points): the backend is injected as fakes
 * (the real git behaviour of list, compare and restore is covered by the
 * backend's own tests).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import { __resetRestoreMemoryForTests, useRestorePoints } from "../useRestorePoints";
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
  // The pre-restores the fake restore returned are listed afterwards, as the backend's are.
  const written: SnapshotMeta[] = [];
  const restoreImpl = over.restore ?? (async () => PRE);
  const api = {
    list: vi.fn(async () => [...written, turn("t1", 300, 1), turn("t0", 100, 0)]),
    compare: vi.fn(async () => CMP),
    compareMany: vi.fn(async (_cwd: string, ids: string[]) => ids.map((id) => ({ id, compare: CMP as SnapshotCompare | null, error: null as string | null }))),
    restore: vi.fn(async (cwd: string, id: string) => {
      const pre = await restoreImpl(cwd, id);
      written.unshift(pre);
      return pre;
    }),
  };
  const confirm = vi.fn(over.confirm ?? (async () => true));
  const rp = useRestorePoints({ cwd: () => WT, busyReason: over.busy ?? (() => null), api, confirm });
  return { rp, api, confirm };
}

beforeEach(() => {
  __resetRestoreMemoryForTests();
});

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

  it("each listing reads the rows' compares in one batch, never one call per row", async () => {
    const { rp, api } = setup();
    await rp.refresh();
    const r = rp.compareOf("t1");
    const r0 = rp.compareOf("t0");
    rp.compareOf("t1");
    await vi.waitFor(() => expect(r.value).toEqual(CMP));
    expect(r0.value).toEqual(CMP);
    expect(api.compareMany).toHaveBeenCalledTimes(1);
    expect(api.compareMany).toHaveBeenCalledWith(WT, ["t1", "t0"]);
    expect(api.compare).not.toHaveBeenCalled();
    await rp.refresh();
    expect(api.compareMany).toHaveBeenCalledTimes(2);
    expect(api.compare).not.toHaveBeenCalled();
  });

  it("a batch entry with an error, or a failed batch, marks those rows failed", async () => {
    const { rp, api } = setup();
    api.compareMany.mockResolvedValueOnce([
      { id: "t1", compare: CMP, error: null },
      { id: "t0", compare: null, error: "snapshot t0 not found" },
    ]);
    await rp.refresh();
    await vi.waitFor(() => expect(rp.compareFailed("t0")).toBe(true));
    expect(rp.compareFailed("t1")).toBe(false);
    expect(rp.compareOf("t1").value).toEqual(CMP);
    api.compareMany.mockRejectedValueOnce(new Error("boom"));
    await rp.refresh();
    await vi.waitFor(() => expect(rp.compareFailed("t1")).toBe(true));
    expect(rp.compareFailed("t0")).toBe(true);
  });

  it("no row, no batch", async () => {
    const { rp, api } = setup();
    api.list.mockResolvedValueOnce([PRE]);
    await rp.refresh();
    expect(api.compareMany).not.toHaveBeenCalled();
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

  it("the undo and the done line survive the pane: a new instance for the worktree has them", async () => {
    const first = setup();
    await first.rp.refresh();
    await first.rp.goBack("t1");
    // The pane unmounted, then shown again: a new composable for the same worktree,
    // spelled with a trailing separator.
    const api2 = { ...first.api };
    const again = useRestorePoints({ cwd: () => WT + "/", busyReason: () => null, api: api2, confirm: async () => true });
    expect(again.undoTarget.value?.id).toBe("pre");
    expect(again.restored.value?.id).toBe("t1");
    // Another worktree has nothing to undo.
    const other = useRestorePoints({ cwd: () => "/repo/other", busyReason: () => null, api: api2, confirm: async () => true });
    expect(other.undoTarget.value).toBeNull();
    // dismissDone is kept too; the undo clears both for the next instance.
    again.dismissDone();
    const third = useRestorePoints({ cwd: () => WT, busyReason: () => null, api: api2, confirm: async () => true });
    expect(third.restored.value).toBeNull();
    expect(third.undoTarget.value?.id).toBe("pre");
    await third.undo();
    const fourth = useRestorePoints({ cwd: () => WT, busyReason: () => null, api: api2, confirm: async () => true });
    expect(fourth.undoTarget.value).toBeNull();
    expect(fourth.restored.value).toBeNull();
  });

  it("a restore that fails halfway offers the pre-restore it wrote as the undo, the error staying", async () => {
    const t0 = Date.now();
    const partial: SnapshotMeta = { ...PRE, id: "partial", label: "before restoring t1", timestampMs: t0 + 5 };
    const older: SnapshotMeta = { ...PRE, id: "older", label: "before restoring t1", timestampMs: t0 - 60_000 };
    const otherPoint: SnapshotMeta = { ...PRE, id: "other", label: "before restoring t0", timestampMs: t0 + 9 };
    let failed = false;
    const { rp, api } = setup({
      restore: async () => {
        failed = true;
        throw new Error("update-index failed");
      },
    });
    api.list.mockImplementation(async () =>
      failed ? [otherPoint, partial, older, turn("t1", 300, 1), turn("t0", 100, 0)] : [turn("t1", 300, 1), turn("t0", 100, 0)],
    );
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("failed");
    expect(rp.error.value).toContain("update-index failed");
    expect(rp.undoTarget.value?.id).toBe("partial");
    expect(rp.restored.value).toBeNull();
    expect(rp.running.value).toBe(false);
    await rp.undo();
    expect(api.restore).toHaveBeenLastCalledWith(WT, "partial");
  });

  it("a remembered undo whose pre-restore is no longer listed is dropped, for every later instance too", async () => {
    const first = setup();
    await first.rp.refresh();
    await first.rp.goBack("t1");
    expect(first.rp.undoTarget.value?.id).toBe("pre");
    // The pre-restore pruned (or the worktree removed with its snapshots).
    first.api.list.mockResolvedValue([turn("t1", 300, 1), turn("t0", 100, 0)]);
    const again = useRestorePoints({ cwd: () => WT, busyReason: () => null, api: first.api, confirm: async () => true });
    expect(again.undoTarget.value?.id).toBe("pre");
    await again.refresh();
    expect(again.undoTarget.value).toBeNull();
    expect(again.restored.value).toBeNull();
    const later = useRestorePoints({ cwd: () => WT, busyReason: () => null, api: first.api, confirm: async () => true });
    expect(later.undoTarget.value).toBeNull();
  });

  it("a still-listed pre-restore keeps the remembered undo", async () => {
    const first = setup();
    await first.rp.refresh();
    await first.rp.goBack("t1");
    first.api.list.mockResolvedValue([PRE, turn("t1", 300, 1), turn("t0", 100, 0)]);
    const again = useRestorePoints({ cwd: () => WT, busyReason: () => null, api: first.api, confirm: async () => true });
    await again.refresh();
    expect(again.undoTarget.value?.id).toBe("pre");
    expect(again.restored.value?.id).toBe("t1");
  });

  it("a failed partial-undo listing leaves a running load to show its listing", async () => {
    const { rp, api } = setup({
      restore: async () => {
        throw new Error("update-index failed");
      },
    });
    await rp.refresh();
    let releaseLoad!: (l: SnapshotMeta[]) => void;
    api.list
      .mockImplementationOnce(() => new Promise<SnapshotMeta[]>((r) => (releaseLoad = r)))
      .mockRejectedValueOnce(new Error("list down"));
    const loading = rp.refresh();
    expect(await rp.goBack("t1")).toBe("failed");
    expect(api.list).toHaveBeenCalledTimes(3);
    releaseLoad([turn("t9", 900, 9), turn("t1", 300, 1), turn("t0", 100, 0)]);
    await loading;
    expect(rp.sessions.value[0].points.map((p) => p.id)).toEqual(["t9", "t1", "t0"]);
    expect(rp.loading.value).toBe(false);
    expect(rp.error.value).toContain("update-index failed");
  });

  it("a successful partial-undo listing supersedes an older running load, and loading ends", async () => {
    const since = Date.now();
    const partial: SnapshotMeta = { ...PRE, id: "partial", label: "before restoring t1", timestampMs: since + 5 };
    const { rp, api } = setup({
      restore: async () => {
        throw new Error("update-index failed");
      },
    });
    await rp.refresh();
    let releaseLoad!: (l: SnapshotMeta[]) => void;
    api.list
      .mockImplementationOnce(() => new Promise<SnapshotMeta[]>((r) => (releaseLoad = r)))
      .mockResolvedValueOnce([partial, turn("t1", 300, 1), turn("t0", 100, 0)]);
    const loading = rp.refresh();
    expect(await rp.goBack("t1")).toBe("failed");
    expect(rp.undoTarget.value?.id).toBe("partial");
    expect(rp.loading.value).toBe(false);
    // The older load's listing (before the pre-restore) does not drop the undo.
    releaseLoad([turn("t1", 300, 1), turn("t0", 100, 0)]);
    await loading;
    expect(rp.undoTarget.value?.id).toBe("partial");
  });

  it("a refresh started after the partial-undo listing began wins over it", async () => {
    const since = Date.now();
    const partial: SnapshotMeta = { ...PRE, id: "partial", label: "before restoring t1", timestampMs: since + 5 };
    const { rp, api } = setup({
      restore: async () => {
        throw new Error("update-index failed");
      },
    });
    await rp.refresh();
    let releasePartial!: (l: SnapshotMeta[]) => void;
    api.list
      .mockImplementationOnce(() => new Promise<SnapshotMeta[]>((r) => (releasePartial = r)))
      .mockResolvedValueOnce([partial, turn("t9", 900, 9), turn("t1", 300, 1), turn("t0", 100, 0)]);
    const going = rp.goBack("t1");
    // The partial-undo listing has begun; a focus refresh starts after it.
    await vi.waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    await rp.refresh();
    expect(rp.sessions.value[0].points.map((p) => p.id)).toEqual(["t9", "t1", "t0"]);
    // The older partial listing answers last: the undo is offered, the newer listing stays.
    releasePartial([partial, turn("t1", 300, 1), turn("t0", 100, 0)]);
    expect(await going).toBe("failed");
    expect(rp.undoTarget.value?.id).toBe("partial");
    expect(rp.sessions.value[0].points.map((p) => p.id)).toEqual(["t9", "t1", "t0"]);
    expect(rp.loading.value).toBe(false);
  });

  it("a restore refused before writing (no pre-restore since the click) offers no undo", async () => {
    const { rp, api } = setup({
      restore: async () => {
        throw new Error("branch main is checked out in another worktree (/repo/main)");
      },
    });
    // An older pre-restore of the same point, from an earlier restore: not this one.
    api.list.mockResolvedValue([{ ...PRE, label: "before restoring t1", timestampMs: 1 }, turn("t1", 300, 1), turn("t0", 100, 0)]);
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("failed");
    expect(rp.error.value).toContain("checked out in another worktree");
    expect(rp.undoTarget.value).toBeNull();
  });

  it("a failure before the restore call (the confirmation throws) lists nothing again", async () => {
    const { rp, api } = setup({
      confirm: async () => {
        throw new Error("dialog gone");
      },
    });
    await rp.refresh();
    expect(await rp.goBack("t1")).toBe("failed");
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(rp.undoTarget.value).toBeNull();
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
