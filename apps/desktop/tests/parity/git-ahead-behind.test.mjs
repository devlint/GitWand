/**
 * Parity tests — v4 Integration mode: Rust (`git_ahead_behind` through the
 * parity probe) vs the dev-server (`/api/git-ahead-behind`,
 * `devGitAheadBehind` in `dev-task-changes.mjs`).
 *
 * The command is read-only, so the probe and the dev-server are pointed at the
 * same fixture repo and their normalized JSON must be equal. The scenarios are
 * those of the Rust unit tests (`worktree/changes/standing.rs`).
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity git-ahead-behind`
 * (needs `cargo build --example parity-probe` first, see README.md).
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { runProbe } from "./probe.mjs";
import { commitFile, mkTempRepo } from "./fixtures.mjs";

/** Config-free git for building fixtures. */
function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();
}

const call = (cwd, ref) => ({
  command: "git-ahead-behind",
  args: { cwd, ref },
  httpPath: `/api/git-ahead-behind?${new URLSearchParams({ cwd, ref })}`,
});

describe("parity: git-ahead-behind", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  const made = [];
  let tick = 0;

  /** A repo whose `main` holds one commit, HEAD on `main`. */
  function repo() {
    const cwd = mkTempRepo("gw-parity-ahead-behind-");
    made.push(cwd);
    commitFile(cwd, "README.md", "# base\n", "base", tick++);
    return cwd;
  }
  const commit = (cwd, name) => commitFile(cwd, name, `${name}\n`, name, tick++);

  /** A bare clone of `cwd` as `origin`. */
  function addBareOrigin(cwd) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gw-parity-origin-")));
    made.push(dir);
    const bare = join(dir, "remote.git");
    git(cwd, "clone", "-q", "--bare", cwd, bare);
    git(cwd, "remote", "add", "origin", bare);
    git(cwd, "fetch", "-q", "origin");
    return bare;
  }

  beforeAll(async () => {
    dev = await startDevServer();
  });
  afterAll(async () => {
    await dev?.stop();
    for (const cwd of made) rmSync(cwd, { recursive: true, force: true });
  });

  const parity = (cwd, ref) => assertParity(dev, call(cwd, ref));

  it("counts both sides", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    for (const n of ["t1", "t2", "t3"]) commit(cwd, n);
    git(cwd, "checkout", "-q", "main");
    for (const n of ["m1", "m2"]) commit(cwd, n);
    git(cwd, "checkout", "-q", "task");
    const { node } = await parity(cwd, "main");
    expect(node).toMatchObject({ behind: 2, ahead: 3, localBranch: true });
  });

  it("a local branch with an upstream reports it and its remote", async () => {
    const cwd = repo();
    addBareOrigin(cwd);
    git(cwd, "branch", "-u", "origin/main", "main");
    const { node } = await parity(cwd, "main");
    expect(node).toMatchObject({ upstream: "origin/main", remote: "origin" });
  });

  it("a local branch without an upstream", async () => {
    const { node } = await parity(repo(), "main");
    expect(node).toMatchObject({ localBranch: true, upstream: null, remote: null });
  });

  it("a local upstream (`.`) has no remote", async () => {
    const cwd = repo();
    git(cwd, "branch", "task");
    git(cwd, "config", "branch.task.remote", ".");
    git(cwd, "config", "branch.task.merge", "refs/heads/main");
    const { node } = await parity(cwd, "task");
    expect(node).toMatchObject({ upstream: "main", remote: null });
  });

  it("a remote-tracking ref reports its remote", async () => {
    const cwd = repo();
    addBareOrigin(cwd);
    const { node } = await parity(cwd, "origin/main");
    expect(node).toMatchObject({ localBranch: false, upstream: null, remote: "origin" });
  });

  it("a remote name with a slash matches the longest", async () => {
    const cwd = repo();
    const bare = addBareOrigin(cwd);
    // `git remote add` refuses a name nested in another; the config does not.
    for (const name of ["a", "a/b"]) {
      git(cwd, "config", `remote.${name}.url`, bare);
      git(cwd, "config", `remote.${name}.fetch`, `+refs/heads/*:refs/remotes/${name}/*`);
    }
    git(cwd, "fetch", "-q", "a/b");
    const { node } = await parity(cwd, "a/b/main");
    expect(node.remote).toBe("a/b");
  });

  it("a linked worktree counts from its own HEAD", async () => {
    const cwd = repo();
    commit(cwd, "m1");
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "gw-parity-wt-"))), "wt");
    made.push(join(dir, ".."));
    git(cwd, "worktree", "add", "-q", "-b", "wt", dir, "main~1");
    writeFileSync(join(dir, "w1"), "x");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "w1");
    const { node } = await parity(dir, "main");
    expect([node.behind, node.ahead]).toEqual([1, 1]);
  });

  it("an unborn HEAD counts behind only", async () => {
    const cwd = repo();
    commit(cwd, "m1");
    git(cwd, "checkout", "-q", "--orphan", "fresh");
    git(cwd, "rm", "-rf", "-q", ".");
    const { node } = await parity(cwd, "main");
    expect(node).toMatchObject({ headOid: null, behind: 2, ahead: 0 });
  });

  it("a branch wins over a same-named tag", async () => {
    const cwd = repo();
    const first = git(cwd, "rev-parse", "HEAD");
    git(cwd, "branch", "dup");
    git(cwd, "tag", "dup");
    commit(cwd, "m1");
    git(cwd, "checkout", "-q", "dup");
    commit(cwd, "d1");
    const branchOid = git(cwd, "rev-parse", "refs/heads/dup");
    git(cwd, "checkout", "-q", "main");
    const { node } = await parity(cwd, "dup");
    expect(node.oid).toBe(branchOid);
    expect(node.oid).not.toBe(first);
  });

  it("a detached HEAD stands against main", async () => {
    const cwd = repo();
    commit(cwd, "m1");
    git(cwd, "checkout", "-q", "--detach", "main~1");
    commit(cwd, "d1");
    const { node } = await parity(cwd, "main");
    expect([node.behind, node.ahead]).toEqual([1, 1]);
    expect(node.localBranch).toBe(true);
  });

  it("a ref that is a tag only", async () => {
    const cwd = repo();
    git(cwd, "tag", "v1");
    commit(cwd, "m1");
    const { node } = await parity(cwd, "v1");
    expect(node).toMatchObject({ localBranch: false, upstream: null, remote: null, behind: 0, ahead: 1 });
  });

  /** Both backends refuse with the same message; the dev route answers `status`. */
  async function assertBothRefuse(cwd, ref, message, status) {
    const c = call(cwd, ref);
    const probe = runProbe(c.command, c.args);
    expect(probe.ok).toBe(false);
    const res = await dev.fetch(c.httpPath);
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.error).toBe(probe.error);
    expect(body.error).toContain(message);
  }

  it("both refuse an option-like, empty or control-character ref", async () => {
    const cwd = repo();
    for (const bad of ["--all", "", "-HEAD", "a\nb"]) {
      await assertBothRefuse(cwd, bad, "invalid ref", 400);
    }
  });

  it("both refuse an unknown ref", async () => {
    await assertBothRefuse(repo(), "nope", "unknown ref: nope", 500);
  });

  it("the route answers 400 for a missing param", async () => {
    const res = await dev.fetch(`/api/git-ahead-behind?${new URLSearchParams({ cwd: repo() })}`);
    expect(res.status).toBe(400);
  });
});
