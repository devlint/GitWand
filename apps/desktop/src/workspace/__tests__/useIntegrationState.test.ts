import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ref, nextTick } from "vue";
import { predictionKey, useIntegrationState, type IntegrationReaders, type IntegrationSnapshot } from "../useIntegrationState";
import { WATCH_DEBOUNCE_MS, type TreeWatcher } from "../../composables/useLazyRepoTree";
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
  const regs: Array<{ kinds: RepoChangeKind[]; handler: () => void }> = [];
  const watcher: TreeWatcher = {
    on(kinds, handler) {
      const reg = { kinds, handler: () => handler({ kinds, paths: [], truncated: false }) };
      regs.push(reg);
      return () => regs.splice(regs.indexOf(reg), 1);
    },
  };
  return {
    watcher,
    emit(kind: RepoChangeKind) {
      for (const r of [...regs]) if (r.kinds.includes(kind)) r.handler();
    },
  };
}

function setup(over: { standing?: () => RefStanding; repoState?: () => RepoOperationState } = {}) {
  const w = fakeWatcher();
  const readers = {
    standing: vi.fn(async () => (over.standing ?? (() => standing()))()),
    repoState: vi.fn(async () => (over.repoState ?? (() => CLEAN))()),
    status: vi.fn(async () => STATUS),
  } satisfies IntegrationReaders;
  const loadChanges = vi.fn(async () => CHANGES);
  const preview = vi.fn(async (_cwd: string, _oid: string) => ({ ok: true as const, files: 0, auto: 0, manual: 0, estimate: 0 }));
  const active = ref(true);
  const suspended = ref(false);
  const state = useIntegrationState(ref("/repo/task"), w.watcher, { active, suspended }, { readers, loadChanges, preview });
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
    ["merge", snap({ repoState: { ...CLEAN, state: "merge" } })],
  ])("is null for %s", (_n, s) => expect(predictionKey(s)).toBeNull());
});
