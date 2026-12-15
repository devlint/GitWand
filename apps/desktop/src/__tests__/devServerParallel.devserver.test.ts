/**
 * dev-server concurrency: the routes the v4 workspace calls must not block each
 * other. A real repository whose `core.fsmonitor` hook sleeps makes real git
 * slow on `status`, without any mock; two requests on it must overlap.
 */
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs module, no type declarations
import { startDevServer } from "../../tests/parity/dev-server-runner.mjs";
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

  it("git-exec gives a command that reads stdin an end of file instead of hanging", async () => {
    const repo = tmpDir("gitwand-exec-");
    const r = await server.fetch("/api/git-exec", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: repo, args: ["hash-object", "--stdin"] }),
    });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.exitCode).toBe(0);
    expect(body.stdout.trim()).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"); // the empty blob
  }, 20000);
});
