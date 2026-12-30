/**
 * Parity tests — v4 Files mode: Rust (`task_changes`, `task_file_diff` through
 * the parity probe) vs the dev-server (`/api/task-changes`,
 * `/api/task-file-diff`, `dev-task-changes.mjs`).
 *
 * Both commands are read-only, so the probe and the dev-server are pointed at
 * the same fixture repo and their normalized JSON must be equal. The scenarios
 * are those of the Rust unit tests (`worktree/changes.rs`,
 * `worktree/changes/diff.rs`). The 5,000-row cap is checked on the rows only:
 * that just the kept rows get their lines counted is pinned by the Rust unit
 * test, parity cannot see it.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity task-changes`
 * (needs `cargo build --example parity-probe` first, see README.md).
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { runProbe } from "./probe.mjs";
import { commitFile, mkTempRepo } from "./fixtures.mjs";

const WINDOWS = process.platform === "win32";

/** Config-free git for building fixtures: no user or system config can reach a commit. */
function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();
}

const write = (cwd, rel, content) => {
  const abs = join(cwd, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
};

const commitAll = (cwd, message) => {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
};

let tick = 0;
/** A repo whose `main` holds `README.md` (and `files`), HEAD on `main`. */
function baseRepo(files = {}) {
  const cwd = mkTempRepo("gw-parity-task-changes-");
  commitFile(cwd, "README.md", "# base\n", "base", tick++);
  for (const [p, c] of Object.entries(files)) commitFile(cwd, p, c, `add ${p}`, tick++);
  return cwd;
}

/** A bare clone as `origin`, `origin/HEAD` on `main`, like the Rust test support. */
function addBareOrigin(cwd) {
  const bare = join(mkdtempSync(join(tmpdir(), "gw-parity-origin-")), "remote.git");
  git(cwd, "clone", "-q", "--bare", cwd, bare);
  git(cwd, "remote", "add", "origin", bare);
  git(cwd, "fetch", "-q", "origin");
  git(cwd, "remote", "set-head", "origin", "main");
  return bare;
}

const changesCall = (cwd) => ({
  command: "task-changes",
  args: { cwd },
  httpPath: `/api/task-changes?${new URLSearchParams({ cwd })}`,
});

function diffCall(cwd, path, mergeBase, oldPath) {
  const params = new URLSearchParams({ cwd, path, mergeBase });
  const args = { cwd, path, mergeBase };
  if (oldPath !== undefined) {
    params.set("oldPath", oldPath);
    args.oldPath = oldPath;
  }
  return { command: "task-file-diff", args, httpPath: `/api/task-file-diff?${params}` };
}

/**
 * `f` is `base` at the merge-base, the task deletes it in a commit, and `back`
 * is on disk, untracked. An entry starting with `>` is a link to what follows.
 */
function restoredTyped(cwd, base, back) {
  const put = (what) => {
    if (what.startsWith(">")) symlinkSync(what.slice(1), join(cwd, "f"));
    else write(cwd, "f", what);
  };
  put(base);
  git(cwd, "add", "f");
  git(cwd, "commit", "-q", "-m", "f");
  const mb = git(cwd, "rev-parse", "HEAD");
  git(cwd, "checkout", "-q", "-b", "task");
  git(cwd, "rm", "-q", "f");
  git(cwd, "commit", "-q", "-m", "drop f");
  put(back);
  return mb;
}

/**
 * `docs` is a link to `baseText` (a directory) at the merge-base, the task
 * deletes it in a commit, and `back` (`>` for a link) is on disk, untracked.
 */
function restoredDirLink(cwd, baseText, back) {
  write(cwd, "shared/a.txt", "a\n");
  write(cwd, "shared2/b.txt", "b\n");
  symlinkSync(baseText, join(cwd, "docs"));
  commitAll(cwd, "docs");
  const mb = git(cwd, "rev-parse", "HEAD");
  git(cwd, "checkout", "-q", "-b", "task");
  git(cwd, "rm", "-q", "docs");
  git(cwd, "commit", "-q", "-m", "drop docs");
  if (back.startsWith(">")) symlinkSync(back.slice(1), join(cwd, "docs"));
  else write(cwd, "docs", back);
  return mb;
}

/** `sub` is a gitlink at the merge-base, removed by the task, a regular file now. */
function restoredGitlink(cwd) {
  const id = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-index", "--add", "--cacheinfo", `160000,${id},sub`);
  git(cwd, "commit", "-q", "-m", "gitlink");
  const mb = git(cwd, "rev-parse", "HEAD");
  git(cwd, "checkout", "-q", "-b", "task");
  git(cwd, "update-index", "--force-remove", "sub");
  git(cwd, "commit", "-q", "-m", "drop sub");
  write(cwd, "sub", "now a file\n");
  return mb;
}

/** `docs/x` is in the base, the task removes the directory, a regular file `docs` is on disk. */
function restoredTree(cwd) {
  write(cwd, "docs/x", "x\n");
  commitAll(cwd, "docs");
  const mb = git(cwd, "rev-parse", "HEAD");
  git(cwd, "checkout", "-q", "-b", "task");
  git(cwd, "rm", "-q", "-r", "docs");
  git(cwd, "commit", "-q", "-m", "drop docs");
  write(cwd, "docs", "one\ntwo\n");
  return mb;
}

/** Whether the process still reads a file with mode 000 (root does). */
function readsUnreadable(cwd) {
  const f = join(cwd, "f");
  chmodSync(f, 0o000);
  try {
    readFileSync(f);
    return true;
  } catch {
    return false;
  }
}

const row = (c, path) => {
  const r = c.files.find((f) => f.path === path);
  expect(r, `${path} not listed in ${JSON.stringify(c.files)}`).toBeTruthy();
  return r;
};
const paths = (c) => c.files.map((f) => f.path);
const linesOf = (d, kind) => d.hunks.flatMap((h) => h.lines).filter((l) => l.type === kind).map((l) => l.content);

describe("parity: task-changes", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  const made = [];

  const repo = (files) => {
    const cwd = baseRepo(files);
    made.push(cwd);
    return cwd;
  };
  const changes = async (cwd) => (await assertParity(dev, changesCall(cwd))).node;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
    for (const cwd of made) rmSync(cwd, { recursive: true, force: true });
  });

  it("target: stack parent over created-from over the default branch", async () => {
    const cwd = repo();
    git(cwd, "branch", "parent");
    git(cwd, "branch", "origin-ish");
    git(cwd, "checkout", "-q", "-b", "task");
    let c = await changes(cwd);
    expect(c.target).toEqual({ ref: "main", source: "default-branch" });
    git(cwd, "config", "branch.task.gitwandSource", "origin-ish");
    c = await changes(cwd);
    expect(c.target).toEqual({ ref: "origin-ish", source: "created-from" });
    git(cwd, "config", "branch.task.gitwandParent", "parent");
    c = await changes(cwd);
    expect(c.target).toEqual({ ref: "parent", source: "stack-parent" });
  });

  // Several fixture repos, each probed through both backends: the 20 s default is too tight under the full parallel suite.
  it("default branch: origin/HEAD, then main, then master, then the remote-tracking ref", async () => {
    // origin/HEAD names `trunk`, which wins over main.
    let cwd = repo();
    git(cwd, "branch", "trunk");
    addBareOrigin(cwd);
    git(cwd, "update-ref", "refs/remotes/origin/trunk", "main");
    git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    git(cwd, "checkout", "-q", "-b", "task");
    expect((await changes(cwd)).target).toEqual({ ref: "trunk", source: "default-branch" });

    // No main: master.
    cwd = repo();
    git(cwd, "branch", "-m", "main", "master");
    git(cwd, "checkout", "-q", "-b", "task");
    expect((await changes(cwd)).target).toEqual({ ref: "master", source: "default-branch" });

    // Only a remote-tracking branch: its remote ref.
    cwd = repo();
    addBareOrigin(cwd);
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "branch", "-D", "main");
    expect((await changes(cwd)).target).toEqual({ ref: "origin/main", source: "default-branch" });
  }, 60_000);

  it("upstream target: only for a branch that is its own target", async () => {
    const cwd = repo();
    addBareOrigin(cwd);
    git(cwd, "branch", "--set-upstream-to=origin/main", "main");
    commitFile(cwd, "unpushed.txt", "u1\nu2\n", "unpushed", tick++);
    write(cwd, "dirty.txt", "d\n");
    let c = await changes(cwd);
    expect(c.target).toEqual({ ref: "origin/main", source: "upstream" });
    expect(c.uncommittedOnly).toBe(false);
    expect(paths(c)).toEqual(["dirty.txt", "unpushed.txt"]);
    expect(row(c, "unpushed.txt").uncommitted).toBe(false);

    // No upstream: nothing to compare with.
    git(cwd, "branch", "--unset-upstream", "main");
    c = await changes(cwd);
    expect(c.target).toBeNull();
    expect(c.reason).toBe("no-target");
  });

  it("a missing target ref falls through to the next rule", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "config", "branch.task.gitwandSource", "gone");
    git(cwd, "config", "branch.task.gitwandParent", "also-gone");
    expect((await changes(cwd)).target).toEqual({ ref: "main", source: "default-branch" });
  });

  it("a detached HEAD lists the uncommitted changes, with the reason", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "--detach");
    write(cwd, "new.txt", "x\n");
    const c = await changes(cwd);
    expect(c.uncommittedOnly).toBe(true);
    expect(c.reason).toBe("detached");
    expect(c.target).toBeNull();
    expect(c.mergeBase).toBeNull();
    expect(c.diffBase).toBe(git(cwd, "rev-parse", "HEAD"));
    expect(row(c, "new.txt").status).toBe("A");
  });

  it("a rename on a detached HEAD is one row with its old path", async () => {
    const cwd = repo({ "a.txt": "one\ntwo\n" });
    git(cwd, "checkout", "-q", "--detach");
    git(cwd, "mv", "a.txt", "b.txt");
    write(cwd, "b.txt", "one\ntwo\nthree\n");
    const c = await changes(cwd);
    expect(c.uncommittedOnly).toBe(true);
    expect(paths(c)).not.toContain("a.txt");
    expect(row(c, "b.txt")).toMatchObject({ oldPath: "a.txt", additions: 1, deletions: 0 });
  });

  it("a copy on a detached HEAD is an addition, as diff -M lists it", async () => {
    const five = "one\ntwo\nthree\nfour\nfive\n";
    const cwd = repo({ "a.txt": five });
    git(cwd, "checkout", "-q", "--detach");
    git(cwd, "config", "status.renames", "copies");
    // Copy detection takes a modified file as a source.
    write(cwd, "c.txt", five);
    write(cwd, "a.txt", `${five}six\n`);
    git(cwd, "add", "-A");
    const c = await changes(cwd);
    expect(row(c, "c.txt")).toMatchObject({ status: "A", oldPath: null, additions: 5 });
  });

  it("renames off in config: a rename on a detached HEAD is still paired", async () => {
    const cwd = repo({ "a.txt": "one\ntwo\nthree\nfour\nfive\n" });
    git(cwd, "checkout", "-q", "--detach");
    git(cwd, "config", "status.renames", "false");
    git(cwd, "config", "diff.renames", "false");
    git(cwd, "mv", "a.txt", "b.txt");
    write(cwd, "b.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
    git(cwd, "add", "-A");
    const c = await changes(cwd);
    expect(paths(c)).toEqual(["b.txt"]);
    expect(row(c, "b.txt")).toMatchObject({ status: "R", oldPath: "a.txt", additions: 1, deletions: 0 });
  });

  const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}\n`).join("");

  it("status.renameLimit does not split two renames on a detached HEAD", async () => {
    const cwd = repo({ "a.txt": lines("a", 20), "b.txt": lines("b", 20) });
    git(cwd, "checkout", "-q", "--detach");
    git(cwd, "config", "status.renameLimit", "1");
    git(cwd, "mv", "a.txt", "a2.txt");
    git(cwd, "mv", "b.txt", "b2.txt");
    write(cwd, "a2.txt", `${lines("a", 20)}extra\n`);
    write(cwd, "b2.txt", `${lines("b", 20)}extra\n`);
    git(cwd, "add", "-A");
    const c = await changes(cwd);
    expect(paths(c)).toEqual(["a2.txt", "b2.txt"]);
    expect(row(c, "a2.txt")).toMatchObject({ status: "R", oldPath: "a.txt", additions: 1, deletions: 0, uncommitted: true });
    expect(row(c, "b2.txt")).toMatchObject({ status: "R", oldPath: "b.txt", additions: 1, deletions: 0, uncommitted: true });
  });

  it("a staged rename rewritten in the working tree is listed as diff -M HEAD sees it", async () => {
    const cwd = repo({ "a.txt": lines("a", 20) });
    git(cwd, "checkout", "-q", "--detach");
    git(cwd, "mv", "a.txt", "a2.txt");
    write(cwd, "a2.txt", lines("z", 31));
    const c = await changes(cwd);
    expect(paths(c)).toEqual(["a.txt", "a2.txt"]);
    expect(row(c, "a.txt")).toMatchObject({ status: "D", additions: 0, deletions: 20, uncommitted: true });
    expect(row(c, "a2.txt")).toMatchObject({ status: "A", oldPath: null, additions: 31, deletions: 0, uncommitted: true });
  });

  it("a file removed from the index and left identical on disk is not listed on a detached HEAD", async () => {
    const cwd = repo({ "f.txt": "one\ntwo\n" });
    git(cwd, "checkout", "-q", "--detach");
    git(cwd, "rm", "-q", "--cached", "f.txt");
    const c = await changes(cwd);
    expect(c.uncommittedOnly).toBe(true);
    expect(c.files).toEqual([]);
  });

  it("hostile config does not change the list on a detached HEAD", async () => {
    const cwd = repo({ "a.txt": lines("a", 20), "b.txt": lines("b", 20) });
    git(cwd, "checkout", "-q", "--detach");
    git(cwd, "mv", "a.txt", "a2.txt");
    git(cwd, "mv", "b.txt", "é b2.txt");
    write(cwd, "a2.txt", `${lines("a", 20)}extra\n`);
    write(cwd, "é b2.txt", `${lines("b", 20)}extra\n`);
    git(cwd, "add", "-A");
    write(cwd, "new.txt", "n\n");
    const clean = await changes(cwd);
    expect(clean.files.filter((f) => f.status === "R")).toHaveLength(2);
    for (const [k, v] of [
      ["status.renameLimit", "1"],
      ["diff.renames", "false"],
      ["status.renames", "copies"],
      ["diff.noprefix", "true"],
      ["color.ui", "always"],
    ]) {
      git(cwd, "config", k, v);
    }
    const hostile = await changes(cwd);
    expect(hostile).toEqual(clean);
  });

  it("detached: removed from the index and edited on disk is modified, with counts", async () => {
    const cwd = repo({ "f.txt": "one\ntwo\n" });
    git(cwd, "checkout", "-q", "--detach");
    git(cwd, "rm", "-q", "--cached", "f.txt");
    write(cwd, "f.txt", "one\ntwo\nthree\n");
    const c = await changes(cwd);
    expect(paths(c)).toEqual(["f.txt"]);
    expect(row(c, "f.txt")).toMatchObject({ status: "M", additions: 1, deletions: 0, uncommitted: true });
  });

  it("detached: a conflicted file is flagged, once", async () => {
    const cwd = repo({ "f.txt": "base\n" });
    git(cwd, "checkout", "-q", "-b", "other");
    commitFile(cwd, "f.txt", "theirs\n", "theirs", tick++);
    git(cwd, "checkout", "-q", "--detach", "main");
    commitFile(cwd, "f.txt", "ours\n", "ours", tick++);
    expect(() => git(cwd, "merge", "other")).toThrow();
    const c = await changes(cwd);
    expect(c.uncommittedOnly).toBe(true);
    expect(c.files.filter((f) => f.path === "f.txt")).toHaveLength(1);
    expect(row(c, "f.txt").conflicted).toBe(true);
  });

  it("detached: a tracked file named HEAD does not break the list", async () => {
    const cwd = repo({ HEAD: "h\n" });
    git(cwd, "checkout", "-q", "--detach");
    write(cwd, "HEAD", "h\nh2\n");
    expect(row(await changes(cwd), "HEAD").additions).toBe(1);
  });

  it.skipIf(WINDOWS)("a restored dangling symlink, or one to a directory, does not break the list", async () => {
    const restored = (target, backTo) => {
      const cwd = repo();
      symlinkSync(target, join(cwd, "l"));
      git(cwd, "add", "l");
      git(cwd, "commit", "-q", "-m", "link");
      git(cwd, "checkout", "-q", "-b", "task");
      git(cwd, "rm", "-q", "l");
      git(cwd, "commit", "-q", "-m", "drop link");
      symlinkSync(backTo, join(cwd, "l"));
      return cwd;
    };
    expect(paths(await changes(restored("missing", "missing")))).not.toContain("l");
    expect(row(await changes(restored("missing", "gone")), "l")).toMatchObject({ status: "M", additions: 1, deletions: 1 });
    const dir = restored("d", "d");
    mkdirSync(join(dir, "d"));
    expect(paths(await changes(dir))).not.toContain("l");
  }, 60_000);

  it.skipIf(WINDOWS)("a restored path that changed type is a typechange", async () => {
    // Same text, other type: same object id, still a `T` row.
    let cwd = repo();
    restoredTyped(cwd, "target", ">target");
    expect(row(await changes(cwd), "f")).toMatchObject({ status: "T", additions: 0, deletions: 0 });
    cwd = repo();
    restoredTyped(cwd, ">target", "target");
    expect(row(await changes(cwd), "f").status).toBe("T");
    cwd = repo();
    restoredTyped(cwd, ">a", ">b");
    expect(row(await changes(cwd), "f")).toMatchObject({ status: "M", additions: 1, deletions: 1 });
    cwd = repo();
    restoredTyped(cwd, "one\n", ">b");
    expect(row(await changes(cwd), "f").status).toBe("T");
    cwd = repo();
    restoredTyped(cwd, ">a", "two\n");
    expect(row(await changes(cwd), "f").status).toBe("T");
    cwd = repo();
    restoredTyped(cwd, "one\n", "two\n");
    expect(row(await changes(cwd), "f").status).toBe("M");
  }, 60_000);

  it.skipIf(WINDOWS)("core.symlinks off: a restored link back as a plain file is not a typechange", async () => {
    const cwd = repo();
    restoredTyped(cwd, ">target", "target");
    git(cwd, "config", "core.symlinks", "false");
    expect(paths(await changes(cwd))).not.toContain("f");
    write(cwd, "f", "other");
    expect(row(await changes(cwd), "f").status).toBe("M");
  }, 60_000);

  it.skipIf(WINDOWS)("a restored link to a directory, relative or absolute, is compared as text", async () => {
    let cwd = repo();
    restoredDirLink(cwd, "shared", ">shared2");
    expect(row(await changes(cwd), "docs")).toMatchObject({ status: "M", additions: 1, deletions: 1 });
    cwd = repo();
    restoredDirLink(cwd, join(cwd, "shared"), ">shared2");
    expect(row(await changes(cwd), "docs")).toMatchObject({ status: "M", additions: 1, deletions: 1 });
    cwd = repo();
    restoredDirLink(cwd, join(cwd, "shared"), "plain\n");
    expect(row(await changes(cwd), "docs").status).toBe("T");
    for (const t of [".", ".."]) {
      cwd = repo();
      restoredDirLink(cwd, t, ">shared2");
      expect(row(await changes(cwd), "docs").status, t).toBe("M");
    }
  }, 60_000);

  it("a directory replaced by a file is an addition, not a restored path", async () => {
    const cwd = repo();
    restoredTree(cwd);
    expect(row(await changes(cwd), "docs")).toMatchObject({ status: "A", additions: 2, deletions: 0 });
  });

  it.skipIf(WINDOWS)("an unreadable restored file keeps its row with no numbers", async () => {
    const cwd = repo();
    restoredTyped(cwd, "one\n", "two\n");
    if (readsUnreadable(cwd)) return;
    try {
      expect(row(await changes(cwd), "f")).toMatchObject({ status: "M", additions: 0, deletions: 0 });
    } finally {
      chmodSync(join(cwd, "f"), 0o644);
    }
  });

  it.skipIf(WINDOWS)("a regular file over a base link is the same typechange as before", async () => {
    const cwd = repo();
    restoredTyped(cwd, ">a", "one\ntwo\n");
    expect(row(await changes(cwd), "f")).toMatchObject({ status: "T", additions: 2, deletions: 1 });
  });

  it("a gitlink replaced by a file is a typechange, the list does not fail", async () => {
    const cwd = repo();
    restoredGitlink(cwd);
    expect(row(await changes(cwd), "sub")).toMatchObject({ status: "T", additions: 0, deletions: 0 });
  });

  it.skipIf(WINDOWS)("core.symlinks off: a real link replacing a file is a typechange", async () => {
    const cwd = repo();
    restoredTyped(cwd, "target", ">target");
    git(cwd, "config", "core.symlinks", "false");
    expect(row(await changes(cwd), "f").status).toBe("T");
  });

  it("a file named like the base id does not break the list", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "--detach");
    const head = git(cwd, "rev-parse", "HEAD");
    write(cwd, head, "x\n");
    write(cwd, "README.md", "# base\nmore\n");
    const c = await changes(cwd);
    expect(row(c, "README.md").additions).toBe(1);
    expect(row(c, head).status).toBe("A");
  });

  it("hostile config does not change the list", async () => {
    const cwd = repo({ "a.txt": "one\n", "f.txt": "x\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "mv", "a.txt", "é b.txt");
    commitAll(cwd, "rename");
    write(cwd, "f.txt", "x\ny\n");
    write(cwd, "new.txt", "n\n");
    const clean = await changes(cwd);
    for (const [k, v] of [
      ["diff.noprefix", "true"],
      ["diff.renames", "false"],
      ["diff.relative", "true"],
      ["color.ui", "always"],
      ["core.quotePath", "true"],
      ["diff.external", "echo EXTERNAL"],
      ["status.showUntrackedFiles", "no"],
      ["status.relativePaths", "true"],
    ]) {
      git(cwd, "config", k, v);
    }
    write(cwd, ".gitattributes", "*.txt diff=upper\n");
    git(cwd, "config", "diff.upper.textconv", "tr a-z A-Z <");
    const hostile = await changes(cwd);
    const strip = (c) => ({ ...c, files: c.files.filter((f) => f.path !== ".gitattributes") });
    expect(strip(hostile)).toEqual(strip(clean));
  });

  it("unrelated histories: no merge-base, the target is still reported", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "--orphan", "other");
    git(cwd, "rm", "-rfq", ".");
    commitFile(cwd, "o.txt", "o\n", "orphan", tick++);
    write(cwd, "dirty.txt", "d\n");
    git(cwd, "config", "branch.other.gitwandSource", "main");
    const c = await changes(cwd);
    expect(c.reason).toBe("no-merge-base");
    expect(c.target.ref).toBe("main");
    expect(c.mergeBase).toBeNull();
    expect(c.diffBase).toBe(git(cwd, "rev-parse", "HEAD"));
    expect(paths(c)).toEqual(["dirty.txt"]);
  });

  it("no target at all: the uncommitted changes, with the reason", async () => {
    const cwd = repo();
    write(cwd, "dirty.txt", "d\n");
    const c = await changes(cwd);
    expect(c.reason).toBe("no-target");
    expect(c.mergeBase).toBeNull();
    expect(c.diffBase).toBe(git(cwd, "rev-parse", "HEAD"));
    expect(paths(c)).toEqual(["dirty.txt"]);
  });

  it("a branch tracking its upstream with no default branch is no-target", async () => {
    const cwd = repo();
    addBareOrigin(cwd);
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "push", "-q", "origin", "task");
    git(cwd, "branch", "--set-upstream-to=origin/task", "task");
    git(cwd, "branch", "-D", "main");
    git(cwd, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    git(cwd, "update-ref", "-d", "refs/remotes/origin/main");
    write(cwd, "dirty.txt", "d\n");
    const c = await changes(cwd);
    expect(c.uncommittedOnly).toBe(true);
    expect(c.reason).toBe("no-target");
    expect(c.target).toBeNull();
  });

  it("an unborn HEAD with a staged and an untracked file is no-target", async () => {
    const cwd = mkTempRepo("gw-parity-task-changes-unborn-");
    made.push(cwd);
    write(cwd, "staged.txt", "s\n");
    git(cwd, "add", "staged.txt");
    write(cwd, "loose.txt", "1\n2\n3\n");
    const c = await changes(cwd);
    expect(c.reason).toBe("no-target");
    expect(c.mergeBase).toBeNull();
    expect(c.diffBase).toBeNull();
    expect("diffBase" in c).toBe(true);
    expect(paths(c)).toEqual(["loose.txt", "staged.txt"]);
    expect([row(c, "loose.txt").status, row(c, "loose.txt").additions]).toEqual(["A", 3]);
    expect([row(c, "staged.txt").status, row(c, "staged.txt").additions]).toEqual(["A", 0]);
  });

  it("committed, staged, unstaged, untracked and deleted files", async () => {
    const cwd = repo({ "staged.txt": "1\n", "unstaged.txt": "1\n", "gone.txt": "1\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    commitFile(cwd, "committed.txt", "a\nb\n", "work", tick++);
    write(cwd, "staged.txt", "1\n2\n");
    git(cwd, "add", "staged.txt");
    write(cwd, "unstaged.txt", "1\n2\n3\n");
    rmSync(join(cwd, "gone.txt"));
    write(cwd, "untracked.txt", "u\n");
    const c = await changes(cwd);
    expect(paths(c)).toEqual(["committed.txt", "gone.txt", "staged.txt", "unstaged.txt", "untracked.txt"]);
    expect(c.mergeBase).toBe(git(cwd, "rev-parse", "main"));
    expect(c.diffBase).toBe(c.mergeBase);
    expect(row(c, "committed.txt")).toMatchObject({ status: "A", uncommitted: false, additions: 2 });
    expect(row(c, "staged.txt")).toMatchObject({ status: "M", uncommitted: true, additions: 1 });
    expect(row(c, "unstaged.txt")).toMatchObject({ uncommitted: true, additions: 2 });
    expect(row(c, "gone.txt")).toMatchObject({ status: "D", uncommitted: true });
    expect(row(c, "untracked.txt")).toMatchObject({ status: "A", uncommitted: true });
  });

  it("a rename is one row with its old path", async () => {
    const cwd = repo({ "a.txt": "one\ntwo\nthree\nfour\nfive\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "mv", "a.txt", "b.txt");
    write(cwd, "b.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
    commitAll(cwd, "rename");
    const c = await changes(cwd);
    expect(c.files).toHaveLength(1);
    expect(c.files[0]).toMatchObject({ status: "R", path: "b.txt", oldPath: "a.txt", additions: 1, deletions: 0 });
  });

  it("a binary file is flagged with zero counts", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    writeFileSync(join(cwd, "img.bin"), Buffer.from([0, 159, 146, 150, 0, 1, 2]));
    commitAll(cwd, "bin");
    const f = row(await changes(cwd), "img.bin");
    expect([f.binary, f.additions, f.deletions]).toEqual([true, 0, 0]);
  });

  it("a conflicted file is flagged, once", async () => {
    const cwd = repo({ "c.txt": "base\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    commitFile(cwd, "c.txt", "task\n", "task side", tick++);
    git(cwd, "checkout", "-q", "main");
    commitFile(cwd, "c.txt", "main\n", "main side", tick++);
    git(cwd, "checkout", "-q", "task");
    expect(() => git(cwd, "merge", "main")).toThrow();
    const c = await changes(cwd);
    expect(row(c, "c.txt")).toMatchObject({ conflicted: true, uncommitted: true });
    expect(c.files.filter((f) => f.path === "c.txt")).toHaveLength(1);
  });

  it("odd paths survive", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    const names = ["sp ace.txt", "é.txt", "dir with space/ü \"q\".txt"];
    if (!WINDOWS) names.push("q\"uote.txt", "new\nline.txt", "tab\there.txt");
    for (const n of names) write(cwd, n, "x\n");
    commitAll(cwd, "odd");
    write(cwd, "untracked é.txt", "y\n");
    names.push("untracked é.txt");
    const c = await changes(cwd);
    for (const n of names) {
      const hits = c.files.filter((f) => f.path === n);
      expect(hits, n).toHaveLength(1);
      expect(hits[0].status, n).toBe("A");
    }
  });

  it("ignored files are not listed", async () => {
    const cwd = repo({ ".gitignore": "*.log\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    write(cwd, "debug.log", "noise\n");
    write(cwd, "real.txt", "x\n");
    const c = await changes(cwd);
    expect(paths(c)).toEqual(["real.txt"]);
  });

  it("untracked files count their lines, in both modes", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    write(cwd, "three.txt", "a\nb\nc\n");
    write(cwd, "unterminated.txt", "a\nb");
    write(cwd, "empty.txt", "");
    writeFileSync(join(cwd, "bin.dat"), Buffer.from([1, 0, 2]));
    let c = await changes(cwd);
    expect(row(c, "three.txt").additions).toBe(3);
    expect(row(c, "unterminated.txt").additions).toBe(2);
    expect(row(c, "empty.txt").additions).toBe(0);
    expect(row(c, "bin.dat")).toMatchObject({ binary: true, additions: 0, deletions: 0 });

    git(cwd, "checkout", "-q", "--detach");
    c = await changes(cwd);
    expect(c.uncommittedOnly).toBe(true);
    expect(row(c, "three.txt").additions).toBe(3);
    expect(row(c, "bin.dat").binary).toBe(true);
  });

  it("a NUL byte past the first 8000 bytes does not make a file binary", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    const late = Buffer.concat([Buffer.alloc(8000, 0x61), Buffer.from([0x0a, 0, 0x0a])]);
    writeFileSync(join(cwd, "late-nul.dat"), late);
    const early = Buffer.concat([Buffer.alloc(7999, 0x61), Buffer.from([0, 0x0a])]);
    writeFileSync(join(cwd, "early-nul.dat"), early);
    const c = await changes(cwd);
    expect(row(c, "late-nul.dat").binary).toBe(false);
    expect(row(c, "early-nul.dat").binary).toBe(true);
  });

  it("the list is capped at 5,000 rows, sorted before the cut", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    for (let i = 0; i < 5001; i++) write(cwd, `many/f${String(i).padStart(5, "0")}.txt`, "x\n");
    const c = await changes(cwd);
    expect(c.files).toHaveLength(5000);
    expect(c.truncated).toBe(true);
    expect(c.files[0]).toMatchObject({ path: "many/f00000.txt", additions: 1 });
    expect(c.files.at(-1).path).toBe("many/f04999.txt");
  }, 60_000);

  it.skipIf(WINDOWS)("an untracked symlink counts one addition", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    symlinkSync("README.md", join(cwd, "link"));
    const l = row(await changes(cwd), "link");
    expect([l.status, l.additions, l.binary]).toEqual(["A", 1, false]);
  });

  it("a staged rename that git status pairs marks the old path uncommitted", async () => {
    const cwd = repo({ "a.txt": "one\ntwo\nthree\nfour\nfive\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    commitFile(cwd, "a.txt", "x1\nx2\nx3\nx4\nx5\nx6\n", "rewrite", tick++);
    git(cwd, "mv", "a.txt", "b.txt");
    const c = await changes(cwd);
    expect(row(c, "a.txt")).toMatchObject({ status: "D", uncommitted: true });
    expect(row(c, "b.txt").uncommitted).toBe(true);
  });

  it("deleted by a task commit and untracked again is modified, with exact counts", async () => {
    const cwd = repo({ "f.txt": "old\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "rm", "-q", "f.txt");
    git(cwd, "commit", "-q", "-m", "drop f");
    write(cwd, "f.txt", "new1\nnew2\nnew3\n");
    const c = await changes(cwd);
    expect(row(c, "f.txt")).toMatchObject({ status: "M", uncommitted: true, additions: 3, deletions: 1 });
    expect(c.files.filter((f) => f.path === "f.txt")).toHaveLength(1);
  });

  it("deleted and restored identically: not listed", async () => {
    const cwd = repo({ "f.txt": "same\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "rm", "-q", "f.txt");
    git(cwd, "commit", "-q", "-m", "drop f");
    write(cwd, "f.txt", "same\n");
    write(cwd, "other.txt", "o\n");
    const c = await changes(cwd);
    expect(paths(c)).toEqual(["other.txt"]);
  });

  it("deleted and restored edited: exact counts against the base blob", async () => {
    const cwd = repo({ "f.txt": "a\nb\nc\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "rm", "-q", "f.txt");
    git(cwd, "commit", "-q", "-m", "drop f");
    write(cwd, "f.txt", "a\nB\nc\nd\n");
    const f = row(await changes(cwd), "f.txt");
    expect([f.status, f.uncommitted, f.additions, f.deletions, f.binary]).toEqual(["M", true, 2, 1, false]);
  });

  it.skipIf(WINDOWS)("deleted and restored identically but executable: not listed", async () => {
    const cwd = repo({ "run.sh": "#!/bin/sh\necho hi\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "rm", "-q", "run.sh");
    git(cwd, "commit", "-q", "-m", "drop script");
    write(cwd, "run.sh", "#!/bin/sh\necho hi\n");
    chmodSync(join(cwd, "run.sh"), 0o755);
    write(cwd, "other.txt", "o\n");
    const c = await changes(cwd);
    expect(paths(c)).toEqual(["other.txt"]);
  });

  it.skipIf(WINDOWS)("a file replaced by a symlink is a type change", async () => {
    const cwd = repo({ "f.txt": "one\ntwo\nthree\n" });
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "rm", "-q", "f.txt");
    symlinkSync("README.md", join(cwd, "f.txt"));
    git(cwd, "add", "f.txt");
    git(cwd, "commit", "-q", "-m", "link");
    expect(row(await changes(cwd), "f.txt").status).toBe("T");
  });

  it("a plain repo with nothing changed: an empty list", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "task");
    const c = await changes(cwd);
    expect(c.files).toEqual([]);
    expect(c.uncommittedOnly).toBe(false);
  });

  /** Both backends refuse, with the same message, and the dev route answers `status`. */
  async function assertBothRefuse(call, messagePart, status) {
    const probe = runProbe(call.command, call.args);
    expect(probe.ok).toBe(false);
    const res = await dev.fetch(call.httpPath);
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.error).toBe(probe.error);
    expect(body.error).toContain(messagePart);
  }

  it("both refuse a cwd that is not a directory of a repository", async () => {
    await assertBothRefuse(changesCall("relative/path"), "cwd must be absolute", 400);
    await assertBothRefuse(changesCall("   "), "cwd must not be empty", 400);
  });

  it("both refuse a cwd that does not exist (the OS wording differs, the rest does not)", async () => {
    const call = changesCall(join(tmpdir(), "gw-parity-no-such-dir-xyz"));
    const probe = runProbe(call.command, call.args);
    expect(probe.ok).toBe(false);
    const res = await dev.fetch(call.httpPath);
    expect(res.status).toBe(400);
    const { error } = await res.json();
    for (const message of [probe.error, error]) {
      expect(message).toContain("cwd does not resolve");
    }
  });

  it("a directory that is not a repository is a git error in both", async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "gw-parity-task-changes-plain-")));
    made.push(plain);
    await assertBothRefuse(changesCall(plain), "git status failed", 500);
  });
});

describe("parity: task-file-diff", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  const made = [];

  /** A repo whose `main` holds `f.txt`, on a `task` branch cut from it; `mb` is the fork point. */
  function taskRepo() {
    const cwd = baseRepo({ "f.txt": "one\ntwo\nthree\n" });
    made.push(cwd);
    const mb = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "-q", "-b", "task");
    return { cwd, mb };
  }

  const diff = async (cwd, mb, path, oldPath) => (await assertParity(dev, diffCall(cwd, path, mb, oldPath))).node;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
    for (const cwd of made) rmSync(cwd, { recursive: true, force: true });
  });

  async function assertBothRefuse(call, messagePart, status) {
    const probe = runProbe(call.command, call.args);
    expect(probe.ok).toBe(false);
    const res = await dev.fetch(call.httpPath);
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.error).toBe(probe.error);
    expect(body.error).toContain(messagePart);
  }

  it("a committed-only file", async () => {
    const { cwd, mb } = taskRepo();
    commitFile(cwd, "f.txt", "one\nTWO\nthree\n", "edit", tick++);
    const d = await diff(cwd, mb, "f.txt");
    expect(linesOf(d, "add")).toEqual(["TWO"]);
    expect(linesOf(d, "delete")).toEqual(["two"]);
    expect(d.path).toBe("f.txt");
  });

  it("an uncommitted-only file", async () => {
    const { cwd, mb } = taskRepo();
    write(cwd, "f.txt", "one\ntwo\nthree\nfour\n");
    const d = await diff(cwd, mb, "f.txt");
    expect(linesOf(d, "add")).toEqual(["four"]);
    expect(linesOf(d, "delete")).toEqual([]);
  });

  it("commits and the working tree are one patch", async () => {
    const { cwd, mb } = taskRepo();
    const tail = Array.from({ length: 17 }, (_, i) => `${i + 4}\n`).join("");
    commitFile(cwd, "f.txt", `one\ntwo\nthree\n${tail}`, "commit", tick++);
    write(cwd, "f.txt", `one\ntwo\nthree\n${tail}unsaved\n`);
    const added = linesOf(await diff(cwd, mb, "f.txt"), "add");
    expect(added).toContain("4");
    expect(added).toContain("unsaved");
  });

  it("a renamed file carries its old path", async () => {
    const cwd = baseRepo();
    made.push(cwd);
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    commitFile(cwd, "a", body, "a", tick++);
    const mb = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "mv", "a", "b");
    write(cwd, "b", `${body}extra\n`);
    const d = await diff(cwd, mb, "b", "a");
    expect(d.status).toBe("renamed");
    expect(d.oldPath).toBe("a");
    expect(linesOf(d, "add")).toEqual(["extra"]);
  });

  it("a deleted file is all removals", async () => {
    const { cwd, mb } = taskRepo();
    git(cwd, "rm", "-q", "f.txt");
    git(cwd, "commit", "-q", "-m", "drop");
    const d = await diff(cwd, mb, "f.txt");
    expect(d.status).toBe("deleted");
    expect(linesOf(d, "delete")).toEqual(["one", "two", "three"]);
    expect(linesOf(d, "add")).toEqual([]);
  });

  it("an untracked file is a whole-file addition", async () => {
    const { cwd, mb } = taskRepo();
    write(cwd, "new.txt", "x\ny\n");
    const d = await diff(cwd, mb, "new.txt");
    expect(d.status).toBe("added");
    expect(linesOf(d, "add")).toEqual(["x", "y"]);
  });

  it("a binary file is flagged, with no hunks", async () => {
    const { cwd, mb } = taskRepo();
    writeFileSync(join(cwd, "b.bin"), Buffer.from([0, 1, 2, 0, 3]));
    git(cwd, "add", "b.bin");
    const d = await diff(cwd, mb, "b.bin");
    expect(d.binary).toBe(true);
    expect(d.hunks).toEqual([]);
  });

  it("an untracked binary file is flagged too", async () => {
    const { cwd, mb } = taskRepo();
    writeFileSync(join(cwd, "u.bin"), Buffer.from([0, 1, 2, 0, 3]));
    const d = await diff(cwd, mb, "u.bin");
    expect(d.binary).toBe(true);
  });

  it("a diff over 5 MiB is truncated, tracked or not", async () => {
    const { cwd, mb } = taskRepo();
    const big = "0123456789abcdef\n".repeat((5 * 1024 * 1024) / 16 + 1000);
    commitFile(cwd, "big.txt", big, "big", tick++);
    let d = await diff(cwd, mb, "big.txt");
    expect(d.truncatedFromBytes).toBeGreaterThan(5 * 1024 * 1024);
    write(cwd, "big2.txt", big);
    d = await diff(cwd, mb, "big2.txt");
    expect(d.truncatedFromBytes).toBeGreaterThan(5 * 1024 * 1024);
  }, 60_000);

  it("awkward paths, and a directory is refused", async () => {
    const { cwd, mb } = taskRepo();
    commitFile(cwd, "dir with space/é \"q\".txt", "a\n", "odd", tick++);
    write(cwd, "dir with space/é \"q\".txt", "a\nb\n");
    write(cwd, "dir with space/new é.txt", "n\n");
    expect(linesOf(await diff(cwd, mb, "dir with space/é \"q\".txt"), "add")).toEqual(["a", "b"]);
    expect(linesOf(await diff(cwd, mb, "dir with space/new é.txt"), "add")).toEqual(["n"]);
    await assertBothRefuse(diffCall(cwd, "dir with space/", mb), "directory", 400);
  });

  it("deleted by a task commit and back on disk: diffed against the base", async () => {
    const { cwd, mb } = taskRepo();
    git(cwd, "rm", "-q", "f.txt");
    git(cwd, "commit", "-q", "-m", "drop");
    write(cwd, "f.txt", "one\nTWO\nthree\nfour\n");
    const d = await diff(cwd, mb, "f.txt");
    expect(d.status).toBe("modified");
    expect(linesOf(d, "add")).toEqual(["TWO", "four"]);
    expect(linesOf(d, "delete")).toEqual(["two"]);
    // Restored identically: nothing to show.
    write(cwd, "f.txt", "one\ntwo\nthree\n");
    expect((await diff(cwd, mb, "f.txt")).hunks).toEqual([]);
  });

  it("a restored file that is binary", async () => {
    const cwd = baseRepo();
    made.push(cwd);
    writeFileSync(join(cwd, "r.bin"), Buffer.from([0, 1, 2, 3]));
    git(cwd, "add", "r.bin");
    git(cwd, "commit", "-q", "-m", "bin");
    const mb = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "-q", "-b", "task");
    git(cwd, "rm", "-q", "r.bin");
    git(cwd, "commit", "-q", "-m", "drop");
    writeFileSync(join(cwd, "r.bin"), Buffer.from([0, 9, 9, 9, 9]));
    const d = await diff(cwd, mb, "r.bin");
    expect(d.status).toBe("modified");
    expect(d.binary).toBe(true);
  });

  it("glob characters in a name diff only that file", async () => {
    const { cwd } = taskRepo();
    commitFile(cwd, "[ab].txt", "x\n", "glob", tick++);
    commitFile(cwd, "a.txt", "x\n", "a", tick++);
    commitFile(cwd, "b.txt", "x\n", "b", tick++);
    const base = git(cwd, "rev-parse", "HEAD");
    for (const f of ["[ab].txt", "a.txt", "b.txt"]) write(cwd, f, `x\nchanged ${f}\n`);
    expect(linesOf(await diff(cwd, base, "[ab].txt"), "add")).toEqual(["changed [ab].txt"]);
  });

  it("an untracked glob name is detected as untracked", async () => {
    const { cwd } = taskRepo();
    commitFile(cwd, "a.txt", "tracked\n", "a", tick++);
    const mb = git(cwd, "rev-parse", "HEAD");
    write(cwd, "[ab].txt", "new\n");
    const d = await diff(cwd, mb, "[ab].txt");
    expect(d.status).toBe("added");
    expect(linesOf(d, "add")).toEqual(["new"]);
  });

  it("an old path git does not pair falls back to the path alone", async () => {
    const { cwd } = taskRepo();
    commitFile(cwd, "old.txt", "completely\ndifferent\ncontent\nhere\n", "old", tick++);
    const mb = git(cwd, "rev-parse", "HEAD");
    git(cwd, "rm", "-q", "old.txt");
    write(cwd, "new.txt", "nothing\nin\ncommon\nat all\n");
    git(cwd, "add", "new.txt");
    const d = await diff(cwd, mb, "new.txt", "old.txt");
    expect(d.status).toBe("added");
    expect(linesOf(d, "add")).toEqual(["nothing", "in", "common", "at all"]);
    expect(linesOf(d, "delete")).toEqual([]);
    expect(d.oldPath).toBeUndefined();
  });

  it.skipIf(WINDOWS)("a file replaced by a symlink is a typechange", async () => {
    const { cwd, mb } = taskRepo();
    git(cwd, "rm", "-q", "f.txt");
    symlinkSync("README.md", join(cwd, "f.txt"));
    git(cwd, "add", "f.txt");
    git(cwd, "commit", "-q", "-m", "link");
    const d = await diff(cwd, mb, "f.txt");
    expect(d.status).toBe("typechange");
    expect(linesOf(d, "delete")).toEqual(["one", "two", "three"]);
    expect(linesOf(d, "add")).toEqual(["README.md"]);
  });

  it("an untracked directory without a slash is an error from git, in both", async () => {
    const { cwd, mb } = taskRepo();
    write(cwd, "dir/inner.txt", "x\n");
    await assertBothRefuse(diffCall(cwd, "dir", mb), "git diff failed", 500);
  });

  it("odd paths: quotes, tabs, newlines and non-ASCII names", async () => {
    const { cwd, mb } = taskRepo();
    const names = ["sp ace.txt", "é.txt"];
    if (!WINDOWS) names.push("q\"uote.txt", "new\nline.txt", "tab\there.txt");
    for (const n of names) write(cwd, n, "x\n");
    commitAll(cwd, "odd");
    for (const n of names) write(cwd, n, "x\ny\n");
    write(cwd, "untracked é.txt", "u\n");
    for (const n of [...names, "untracked é.txt"]) {
      const d = await diff(cwd, mb, n);
      expect(d.path).toBe(n);
      expect(linesOf(d, "add").length, n).toBeGreaterThan(0);
    }
  });

  it("hostile patch config does not change the diff", async () => {
    const { cwd, mb } = taskRepo();
    commitFile(cwd, "f.txt", "one\nTWO\nthree\n", "edit", tick++);
    write(cwd, "f.txt", "one\nTWO\nthree\nfour\n");
    write(cwd, "é new.txt", "n\n");
    const clean = [await diff(cwd, mb, "f.txt"), await diff(cwd, mb, "é new.txt")];
    for (const [k, v] of [
      ["diff.noprefix", "true"],
      ["diff.mnemonicPrefix", "true"],
      ["diff.srcPrefix", "SRC/"],
      ["diff.dstPrefix", "DST/"],
      ["color.ui", "always"],
      ["color.diff", "always"],
      ["core.quotePath", "true"],
      ["diff.external", "echo EXTERNAL"],
      ["diff.submodule", "log"],
    ]) {
      git(cwd, "config", k, v);
    }
    write(cwd, ".gitattributes", "*.txt diff=upper\n");
    git(cwd, "config", "diff.upper.textconv", "tr a-z A-Z <");
    const hostile = [await diff(cwd, mb, "f.txt"), await diff(cwd, mb, "é new.txt")];
    expect(hostile).toEqual(clean);
  });

  it("a CRLF file: lines carry no carriage return", async () => {
    // No line-ending conversion, whatever the user's or system config
    // (Git for Windows sets `core.autocrlf`): the `\r` must reach the parser.
    const cwd = mkTempRepo("gw-parity-task-changes-");
    mkdirSync(join(cwd, ".git", "info"), { recursive: true });
    writeFileSync(join(cwd, ".git", "info", "attributes"), "* -text\n");
    commitFile(cwd, "w.txt", "a\r\nb\r\n", "w", tick++);
    made.push(cwd);
    const mb = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "-q", "-b", "task");
    write(cwd, "w.txt", "a\r\nB\r\n");
    // git does send the `\r`: the parser is what drops it.
    expect(git(cwd, "diff", mb, "--", "w.txt")).toContain("-b\r\n");
    const d = await diff(cwd, mb, "w.txt");
    expect(linesOf(d, "delete")).toEqual(["b"]);
    expect(linesOf(d, "add")).toEqual(["B"]);
    expect(linesOf(d, "context")).toEqual(["a"]);
  });

  it.skipIf(WINDOWS)("a restored dangling symlink is diffed against the base", async () => {
    const { cwd } = taskRepo();
    symlinkSync("missing", join(cwd, "l"));
    git(cwd, "add", "l");
    git(cwd, "commit", "-q", "-m", "link");
    const mb = git(cwd, "rev-parse", "HEAD");
    git(cwd, "rm", "-q", "l");
    git(cwd, "commit", "-q", "-m", "drop link");
    symlinkSync("gone", join(cwd, "l"));
    const d = await diff(cwd, mb, "l");
    expect(d.status).toBe("modified");
    expect(linesOf(d, "delete")).toEqual(["missing"]);
    expect(linesOf(d, "add")).toEqual(["gone"]);
  });

  it.skipIf(WINDOWS)("a restored path that changed type is a typechange, a link against a link is modified", async () => {
    const cases = [
      [">a", ">b", "modified", "M"],
      ["one\n", ">b", "typechange", "T"],
      [">a", "two\n", "typechange", "T"],
      ["target", ">target", "typechange", "T"],
      [">target", "target", "typechange", "T"],
      ["one\n", "two\n", "modified", "M"],
    ];
    for (const [base, back, status, letter] of cases) {
      const cwd = baseRepo();
      made.push(cwd);
      const mb = restoredTyped(cwd, base, back);
      const d = await diff(cwd, mb, "f");
      expect(d.status, `${base} -> ${back}`).toBe(status);
      const c = (await assertParity(dev, changesCall(cwd))).node;
      expect(row(c, "f").status, `${base} -> ${back}`).toBe(letter);
    }
    // Link to link: one modified section, the link texts compared.
    const cwd = baseRepo();
    made.push(cwd);
    const mb = restoredTyped(cwd, ">a", ">b");
    const d = await diff(cwd, mb, "f");
    expect(linesOf(d, "delete")).toEqual(["a"]);
    expect(linesOf(d, "add")).toEqual(["b"]);
  }, 60_000);

  it.skipIf(WINDOWS)("a restored link to a directory is diffed as link text", async () => {
    const cwd = baseRepo();
    made.push(cwd);
    const mb = restoredDirLink(cwd, "shared", ">shared2");
    const d = await diff(cwd, mb, "docs");
    expect(d.status).toBe("modified");
    expect(linesOf(d, "delete")).toEqual(["shared"]);
    expect(linesOf(d, "add")).toEqual(["shared2"]);
  });

  it("a directory replaced by a file is a whole-file addition, as the list says", async () => {
    const cwd = baseRepo();
    made.push(cwd);
    const mb = restoredTree(cwd);
    const d = await diff(cwd, mb, "docs");
    expect(d.status).toBe("added");
    expect(linesOf(d, "add")).toEqual(["one", "two"]);
    expect(linesOf(d, "delete")).toEqual([]);
  });

  it.skipIf(WINDOWS)("a regular file over a base link is a typechange against the link text", async () => {
    const cwd = baseRepo();
    made.push(cwd);
    const mb = restoredTyped(cwd, ">a", "one\ntwo\n");
    const d = await diff(cwd, mb, "f");
    expect(d.status).toBe("typechange");
    expect(linesOf(d, "delete")).toEqual(["a"]);
    expect(linesOf(d, "add")).toEqual(["one", "two"]);
  });

  it.skipIf(WINDOWS)("an unreadable restored file is an error in the diff, the same in both", async () => {
    const cwd = baseRepo();
    made.push(cwd);
    const mb = restoredTyped(cwd, "one\n", "two\n");
    if (readsUnreadable(cwd)) return;
    try {
      await assertBothRefuse(diffCall(cwd, "f", mb), "hash-object", 500);
    } finally {
      chmodSync(join(cwd, "f"), 0o644);
    }
  });

  it("a restored gitlink is a typechange with no hunks", async () => {
    const cwd = baseRepo();
    made.push(cwd);
    const mb = restoredGitlink(cwd);
    const d = await diff(cwd, mb, "sub");
    expect(d.status).toBe("typechange");
    expect(d.hunks).toEqual([]);
  });

  it("both refuse a merge base that is not a full object id", async () => {
    const { cwd } = taskRepo();
    for (const bad of ["HEAD; rm", "HEAD", "--output=x", "abc", ""]) {
      await assertBothRefuse(diffCall(cwd, "f.txt", bad), "invalid merge base", 400);
    }
  });

  it("both refuse a path outside the repository, or the root itself", async () => {
    const { cwd, mb } = taskRepo();
    await assertBothRefuse(diffCall(cwd, "../x", mb), "path escapes cwd", 400);
    await assertBothRefuse(diffCall(cwd, "f.txt", mb, "../x"), "path escapes cwd", 400);
    await assertBothRefuse(diffCall(cwd, ".", mb), "repository root", 400);
    await assertBothRefuse(diffCall(cwd, "f.txt", mb, ""), "path must not be empty", 400);
  });

  it("both refuse an unreadable merge base as a git error, not an empty diff", async () => {
    const { cwd } = taskRepo();
    const unknown = "0".repeat(40);
    await assertBothRefuse(diffCall(cwd, "f.txt", unknown), "git diff failed", 500);
  });

  it("both refuse a cwd that is not a repository directory", async () => {
    await assertBothRefuse(diffCall("relative/path", "f.txt", "0".repeat(40)), "cwd must be absolute", 400);
  });

  it("the diff of every row the list reports, listed like the viewer does", async () => {
    const { cwd } = taskRepo();
    commitFile(cwd, "keep.txt", "k1\nk2\nk3\nk4\nk5\nk6\n", "keep", tick++);
    git(cwd, "checkout", "-q", "main");
    git(cwd, "merge", "-q", "--ff-only", "task");
    git(cwd, "checkout", "-q", "-b", "task2");
    commitFile(cwd, "keep.txt", "k1\nK2\nk3\nk4\nk5\nk6\n", "edit", tick++);
    write(cwd, "wip.txt", "w\n");
    git(cwd, "mv", "f.txt", "g.txt");
    const list = (await assertParity(dev, changesCall(cwd))).node;
    expect(list.mergeBase).toMatch(/^[0-9a-f]{40}$/);
    expect(list.files.length).toBeGreaterThan(1);
    for (const f of list.files) {
      const d = await diff(cwd, list.mergeBase, f.path, f.oldPath ?? undefined);
      expect(d.path).toBe(f.path);
    }
  });

  const listRow = async (cwd, path) => {
    const list = (await assertParity(dev, changesCall(cwd))).node;
    return list.files.find((f) => f.path === path);
  };

  it("a committed file the task untracked and gitignored is a deletion, in the list and the diff", async () => {
    const { cwd, mb } = taskRepo();
    git(cwd, "rm", "-q", "--cached", "f.txt");
    write(cwd, ".gitignore", "f.txt\n");
    git(cwd, "add", ".gitignore");
    git(cwd, "commit", "-q", "-m", "ignore f");
    const row = await listRow(cwd, "f.txt");
    expect([row.status, row.deletions]).toEqual(["D", 3]);
    const d = await diff(cwd, mb, "f.txt");
    expect(d.status).toBe("deleted");
    expect(linesOf(d, "delete")).toEqual(["one", "two", "three"]);
  });

  describe("a rename source recreated", () => {
    const check = async (cwd, mb) => {
      const row = await listRow(cwd, "f.txt");
      const d = await diff(cwd, mb, "f.txt");
      expect(d.status).toBe("modified");
      expect(row.status).toBe("M");
      expect([row.additions, row.deletions]).toEqual([linesOf(d, "add").length, linesOf(d, "delete").length]);
      expect([row.additions, row.deletions]).toEqual([1, 3]);
      const g = await listRow(cwd, "g.txt");
      expect([g.status, g.oldPath]).toEqual(["R", "f.txt"]);
    };

    it("on a branch", async () => {
      const { cwd, mb } = taskRepo();
      git(cwd, "mv", "f.txt", "g.txt");
      git(cwd, "commit", "-q", "-m", "mv");
      write(cwd, "f.txt", "new\n");
      await check(cwd, mb);
    });

    it("on a detached HEAD", async () => {
      const cwd = baseRepo({ "f.txt": "one\ntwo\nthree\n" });
      made.push(cwd);
      git(cwd, "checkout", "-q", "--detach");
      git(cwd, "mv", "f.txt", "g.txt");
      write(cwd, "f.txt", "new\n");
      await check(cwd, git(cwd, "rev-parse", "HEAD"));
    });
  });

  it.skipIf(WINDOWS)("an untracked link to a directory is added with its text, not an error", async () => {
    const { cwd, mb } = taskRepo();
    write(cwd, "d/x.txt", "x\n");
    commitAll(cwd, "d");
    symlinkSync("d", join(cwd, "lnk"));
    const row = await listRow(cwd, "lnk");
    expect([row.status, row.additions]).toEqual(["A", 1]);
    const d = await diff(cwd, mb, "lnk");
    expect(d.status).toBe("added");
    expect(d.path).toBe("lnk");
    expect(linesOf(d, "add")).toEqual(["d"]);
    symlinkSync("f.txt", join(cwd, "lf"));
    expect(linesOf(await diff(cwd, mb, "lf"), "add")).toEqual(["f.txt"]);
  });
});
