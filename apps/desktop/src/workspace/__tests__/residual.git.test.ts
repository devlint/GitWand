/**
 * Real-git tests for `createResidual`: a conflicted merge made with `git merge`
 * in a linked worktree; `stage` and `operation` run git through `execFileSync`,
 * and the session is a minimal real one over the worktree (reads the conflicted
 * files, resolves with `@gitwand/core`, writes them back, `git add` for
 * `resolveByStaging`). Temporary repos, removed after each test (AGENTS.md: no
 * mocked git layer).
 */
import { describe, it, expect, afterEach } from "vitest";
import { computed, ref } from "vue";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { resolve as resolveConflicts } from "@gitwand/core";
import { resolveAllConflictBlocks, type ConflictFile } from "../../composables/useGitWand";
import { createResidual, type ResidualSession } from "../useResidual";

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
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A main checkout and a linked worktree `task`; `f.txt` (and `g.txt`) changed on
 * both sides, then `git merge main` run in `task`: a merge in progress, conflicted.
 */
function conflictedMerge(files: string[] = ["f.txt"]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gw-residual-")));
  dirs.push(root);
  const main = join(root, "main");
  const task = join(root, "task");
  execFileSync("git", ["init", "-q", "-b", "main", main], { env: ENV });
  for (const f of files) commit(main, f, "base\n", `base ${f}`);
  git(main, "worktree", "add", "-q", "-b", "task", task, "main");
  for (const f of files) commit(main, f, "main side\n", `main ${f}`);
  for (const f of files) commit(task, f, "task side\n", `task ${f}`);
  const before = git(task, "rev-parse", "HEAD");
  try {
    git(task, "merge", "main");
  } catch {
    /* exits non-zero on conflict */
  }
  expect(merging(task)).toBe(true);
  return { main, task, before };
}

/** A conflict editor over the worktree: what the residual picks from useGitWand, minimal. */
function worktreeSession(): ResidualSession & { cwd: () => string } {
  const files = ref<ConflictFile[]>([]);
  let cwd = "";
  const find = (p: string) => files.value.find((f) => f.path === p);
  async function rewrite(p: string, next: string) {
    const f = find(p);
    if (!f || next === f.content) return;
    const result = await resolveConflicts(next, p);
    files.value = files.value.map((x) => (x.path === p ? { path: p, content: next, result } : x));
  }
  const unused = async () => {
    throw new Error("not used in these tests");
  };
  const session = {
    files,
    error: ref<string | null>(null),
    selectedFile: computed(() => null),
    cwd: () => cwd,
    async openPath(path: string) {
      cwd = path;
      const next: ConflictFile[] = [];
      for (const p of conflicted(path)) {
        const content = readFileSync(join(path, p), "utf-8");
        const result = await resolveConflicts(content, p);
        next.push(
          content.includes("<<<<<<<")
            ? { path: p, content, result }
            : // No markers in an unmerged file: what useGitWand marks markerless (the reconstruction is not used here).
              { path: p, content, result, markerless: { reconstructed: "" } },
        );
      }
      files.value = next;
    },
    async resolveHunkManual(p: string, i: number, c: "ours" | "theirs" | "both" | "both-theirs-first") {
      const f = find(p);
      if (!f) return;
      const out = resolveAllConflictBlocks(f.content, (b, idx) => {
        if (idx !== i) return null;
        if (c === "ours") return b.oursLines.join("\n");
        if (c === "theirs") return b.theirsLines.join("\n");
        if (c === "both") return [...b.oursLines, ...b.theirsLines].join("\n");
        return [...b.theirsLines, ...b.oursLines].join("\n");
      });
      await rewrite(p, out.content);
    },
    resolveHunkCustom: unused,
    resolveFile: unused,
    resolveFileBulk: unused,
    applyMemoryToFile: unused,
    resolveTreeConflictFile: unused,
    reconstructAndResolve: unused,
    async resolveByStaging(p: string) {
      git(cwd, "add", "--", p);
      files.value = files.value.filter((f) => f.path !== p);
    },
    async saveFile(p: string) {
      const f = find(p);
      if (f) writeFileSync(join(cwd, p), f.content);
      return [];
    },
    reset() {
      files.value = [];
    },
    selectFile() {},
  };
  return session as unknown as ResidualSession & { cwd: () => string };
}

function residualOn(task: string, confirmAnswer = true) {
  const session = worktreeSession();
  let refreshes = 0;
  let snapshotReads = 0;
  const residual = createResidual(() => task, {
    session,
    stage: async (cwd, paths) => {
      git(cwd, "add", "--", ...paths);
    },
    operation: async (cwd, action) => {
      git(cwd, "merge", `--${action}`);
    },
    applyPredicateFor: () => undefined,
    confirm: async () => confirmAnswer,
    refresh: async () => {
      refreshes++;
    },
    refreshSnapshot: async () => {
      snapshotReads++;
    },
  });
  return { residual, session, refreshes: () => refreshes, snapshotReads: () => snapshotReads };
}

describe("createResidual on real repos", () => {
  it("residual then Finish", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { task, before } = conflictedMerge();
    const { residual, session, refreshes, snapshotReads } = residualOn(task);
    await residual.sync(conflicted(task));
    expect(session.files.value.map((f) => f.path)).toEqual(["f.txt"]);

    await residual.resolveHunk("f.txt", 0, "theirs");

    expect(residual.error.value).toBeNull();
    expect(conflicted(task)).toEqual([]);
    expect(git(task, "diff", "--cached", "--name-only")).toBe("f.txt");
    expect(readFileSync(join(task, "f.txt"), "utf-8")).toBe("main side\n");
    expect(snapshotReads()).toBe(1);
    expect(refreshes()).toBe(0);

    await residual.finish();
    expect(refreshes()).toBe(1);
    expect(residual.error.value).toBeNull();
    expect(merging(task)).toBe(false);
    expect(git(task, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(git(task, "rev-parse", "HEAD^1")).toBe(before);
    expect(git(task, "show", "HEAD:f.txt")).toBe("main side");
  });

  it("residual then Abort", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { task, before } = conflictedMerge();
    // A snapshot ref as the update's snapshot would leave it.
    git(task, "update-ref", "refs/gitwand/snapshots/1", before);
    const { residual, session } = residualOn(task, true);
    await residual.sync(conflicted(task));
    expect(session.files.value).toHaveLength(1);

    await residual.abort();

    expect(residual.error.value).toBeNull();
    expect(git(task, "rev-parse", "HEAD")).toBe(before);
    expect(merging(task)).toBe(false);
    expect(git(task, "status", "--porcelain")).toBe("");
    expect(session.files.value).toEqual([]);
    expect(git(task, "rev-parse", "refs/gitwand/snapshots/1")).toBe(before);
  });

  it("abort refused leaves the merge in progress", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { task } = conflictedMerge();
    const { residual } = residualOn(task, false);
    await residual.abort();
    expect(merging(task)).toBe(true);
    expect(conflicted(task)).toEqual(["f.txt"]);
  });

  it("merge in progress found on load", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { task } = conflictedMerge(["f.txt", "g.txt"]);
    const { residual, session } = residualOn(task);
    await residual.sync(conflicted(task));
    expect(session.files.value.map((f) => f.path)).toEqual(["f.txt", "g.txt"]);
    expect(session.files.value.every((f) => f.result.stats.totalConflicts === 1)).toBe(true);
  });

  it("markerless file on load can be kept, then Finish", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { task } = conflictedMerge();
    writeFileSync(join(task, "f.txt"), "merged by hand\n");
    const { residual, session } = residualOn(task);
    await residual.sync(conflicted(task));
    expect(session.files.value).toHaveLength(1);
    expect(session.files.value[0].markerless).toBeDefined();

    await residual.keepWorkingTree("f.txt");
    expect(residual.error.value).toBeNull();
    expect(conflicted(task)).toEqual([]);
    expect(git(task, "diff", "--cached", "--name-only")).toBe("f.txt");

    await residual.finish();
    expect(merging(task)).toBe(false);
    expect(git(task, "show", "HEAD:f.txt")).toBe("merged by hand");
    expect(git(task, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
  });

  it("catch-up after a file resolved elsewhere keeps the other file's edits", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { task } = conflictedMerge(["f.txt", "g.txt"]);
    const { residual, session } = residualOn(task);
    await residual.sync(conflicted(task));
    const editedF = session.files.value[0];
    // g.txt resolved in a terminal.
    writeFileSync(join(task, "g.txt"), "g by hand\n");
    git(task, "add", "g.txt");

    await residual.sync(conflicted(task));
    expect(session.files.value).toEqual([editedF]);
  });

  it("reload reads the residual again from disk", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const { task } = conflictedMerge(["f.txt", "g.txt"]);
    const { residual, session } = residualOn(task);
    await residual.sync(conflicted(task));
    expect(session.files.value.map((f) => f.path)).toEqual(["f.txt", "g.txt"]);
    // What the session holds for g.txt (an edit not saved).
    session.files.value = session.files.value.map((f) => (f.path === "g.txt" ? { ...f, content: "held in memory\n" } : f));

    // The agent: f.txt resolved and staged, g.txt's conflict reworded on disk, still conflicted.
    writeFileSync(join(task, "f.txt"), "f by the agent\n");
    git(task, "add", "f.txt");
    const onDisk = "<<<<<<< HEAD\ntask side, reworded\n=======\nmain side\n>>>>>>> main\n";
    writeFileSync(join(task, "g.txt"), onDisk);
    expect(conflicted(task)).toEqual(["g.txt"]);

    await residual.reload();
    await residual.sync(conflicted(task));
    expect(session.files.value.map((f) => f.path)).toEqual(["g.txt"]);
    expect(session.files.value[0].content).toBe(onDisk);
    expect(session.files.value[0].result.stats.totalConflicts).toBe(1);
  });
});
