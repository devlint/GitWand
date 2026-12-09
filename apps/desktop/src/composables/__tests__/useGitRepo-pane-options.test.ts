// @vitest-environment jsdom
//
// `useGitRepo` reaches `../../utils/backend`, which reads `window` at import
// time (apps/desktop/src/CLAUDE.md § Tests Vitest).
/**
 * v4 Git Tree pane — the options that make a `useGitRepo` instance read-only
 * (no fetch on open, classic scope ignored, no force-push probe, "current
 * branch" at start), and the defaults that keep v3's behaviour.
 * See docs/superpowers/specs/2026-12-08-v4-git-tree-pane-design.md.
 *
 * The IPC wrapper module is mocked: these tests are about which calls the
 * composable makes, not what git answers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick, effectScope, type EffectScope } from "vue";

vi.mock("../../utils/backend");
vi.mock("../../utils/networkGuard", () => ({
  requireOnline: vi.fn(async () => true),
}));

import { useGitRepo, type GitRepoOptions } from "../useGitRepo";
import { useWorkspaceScope } from "../useWorkspaceScope";
import {
  getGitStatus,
  getGitLog,
  getGitRevCount,
  getGitRefsFingerprint,
  gitFetch,
  gitExec,
  gitWorktreeList,
  getGitShow,
} from "../../utils/backend";

const CWD = "/repos/alpha";
const FPP_KEY = `gitwand:fpp:${CWD}:main`;

function statusOf(ahead = 0, behind = 0) {
  return {
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    branch: "main",
    remote: "origin",
    ahead,
    behind,
  } as any;
}

/** Let the background work started by openRepo / watchers settle. */
async function settle() {
  for (let i = 0; i < 10; i++) {
    await nextTick();
    await Promise.resolve();
  }
}

/**
 * The probe's git calls answer "local history rewritten, safe to force" so
 * that a running probe stores `auto:<upstream>` under the fpp key.
 */
function probeSaysSafe() {
  vi.mocked(gitExec).mockImplementation(async (_cwd: string, args: string[]) => {
    const a = args.join(" ");
    if (a === "rev-parse @{upstream}") return { exitCode: 0, stdout: "up123\n", stderr: "" } as any;
    if (a.startsWith("rev-parse --symbolic-full-name"))
      return { exitCode: 0, stdout: "refs/remotes/origin/main\nrefs/remotes/origin/main\n", stderr: "" } as any;
    if (a.startsWith("rev-list")) return { exitCode: 0, stdout: "", stderr: "" } as any;
    return { exitCode: 1, stdout: "", stderr: "" } as any;
  });
}

// Each instance lives in its own effect scope, stopped after the test, so the
// watchers of one test's instance never react to the next test's scope change.
let scopes: EffectScope[] = [];
function makeRepo(o: GitRepoOptions = {}) {
  const scope = effectScope();
  scopes.push(scope);
  return scope.run(() => useGitRepo(o))!;
}

beforeEach(() => {
  vi.mocked(getGitStatus).mockReset().mockResolvedValue(statusOf());
  vi.mocked(getGitLog).mockReset().mockResolvedValue([] as any);
  vi.mocked(getGitRevCount).mockReset().mockResolvedValue(0);
  vi.mocked(getGitRefsFingerprint).mockReset().mockResolvedValue("fp");
  vi.mocked(gitFetch).mockReset().mockResolvedValue(undefined as any);
  vi.mocked(gitWorktreeList).mockReset().mockResolvedValue([] as any);
  vi.mocked(gitExec).mockReset();
  probeSaysSafe();
  localStorage.clear();
});

afterEach(async () => {
  for (const s of scopes) s.stop();
  scopes = [];
  await useWorkspaceScope().clearScope();
  localStorage.clear();
});

describe("openRepo fetch option", () => {
  it("openRepo(path, { fetch: false }) never calls the fetch command", async () => {
    const repo = makeRepo();
    await repo.openRepo(CWD, { fetch: false });
    await settle();
    expect(gitFetch).not.toHaveBeenCalled();
  });

  it("openRepo(path) still fetches", async () => {
    const repo = makeRepo();
    await repo.openRepo(CWD);
    await settle();
    expect(gitFetch).toHaveBeenCalledWith(CWD, undefined);
  });
});

describe("ignoreScope", () => {
  it("a set classic scope is not passed as pathspec to status or log", async () => {
    await useWorkspaceScope().setScope("pkg/a");
    const repo = makeRepo({ ignoreScope: true });
    await repo.openRepo(CWD, { fetch: false });
    await repo.loadLog();
    await settle();

    expect(getGitStatus).toHaveBeenCalled();
    for (const call of vi.mocked(getGitStatus).mock.calls) {
      expect(call[1]).toBeUndefined();
    }
    expect(getGitLog).toHaveBeenCalled();
    for (const call of vi.mocked(getGitLog).mock.calls) {
      expect(call[6]).toBeUndefined();
    }
    for (const call of vi.mocked(getGitRevCount).mock.calls) {
      expect(call[3]).toBeUndefined();
    }
    expect(repo.activeScope.value).toBeNull();
    expect(repo.hiddenCommitCount.value).toBe(0);
  });

  it("changing the classic scope does not reload the pane's log", async () => {
    const repo = makeRepo({ ignoreScope: true });
    await repo.openRepo(CWD, { fetch: false });
    await repo.loadLog();
    await settle();
    vi.mocked(getGitLog).mockClear();
    vi.mocked(getGitStatus).mockClear();

    await useWorkspaceScope().setScope("pkg/b");
    await settle();

    expect(getGitLog).not.toHaveBeenCalled();
    expect(getGitStatus).not.toHaveBeenCalled();
  });
});

describe("forcePushProbe", () => {
  it("forcePushProbe: false writes no gitwand:fpp key and spawns no probe", async () => {
    vi.mocked(getGitStatus).mockResolvedValue(statusOf(2, 3));
    const repo = makeRepo({ forcePushProbe: false });
    await repo.openRepo(CWD, { fetch: false });
    await settle();

    expect(gitExec).not.toHaveBeenCalled();
    expect(localStorage.getItem(FPP_KEY)).toBeNull();

    // Even an explicit preference is not persisted by this instance.
    repo.forcePushPreferred.value = true;
    await settle();
    expect(localStorage.getItem(FPP_KEY)).toBeNull();
  });
});

describe("initialBranchFilter", () => {
  it('"current": the first log load asks for the current branch only', async () => {
    const repo = makeRepo({ initialBranchFilter: "current" });
    expect(repo.logBranchFilter.value).toBe("current");
    await repo.openRepo(CWD, { fetch: false });
    await repo.loadLog();

    const first = vi.mocked(getGitLog).mock.calls[0];
    expect(first[2]).toBe(false); // not all refs
    expect(first[5]).toBe("main"); // the current branch
  });
});

describe("defaults are v3's", () => {
  it("no options: fetch on open, scope applied, probe on, filter all", async () => {
    vi.mocked(getGitStatus).mockResolvedValue(statusOf(2, 3));
    await useWorkspaceScope().setScope("pkg/a");
    const repo = makeRepo();
    expect(repo.logBranchFilter.value).toBe("all");

    await repo.openRepo(CWD);
    await repo.loadLog();
    await settle();

    expect(gitFetch).toHaveBeenCalled();
    expect(vi.mocked(getGitStatus).mock.calls[0][1]).toBe("pkg/a");
    const logCalls = vi.mocked(getGitLog).mock.calls;
    const lastLog = logCalls[logCalls.length - 1];
    expect(lastLog[2]).toBe(true); // all refs
    expect(lastLog[6]).toBe("pkg/a");
    expect(gitExec).toHaveBeenCalledWith(CWD, ["rev-parse", "@{upstream}"]);
    expect(localStorage.getItem(FPP_KEY)).toBe("auto:up123");

    // The scope watch reloads the log.
    vi.mocked(getGitLog).mockClear();
    await useWorkspaceScope().setScope("pkg/b");
    await settle();
    expect(getGitLog).toHaveBeenCalled();
  });
});

describe("clearSelectedCommit", () => {
  it("leaves the commit: none selected, its diffs dropped, a late git show refused", async () => {
    const repo = makeRepo();
    await repo.openRepo(CWD, { fetch: false });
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
});
