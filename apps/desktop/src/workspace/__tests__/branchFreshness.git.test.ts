/**
 * Real-git tests for `useBranchFreshness`: every reader runs git through `execFileSync`
 * (argument arrays), the target standing through the dev-server's own implementation, the
 * push through Integration's `createIntegrationActions` on git-backed deps. A bare remote,
 * clone A as the task, clone B as the colleague; removed after each test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { effectScope, ref } from "vue";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
// @ts-expect-error — plain .mjs module without declarations
import { devGitAheadBehind } from "../../../dev-task-changes.mjs";
import type { FileChange, GitPushPullResult, GitStatus, RepoOperationState } from "../../utils/backend";
import type { RefStanding } from "../../utils/backend-integration";
import type { TaskTarget } from "../../utils/backend-task-changes";
import { tw } from "../../utils/workspaceStrings";
import type { AgentState } from "../integrationRefusal";
import { createIntegrationActions, type IntegrationActionDeps } from "../useIntegrationActions";
import { _resetRepoFetch } from "../useRepoFetchPoller";
import { useBranchFreshness, type FreshnessReaders } from "../useBranchFreshness";

const GIT_TEST_TIMEOUT_MS = 60_000;
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "GitWand Test", GIT_AUTHOR_EMAIL: "test@gitwand.test",
  GIT_COMMITTER_NAME: "GitWand Test", GIT_COMMITTER_EMAIL: "test@gitwand.test",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_EDITOR: "true",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
/** git's exit code and output, without throwing. */
function run(cwd: string, ...args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: git(cwd, ...args) };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: `${err.stdout ?? ""}${err.stderr ?? ""}`.trim() };
  }
}
function commit(cwd: string, file: string, content: string, msg: string) {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", msg);
}

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-freshness-")));
  dirs.push(d);
  return d;
}
beforeEach(() => _resetRepoFetch());
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A GitStatus read from `git status --porcelain=v2 --branch`. The dev-server's status is
 * inline in its route (`dev-server.mjs` exports no status implementation to import).
 */
function readStatus(cwd: string): GitStatus {
  const staged: FileChange[] = [];
  const unstaged: FileChange[] = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];
  let branch = "";
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const kind = (c: string): FileChange["status"] => (c === "A" ? "added" : c === "D" ? "deleted" : c === "R" ? "renamed" : "modified");
  const parts = git(cwd, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all").split("\0").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const l = parts[i];
    if (l.startsWith("# branch.head ")) branch = l.slice("# branch.head ".length);
    else if (l.startsWith("# branch.upstream ")) upstream = l.slice("# branch.upstream ".length);
    else if (l.startsWith("# branch.ab ")) {
      const [a, b] = l.slice("# branch.ab ".length).split(" ");
      ahead = Number(a.slice(1));
      behind = Number(b.slice(1));
    } else if (l.startsWith("? ")) untracked.push(l.slice(2));
    else if (l.startsWith("u ")) conflicted.push(l.split(" ").slice(10).join(" "));
    else if (l.startsWith("1 ") || l.startsWith("2 ")) {
      const f = l.split(" ");
      const xy = f[1];
      const path = l.startsWith("1 ") ? f.slice(8).join(" ") : f.slice(9).join(" ");
      if (l.startsWith("2 ")) i++;
      if (xy[0] !== ".") staged.push({ path, status: kind(xy[0]) });
      if (xy[1] !== ".") unstaged.push({ path, status: kind(xy[1]) });
    }
  }
  const remoteBranchExists = run(cwd, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`).ok;
  return {
    branch, remote: upstream, remoteBranchExists, ahead, behind, mainCommitCount: 0, pushRemote: null, aheadPush: 0,
    staged, unstaged, untracked, conflicted,
  };
}

function readRepoState(cwd: string): RepoOperationState {
  const dir = git(cwd, "rev-parse", "--git-dir");
  const gitDir = isAbsolute(dir) ? dir : join(cwd, dir);
  const state = existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))
    ? "rebase"
    : existsSync(join(gitDir, "MERGE_HEAD"))
      ? "merge"
      : "clean";
  return { state, hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 };
}

const unused = () => Promise.reject(new Error("not used by a push"));
/** Integration's action deps on real git (the forge ones are never reached by a push). */
const actionDeps: IntegrationActionDeps = {
  readStatus: async (cwd) => readStatus(cwd),
  readHead: async (cwd) => git(cwd, "rev-parse", "--verify", "HEAD"),
  pushRemoteOf: async (cwd, branch) => {
    for (const key of [`branch.${branch}.pushRemote`, "remote.pushDefault"]) {
      const r = run(cwd, "config", "--get", key);
      if (r.ok && r.out) return r.out;
    }
    return null;
  },
  upstreamRemote: async (cwd, branch) => {
    const r = run(cwd, "config", "--get", `branch.${branch}.remote`);
    return r.ok && r.out && r.out !== "." ? r.out : null;
  },
  isListedRemote: async (cwd, remote) => git(cwd, "remote").split("\n").includes(remote),
  fetch: async (cwd, remote) => {
    const r = run(cwd, "fetch", "-q", remote);
    return { success: r.ok, message: r.out };
  },
  push: async (cwd, setUpstream) => {
    const r = setUpstream ? run(cwd, "push", "-q", "--set-upstream", "origin", "HEAD") : run(cwd, "push", "-q");
    return { success: r.ok, message: r.out };
  },
  branchPr: unused,
  detail: unused,
  checks: unused,
  forkParent: unused,
  createPr: unused,
  ready: unused,
  merge: unused,
};

const readers: FreshnessReaders = {
  status: async (cwd) => readStatus(cwd),
  repoState: async (cwd) => readRepoState(cwd),
  standing: async (cwd, r): Promise<RefStanding> => devGitAheadBehind(cwd, r, { safeRepoPath: (c: string) => realpathSync(c) }),
  remotes: async (cwd) => git(cwd, "remote").split("\n").filter(Boolean),
  fastForward: async (cwd) => {
    const r = run(cwd, "merge", "--ff-only", "-q", "@{u}");
    return r.ok ? { fastForwarded: true, behind: 0 } : { fastForwarded: false, reason: "gitRefused", stderr: r.out, behind: 0 };
  },
  pullRebase: async (cwd): Promise<GitPushPullResult> => {
    const r = run(cwd, "pull", "-q", "--rebase", "--no-autostash");
    return { success: r.ok, message: r.out };
  },
  push: (taskPath, repoPath) => createIntegrationActions(() => taskPath, () => repoPath, actionDeps).push(),
};

const poller = {
  fetch: async (repo: string, remote?: string): Promise<GitPushPullResult> => {
    const r = run(repo, "fetch", "-q", "--prune", ...(remote === undefined ? [] : [remote]));
    return { success: r.ok, message: r.out };
  },
  readRemotes: async (repo: string) => git(repo, "remote"),
  online: async () => true,
  visible: ref(true),
};

/** bare origin with main; A and B clones on main. */
function fixture() {
  const root = tmp();
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const a = join(root, "a");
  git(root, "clone", "-q", origin, a);
  git(a, "checkout", "-q", "-B", "main");
  commit(a, "base.txt", "base\n", "base");
  git(a, "push", "-q", "-u", "origin", "main");
  const b = join(root, "b");
  git(root, "clone", "-q", origin, b);
  return { root, origin, a, b };
}

function mount(path: string, target: TaskTarget | null = { ref: "main", source: "default-branch" }, repo = path) {
  const scope = effectScope();
  const f = scope.run(() =>
    useBranchFreshness({
      task: ref({ path, repo }),
      target: ref(target),
      agent: ref<AgentState>(null),
      readers,
      poller,
    }),
  )!;
  return { f, stop: () => scope.stop() };
}

describe("useBranchFreshness on real repositories", () => {
  it("behind its remote: ff offered, the pull fast-forwards", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { a, b } = fixture();
    commit(b, "b1.txt", "1\n", "b1");
    commit(b, "b2.txt", "2\n", "b2");
    git(b, "push", "-q", "origin", "main");
    const m = mount(a);
    await m.f.refresh();
    expect(m.f.remote.value).toMatchObject({ kind: "counts", behind: 2, ahead: 0 });
    expect(m.f.pull.value).toEqual({ offer: { kind: "ff" }, refusal: null });
    await m.f.doPull();
    expect(m.f.line.value).toBeNull();
    expect(git(a, "rev-parse", "HEAD")).toBe(git(a, "rev-parse", "@{u}"));
    expect(m.f.remote.value.kind).toBe("up-to-date");
    m.stop();
  });

  it("diverged: rebase offered, the pull puts A's commit on top of B's", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { a, b } = fixture();
    commit(b, "b.txt", "b\n", "from B");
    git(b, "push", "-q", "origin", "main");
    commit(a, "a.txt", "a\n", "from A");
    const m = mount(a);
    await m.f.refresh();
    expect(m.f.remote.value).toMatchObject({ kind: "counts", behind: 1, ahead: 1 });
    expect(m.f.pull.value).toEqual({ offer: { kind: "rebase" }, refusal: null });
    await m.f.doPull();
    expect(m.f.line.value).toBeNull();
    expect(git(a, "log", "--format=%s", "-2").split("\n")).toEqual(["from A", "from B"]);
    expect(git(a, "rev-parse", "HEAD~1")).toBe(git(a, "rev-parse", "@{u}"));
    expect(m.f.remote.value).toMatchObject({ kind: "counts", ahead: 1, behind: 0 });
    m.stop();
  });

  it("a dirty A on a diverged branch: the rebase is refused, HEAD unchanged", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { a, b } = fixture();
    commit(b, "b.txt", "b\n", "from B");
    git(b, "push", "-q", "origin", "main");
    commit(a, "a.txt", "a\n", "from A");
    writeFileSync(join(a, "base.txt"), "edited\n");
    const head = git(a, "rev-parse", "HEAD");
    const m = mount(a);
    await m.f.refresh();
    expect(m.f.pull.value).toEqual({ offer: { kind: "rebase" }, refusal: { kind: "dirty" } });
    await m.f.doPull();
    expect(m.f.line.value).toEqual({ text: tw("integration.dirty"), kind: "error" });
    expect(git(a, "rev-parse", "HEAD")).toBe(head);
    m.stop();
  });

  it("an unpublished branch: the chip says so, the push sets the upstream", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { a } = fixture();
    git(a, "checkout", "-q", "-b", "feat");
    commit(a, "f.txt", "f\n", "feat");
    const m = mount(a);
    await m.f.refresh();
    expect(m.f.remote.value.kind).toBe("unpublished");
    expect(m.f.push.value).toEqual({ offered: true, refusal: null });
    await m.f.doPush();
    expect(m.f.line.value).toBeNull();
    expect(git(a, "rev-parse", "--abbrev-ref", "feat@{u}")).toBe("origin/feat");
    expect(m.f.remote.value.kind).toBe("up-to-date");
    m.stop();
  });

  it("main moves on in the remote: the target chip counts it", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { a, b } = fixture();
    git(a, "checkout", "-q", "-b", "feat");
    commit(a, "f.txt", "f\n", "feat");
    git(a, "push", "-q", "-u", "origin", "feat");
    commit(b, "m.txt", "m\n", "main moves");
    git(b, "push", "-q", "origin", "main");
    const m = mount(a);
    await m.f.refresh();
    expect(m.f.target.value).toEqual({ ref: "origin/main", label: "main", behind: 1, stale: false });
    expect(m.f.remote.value.kind).toBe("up-to-date");
    m.stop();
  });

  it("a fork setup: the task tracks upstream/feat, the main checkout origin; a push to upstream shows as behind", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { root, a } = fixture();
    const up = join(root, "upstream.git");
    git(root, "init", "-q", "--bare", "-b", "main", up);
    git(a, "remote", "add", "upstream", up);
    git(a, "push", "-q", "upstream", "main:feat");
    git(a, "fetch", "-q", "upstream");
    const wt = join(root, "wt");
    git(a, "worktree", "add", "-q", "-b", "feat", wt, "upstream/feat");
    git(wt, "branch", "-q", "--set-upstream-to", "upstream/feat");
    // The main checkout tracks origin: a plain `git fetch` there never touches upstream.
    expect(git(a, "rev-parse", "--abbrev-ref", "main@{u}")).toBe("origin/main");
    // A colleague pushes to upstream/feat.
    const c = join(root, "c");
    git(root, "clone", "-q", "-b", "feat", up, c);
    commit(c, "c.txt", "c\n", "from a colleague");
    git(c, "push", "-q", "origin", "feat");
    const m = mount(wt, null, a);
    await m.f.refresh();
    expect(m.f.remote.value).toMatchObject({ kind: "counts", behind: 1, ahead: 0 });
    expect(m.f.pull.value.offer).toEqual({ kind: "ff" });
    m.stop();
  });

  it("a rebase pull stopped on a conflict: the line says where to finish it, the chip is not Not pushed", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { a, b } = fixture();
    commit(b, "base.txt", "from B\n", "B edits base");
    git(b, "push", "-q", "origin", "main");
    commit(a, "base.txt", "from A\n", "A edits base");
    const m = mount(a);
    await m.f.refresh();
    expect(m.f.pull.value).toEqual({ offer: { kind: "rebase" }, refusal: null });
    await m.f.doPull();
    expect(readRepoState(a).state).toBe("rebase");
    expect(m.f.line.value).toEqual({ text: tw("freshness.rebaseStopped"), kind: "error" });
    expect(m.f.remote.value.kind).not.toBe("unpublished");
    expect(m.f.remote.value).toMatchObject({ kind: "unknown", reason: "no-branch" });
    expect(m.f.pull.value.offer).toBeNull();
    expect(m.f.push.value.offered).toBe(false);
    m.stop();
  });
});
