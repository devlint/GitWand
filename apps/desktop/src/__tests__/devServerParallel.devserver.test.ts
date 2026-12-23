/**
 * dev-server concurrency: the routes the v4 workspace calls must not block each
 * other. A real repository whose `core.fsmonitor` hook sleeps makes real git
 * slow on `status`, without any mock; two requests on it must overlap.
 */
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs module, no type declarations
import { startDevServer } from "../../tests/parity/dev-server-runner.mjs";
// @ts-expect-error — plain .mjs module, no type declarations
import { spawnCapture } from "../../dev-spawn.mjs";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanSlowRepos, slowStatusRepo, tmpDir } from "./helpers/slowStatusRepo";

let server: Awaited<ReturnType<typeof startDevServer>>;
beforeAll(async () => {
  server = await startDevServer();
});
afterAll(async () => {
  await server.stop();
});
afterEach(cleanSlowRepos);

const get = async (path: string) => {
  const r = await server.fetch(path);
  return { status: r.status, body: await r.json() };
};

describe("dev-server parallelism", () => {
  it("two task-changes requests on a slow repository overlap", async () => {
    const repo = slowStatusRepo(500);
    const url = `/api/task-changes?cwd=${encodeURIComponent(repo)}`;
    await get(url); // warm-up, discarded: a cold first request must not inflate `single`
    let t = Date.now();
    const alone = await get(url);
    const single = Date.now() - t;
    t = Date.now();
    const [a, b] = await Promise.all([get(url), get(url)]);
    const pair = Date.now() - t;
    expect(alone.status).toBe(200);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body).toEqual(b.body);
    expect(single).toBeGreaterThan(1000);
    expect(pair).toBeLessThan(single * 1.5);
  }, 30000);

  it("a refused task-changes keeps its status and message", async () => {
    const dir = tmpDir("gitwand-notrepo-");
    const r = await get(`/api/task-changes?cwd=${encodeURIComponent(dir)}`);
    expect(r.status).toBe(500);
    // Recorded from the synchronous implementation (1572ae61).
    expect(r.body.error).toBe("git status failed: fatal: not a git repository (or any of the parent directories): .git");
  });

  it("two git-status requests on a slow repository overlap", async () => {
    const repo = slowStatusRepo(1000);
    const url = `/api/git-status?cwd=${encodeURIComponent(repo)}`;
    await get(url); // warm-up, discarded
    let t = Date.now();
    const alone = await get(url);
    const single = Date.now() - t;
    t = Date.now();
    const [a, b] = await Promise.all([get(url), get(url)]);
    const pair = Date.now() - t;
    expect(alone.status).toBe(200);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body).toEqual(b.body);
    expect(single).toBeGreaterThan(900);
    expect(pair).toBeLessThan(single * 1.5);
  }, 30000);

  it("git-status on a folder that is not a repository keeps its status and message", async () => {
    const dir = tmpDir("gitwand-notrepo-");
    const r = await get(`/api/git-status?cwd=${encodeURIComponent(dir)}`);
    expect(r.status).toBe(500);
    // Recorded from the synchronous implementation (1074cd39).
    expect(r.body.error).toBe("fatal: not a git repository (or any of the parent directories): .git\n");
  });

  it("preview-merge on a folder that does not exist answers 400 with the merge-base message", async () => {
    const r = await server.fetch("/api/preview-merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: "/nonexistent-gitwand-cwd", sourceBranch: "main" }),
    });
    expect(r.status).toBe(400);
    // Recorded from the synchronous implementation (1074cd39).
    expect((await r.json()).error).toBe("Cannot find merge-base: ");
  });

  // The preview routes cannot be slowed by the fsmonitor trick (they compare
  // commits, which never reads the index), so the load is volume instead: a
  // merge where both sides touch many files costs 4 git children per file
  // (three `show` and one `merge-file`). A
  // blocking server answers the ping only after the preview; an async one
  // answers it while the preview is still running.
  it("preview-merge on a many-file merge does not block another request", async () => {
    const repo = tmpDir("gitwand-preview-load-");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    mkdirSync(join(repo, "d"));
    const files = Array.from({ length: 150 }, (_, i) => `d/f${i}.txt`);
    for (const f of files) writeFileSync(join(repo, f), "a\nb\nc\nd\ne\nf\ng\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feat");
    for (const f of files) writeFileSync(join(repo, f), "a\nb\nc\nd\ne\nf\ng-feat\n");
    git("commit", "-q", "-am", "feat");
    git("checkout", "-q", "main");
    for (const f of files) writeFileSync(join(repo, f), "a-main\nb\nc\nd\ne\nf\ng\n");
    git("commit", "-q", "-am", "main");

    const ping = tmpDir("gitwand-ping-");
    execFileSync("git", ["init", "-q"], { cwd: ping, stdio: "ignore" });
    await get(`/api/git-status?cwd=${encodeURIComponent(ping)}`); // warm-up

    const order: string[] = [];
    const preview = server.fetch("/api/preview-merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: repo, sourceBranch: "feat" }),
    }).then(async (r: Response) => { const body = await r.json(); order.push("preview"); return { status: r.status, body }; });
    await new Promise((res) => setTimeout(res, 50)); // let the preview get going
    const pinged = get(`/api/git-status?cwd=${encodeURIComponent(ping)}`).then((r) => { order.push("ping"); return r; });
    const [p, g] = await Promise.all([preview, pinged]);
    expect(p.status).toBe(200);
    expect(p.body).toHaveLength(150);
    expect(p.body.every((e: { has_conflicts: boolean }) => !e.has_conflicts)).toBe(true); // disjoint hunks merge cleanly
    expect(g.status).toBe(200);
    expect(order).toEqual(["ping", "preview"]);
  }, 60000);

  it("git-exec gives a command that reads stdin an end of file instead of hanging", async () => {
    const repo = tmpDir("gitwand-exec-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
    git("init", "-q");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git("add", "a.txt");
    writeFileSync(join(repo, "a.txt"), "b\n");
    // An external diff reads the standard input git was given.
    git("config", "diff.external", "cat; echo done #");
    const r = await server.fetch("/api/git-exec", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: repo, args: ["diff"] }),
    });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.exitCode).toBe(0);
    expect(body.stdout).toBe("done\n");
  }, 20000);

  it("ghSpawn kills a child past its timeout", async () => {
    // `sleep` stands in for a hung gh; ghSpawn is spawnCapture on the resolved gh.
    const marker = `gitwand-hang-${process.pid}-${Date.now()}`;
    const t = Date.now();
    const r = await spawnCapture("/bin/sh", ["-c", `echo $$ >&2; exec sleep 5 # ${marker}`], { timeoutMs: 300 });
    expect(Date.now() - t).toBeLessThan(1000);
    expect(r.error?.code).toBe("ETIMEDOUT");
    expect(r.code).toBe(null);
    const pid = Number.parseInt(r.stderr.trim(), 10);
    expect(pid).toBeGreaterThan(0);
    // A SIGKILLed child can linger as a zombie until it is reaped: poll up to ~1 s.
    const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
    for (let i = 0; i < 20 && !gone(); i++) await new Promise((res) => setTimeout(res, 50));
    expect(gone()).toBe(true);
  });

  it("ghSpawn resolves a spawn error instead of rejecting, and gives stdin an end of file", async () => {
    const missing = await spawnCapture("/nonexistent/gh-gitwand", ["x"]);
    expect(missing.error?.code).toBe("ENOENT");
    expect(missing.code).toBe(null);
    const cat = await spawnCapture("/bin/cat", [], { timeoutMs: 2000 });
    expect(cat.code).toBe(0);
    expect(cat.error).toBeUndefined();
    const echoed = await spawnCapture("/bin/cat", [], { input: "hi" });
    expect(echoed.stdout).toBe("hi");
  });

  // Not a true RED: the repo has no origin, so the route fails before any slow
  // gh call (and a fake slow gh cannot be put first on PATH, resolveBin prefers
  // /opt/homebrew/bin, /usr/local/bin and /usr/bin). It pins the status and the
  // overlap; the `spawnCapture` timeout test above covers the mechanism.
  it("gh-branch-pr does not block git-status", async () => {
    const repo = slowStatusRepo(1500);
    const status = `/api/git-status?cwd=${encodeURIComponent(repo)}`;
    await get(status); // warm-up
    let t = Date.now();
    await get(status);
    const single = Date.now() - t;
    t = Date.now();
    let statusMs = 0;
    const [, pr] = await Promise.all([
      get(status).then((r) => { statusMs = Date.now() - t; return r; }),
      server.fetch("/api/gh-branch-pr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: repo, branch: "main", state: "open" }),
      }),
    ]);
    expect(pr.status).toBe(400); // no GitHub remote: an error, whichever step refuses
    expect(single).toBeGreaterThan(1400);
    expect(statusMs).toBeLessThan(single * 1.5);
  }, 30000);
});
