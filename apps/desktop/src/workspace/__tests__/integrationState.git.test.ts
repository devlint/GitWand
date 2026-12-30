/**
 * Real-git tests for `readIntegration`: the readers run git through
 * `execFileSync` (the standing through the dev-server's own implementation).
 * Temporary repos, removed after each test (AGENTS.md: no mocked git layer).
 */
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
// @ts-expect-error — plain .mjs module without declarations
import { devGitAheadBehind } from "../../../dev-task-changes.mjs";
import { readIntegration, type IntegrationReaders } from "../useIntegrationState";
import type { FileChange, GitStatus, RepoOperationState } from "../../utils/backend";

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
function tryGit(cwd: string, ...args: string[]): void {
  try {
    git(cwd, ...args);
  } catch {
    /* a conflicting merge / cherry-pick exits non-zero on purpose */
  }
}
function commit(cwd: string, file: string, content: string, msg: string) {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", msg);
}

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-integration-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const readers: IntegrationReaders = {
  standing: async (cwd, ref) =>
    devGitAheadBehind(cwd, ref, { safeRepoPath: (c: string) => realpathSync(c) }),
  repoState: async (cwd): Promise<RepoOperationState> => {
    const dir = git(cwd, "rev-parse", "--git-dir");
    const gitDir = isAbsolute(dir) ? dir : join(cwd, dir);
    const state = existsSync(join(gitDir, "MERGE_HEAD"))
      ? "merge"
      : existsSync(join(gitDir, "CHERRY_PICK_HEAD"))
        ? "cherry_pick"
        : "clean";
    const conflicted = git(cwd, "diff", "--name-only", "--diff-filter=U");
    return { state, hasConflict: conflicted !== "", operationHead: null, targetBranch: null, step: 0, total: 0 };
  },
  status: async (cwd): Promise<GitStatus> => {
    const staged: FileChange[] = [];
    const unstaged: FileChange[] = [];
    const untracked: string[] = [];
    const conflicted: string[] = [];
    const kind = (c: string): FileChange["status"] => (c === "A" ? "added" : c === "D" ? "deleted" : c === "R" ? "renamed" : "modified");
    const out = git(cwd, "status", "--porcelain=v2", "-z", "--untracked-files=all");
    const parts = out.split("\0").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const l = parts[i];
      if (l.startsWith("? ")) untracked.push(l.slice(2));
      else if (l.startsWith("u ")) conflicted.push(l.split(" ").slice(10).join(" "));
      else if (l.startsWith("1 ") || l.startsWith("2 ")) {
        const f = l.split(" ");
        const xy = f[1];
        const path = l.startsWith("1 ") ? f.slice(8).join(" ") : f.slice(9).join(" ");
        if (l.startsWith("2 ")) i++; // the original path follows
        if (xy[0] !== ".") staged.push({ path, status: kind(xy[0]) });
        if (xy[1] !== ".") unstaged.push({ path, status: kind(xy[1]) });
      }
    }
    return {
      branch: git(cwd, "branch", "--show-current"),
      remote: null, remoteBranchExists: false, ahead: 0, behind: 0, mainCommitCount: 0, pushRemote: null, aheadPush: 0,
      staged, unstaged, untracked, conflicted,
    };
  },
};

/** origin (bare) <- main checkout tracking origin/main, plus a linked worktree `task`. */
function fixture() {
  const root = tmp();
  const origin = join(root, "origin.git");
  const main = join(root, "main");
  const task = join(root, "task");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: ENV });
  execFileSync("git", ["clone", "-q", origin, main], { env: ENV, stdio: "ignore" });
  git(main, "checkout", "-q", "-B", "main");
  commit(main, "f.txt", "base\n", "base");
  git(main, "push", "-q", "-u", "origin", "main");
  git(main, "worktree", "add", "-q", "-b", "task", task, "main");
  return { root, origin, main, task };
}

describe("readIntegration on real repos", () => {
  it("default-branch target with an upstream reads origin/<b>", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const other = join(f.root, "other");
    execFileSync("git", ["clone", "-q", f.origin, other], { env: ENV, stdio: "ignore" });
    commit(other, "g.txt", "new\n", "upstream work");
    git(other, "push", "-q", "origin", "main");
    git(f.main, "fetch", "-q", "origin");

    const s = await readIntegration(f.task, { ref: "main", source: "default-branch" }, readers);
    expect(s.plan).toEqual({ ref: "origin/main", fetchRemote: "origin" });
    expect(s.standing?.behind).toBe(1);
    expect(s.ownTarget).toBe(false);
    expect(s.repoState.state).toBe("clean");
  });

  it("main checkout on its own target", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const s = await readIntegration(f.main, { ref: "main", source: "default-branch" }, readers);
    expect(s.ownTarget).toBe(true);
    expect(s.plan?.ref).toBe("origin/main");
  });

  it("no target", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    const s = await readIntegration(f.task, null, readers);
    expect(s.plan).toBeNull();
    expect(s.standing).toBeNull();
    expect(s.ownTarget).toBe(false);
    // The HEAD still read (the merge rule needs it without a target).
    expect(s.head).toBe(git(f.task, "rev-parse", "HEAD"));
  });

  it("no target on a detached HEAD: head unknown", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    git(f.task, "checkout", "-q", "--detach");
    const s = await readIntegration(f.task, null, readers);
    expect(s.head).toBeNull();
  });

  it("reads staged, unstaged and untracked files", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    writeFileSync(join(f.task, "f.txt"), "unstaged edit\n");
    writeFileSync(join(f.task, "new.txt"), "staged add\n");
    git(f.task, "add", "new.txt");
    writeFileSync(join(f.task, "loose.txt"), "x\n");
    const s = await readIntegration(f.task, { ref: "main", source: "default-branch" }, readers);
    expect(s.status.staged).toEqual([{ path: "new.txt", status: "added" }]);
    expect(s.status.unstaged).toEqual([{ path: "f.txt", status: "modified" }]);
    expect(s.status.untracked).toEqual(["loose.txt"]);
  });

  it("merge in progress", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.main, "f.txt", "main side\n", "main edit");
    commit(f.task, "f.txt", "task side\n", "task edit");
    tryGit(f.task, "merge", "main");
    const s = await readIntegration(f.task, { ref: "main", source: "default-branch" }, readers);
    expect(s.repoState.state).toBe("merge");
    expect(s.status.conflicted).toEqual(["f.txt"]);
  });

  it("cherry-pick in progress", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.main, "f.txt", "main side\n", "main edit");
    commit(f.task, "f.txt", "task side\n", "task edit");
    tryGit(f.task, "cherry-pick", "main");
    const s = await readIntegration(f.task, { ref: "main", source: "default-branch" }, readers);
    expect(s.repoState.state).toBe("cherry_pick");
  });
});
