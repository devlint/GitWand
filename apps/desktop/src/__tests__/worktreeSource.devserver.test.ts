/**
 * v4 — "start a task from a branch or a PR": the dev-server mirror of
 * `worktree_create`'s `source` (`worktree/create.rs`, `prepare_pr_branch`) must
 * follow the same rules as the Rust service. Real git repos, a real bare
 * "origin" holding a remote-only branch and `refs/pull/<n>/head`.
 */
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  devCreateWorktree,
  devFindRecord,
  devCommonDir,
  devPreparePrBranch,
  // @ts-expect-error — plain ESM module without types, shared with dev-server.mjs
} from "../../dev-worktree-service.mjs";
// @ts-expect-error — plain ESM module without types
import { devPrTaskSource } from "../../dev-pr-repo.mjs";

const sandboxes: string[] = [];
afterEach(() => {
  for (const s of sandboxes.splice(0)) rmSync(s, { recursive: true, force: true });
});

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf-8" }).trim();

/** A repo with a bare origin: `feature/x` only on the remote, PR 7 at `refs/pull/7/head`. */
function setup() {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "gw-wt-src-")));
  sandboxes.push(sandbox);
  const path = join(sandbox, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  git(path, "config", "user.name", "T");
  git(path, "config", "user.email", "t@e.x");
  git(path, "config", "commit.gpgsign", "false");
  const commit = (file: string, msg: string) => {
    writeFileSync(join(path, file), msg);
    git(path, "add", "-A");
    git(path, "commit", "-q", "-m", msg);
    return git(path, "rev-parse", "HEAD");
  };
  commit("README.md", "init");
  const bare = join(sandbox, "remote.git");
  execFileSync("git", ["clone", "-q", "--bare", path, bare]);
  git(path, "remote", "add", "origin", bare);
  git(path, "fetch", "-q", "origin");
  git(path, "checkout", "-q", "-b", "feature/x");
  const tip = commit("x.txt", "feature work");
  git(path, "push", "-q", "origin", "feature/x");
  git(path, "checkout", "-q", "-b", "side", "main");
  const pr = commit("pr.txt", "pr 1");
  git(path, "push", "-q", "origin", "side:refs/pull/7/head");
  git(path, "checkout", "-q", "main");
  git(path, "branch", "-q", "-D", "feature/x", "side");
  git(path, "fetch", "-q", "origin");
  return { sandbox, path, bare, tip, pr };
}

const branchSrc = (ref: string, mode: "new" | "work") => ({ kind: "branch", ref, mode });

describe("dev-server worktree create with a source", { timeout: 30_000 }, () => {
  it("works on a remote-only branch: fetched, local branch tracking it, recorded", () => {
    const { path, tip } = setup();
    const c = devCreateWorktree(path, { name: "Feature X", kind: "task", source: branchSrc("origin/feature/x", "work") });
    expect(c.branch).toBe("feature/x");
    expect(git(c.path, "rev-parse", "HEAD")).toBe(tip);
    expect(git(path, "config", "--get", "branch.feature/x.remote")).toBe("origin");
    expect(git(path, "config", "--get", "branch.feature/x.merge")).toBe("refs/heads/feature/x");
    expect(devFindRecord(devCommonDir(path), c.path).source).toEqual({ kind: "branch", ref: "origin/feature/x", mode: "work", fork: false });
    // The branch itself, not a task branch: no merge-back keys.
    expect(git(path, "config", "--list").toLowerCase()).not.toContain("gitwandbase");
  });

  it("uses the same-name local branch when there is one", () => {
    const { path } = setup();
    git(path, "branch", "feature/x", "main");
    const c = devCreateWorktree(path, { name: "fx", kind: "task", source: branchSrc("origin/feature/x", "work") });
    expect(git(c.path, "rev-parse", "HEAD")).toBe(git(path, "rev-parse", "main"));
    expect(git(path, "config", "--list")).not.toContain("branch.feature/x.merge");
  });

  it("works on a local branch as it is", () => {
    const { path } = setup();
    git(path, "branch", "feature");
    const c = devCreateWorktree(path, { name: "f", kind: "task", source: branchSrc("feature", "work") });
    expect(c.branch).toBe("feature");
  });

  it("refuses a missing branch and writes nothing", () => {
    const { sandbox, path } = setup();
    expect(() => devCreateWorktree(path, { name: "n", kind: "task", source: branchSrc("origin/nope", "work") })).toThrow(/origin\/nope/);
    expect(existsSync(join(sandbox, "repo.worktrees"))).toBe(false);
  });

  it("refuses a branch open in another task, naming it, and the main checkout's", () => {
    const { sandbox, path } = setup();
    git(path, "branch", "feature");
    devCreateWorktree(path, { name: "Login rework", kind: "task", source: branchSrc("feature", "work") });
    expect(() => devCreateWorktree(path, { name: "again", kind: "task", source: branchSrc("feature", "work") })).toThrow(
      "feature is already open in the task Login rework",
    );
    expect(existsSync(join(sandbox, "repo.worktrees", "again"))).toBe(false);
    expect(() => devCreateWorktree(path, { name: "m", kind: "task", source: branchSrc("main", "work") })).toThrow(
      "main is already checked out in the main checkout",
    );
  });

  it("cuts a task branch without upstream from a remote branch in 'new' mode", () => {
    const { path, tip } = setup();
    const c = devCreateWorktree(path, { name: "spin off", kind: "task", source: branchSrc("origin/feature/x", "new") });
    expect(c.branch).toBe("task/spin-off");
    expect(c.base.base_ref).toBe("origin/feature/x");
    expect(c.base.commit).toBe(tip);
    expect(git(path, "config", "--list")).not.toContain("branch.task/spin-off.merge");
    expect(devFindRecord(devCommonDir(path), c.path).source.mode).toBe("new");
  });

  it("records no source, and writes none, when absent", () => {
    const { path } = setup();
    const c = devCreateWorktree(path, { name: "plain", kind: "task" });
    expect(devFindRecord(devCommonDir(path), c.path).source).toBeUndefined();
    expect(readFileSync(join(devCommonDir(path), "gitwand", "worktrees.json"), "utf-8")).not.toContain('"source"');
  });

  it("rejects an unknown source", () => {
    const { path } = setup();
    expect(() => devCreateWorktree(path, { name: "n", kind: "task", source: { kind: "tag", ref: "v1" } })).toThrow(/Unknown task source/);
  });
});

describe("dev-server PR task source", { timeout: 30_000 }, () => {
  it("a head branch of origin is worked on as origin/<branch>, tracked", () => {
    const { path, tip } = setup();
    const src = devPrTaskSource({
      origin: "Org/App", prRepo: "org/app", headRef: "feature/x", headRepo: "org/app", number: 7,
      prepare: () => { throw new Error("no fetch for a same-repository PR"); },
    });
    expect(src).toEqual({ kind: "pr", ref: "origin/feature/x", number: 7, fork: false });
    const c = devCreateWorktree(path, { name: "PR 7", kind: "task", source: src });
    expect(c.branch).toBe("feature/x");
    expect(git(c.path, "rev-parse", "HEAD")).toBe(tip);
    expect(git(path, "config", "--get", "branch.feature/x.merge")).toBe("refs/heads/feature/x");
    expect(devFindRecord(devCommonDir(path), c.path).source).toEqual({ kind: "pr", ref: "origin/feature/x", number: 7, fork: false });
  });

  it("a fork's PR is fetched into pr-<n> with no upstream, and a task works on it", () => {
    const { path, pr } = setup();
    let target = "";
    const src = devPrTaskSource({
      origin: "me/app", prRepo: "org/app", headRef: "f", headRepo: "someone/app", number: 7,
      prepare: (t: string, n: number) => {
        target = t;
        // The parent is fetched by URL; the test points it at the bare repo.
        return devPreparePrBranch(path, join(path, "..", "remote.git"), n);
      },
    });
    expect(target).toBe("https://github.com/org/app.git");
    expect(src).toEqual({ kind: "pr", ref: "pr-7", number: 7, fork: true });
    const c = devCreateWorktree(path, { name: "PR 7", kind: "task", source: src });
    expect(c.branch).toBe("pr-7");
    expect(git(c.path, "rev-parse", "HEAD")).toBe(pr);
    expect(git(path, "config", "--list")).not.toContain("branch.pr-7.merge");
    expect(devFindRecord(devCommonDir(path), c.path).source.fork).toBe(true);
  });

  it("a PR of origin's own repository whose head is a fork is fetched from origin", () => {
    setup();
    let target = "";
    devPrTaskSource({
      origin: "org/app", prRepo: "org/app", headRef: "f", headRepo: "someone/app", number: 7,
      prepare: (t: string) => { target = t; return "pr-7"; },
    });
    expect(target).toBe("origin");
  });

  it("a deleted fork (no head repo) is a fork PR", () => {
    const src = devPrTaskSource({
      origin: "org/app", prRepo: "org/app", headRef: "f", headRepo: "", number: 7, prepare: () => "pr-7",
    });
    expect(src.fork).toBe(true);
  });
});

describe("devPreparePrBranch", { timeout: 30_000 }, () => {
  it("creates pr-<n> without checking it out, moves it forward, refuses a diverged one", () => {
    const { path, pr } = setup();
    expect(devPreparePrBranch(path, "origin", 7)).toBe("pr-7");
    expect(git(path, "rev-parse", "pr-7")).toBe(pr);
    expect(git(path, "symbolic-ref", "--short", "HEAD")).toBe("main");

    git(path, "checkout", "-q", "-b", "next", "pr-7");
    writeFileSync(join(path, "pr.txt"), "2");
    git(path, "add", "-A");
    git(path, "commit", "-q", "-m", "pr 2");
    const next = git(path, "rev-parse", "HEAD");
    git(path, "push", "-q", "origin", "next:refs/pull/7/head");
    git(path, "checkout", "-q", "main");
    devPreparePrBranch(path, "origin", 7);
    expect(git(path, "rev-parse", "pr-7")).toBe(next);

    git(path, "checkout", "-q", "-b", "side8", "main");
    writeFileSync(join(path, "s.txt"), "s");
    git(path, "add", "-A");
    git(path, "commit", "-q", "-m", "PR 8");
    git(path, "push", "-q", "origin", "side8:refs/pull/8/head");
    git(path, "checkout", "-q", "-b", "pr-8", "main");
    writeFileSync(join(path, "o.txt"), "o");
    git(path, "add", "-A");
    git(path, "commit", "-q", "-m", "another PR 8");
    const other = git(path, "rev-parse", "HEAD");
    git(path, "checkout", "-q", "main");
    expect(() => devPreparePrBranch(path, "origin", 8)).toThrow(/have diverged/);
    expect(git(path, "rev-parse", "pr-8")).toBe(other);
  });
});
