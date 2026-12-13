/**
 * Parity tests — `snapshot_restore` / `snapshot_prune` (Rust) vs their
 * `dev-server.mjs` routes.
 *
 * Restore is mutating, so its RETURN value cannot be compared the way
 * `snapshot-list` is: each side produces its own `pre-restore` snapshot with
 * its own id. What must match is the effect — the working tree, the index
 * (including conflict stages) and the merge state the restore leaves behind.
 * So each implementation runs against its own copy of the same fixture and the
 * two resulting repo states are compared.
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";
import { fixtureDirty, mkTempRepo } from "./fixtures.mjs";

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf-8" });

/** Everything a restore is supposed to put back, as one comparable blob. */
function repoState(cwd) {
  return {
    index: git(cwd, ["ls-files", "-s"]),
    status: git(cwd, ["status", "--porcelain=v1", "-uall"]),
    head: git(cwd, ["rev-parse", "HEAD"]).trim(),
    branch: git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim(),
    a: git(cwd, ["show", "HEAD:a.txt"]),
  };
}

/** The fixture, plus a destructive edit the restore has to undo. */
function dirtyThenDiscard(cwd) {
  // `fixtureDirty` leaves a.txt modified, c.txt staged, d.txt untracked.
  return cwd;
}

describe("parity: snapshot-restore", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  it("both sides leave the repo in the same state after a restore", async () => {
    const rustRepo = dirtyThenDiscard(fixtureDirty());
    const nodeRepo = dirtyThenDiscard(fixtureDirty());

    // ── Snapshot each copy, through its own implementation.
    const rustSnap = runProbe("snapshot-create", {
      cwd: rustRepo,
      kind: "manual",
      label: "before discard",
    });
    expect(rustSnap.ok, `probe error: ${rustSnap.error}`).toBe(true);

    const nodeCreate = await dev.fetch("/api/snapshot-create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: nodeRepo, kind: "manual", label: "before discard" }),
    });
    expect(nodeCreate.ok).toBe(true);
    const nodeSnap = await nodeCreate.json();

    // ── Same destruction on both: throw away every uncommitted change.
    for (const cwd of [rustRepo, nodeRepo]) {
      git(cwd, ["checkout", "--", "."]);
      git(cwd, ["reset", "--hard", "HEAD"]);
      git(cwd, ["clean", "-fd"]);
    }

    // ── Restore, each through its own implementation.
    const rustRestore = runProbe("snapshot-restore", { cwd: rustRepo, id: rustSnap.value.id });
    expect(rustRestore.ok, `probe error: ${rustRestore.error}`).toBe(true);

    const nodeRestore = await dev.fetch("/api/snapshot-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: nodeRepo, id: nodeSnap.id }),
    });
    expect(nodeRestore.ok).toBe(true);

    // ── The two repos must now be indistinguishable.
    expect(repoState(rustRepo)).toEqual(repoState(nodeRepo));

    // …and the restore must actually have restored something.
    const state = repoState(rustRepo);
    expect(state.status).toContain("a.txt");
    expect(state.status).toContain("d.txt");
  });

  it("both sides remove the untracked files the snapshot does not have, ignored ones kept", async () => {
    const repos = [fixtureDirty(), fixtureDirty()];
    for (const cwd of repos) writeFileSync(join(cwd, ".git", "info", "exclude"), "*.log\n");
    const rustSnap = runProbe("snapshot-create", { cwd: repos[0], kind: "manual", label: "before" });
    expect(rustSnap.ok, `probe error: ${rustSnap.error}`).toBe(true);
    const nodeCreate = await dev.fetch("/api/snapshot-create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], kind: "manual", label: "before" }),
    });
    expect(nodeCreate.ok).toBe(true);
    const nodeSnap = await nodeCreate.json();

    for (const cwd of repos) {
      writeFileSync(join(cwd, "after.txt"), "after\n");
      mkdirSync(join(cwd, "made-later"), { recursive: true });
      writeFileSync(join(cwd, "made-later", "deep.txt"), "after\n");
      writeFileSync(join(cwd, "build.log"), "ignored\n");
    }

    const rustRestore = runProbe("snapshot-restore", { cwd: repos[0], id: rustSnap.value.id });
    expect(rustRestore.ok, `probe error: ${rustRestore.error}`).toBe(true);
    const nodeRestore = await dev.fetch("/api/snapshot-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], id: nodeSnap.id }),
    });
    expect(nodeRestore.ok).toBe(true);

    expect(repoState(repos[0])).toEqual(repoState(repos[1]));
    for (const cwd of repos) {
      expect(existsSync(join(cwd, "after.txt"))).toBe(false);
      expect(existsSync(join(cwd, "made-later"))).toBe(false);
      expect(existsSync(join(cwd, "build.log"))).toBe(true);
      expect(existsSync(join(cwd, "d.txt"))).toBe(true);
    }
  });

  it("both sides leave unchanged files untouched through a restore and its undo (QA 2026-12-11)", async () => {
    const repos = [fixtureDirty(), fixtureDirty()];
    const rustSnap = runProbe("snapshot-create", { cwd: repos[0], kind: "manual", label: "before" });
    expect(rustSnap.ok, `probe error: ${rustSnap.error}`).toBe(true);
    const nodeCreate = await dev.fetch("/api/snapshot-create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], kind: "manual", label: "before" }),
    });
    expect(nodeCreate.ok).toBe(true);
    const nodeSnap = await nodeCreate.json();

    // `fixtureDirty`: a.txt modified, d.txt untracked. Neither changes below.
    const mtimes = (cwd) => ["a.txt", "d.txt"].map((f) => lstatSync(join(cwd, f)).mtimeMs);
    for (const cwd of repos) writeFileSync(join(cwd, "after.txt"), "after\n");
    const before = repos.map(mtimes);
    await new Promise((r) => setTimeout(r, 1100)); // a rewrite now changes the mtime

    const rustRestore = runProbe("snapshot-restore", { cwd: repos[0], id: rustSnap.value.id });
    expect(rustRestore.ok, `probe error: ${rustRestore.error}`).toBe(true);
    const restore = (id) => dev.fetch("/api/snapshot-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], id }),
    });
    const nodeRestore = await restore(nodeSnap.id);
    expect(nodeRestore.ok).toBe(true);
    const nodeRedo = await nodeRestore.json();
    expect(repos.map(mtimes)).toEqual(before);

    const rustUndo = runProbe("snapshot-restore", { cwd: repos[0], id: rustRestore.value.id });
    expect(rustUndo.ok, `probe error: ${rustUndo.error}`).toBe(true);
    expect((await restore(nodeRedo.id)).ok).toBe(true);
    expect(repos.map(mtimes)).toEqual(before);
    expect(repoState(repos[0])).toEqual(repoState(repos[1]));
    for (const cwd of repos) expect(existsSync(join(cwd, "after.txt"))).toBe(true);
  });

  it("both sides keep a skip-worktree file and its bit through a restore and its undo", async () => {
    const repos = [fixtureDirty(), fixtureDirty()];
    for (const cwd of repos) {
      git(cwd, ["update-index", "--skip-worktree", "b.txt"]);
      writeFileSync(join(cwd, "b.txt"), "my local edit\n");
    }
    const rustSnap = runProbe("snapshot-create", { cwd: repos[0], kind: "manual", label: "before" });
    expect(rustSnap.ok, `probe error: ${rustSnap.error}`).toBe(true);
    const nodeCreate = await dev.fetch("/api/snapshot-create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], kind: "manual", label: "before" }),
    });
    expect(nodeCreate.ok).toBe(true);
    const nodeSnap = await nodeCreate.json();
    for (const cwd of repos) writeFileSync(join(cwd, "after.txt"), "after\n");

    const restore = (id) => dev.fetch("/api/snapshot-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], id }),
    });
    const rustRestore = runProbe("snapshot-restore", { cwd: repos[0], id: rustSnap.value.id });
    expect(rustRestore.ok, `probe error: ${rustRestore.error}`).toBe(true);
    const nodeRestore = await restore(nodeSnap.id);
    expect(nodeRestore.ok).toBe(true);
    const nodeRedo = await nodeRestore.json();
    const rustUndo = runProbe("snapshot-restore", { cwd: repos[0], id: rustRestore.value.id });
    expect(rustUndo.ok, `probe error: ${rustUndo.error}`).toBe(true);
    expect((await restore(nodeRedo.id)).ok).toBe(true);

    for (const cwd of repos) {
      expect(readFileSync(join(cwd, "b.txt"), "utf-8")).toBe("my local edit\n");
      expect(git(cwd, ["ls-files", "-t", "b.txt"])).toMatch(/^S /);
    }
    expect(repoState(repos[0])).toEqual(repoState(repos[1]));
  });

  it("both sides keep a skip-worktree file the snapshot does not track, and put its entry back on undo", async () => {
    const repos = [fixtureDirty(), fixtureDirty()];
    const rustSnap = runProbe("snapshot-create", { cwd: repos[0], kind: "manual", label: "before" });
    expect(rustSnap.ok, `probe error: ${rustSnap.error}`).toBe(true);
    const nodeCreate = await dev.fetch("/api/snapshot-create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], kind: "manual", label: "before" }),
    });
    expect(nodeCreate.ok).toBe(true);
    const nodeSnap = await nodeCreate.json();
    // Tracked after the snapshot, then skip-worktree with local edits.
    for (const cwd of repos) {
      writeFileSync(join(cwd, "local.yml"), "committed\n");
      git(cwd, ["add", "local.yml"]);
      git(cwd, ["update-index", "--skip-worktree", "local.yml"]);
      writeFileSync(join(cwd, "local.yml"), "my local edit\n");
    }

    const restore = (id) => dev.fetch("/api/snapshot-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], id }),
    });
    const rustRestore = runProbe("snapshot-restore", { cwd: repos[0], id: rustSnap.value.id });
    expect(rustRestore.ok, `probe error: ${rustRestore.error}`).toBe(true);
    const nodeRestore = await restore(nodeSnap.id);
    expect(nodeRestore.ok).toBe(true);
    const nodeRedo = await nodeRestore.json();
    for (const cwd of repos) {
      expect(readFileSync(join(cwd, "local.yml"), "utf-8")).toBe("my local edit\n");
      expect(git(cwd, ["ls-files", "local.yml"])).toBe("");
    }
    const rustUndo = runProbe("snapshot-restore", { cwd: repos[0], id: rustRestore.value.id });
    expect(rustUndo.ok, `probe error: ${rustUndo.error}`).toBe(true);
    expect((await restore(nodeRedo.id)).ok).toBe(true);

    for (const cwd of repos) {
      expect(readFileSync(join(cwd, "local.yml"), "utf-8")).toBe("my local edit\n");
      expect(git(cwd, ["ls-files", "-t", "local.yml"])).toMatch(/^S /);
    }
    expect(repoState(repos[0])).toEqual(repoState(repos[1]));
  });

  it("both sides keep a file ignored now but not under the snapshot's rules, and an empty folder", async () => {
    const repos = [fixtureDirty(), fixtureDirty()];
    const rustSnap = runProbe("snapshot-create", { cwd: repos[0], kind: "manual", label: "before" });
    expect(rustSnap.ok, `probe error: ${rustSnap.error}`).toBe(true);
    const nodeCreate = await dev.fetch("/api/snapshot-create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], kind: "manual", label: "before" }),
    });
    expect(nodeCreate.ok).toBe(true);
    const nodeSnap = await nodeCreate.json();

    for (const cwd of repos) {
      writeFileSync(join(cwd, ".gitignore"), ".env\nvendor/\n");
      git(cwd, ["add", ".gitignore"]);
      git(cwd, ["commit", "-qm", "ignore"]);
      writeFileSync(join(cwd, ".env"), "SECRET=1\n");
      mkdirSync(join(cwd, "vendor", "m"), { recursive: true });
      writeFileSync(join(cwd, "vendor", "m", "i.js"), "x\n");
      mkdirSync(join(cwd, "empty-before"));
    }

    const rustRestore = runProbe("snapshot-restore", { cwd: repos[0], id: rustSnap.value.id });
    expect(rustRestore.ok, `probe error: ${rustRestore.error}`).toBe(true);
    const nodeRestore = await dev.fetch("/api/snapshot-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repos[1], id: nodeSnap.id }),
    });
    expect(nodeRestore.ok).toBe(true);

    expect(repoState(repos[0])).toEqual(repoState(repos[1]));
    for (const cwd of repos) {
      expect(existsSync(join(cwd, ".gitignore"))).toBe(false);
      expect(readFileSync(join(cwd, ".env"), "utf-8")).toBe("SECRET=1\n");
      expect(existsSync(join(cwd, "vendor", "m", "i.js"))).toBe(true);
      expect(existsSync(join(cwd, "empty-before"))).toBe(true);
    }
  });

  it("both sides never remove through a symlink the restore brings back, and keep a case twin", async () => {
    const setup = () => {
      const cwd = fixtureDirty();
      const outside = `${cwd}-outside`;
      mkdirSync(outside);
      writeFileSync(join(outside, "x.txt"), "PRECIOUS\n");
      symlinkSync(outside, join(cwd, "lib"));
      writeFileSync(join(cwd, "Foo.txt"), "snap\n");
      git(cwd, ["add", "lib"]);
      git(cwd, ["commit", "-qm", "lib link"]);
      return { cwd, outside };
    };
    const after = (cwd) => {
      git(cwd, ["rm", "-q", "lib"]);
      git(cwd, ["commit", "-qm", "real lib"]);
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "x.txt"), "mine\n");
      rmSync(join(cwd, "Foo.txt"));
      writeFileSync(join(cwd, "foo.txt"), "now\n");
    };
    const [r, n] = [setup(), setup()];
    const rustSnap = runProbe("snapshot-create", { cwd: r.cwd, kind: "manual", label: "before" });
    expect(rustSnap.ok, `probe error: ${rustSnap.error}`).toBe(true);
    const nodeCreate = await dev.fetch("/api/snapshot-create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: n.cwd, kind: "manual", label: "before" }),
    });
    expect(nodeCreate.ok).toBe(true);
    const nodeSnap = await nodeCreate.json();
    after(r.cwd);
    after(n.cwd);

    const rustRestore = runProbe("snapshot-restore", { cwd: r.cwd, id: rustSnap.value.id });
    expect(rustRestore.ok, `probe error: ${rustRestore.error}`).toBe(true);
    const nodeRestore = await dev.fetch("/api/snapshot-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: n.cwd, id: nodeSnap.id }),
    });
    expect(nodeRestore.ok).toBe(true);

    // Each link names its own outside folder, so the link blob and HEAD differ.
    const loose = (cwd) => ({ ...repoState(cwd), head: undefined, index: undefined });
    expect(loose(r.cwd)).toEqual(loose(n.cwd));
    for (const { cwd, outside } of [r, n]) {
      expect(readFileSync(join(outside, "x.txt"), "utf-8")).toBe("PRECIOUS\n");
      expect(lstatSync(join(cwd, "lib")).isSymbolicLink()).toBe(true);
      expect(readdirSync(cwd).filter((f) => f.toLowerCase() === "foo.txt")).toEqual(["Foo.txt"]);
      expect(readFileSync(join(cwd, "Foo.txt"), "utf-8")).toBe("snap\n");
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("both sides refuse to move a branch checked out in another worktree, and write nothing", async () => {
    const setup = () => {
      const cwd = fixtureDirty();
      const snap = runProbe("snapshot-create", { cwd, kind: "manual", label: "on main" });
      expect(snap.ok, `probe error: ${snap.error}`).toBe(true);
      git(cwd, ["commit", "-qam", "moves main"]);
      git(cwd, ["checkout", "-qb", "side"]);
      const linked = `${cwd}-wt`;
      git(cwd, ["worktree", "add", "-q", linked, "main"]);
      return { cwd, linked, id: snap.value.id, mainTip: git(cwd, ["rev-parse", "main"]).trim() };
    };
    const rustSide = setup();
    const nodeSide = setup();
    try {
      const rust = runProbe("snapshot-restore", { cwd: rustSide.cwd, id: rustSide.id });
      expect(rust.ok).toBe(false);
      expect(rust.error).toContain(`branch main is checked out in another worktree (${rustSide.linked})`);

      const res = await dev.fetch("/api/snapshot-restore", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: nodeSide.cwd, id: nodeSide.id }),
      });
      expect(res.ok).toBe(false);
      expect((await res.json()).error).toBe(`branch main is checked out in another worktree (${nodeSide.linked})`);

      for (const side of [rustSide, nodeSide]) {
        // Nothing written: no pre-restore, main where the other worktree left it.
        expect(runProbe("snapshot-list", { cwd: side.cwd }).value).toHaveLength(1);
        expect(git(side.cwd, ["rev-parse", "main"]).trim()).toBe(side.mainTip);
        expect(git(side.cwd, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("side");
      }
    } finally {
      for (const side of [rustSide, nodeSide]) rmSync(side.linked, { recursive: true, force: true });
    }
  });

  it("both sides refuse a branch another worktree is rebasing (its HEAD detached, its folder moved), and write nothing", async () => {
    const setup = () => {
      const cwd = fixtureDirty();
      git(cwd, ["commit", "-qam", "base"]);
      git(cwd, ["checkout", "-qb", "feature"]);
      writeFileSync(join(cwd, "a.txt"), "feature side\n");
      git(cwd, ["commit", "-qam", "feature edit"]);
      const snap = runProbe("snapshot-create", { cwd, kind: "manual", label: "on feature" });
      expect(snap.ok, `probe error: ${snap.error}`).toBe(true);
      git(cwd, ["checkout", "-q", "main"]);
      writeFileSync(join(cwd, "a.txt"), "main side\n");
      git(cwd, ["commit", "-qam", "main edit"]);
      const linked = `${cwd}-wt`;
      git(cwd, ["worktree", "add", "-q", linked, "feature"]);
      try {
        execFileSync("git", ["rebase", "main"], { cwd: linked, stdio: "ignore", env: { ...process.env, GIT_EDITOR: "true" } });
      } catch { /* stops on the conflict, as intended */ }
      expect(git(linked, ["worktree", "list", "--porcelain"])).toContain("detached");
      return { cwd, linked, id: snap.value.id, tip: git(cwd, ["rev-parse", "feature"]).trim() };
    };
    const rustSide = setup();
    const nodeSide = setup();
    try {
      // The rebasing worktree's folder moved away: git (and both ports)
      // still find its rebase through the repository's worktree records.
      for (const side of [rustSide, nodeSide]) renameSync(side.linked, `${side.linked}-moved`);
      const rust = runProbe("snapshot-restore", { cwd: rustSide.cwd, id: rustSide.id });
      expect(rust.ok).toBe(false);
      expect(rust.error).toContain(`branch feature is being rebased in another worktree (${rustSide.linked})`);
      const res = await dev.fetch("/api/snapshot-restore", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: nodeSide.cwd, id: nodeSide.id }),
      });
      expect(res.ok).toBe(false);
      expect((await res.json()).error).toBe(`branch feature is being rebased in another worktree (${nodeSide.linked})`);
      for (const side of [rustSide, nodeSide]) {
        expect(runProbe("snapshot-list", { cwd: side.cwd }).value).toHaveLength(1);
        expect(git(side.cwd, ["rev-parse", "feature"]).trim()).toBe(side.tip);
        expect(git(side.cwd, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("main");
      }
    } finally {
      for (const side of [rustSide, nodeSide]) {
        rmSync(side.linked, { recursive: true, force: true });
        rmSync(`${side.linked}-moved`, { recursive: true, force: true });
      }
    }
  });

  it("both sides refuse a branch rebased in a worktree recorded with relative paths (git >= 2.48), its folder moved away", async () => {
    const setup = () => {
      const cwd = fixtureDirty();
      git(cwd, ["commit", "-qam", "base"]);
      git(cwd, ["checkout", "-qb", "feature"]);
      writeFileSync(join(cwd, "a.txt"), "feature side\n");
      git(cwd, ["commit", "-qam", "feature edit"]);
      const snap = runProbe("snapshot-create", { cwd, kind: "manual", label: "on feature" });
      expect(snap.ok, `probe error: ${snap.error}`).toBe(true);
      git(cwd, ["checkout", "-q", "main"]);
      writeFileSync(join(cwd, "a.txt"), "main side\n");
      git(cwd, ["commit", "-qam", "main edit"]);
      const linked = `${cwd}-wt`;
      git(cwd, ["worktree", "add", "-q", "--relative-paths", linked, "feature"]);
      try {
        execFileSync("git", ["rebase", "main"], { cwd: linked, stdio: "ignore", env: { ...process.env, GIT_EDITOR: "true" } });
      } catch { /* stops on the conflict, as intended */ }
      expect(git(linked, ["worktree", "list", "--porcelain"])).toContain("detached");
      return { cwd, linked, id: snap.value.id, tip: git(cwd, ["rev-parse", "feature"]).trim() };
    };
    const rustSide = setup();
    const nodeSide = setup();
    try {
      for (const side of [rustSide, nodeSide]) {
        const name = readdirSync(join(side.cwd, ".git", "worktrees"))[0];
        const recorded = readFileSync(join(side.cwd, ".git", "worktrees", name, "gitdir"), "utf-8").trim();
        expect(isAbsolute(recorded), recorded).toBe(false);
      }
      // And the rebasing worktree's folder moved away: the relative record
      // (`../../../<wt>/.git`) still names it on both sides.
      for (const side of [rustSide, nodeSide]) renameSync(side.linked, `${side.linked}-moved`);
      const rust = runProbe("snapshot-restore", { cwd: rustSide.cwd, id: rustSide.id });
      expect(rust.ok).toBe(false);
      expect(rust.error).toContain(`branch feature is being rebased in another worktree (${rustSide.linked})`);
      const res = await dev.fetch("/api/snapshot-restore", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: nodeSide.cwd, id: nodeSide.id }),
      });
      expect(res.ok).toBe(false);
      expect((await res.json()).error).toBe(`branch feature is being rebased in another worktree (${nodeSide.linked})`);
      for (const side of [rustSide, nodeSide]) {
        expect(runProbe("snapshot-list", { cwd: side.cwd }).value).toHaveLength(1);
        expect(git(side.cwd, ["rev-parse", "feature"]).trim()).toBe(side.tip);
        expect(git(side.cwd, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("main");
      }
    } finally {
      for (const side of [rustSide, nodeSide]) {
        rmSync(side.linked, { recursive: true, force: true });
        rmSync(`${side.linked}-moved`, { recursive: true, force: true });
      }
    }
  });

  it("both sides refuse a retention that would delete everything", async () => {
    const cwd = fixtureDirty();
    const created = runProbe("snapshot-create", { cwd, kind: "manual", label: "keep" });
    expect(created.ok).toBe(true);

    const rustPrune = runProbe("snapshot-prune", { cwd, maxAgeDays: 0, maxCount: 200 });
    expect(rustPrune.ok, "a 0-day retention must be refused").toBe(false);

    const nodePrune = await dev.fetch("/api/snapshot-prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, maxAgeDays: 0, maxCount: 200 }),
    });
    expect(nodePrune.ok, "the dev-server must refuse it too").toBe(false);

    // Neither refusal may have deleted anything.
    const left = runProbe("snapshot-list", { cwd });
    expect(left.value).toHaveLength(1);
  });
  // A real monorepo (Dendreo: 2.4 MB) lists an index past Node's 1 MB default
  // `maxBuffer`; the dev-server then failed every snapshot with ENOBUFS, and
  // with it every worktree removal. Rust reads git's output uncapped.
  it("the dev-server snapshots and restores a repo whose index listing exceeds 1 MB", async () => {
    const cwd = mkTempRepo("gw-big-index-");
    const dir = join(cwd, "a-directory-with-a-reasonably-long-name", "and-a-nested-one-too");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 12_000; i++) {
      writeFileSync(join(dir, `file-number-${String(i).padStart(6, "0")}-with-padding.txt`), `${i}\n`);
    }
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "big"]);
    expect(execFileSync("git", ["ls-files", "-s"], { cwd, maxBuffer: Infinity }).length).toBeGreaterThan(1024 * 1024);
    writeFileSync(join(dir, "file-number-000000-with-padding.txt"), "changed\n");

    const created = await dev.fetch("/api/snapshot-create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, kind: "manual", label: "big" }),
    });
    expect(created.ok, await created.clone().text()).toBe(true);
    const snap = await created.json();

    git(cwd, ["reset", "-q", "--hard", "HEAD"]);
    const restored = await dev.fetch("/api/snapshot-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, id: snap.id }),
    });
    expect(restored.ok, await restored.clone().text()).toBe(true);
    expect(git(cwd, ["status", "--porcelain"]).trim()).toBe(
      "M a-directory-with-a-reasonably-long-name/and-a-nested-one-too/file-number-000000-with-padding.txt",
    );
  }, 60_000);
});
