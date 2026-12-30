/**
 * Real-git tests for `createTaskUpdate`: every dep runs git through `execFileSync`
 * (fetch, merge, status, add, merge --continue), the standing through the
 * dev-server's own implementation, and the conflict session resolves with
 * `@gitwand/core` as `tests/parity/apply-from-preview.test.mjs` does. Only the
 * snapshot is a recording spy. Temporary repos, removed after each test
 * (AGENTS.md: no mocked git layer).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { ref } from "vue";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { resolve as resolveConflicts } from "@gitwand/core";
// @ts-expect-error — plain .mjs module without declarations
import { devGitAheadBehind } from "../../../dev-task-changes.mjs";
import { buildResolvedContent, type ConflictFile } from "../../composables/useGitWand";
import { createTaskUpdate, type ConflictSession, type TaskUpdateDeps } from "../useTaskUpdate";
import type { RepoOperationState } from "../../utils/backend";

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
/** Runs git and reports failure instead of throwing (a conflicting merge exits non-zero). */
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
function gitDir(cwd: string): string {
  const dir = git(cwd, "rev-parse", "--git-dir");
  return isAbsolute(dir) ? dir : join(cwd, dir);
}
function merging(cwd: string): boolean {
  return existsSync(join(gitDir(cwd), "MERGE_HEAD"));
}
function conflicted(cwd: string): string[] {
  return git(cwd, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
}

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-task-update-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** origin (bare) <- main checkout tracking origin/main, a linked worktree `task`, and a second clone `other`. */
function fixture(base: Record<string, string> = { "f.txt": "base\n" }) {
  const root = tmp();
  const origin = join(root, "origin.git");
  const main = join(root, "main");
  const task = join(root, "task");
  const other = join(root, "other");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: ENV });
  execFileSync("git", ["clone", "-q", origin, main], { env: ENV, stdio: "ignore" });
  git(main, "checkout", "-q", "-B", "main");
  for (const [file, content] of Object.entries(base)) commit(main, file, content, `base ${file}`);
  git(main, "push", "-q", "-u", "origin", "main");
  git(main, "worktree", "add", "-q", "-b", "task", task, "main");
  execFileSync("git", ["clone", "-q", origin, other], { env: ENV, stdio: "ignore" });
  return { root, origin, main, task, other };
}
function push(other: string, file: string, content: string, msg: string): string {
  commit(other, file, content, msg);
  git(other, "push", "-q", "origin", "main");
  return git(other, "rev-parse", "HEAD");
}

/** A conflict editor over the worktree, resolving with the engine (no predicate, no memory). */
function engineSession(): ConflictSession {
  const files = ref<ConflictFile[]>([]);
  let cwd = "";
  return {
    files,
    async openPath(path) {
      cwd = path;
      const next: ConflictFile[] = [];
      for (const p of conflicted(path)) {
        const content = readFileSync(join(path, p), "utf-8");
        next.push({ path: p, content, result: await resolveConflicts(content, p) });
      }
      files.value = next;
    },
    async resolveAll() {
      for (const f of files.value) {
        const next = buildResolvedContent(f.content, f.result);
        if (next && next !== f.content) {
          f.content = next;
          f.result = await resolveConflicts(next, f.path);
        }
      }
    },
    async saveAllFiles() {
      for (const f of files.value) writeFileSync(join(cwd, f.path), f.content);
      return [];
    },
  };
}

function realDeps(session: ConflictSession = engineSession()) {
  const calls = { fetch: 0, snapshot: [] as Array<{ head: string; merging: boolean; label: string }> };
  const deps: TaskUpdateDeps = {
    fetch: async (cwd, remote) => {
      calls.fetch++;
      const r = runGit(cwd, "fetch", "-q", remote);
      return { success: r.ok, message: r.out };
    },
    standing: async (cwd, r) => devGitAheadBehind(cwd, r, { safeRepoPath: (c: string) => realpathSync(c) }),
    repoState: async (cwd): Promise<RepoOperationState> => {
      const d = gitDir(cwd);
      const state = existsSync(join(d, "rebase-merge")) || existsSync(join(d, "rebase-apply"))
        ? "rebase"
        : existsSync(join(d, "MERGE_HEAD"))
          ? "merge"
          : existsSync(join(d, "CHERRY_PICK_HEAD"))
            ? "cherry_pick"
            : "clean";
      return { state, hasConflict: conflicted(cwd).length > 0, operationHead: null, targetBranch: null, step: 0, total: 0 };
    },
    status: async (cwd) => {
      const staged: Array<{ path: string; status: "modified" }> = [];
      const unstaged: Array<{ path: string; status: "modified" }> = [];
      const untracked: string[] = [];
      const unmerged: string[] = [];
      let branch = "";
      const parts = git(cwd, "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all").split("\0").filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        const l = parts[i];
        if (l.startsWith("# branch.head ")) branch = l.slice("# branch.head ".length);
        else if (l.startsWith("? ")) untracked.push(l.slice(2));
        else if (l.startsWith("u ")) unmerged.push(l.split(" ").slice(10).join(" "));
        else if (l.startsWith("1 ") || l.startsWith("2 ")) {
          const f = l.split(" ");
          const path = l.startsWith("1 ") ? f.slice(8).join(" ") : f.slice(9).join(" ");
          if (l.startsWith("2 ")) i++;
          if (f[1][0] !== ".") staged.push({ path, status: "modified" });
          if (f[1][1] !== ".") unstaged.push({ path, status: "modified" });
        }
      }
      return { branch, staged, unstaged, untracked, conflicted: unmerged };
    },
    merge: async (cwd, r) => {
      const res = runGit(cwd, "merge", r);
      const conflicts = /CONFLICT|Automatic merge failed/.test(res.out);
      return { success: res.ok, message: res.out, ...(conflicts ? { conflicts: true } : {}) };
    },
    stage: async (cwd, paths) => {
      git(cwd, "add", "--", ...paths);
    },
    continueMerge: async (cwd) => {
      git(cwd, "merge", "--continue");
    },
    snapshot: vi.fn(async (cwd: string, _kind: "resolution", label: string) => {
      calls.snapshot.push({ head: git(cwd, "rev-parse", "HEAD"), merging: merging(cwd), label });
      return { id: `snap-${calls.snapshot.length}` };
    }),
    session,
    applyPredicateFor: () => undefined,
  };
  return { deps, calls };
}

const ORIGIN_MAIN = { ref: "origin/main", fetchRemote: "origin" };
const go = { agent: null, anyway: false, estimate: 0 } as const;

describe("createTaskUpdate on real repos", () => {
  it("clean update merges the fetched target with git's message", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    push(f.other, "g.txt", "one\n", "upstream one");
    push(f.other, "g.txt", "two\n", "upstream two");
    const before = git(f.task, "rev-parse", "HEAD");
    const { deps, calls } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go });

    expect(out).toEqual({ kind: "updated", commits: 2, resolvedFiles: 0 });
    expect(git(f.task, "rev-parse", "HEAD^2")).toBe(git(f.task, "rev-parse", "origin/main"));
    expect(git(f.task, "rev-parse", "HEAD^1")).toBe(before);
    expect(git(f.task, "log", "-1", "--format=%s")).toBe("Merge remote-tracking branch 'origin/main' into task");
    expect(merging(f.task)).toBe(false);
    expect(calls.snapshot).toHaveLength(1);
    expect(calls.snapshot[0]).toMatchObject({ head: before, merging: false });
    expect(deps.snapshot).toHaveBeenCalledWith(f.task, "resolution", expect.any(String));
  });

  it("engine resolves every conflict, merge finished", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture({ "spacing.ts": "const a = 1;\n" });
    commit(f.task, "spacing.ts", "const a  = 1;\n", "task respaces");
    push(f.other, "spacing.ts", "const   a = 1;\n", "upstream respaces");
    const { deps } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go, estimate: 1 });

    expect(out).toEqual({ kind: "updated", commits: 1, resolvedFiles: 1 });
    expect(merging(f.task)).toBe(false);
    expect(readFileSync(join(f.task, "spacing.ts"), "utf-8")).not.toContain("<<<<<<<");
    expect(git(f.task, "rev-parse", "HEAD^2")).toBe(git(f.task, "rev-parse", "origin/main"));
  });

  it("residual stays in progress", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture({ "spacing.ts": "const a = 1;\n", "hard.ts": 'export const mode = "base";\n' });
    commit(f.task, "spacing.ts", "const a  = 1;\n", "task respaces");
    commit(f.task, "hard.ts", 'export const mode = "topic";\n', "task rewrites");
    push(f.other, "spacing.ts", "const   a = 1;\n", "upstream respaces");
    push(f.other, "hard.ts", 'export const mode = "main";\n', "upstream rewrites");
    const { deps } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go, estimate: 2 });

    expect(out).toEqual({ kind: "residual", files: ["hard.ts"], hunks: 1 });
    expect(merging(f.task)).toBe(true);
    expect(conflicted(f.task)).toEqual(["hard.ts"]);
    expect(git(f.task, "diff", "--cached", "--name-only")).toContain("spacing.ts");
    expect(readFileSync(join(f.task, "hard.ts"), "utf-8")).toContain("<<<<<<<");
  });

  it("already up to date", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    const before = git(f.task, "rev-parse", "HEAD");
    const { deps } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go });

    expect(out).toEqual({ kind: "up-to-date" });
    expect(deps.snapshot).not.toHaveBeenCalled();
    expect(git(f.task, "rev-parse", "HEAD")).toBe(before);
  });

  it("dirty worktree refused before anything", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    push(f.other, "g.txt", "one\n", "upstream one");
    writeFileSync(join(f.task, "f.txt"), "edited\n");
    const before = git(f.task, "rev-parse", "HEAD");
    const { deps, calls } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go });

    expect(out).toEqual({ kind: "refused", refusal: { kind: "dirty" } });
    expect(calls.fetch).toBe(0);
    expect(deps.snapshot).not.toHaveBeenCalled();
    expect(git(f.task, "rev-parse", "HEAD")).toBe(before);
  });

  it("untracked files do not refuse the update", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    push(f.other, "g.txt", "one\n", "upstream one");
    writeFileSync(join(f.task, "loose.txt"), "x\n");
    const { deps } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go });

    expect(out).toEqual({ kind: "updated", commits: 1, resolvedFiles: 0 });
  });

  it("agent working refused; unknown refused unless anyway", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    push(f.other, "g.txt", "one\n", "upstream one");
    const before = git(f.task, "rev-parse", "HEAD");
    const { deps, calls } = realDeps();
    const u = createTaskUpdate(() => f.task, deps);

    expect(await u.update({ plan: ORIGIN_MAIN, ...go, agent: "working", anyway: true })).toEqual({
      kind: "refused",
      refusal: { kind: "agent-working" },
    });
    expect(await u.update({ plan: ORIGIN_MAIN, ...go, agent: "unknown" })).toEqual({
      kind: "refused",
      refusal: { kind: "agent-unknown" },
    });
    expect(calls.fetch).toBe(0);
    expect(git(f.task, "rev-parse", "HEAD")).toBe(before);

    expect(await u.update({ plan: ORIGIN_MAIN, ...go, agent: "unknown", anyway: true })).toEqual({
      kind: "updated",
      commits: 1,
      resolvedFiles: 0,
    });
    expect(git(f.task, "rev-parse", "HEAD^1")).toBe(before);
  });

  it("rebase in progress refused", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.main, "f.txt", "main side\n", "main edit");
    commit(f.task, "f.txt", "task side\n", "task edit");
    expect(runGit(f.task, "rebase", "main").ok).toBe(false);
    const { deps, calls } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go });

    expect(out).toEqual({ kind: "refused", refusal: { kind: "operation", op: "rebase" } });
    expect(calls.fetch).toBe(0);
  });

  it("detached HEAD refused before anything", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    push(f.other, "g.txt", "one\n", "upstream one");
    git(f.task, "checkout", "-q", "--detach");
    const before = git(f.task, "rev-parse", "HEAD");
    const { deps, calls } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go });

    expect(out).toEqual({ kind: "refused", refusal: { kind: "detached" } });
    expect(calls.fetch).toBe(0);
    expect(calls.snapshot).toHaveLength(0);
    expect(git(f.task, "rev-parse", "HEAD")).toBe(before);
  });

  it("fetch failure stops before the snapshot", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    git(f.task, "remote", "set-url", "origin", join(f.root, "missing.git"));
    const before = git(f.task, "rev-parse", "HEAD");
    const { deps } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go });

    expect(out.kind).toBe("fetch-failed");
    if (out.kind !== "fetch-failed") return;
    expect(out.remote).toBe("origin");
    expect(out.message.length).toBeGreaterThan(0);
    expect(deps.snapshot).not.toHaveBeenCalled();
    expect(merging(f.task)).toBe(false);
    expect(git(f.task, "rev-parse", "HEAD")).toBe(before);
  });

  it("merges what the fetch brought, not what was predicted", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    const a = push(f.other, "g.txt", "A\n", "upstream A");
    git(f.task, "fetch", "-q", "origin");
    const { deps } = realDeps();
    const predicted = await deps.standing(f.task, "origin/main");
    expect(predicted).toMatchObject({ oid: a, behind: 1 });
    const b = push(f.other, "g.txt", "B\n", "upstream B");

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: ORIGIN_MAIN, ...go, estimate: 0 });

    expect(out).toEqual({ kind: "updated", commits: 2, resolvedFiles: 0 });
    expect(git(f.task, "rev-parse", "HEAD^2")).toBe(b);
  });

  it("stack parent merges the local branch without fetching", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    git(f.main, "branch", "parent", "main");
    git(f.main, "checkout", "-q", "parent");
    commit(f.main, "p.txt", "parent work\n", "parent work");
    const parent = git(f.main, "rev-parse", "parent");
    commit(f.task, "t.txt", "task work\n", "task work");
    const { deps, calls } = realDeps();

    const out = await createTaskUpdate(() => f.task, deps).update({ plan: { ref: "parent", fetchRemote: null }, ...go });

    expect(out).toEqual({ kind: "updated", commits: 1, resolvedFiles: 0 });
    expect(calls.fetch).toBe(0);
    expect(git(f.task, "rev-parse", "HEAD^2")).toBe(parent);
  });

  it("stage: fetching during the fetch, updating after it, null once settled", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    push(f.other, "g.txt", "one\n", "upstream one");
    const { deps } = realDeps();
    const seen: Array<string | null> = [];
    let u: ReturnType<typeof createTaskUpdate>;
    u = createTaskUpdate(() => f.task, {
      ...deps,
      fetch: (cwd, remote) => (seen.push(`fetch:${u.stage.value}`), deps.fetch(cwd, remote)),
      merge: (cwd, r) => (seen.push(`merge:${u.stage.value}`), deps.merge(cwd, r)),
    });
    expect(u.stage.value).toBeNull();
    const out = await u.update({ plan: ORIGIN_MAIN, ...go });
    expect(out.kind).toBe("updated");
    expect(seen).toEqual(["fetch:fetching", "merge:updating"]);
    expect(u.stage.value).toBeNull();
  });

  it("stage: updating at once with nothing to fetch", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    git(f.main, "branch", "parent", "main");
    git(f.main, "checkout", "-q", "parent");
    commit(f.main, "p.txt", "parent work\n", "parent work");
    commit(f.task, "t.txt", "task work\n", "task work");
    const { deps } = realDeps();
    const seen: Array<string | null> = [];
    let u: ReturnType<typeof createTaskUpdate>;
    u = createTaskUpdate(() => f.task, {
      ...deps,
      standing: (cwd, r) => (seen.push(`standing:${u.stage.value}`), deps.standing(cwd, r)),
    });
    await u.update({ plan: { ref: "parent", fetchRemote: null }, ...go });
    expect(seen[0]).toBe("standing:updating");
    expect(u.stage.value).toBeNull();
  });

  it("disposed mid-update runs no further step", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    push(f.other, "g.txt", "one\n", "upstream one");
    const before = git(f.task, "rev-parse", "HEAD");
    const { deps } = realDeps();
    const merge = vi.fn(deps.merge);
    const snapshot = deps.snapshot;
    const u = createTaskUpdate(() => f.task, {
      ...deps,
      merge,
      snapshot: async (...args) => {
        u.dispose();
        return snapshot(...args);
      },
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const out = await u.update({ plan: ORIGIN_MAIN, ...go });
      expect(out).toEqual({ kind: "closed" });
      expect(merge).not.toHaveBeenCalled();
      expect(git(f.task, "rev-parse", "HEAD")).toBe(before);
      expect(merging(f.task)).toBe(false);
      expect(u.running.value).toBe(false);
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a second update while one is in flight returns the same promise", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    commit(f.task, "t.txt", "task work\n", "task work");
    push(f.other, "g.txt", "one\n", "upstream one");
    const { deps, calls } = realDeps();
    const u = createTaskUpdate(() => f.task, deps);

    const first = u.update({ plan: ORIGIN_MAIN, ...go });
    const second = u.update({ plan: ORIGIN_MAIN, ...go });

    expect(second).toBe(first);
    expect(u.running.value).toBe(true);
    const out = await first;
    expect(out).toEqual({ kind: "updated", commits: 1, resolvedFiles: 0 });
    expect(calls.fetch).toBe(1);
    expect(deps.snapshot).toHaveBeenCalledTimes(1);
    expect(u.running.value).toBe(false);

    // Once settled, a new call runs again (and finds nothing left to merge).
    const third = u.update({ plan: ORIGIN_MAIN, ...go });
    expect(third).not.toBe(first);
    expect(await third).toEqual({ kind: "up-to-date" });
  });

  it("an update started after dispose is closed and touches nothing", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const f = fixture();
    push(f.other, "g.txt", "one\n", "upstream one");
    const { deps, calls } = realDeps();
    const u = createTaskUpdate(() => f.task, deps);
    u.dispose();

    expect(await u.update({ plan: ORIGIN_MAIN, ...go })).toEqual({ kind: "closed" });
    expect(calls.fetch).toBe(0);
  });
});
