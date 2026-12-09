// @vitest-environment jsdom
//
// `useGitRepo` reaches `../../utils/backend`, which reads `window` at import
// time (apps/desktop/src/CLAUDE.md § Tests Vitest).
/**
 * The Git Tree pane's repository instance (v4, slice 13): one `useGitRepo`
 * on the shown task's worktree, opened without a fetch, on "current branch",
 * ignoring the classic monorepo scope; re-pointed per task, disposed when no
 * pane shows. See docs/superpowers/specs/2026-12-08-v4-git-tree-pane-design.md.
 *
 * The IPC wrapper module is mocked, as in useGitRepo-pane-options.test.ts:
 * these tests are about which calls the instance makes and which answers it
 * keeps, not what git answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, watch } from "vue";

vi.mock("../../utils/backend");
vi.mock("../../utils/networkGuard", () => ({
  requireOnline: vi.fn(async () => true),
}));

import { useTreePaneRepo } from "../useTreePaneRepo";
import { useWorkspaceScope } from "../../composables/useWorkspaceScope";
import {
  getGitBranches,
  getGitLog,
  getGitRefsFingerprint,
  getGitRevCount,
  getGitStatus,
  gitFetch,
  gitStashList,
  gitWorktreeList,
  getGitShow,
} from "../../utils/backend";

const A = "/repos/alpha";
const B = "/repos/beta";

function statusOf(branch: string) {
  return { staged: [], unstaged: [], untracked: [], conflicted: [], branch, remote: "origin", ahead: 0, behind: 0 } as any;
}

function entries(prefix: string, n: number) {
  return Array.from({ length: n }, (_, i) => ({
    hash: `${prefix}${i}`,
    hashFull: `${prefix}${i}`.padEnd(40, "0"),
    refs: "",
    subject: `${prefix} ${i}`,
  })) as any;
}

/** Let the background work started by openRepo / watchers settle. */
async function settle() {
  for (let i = 0; i < 10; i++) {
    await nextTick();
    await Promise.resolve();
  }
}

let panes: ReturnType<typeof useTreePaneRepo>[] = [];
function makePane() {
  const p = useTreePaneRepo();
  panes.push(p);
  return p;
}

beforeEach(() => {
  vi.mocked(getGitStatus).mockReset().mockImplementation(async (cwd: string) => statusOf(cwd === B ? "feat" : "main"));
  vi.mocked(getGitLog).mockReset().mockImplementation(async (cwd: string) => entries(cwd === B ? "b" : "a", 3));
  vi.mocked(getGitRevCount).mockReset().mockResolvedValue(0);
  vi.mocked(getGitRefsFingerprint).mockReset().mockResolvedValue("fp");
  vi.mocked(getGitBranches).mockReset().mockResolvedValue([] as any);
  vi.mocked(gitStashList).mockReset().mockResolvedValue([] as any);
  vi.mocked(gitFetch).mockReset().mockResolvedValue(undefined as any);
  vi.mocked(gitWorktreeList).mockReset().mockResolvedValue([] as any);
  localStorage.clear();
});

afterEach(async () => {
  for (const p of panes) await p.show(null);
  panes = [];
  await useWorkspaceScope().clearScope();
  localStorage.clear();
});

describe("useTreePaneRepo", () => {
  it("show opens without fetch, filter current, scope ignored", async () => {
    await useWorkspaceScope().setScope("pkg/a");
    const pane = makePane();
    expect(pane.repo.value).toBeNull();

    await pane.show(A);
    await settle();

    const repo = pane.repo.value!;
    expect(repo).not.toBeNull();
    expect(repo.folderPath.value).toBe(A);
    expect(gitFetch).not.toHaveBeenCalled();
    expect(repo.logBranchFilter.value).toBe("current");
    expect(repo.activeScope.value).toBeNull();
    // Current branch only, no pathspec.
    expect(getGitLog).toHaveBeenCalled();
    for (const call of vi.mocked(getGitLog).mock.calls) {
      expect(call[2]).toBe(false);
      expect(call[5]).toBe("main");
      expect(call[6]).toBeUndefined();
    }
    for (const call of vi.mocked(getGitStatus).mock.calls) expect(call[1]).toBeUndefined();
    expect(repo.log.value.map((e) => e.hash)).toEqual(["a0", "a1", "a2"]);
    expect(getGitBranches).toHaveBeenCalledWith(A, expect.anything());
    expect(gitStashList).toHaveBeenCalledWith(A);
  });

  it("show(B) after show(A) re-points: B's log shown, A's late log answer dropped", async () => {
    let answerA: (v: any) => void = () => {};
    vi.mocked(getGitLog).mockImplementation((cwd: string) =>
      cwd === A ? new Promise((r) => { answerA = r; }) : Promise.resolve(entries("b", 2)),
    );
    const pane = makePane();
    const shownA = pane.show(A);
    await settle(); // A's status is in, its log is pending
    const instanceA = pane.repo.value!;

    await pane.show(B);
    await settle();
    answerA(entries("a", 5));
    await shownA;
    await settle();

    const repo = pane.repo.value!;
    expect(repo).not.toBe(instanceA);
    expect(repo.folderPath.value).toBe(B);
    expect(repo.log.value.map((e) => e.hash)).toEqual(["b0", "b1"]);
    // The replaced instance did not take its late answer either.
    expect(instanceA.log.value).toEqual([]);
    expect(gitFetch).not.toHaveBeenCalled();
  });

  it("show of the path already shown keeps the instance", async () => {
    const pane = makePane();
    await pane.show(A);
    const first = pane.repo.value;
    await pane.show(A);
    expect(pane.repo.value).toBe(first);
  });

  it("show(null) disposes the instance", async () => {
    const pane = makePane();
    await pane.show(A);
    await settle();
    const instance = pane.repo.value!;

    await pane.show(null);
    await settle();
    expect(pane.repo.value).toBeNull();

    // Its effect scope is stopped: the folder watcher that clears the log on a
    // repository switch no longer runs.
    instance.log.value = entries("x", 1);
    instance.folderPath.value = "/elsewhere";
    await settle();
    expect(instance.log.value.map((e) => e.hash)).toEqual(["x0"]);
  });

  it("refresh never fetches, and reloads status, log, branches and stashes", async () => {
    const pane = makePane();
    await pane.show(A);
    await settle();
    vi.mocked(getGitStatus).mockClear();
    vi.mocked(getGitBranches).mockClear();
    vi.mocked(gitStashList).mockClear();
    vi.mocked(getGitLog).mockClear();
    vi.mocked(getGitRefsFingerprint).mockResolvedValue("fp-moved");

    await pane.refresh();
    await settle();

    expect(gitFetch).not.toHaveBeenCalled();
    expect(getGitStatus).toHaveBeenCalledWith(A, undefined);
    expect(getGitLog).toHaveBeenCalled();
    expect(getGitBranches).toHaveBeenCalled();
    expect(gitStashList).toHaveBeenCalled();
  });

  it("refresh with the refs fingerprint unchanged reloads neither branches nor stashes; moved, both", async () => {
    const pane = makePane();
    await pane.show(A);
    await settle();
    vi.mocked(getGitBranches).mockClear();
    vi.mocked(gitStashList).mockClear();
    vi.mocked(getGitStatus).mockClear();

    await pane.refresh();
    await settle();
    expect(getGitStatus).toHaveBeenCalledWith(A, undefined);
    expect(getGitBranches).not.toHaveBeenCalled();
    expect(gitStashList).not.toHaveBeenCalled();

    // A stash pushed, a branch moved: the fingerprint covers both.
    vi.mocked(getGitRefsFingerprint).mockResolvedValue("fp-moved");
    await pane.refresh();
    await settle();
    expect(getGitBranches).toHaveBeenCalledTimes(1);
    expect(gitStashList).toHaveBeenCalledTimes(1);

    // Nothing moved since that reload.
    await pane.refresh();
    await settle();
    expect(getGitBranches).toHaveBeenCalledTimes(1);
    expect(gitStashList).toHaveBeenCalledTimes(1);
  });

  it("refresh reloads branches and stashes when the fingerprint cannot be read", async () => {
    const pane = makePane();
    await pane.show(A);
    await settle();
    vi.mocked(getGitBranches).mockClear();
    vi.mocked(gitStashList).mockClear();
    vi.mocked(getGitRefsFingerprint).mockRejectedValue(new Error("locked"));

    await pane.refresh();
    await settle();
    expect(getGitBranches).toHaveBeenCalledTimes(1);
    expect(gitStashList).toHaveBeenCalledTimes(1);
  });

  it("refresh keeps the loaded depth", async () => {
    vi.mocked(getGitLog).mockImplementation(async (_cwd: string, count?: number, _all?: boolean, _a?: string, skip?: number) =>
      entries(skip ? "p" : "a", skip ? 50 : (count ?? 0)),
    );
    const pane = makePane();
    await pane.show(A);
    await settle();
    const repo = pane.repo.value!;
    expect(repo.log.value).toHaveLength(100);
    await repo.loadMoreLog();
    expect(repo.log.value).toHaveLength(150);
    vi.mocked(getGitLog).mockClear();
    vi.mocked(getGitRefsFingerprint).mockResolvedValue("fp-moved");

    await pane.refresh();
    await settle();

    expect(getGitLog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(getGitLog).mock.calls[0][1]).toBe(150);
  });

  it("the first refresh after show, with no ref moved, reloads status but not the log", async () => {
    const pane = makePane();
    await pane.show(A);
    await settle();
    vi.mocked(getGitLog).mockClear();
    vi.mocked(getGitStatus).mockClear();

    await pane.refresh();
    await settle();

    expect(getGitStatus).toHaveBeenCalledWith(A, undefined);
    expect(getGitLog).not.toHaveBeenCalled();
  });

  it("show of the path already loading returns the load in flight", async () => {
    let answer: (v: any) => void = () => {};
    vi.mocked(getGitLog).mockImplementation(() => new Promise((r) => { answer = r; }));
    const pane = makePane();
    const first = pane.show(A);
    await settle();
    const instance = pane.repo.value;
    let secondDone = false;
    const second = pane.show(A).then(() => { secondDone = true; });
    await settle();
    expect(secondDone).toBe(false);
    expect(pane.repo.value).toBe(instance);

    answer(entries("a", 2));
    await Promise.all([first, second]);
    expect(secondDone).toBe(true);
    expect(pane.repo.value!.log.value.map((e) => e.hash)).toEqual(["a0", "a1"]);
  });

  it("show of the same path retries after a failed open", async () => {
    vi.mocked(getGitStatus).mockRejectedValueOnce(new Error("not a git repository"));
    const pane = makePane();
    await pane.show(A);
    await settle();
    const failed = pane.repo.value!;
    expect(pane.openError.value).toContain("not a git repository");
    // A failed open loads nothing more.
    expect(getGitLog).not.toHaveBeenCalled();
    expect(getGitBranches).not.toHaveBeenCalled();
    expect(gitStashList).not.toHaveBeenCalled();

    await pane.show(A);
    await settle();
    const retried = pane.repo.value!;
    expect(retried).not.toBe(failed);
    expect(pane.openError.value).toBeNull();
    expect(retried.status.value?.branch).toBe("main");
    expect(getGitLog).toHaveBeenCalled();
  });

  it("refresh retries a failed open: once the worktree reads, the open error clears", async () => {
    vi.mocked(getGitStatus).mockRejectedValueOnce(new Error("not a git repository"));
    const pane = makePane();
    await pane.show(A);
    await settle();
    const failed = pane.repo.value!;
    expect(pane.openError.value).toContain("not a git repository");

    await pane.refresh();
    await settle();
    expect(pane.openError.value).toBeNull();
    expect(pane.repo.value).not.toBe(failed);
    expect(pane.repo.value!.folderPath.value).toBe(A);
    expect(pane.repo.value!.log.value.map((e) => e.hash)).toEqual(["a0", "a1", "a2"]);
    expect(gitFetch).not.toHaveBeenCalled();
  });

  it("a retry that fails again keeps the open error set, never passing through null", async () => {
    vi.mocked(getGitStatus).mockRejectedValue(new Error("not a git repository"));
    const pane = makePane();
    await pane.show(A);
    await settle();
    const seen: (string | null)[] = [];
    const stop = watch(pane.openError, (v) => seen.push(v), { flush: "sync" });

    await pane.refresh();
    await settle();
    await pane.refresh();
    await settle();
    stop();

    expect(pane.openError.value).toContain("not a git repository");
    expect(seen).not.toContain(null);
  });

  it("a refresh during the open returns the load in flight", async () => {
    let answer: (v: any) => void = () => {};
    vi.mocked(getGitLog).mockImplementation(() => new Promise((r) => { answer = r; }));
    const pane = makePane();
    const shown = pane.show(A);
    await settle();
    vi.mocked(getGitRefsFingerprint).mockClear();
    vi.mocked(getGitStatus).mockClear();
    let refreshed = false;
    const refreshing = pane.refresh().then(() => { refreshed = true; });
    await settle();
    expect(refreshed).toBe(false);
    expect(getGitStatus).not.toHaveBeenCalled();
    expect(getGitRefsFingerprint).not.toHaveBeenCalled();

    answer(entries("a", 2));
    await Promise.all([shown, refreshing]);
    expect(refreshed).toBe(true);
  });

  it("refreshes absorbed during the open run once after it succeeds", async () => {
    let answer: (v: any) => void = () => {};
    vi.mocked(getGitLog).mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const pane = makePane();
    const shown = pane.show(A);
    await settle();
    vi.mocked(getGitRefsFingerprint).mockClear().mockResolvedValue("fp-moved");
    vi.mocked(getGitStatus).mockClear();
    vi.mocked(getGitLog).mockClear();

    const r1 = pane.refresh();
    const r2 = pane.refresh();
    await settle();
    expect(getGitRefsFingerprint).not.toHaveBeenCalled();

    answer(entries("a", 2));
    await Promise.all([shown, r1, r2]);
    await settle();
    // One follow-up: one status, one log reload (the refs moved), and two
    // fingerprint reads (the log's, and the pane's own for branches and stashes).
    expect(getGitRefsFingerprint).toHaveBeenCalledTimes(2);
    expect(getGitStatus).toHaveBeenCalledTimes(1);
    expect(getGitLog).toHaveBeenCalledTimes(1);
  });

  it("no follow-up refresh when the open failed", async () => {
    let fail: (e: Error) => void = () => {};
    vi.mocked(getGitStatus).mockImplementationOnce(() => new Promise((_, rej) => { fail = rej; }));
    const pane = makePane();
    const shown = pane.show(A);
    await settle();
    const refreshed = pane.refresh();
    fail(new Error("not a git repository"));
    await Promise.all([shown, refreshed]);
    await settle();
    expect(pane.openError.value).toContain("not a git repository");
    expect(getGitRefsFingerprint).not.toHaveBeenCalled();
    expect(getGitLog).not.toHaveBeenCalled();
    expect(getGitStatus).toHaveBeenCalledTimes(1);
  });

  it("no follow-up refresh on an instance replaced meanwhile", async () => {
    let answerA: (v: any) => void = () => {};
    vi.mocked(getGitLog).mockImplementation((cwd: string) =>
      cwd === A ? new Promise((r) => { answerA = r; }) : Promise.resolve(entries("b", 2)),
    );
    const pane = makePane();
    const shownA = pane.show(A);
    await settle();
    const refreshed = pane.refresh();
    await pane.show(B);
    await settle();
    vi.mocked(getGitStatus).mockClear();
    vi.mocked(getGitRefsFingerprint).mockClear();

    answerA(entries("a", 5));
    await Promise.all([shownA, refreshed]);
    await settle();
    expect(getGitStatus).not.toHaveBeenCalled();
    expect(getGitRefsFingerprint).not.toHaveBeenCalled();
    expect(pane.repo.value!.folderPath.value).toBe(B);
  });

  it("an error after a good open (a failed git show) is not an open failure: show of the same path keeps the instance", async () => {
    vi.mocked(getGitShow).mockReset().mockRejectedValue(new Error("bad object"));
    const pane = makePane();
    await pane.show(A);
    await settle();
    const instance = pane.repo.value!;
    await instance.selectCommit("c1");
    expect(instance.error.value).toContain("git show");
    expect(pane.openError.value).toBeNull();

    await pane.show(A);
    expect(pane.repo.value).toBe(instance);
  });

  it("a failed git show is the selected commit's commitError; a later success, another commit or leaving it clears it", async () => {
    const pane = makePane();
    await pane.show(A);
    await settle();
    const repo = pane.repo.value!;
    vi.mocked(getGitShow).mockReset().mockRejectedValueOnce(new Error("bad object"));
    await repo.selectCommit("c1");
    expect(repo.commitError.value).toEqual({ hash: "c1", message: "git show: bad object" });
    expect(pane.openError.value).toBeNull();

    // The same commit read again, successfully.
    vi.mocked(getGitShow).mockResolvedValueOnce([{ path: "a.ts", hunks: [] }] as any);
    await repo.selectCommit("c1");
    expect(repo.commitError.value).toBeNull();

    // Failed again, then left.
    vi.mocked(getGitShow).mockRejectedValueOnce(new Error("bad object"));
    await repo.selectCommit("c1");
    expect(repo.commitError.value).not.toBeNull();
    repo.clearSelectedCommit();
    expect(repo.commitError.value).toBeNull();

    // A late failure of a commit already left is not the shown one's.
    let fail: (e: Error) => void = () => {};
    vi.mocked(getGitShow).mockImplementationOnce(() => new Promise((_, rej) => { fail = rej; }));
    const late = repo.selectCommit("c2");
    vi.mocked(getGitShow).mockResolvedValueOnce([] as any);
    await repo.selectCommit("c3");
    fail(new Error("bad object"));
    await late;
    expect(repo.commitError.value).toBeNull();
  });

  it("clearSelectedCommit leaves the commit: none selected, its diffs dropped, a late git show refused", async () => {
    const pane = makePane();
    await pane.show(A);
    await settle();
    const repo = pane.repo.value!;
    const diff = { path: "a.ts", hunks: [] } as any;
    vi.mocked(getGitShow).mockReset().mockResolvedValueOnce([diff]);
    await repo.selectCommit("c1");
    expect(repo.commitDiffsHash.value).toBe("c1");

    let answer: (v: any) => void = () => {};
    vi.mocked(getGitShow).mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const late = repo.selectCommit("c2");
    repo.clearSelectedCommit();
    expect(repo.selectedCommitHash.value).toBeNull();
    expect(repo.commitDiffs.value).toEqual([]);
    expect(repo.commitDiffsHash.value).toBeNull();

    answer([diff]);
    await late;
    expect(repo.commitDiffs.value).toEqual([]);
    expect(repo.commitDiffsHash.value).toBeNull();
  });

  it("refresh with nothing shown does nothing", async () => {
    const pane = makePane();
    await pane.refresh();
    expect(getGitStatus).not.toHaveBeenCalled();
    expect(getGitLog).not.toHaveBeenCalled();
  });
});
