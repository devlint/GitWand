/**
 * Parity tests — `snapshot_compare` (Rust) vs `/api/snapshot-compare` (Node
 * dev-server), v4 restore points.
 *
 * The snapshot is taken through the Rust probe, the repo then moves on, and
 * both implementations compare the same snapshot against the same live state:
 * files, commits (sha, subject), counts and branch change must agree.
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { runProbe } from "./probe.mjs";
import { fixtureDirty } from "./fixtures.mjs";

const git = (cwd, args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });

function captureTurn(cwd) {
  const cap = runProbe("snapshot-capture-turn", {
    cwd,
    worktree: { path: cwd, branch: "main", name: "main" },
    session: { key: "tab-1", ptySession: 1, agent: "claude", startedAtMs: 1, turn: 1 },
    label: "Claude Code turn 1",
  });
  expect(cap.ok, `probe error: ${cap.error}`).toBe(true);
  return cap.value.meta;
}

describe("parity: snapshot-compare", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  const compare = (cwd, id) =>
    assertParity(dev, {
      command: "snapshot-compare",
      args: { cwd, id },
      httpPath: `/api/snapshot-compare?cwd=${encodeURIComponent(cwd)}&id=${encodeURIComponent(id)}`,
    });

  it("edits, two commits and a branch switch: identical on both sides", async () => {
    const cwd = fixtureDirty();
    const snap = captureTurn(cwd);

    writeFileSync(join(cwd, "b.txt"), "beta EDITED\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "agent: first"]);
    writeFileSync(join(cwd, "z z.txt"), "new\n");
    git(cwd, ["add", "z z.txt"]);
    git(cwd, ["commit", "-qm", "agent: second"]);
    writeFileSync(join(cwd, "late.txt"), "untracked\n");
    git(cwd, ["checkout", "-qb", "agent-branch"]);

    const { rust } = await compare(cwd, snap.id);
    expect(rust.commitCount).toBe(2);
    expect(rust.commits.map((c) => c.subject)).toEqual(["agent: second", "agent: first"]);
    expect(rust.commits[0].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(rust.files).toContain("b.txt");
    expect(rust.files).toContain("z z.txt");
    expect(rust.files).toContain("late.txt");
    expect(rust.fileCount).toBe(rust.files.length);
    expect(rust.branchChange).toEqual({ from: "agent-branch", to: "main" });
  });

  it("nothing changed: empty on both sides, no branch change", async () => {
    const cwd = fixtureDirty();
    const snap = captureTurn(cwd);
    const { rust } = await compare(cwd, snap.id);
    expect(rust).toEqual({ files: [], fileCount: 0, commits: [], commitCount: 0, branchChange: null });
  });

  it("a detached HEAD: branchChange from null", async () => {
    const cwd = fixtureDirty();
    const snap = captureTurn(cwd);
    git(cwd, ["checkout", "-q", "--detach"]);
    const { rust } = await compare(cwd, snap.id);
    expect(rust.branchChange).toEqual({ from: null, to: "main" });
  });

  it("an unborn HEAD: files listed, no commits, on both sides", async () => {
    const cwd = fixtureDirty();
    const snap = captureTurn(cwd);
    git(cwd, ["checkout", "-q", "--orphan", "fresh"]);
    writeFileSync(join(cwd, "n.txt"), "n\n");
    const { rust } = await compare(cwd, snap.id);
    expect(rust.files).toContain("n.txt");
    expect(rust.commitCount).toBe(0);
    expect(rust.commits).toEqual([]);
    expect(rust.branchChange).toEqual({ from: "fresh", to: "main" });
  });

  it("compare-many: one entry per id in order, an unknown id an entry with its error, identical on both sides", async () => {
    const cwd = fixtureDirty();
    const first = captureTurn(cwd);
    writeFileSync(join(cwd, "b.txt"), "beta EDITED\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "agent: first"]);
    const second = runProbe("snapshot-capture-turn", {
      cwd,
      worktree: { path: cwd, branch: "main", name: "main" },
      session: { key: "tab-1", ptySession: 1, agent: "claude", startedAtMs: 1, turn: 2 },
      label: "Claude Code turn 2",
    }).value.meta;
    writeFileSync(join(cwd, "late.txt"), "untracked\n");

    const ids = [second.id, "nope", first.id];
    const { rust } = await assertParity(dev, {
      command: "snapshot-compare-many",
      args: { cwd, ids },
      httpPath: "/api/snapshot-compare-many",
      method: "POST",
      body: { cwd, ids },
    });
    expect(rust.map((e) => e.id)).toEqual(ids);
    expect(rust[1]).toEqual({ id: "nope", compare: null, error: "snapshot nope not found" });
    expect(rust[0].compare.files).toEqual(["late.txt"]);
    expect(rust[2].compare.commitCount).toBe(1);
    // Each entry is the single compare of its snapshot.
    for (const e of [rust[0], rust[2]]) {
      const single = runProbe("snapshot-compare", { cwd, id: e.id });
      expect(e.compare).toEqual(single.value);
    }
  });

  it("compare-many: an entry whose git read fails carries the same error text on both sides", async () => {
    const cwd = fixtureDirty();
    const good = captureTurn(cwd);
    // A snapshot ref whose recorded HEAD does not exist: its rev-list fails.
    const meta = { id: "", commit: "", kind: "agent-turn", label: "broken", timestampMs: 1, headSha: "0".repeat(40), headRef: "main", mergeHead: null };
    const tree = git(cwd, ["rev-parse", "HEAD^{tree}"]).trim();
    const commit = git(cwd, ["commit-tree", tree, "-p", "HEAD", "-m", JSON.stringify(meta)]).trim();
    git(cwd, ["update-ref", "refs/gitwand/snapshots/1-broken", commit]);

    const ids = ["1-broken", good.id];
    const { rust } = await assertParity(dev, {
      command: "snapshot-compare-many",
      args: { cwd, ids },
      httpPath: "/api/snapshot-compare-many",
      method: "POST",
      body: { cwd, ids },
    });
    expect(rust[0].compare).toBeNull();
    expect(rust[0].error).toMatch(/^git \["rev-list", "--count", "HEAD", "\^0{40}"\] failed: \S/);
    expect(rust[1].compare).not.toBeNull();
  });

  it("an unknown id fails on both sides", async () => {
    const cwd = fixtureDirty();
    captureTurn(cwd);
    const probe = runProbe("snapshot-compare", { cwd, id: "nope" });
    expect(probe.ok).toBe(false);
    // Same text on both sides, so the two error paths stay in step.
    expect(probe.error).toMatch(/snapshot nope not found/);
    const res = await dev.fetch(`/api/snapshot-compare?cwd=${encodeURIComponent(cwd)}&id=nope`);
    expect(res.ok).toBe(false);
    expect((await res.json()).error).toMatch(/snapshot nope not found/);
  });
});
