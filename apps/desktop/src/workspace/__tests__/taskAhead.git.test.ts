/**
 * Real-git tests for `readAhead`: the standing comes from the dev-server's own
 * `devGitAheadBehind`. Temporary repos, removed after each test.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — plain .mjs module without declarations
import { devGitAheadBehind } from "../../../dev-task-changes.mjs";
import type { RefStanding } from "../../utils/backend-integration";
import { readAhead, readTargetStanding } from "../taskAhead";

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
function commit(cwd: string, file: string, content: string, msg: string) {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", msg);
}

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-ahead-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const standing = async (cwd: string, ref: string): Promise<RefStanding> =>
  devGitAheadBehind(cwd, ref, { safeRepoPath: (c: string) => realpathSync(c) });

const MAIN = { ref: "main", source: "default-branch" } as const;

function repoWithTask(): { repo: string; wt: string } {
  const repo = tmp();
  git(repo, "init", "-q", "-b", "main");
  commit(repo, "a.txt", "0\n", "init");
  const wt = join(tmp(), "wt");
  git(repo, "worktree", "add", "-q", "-b", "task", wt, "main");
  return { repo, wt };
}

describe("readAhead on real git", () => {
  it("three commits ahead of main", async () => {
    const { wt } = repoWithTask();
    for (let i = 1; i <= 3; i++) commit(wt, `f${i}.txt`, `${i}\n`, `c${i}`);
    expect(await readAhead(wt, MAIN, standing)).toBe(3);
  }, GIT_TEST_TIMEOUT_MS);

  it("readAhead without a target reads nothing", async () => {
    const { wt } = repoWithTask();
    const spy = vi.fn(standing);
    expect(await readAhead(wt, null, spy)).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  }, GIT_TEST_TIMEOUT_MS);

  it("counts against the ref Integration merges", async () => {
    const root = tmp();
    const bare = join(root, "origin.git");
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    const clone = join(root, "clone");
    git(root, "clone", "-q", bare, clone);
    git(clone, "checkout", "-q", "-B", "main");
    commit(clone, "a.txt", "0\n", "init");
    git(clone, "push", "-q", "-u", "origin", "main");
    commit(clone, "x.txt", "x\n", "X");
    const wt = join(root, "wt");
    git(clone, "worktree", "add", "-q", "-b", "task", wt, "main");
    commit(wt, "t1.txt", "1\n", "t1");
    commit(wt, "t2.txt", "2\n", "t2");
    expect(await readAhead(wt, MAIN, standing)).toBe(3);
  }, GIT_TEST_TIMEOUT_MS);

  it("an unreadable ref gives null", async () => {
    const { wt } = repoWithTask();
    expect(await readAhead(wt, { ref: "gone", source: "created-from" }, standing)).toBeNull();
  }, GIT_TEST_TIMEOUT_MS);

  it("an unborn HEAD gives null", async () => {
    const repo = tmp();
    git(repo, "init", "-q", "-b", "main");
    expect(await readAhead(repo, MAIN, standing)).toBeNull();
  }, GIT_TEST_TIMEOUT_MS);

  it("a removed worktree gives null", async () => {
    const { repo, wt } = repoWithTask();
    commit(wt, "t.txt", "1\n", "t");
    git(repo, "worktree", "remove", "--force", wt);
    expect(await readAhead(wt, MAIN, standing)).toBeNull();
  }, GIT_TEST_TIMEOUT_MS);
});

describe("readTargetStanding on real git", () => {
  it("returns the plan ref with ahead and behind", async () => {
    const repo = tmp();
    git(repo, "init", "-q", "-b", "main");
    commit(repo, "a.txt", "0\n", "init");
    const wt = join(tmp(), "wt");
    git(repo, "worktree", "add", "-q", "-b", "task", wt, "main");
    commit(wt, "t.txt", "1\n", "t");
    commit(repo, "m1.txt", "1\n", "m1");
    commit(repo, "m2.txt", "2\n", "m2");
    expect(await readTargetStanding(wt, MAIN, standing)).toEqual({ ref: "main", ahead: 1, behind: 2 });
  }, GIT_TEST_TIMEOUT_MS);

  it("uses the target's upstream as the ref when it has one", async () => {
    const root = tmp();
    const bare = join(root, "origin.git");
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    const clone = join(root, "clone");
    git(root, "clone", "-q", bare, clone);
    git(clone, "checkout", "-q", "-B", "main");
    commit(clone, "a.txt", "0\n", "init");
    git(clone, "push", "-q", "-u", "origin", "main");
    commit(clone, "x.txt", "x\n", "X");
    const wt = join(root, "wt");
    git(clone, "worktree", "add", "-q", "-b", "task", wt, "main");
    commit(wt, "t1.txt", "1\n", "t1");
    expect(await readTargetStanding(wt, MAIN, standing)).toEqual({ ref: "origin/main", ahead: 2, behind: 0 });
  }, GIT_TEST_TIMEOUT_MS);

  it("is null without a target, for an unknown ref and for an unborn HEAD", async () => {
    const { wt } = repoWithTask();
    expect(await readTargetStanding(wt, null, standing)).toBeNull();
    expect(await readTargetStanding(wt, { ref: "gone", source: "created-from" }, standing)).toBeNull();
    const empty = tmp();
    git(empty, "init", "-q", "-b", "main");
    expect(await readTargetStanding(empty, MAIN, standing)).toBeNull();
  }, GIT_TEST_TIMEOUT_MS);
});
