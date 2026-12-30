import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ref, nextTick, shallowRef } from "vue";
import { useGatedWatcher } from "../useGatedWatcher";
import { FAILED_RETRY_MS, predictionKey, readIntegration, useIntegrationState, type IntegrationReaders, type IntegrationSnapshot } from "../useIntegrationState";
import { WATCH_DEBOUNCE_MS, type TreeWatcher } from "../../composables/useLazyRepoTree";
import type { AskMeeting, Meeting } from "../taskMeeting";
import type { RepoChangeKind } from "../../composables/useRepoWatcher";
import type { GitStatus, RepoOperationState } from "../../utils/backend";
import type { RefStanding } from "../../utils/backend-integration";
import type { TaskChanges } from "../../utils/backend-task-changes";

const CLEAN: RepoOperationState = { state: "clean", hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 };
const STATUS: GitStatus = {
  branch: "task", remote: null, remoteBranchExists: false, ahead: 0, behind: 0, mainCommitCount: 0,
  pushRemote: null, aheadPush: 0, staged: [], unstaged: [], untracked: [], conflicted: [],
};
const CHANGES: TaskChanges = {
  target: { ref: "origin/main", source: "default-branch" },
  mergeBase: null, diffBase: null, files: [], truncated: false, uncommittedOnly: false, reason: null,
};

function standing(over: Partial<RefStanding> = {}): RefStanding {
  return { oid: "B1", headOid: "H1", ahead: 0, behind: 2, localBranch: false, upstream: null, remote: "origin", ...over };
}

function fakeWatcher() {
  const restarting = ref(false);
  const regs: Array<{ kinds: RepoChangeKind[]; handler: () => void }> = [];
  const watcher: TreeWatcher = {
    restarting,
    on(kinds, handler) {
      const reg = { kinds, handler: () => handler({ kinds, paths: [], truncated: false }) };
      regs.push(reg);
      return () => regs.splice(regs.indexOf(reg), 1);
    },
  };
  return {
    watcher,
    restarting,
    emit(kind: RepoChangeKind) {
      for (const r of [...regs]) if (r.kinds.includes(kind)) r.handler();
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(
  over: {
    standing?: () => RefStanding;
    repoState?: () => RepoOperationState;
    status?: () => Promise<GitStatus>;
    changes?: () => Promise<TaskChanges>;
    now?: () => number;
    ask?: AskMeeting;
    /** Hand the state the always-open pass-through IntegrationMode puts in front of the watcher. */
    passThrough?: boolean;
  } = {},
) {
  const w = fakeWatcher();
  const readers = {
    standing: vi.fn(async () => (over.standing ?? (() => standing()))()),
    repoState: vi.fn(async () => (over.repoState ?? (() => CLEAN))()),
    status: vi.fn(over.status ?? (async () => STATUS)),
  } satisfies IntegrationReaders;
  const loadChanges = vi.fn(over.changes ?? (async () => CHANGES));
  const preview = vi.fn(async (_cwd: string, _oid: string) => ({ ok: true as const, files: 0, auto: 0, manual: 0, estimate: 0 }));
  const active = ref(true);
  const suspended = ref(false);
  const watcher = over.passThrough ? useGatedWatcher(shallowRef(w.watcher), ref(true)) : w.watcher;
  const state = useIntegrationState(ref("/repo/task"), watcher, { active, suspended }, { readers, loadChanges, preview, now: over.now, ask: over.ask });
  return { w, readers, loadChanges, preview, active, suspended, state };
}

async function settle(ms = WATCH_DEBOUNCE_MS + 10) {
  await vi.advanceTimersByTimeAsync(ms);
  await nextTick();
}

describe("useIntegrationState", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a new ref oid recomputes the prediction", async () => {
    let oid = "A";
    const t = setup({ standing: () => standing({ oid }) });
    await settle();
    expect(t.preview).toHaveBeenCalledTimes(1);
    expect(t.preview).toHaveBeenLastCalledWith("/repo/task", "A");
    expect(t.state.prediction.value).toEqual({ kind: "clean" });

    await t.state.refresh(); // same key: no new preview
    expect(t.preview).toHaveBeenCalledTimes(1);

    oid = "B";
    await t.state.refresh();
    await settle();
    expect(t.preview).toHaveBeenCalledTimes(2);
    expect(t.preview).toHaveBeenLastCalledWith("/repo/task", "B");
  });

  it("reads conflicts from the preview", async () => {
    const t = setup();
    t.preview.mockResolvedValue({ ok: true, files: 3, auto: 2, manual: 1, estimate: 5 });
    await settle();
    await t.state.refresh();
    await settle();
    expect(t.state.prediction.value).toEqual({ kind: "conflicts", files: 3, auto: 2, manual: 1, estimate: 5 });
  });

  it("with the workspace's predictions, asks them for the pair and says what they say", async () => {
    const file = { path: "a", kind: "text" as const, passages: 3, toDecide: 1 };
    const answers: Meeting[] = [
      { kind: "conflicts", files: [file, { ...file, path: "b", toDecide: 0 }], toDecide: 1, autoScores: [100, 90, 40] },
      { kind: "unavailable", why: "merge-driver" },
      { kind: "unavailable", why: "git-too-old" },
    ];
    const ask = vi.fn(async (_path: string, _pair: { ref: string; ours: string; theirs: string }) => answers.shift()!);
    let oid = "A";
    const t = setup({ ask, standing: () => standing({ oid }) });
    await settle();
    const { headOid } = standing();
    expect(ask).toHaveBeenLastCalledWith("/repo/task", { ref: t.state.snapshot.value!.plan!.ref, ours: headOid, theirs: "A" });
    expect(t.state.prediction.value).toMatchObject({ kind: "conflicts", files: 2, auto: 1, manual: 1, estimate: 3, list: [file, { path: "b" }] });
    oid = "B";
    await t.state.refresh();
    await settle();
    expect(t.state.prediction.value).toEqual({ kind: "merge-driver" });
    expect(t.preview).not.toHaveBeenCalled();
    // A git that cannot simulate a merge in memory: the old preview answers.
    oid = "C";
    await t.state.refresh();
    await settle();
    expect(t.preview).toHaveBeenCalledWith("/repo/task", "C");
    expect(t.state.prediction.value).toEqual({ kind: "clean" });
  });

  it("no prediction while merging or up to date", async () => {
    const merging = setup({ repoState: () => ({ ...CLEAN, state: "merge", hasConflict: true }) });
    await settle();
    expect(merging.preview).not.toHaveBeenCalled();
    expect(merging.state.prediction.value).toBeNull();

    const upToDate = setup({ standing: () => standing({ behind: 0 }) });
    await settle();
    expect(upToDate.preview).not.toHaveBeenCalled();
    expect(upToDate.state.prediction.value).toEqual({ kind: "up-to-date" });
  });

  it("prediction failure is a failed entry, not an error of the state", async () => {
    const t = setup();
    t.preview.mockRejectedValue(new Error("boom"));
    await settle();
    await t.state.refresh();
    await settle();
    expect(t.state.prediction.value).toEqual({ kind: "failed", message: "boom" });
    expect(t.state.error.value).toBeNull();
    expect(t.state.snapshot.value).not.toBeNull();
  });

  it("no prediction when the task is its own target", async () => {
    const t = setup({ changes: async () => ({ ...CHANGES, target: { ref: "task", source: "default-branch" } }) });
    await settle();
    expect(t.state.snapshot.value?.ownTarget).toBe(true);
    expect(t.preview).not.toHaveBeenCalled();
    expect(t.state.prediction.value).toBeNull();
  });

  it("a failed prediction is retried on the same key at most once per 60 s, without flipping to pending", async () => {
    let clock = 1_000;
    const t = setup({ now: () => clock });
    t.preview.mockRejectedValue(new Error("boom"));
    await settle();
    expect(t.preview).toHaveBeenCalledTimes(1);
    expect(t.state.prediction.value?.kind).toBe("failed");

    clock += FAILED_RETRY_MS - 1;
    await t.state.refresh();
    expect(t.preview).toHaveBeenCalledTimes(1);

    clock += 1;
    const d = deferred<{ ok: true; files: number; auto: number; manual: number; estimate: number }>();
    t.preview.mockReturnValue(d.promise);
    await t.state.refresh();
    expect(t.preview).toHaveBeenCalledTimes(2);
    expect(t.state.prediction.value?.kind).toBe("failed"); // not pending while retrying
    await t.state.refresh(); // the retry is in flight: no third preview
    expect(t.preview).toHaveBeenCalledTimes(2);
    d.resolve({ ok: true, files: 0, auto: 0, manual: 0, estimate: 0 });
    await settle();
    expect(t.state.prediction.value).toEqual({ kind: "clean" });
  });

  it("two up-to-date snapshots share one prediction object", async () => {
    const t = setup({ standing: () => standing({ behind: 0 }) });
    await settle();
    const first = t.state.prediction.value;
    expect(first).toEqual({ kind: "up-to-date" });
    t.w.emit("index");
    await settle();
    expect(t.state.prediction.value).toBe(first);
  });

  it("a preview resolved after the key changed is dropped", async () => {
    let oid = "A";
    const t = setup({ standing: () => standing({ oid }) });
    const a = deferred<{ ok: true; files: number; auto: number; manual: number; estimate: number }>();
    t.preview.mockReturnValueOnce(a.promise);
    await settle();
    expect(t.preview).toHaveBeenLastCalledWith("/repo/task", "A");
    oid = "B";
    t.preview.mockResolvedValueOnce({ ok: true, files: 2, auto: 1, manual: 1, estimate: 1 });
    await t.state.refresh();
    await settle();
    expect(t.state.prediction.value).toMatchObject({ kind: "conflicts", files: 2 });
    a.resolve({ ok: true, files: 0, auto: 0, manual: 0, estimate: 0 });
    await settle();
    expect(t.state.prediction.value).toMatchObject({ kind: "conflicts", files: 2 });
  });

  it("a read in flight when an update starts does not overwrite the snapshot", async () => {
    const t = setup();
    await settle();
    const before = t.state.snapshot.value;
    const d = deferred<GitStatus>();
    t.readers.status.mockReturnValueOnce(d.promise);
    t.w.emit("index");
    await settle();
    t.suspended.value = true;
    await nextTick();
    d.resolve({ ...STATUS, branch: "mid-update" });
    await settle();
    expect(t.state.snapshot.value).toBe(before);
  });

  it("suspended then resumed before the target loaded reads once the target is there", async () => {
    const d = deferred<TaskChanges>();
    const t = setup({ changes: () => d.promise });
    t.suspended.value = true;
    await nextTick();
    t.suspended.value = false;
    await settle();
    expect(t.state.snapshot.value).toBeNull();
    expect(t.readers.status).not.toHaveBeenCalled();
    d.resolve(CHANGES);
    await settle();
    expect(t.state.snapshot.value?.target).toEqual(CHANGES.target);
  });

  it("suspended skips the load, then one refresh", async () => {
    const t = setup();
    await settle();
    const before = t.readers.status.mock.calls.length;
    t.suspended.value = true;
    await nextTick();
    t.w.emit("index");
    await settle();
    expect(t.readers.status.mock.calls.length).toBe(before);
    expect(t.state.snapshot.value).not.toBeNull();
    t.suspended.value = false;
    await settle();
    expect(t.readers.status.mock.calls.length).toBe(before + 1);
  });

  it("index event refreshes the state, not the target", async () => {
    const t = setup();
    await settle();
    const changes = t.loadChanges.mock.calls.length;
    const reads = t.readers.status.mock.calls.length;
    t.w.emit("index");
    await settle();
    expect(t.readers.status.mock.calls.length).toBe(reads + 1);
    expect(t.loadChanges.mock.calls.length).toBe(changes);
    t.w.emit("refs");
    await settle();
    expect(t.loadChanges.mock.calls.length).toBe(changes + 1);
  });

  it("refreshSnapshot reads the snapshot again, never the target's changed files", async () => {
    const t = setup();
    await settle();
    const changes = t.loadChanges.mock.calls.length;
    const reads = t.readers.status.mock.calls.length;
    await t.state.refreshSnapshot();
    expect(t.readers.status.mock.calls.length).toBe(reads + 1);
    expect(t.loadChanges.mock.calls.length).toBe(changes);
    await t.state.refresh();
    expect(t.loadChanges.mock.calls.length).toBe(changes + 1);
  });

  it("hidden mode ignores the watcher and catches up on show", async () => {
    const t = setup();
    await settle();
    t.active.value = false;
    await nextTick();
    const reads = t.readers.status.mock.calls.length;
    const changes = t.loadChanges.mock.calls.length;
    t.w.emit("refs");
    t.w.emit("index");
    await settle();
    expect(t.readers.status.mock.calls.length).toBe(reads);
    expect(t.loadChanges.mock.calls.length).toBe(changes);
    t.active.value = true;
    await settle();
    expect(t.readers.status.mock.calls.length).toBeGreaterThan(reads);
    expect(t.loadChanges.mock.calls.length).toBeGreaterThan(changes);
  });

  it.each([false, true])("showing again while the watch restarts reads once (pass-through %s)", async (passThrough) => {
    const t = setup({ passThrough });
    await settle();
    const round = t.readers.standing.mock.calls.length; // standings of one snapshot
    t.active.value = false;
    await nextTick();
    t.w.restarting.value = true;
    const before = {
      changes: t.loadChanges.mock.calls.length,
      status: t.readers.status.mock.calls.length,
      repoState: t.readers.repoState.mock.calls.length,
      standing: t.readers.standing.mock.calls.length,
    };
    t.active.value = true;
    await settle();
    expect(t.loadChanges.mock.calls.length).toBe(before.changes);
    expect(t.readers.status.mock.calls.length).toBe(before.status);
    expect(t.readers.repoState.mock.calls.length).toBe(before.repoState);
    expect(t.readers.standing.mock.calls.length).toBe(before.standing);
    t.w.restarting.value = false;
    t.state.catchUp();
    await settle();
    expect(t.loadChanges.mock.calls.length).toBe(before.changes + 1);
    expect(t.readers.status.mock.calls.length).toBe(before.status + 1);
    expect(t.readers.repoState.mock.calls.length).toBe(before.repoState + 1);
    expect(t.readers.standing.mock.calls.length).toBe(before.standing + round);
  });
});

describe("predictionKey", () => {
  const snap = (over: Partial<IntegrationSnapshot> = {}): IntegrationSnapshot => ({
    target: CHANGES.target, plan: { ref: "origin/main", fetchRemote: "origin" }, standing: standing(),
    ownTarget: false, repoState: CLEAN, status: STATUS, ...over,
  });
  it("joins HEAD and ref oids when clean, behind and born", () => {
    expect(predictionKey(snap())).toBe("H1\nB1");
  });
  it.each([
    ["unborn HEAD", snap({ standing: standing({ headOid: null }) })],
    ["up to date", snap({ standing: standing({ behind: 0 }) })],
    ["no standing", snap({ standing: null })],
    ["own target", snap({ ownTarget: true })],
    ["merge", snap({ repoState: { ...CLEAN, state: "merge" } })],
  ])("is null for %s", (_n, s) => expect(predictionKey(s)).toBeNull());
});

describe("readIntegration ordering", () => {
  const target = { ref: "main", source: "default-branch" } as const;
  function gated(over: Record<string, RefStanding> = {}) {
    const log: string[] = [];
    const pending = new Map<string, ReturnType<typeof deferred<RefStanding>>>();
    const readers: IntegrationReaders = {
      standing: vi.fn((_cwd: string, ref: string) => {
        log.push(ref);
        const d = deferred<RefStanding>();
        pending.set(ref, d);
        if (over[ref]) d.resolve(over[ref]);
        return d.promise;
      }),
      repoState: async () => CLEAN,
      status: async () => ({ ...STATUS, branch: "feature" }),
    };
    return { log, pending, readers };
  }

  it("the branch's standing starts with the target's", async () => {
    const { log, pending, readers } = gated();
    const p = readIntegration("/repo", target, readers);
    await vi.waitFor(() => expect(log).toContain("main"));
    await Promise.resolve();
    expect(log).toEqual(["main", "feature"]);
    pending.get("main")!.resolve(standing({ oid: "M1" }));
    pending.get("feature")!.resolve(standing({ upstream: "origin/feature" }));
    const s = await p;
    expect(s.standing?.oid).toBe("M1");
    expect(s.ownTarget).toBe(false);
    expect(s.target).toEqual(target);
  });

  describe.each([
    ["rejects", (): Promise<RefStanding> => Promise.reject(new Error("unborn"))],
    ["throws synchronously", (): Promise<RefStanding> => { throw new Error("unborn"); }],
  ])("a branch read that %s", (_n, fail) => {
    const own = { ref: "origin/feature", source: "default-branch" } as const;
    const mk = (branchRead: () => Promise<RefStanding>): IntegrationReaders => ({
      standing: (_cwd, ref) => (ref === "feature" ? branchRead() : Promise.resolve(standing({ oid: "M1" }))),
      repoState: async () => CLEAN,
      status: async () => ({ ...STATUS, branch: "feature" }),
    });
    it("resolves with the upstream taken as null", async () => {
      // With a readable upstream the target is the task's own; without one it is not.
      expect((await readIntegration("/repo", own, mk(async () => standing({ upstream: "origin/feature" })))).ownTarget).toBe(true);
      const s = await readIntegration("/repo", own, mk(fail));
      expect(s.ownTarget).toBe(false);
      expect(s.standing?.oid).toBe("M1");
    });
  });
});
