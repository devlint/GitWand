/**
 * v4 restore points — the dev-server port of `capture_agent_turn_inner` and
 * of the kind-aware `prune_snapshots_inner` (`src-tauri/src/git/snapshot.rs`)
 * follows the Rust rules, or manual QA in `dev:web` tests something other
 * than what ships. Driven through the HTTP routes, on real git repos; the
 * Rust side is held to it by `tests/parity/snapshot-{list,compare}.test.mjs`.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — plain ESM module without types, shared with the parity suite
import { startDevServer } from "../../tests/parity/dev-server-runner.mjs";

type Meta = {
  id: string;
  kind: string;
  headRef: string | null;
  session?: { turn: number };
  worktree?: { path: string };
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "gw-turns-")));
  dirs.push(path);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: path, encoding: "utf-8" }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.name", "T");
  g("config", "user.email", "t@e.x");
  g("config", "commit.gpgsign", "false");
  writeFileSync(join(path, "a.txt"), "v1\n");
  writeFileSync(join(path, "b.txt"), "b1\n");
  g("add", ".");
  g("commit", "-qm", "c1");
  return { path, g };
}

describe("dev-server restore points", { timeout: 60_000 }, () => {
  let dev: { fetch: (p: string, init?: RequestInit) => Promise<Response>; stop: () => Promise<void> };
  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);
  afterAll(async () => {
    await dev?.stop();
  });

  const post = async (route: string, body: unknown) => {
    const res = await dev.fetch(route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const list = async (cwd: string): Promise<Meta[]> =>
    (await dev.fetch(`/api/snapshot-list?cwd=${encodeURIComponent(cwd)}`)).json();
  const turn = async (cwd: string, n: number, wtPath = cwd) => {
    const r = await post("/api/snapshot-capture-turn", {
      cwd,
      worktree: { path: wtPath, branch: "main", name: "main" },
      session: { key: "tab-1", ptySession: 7, agent: "claude", startedAtMs: 1000, turn: n },
      label: `Claude Code turn ${n}`,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as { meta: Meta; reused: boolean } | null;
  };

  it("writes the session and worktree, camelCase", async () => {
    const { path } = repo();
    const cap = (await turn(path, 1))!;
    expect(cap.reused).toBe(false);
    const [s] = await list(path);
    expect(s.id).toBe(cap.meta.id);
    expect(s.kind).toBe("agent-turn");
    expect(s.session).toEqual({ key: "tab-1", ptySession: 7, agent: "claude", startedAtMs: 1000, turn: 1 });
    expect(s.worktree?.path).toBe(path);
  });

  it("returns null on a repo without HEAD", async () => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), "gw-turns-")));
    dirs.push(path);
    execFileSync("git", ["init", "-q", path]);
    expect(await turn(path, 1)).toBeNull();
  });

  it("reuses the latest turn when nothing changed, a trailing separator aside", async () => {
    const { path } = repo();
    writeFileSync(join(path, "a.txt"), "dirty\n");
    const first = (await turn(path, 1))!;
    const second = (await turn(path, 2, `${path}/`))!;
    expect(second.reused).toBe(true);
    expect(second.meta.id).toBe(first.meta.id);
    expect(await list(path)).toHaveLength(1);
  });

  it("captures anew on any change: tracked, untracked, index, HEAD, branch", async () => {
    const { path, g } = repo();
    await turn(path, 1);
    writeFileSync(join(path, "a.txt"), "v2\n");
    expect((await turn(path, 2))!.reused).toBe(false);
    writeFileSync(join(path, "new.txt"), "n\n");
    expect((await turn(path, 3))!.reused).toBe(false);
    g("add", "a.txt");
    expect((await turn(path, 4))!.reused).toBe(false);
    g("commit", "-qm", "c2");
    expect((await turn(path, 5))!.reused).toBe(false);
    g("checkout", "-qb", "feature");
    const branchOnly = (await turn(path, 6))!;
    expect(branchOnly.reused).toBe(false);
    expect(branchOnly.meta.headRef).toBe("feature");
    expect(await list(path)).toHaveLength(6);
  });

  it("dedupes per worktree only", async () => {
    const { path, g } = repo();
    g("checkout", "-q", "--detach");
    expect((await turn(path, 1, "/elsewhere/wt"))!.reused).toBe(false);
    expect((await turn(path, 2))!.reused).toBe(false);
    expect((await turn(path, 3))!.reused).toBe(true);
  });

  it("caps a worktree at 50 turns after a capture, other kinds kept", async () => {
    const { path } = repo();
    writeFileSync(join(path, "a.txt"), "discarded\n");
    const discard = (await post("/api/snapshot-create", { cwd: path, kind: "discard", label: "d" })).body as Meta;
    for (let i = 0; i < 52; i++) {
      writeFileSync(join(path, "a.txt"), `turn ${i}\n`);
      expect((await turn(path, i + 1))!.reused).toBe(false);
    }
    const all = await list(path);
    const turns = all.filter((s) => s.kind === "agent-turn");
    expect(turns).toHaveLength(50);
    expect(turns[0].session?.turn).toBe(52);
    expect(turns[49].session?.turn).toBe(3);
    expect(all.some((s) => s.id === discard.id)).toBe(true);
  });

  it("prune: maxCount ignores turns, turns capped per worktree, zero refused", async () => {
    const { path } = repo();
    for (let i = 0; i < 2; i++) {
      writeFileSync(join(path, "a.txt"), `d${i}\n`);
      await post("/api/snapshot-create", { cwd: path, kind: "discard", label: "d" });
    }
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(path, "a.txt"), `t${i}\n`);
      await turn(path, i + 1);
    }
    const refused = await post("/api/snapshot-prune", { cwd: path, maxAgeDays: 14, maxCount: 200, maxTurnsPerWorktree: 0 });
    expect(refused.status).toBe(500);
    expect(refused.body.error).toMatch(/refusing a retention/);
    expect(await list(path)).toHaveLength(6);

    const pruned = await post("/api/snapshot-prune", { cwd: path, maxAgeDays: 365, maxCount: 1, maxTurnsPerWorktree: 2 });
    expect(pruned.body).toEqual({ deleted: 3 });
    const after = await list(path);
    expect(after.filter((s) => s.kind === "discard")).toHaveLength(1);
    expect(after.filter((s) => s.kind === "agent-turn").map((s) => s.session?.turn)).toEqual([4, 3]);

    // Omitted: the default of 50, so nothing more goes.
    expect((await post("/api/snapshot-prune", { cwd: path, maxAgeDays: 365, maxCount: 1 })).body).toEqual({ deleted: 0 });
  });
});
