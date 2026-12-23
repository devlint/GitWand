/**
 * v3.13 — The dev-server mirror of the Rust worktree service
 * (`src-tauri/src/worktree/`) must follow the same rules, or manual QA in
 * `dev:web` tests something other than what ships. Real git repos.
 */
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  devSlugify,
  devCreateWorktree,
  devExpandHook,
  devWorktreeUrl,
  devResolveBase,
  devFindRecord,
  devCommonDir,
  devWorktreeGuard,
  devRemovePrepare,
  devRemoveWorktree,
  devMergeBackCheck,
  devMergeBackPrepare,
  devMergeBackSquash,
  devMergeBackFastForward,
  devRestoreAsWorktree,
  // @ts-expect-error — plain ESM module without types, shared with dev-server.mjs
} from "../../dev-worktree-service.mjs";
// @ts-expect-error — plain ESM module without types
import { devHooksHash, devHooksFromRcText } from "../../dev-worktree-trust.mjs";

const sandboxes: string[] = [];
afterEach(() => {
  for (const s of sandboxes.splice(0)) rmSync(s, { recursive: true, force: true });
});

function repo(): { sandbox: string; path: string } {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "gw-wt-svc-")));
  sandboxes.push(sandbox);
  const path = join(sandbox, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: path, encoding: "utf-8" }).trim();
  g("config", "user.name", "T");
  g("config", "user.email", "t@e.x");
  g("config", "commit.gpgsign", "false");
  writeFileSync(join(path, "README.md"), "hi\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  return { sandbox, path };
}

// Real git repos: several spawns per test, slow under a parallel monorepo run.
describe("dev-server worktree service", { timeout: 30_000 }, () => {
  it.skipIf(process.platform === "win32")("includes nothing through a link out of the new worktree", () => {
    const { sandbox, path } = repo();
    const g = (...a: string[]) => execFileSync("git", a, { cwd: path, encoding: "utf-8" });
    const outside = join(sandbox, "outside");
    mkdirSync(outside);
    const paths = ["out/x/a.local", "dead/b.local", "c.local"];
    const entries = paths.map((p) => ({ path: p, mode: "copy" }));
    writeFileSync(join(path, ".gitignore"), "*.local\n");
    writeFileSync(join(path, ".gitwandrc"), JSON.stringify({ worktree: { include: [...entries, "ok/d.local"] } }));
    symlinkSync(outside, join(path, "out"));
    symlinkSync(join(outside, "nowhere"), join(path, "dead"));
    symlinkSync(join(outside, "file"), join(path, "c.local"));
    g("add", "-f", ".gitignore", "out", "dead", "c.local");
    g("commit", "-q", "-m", "links");
    // The main worktree moved on to real folders.
    g("rm", "-q", "out", "dead", "c.local");
    g("commit", "-q", "-m", "folders");
    for (const p of [...paths, "ok/d.local"]) {
      mkdirSync(join(path, p, ".."), { recursive: true });
      writeFileSync(join(path, p), "x");
    }
    const made = devCreateWorktree(path, { name: "w", kind: "manual", base: "HEAD~1" });
    expect(readdirSync(outside)).toEqual([]);
    expect(made.warnings).toEqual([
      { path: "out/x/a.local", reason: "outside", detail: null },
      { path: "dead/b.local", reason: "outside", detail: null },
      { path: "c.local", reason: "exists", detail: null },
    ]);
    expect(existsSync(join(made.path, "ok", "d.local"))).toBe(true);
  });

  it("slugifies like the backend", () => {
    expect(devSlugify("Fix Login!")).toBe("fix-login");
    expect(devSlugify("--a--b--")).toBe("a-b");
    expect(devSlugify("ÉtÉ")).toBe("t");
    expect(devSlugify("!!!")).toBeNull();
    expect(devSlugify("a".repeat(80))).toHaveLength(63);
  });

  it("uses the local HEAD without a remote", () => {
    const { path } = repo();
    const b = devResolveBase(path);
    expect(b.base_ref).toBe("main");
    expect(b.fallback_reason).toBe("no-remote");
  });

  it("creates in the default dir on task/<slug>, without upstream, and records it", () => {
    const { sandbox, path } = repo();
    const c = devCreateWorktree(path, { name: "Fix Login", kind: "manual" });
    expect(c.path).toBe(join(sandbox, "repo.worktrees", "fix-login"));
    expect(c.branch).toBe("task/fix-login");
    expect(existsSync(join(c.path, "README.md"))).toBe(true);
    const config = execFileSync("git", ["config", "--list"], { cwd: path, encoding: "utf-8" });
    expect(config).not.toContain("branch.task/fix-login.merge");
    expect(devFindRecord(devCommonDir(path), c.path)?.kind).toBe("manual");
    const again = devCreateWorktree(path, { name: "fix-login", kind: "manual" });
    expect(again.branch).toBe("task/fix-login-2");
  });

  it("keeps {name} unique on a collision at the length cap", () => {
    const { path } = repo();
    const a = devCreateWorktree(path, { name: "a".repeat(80), kind: "manual" });
    const b = devCreateWorktree(path, { name: "a".repeat(80), kind: "manual" });
    expect(b.name).not.toBe(a.name);
    expect(b.name.length).toBeLessThanOrEqual(63);
    expect(b.branch).toBe(`task/${b.name}`);
  });

  it("quotes hostile placeholder values through a real shell", () => {
    const hostile = "/tmp/a b/it's $(x);y \"q\"";
    const cmd = devExpandHook("printf %s {path}", { name: "n", path: hostile, branch: "", base: "", repoRoot: "" });
    expect(execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf-8" })).toBe(hostile);
  });

  it("runs url only for the trusted hash", () => {
    const { sandbox, path } = repo();
    const rc = `{"worktree":{"url":"printf '\\\\n  http://x/{name} \\\\n'"}}`;
    writeFileSync(join(path, ".gitwandrc"), rc);
    const c = devCreateWorktree(path, { name: "u", kind: "task" });
    const hash = devHooksHash(devHooksFromRcText(rc));
    const storePath = join(sandbox, "trust.json");
    expect(() => devWorktreeUrl(path, c.path, hash, { storePath, shell: "/bin/sh" })).toThrow(/not trusted/);
    writeFileSync(storePath, JSON.stringify({ [realpathSync(path)]: hash }));
    expect(devWorktreeUrl(path, c.path, hash, { storePath, shell: "/bin/sh" })).toBe("http://x/u");
  });

  it("guards like the backend: locked, keep file, other tool's directory", () => {
    const { sandbox, path } = repo();
    const add = (rel: string, b: string) => {
      const p = join(sandbox, rel);
      execFileSync("git", ["worktree", "add", "-q", "-b", b, p], { cwd: path });
      return realpathSync(p);
    };
    const locked = add("wt/l", "l");
    execFileSync("git", ["worktree", "lock", "--reason", "busy", locked], { cwd: path });
    expect(devWorktreeGuard(path, locked)).toMatchObject({ untouchable: true, reasons: ["locked"], lock_reason: "busy" });
    const kept = add("wt/k", "k");
    writeFileSync(join(kept, ".worktree-keep"), "");
    expect(devWorktreeGuard(path, kept).reasons).toEqual(["keep-file"]);
    // Ignored on a worktree GitWand created (setup hooks drop it for other tools).
    const created = devCreateWorktree(path, { name: "kept", kind: "task" });
    writeFileSync(join(created.path, ".worktree-keep"), "");
    expect(devWorktreeGuard(path, created.path)).toMatchObject({ untouchable: false, reasons: [] });
    const claude = add("x/.claude/worktrees/c", "c");
    expect(devWorktreeGuard(path, claude)).toMatchObject({ reasons: ["other-tool"], owned: false });
    expect(() => devWorktreeGuard(path, path)).toThrow(/Not a linked worktree/);
  });

  it("removes with the teardown gate, a snapshot-backed --force, and the merged task branch", async () => {
    const { path } = repo();
    writeFileSync(join(path, ".gitwandrc"), `{"worktree":{"teardown":"exit 1"}}`);
    const c = devCreateWorktree(path, { name: "rm", kind: "task" });
    writeFileSync(join(c.path, "README.md"), "changed\n");
    expect(devWorktreeGuard(path, c.path).teardown_required).toBe(true);
    expect(() => devRemoveWorktree(path, c.path, { teardownCode: 1 })).toThrow(/^teardown:/);
    // Dirty, no snapshot: no --force, git refuses.
    expect(() => devRemoveWorktree(path, c.path, { teardownSkipped: true })).toThrow(/git worktree remove failed/);
    const snaps: unknown[] = [];
    const createSnapshot = (...a: unknown[]) => {
      snaps.push(a);
      const id = execFileSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf-8" }).trim();
      execFileSync("git", ["update-ref", "refs/gitwand/snapshots/1-abc", id], { cwd: path });
      return { id: "1-abc" };
    };
    const prepared = await devRemovePrepare(path, c.path, { createSnapshot });
    expect(prepared.snapshot.id).toBe("1-abc");
    expect((snaps[0] as unknown[])[3]).toMatchObject({ name: "rm", branch: "task/rm" });
    const out = devRemoveWorktree(path, c.path, { snapshotId: "1-abc", teardownCode: 0 });
    expect(out.branch_deleted).toBe("task/rm");
    expect(existsSync(c.path)).toBe(false);
    expect(devFindRecord(devCommonDir(path), c.path)).toBeNull();
  });

  it("asks before removing a worktree GitWand did not create", () => {
    const { sandbox, path } = repo();
    const p = join(sandbox, "plain");
    execFileSync("git", ["worktree", "add", "-q", "-b", "plain", p], { cwd: path });
    expect(() => devRemoveWorktree(path, p, {})).toThrow(/^not-owned:/);
    devRemoveWorktree(path, p, { confirmNotOwned: true });
    expect(existsSync(p)).toBe(false);
  });

  // 60 s, not the suite's 30: every step spawns git synchronously (worktree,
  // wip commit, snapshots, squash, fast-forward); it took 30 s once under the
  // full desktop suite's load (12/12 alone), as lot B's git-heavy tests did.
  it("merges back like the backend: wip commit, snapshots, squash, fast-forward", async () => {
    const { path } = repo();
    const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf-8" }).trim();
    const c = devCreateWorktree(path, { name: "mb", kind: "task" });
    writeFileSync(join(c.path, "task.txt"), "agent\n");
    writeFileSync(join(path, "main.txt"), "mine\n");
    const check = devMergeBackCheck(path, c.path);
    expect(check).toMatchObject({ target: "main", task_branch: "task/mb", task_dirty: true, refusal: null });
    writeFileSync(join(path, "task.txt"), "overlap\n");
    expect(devMergeBackCheck(path, c.path).refusal.code).toBe("overlap");
    g(path, "clean", "-fq", "task.txt");
    const kinds: string[] = [];
    const createSnapshot = (_cwd: string, kind: string) => (kinds.push(kind), { id: kind });
    const p = await devMergeBackPrepare(path, c.path, "main", { createSnapshot });
    expect(p.committed_wip).toBe(true);
    expect(kinds).toEqual(["merge-back-task", "merge-back"]);
    expect(g(c.path, "log", "-1", "--format=%s")).toBe("wip(mb): uncommitted work at merge-back");
    expect(devMergeBackSquash(path, c.path, "main")).toEqual({ conflicts: false });
    expect(g(path, "diff", "--cached", "--name-only")).toBe("task.txt");
    g(path, "reset", "-q", "--hard");
    expect(devMergeBackFastForward(path, c.path, "main")).toEqual({ conflicts: false });
    expect(g(path, "rev-parse", "main")).toBe(g(c.path, "rev-parse", "HEAD"));
  }, 60_000);

  // A provisioned monorepo worktree lists past Node's 1 MB default `maxBuffer`;
  // the Rust service reads git's output uncapped, so the mirror must too.
  it("checks a merge-back whose untracked listing exceeds 1 MB", () => {
    const { path } = repo();
    const c = devCreateWorktree(path, { name: "big", kind: "task" });
    const dir = join(c.path, "a-directory-with-a-reasonably-long-name", "and-a-nested-one-too");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 12_000; i++) {
      writeFileSync(join(dir, `untracked-file-number-${String(i).padStart(6, "0")}-padding.txt`), "x");
    }
    expect(devMergeBackCheck(path, c.path)).toMatchObject({ task_dirty: true, refusal: null });
  }, 60_000);

  it("restores a removal snapshot as a new worktree like the backend", () => {
    const { path } = repo();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf-8" }).trim();
    const snap = {
      id: "1-abc",
      kind: "removal",
      headSha: head,
      worktree: { path: "/gone/fix", branch: "task/fix", name: "fix" },
      worktreeBase: { baseRef: "main", baseCommit: head },
    };
    const applied: string[] = [];
    const prims = {
      listSnapshots: () => [snap, { ...snap, id: "2-def", kind: "manual" }],
      applySnapshotState: (cwd: string) => {
        applied.push(cwd);
        writeFileSync(join(cwd, "restored.txt"), "back\n");
      },
    };
    const a = devRestoreAsWorktree(path, "1-abc", null, prims);
    expect(a.branch).toBe("restore/fix");
    expect(a.path.endsWith("fix-restored")).toBe(true);
    expect(applied).toEqual([a.path]);
    expect(existsSync(join(a.path, "restored.txt"))).toBe(true);
    expect(devFindRecord(devCommonDir(path), a.path)).toMatchObject({ kind: "task", base_ref: "main", base_commit: head });
    expect(devRestoreAsWorktree(path, "1-abc", null, prims).branch).toBe("restore/fix-2");
    expect(() => devRestoreAsWorktree(path, "2-def", null, prims)).toThrow(/not taken from a worktree/);
    const failing = { ...prims, applySnapshotState: () => { throw new Error("boom"); } };
    expect(() => devRestoreAsWorktree(path, "1-abc", "x", failing)).toThrow(/could not be restored/);
    expect(execFileSync("git", ["branch", "--list", "restore/x"], { cwd: path, encoding: "utf-8" }).trim()).toBe("");
  });

  // Same cases as `worktree/settings.rs` and `worktree/create.rs`.
  describe("another worktree whose folder is out of sight", () => {
    const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf-8", stdio: "pipe" }).trim();

    /** Detached, with a commit no branch has and a staged file; `back` puts it back and checks it. */
    function away(path: string) {
      const wt = join(path, "..", "away");
      git(path, "worktree", "add", "-q", "--detach", wt);
      git(wt, "commit", "-q", "--allow-empty", "-m", "only here");
      writeFileSync(join(wt, "staged.txt"), "staged\n");
      git(wt, "add", "staged.txt");
      const head = git(wt, "rev-parse", "HEAD");
      renameSync(wt, `${wt}-disk`);
      return () => {
        renameSync(`${wt}-disk`, wt);
        expect(git(wt, "rev-parse", "HEAD")).toBe(head);
        expect(git(wt, "diff", "--cached", "--name-only")).toBe("staged.txt");
      };
    }

    it("survives a creation that is undone", () => {
      const { path } = repo();
      const back = away(path);
      writeFileSync(join(path, ".git", "gitwand"), ""); // no record can be written
      expect(() => devCreateWorktree(path, { name: "undone", kind: "task" })).toThrow();
      expect(git(path, "worktree", "list")).not.toContain("undone");
      expect(git(path, "branch", "--list", "task/undone")).toBe("");
      back();
    });

    it("survives a removal, the folder still there or deleted by a teardown", () => {
      const { path } = repo();
      const back = away(path);
      for (const deleted of [false, true]) {
        const wt = devCreateWorktree(path, { name: "mine", kind: "task" }).path;
        if (deleted) rmSync(wt, { recursive: true });
        expect(devRemoveWorktree(path, wt, { deleteBranch: true }).branch_deleted).toBe("task/mine");
        expect(git(path, "worktree", "list")).not.toContain("mine");
      }
      back();
    });

    it("survives a restore that is undone", () => {
      const { path } = repo();
      const back = away(path);
      const headSha = git(path, "rev-parse", "HEAD");
      const prims = {
        listSnapshots: () => [{ id: "1-abc", kind: "removal", headSha, worktree: { name: "fix" } }],
        applySnapshotState: () => {
          throw new Error("no");
        },
      };
      expect(() => devRestoreAsWorktree(path, "1-abc", null, prims)).toThrow(/could not be restored/);
      expect(git(path, "worktree", "list")).not.toContain("fix");
      expect(git(path, "branch", "--list", "restore/*")).toBe("");
      back();
    });
  });

  describe("a folder set by the repository", () => {
    const setDir = (path: string, dir: string) =>
      writeFileSync(join(path, ".gitwandrc"), JSON.stringify({ worktree: { dir } }));
    const create = (path: string, over: object = {}) => devCreateWorktree(path, { name: "x", kind: "manual", ...over });

    it("needs no question in the usual places", () => {
      const { sandbox, path } = repo();
      const cases: [string, string][] = [
        ["wt", join(path, "wt")],
        [".worktrees/a b/é", join(path, ".worktrees", "a b", "é")],
        ["missing/../wt2", join(path, "wt2")],
        ["../trees", join(sandbox, "trees")],
        [join(sandbox, "trees2"), join(sandbox, "trees2")],
      ];
      cases.forEach(([dir, folder], i) => {
        setDir(path, dir);
        expect(create(path, { name: `n${i}` }).path, dir).toBe(join(folder, `n${i}`));
      });
    });

    it("is refused elsewhere until that same folder is confirmed", () => {
      const { sandbox, path } = repo();
      const cases: [string, string][] = [
        ["..", sandbox],
        ["../.hidden", join(sandbox, ".hidden")],
        ["../a/b", join(sandbox, "a", "b")],
        [join(sandbox, "a", "c"), join(sandbox, "a", "c")],
      ];
      cases.forEach(([dir, folder], i) => {
        setDir(path, dir);
        const name = `n${i}`;
        const refusal = `worktree-dir-unconfirmed: ${folder}`;
        expect(() => create(path, { name }), dir).toThrow(refusal);
        expect(() => create(path, { name, confirmedDir: "/elsewhere" }), dir).toThrow(refusal);
        expect(existsSync(join(folder, name))).toBe(false);
        expect(create(path, { name, confirmedDir: folder }).path, dir).toBe(join(folder, name));
      });
    });

    it("is refused in a git folder, even confirmed", () => {
      const { sandbox, path } = repo();
      execFileSync("git", ["clone", "-q", "--bare", path, join(sandbox, "remote.git")]);
      for (const [dir, folder] of [
        [".git/hooks", join(path, ".git", "hooks")],
        ["wt/.GIT/x", join(path, "wt", ".GIT", "x")],
        ["../remote.git", join(sandbox, "remote.git")],
      ]) {
        setDir(path, dir);
        expect(() => create(path, { confirmedDir: folder }), dir).toThrow(/is in a git folder/);
      }
    });

    it.skipIf(process.platform === "win32")("is judged where its links lead", () => {
      const { sandbox, path } = repo();
      const outside = join(sandbox, "a", "b", "c");
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(path, "out"));
      symlinkSync(".git", join(path, "meta"));
      symlinkSync("nowhere", join(path, "dead"));
      setDir(path, "out");
      expect(() => create(path)).toThrow(`worktree-dir-unconfirmed: ${outside}`);
      setDir(path, "out/../../../c/d");
      expect(() => create(path)).toThrow(`worktree-dir-unconfirmed: ${join(sandbox, "c", "d")}`);
      setDir(path, "meta/x");
      expect(() => create(path)).toThrow(/is in a git folder/);
      setDir(path, "dead");
      expect(() => create(path)).toThrow(/cannot resolve/);

      // A path filled in from a usual folder, through a link below it.
      setDir(path, "wt");
      mkdirSync(join(path, "wt"));
      symlinkSync(outside, join(path, "wt", "feature"));
      const filled = { path: join(path, "wt", "feature", "x"), pathFromSettings: true };
      expect(() => create(path, filled)).toThrow(`worktree-dir-unconfirmed: ${outside}`);
    });

    it("concerns a path filled in from it, not one the user typed", () => {
      const { sandbox, path } = repo();
      const folder = join(sandbox, "a", "b");
      setDir(path, "../a/b");
      const filled = join(folder, "feature", "x");
      expect(() => create(path, { path: filled, pathFromSettings: true })).toThrow(`worktree-dir-unconfirmed: ${folder}`);
      expect(create(path, { path: filled, pathFromSettings: true, confirmedDir: folder }).path).toBe(filled);
      const typed = join(folder, "typed");
      expect(create(path, { name: "typed", path: typed }).path).toBe(typed);
    });

    it("concerns a path filled in from it when the setting is gone", () => {
      const { sandbox, path } = repo();
      const folder = join(sandbox, "a", "b");
      const filled = { path: join(folder, "x"), pathFromSettings: true };
      expect(() => create(path, filled)).toThrow(`worktree-dir-unconfirmed: ${folder}`);
      expect(existsSync(join(sandbox, "a"))).toBe(false);
      expect(() => create(path, { path: join(path, ".git", "x"), pathFromSettings: true })).toThrow(/is in a git folder/);

      // The default folder, even through the user's own link.
      mkdirSync(join(sandbox, "disk", "trees"), { recursive: true });
      symlinkSync(join(sandbox, "disk", "trees"), `${path}.worktrees`);
      const usual = { path: join(`${path}.worktrees`, "x"), pathFromSettings: true };
      expect(create(path, usual).path).toBe(join(sandbox, "disk", "trees", "x"));
    });

    it("leaves the default folder of a submodule alone, but not its git folder", () => {
      const { sandbox, path } = repo();
      const lib = repo();
      const g = (...a: string[]) => execFileSync("git", ["-c", "protocol.file.allow=always", ...a], { cwd: path, stdio: "pipe" });
      g("submodule", "add", "-q", lib.path, "sub");
      const sub = join(path, "sub");
      const filled = join(sandbox, "repo-sub.worktrees", "x");
      expect(create(sub, { path: filled, pathFromSettings: true }).path).toBe(filled);
      const kept = join(path, ".git", "modules", "sub.worktrees");
      expect(() => create(sub, { path: join(kept, "y"), pathFromSettings: true, confirmedDir: kept })).toThrow(/is in a git folder/);
    });

    it("is asked about by a restore too", () => {
      const { sandbox, path } = repo();
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf-8" }).trim();
      setDir(path, "../a/b");
      const prims = {
        listSnapshots: () => [{ id: "1-abc", kind: "removal", headSha, worktree: { path: "/gone/fix", branch: "task/fix", name: "fix" } }],
        applySnapshotState: () => {},
      };
      const folder = join(sandbox, "a", "b");
      expect(() => devRestoreAsWorktree(path, "1-abc", null, prims)).toThrow(`worktree-dir-unconfirmed: ${folder}`);
      expect(devRestoreAsWorktree(path, "1-abc", null, prims, folder).path).toBe(join(folder, "fix-restored"));
    });
  });
});
