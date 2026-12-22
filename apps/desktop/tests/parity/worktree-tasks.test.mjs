/**
 * Parity tests — the v4 task registry and the agent lock: Rust (`tasks_sync`,
 * `worktree_agent_lock`, `agent_lock::reason` / `parse_pid` through the parity
 * probe) vs the dev-server (`/api/tasks-sync`, `/api/worktree-agent-lock`,
 * `dev-worktree-tasks.mjs`).
 *
 * `tasks_sync` rewrites `tasks.json`, so each case drives two independent
 * fixture repos with the same seed file: the probe on one, the dev-server on
 * the other. Repo paths, generated ids and clocks are normalized; the snapshot
 * and the file left behind must then be equal.
 *
 * The probe is a new process per call, so its lock pid is never the pid it
 * saw before: sequences that need one process to see its own lock again
 * (unchanged, unlocked) are covered in `src/__tests__/worktreeTasks.devserver.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";
import { fixtureClean } from "./fixtures.mjs";
import {
  devLockReason,
  devParsePid,
  devTasksArchiveRemoved,
  devTasksForgetActiveAt,
  devTasksForgetSnapshot,
  devTasksPutBack,
  devTasksUpsertCreated,
} from "../../dev-worktree-tasks.mjs";

const GENERATED_ID = /^[0-9a-f]{32}$/;

function linked(cwd, name) {
  const path = `${cwd}.wt/${name}`;
  execFileSync("git", ["-C", cwd, "worktree", "add", "-q", "-b", name, path]);
  return realpathSync(path);
}

const registryFile = (cwd) => join(cwd, ".git", "gitwand", "tasks.json");

function seed(cwd, text) {
  mkdirSync(join(cwd, ".git", "gitwand"), { recursive: true });
  writeFileSync(registryFile(cwd), text);
}

/** How far a clock read during the run may be from the test's own clock, in seconds. */
const CLOCK_WINDOW = 120;

/** Pure. A clock read during the run: within `CLOCK_WINDOW` of `now` (seconds). */
const isRunClock = (v, now) => typeof v === "number" && Math.abs(v - now) <= CLOCK_WINDOW;

/**
 * Replaces the repo path, generated ids and the clocks read during the run
 * (only those: a seeded timestamp, however large, is compared as it is).
 */
function norm(value, cwd) {
  const text = JSON.stringify(value).split(cwd).join("<R>");
  const v = JSON.parse(text);
  const now = Date.now() / 1000;
  const visit = (x) => {
    if (Array.isArray(x)) return x.forEach(visit);
    if (!x || typeof x !== "object") return;
    if (typeof x.id === "string" && GENERATED_ID.test(x.id)) x.id = "<new>";
    for (const k of ["createdAt", "archivedAt"]) if (isRunClock(x[k], now)) x[k] = "<now>";
    Object.values(x).forEach(visit);
  };
  visit(v);
  return v;
}

/** Same state in two repos: [rustCwd, nodeCwd, nameToPath(cwd)]. */
function twins(names) {
  const a = fixtureClean();
  const b = fixtureClean();
  const wt = (cwd) => Object.fromEntries(names.map((n) => [n, linked(cwd, n)]));
  return [a, b, wt(a), wt(b)];
}

const fileOf = (cwd, raw = false) => {
  const text = readFileSync(registryFile(cwd), "utf-8");
  return raw ? text : JSON.parse(text);
};

/** Rewrites the seed's `<R>` marker with each repo's own path. */
const spell = (template, cwd) => template.split("<R>").join(cwd);

describe("parity: tasks-sync", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  /**
   * Seeds both repos (when `template` is given), syncs the same listing and
   * compares the snapshot and the file. `listing(cwd, paths)` gives the listed
   * paths of one repo.
   */
  async function check({ template = null, names = ["a", "b"], listing }) {
    const [rustCwd, nodeCwd, rustWt, nodeWt] = twins(names);
    if (template !== null) {
      seed(rustCwd, spell(template, rustCwd));
      seed(nodeCwd, spell(template, nodeCwd));
    }
    const probe = runProbe("tasks-sync", { cwd: rustCwd, listed: listing(rustCwd, rustWt) });
    expect(probe.ok, JSON.stringify(probe)).toBe(true);
    const res = await dev.fetch("/api/tasks-sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: nodeCwd, listed: listing(nodeCwd, nodeWt) }),
    });
    expect(res.ok, await res.clone().text()).toBe(true);
    const node = await res.json();
    const rust = norm(probe.value, rustCwd);
    const nodeN = norm(node, nodeCwd);
    expect(nodeN).toEqual(rust);
    const hasFile = existsSync(registryFile(rustCwd));
    expect(existsSync(registryFile(nodeCwd))).toBe(hasFile);
    if (hasFile) {
      expect(norm(fileOf(nodeCwd), nodeCwd)).toEqual(norm(fileOf(rustCwd), rustCwd));
    }
    return { rust, rustCwd, nodeCwd };
  }

  const all = (cwd, wt) => [cwd, ...Object.values(wt)];

  it("first sight: listed worktrees become active entries, the file gets its version", async () => {
    const { rust } = await check({ listing: all });
    expect(rust.tasks).toHaveLength(3);
    expect(rust.tasks.every((t) => t.state === "active")).toBe(true);
    expect(rust.readonlyError).toBeNull();
  });

  it("drops active entries that are no longer listed, keeps archived ones", async () => {
    const seedTemplate = JSON.stringify({
      version: 1,
      tasks: [
        { id: "ka", path: "<R>.wt/a", name: "A", state: "active", createdAt: 5, archivedAt: null, removed: false, snapshotId: null, dismissedPr: null },
        { id: "kb", path: "<R>.wt/b", name: null, state: "archived", createdAt: 6, archivedAt: 7, removed: false, snapshotId: null, dismissedPr: null },
        { id: "kgone", path: "<R>.wt/gone", name: null, state: "active", createdAt: 8, archivedAt: null, removed: false, snapshotId: null, dismissedPr: null },
      ],
    });
    const { rust } = await check({ template: seedTemplate, listing: (cwd, wt) => [wt.a] });
    expect(rust.tasks.map((t) => t.id)).toEqual(["ka", "kb"]);
  });

  it("an archived worktree stays hidden when listed again", async () => {
    const seedTemplate = JSON.stringify({
      version: 1,
      tasks: [{ id: "kb", path: "<R>.wt/b", name: "B", state: "archived", createdAt: 6, archivedAt: 7, removed: false, snapshotId: null, dismissedPr: 12 }],
    });
    const { rust } = await check({ template: seedTemplate, listing: all });
    const b = rust.tasks.find((t) => t.id === "kb");
    expect(b.state).toBe("archived");
    expect(b.dismissedPr).toBe(12);
    expect(rust.tasks).toHaveLength(3);
  });

  it("another spelling of a listed path matches its entry (`..`, symlink-free)", async () => {
    const seedTemplate = JSON.stringify({
      version: 1,
      tasks: [{ id: "ka", path: "<R>.wt/a/../a", name: "A", state: "active", createdAt: 5 }],
    });
    const { rust } = await check({ template: seedTemplate, names: ["a"], listing: (cwd, wt) => [wt.a] });
    expect(rust.tasks.map((t) => t.id)).toEqual(["ka"]);
  });

  it("a worktree re-created at a removed task's path is a new task; a hidden one stays hidden", async () => {
    const seedTemplate = JSON.stringify({
      version: 1,
      tasks: [
        { id: "ka", path: "<R>.wt/a", name: "A", state: "archived", createdAt: 5, archivedAt: 6, removed: true, snapshotId: "s1", dismissedPr: null },
        { id: "kb", path: "<R>.wt/b", name: "B", state: "archived", createdAt: 5, archivedAt: 6, removed: false, snapshotId: null, dismissedPr: null },
      ],
    });
    const { rust } = await check({ template: seedTemplate, listing: all });
    const at = (p) => rust.tasks.filter((t) => t.path === p);
    expect(at("<R>.wt/a").map((t) => [t.id, t.state])).toEqual([["ka", "archived"], ["<new>", "active"]]);
    expect(at("<R>.wt/b").map((t) => t.id)).toEqual(["kb"]);
  });

  it("keeps one active entry per path: the named one, else the oldest", async () => {
    const seedTemplate = JSON.stringify({
      version: 1,
      tasks: [
        { id: "a-old", path: "<R>.wt/a", name: null, state: "active", createdAt: 2 },
        { id: "a-named", path: "<R>.wt/a", name: "A", state: "active", createdAt: 9 },
        { id: "b-late", path: "<R>.wt/b", name: null, state: "active", createdAt: 7 },
        { id: "b-old", path: "<R>.wt/b", name: null, state: "active", createdAt: 3 },
      ],
    });
    const { rust } = await check({ template: seedTemplate, listing: all });
    expect(rust.tasks.filter((t) => t.id !== "<new>").map((t) => t.id)).toEqual(["a-named", "b-old"]);
  });

  it("a seeded timestamp far from now is compared as it is, not as a clock", async () => {
    // 2_000_000_000 is in 2033: a clock rule on "any value > 1e9" would hide a mismatch.
    const seedTemplate = JSON.stringify({
      version: 1,
      tasks: [{ id: "kb", path: "<R>.wt/b", name: null, state: "archived", createdAt: 2_000_000_000, archivedAt: 2_000_000_001, removed: false, snapshotId: null, dismissedPr: null }],
    });
    const { rust } = await check({ template: seedTemplate, listing: all });
    expect(rust.tasks.find((t) => t.id === "kb")).toMatchObject({ createdAt: 2_000_000_000, archivedAt: 2_000_000_001 });
    expect(rust.tasks.filter((t) => t.id === "<new>").every((t) => t.createdAt === "<now>")).toBe(true);
    const now = Date.now() / 1000;
    expect(isRunClock(now - 100, now)).toBe(true);
    expect(isRunClock(now + 100, now)).toBe(true);
    expect(isRunClock(now - 200, now)).toBe(false);
    expect(isRunClock(2_000_000_000, now)).toBe(false);
  });

  it("keeps top-level and per-entry fields it does not know", async () => {
    const seedTemplate = JSON.stringify({
      version: 1,
      futureTop: { nested: [1, 2, 3], flag: true },
      tasks: [{ id: "ka", path: "<R>.wt/a", name: "A", state: "active", createdAt: 5, archivedAt: null, removed: false, snapshotId: null, dismissedPr: null, futureField: "x", other: null }],
    });
    const { rustCwd, nodeCwd } = await check({ template: seedTemplate, listing: all });
    for (const cwd of [rustCwd, nodeCwd]) {
      const f = fileOf(cwd);
      expect(f.futureTop).toEqual({ nested: [1, 2, 3], flag: true });
      expect(f.tasks.find((t) => t.id === "ka").futureField).toBe("x");
    }
  });

  it("caps archived entries at 100, dropping the oldest", async () => {
    const tasks = Array.from({ length: 105 }, (_, i) => ({
      id: `old${i}`,
      path: `<R>.wt/old${i}`,
      name: null,
      state: "archived",
      createdAt: 1,
      // Shuffled order: the cap goes by archivedAt, not by position.
      archivedAt: ((i * 37) % 105) + 1,
      removed: true,
      snapshotId: null,
      dismissedPr: null,
    }));
    const { rust } = await check({ template: JSON.stringify({ version: 1, tasks }), listing: all });
    expect(rust.tasks.filter((t) => t.state === "archived")).toHaveLength(100);
  });

  it("a registry that needs no change is left byte for byte as it was", async () => {
    // Odd formatting and missing optional fields: nothing to reconcile.
    const text = `{"version":1,"tasks":[{"id":"ka","path":"<R>.wt/a","state":"active","createdAt":5},{"id":"kb","path":"<R>.wt/b","state":"archived","createdAt":6,"removed":true}]}`;
    const { rustCwd, nodeCwd } = await check({ template: text, listing: (cwd, wt) => [wt.a] });
    expect(fileOf(rustCwd, true)).toBe(spell(text, rustCwd));
    expect(fileOf(nodeCwd, true)).toBe(spell(text, nodeCwd));
  });

  it("an unknown version gives readonlyError on both and is never rewritten", async () => {
    const text = '{"version":99,"tasks":[]}';
    const { rust, rustCwd, nodeCwd } = await check({ template: text, listing: all });
    expect(rust.tasks).toEqual([]);
    expect(rust.readonlyError).toContain("has version 99, this GitWand reads version 1");
    expect(fileOf(rustCwd, true)).toBe(text);
    expect(fileOf(nodeCwd, true)).toBe(text);
  });

  it("an unreadable registry gives readonlyError on both and is never rewritten", async () => {
    const [rustCwd, nodeCwd, rustWt, nodeWt] = twins(["a"]);
    for (const cwd of [rustCwd, nodeCwd]) seed(cwd, "{ not json");
    const probe = runProbe("tasks-sync", { cwd: rustCwd, listed: [rustWt.a] });
    expect(probe.ok, JSON.stringify(probe)).toBe(true);
    const res = await dev.fetch("/api/tasks-sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: nodeCwd, listed: [nodeWt.a] }),
    });
    const node = await res.json();
    for (const snap of [probe.value, node]) {
      expect(snap.tasks).toEqual([]);
      expect(snap.readonlyError).toContain("unreadable task registry");
    }
    expect(fileOf(rustCwd, true)).toBe("{ not json");
    expect(fileOf(nodeCwd, true)).toBe("{ not json");
  });

  it("an entry of the wrong shape makes the registry unreadable on both", async () => {
    const [rustCwd, nodeCwd] = twins([]);
    const text = '{"version":1,"tasks":[{"id":"x","path":"/p","state":"sleeping","createdAt":1}]}';
    for (const cwd of [rustCwd, nodeCwd]) seed(cwd, text);
    const probe = runProbe("tasks-sync", { cwd: rustCwd, listed: [] });
    const res = await dev.fetch("/api/tasks-sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: nodeCwd, listed: [] }),
    });
    const node = await res.json();
    expect(probe.value.readonlyError).toContain("unreadable task registry");
    expect(node.readonlyError).toContain("unreadable task registry");
  });

  it("reports the owned paths and the default branch like the app", async () => {
    const [rustCwd, nodeCwd, rustWt, nodeWt] = twins(["a"]);
    for (const [cwd, wt] of [[rustCwd, rustWt], [nodeCwd, nodeWt]]) {
      // A worktrees.json record makes `a` owned; origin/HEAD names the default branch.
      mkdirSync(join(cwd, ".git", "gitwand"), { recursive: true });
      writeFileSync(
        join(cwd, ".git", "gitwand", "worktrees.json"),
        JSON.stringify([{ path: wt.a, branch: "a", base_ref: "main", base_commit: "0".repeat(40), created_at: 1, kind: "task", source_branch: "main" }]),
      );
      execFileSync("git", ["-C", cwd, "update-ref", "refs/remotes/origin/main", "HEAD"]);
      execFileSync("git", ["-C", cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    }
    const probe = runProbe("tasks-sync", { cwd: rustCwd, listed: [rustCwd, rustWt.a] });
    const res = await dev.fetch("/api/tasks-sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: nodeCwd, listed: [nodeCwd, nodeWt.a] }),
    });
    const rust = norm(probe.value, rustCwd);
    const node = norm(await res.json(), nodeCwd);
    expect(node).toEqual(rust);
    expect(rust.owned).toEqual(["<R>.wt/a"]);
    expect(rust.defaultBranch).toBe("main");
  });

  // ── Stale locks lifted by tasks-sync ──────────────────────────────────────

  const lockedReason = (cwd, path) => {
    const text = execFileSync("git", ["-C", cwd, "worktree", "list", "--porcelain"], { encoding: "utf-8" });
    const block = text.split("\n\n").find((b) => b.split("\n").includes(`worktree ${path}`)) ?? "";
    const line = block.split("\n").find((l) => l === "locked" || l.startsWith("locked "));
    return line === undefined ? null : line.slice("locked".length).trim();
  };

  const deadPid = () => {
    const r = spawnSync(process.execPath, ["-e", "0"]);
    return r.pid;
  };

  it("lifts the lock of a dead GitWand instance, keeps live and foreign ones", async () => {
    const dead = deadPid();
    const reasons = {
      dead: devLockReason(dead),
      alive: devLockReason(process.pid),
      foreign: "busy",
      lookalike: `${devLockReason(dead)} extra`,
    };
    const [rustCwd, nodeCwd, rustWt, nodeWt] = twins(Object.keys(reasons));
    for (const [cwd, wt] of [[rustCwd, rustWt], [nodeCwd, nodeWt]]) {
      for (const [n, r] of Object.entries(reasons)) execFileSync("git", ["-C", cwd, "worktree", "lock", "--reason", r, wt[n]]);
    }
    const listed = (cwd, wt) => [cwd, ...Object.values(wt)];
    const probe = runProbe("tasks-sync", { cwd: rustCwd, listed: listed(rustCwd, rustWt) });
    expect(probe.ok, JSON.stringify(probe)).toBe(true);
    const res = await dev.fetch("/api/tasks-sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: nodeCwd, listed: listed(nodeCwd, nodeWt) }),
    });
    expect(res.ok).toBe(true);
    for (const [cwd, wt] of [[rustCwd, rustWt], [nodeCwd, nodeWt]]) {
      expect(lockedReason(cwd, wt.dead)).toBeNull();
      expect(lockedReason(cwd, wt.alive)).toBe(reasons.alive);
      expect(lockedReason(cwd, wt.foreign)).toBe("busy");
      expect(lockedReason(cwd, wt.lookalike)).toBe(reasons.lookalike);
    }
  });

  it("the guard lifts a dead instance's lock before its verdict, keeps a foreign one", async () => {
    const dead = deadPid();
    const reasons = { dead: devLockReason(dead), foreign: "busy" };
    const [rustCwd, nodeCwd, rustWt, nodeWt] = twins(Object.keys(reasons));
    for (const [cwd, wt] of [[rustCwd, rustWt], [nodeCwd, nodeWt]]) {
      for (const [n, r] of Object.entries(reasons)) execFileSync("git", ["-C", cwd, "worktree", "lock", "--reason", r, wt[n]]);
    }
    for (const n of Object.keys(reasons)) {
      const probe = runProbe("worktree-guard", { cwd: rustCwd, path: rustWt[n] });
      expect(probe.ok, JSON.stringify(probe)).toBe(true);
      const res = await dev.fetch("/api/worktree-guard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: nodeCwd, path: nodeWt[n] }),
      });
      expect(await res.json()).toEqual(probe.value);
    }
    for (const [cwd, wt] of [[rustCwd, rustWt], [nodeCwd, nodeWt]]) {
      expect(lockedReason(cwd, wt.dead)).toBeNull();
      expect(lockedReason(cwd, wt.foreign)).toBe("busy");
    }
  });
});

describe("parity: agent lock", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  const lock = async (cwd, path, active, side) => {
    if (side === "rust") {
      const r = runProbe("worktree-agent-lock", { cwd, path, active });
      return r.ok ? r.value : { error: r.error };
    }
    const res = await dev.fetch("/api/worktree-agent-lock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, path, active }),
    });
    return res.ok ? await res.json() : { error: (await res.json()).error };
  };

  const reasonOf = (cwd, path) => {
    const text = execFileSync("git", ["-C", cwd, "worktree", "list", "--porcelain"], { encoding: "utf-8" });
    const block = text.split("\n\n").find((b) => b.split("\n").includes(`worktree ${path}`)) ?? "";
    const line = block.split("\n").find((l) => l === "locked" || l.startsWith("locked "));
    return line === undefined ? null : line.slice("locked".length).trim().replace(/\(pid \d+\)/, "(pid N)");
  };

  /** Same call on both sides; returns the outcome and the lock reason each left. */
  async function both(prep, call) {
    const [rustCwd, nodeCwd, rustWt, nodeWt] = twins(["a"]);
    if (prep) for (const [cwd, wt] of [[rustCwd, rustWt], [nodeCwd, nodeWt]]) prep(cwd, wt);
    const out = {};
    for (const [side, cwd, wt] of [["rust", rustCwd, rustWt], ["node", nodeCwd, nodeWt]]) {
      const p = call(cwd, wt);
      out[side] = { outcome: await lock(cwd, p.path, p.active, side), reason: null };
      out[side].reason = reasonOf(cwd, wt.a);
    }
    expect(out.node).toEqual(out.rust);
    return out.rust;
  }

  it("locks an unlocked linked worktree with the pid reason", async () => {
    const r = await both(null, (cwd, wt) => ({ path: wt.a, active: true }));
    expect(r).toEqual({ outcome: "locked", reason: "GitWand: agent running (pid N)" });
  });

  it("unlocking an unlocked worktree changes nothing", async () => {
    const r = await both(null, (cwd, wt) => ({ path: wt.a, active: false }));
    expect(r).toEqual({ outcome: "unchanged", reason: null });
  });

  it("never touches a lock somebody else holds", async () => {
    const prep = (cwd, wt) => execFileSync("git", ["-C", cwd, "worktree", "lock", "--reason", "busy", wt.a]);
    expect(await both(prep, (cwd, wt) => ({ path: wt.a, active: true }))).toEqual({ outcome: "alreadyLockedByOther", reason: "busy" });
    expect(await both(prep, (cwd, wt) => ({ path: wt.a, active: false }))).toEqual({ outcome: "unchanged", reason: "busy" });
  });

  it("a lock with no reason is somebody else's too", async () => {
    const prep = (cwd, wt) => execFileSync("git", ["-C", cwd, "worktree", "lock", wt.a]);
    expect(await both(prep, (cwd, wt) => ({ path: wt.a, active: true }))).toEqual({ outcome: "alreadyLockedByOther", reason: "" });
    expect(await both(prep, (cwd, wt) => ({ path: wt.a, active: false }))).toEqual({ outcome: "unchanged", reason: "" });
  });

  it("the main worktree and an unknown path are notLinked", async () => {
    expect(await both(null, (cwd) => ({ path: cwd, active: true }))).toMatchObject({ outcome: "notLinked" });
    expect(await both(null, (cwd) => ({ path: `${cwd}.wt/nope`, active: true }))).toMatchObject({ outcome: "notLinked" });
  });

  it("an empty path is refused on both", async () => {
    const [rustCwd, nodeCwd] = twins([]);
    const rust = await lock(rustCwd, "  ", true, "rust");
    const node = await lock(nodeCwd, "  ", true, "node");
    expect(rust).toEqual({ error: "invalid path: empty" });
    expect(node).toEqual(rust);
  });
});

describe("dev-server task routes", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  const post = async (route, body) => {
    const res = await dev.fetch(`/api/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  it("rename, dismiss-pr, archive, restore and forget take the Tauri payloads", async () => {
    const cwd = fixtureClean();
    const wt = linked(cwd, "a");
    const snap = (await post("tasks-sync", { cwd, listed: [cwd, wt] })).json;
    const id = snap.tasks.find((t) => t.path === wt).id;
    const state = () => fileOf(cwd).tasks.find((t) => t.id === id);

    expect(await post("task-rename", { cwd, id, name: " Fix it " })).toEqual({ status: 200, json: {} });
    expect(state().name).toBe("Fix it");
    expect((await post("task-rename", { cwd, id, name: null })).status).toBe(200);
    expect(state().name).toBeNull();
    expect((await post("task-dismiss-pr", { cwd, id, number: 7 })).status).toBe(200);
    expect(state().dismissedPr).toBe(7);
    expect((await post("task-archive", { cwd, id })).status).toBe(200);
    expect(state().state).toBe("archived");
    expect((await post("task-restore", { cwd, id })).status).toBe(200);
    expect(state().state).toBe("active");
    expect((await post("task-forget", { cwd, id })).status).toBe(200);
    expect(state()).toBeUndefined();
  });

  it("an unknown task is an error with the Rust message", async () => {
    const cwd = fixtureClean();
    const r = await post("task-archive", { cwd, id: "nope" });
    expect(r.status).toBe(500);
    expect(r.json).toEqual({ error: "unknown task nope" });
  });
});

// ── Mutations: same seed, same call, same file (or same error) ──────────────

describe("parity: task mutations", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  const ROUTES = { rename: "task-rename", archive: "task-archive", restore: "task-restore", forget: "task-forget", dismissPr: "task-dismiss-pr" };
  const INTERNAL = {
    archiveRemoved: (common, a) => devTasksArchiveRemoved(common, a.path, a.snapshotId ?? null, true),
    forgetActiveAt: (common, a) => devTasksForgetActiveAt(common, a.path),
    forgetSnapshot: (common, a) => devTasksForgetSnapshot(common, a.snapshotId),
    upsertCreated: (common, a) => devTasksUpsertCreated(common, a.path, a.name ?? null),
    putBack: (common, a) => devTasksPutBack(common, a.entries),
  };

  const entry = (id, path, state, extra = {}) => ({
    id,
    path,
    name: null,
    state,
    createdAt: 1,
    archivedAt: state === "archived" ? 7 : null,
    removed: false,
    snapshotId: null,
    dismissedPr: null,
    ...extra,
  });

  /**
   * Runs `action` on both sides over `tasks`; returns what the file looks like
   * (or the error). `names`: linked worktrees made in both repos first, at
   * `<R>.wt/<name>`.
   */
  async function run(tasks, action, args, { names = [] } = {}) {
    const [rustCwd, nodeCwd] = twins(names);
    const template = JSON.stringify({ version: 1, tasks });
    seed(rustCwd, spell(template, rustCwd));
    seed(nodeCwd, spell(template, nodeCwd));
    const fill = (a, cwd) => JSON.parse(spell(JSON.stringify(a), cwd));

    const probe = runProbe("tasks-mutate", { action, cwd: rustCwd, ...fill(args, rustCwd) });
    let nodeError = null;
    if (ROUTES[action]) {
      const res = await dev.fetch(`/api/${ROUTES[action]}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: nodeCwd, ...fill(args, nodeCwd) }),
      });
      if (!res.ok) nodeError = (await res.json()).error;
    } else {
      try {
        INTERNAL[action](join(nodeCwd, ".git"), fill(args, nodeCwd));
      } catch (e) {
        nodeError = e.message;
      }
    }
    expect(nodeError).toBe(probe.ok ? null : probe.error);
    const rust = norm(fileOf(rustCwd), rustCwd);
    expect(norm(fileOf(nodeCwd), nodeCwd)).toEqual(rust);
    return { file: rust, error: nodeError };
  }

  const base = () => [
    entry("a", "<R>.wt/a", "active", { name: "A" }),
    entry("b", "<R>.wt/b", "archived", { archivedAt: 9 }),
    entry("r", "<R>.wt/r", "archived", { removed: true, snapshotId: "s1" }),
  ];

  it("rename sets, trims and clears the name", async () => {
    expect((await run(base(), "rename", { id: "a", name: "  New  " })).file.tasks[0].name).toBe("New");
    expect((await run(base(), "rename", { id: "a", name: "   " })).file.tasks[0].name).toBeNull();
    expect((await run(base(), "rename", { id: "a" })).file.tasks[0].name).toBeNull();
    expect((await run(base(), "rename", { id: "a", name: "A" })).file.tasks[0].name).toBe("A");
  });

  it("an unknown task is the same error everywhere", async () => {
    for (const action of ["rename", "archive", "restore", "forget", "dismissPr"]) {
      const r = await run(base(), action, { id: "nope", number: 3 });
      // forget of an unknown id is not an error; the others are.
      expect(r.error).toBe(action === "forget" ? null : "unknown task nope");
    }
  });

  it("archive hides an active task and leaves an archived one alone", async () => {
    const r = await run(base(), "archive", { id: "a" });
    expect(r.file.tasks[0].state).toBe("archived");
    expect(r.file.tasks[0].archivedAt).toBe("<now>");
    expect((await run(base(), "archive", { id: "b" })).file.tasks[1].archivedAt).toBe(9);
  });

  it("restore brings a hidden task back, refuses a removed one, ignores an active one", async () => {
    const ok = await run(base(), "restore", { id: "b" }, { names: ["b"] });
    expect(ok.file.tasks[1]).toMatchObject({ state: "active", archivedAt: null });
    expect((await run(base(), "restore", { id: "r" })).error).toBe("this task's worktree was removed; it cannot be restored");
    expect((await run(base(), "restore", { id: "a" })).error).toBeNull();
  });

  it("restore refuses a hidden task whose worktree git no longer lists", async () => {
    const r = await run(base(), "restore", { id: "b" });
    expect(r.error).toBe("this task's worktree is gone; it cannot be restored");
    expect(r.file.tasks[1]).toMatchObject({ state: "archived", archivedAt: 9 });
  });

  it("archive of a removal takes the entry still claiming the path", async () => {
    const tasks = [
      entry("old", "<R>.wt/same", "archived", { removed: true, snapshotId: "s1", name: "Old" }),
      entry("new", "<R>.wt/same", "active", { name: "New" }),
    ];
    const r = await run(tasks, "archiveRemoved", { path: "<R>.wt/same", snapshotId: "s2" });
    expect(r.file.tasks.map((t) => [t.id, t.snapshotId, t.state])).toEqual([
      ["old", "s1", "archived"],
      ["new", "s2", "archived"],
    ]);
  });

  it("put_back adds the missing entries as they were, and only those", async () => {
    const held = entry("h", "<R>.wt/h", "archived", { removed: true, snapshotId: "s5", name: "Held", futureField: 1 });
    const r = await run(base(), "putBack", { entries: [base()[0], held] });
    expect(r.file.tasks.map((t) => t.id)).toEqual(["a", "b", "r", "h"]);
    expect(r.file.tasks[3]).toEqual(held);
  });

  it("a stale registry lock is taken over on both; the lock is gone after the write", async () => {
    const [rustCwd, nodeCwd] = twins([]);
    for (const cwd of [rustCwd, nodeCwd]) {
      seed(cwd, spell(JSON.stringify({ version: 1, tasks: base() }), cwd));
      const lock = join(cwd, ".git", "gitwand", "tasks.lock");
      writeFileSync(lock, "1");
      const old = new Date(Date.now() - 120_000);
      utimesSync(lock, old, old);
    }
    const probe = runProbe("tasks-mutate", { action: "rename", cwd: rustCwd, id: "a", name: "Z" });
    expect(probe.ok, JSON.stringify(probe)).toBe(true);
    const res = await dev.fetch("/api/task-rename", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: nodeCwd, id: "a", name: "Z" }) });
    expect(res.status).toBe(200);
    for (const cwd of [rustCwd, nodeCwd]) {
      expect(fileOf(cwd).tasks[0].name).toBe("Z");
      expect(existsSync(join(cwd, ".git", "gitwand", "tasks.lock"))).toBe(false);
    }
  });

  it("forget drops the entry; dismiss-pr records the number", async () => {
    expect((await run(base(), "forget", { id: "b" })).file.tasks.map((t) => t.id)).toEqual(["a", "r"]);
    expect((await run(base(), "dismissPr", { id: "a", number: 42 })).file.tasks[0].dismissedPr).toBe(42);
    expect((await run(base(), "dismissPr", { id: "a", number: 0 })).file.tasks[0].dismissedPr).toBe(0);
  });

  it("archive of a removal marks an entry, or creates one, with the snapshot", async () => {
    const hit = await run(base(), "archiveRemoved", { path: "<R>.wt/a", snapshotId: "s9" });
    expect(hit.file.tasks[0]).toMatchObject({ state: "archived", removed: true, snapshotId: "s9", name: "A" });
    const created = await run(base(), "archiveRemoved", { path: "<R>.wt/new/../fresh", snapshotId: "s2" });
    expect(created.file.tasks).toHaveLength(4);
    expect(created.file.tasks[3]).toMatchObject({ path: "<R>.wt/fresh", state: "archived", removed: true, snapshotId: "s2" });
  });

  const archived = (n, at) => Array.from({ length: n }, (_, i) => entry(`o${i}`, `<R>.wt/o${i}`, "archived", { archivedAt: at(i) }));

  it("the cap applies to archive of a removal: the oldest goes", async () => {
    const r = await run(archived(100, (i) => 10 + ((i * 7) % 100)), "archiveRemoved", { path: "<R>.wt/last" });
    expect(r.file.tasks).toHaveLength(100);
    expect(r.file.tasks.some((t) => t.id === "o0")).toBe(false); // archivedAt 10: the oldest
    expect(r.file.tasks.some((t) => t.path === "<R>.wt/last")).toBe(true);
  });

  it("the cap applies to archiving by id", async () => {
    const tasks = [...archived(100, (i) => 10 + i), entry("act", "<R>.wt/act", "active")];
    const r = await run(tasks, "archive", { id: "act" });
    expect(r.file.tasks.filter((t) => t.state === "archived")).toHaveLength(100);
    expect(r.file.tasks.some((t) => t.id === "o0")).toBe(false);
  });

  it("a cap tie on archivedAt drops the earliest listed, in sync and in archive", async () => {
    const tied = archived(101, () => 5);
    const [rustCwd, nodeCwd] = twins([]);
    for (const cwd of [rustCwd, nodeCwd]) seed(cwd, spell(JSON.stringify({ version: 1, tasks: tied }), cwd));
    const probe = runProbe("tasks-sync", { cwd: rustCwd, listed: [] });
    const res = await dev.fetch("/api/tasks-sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: nodeCwd, listed: [] }) });
    const node = norm(await res.json(), nodeCwd);
    expect(node).toEqual(norm(probe.value, rustCwd));
    expect(node.tasks).toHaveLength(100);
    expect(node.tasks[0].id).toBe("o1");

    const r = await run(archived(100, () => 5), "archiveRemoved", { path: "<R>.wt/x" });
    expect(r.file.tasks[0].id).toBe("o1");
  });

  it("forget_active_at drops the active entry only; forget_snapshot the archived holders", async () => {
    const tasks = [
      entry("act", "<R>.wt/same", "active"),
      entry("arc", "<R>.wt/same", "archived", { snapshotId: "s1" }),
      entry("other", "<R>.wt/other", "archived", { snapshotId: "s2" }),
    ];
    expect((await run(tasks, "forgetActiveAt", { path: "<R>.wt/same/../same" })).file.tasks.map((t) => t.id)).toEqual(["arc", "other"]);
    expect((await run(tasks, "forgetSnapshot", { snapshotId: "s1" })).file.tasks.map((t) => t.id)).toEqual(["act", "other"]);
  });

  it("upsert_created replaces any entry at the path with a new active one", async () => {
    const tasks = [entry("old", "<R>.wt/same", "archived", { snapshotId: "s1" }), entry("keep", "<R>.wt/k", "active")];
    const r = await run(tasks, "upsertCreated", { path: "<R>.wt/same", name: "Fix" });
    expect(r.file.tasks.map((t) => t.id)).toEqual(["keep", "<new>"]);
    expect(r.file.tasks[1]).toMatchObject({ name: "Fix", state: "active", snapshotId: null, removed: false });
  });

  it("keeps a field named __proto__ like Rust does", async () => {
    const [rustCwd, nodeCwd, rustWt, nodeWt] = twins(["a"]);
    const text = '{"version":1,"__proto__":{"top":1},"tasks":[{"__proto__":{"each":2},"id":"ka","path":"<R>.wt/a","state":"active","createdAt":5}]}';
    for (const cwd of [rustCwd, nodeCwd]) seed(cwd, spell(text, cwd));
    // `b` is new, so both sides rewrite.
    const bR = linked(rustCwd, "b");
    const bN = linked(nodeCwd, "b");
    runProbe("tasks-sync", { cwd: rustCwd, listed: [rustWt.a, bR] });
    await dev.fetch("/api/tasks-sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: nodeCwd, listed: [nodeWt.a, bN] }) });
    for (const cwd of [rustCwd, nodeCwd]) {
      const f = fileOf(cwd);
      expect(Object.getOwnPropertyDescriptor(f, "__proto__")?.value).toEqual({ top: 1 });
      expect(Object.getOwnPropertyDescriptor(f.tasks[0], "__proto__")?.value).toEqual({ each: 2 });
      expect(f.tasks).toHaveLength(2);
    }
  });

  it("an empty cwd is refused on both, as a 400 by the dev route", async () => {
    const probe = runProbe("tasks-sync", { cwd: "", listed: [] });
    expect(probe.ok).toBe(false);
    const res = await dev.fetch("/api/tasks-sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: "", listed: [] }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("cwd must not be empty");
    for (const route of ["task-archive", "task-restore", "worktree-agent-lock"]) {
      const missing = await dev.fetch(`/api/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "x", path: "/x" }) });
      expect(missing.status, route).toBe(400);
      expect((await missing.json()).error).toContain("cwd must not be empty");
    }
    const cwd = fixtureClean();
    const noPath = await dev.fetch("/api/worktree-agent-lock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd, path: " ", active: true }) });
    expect(noPath.status).toBe(400);
  });

  it("a non-string id is a 400", async () => {
    const cwd = fixtureClean();
    for (const route of ["task-rename", "task-archive", "task-restore", "task-forget", "task-dismiss-pr"]) {
      const res = await dev.fetch(`/api/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd, number: 1 }) });
      expect(res.status, route).toBe(400);
      expect((await res.json()).error).toBe("invalid id: expected a string");
    }
  });
});

describe("parity: lock reason and pid", () => {
  it("lock_reason has the same shape", () => {
    for (const pid of [0, 1, 4242, 2147483647, 4294967295]) {
      const r = runProbe("lock-reason", { pid });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(devLockReason(pid)).toBe(r.value);
    }
  });

  const REASONS = [
    "GitWand: agent running (pid 4242)",
    "GitWand: agent running (pid 0)",
    "GitWand: agent running (pid 007)",
    "GitWand: agent running (pid 4294967295)",
    "GitWand: agent running (pid 4294967296)",
    "GitWand: agent running (pid 99999999999999999999)",
    "GitWand: agent running (pid 0000000000000000000000012)",
    "GitWand: agent running (pid )",
    "GitWand: agent running (pid -1)",
    "GitWand: agent running (pid +1)",
    "GitWand: agent running (pid 1 )",
    "GitWand: agent running (pid  1)",
    "GitWand: agent running (pid 5))",
    "GitWand: agent running (pid 5",
    "GitWand: agent running (pid 5)\n",
    "GitWand: agent running (pid 5) extra",
    "gitwand: agent running (pid 5)",
    "GitWand: agent running (pid ١٢)",
    "GitWand: agent running (pid 1e3)",
    "GitWand: agent running (pid 0x10)",
    "busy",
    "",
  ];

  it("parse_pid agrees on well-formed, malformed and look-alike reasons", () => {
    for (const reason of REASONS) {
      const r = runProbe("parse-pid", { reason });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(devParsePid(reason), JSON.stringify(reason)).toBe(r.value);
    }
  });
});
