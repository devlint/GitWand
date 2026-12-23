/**
 * v4 — The dev-server mirror of the task registry and of the agent lock
 * (`dev-worktree-tasks.mjs`) follows the Rust rules, or manual QA in `dev:web`
 * tests something other than what ships. Real git repos in temp directories;
 * the Rust side is held to it by `tests/parity/worktree-tasks.test.mjs`.
 */
import { describe, it, expect, afterEach, afterAll, beforeAll } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  devCreateWorktree,
  devRemoveWorktree,
  devRestoreAsWorktree,
  devCommonDir,
  devWorktreeGuard,
  // @ts-expect-error — plain ESM module without types, shared with dev-server.mjs
} from "../../dev-worktree-service.mjs";
import {
  devAcquireTasksLock,
  __setLinkForTests,
  __setTokenWriteForTests,
  __setCloseForTests,
  devAgentLock,
  devTasksArchiveRemoved,
  devTasksUnarchive,
  devCleanupStaleLocks,
  devLostRace,
  devLockReason,
  devParsePid,
  devPidAlive,
  devTaskArchive,
  devTaskDismissPr,
  devTaskForget,
  devTaskRename,
  devTaskRestore,
  devTasksLoad,
  devTasksSync,
  devWorktreeAgentLock,
  // @ts-expect-error — plain ESM module without types
} from "../../dev-worktree-tasks.mjs";

const sandboxes: string[] = [];
afterEach(() => {
  for (const s of sandboxes.splice(0)) rmSync(s, { recursive: true, force: true });
});

function repo(): { sandbox: string; path: string; common: string } {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "gw-tasks-")));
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
  return { sandbox, path, common: join(path, ".git") };
}

const task = (path: string, name: string) =>
  devCreateWorktree(path, { name, kind: "task" }, { fetchTimeoutMs: 1 }) as { path: string; warnings: unknown[] };

const lockReason = (cwd: string, wt: string): string | null => {
  const text = execFileSync("git", ["-C", cwd, "worktree", "list", "--porcelain"], { encoding: "utf-8" });
  const block = text.split("\n\n").find((b) => b.split("\n").includes(`worktree ${wt}`)) ?? "";
  const line = block.split("\n").find((l) => l === "locked" || l.startsWith("locked "));
  return line === undefined ? null : line.slice("locked".length).trim();
};

describe("dev-server task registry", { timeout: 30_000 }, () => {
  it("creating a worktree adds a named active task", () => {
    const { path, common } = repo();
    const c = task(path, "Fix Login");
    expect(c.warnings).toEqual([]);
    const all = devTasksLoad(common);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ name: "Fix Login", state: "active", path: c.path, removed: false });
  });

  it("removing a worktree archives its task with the snapshot, whoever made it", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    const out = devRemoveWorktree(path, c.path, { snapshotId: "s1", deleteBranch: true, teardownCode: 0 });
    expect(out.warnings).toEqual([]);
    const [e] = devTasksLoad(common);
    expect(e).toMatchObject({ state: "archived", removed: true, snapshotId: "s1", name: "fix" });

    // A worktree made before the registry gets an archived entry on removal.
    const foreign = join(path, "..", "foreign");
    execFileSync("git", ["-C", path, "worktree", "add", "-q", "-b", "other", foreign]);
    devRemoveWorktree(path, foreign, { confirmNotOwned: true });
    expect(devTasksLoad(common).map((t: { state: string }) => t.state)).toEqual(["archived", "archived"]);
  });

  it("a registry failure is a warning on removal and an IncludeWarning on creation", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    writeFileSync(join(common, "gitwand", "tasks.json"), '{"version":99,"tasks":[]}');
    const out = devRemoveWorktree(path, c.path, { deleteBranch: true, teardownCode: 0 });
    expect(existsSync(c.path)).toBe(false);
    expect(out.warnings.some((w: string) => w.includes("task registry not updated"))).toBe(true);

    const made = task(path, "again");
    expect(existsSync(made.path)).toBe(true);
    expect(made.warnings).toEqual([
      { path: "tasks.json", reason: "registry", detail: expect.stringContaining("task registry not updated") },
    ]);
    // Never overwritten.
    expect(readFileSync(join(common, "gitwand", "tasks.json"), "utf-8")).toBe('{"version":99,"tasks":[]}');
  });

  const snapshotFor = (path: string, id: string) => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf-8" }).trim();
    return { id, kind: "removal", headSha: head, worktree: { path: "/gone/fix", branch: "task/fix", name: "fix" }, worktreeBase: { baseRef: "main", baseCommit: head } };
  };

  it("restoring reactivates the task under its name and replaces the archived entry", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    devRemoveWorktree(path, c.path, { snapshotId: "1-abc", deleteBranch: true, teardownCode: 0 });
    expect(devTasksLoad(common)[0].snapshotId).toBe("1-abc");
    const prims = { listSnapshots: () => [snapshotFor(path, "1-abc")], applySnapshotState: () => {} };
    const r = devRestoreAsWorktree(path, "1-abc", null, prims);
    expect(r.warnings).toEqual([]);
    const all = devTasksLoad(common);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ state: "active", name: "fix", path: r.path, snapshotId: null });
  });

  it("a failed restore leaves no active task and keeps the archived one", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    devRemoveWorktree(path, c.path, { snapshotId: "1-abc", deleteBranch: true, teardownCode: 0 });
    const failing = { listSnapshots: () => [snapshotFor(path, "1-abc")], applySnapshotState: () => { throw new Error("boom"); } };
    expect(() => devRestoreAsWorktree(path, "1-abc", null, failing)).toThrow(/could not be restored/);
    const all = devTasksLoad(common);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ state: "archived", snapshotId: "1-abc" });
  });

  // Mirror of `a_task_on_a_disk_that_is_not_connected_keeps_its_entry` in worktree_tasks.rs.
  it("a task on a disk that is not connected keeps its entry, whatever is done to another", () => {
    const { path, common } = repo();
    const away = task(path, "Fix login").path;
    const entry = () => {
      const text = execFileSync("git", ["-C", path, "worktree", "list", "--porcelain"], { encoding: "utf-8" });
      const listed = [...text.matchAll(/^worktree (.*)$/gm)].map((m) => m[1]);
      return devTasksSync(path, listed).tasks.find((t: { path: string }) => t.path === away);
    };
    const before = entry();
    expect(before.name).toBe("Fix login");
    renameSync(away, `${away}-disk`);

    const records = join(common, "gitwand", "worktrees.json");
    const kept = readFileSync(records);
    rmSync(records);
    mkdirSync(records);
    expect(() => task(path, "undone")).toThrow();
    rmSync(records, { recursive: true });
    writeFileSync(records, kept);
    expect(entry()).toEqual(before);

    for (const deleted of [false, true]) {
      const wt = task(path, "other").path;
      if (deleted) rmSync(wt, { recursive: true });
      devRemoveWorktree(path, wt, { snapshotId: "1-abc", deleteBranch: true });
      expect(entry()).toEqual(before);
    }

    const failing = { listSnapshots: () => [snapshotFor(path, "1-abc")], applySnapshotState: () => { throw new Error("boom"); } };
    expect(() => devRestoreAsWorktree(path, "1-abc", null, failing)).toThrow(/could not be restored/);
    expect(entry()).toEqual(before);

    renameSync(`${away}-disk`, away);
    expect(entry()).toEqual(before);
  });

  it("rename, archive, restore, forget and dismiss work by id", () => {
    const { path, common } = repo();
    task(path, "fix");
    const id = devTasksLoad(common)[0].id;
    devTaskRename(path, id, "  New name ");
    expect(devTasksLoad(common)[0].name).toBe("New name");
    devTaskRename(path, id, "   ");
    expect(devTasksLoad(common)[0].name).toBeNull();
    devTaskDismissPr(path, id, 42);
    expect(devTasksLoad(common)[0].dismissedPr).toBe(42);
    expect(() => devTaskDismissPr(path, id, -1)).toThrow(/invalid number/);
    devTaskArchive(path, id);
    expect(devTasksLoad(common)[0]).toMatchObject({ state: "archived" });
    devTaskRestore(path, id);
    expect(devTasksLoad(common)[0]).toMatchObject({ state: "active", archivedAt: null });
    expect(() => devTaskRename(path, "nope", "x")).toThrow("unknown task nope");
    devTaskForget(path, id);
    expect(devTasksLoad(common)).toEqual([]);
  });

  it("refuses an empty cwd and a non-string id", () => {
    const { path } = repo();
    task(path, "fix");
    expect(() => devTasksSync("", [])).toThrow("invalid cwd: empty");
    expect(() => devTasksSync("  ", [])).toThrow("invalid cwd: empty");
    for (const bad of [undefined, null, 7, {}]) {
      expect(() => devTaskRename(path, bad, "x")).toThrow("invalid id: expected a string");
      expect(() => devTaskDismissPr(path, bad, 1)).toThrow("invalid id: expected a string");
      expect(() => devTaskArchive(path, bad)).toThrow("invalid id: expected a string");
    }
  });

  it("keeps a field named __proto__, top-level and per entry, through a rewrite", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    const file = join(common, "gitwand", "tasks.json");
    const raw = JSON.parse(readFileSync(file, "utf-8"));
    const text = JSON.stringify(raw).replace('"tasks"', '"__proto__":{"top":1},"tasks"').replace('"id"', '"__proto__":{"each":2},"id"');
    writeFileSync(file, text);
    // A listed worktree that is new forces a rewrite.
    const other = join(path, "..", "other");
    execFileSync("git", ["-C", path, "worktree", "add", "-q", "-b", "other", other]);
    devTasksSync(path, [path, c.path, other]);
    const back = JSON.parse(readFileSync(file, "utf-8"));
    expect(Object.prototype.hasOwnProperty.call(back, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(back, "__proto__")?.value).toEqual({ top: 1 });
    expect(Object.getOwnPropertyDescriptor(back.tasks[0], "__proto__")?.value).toEqual({ each: 2 });
    expect(back.tasks).toHaveLength(3);
  });

  it("a hidden task whose worktree was removed from a terminal cannot be restored", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    const id = devTasksLoad(common)[0].id;
    devTaskArchive(path, id);
    execFileSync("git", ["-C", path, "worktree", "remove", "--force", c.path]);
    expect(() => devTaskRestore(path, id)).toThrow("this task's worktree is gone; it cannot be restored");
    expect(devTasksLoad(common)[0]).toMatchObject({ state: "archived", name: "fix" });
  });

  it("a worktree re-created at a removed task's path is a new task", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    devRemoveWorktree(path, c.path, { snapshotId: "s1", deleteBranch: true, teardownCode: 0 });
    execFileSync("git", ["-C", path, "worktree", "add", "-q", "-b", "again", c.path]);
    const snap = devTasksSync(path, [path, c.path]);
    const at = snap.tasks.filter((t: { path: string }) => t.path === c.path);
    expect(at.map((t: { state: string }) => t.state)).toEqual(["archived", "active"]);
    expect(at[1].name).toBeNull();
    expect(devTasksSync(path, [path, c.path]).tasks).toHaveLength(snap.tasks.length);
  });

  it("a failed removal leaves the task as it was", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    writeFileSync(join(c.path, "README.md"), "dirty\n");
    const before = devTasksLoad(common);
    expect(() => devRemoveWorktree(path, c.path, { teardownCode: 0 })).toThrow(/git worktree remove failed/);
    expect(devTasksLoad(common)).toEqual(before);
  });

  it("an unnamed task is restored unnamed", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    devTaskRename(path, devTasksLoad(common)[0].id, null);
    devRemoveWorktree(path, c.path, { snapshotId: "1-abc", deleteBranch: true, teardownCode: 0 });
    const prims = { listSnapshots: () => [snapshotFor(path, "1-abc")], applySnapshotState: () => {} };
    const r = devRestoreAsWorktree(path, "1-abc", null, prims);
    expect(devTasksLoad(common)).toEqual([expect.objectContaining({ path: r.path, state: "active", name: null })]);
  });

  it("a failed restore onto its own archived path gives the snapshot's entry back", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    const target = join(dirname(c.path), "fix-restored");
    // An archived entry holding the snapshot, at the very path the restore creates.
    devRemoveWorktree(path, c.path, { deleteBranch: true, teardownCode: 0 });
    devTasksArchiveRemoved(common, target, "2-def", true);
    const held = devTasksLoad(common).find((e: { snapshotId: string | null }) => e.snapshotId === "2-def");
    const snap = { ...snapshotFor(path, "2-def"), worktree: { path: target, branch: "restore/fix", name: "fix" } };
    const failing = { listSnapshots: () => [snap], applySnapshotState: () => { throw new Error("boom"); } };
    expect(() => devRestoreAsWorktree(path, "2-def", "fix", failing)).toThrow(/could not be restored/);
    expect(devTasksLoad(common).find((e: { snapshotId: string | null }) => e.snapshotId === "2-def")).toEqual(held);
  });

  it("a write waits for the registry lock, takes over a stale one and uses its own temp file", () => {
    const { path, common } = repo();
    task(path, "fix");
    const lock = join(common, "gitwand", "tasks.lock");
    // A fresh lock is held: a busy writer gives up.
    const release = devAcquireTasksLock(lock);
    expect(() => devAcquireTasksLock(lock, 30)).toThrow(/task registry is busy/);
    release();
    // Old enough to be a dead writer's.
    writeFileSync(lock, "1");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    mkdirSync(join(common, "gitwand", "tasks.json.tmp"));
    devTaskRename(path, devTasksLoad(common)[0].id, "Taken");
    expect(devTasksLoad(common)[0].name).toBe("Taken");
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(join(common, "gitwand")).filter((n) => n.endsWith(".tmp"))).toEqual(["tasks.json.tmp"]);
  });

  it("without hard links (exFAT, some network mounts) the registry still locks", () => {
    const { path, common } = repo();
    task(path, "fix");
    const lock = join(common, "gitwand", "tasks.lock");
    __setLinkForTests(() => {
      throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
    });
    try {
      devTaskRename(path, devTasksLoad(common)[0].id, "Still");
      expect(devTasksLoad(common)[0].name).toBe("Still");
      const release = devAcquireTasksLock(lock, 50);
      expect(readFileSync(lock, "utf-8")).toMatch(new RegExp(`^${process.pid} `));
      expect(() => devAcquireTasksLock(lock, 30)).toThrow(/busy/);
      release();
      expect(existsSync(lock)).toBe(false);
    } finally {
      __setLinkForTests(null);
    }
  });

  it("a token written in short chunks is written whole; a write making no progress fails cleanly", () => {
    const { common } = repo();
    const lock = join(common, "gitwand", "tasks.lock");
    __setLinkForTests(() => {
      throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
    });
    try {
      // One byte per call, as a short write may do.
      __setTokenWriteForTests((fd: number, buf: Buffer, off: number) => writeSync(fd, buf, off, 1));
      const release = devAcquireTasksLock(lock, 50);
      expect(readFileSync(lock, "utf-8")).toMatch(new RegExp(`^${process.pid} [0-9a-f]{32}$`));
      release();
      expect(existsSync(lock)).toBe(false);
      __setTokenWriteForTests(() => 0);
      expect(() => devAcquireTasksLock(lock, 50)).toThrow(/cannot lock/);
      expect(existsSync(lock)).toBe(false);
    } finally {
      __setTokenWriteForTests(null);
      __setLinkForTests(null);
    }
  });

  it("a lock whose close fails is removed and the error reported", () => {
    const { common } = repo();
    const lock = join(common, "gitwand", "tasks.lock");
    __setLinkForTests(() => {
      throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
    });
    __setCloseForTests((fd: number) => {
      closeSync(fd);
      throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" });
    });
    try {
      expect(() => devAcquireTasksLock(lock, 50)).toThrow(/cannot lock .*EIO: i\/o error, close/);
      expect(existsSync(lock)).toBe(false);
    } finally {
      __setCloseForTests(null);
      __setLinkForTests(null);
    }
    // Nothing left behind: the next writer gets it at once.
    devAcquireTasksLock(lock, 50)();
  });

  it("a token that cannot be written leaves no empty lock behind", () => {
    const { common } = repo();
    const lock = join(common, "gitwand", "tasks.lock");
    __setLinkForTests(() => {
      throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
    });
    try {
      __setTokenWriteForTests(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      });
      expect(() => devAcquireTasksLock(lock, 50)).toThrow(/cannot lock/);
      __setTokenWriteForTests(null);
      expect(existsSync(lock)).toBe(false);
      // The next writer gets the lock at once, not after the stale delay.
      devAcquireTasksLock(lock, 50)();
    } finally {
      __setTokenWriteForTests(null);
      __setLinkForTests(null);
    }
  });

  it("crash leftovers are swept once stale", () => {
    const { common } = repo();
    const dir = join(common, "gitwand");
    mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 120_000);
    for (const n of ["tasks.lock.old1.tmp", "tasks.lock.old2.claim", "tasks.lock.fresh.tmp", "other.tmp"]) writeFileSync(join(dir, n), "x");
    for (const n of ["tasks.lock.old1.tmp", "tasks.lock.old2.claim", "other.tmp"]) utimesSync(join(dir, n), old, old);
    devAcquireTasksLock(join(dir, "tasks.lock"), 50)();
    expect(readdirSync(dir).sort()).toEqual(["other.tmp", "tasks.lock.fresh.tmp"]);
  });

  it("a release never removes a successor's lock", () => {
    const { common } = repo();
    const lock = join(common, "gitwand", "tasks.lock");
    const release = devAcquireTasksLock(lock);
    // Taken over meanwhile (this holder outlived the stale delay).
    rmSync(lock);
    writeFileSync(lock, "4242 successor");
    release();
    expect(readFileSync(lock, "utf-8")).toBe("4242 successor");
    expect(readdirSync(join(common, "gitwand")).filter((n) => n.startsWith("tasks.lock."))).toEqual([]);
    // A holder that finds its own token removes it.
    rmSync(lock);
    devAcquireTasksLock(lock)();
    expect(existsSync(lock)).toBe(false);
  });

  it("a takeover in progress elsewhere is waited for, not raced", () => {
    const { common } = repo();
    const lock = join(common, "gitwand", "tasks.lock");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, "1 dead");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    // Another contender is taking it over: this one does not remove it itself.
    writeFileSync(`${lock}.takeover`, "");
    expect(() => devAcquireTasksLock(lock, 50)).toThrow(/busy|stale/);
    expect(readFileSync(lock, "utf-8")).toBe("1 dead");
    rmSync(`${lock}.takeover`);
    devAcquireTasksLock(lock, 50)();
    expect(existsSync(lock)).toBe(false);
  });

  it("undoing an archive drops the fresh entry a sync made meanwhile", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    const id = devTasksLoad(common)[0].id;
    const done = devTasksArchiveRemoved(common, c.path, "s", true);
    expect(devTasksSync(path, [path, c.path]).tasks.filter((t: { path: string }) => t.path === c.path)).toHaveLength(2);
    devTasksUnarchive(common, done);
    const at = devTasksLoad(common).filter((t: { path: string }) => t.path === c.path);
    expect(at).toEqual([expect.objectContaining({ id, name: "fix", state: "active" })]);
  });

  it("a removed task cannot be restored", () => {
    const { path, common } = repo();
    const c = task(path, "fix");
    devRemoveWorktree(path, c.path, { deleteBranch: true, teardownCode: 0 });
    const id = devTasksLoad(common)[0].id;
    expect(() => devTaskRestore(path, id)).toThrow("this task's worktree was removed; it cannot be restored");
  });

  it("tasks_sync answers the snapshot the app does", () => {
    const { path, common } = repo();
    const c = task(path, "mine");
    const snap = devTasksSync(path, [path, c.path]);
    expect(snap.owned).toEqual([c.path]);
    expect(snap.commonDir).toBe(common);
    expect(snap.defaultBranch).toBeNull();
    expect(snap.readonlyError).toBeNull();
    expect(snap.tasks.map((t: { path: string }) => t.path)).toEqual([c.path, path]);
  });
});

describe("dev-server agent lock", { timeout: 30_000 }, () => {
  it("locks, sees its own lock again, then unlocks", () => {
    const { path } = repo();
    const c = task(path, "fix");
    expect(devAgentLock(path, c.path, true, 4242)).toBe("locked");
    expect(lockReason(path, c.path)).toBe(devLockReason(4242));
    expect(devAgentLock(path, c.path, true, 4242)).toBe("unchanged");
    expect(devAgentLock(path, c.path, true, 7)).toBe("alreadyLockedByOther");
    expect(devAgentLock(path, c.path, false, 7)).toBe("unchanged");
    expect(devAgentLock(path, c.path, false, 4242)).toBe("unlocked");
    expect(lockReason(path, c.path)).toBeNull();
    expect(devAgentLock(path, c.path, false, 4242)).toBe("unchanged");
  });

  it("the command locks with this process's pid", () => {
    const { path } = repo();
    const c = task(path, "fix");
    expect(devWorktreeAgentLock(path, c.path, true)).toBe("locked");
    expect(lockReason(path, c.path)).toBe(devLockReason(process.pid));
    expect(devWorktreeAgentLock(path, c.path, false)).toBe("unlocked");
    expect(() => devWorktreeAgentLock(path, " ", true)).toThrow("invalid path: empty");
  });

  it("never touches a foreign lock, and the main worktree is not linked", () => {
    const { path } = repo();
    const c = task(path, "fix");
    execFileSync("git", ["-C", path, "worktree", "lock", "--reason", "busy", c.path]);
    expect(devAgentLock(path, c.path, true)).toBe("alreadyLockedByOther");
    expect(devAgentLock(path, c.path, false)).toBe("unchanged");
    expect(lockReason(path, c.path)).toBe("busy");
    expect(devAgentLock(path, path, true)).toBe("notLinked");
  });

  it("lifts the lock of a dead instance only, never this process's own", () => {
    const { path } = repo();
    const a = task(path, "dead");
    const b = task(path, "me");
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid as number;
    execFileSync("git", ["-C", path, "worktree", "lock", "--reason", devLockReason(dead), a.path]);
    execFileSync("git", ["-C", path, "worktree", "lock", "--reason", devLockReason(process.pid), b.path]);
    devCleanupStaleLocks(path);
    expect(lockReason(path, a.path)).toBeNull();
    expect(lockReason(path, b.path)).toBe(devLockReason(process.pid));
  });

  it("the guard lifts a dead instance's lock before its verdict, like guard.rs", () => {
    const { path } = repo();
    const a = task(path, "dead");
    const b = task(path, "foreign");
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid as number;
    execFileSync("git", ["-C", path, "worktree", "lock", "--reason", devLockReason(dead), a.path]);
    execFileSync("git", ["-C", path, "worktree", "lock", "--reason", "busy", b.path]);
    expect(devWorktreeGuard(path, a.path)).toMatchObject({ untouchable: false, reasons: [], lock_reason: null });
    expect(lockReason(path, a.path)).toBeNull();
    expect(devWorktreeGuard(path, b.path)).toMatchObject({ untouchable: true, reasons: ["locked"], lock_reason: "busy" });
  });

  describe("liveness", () => {
    let child: ChildProcess;
    beforeAll(() => {
      child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore" });
    });
    afterAll(() => {
      child.kill();
    });
    it("a running process is alive, a bad pid is not", () => {
      expect(devPidAlive(child.pid)).toBe(true);
      expect(devPidAlive(process.pid)).toBe(true);
      for (const p of [0, -1, 1.5, 2 ** 31, Number.NaN]) expect(devPidAlive(p)).toBe(false);
    });
  });

  it("a lost lock race maps to the holder", () => {
    expect(devLostRace("busy", 7)).toBe("alreadyLockedByOther");
    expect(devLostRace("", 7)).toBe("alreadyLockedByOther");
    expect(devLostRace(devLockReason(8), 7)).toBe("alreadyLockedByOther");
    expect(devLostRace(devLockReason(7), 7)).toBe("unchanged");
    expect(devLostRace(null, 7)).toBeNull();
  });

  it("parses only the exact reason shape", () => {
    expect(devParsePid(devLockReason(4242))).toBe(4242);
    expect(devParsePid("GitWand: agent running (pid 4294967296)")).toBeNull();
    expect(devParsePid("GitWand: agent running (pid 1 )")).toBeNull();
    expect(devParsePid("busy")).toBeNull();
    expect(devParsePid(null)).toBeNull();
  });
});
