/**
 * Parity tests — `snapshot_list` (Rust) vs `/api/snapshot-list` (Node dev-server).
 *
 * Snapshots are created through the Rust probe only, so both implementations
 * then read the exact same `refs/gitwand/snapshots/*` object graph and must
 * agree field-for-field. That is the whole point: the Node port in
 * `dev-server.mjs` and `git/snapshot.rs` write and read one shared format.
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { runProbe } from "./probe.mjs";
import { fixtureDirty } from "./fixtures.mjs";

describe("parity: snapshot-list", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  it("two snapshots, newest first, identical on both sides", async () => {
    // Modified, staged and untracked files, plus 3 commits on main.
    const cwd = fixtureDirty();

    const first = runProbe("snapshot-create", { cwd, kind: "manual", label: "one" });
    expect(first.ok, `probe error: ${first.error}`).toBe(true);
    const second = runProbe("snapshot-create", { cwd, kind: "discard", label: "two" });
    expect(second.ok, `probe error: ${second.error}`).toBe(true);

    const { rust, node } = await assertParity(dev, {
      command: "snapshot-list",
      args: { cwd },
      httpPath: `/api/snapshot-list?cwd=${encodeURIComponent(cwd)}`,
    });

    expect(rust).toHaveLength(2);
    expect(rust[0].label).toBe("two");
    expect(rust[0].kind).toBe("discard");
    expect(rust[1].label).toBe("one");
    for (const entry of [...rust, ...node]) {
      expect(entry.id).toMatch(/^\d+-[0-9a-f]{8}$/);
      expect(entry.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(entry.headRef).toBe("main");
      expect(entry.mergeHead).toBeNull();
    }
  });

  it("a v4 agent-turn snapshot lists identically, session and worktree included", async () => {
    const cwd = fixtureDirty();
    const worktree = { path: cwd, branch: "main", name: "main" };
    const session = { key: "tab-1", ptySession: 7, agent: "claude", startedAtMs: 1000, turn: 3 };

    const cap = runProbe("snapshot-capture-turn", { cwd, worktree, session, label: "Claude Code turn 3" });
    expect(cap.ok, `probe error: ${cap.error}`).toBe(true);
    expect(cap.value.reused).toBe(false);

    const { rust } = await assertParity(dev, {
      command: "snapshot-list",
      args: { cwd },
      httpPath: `/api/snapshot-list?cwd=${encodeURIComponent(cwd)}`,
    });

    expect(rust).toHaveLength(1);
    expect(rust[0].kind).toBe("agent-turn");
    expect(rust[0].session).toEqual(session);
    expect(rust[0].worktree).toEqual(worktree);
  });

  it("a turn captured by Rust is reused by Node when nothing changed, and not after a change", async () => {
    const cwd = fixtureDirty();
    const worktree = { path: cwd, branch: "main", name: "main" };
    const session = { key: "tab-1", ptySession: null, agent: "codex", startedAtMs: 5, turn: 1 };

    const cap = runProbe("snapshot-capture-turn", { cwd, worktree, session, label: "turn 1" });
    expect(cap.ok, `probe error: ${cap.error}`).toBe(true);

    const post = (body) =>
      dev.fetch("/api/snapshot-capture-turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    // A trailing separator on the Node call only: the worktree key ignores it.
    const again = await post({
      cwd,
      worktree: { ...worktree, path: `${cwd}/` },
      session: { ...session, turn: 2 },
      label: "turn 2",
    });
    expect(again.ok).toBe(true);
    const reused = await again.json();
    expect(reused.reused).toBe(true);
    expect(reused.meta).toEqual(cap.value.meta);

    writeFileSync(join(cwd, "a.txt"), "changed by the agent\n");
    const fresh = await (await post({ cwd, worktree, session: { ...session, turn: 2 }, label: "turn 2" })).json();
    expect(fresh.reused).toBe(false);
    expect(fresh.meta.id).not.toBe(cap.value.meta.id);

    // And the Rust side reuses the one Node wrote.
    const back = runProbe("snapshot-capture-turn", { cwd, worktree, session: { ...session, turn: 3 }, label: "turn 3" });
    expect(back.ok, `probe error: ${back.error}`).toBe(true);
    expect(back.value.reused).toBe(true);
    expect(back.value.meta).toEqual(fresh.meta);
  });

  it("a repo with no snapshots yields an empty list on both sides", async () => {
    const cwd = fixtureDirty();

    const { rust } = await assertParity(dev, {
      command: "snapshot-list",
      args: { cwd },
      httpPath: `/api/snapshot-list?cwd=${encodeURIComponent(cwd)}`,
    });

    expect(rust).toEqual([]);
  });
});
