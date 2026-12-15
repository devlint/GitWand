/**
 * dev-server concurrency: the routes the v4 workspace calls must not block each
 * other. A real repository whose `core.fsmonitor` hook sleeps makes real git
 * slow on `status`, without any mock; two requests on it must overlap.
 */
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — plain .mjs module, no type declarations
import { startDevServer } from "../../tests/parity/dev-server-runner.mjs";

const made: string[] = [];

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
}

/** A repository with one commit and an fsmonitor hook that sleeps `delayMs`: every `status` is slow. */
export function slowStatusRepo(delayMs: number): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gitwand-slow-")));
  made.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const hook = join(root, "slow-fsmonitor.sh");
  writeFileSync(hook, `#!/bin/sh\nsleep ${delayMs / 1000}\n`);
  chmodSync(hook, 0o755);
  git(repo, "config", "core.fsmonitor", hook);
  // A modified file, so the list has a row to compute.
  writeFileSync(join(repo, "a.txt"), "two\n");
  return repo;
}

let server: Awaited<ReturnType<typeof startDevServer>>;
beforeAll(async () => {
  server = await startDevServer();
});
afterAll(async () => {
  await server.stop();
});
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const get = async (path: string) => {
  const r = await server.fetch(path);
  return { status: r.status, body: await r.json() };
};

describe("dev-server parallelism", () => {
  it("two task-changes requests on a slow repository overlap", async () => {
    const repo = slowStatusRepo(500);
    const url = `/api/task-changes?cwd=${encodeURIComponent(repo)}`;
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
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gitwand-notrepo-")));
    made.push(dir);
    const r = await get(`/api/task-changes?cwd=${encodeURIComponent(dir)}`);
    expect(r.status).toBe(500);
    expect(typeof r.body.error).toBe("string");
  });
});
