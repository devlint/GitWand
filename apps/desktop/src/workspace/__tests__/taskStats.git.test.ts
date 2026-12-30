/**
 * Real-git tests for the reads that feed the sidebar counts: the dev-server's
 * `devTaskChanges` run on temporary repositories and worktrees, removed after
 * each test (AGENTS.md: no mocked git layer).
 */
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — plain .mjs module without declarations
import { devTaskChanges } from "../../../dev-task-changes.mjs";
import type { TaskChanges } from "../../utils/backend-task-changes";
import { createTaskStats, statOf } from "../taskStats";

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

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-stats-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const deps = { safeRepoPath: (c: string) => realpathSync(c) };

function repoWithTask(): { repo: string; wt: string } {
  const repo = tmp();
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "init");
  const wt = join(tmp(), "wt");
  git(repo, "worktree", "add", "-q", "-b", "task", wt, "main");
  return { repo, wt };
}

describe("task changes on real git", () => {
  it("a task branch: committed, uncommitted and untracked lines since main", async () => {
    const { wt } = repoWithTask();
    writeFileSync(join(wt, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
    git(wt, "commit", "-q", "-am", "more");
    writeFileSync(join(wt, "a.txt"), "ONE\ntwo\nthree\nfour\nfive\n");
    writeFileSync(join(wt, "new.txt"), "x\ny\n");
    const c = (await devTaskChanges(wt, deps)) as TaskChanges;
    expect(statOf(c)).toEqual({
      additions: 5, deletions: 1, files: 2, truncated: false,
      target: { ref: "main", source: "default-branch" }, conflicts: 0, uncommitted: 2,
    });
  }, GIT_TEST_TIMEOUT_MS);

  it("a merge conflict in a worktree counts", async () => {
    const { repo, wt } = repoWithTask();
    writeFileSync(join(wt, "a.txt"), "task\ntwo\nthree\n");
    git(wt, "commit", "-q", "-am", "task edit");
    writeFileSync(join(repo, "a.txt"), "main\ntwo\nthree\n");
    git(repo, "commit", "-q", "-am", "main edit");
    expect(() => git(wt, "merge", "main")).toThrow();
    expect(statOf((await devTaskChanges(wt, deps)) as TaskChanges).conflicts).toBe(1);
  }, GIT_TEST_TIMEOUT_MS);

  it("no target: uncommitted changes only", async () => {
    const repo = tmp();
    git(repo, "init", "-q", "-b", "trunk");
    writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "init");
    writeFileSync(join(repo, "a.txt"), "ONE\ntwo\n");
    const s = statOf((await devTaskChanges(repo, deps)) as TaskChanges);
    expect(s.target).toBeNull();
    expect(s.additions).toBe(1);
    expect(s.deletions).toBe(1);
  }, GIT_TEST_TIMEOUT_MS);

  it("a removed worktree leaves no value", async () => {
    const { repo, wt } = repoWithTask();
    writeFileSync(join(wt, "new.txt"), "x\n");
    let t = 1_000_000;
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const stats = createTaskStats({
      load: (p) => devTaskChanges(p, deps) as Promise<TaskChanges>,
      now: () => t,
    });
    try {
      const sweep = { minAgeMs: 15_000, trailing: false };
      stats.request([wt], sweep);
      await stats.idle();
      expect(stats.stats.value.has(wt)).toBe(true);

      git(repo, "worktree", "remove", "--force", wt);
      t += 15_001;
      stats.request([wt], sweep);
      await stats.idle();
      await new Promise((r) => setTimeout(r, 0));
      expect(stats.stats.value.has(wt)).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      stats.stop();
      process.off("unhandledRejection", onUnhandled);
    }
  }, GIT_TEST_TIMEOUT_MS);
});
