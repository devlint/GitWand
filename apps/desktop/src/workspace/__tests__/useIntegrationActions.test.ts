/**
 * `createIntegrationActions`: push runs real git against a temporary repo with a bare
 * origin (fetch, status, push through `execFileSync`, the upstream remote through the
 * dev-server's own `devGitAheadBehind`); the forge (`gh`) is a recording fake.
 * Temporary repos, removed after each test (AGENTS.md: no mocked git layer).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ref } from "vue";
// @ts-expect-error — plain .mjs module without declarations
import { devGitAheadBehind } from "../../../dev-task-changes.mjs";
import {
  backendIntegrationActionDeps,
  createIntegrationActions,
  rememberMethod,
  rememberedMethod,
  type IntegrationActionDeps,
} from "../useIntegrationActions";
import { ghCreatePr, ghForkInfo, ghMergePr, ghPrChecks, type BranchPr, type PullRequestDetail } from "../../utils/backend-pr";

// Only the wrappers whose arguments the backend deps decide are replaced.
vi.mock("../../utils/backend-pr", async (original) => ({
  ...(await original<typeof import("../../utils/backend-pr")>()),
  ghMergePr: vi.fn(async () => {}),
  ghCreatePr: vi.fn(async () => ({ number: 8 })),
  ghForkInfo: vi.fn(),
}));
// `gitExec` runs real git here (no dev-server in unit tests): the backend deps' reads are tested against real repos.
vi.mock("../../utils/backend", async (original) => {
  const { execFileSync: run } = await import("node:child_process");
  return {
    ...(await original<typeof import("../../utils/backend")>()),
    gitFetch: vi.fn(),
    gitExec: vi.fn(async (cwd: string, args: string[]) => {
      try {
        const stdout = run("git", args, {
          cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
        });
        return { stdout, stderr: "", exitCode: 0 };
      } catch (e) {
        const err = e as { stdout?: string; stderr?: string; status?: number };
        return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", exitCode: err.status ?? 1 };
      }
    }),
  };
});
import { gitFetch, type GitStatus } from "../../utils/backend";
import { tw } from "../../utils/workspaceStrings";
import { backendTaskUpdateDeps, createTaskUpdate } from "../useTaskUpdate";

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
/** Runs git and reports failure instead of throwing (a rejected push exits non-zero). */
function runGit(cwd: string, ...args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: git(cwd, ...args) };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: `${err.stderr ?? ""}${err.stdout ?? ""}`.trim() };
  }
}
function commit(cwd: string, file: string, content: string, msg: string) {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", msg);
}

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-integration-actions-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** origin (bare) <- main checkout tracking origin/main, a linked worktree on `task` (no upstream), a second clone `other`. */
function fixture() {
  const root = tmp();
  const origin = join(root, "origin.git");
  const main = join(root, "main");
  const task = join(root, "task");
  const other = join(root, "other");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: ENV });
  execFileSync("git", ["clone", "-q", origin, main], { env: ENV, stdio: "ignore" });
  git(main, "checkout", "-q", "-B", "main");
  commit(main, "f.txt", "base\n", "base");
  git(main, "push", "-q", "-u", "origin", "main");
  git(main, "worktree", "add", "-q", "-b", "task", task, "main");
  execFileSync("git", ["clone", "-q", origin, other], { env: ENV, stdio: "ignore" });
  return { root, origin, main, task, other };
}

/**
 * The status fields the push reads, as the backend fills them: the upstream's counts;
 * with no upstream, the counts against a same-named `origin/<b>` (`remoteBranchExists`);
 * a `@{push}` other than the upstream as `pushRemote` with `aheadPush`.
 */
function readStatus(cwd: string): GitStatus {
  let branch = "";
  let remote: string | null = null;
  let ahead = 0;
  let behind = 0;
  for (const l of git(cwd, "status", "--porcelain=v2", "--branch").split("\n")) {
    if (l.startsWith("# branch.head ")) branch = l.slice("# branch.head ".length);
    else if (l.startsWith("# branch.upstream ")) remote = l.slice("# branch.upstream ".length);
    else if (l.startsWith("# branch.ab ")) {
      const [a, b] = l.slice("# branch.ab ".length).split(" ");
      ahead = Number(a.slice(1));
      behind = Number(b.slice(1));
    }
  }
  let remoteBranchExists = remote !== null;
  if (remote === null && runGit(cwd, "rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`).ok) {
    remoteBranchExists = true;
    [behind, ahead] = git(cwd, "rev-list", "--left-right", "--count", `origin/${branch}...HEAD`).split(/\s+/).map(Number);
  }
  let pushRemote: string | null = null;
  let aheadPush = 0;
  const at = runGit(cwd, "rev-parse", "--abbrev-ref", "@{push}");
  if (at.ok && at.out && at.out !== remote) {
    pushRemote = at.out;
    aheadPush = Number(git(cwd, "rev-list", "--count", `${at.out}..HEAD`));
  }
  return {
    branch, remote, remoteBranchExists, ahead, behind, mainCommitCount: 0, pushRemote, aheadPush,
    staged: [], unstaged: [], untracked: [], conflicted: [],
  };
}

function fakeDetail(over: Partial<PullRequestDetail> = {}): PullRequestDetail {
  return {
    number: 7, title: "t", body: "", state: "OPEN", author: "a", branch: "task", base: "main", draft: false,
    createdAt: "", updatedAt: "", mergedAt: "", url: "https://x/7", additions: 0, deletions: 0,
    changedFiles: 0, comments: 0, reviewComments: 0, labels: [], reviewers: [], mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN", checksStatus: "", canMerge: true, headSha: "a".repeat(40),
    ...over,
  } as PullRequestDetail;
}

function openPr(over: Partial<BranchPr> = {}): BranchPr {
  return {
    number: 7, base: "main", head_ref_oid: "a".repeat(40), merged_at: null, url: "https://x/7",
    merge_commit_oid: null, is_draft: false, ...over,
  };
}

const REPO = "/repo";
const TASK = "/repo/.worktrees/task";
const SHOWN = "a".repeat(40);

/** What the merge re-reads locally at `TASK` (no repo there): pushed, at the shown head. */
const PUSHED_AT_TASK: GitStatus = {
  branch: "task", remote: "origin/task", remoteBranchExists: true, ahead: 0, behind: 0, mainCommitCount: 0,
  pushRemote: null, aheadPush: 0, staged: [], unstaged: [], untracked: [], conflicted: [],
};

/** Real git for status / HEAD / config / fetch / push (the fake `TASK` path reads as pushed at the shown head); a recording fake forge. */
function deps(forge: Partial<IntegrationActionDeps> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const d: IntegrationActionDeps = {
    readStatus: async (cwd) => (cwd === TASK ? PUSHED_AT_TASK : readStatus(cwd)),
    readHead: async (cwd) => (cwd === TASK ? SHOWN : git(cwd, "rev-parse", "HEAD")),
    pushRemoteOf: async (cwd, branch) => {
      const own = runGit(cwd, "config", "--get", `branch.${branch}.pushRemote`);
      if (own.ok && own.out) return own.out;
      const all = runGit(cwd, "config", "--get", "remote.pushDefault");
      return all.ok && all.out ? all.out : null;
    },
    upstreamRemote: async (cwd, branch) =>
      (await devGitAheadBehind(cwd, branch, { safeRepoPath: (c: string) => realpathSync(c) })).remote,
    fetch: async (cwd, remote) => {
      calls.push(["fetch", remote]);
      const r = runGit(cwd, "fetch", "-q", remote);
      return { success: r.ok, message: r.out };
    },
    isListedRemote: async (cwd, remote) => git(cwd, "remote").split("\n").includes(remote),
    push: async (cwd, setUpstream) => {
      calls.push(["push", setUpstream]);
      const r = runGit(cwd, "push", ...(setUpstream ? ["--set-upstream", "origin", "HEAD"] : []));
      return { success: r.ok, message: r.out };
    },
    branchPr: async (...a) => (calls.push(["branchPr", ...a]), null),
    detail: async (...a) => (calls.push(["detail", ...a]), fakeDetail()),
    checks: async (...a) => (calls.push(["checks", ...a]), []),
    forkParent: async (...a) => (calls.push(["forkParent", ...a]), ""),
    createPr: async (...a) => (calls.push(["createPr", ...a]), { number: 8, url: "https://x/8" }),
    ready: async (...a) => {
      calls.push(["ready", ...a]);
    },
    merge: async (...a) => {
      calls.push(["merge", ...a]);
    },
    ...forge,
  };
  return { d, calls };
}

describe("createIntegrationActions — push (real git)", () => {
  it("first push publishes with upstream", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "done" });
    expect(calls.filter((c) => c[0] === "fetch")).toEqual([]); // no upstream remote: nothing to fetch
    expect(calls).toContainEqual(["push", true]);
    expect(git(f.task, "rev-parse", "@{u}")).toBe(git(f.task, "rev-parse", "HEAD"));
    expect(git(f.origin, "rev-parse", "refs/heads/task")).toBe(git(f.task, "rev-parse", "HEAD"));
  });

  it("push of a published branch fetches its remote first and pushes without setting the upstream", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    commit(f.task, "t.txt", "more\n", "more");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "done" });
    expect(calls.map((c) => c[0]).slice(0, 2)).toEqual(["fetch", "push"]);
    expect(calls).toContainEqual(["fetch", "origin"]);
    expect(calls).toContainEqual(["push", false]);
    expect(git(f.origin, "rev-parse", "refs/heads/task")).toBe(git(f.task, "rev-parse", "HEAD"));
  });

  it("push stops when the fetch shows the branch diverged", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    // Someone else (an agent in another clone) pushes to the task's branch.
    git(f.other, "fetch", "-q", "origin");
    git(f.other, "checkout", "-q", "-b", "task", "origin/task");
    commit(f.other, "o.txt", "theirs\n", "theirs");
    git(f.other, "push", "-q", "origin", "task");
    const theirs = git(f.other, "rev-parse", "HEAD");
    commit(f.task, "t.txt", "mine\n", "mine");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "stopped", reason: "diverged" });
    expect(calls.filter((c) => c[0] === "push")).toEqual([]);
    expect(git(f.origin, "rev-parse", "refs/heads/task")).toBe(theirs);
  });

  it("nothing to push stops as up to date", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "stopped", reason: "up-to-date" });
    expect(calls).toEqual([["fetch", "origin"]]);
  });

  it("a branch pushed without upstream fetches origin, then pushes setting the upstream", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "origin", "task");
    commit(f.task, "t.txt", "more\n", "more");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "done" });
    expect(calls).toEqual([["fetch", "origin"], ["push", true]]);
    expect(git(f.task, "rev-parse", "@{u}")).toBe(git(f.task, "rev-parse", "HEAD"));
  });

  it("a branch pushed without upstream, at its remote branch, still pushes to set the upstream", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "origin", "task");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "done" });
    expect(calls).toEqual([["fetch", "origin"], ["push", true]]);
    expect(git(f.task, "rev-parse", "@{u}")).toBe(git(f.task, "rev-parse", "HEAD"));
  });

  it("a branch pushed without upstream stops when the fetch shows the remote branch moved on", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "origin", "task");
    git(f.other, "fetch", "-q", "origin");
    git(f.other, "checkout", "-q", "-b", "task", "origin/task");
    commit(f.other, "o.txt", "theirs\n", "theirs");
    git(f.other, "push", "-q", "origin", "task");
    const theirs = git(f.other, "rev-parse", "HEAD");
    commit(f.task, "t.txt", "mine\n", "mine");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "stopped", reason: "diverged" });
    expect(calls).toEqual([["fetch", "origin"]]);
    expect(git(f.origin, "rev-parse", "refs/heads/task")).toBe(theirs);
  });

  it("a triangular setup fetches the push remote, whose tip the push is measured against", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const fork = join(f.root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", f.origin, fork], { env: ENV, stdio: "ignore" });
    git(f.task, "remote", "add", "fork", fork);
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    git(f.task, "push", "-q", "fork", "task");
    git(f.task, "config", "remote.pushDefault", "fork");
    git(f.task, "config", "push.default", "current");
    commit(f.task, "t.txt", "more\n", "more");
    // The same commit reaches the fork from elsewhere (an agent's own push): the local fork/task is stale.
    const elsewhere = join(f.root, "elsewhere");
    execFileSync("git", ["clone", "-q", fork, elsewhere], { env: ENV, stdio: "ignore" });
    git(elsewhere, "fetch", "-q", f.task, "task");
    git(elsewhere, "push", "-q", "origin", "FETCH_HEAD:refs/heads/task");
    expect(readStatus(f.task)).toMatchObject({ pushRemote: "fork/task", aheadPush: 1 });
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "stopped", reason: "up-to-date" });
    expect(calls).toEqual([["fetch", "fork"]]);
  });

  it("a remote whose name has a slash is fetched whole", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const fork = join(f.root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", f.origin, fork], { env: ENV, stdio: "ignore" });
    git(f.task, "remote", "add", "my/fork", fork);
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    git(f.task, "push", "-q", "my/fork", "task");
    git(f.task, "config", "remote.pushDefault", "my/fork");
    git(f.task, "config", "push.default", "current");
    commit(f.task, "t.txt", "more\n", "more");
    expect(readStatus(f.task)).toMatchObject({ pushRemote: "my/fork/task", aheadPush: 1 });
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "done" });
    expect(calls).toEqual([["fetch", "my/fork"], ["push", false]]);
    expect(git(fork, "rev-parse", "refs/heads/task")).toBe(git(f.task, "rev-parse", "HEAD"));
  });

  it("pushed to its push remote without an upstream: fetches that remote and pushes there", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const fork = join(f.root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", f.origin, fork], { env: ENV, stdio: "ignore" });
    git(f.task, "remote", "add", "fork", fork);
    git(f.task, "config", "remote.pushDefault", "fork");
    git(f.task, "config", "push.default", "current");
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "fork", "task");
    commit(f.task, "t.txt", "more\n", "more");
    expect(readStatus(f.task)).toMatchObject({ remote: null, pushRemote: "fork/task", aheadPush: 1 });
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "done" });
    expect(calls).toEqual([["fetch", "fork"], ["push", false]]);
    expect(git(fork, "rev-parse", "refs/heads/task")).toBe(git(f.task, "rev-parse", "HEAD"));
    expect(runGit(f.origin, "rev-parse", "--verify", "-q", "refs/heads/task").ok).toBe(false);
  });

  it("a first push whose push remote is not origin stops (it would publish to origin)", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const fork = join(f.root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", f.origin, fork], { env: ENV, stdio: "ignore" });
    git(f.task, "remote", "add", "fork", fork);
    git(f.task, "config", "branch.task.pushRemote", "fork");
    commit(f.task, "t.txt", "work\n", "work");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "stopped", reason: "push-remote" });
    expect(calls).toEqual([]);
    expect(runGit(f.origin, "rev-parse", "--verify", "-q", "refs/heads/task").ok).toBe(false);
    expect(runGit(fork, "rev-parse", "--verify", "-q", "refs/heads/task").ok).toBe(false);
  });

  it("a branch on origin with no upstream whose push remote is another one stops, fetching nothing", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    // remoteBranchExists through origin/<b>, but the configured push remote is another one:
    // the push would have to set the upstream, which publishes to origin.
    const f = fixture();
    const fork = join(f.root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", f.origin, fork], { env: ENV, stdio: "ignore" });
    git(f.task, "remote", "add", "fork", fork);
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "origin", "task");
    git(f.task, "config", "branch.task.pushRemote", "fork");
    commit(f.task, "t.txt", "more\n", "more");
    expect(readStatus(f.task)).toMatchObject({ remote: null, remoteBranchExists: true, pushRemote: null });
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "stopped", reason: "push-remote" });
    expect(calls).toEqual([]);
  });

  it("push failure keeps git's message", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const hook = join(f.origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'policy: pushes to task are frozen' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    commit(f.task, "t.txt", "work\n", "work");
    const { d } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out.kind).toBe("failed");
    expect(out.kind === "failed" && out.message).toContain("policy: pushes to task are frozen");
    expect(runGit(f.origin, "rev-parse", "--verify", "-q", "refs/heads/task").ok).toBe(false);
  });

  it("a failed fetch stops the push with git's message", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    commit(f.task, "t.txt", "more\n", "more");
    const { d, calls } = deps({ fetch: async () => ({ success: false, message: "fatal: could not read from remote\n" }) });

    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();

    expect(out).toEqual({ kind: "failed", message: "fatal: could not read from remote" });
    expect(calls.filter((c) => c[0] === "push")).toEqual([]);
  });
});

describe("createIntegrationActions — the PR (fake forge)", () => {
  it("create finds a PR opened meanwhile and creates nothing", async () => {
    const { d, calls } = deps({ branchPr: async () => openPr() });
    const out = await createIntegrationActions(() => TASK, () => REPO, d).createPr({
      title: "T", body: "B", base: "main", draft: false, branch: "task",
    });
    expect(out).toEqual({ kind: "stopped", reason: "pr-exists" });
    expect(calls.filter((c) => c[0] === "createPr")).toEqual([]);
  });

  it("create re-checks the open PR on the repository, then opens it from the task's worktree", async () => {
    const { d, calls } = deps();
    const out = await createIntegrationActions(() => TASK, () => REPO, d).createPr({
      title: "T", body: "B", base: "feat/x", draft: true, branch: "task",
    });
    expect(out).toEqual({ kind: "done" });
    expect(calls).toEqual([
      ["branchPr", REPO, "task", "open"],
      ["forkParent", REPO],
      ["createPr", TASK, "T", "B", "feat/x", true, ""],
    ]);
  });

  it("on a fork, create opens the PR in the parent, where the re-check and the standing look", async () => {
    const { d, calls } = deps({ forkParent: async (...a) => (calls.push(["forkParent", ...a]), "up/repo") });
    const out = await createIntegrationActions(() => TASK, () => REPO, d).createPr({
      title: "T", body: "B", base: "main", draft: false, branch: "task",
    });
    expect(out).toEqual({ kind: "done" });
    // branchPr on the repository lists from gh_base_repo, the fork's parent: the same repo as the create.
    expect(calls).toEqual([
      ["branchPr", REPO, "task", "open"],
      ["forkParent", REPO],
      ["createPr", TASK, "T", "B", "main", false, "up/repo"],
    ]);
  });

  it("an unreadable fork relationship creates nothing (it could open the PR in the fork)", async () => {
    const { d, calls } = deps({
      forkParent: async () => {
        throw new Error("gh repo view failed: HTTP 502");
      },
    });
    const out = await createIntegrationActions(() => TASK, () => REPO, d).createPr({
      title: "T", body: "B", base: "main", draft: false, branch: "task",
    });
    expect(out).toEqual({ kind: "failed", message: "gh repo view failed: HTTP 502" });
    expect(calls.filter((c) => c[0] === "createPr")).toEqual([]);
  });

  it("create failure keeps gh's message", async () => {
    const { d } = deps({
      createPr: async () => {
        throw new Error("pull request create failed: GraphQL: No commits between main and task");
      },
    });
    const out = await createIntegrationActions(() => TASK, () => REPO, d).createPr({
      title: "T", body: "B", base: "main", draft: false, branch: "task",
    });
    expect(out).toEqual({ kind: "failed", message: "pull request create failed: GraphQL: No commits between main and task" });
  });

  it("ready marks the draft ready on the repository", async () => {
    const { d, calls } = deps();
    expect(await createIntegrationActions(() => TASK, () => REPO, d).ready(7)).toEqual({ kind: "done" });
    expect(calls).toEqual([["ready", REPO, 7]]);
  });
});

describe("createIntegrationActions — merge re-reads the task (real git)", () => {
  it("stops on local commits not pushed, before asking the forge", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    const shown = git(f.task, "rev-parse", "HEAD");
    commit(f.task, "t.txt", "more\n", "more"); // an agent commits after the user looked
    const { d, calls } = deps({ detail: async (...a) => (calls.push(["detail", ...a]), fakeDetail({ headSha: shown })) });

    const out = await createIntegrationActions(() => f.task, () => f.main, d).merge({ number: 7, shownHead: shown, method: "merge" });

    expect(out).toEqual({ kind: "stopped", reason: "unpushed" });
    expect(calls).toEqual([]);
  });

  it("stops when the task's HEAD is no longer the shown head, even with nothing unpushed", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    const shown = git(f.task, "rev-parse", "HEAD");
    commit(f.task, "t.txt", "more\n", "more");
    git(f.task, "push", "-q"); // committed and pushed meanwhile: the PR's head moves too
    const { d, calls } = deps({ detail: async (...a) => (calls.push(["detail", ...a]), fakeDetail({ headSha: shown })) });

    const out = await createIntegrationActions(() => f.task, () => f.main, d).merge({ number: 7, shownHead: shown, method: "merge" });

    expect(out).toEqual({ kind: "stopped", reason: "state-changed" });
    expect(calls.filter((c) => c[0] === "merge")).toEqual([]);
  });

  it("a branch pushed without an upstream, at its remote branch, merges", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "origin", "task"); // no -u
    const shown = git(f.task, "rev-parse", "HEAD");
    expect(readStatus(f.task)).toMatchObject({ remote: null, remoteBranchExists: true, ahead: 0 });
    const { d, calls } = deps({ detail: async (...a) => (calls.push(["detail", ...a]), fakeDetail({ headSha: shown })) });

    const out = await createIntegrationActions(() => f.task, () => f.main, d).merge({ number: 7, shownHead: shown, method: "merge" });

    expect(out).toEqual({ kind: "done" });
    expect(calls).toEqual([["detail", f.main, 7], ["checks", f.main, 7], ["merge", f.main, 7, "merge", shown]]);
  });

  it("a branch pushed without an upstream, with a local commit beyond it, stops as unpushed", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "origin", "task");
    const shown = git(f.task, "rev-parse", "HEAD");
    commit(f.task, "t.txt", "more\n", "more");
    const { d, calls } = deps();

    const out = await createIntegrationActions(() => f.task, () => f.main, d).merge({ number: 7, shownHead: shown, method: "merge" });

    expect(out).toEqual({ kind: "stopped", reason: "unpushed" });
    expect(calls).toEqual([]);
  });

  it("merges when the task is pushed at the shown head", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    const shown = git(f.task, "rev-parse", "HEAD");
    const { d, calls } = deps({ detail: async (...a) => (calls.push(["detail", ...a]), fakeDetail({ headSha: shown })) });

    const out = await createIntegrationActions(() => f.task, () => f.main, d).merge({ number: 7, shownHead: shown, method: "squash" });

    expect(out).toEqual({ kind: "done" });
    expect(calls).toEqual([["detail", f.main, 7], ["checks", f.main, 7], ["merge", f.main, 7, "squash", shown]]);
  });
});

describe("createIntegrationActions — merge (fake forge)", () => {
  it("merge stops when the head moved since shown", async () => {
    const { d, calls } = deps({ detail: async () => fakeDetail({ headSha: "b".repeat(40) }) });
    const out = await createIntegrationActions(() => TASK, () => REPO, d).merge({ number: 7, shownHead: SHOWN, method: "squash" });
    expect(out).toEqual({ kind: "stopped", reason: "head-moved" });
    expect(calls.filter((c) => c[0] === "merge")).toEqual([]);
  });

  it("merge stops when the PR is no longer open (state read case-insensitively)", async () => {
    for (const over of [{ state: "MERGED" }, { state: "closed" }, { state: "open", draft: true }]) {
      const { d, calls } = deps({ detail: async () => fakeDetail(over) });
      const out = await createIntegrationActions(() => TASK, () => REPO, d).merge({ number: 7, shownHead: SHOWN, method: "merge" });
      expect(out).toEqual({ kind: "stopped", reason: "state-changed" });
      expect(calls.filter((c) => c[0] === "merge")).toEqual([]);
    }
    const { d } = deps({ detail: async () => fakeDetail({ state: "open" }) });
    expect(await createIntegrationActions(() => TASK, () => REPO, d).merge({ number: 7, shownHead: SHOWN, method: "merge" }))
      .toEqual({ kind: "done" });
  });

  it("merge passes the pin to the merge dep", async () => {
    const { d, calls } = deps();
    const out = await createIntegrationActions(() => TASK, () => REPO, d).merge({ number: 7, shownHead: SHOWN, method: "rebase" });
    expect(out).toEqual({ kind: "done" });
    expect(calls).toEqual([
      ["detail", REPO, 7],
      ["checks", REPO, 7],
      ["merge", REPO, 7, "rebase", SHOWN],
    ]);
  });

  describe("the checks and merge facts read again right before merging (D1)", () => {
    const RUN = { name: "ci", state: "IN_PROGRESS", conclusion: "", detailsUrl: "" };
    const FAIL = { name: "ci", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "" };
    const OK = { name: "ci", state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" };
    const cases: Array<[string, Partial<IntegrationActionDeps>, string]> = [
      ["a check now running", { checks: async () => [RUN] }, "ci-running"],
      ["a check now failing", { checks: async () => [FAIL] }, "ci-failing"],
      ["no checks yet while GitHub says UNSTABLE", { detail: async () => fakeDetail({ mergeStateStatus: "UNSTABLE" }) }, "github-unstable"],
      ["GitHub still computing (UNKNOWN)", { detail: async () => fakeDetail({ mergeStateStatus: "UNKNOWN" }) }, "unknown"],
      ["a conflict", { detail: async () => fakeDetail({ mergeStateStatus: "DIRTY" }) }, "conflicts"],
      ["a branch rule", { checks: async () => [OK], detail: async () => fakeDetail({ mergeStateStatus: "BLOCKED" }) }, "github-blocked"],
      ["the checks unreadable", { checks: async () => { throw new Error("HTTP 403"); } }, "ci-unreadable"],
    ];
    for (const [name, over, kind] of cases) {
      it(`refuses on ${name}: no merge`, async () => {
        const { d, calls } = deps(over);
        const out = await createIntegrationActions(() => TASK, () => REPO, d).merge({ number: 7, shownHead: SHOWN, method: "merge" });
        expect(out).toEqual({ kind: "blocked", block: { kind } });
        expect(calls.filter((c) => c[0] === "merge")).toEqual([]);
      });
    }
    it("no checks while they are starting (m6) refuses as checks-starting; past the window it merges", async () => {
      const { d, calls } = deps();
      const a = createIntegrationActions(() => TASK, () => REPO, d);
      expect(await a.merge({ number: 7, shownHead: SHOWN, method: "merge", checksStarting: true }))
        .toEqual({ kind: "blocked", block: { kind: "checks-starting" } });
      expect(calls.filter((c) => c[0] === "merge")).toEqual([]);
      expect(await a.merge({ number: 7, shownHead: SHOWN, method: "merge", checksStarting: false })).toEqual({ kind: "done" });
    });

    it("passing checks and a clean state merge, still pinned", async () => {
      const { d, calls } = deps({ checks: async () => [OK] });
      const out = await createIntegrationActions(() => TASK, () => REPO, d).merge({ number: 7, shownHead: SHOWN, method: "squash" });
      expect(out).toEqual({ kind: "done" });
      expect(calls).toEqual([["detail", REPO, 7], ["merge", REPO, 7, "squash", SHOWN]]);
    });
  });

  it("merge failure keeps gh's message", async () => {
    const { d } = deps({
      merge: async () => {
        throw new Error("Rebase merges are not allowed on this repository");
      },
    });
    const out = await createIntegrationActions(() => TASK, () => REPO, d).merge({ number: 7, shownHead: SHOWN, method: "rebase" });
    expect(out).toEqual({ kind: "failed", message: "Rebase merges are not allowed on this repository" });
  });
});

describe("a push remote written as an address", () => {
  /** A published task with one commit to push, and what `key` holds instead of a remote's name. */
  function toAddress(key: string) {
    const f = fixture();
    commit(f.task, "t.txt", "work\n", "work");
    git(f.task, "push", "-q", "-u", "origin", "HEAD");
    commit(f.task, "t.txt", "more\n", "more");
    git(f.task, "config", key, f.origin);
    return f;
  }

  it.each(["branch.task.pushRemote", "branch.task.remote", "remote.pushDefault"])("%s: stops before any fetch or push", { timeout: GIT_TEST_TIMEOUT_MS }, async (key) => {
    const f = toAddress(key);
    const { d, calls } = deps();
    const out = await createIntegrationActions(() => f.task, () => f.main, d).push();
    expect(out).toEqual({ kind: "stopped", reason: "push-remote" });
    expect(calls).toEqual([]);
  });

  it("the backend's fetch says it could not check, and asks nothing of the address", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    vi.mocked(gitFetch).mockClear().mockResolvedValue({ success: true, message: "" });
    for (const backend of [backendIntegrationActionDeps(), backendTaskUpdateDeps({ files: ref([]) } as never)]) {
      expect(await backend.fetch(f.task, f.origin)).toEqual({ success: false, message: tw("freshness.state.failed") });
      expect(gitFetch).not.toHaveBeenCalled();
      expect(await backend.fetch(f.task, "origin")).toMatchObject({ success: true });
      expect(gitFetch).toHaveBeenCalledWith(f.task, undefined, "origin");
      vi.mocked(gitFetch).mockClear();
    }
  });

  it("an update from a target there ends as a failed fetch, not as up to date", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    vi.mocked(gitFetch).mockClear();
    const backend = backendTaskUpdateDeps({ files: ref([]) } as never);
    const update = createTaskUpdate(() => f.task, {
      ...backend,
      repoState: async () => ({ state: "clean", hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 }),
      status: async (cwd) => readStatus(cwd),
    });
    const out = await update.update({ plan: { ref: "main", fetchRemote: f.origin }, agent: null, anyway: false, estimate: 0 });
    expect(out).toEqual({ kind: "fetch-failed", remote: f.origin, message: tw("freshness.state.failed") });
    expect(gitFetch).not.toHaveBeenCalled();
  });
});

describe("backendIntegrationActionDeps", () => {
  it("forkParent is the parent of a fork, empty otherwise; createPr passes it as the base repo", async () => {
    vi.mocked(ghForkInfo).mockResolvedValueOnce({ isFork: true, origin: "me/repo", parent: "up/repo" });
    expect(await backendIntegrationActionDeps().forkParent(REPO)).toBe("up/repo");
    expect(vi.mocked(ghForkInfo)).toHaveBeenCalledWith(REPO);
    vi.mocked(ghForkInfo).mockResolvedValueOnce({ isFork: false, origin: "me/repo", parent: "" });
    expect(await backendIntegrationActionDeps().forkParent(REPO)).toBe("");
    await backendIntegrationActionDeps().createPr(TASK, "T", "B", "main", true, "up/repo");
    expect(vi.mocked(ghCreatePr)).toHaveBeenCalledWith(TASK, "T", "B", "main", true, [], "up/repo");
  });

  it("pushRemoteOf reads branch.<b>.pushRemote, else remote.pushDefault, else none (real git)", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const read = backendIntegrationActionDeps().pushRemoteOf;
    expect(await read(f.task, "task")).toBeNull();
    git(f.task, "config", "remote.pushDefault", "fork");
    expect(await read(f.task, "task")).toBe("fork");
    git(f.task, "config", "branch.task.pushRemote", "my/fork");
    expect(await read(f.task, "task")).toBe("my/fork");
  });

  it("readHead gives HEAD's oid, and throws on an unborn branch (real git)", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const read = backendIntegrationActionDeps().readHead;
    expect(await read(f.task)).toBe(git(f.task, "rev-parse", "HEAD"));
    const unborn = tmp();
    execFileSync("git", ["init", "-q", "-b", "main", unborn], { env: ENV });
    await expect(read(unborn)).rejects.toThrow();
  });

  it("the merge's checks re-read is gh_pr_checks", () => {
    expect(backendIntegrationActionDeps().checks).toBe(ghPrChecks);
  });

  it("merge keeps the branch and pins the head", async () => {
    const sha = "c".repeat(40);
    await backendIntegrationActionDeps().merge(REPO, 7, "squash", sha);
    expect(vi.mocked(ghMergePr)).toHaveBeenCalledWith(REPO, 7, "squash", { matchHeadSha: sha, keepBranch: true });
  });
});

describe("createIntegrationActions — one at a time, dispose", () => {
  it("one action at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { d, calls } = deps({
      detail: async () => {
        await gate;
        return fakeDetail();
      },
    });
    const a = createIntegrationActions(() => TASK, () => REPO, d);
    const first = a.merge({ number: 7, shownHead: SHOWN, method: "merge" });
    expect(a.busy.value).toBe("merge");

    expect(await a.ready(7)).toEqual({ kind: "failed", message: "busy" });
    expect(await a.createPr({ title: "T", body: "", base: "main", draft: false, branch: "task" }))
      .toEqual({ kind: "failed", message: "busy" });
    expect(calls.filter((c) => c[0] === "ready" || c[0] === "branchPr")).toEqual([]);

    release();
    expect(await first).toEqual({ kind: "done" });
    expect(a.busy.value).toBe(null);
    expect(await a.ready(7)).toEqual({ kind: "done" });
  });

  it("after dispose an in-flight merge does not merge", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { d, calls } = deps({
      detail: async () => {
        await gate;
        return fakeDetail();
      },
    });
    const a = createIntegrationActions(() => TASK, () => REPO, d);
    const out = a.merge({ number: 7, shownHead: SHOWN, method: "merge" });
    a.dispose();
    release();
    expect(await out).toEqual({ kind: "failed", message: "closed" });
    expect(calls.filter((c) => c[0] === "merge")).toEqual([]);
    expect(await a.push()).toEqual({ kind: "failed", message: "closed" });
  });
});

describe("remembered merge method", () => {
  function memory(): Pick<Storage, "getItem" | "setItem"> {
    const m = new Map<string, string>();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
  }

  it("remembered method per repository", () => {
    const s = memory();
    expect(rememberedMethod("/a", s)).toBe("merge");
    rememberMethod("/a", "squash", s);
    rememberMethod("/b", "rebase", s);
    expect(rememberedMethod("/a", s)).toBe("squash");
    expect(rememberedMethod("/b", s)).toBe("rebase");
    expect(s.getItem("gitwand.integration.mergeMethod:/a")).toBe("squash");
  });

  it("an unknown stored value reads as merge", () => {
    const s = memory();
    s.setItem("gitwand.integration.mergeMethod:/a", "fast-forward");
    expect(rememberedMethod("/a", s)).toBe("merge");
  });
});
