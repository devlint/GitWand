/**
 * Parity tests — `repo_identity_key` and `git_committer_ident` (Rust,
 * `commands/identity.rs`) vs `dev-identity.mjs`, and what they are for: a
 * commit made in a linked worktree is by the person it announced.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";
import { mkTempRepo } from "./fixtures.mjs";

describe("parity: identity", () => {
  let dev, cwd, task, link;
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8" }).trim();

  beforeAll(async () => {
    dev = await startDevServer();
    cwd = mkTempRepo("gw-parity-identity-");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "base");
    task = `${cwd}-task`;
    git(cwd, "worktree", "add", "-q", "-b", "task", task);
    link = `${cwd}-link`;
    symlinkSync(cwd, link);
  });
  afterAll(async () => {
    await dev?.stop();
    for (const p of [link, task, cwd]) if (p) rmSync(p, { recursive: true, force: true });
  });

  /** The answer of both backends, which must be one. */
  async function both(command, args) {
    const res = await dev.fetch(`/api/${command.replaceAll("_", "-")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const node = await res.json();
    const rust = runProbe("command-parity", { command, args });
    expect(node).toEqual("value" in rust ? rust.value : rust);
    return node;
  }

  it("every way into a repository has one key", async () => {
    const main = await both("repo_identity_key", { cwd });
    expect(main.mainRoot).toBe(realpathSync.native(cwd));
    expect(await both("repo_identity_key", { cwd: task })).toEqual(main);
    expect(await both("repo_identity_key", { cwd: link })).toEqual(main);
  });

  it("announces the committer git then writes", async () => {
    const args = { cwd: task, identity: { name: "Zoé <3 Git", email: "zoe@work" } };
    for (const committerName of [null, "Release Bot"]) {
      if (committerName) git(cwd, "config", "committer.name", committerName);
      const said = await both("git_committer_ident", args);
      writeFileSync(join(task, "a.txt"), String(committerName));
      git(task, "add", "-A");
      const res = await dev.fetch("/api/git-commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, message: "x" }),
      });
      expect(res.status).toBe(200);
      expect(git(task, "log", "-1", "--format=%cn|%ce")).toBe(`${said.name}|${said.email}`);
    }
    expect(await both("git_committer_ident", { cwd: task })).toMatchObject({ name: "Release Bot" });
  });

  it("nobody to name", async () => {
    git(cwd, "config", "--unset", "committer.name");
    git(cwd, "config", "user.useConfigOnly", "true");
    git(cwd, "config", "user.name", "");
    git(cwd, "config", "user.email", "");
    expect(await both("git_committer_ident", { cwd: task })).toBeNull();
  });
});

/**
 * Every command that writes a commit or a tag, run with a profile by each
 * backend in its own repository, whose config names "Glob". `by` is what git
 * then says: author, or tagger, then committer.
 */
describe("parity: a commit is by the project's identity", () => {
  const identity = { name: "Proj", email: "proj@work" };
  const made = [];
  let dev;
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8" }).trim();
  const commit = (dir, file, text, message) => {
    writeFileSync(join(dir, file), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", message);
    return git(dir, "rev-parse", "HEAD");
  };

  beforeAll(async () => (dev = await startDevServer()));
  afterAll(async () => {
    await dev?.stop();
    for (const p of made) rmSync(p, { recursive: true, force: true });
  });

  /** `main` and `side` part at `base`, each with a commit of "Ann" and a file of its own. */
  function repo() {
    const cwd = mkTempRepo("gw-parity-by-");
    made.push(cwd, `${cwd}.git`, `${cwd}.worktrees`);
    git(cwd, "config", "user.name", "Glob");
    git(cwd, "config", "user.email", "glob@home");
    const base = commit(cwd, "a.txt", "base\n", "base");
    git(cwd, "config", "user.name", "Ann");
    git(cwd, "checkout", "-q", "-b", "side");
    const side = commit(cwd, "side.txt", "side\n", "side");
    git(cwd, "checkout", "-q", "main");
    const main = commit(cwd, "main.txt", "main\n", "main");
    git(cwd, "config", "user.name", "Glob");
    return { cwd, base, side, main };
  }

  const sides = {
    node: async (command, args) => {
      const res = await dev.fetch(`/api/${command.replaceAll("_", "-")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      const body = await res.json();
      return { ...body, error: body.error ?? (body.success === false ? body.message : undefined) };
    },
    rust: async (command, args) => {
      const r = runProbe("command-parity", { command, args });
      const value = "value" in r ? r.value : r;
      return { ...value, error: value?.error ?? (value?.success === false ? value.message : undefined) };
    },
  };

  const by = (cwd, rev = "HEAD") => git(cwd, "log", "-1", "--format=%an|%cn|%ce", rev);
  const MINE = "Proj|Proj|proj@work";
  const KEPT = "Ann|Proj|proj@work";
  const stage = (r) => {
    writeFileSync(join(r.cwd, "main.txt"), "more\n");
    git(r.cwd, "add", "-A");
  };
  const withOrigin = (r) => {
    git(r.cwd, "clone", "-q", "--bare", ".", `${r.cwd}.git`);
    git(r.cwd, "remote", "add", "origin", `${r.cwd}.git`);
    git(r.cwd, "fetch", "-q", "origin");
    git(r.cwd, "branch", "-q", "--set-upstream-to=origin/side");
  };

  const ROWS = {
    git_commit: { prepare: stage, args: () => ({ message: "x" }), by: MINE },
    git_amend_commit: { args: () => ({ message: "x" }), by: KEPT },
    git_split_commit: {
      prepare: (r) => {
        git(r.cwd, "config", "user.name", "Ann");
        writeFileSync(join(r.cwd, "b.txt"), "b\n");
        r.main = commit(r.cwd, "c.txt", "c\n", "both");
        git(r.cwd, "config", "user.name", "Glob");
      },
      args: (r) => ({ firstPatch: git(r.cwd, "show", "--format=", "HEAD", "--", "b.txt") + "\n", firstMessage: "1", secondMessage: "2" }),
      by: KEPT,
      also: (r) => expect(by(r.cwd, "HEAD~1")).toBe(KEPT),
    },
    git_merge: { args: () => ({ branch: "side", noFf: true }), by: MINE },
    "git_pull merge": { prepare: withOrigin, args: () => ({ strategy: "merge" }), by: MINE },
    "git_pull rebase": { prepare: withOrigin, args: () => ({ strategy: "rebase" }), by: KEPT },
    git_revert_commit: { args: (r) => ({ sha: r.main, hash: r.main }), by: MINE },
    git_cherry_pick: { args: (r) => ({ hash: r.side, hashes: [r.side] }), by: KEPT },
    git_rebase_onto: { args: () => ({ onto: "side" }), by: KEPT },
    git_interactive_rebase: {
      prepare: (r) => void commit(r.cwd, "z.txt", "z\n", "z"),
      args: (r) => ({ base: r.base, todoLines: [`pick ${r.main} main`, `squash ${git(r.cwd, "rev-parse", "HEAD")} z`] }),
      by: KEPT,
    },
    git_commit_fixup: { prepare: stage, args: (r) => ({ target: r.main }), by: MINE },
    git_rebase_autosquash: {
      prepare: (r) => {
        stage(r);
        git(r.cwd, "commit", "-q", `--fixup=${r.main}`);
      },
      args: (r) => ({ base: r.base }),
      by: KEPT,
      also: (r) => expect(git(r.cwd, "log", "--format=%s")).toBe("main\nbase"),
    },
    git_stash: { prepare: stage, args: () => ({}), rev: "refs/stash", by: MINE },
    worktree_merge_back_prepare: {
      prepare: async (r) => {
        r.task = (await sides.node("worktree_create", { cwd: r.cwd, name: "t", kind: "task" })).path;
        writeFileSync(join(r.task, "wip.txt"), "wip\n");
      },
      args: (r) => ({ path: r.task, target: "main" }),
      by: "Ann|Ann|glob@home", // the main checkout is left alone
      also: (r) => expect(by(r.task)).toBe(MINE),
    },
  };

  for (const side of Object.keys(sides)) {
    it.each(Object.keys(ROWS))(`${side}: %s`, async (row) => {
      const { prepare, args, rev, by: expected, also } = ROWS[row];
      const r = repo();
      await prepare?.(r);
      const said = await sides[side](row.split(" ")[0], { cwd: r.cwd, ...args(r), identity });
      expect(said.error).toBeUndefined();
      expect(by(r.cwd, rev)).toBe(expected);
      also?.(r);
    });

    it(`${side}: an annotated tag, then the same one moved`, async () => {
      const r = repo();
      withOrigin(r);
      for (const [sha, force] of [[r.base, false], [r.main, true]]) {
        const said = await sides[side]("git_create_tag", { cwd: r.cwd, name: "v1", sha, message: "m", force, identity });
        expect(said.error).toBeUndefined();
        for (const at of [r.cwd, `${r.cwd}.git`]) {
          expect(git(at, "for-each-ref", "--format=%(taggername)|%(*objectname)", "refs/tags/v1")).toBe(`Proj|${sha}`);
        }
      }
    });

    it(`${side}: a rebase that stopped goes on with it`, async () => {
      const r = repo();
      git(r.cwd, "checkout", "-q", "side");
      commit(r.cwd, "main.txt", "other\n", "clash");
      const run = (command, args) => sides[side](command, { cwd: r.cwd, ...args, identity });
      git(r.cwd, "config", "user.name", "Ann");
      git(r.cwd, "commit", "-q", "--amend", "--reset-author", "--no-edit");
      git(r.cwd, "config", "user.name", "Glob");
      expect((await run("git_rebase_onto", { onto: "main" })).conflict).toBe(true);
      writeFileSync(join(r.cwd, "main.txt"), "resolved\n");
      git(r.cwd, "add", "-A");
      expect(await run("git_operation_action", { operation: "rebase", action: "continue" })).toMatchObject({ halted: false });
      expect(by(r.cwd)).toBe(KEPT);
    });

    it(`${side}: a reword goes on without an editor`, async () => {
      const r = repo();
      const last = commit(r.cwd, "z.txt", "z\n", "z");
      const run = (command, args) => sides[side](command, { cwd: r.cwd, ...args, identity });
      await run("git_interactive_rebase", { base: r.base, todoLines: [`edit ${r.main} main`, `reword ${last} z`] });
      expect(await run("git_operation_action", { operation: "rebase", action: "continue" })).toMatchObject({ halted: false });
      expect(git(r.cwd, "log", "-1", "--format=%s|%cn")).toBe("z|Proj");
    });

    it(`${side}: a profile of several lines is refused, and nothing runs`, async () => {
      const r = repo();
      const said = await sides[side]("git_merge", { cwd: r.cwd, branch: "side", identity: { name: "Jo\nEve", email: "jo@x" } });
      expect(said.error).toBe("invalid user.name in the commit identity");
      expect(git(r.cwd, "rev-parse", "HEAD")).toBe(r.main);
      for (const [command, args] of [["git_commit_fixup", { target: "-x" }], ["git_rebase_autosquash", { base: "HEAD~1" }]]) {
        expect((await sides[side](command, { cwd: r.cwd, ...args })).error).toMatch(/^not a commit: /);
      }
    });
  }
});
