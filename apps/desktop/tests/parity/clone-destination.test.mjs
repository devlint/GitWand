/**
 * The clone and fork routes refuse to create a git folder, as the Rust
 * commands do (`git_clone_refuses_to_make_a_git_folder` in commands/ops.rs).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";

let server;
let parent;

beforeAll(async () => {
  parent = realpathSync(mkdtempSync(join(tmpdir(), "gw-clone-dest-")));
  server = await startDevServer();
});
afterAll(async () => {
  await server?.stop();
  rmSync(parent, { recursive: true, force: true });
});

const post = (route, body, headers = {}) =>
  server.fetch(route, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("clone destination", () => {
  it.each([".git", ".GIT", ".git/sub"])("refuses %s", async (name) => {
    const dest = `${parent}/${name}`;
    const once = await post("/api/git-clone", { url: "/no/such/repo", dest });
    expect(once.status).toBe(400);
    expect((await once.json()).error).toContain("reserved by Git");
    const q = new URLSearchParams({ url: "/no/such/repo", dest });
    const stream = await server.fetch(`/api/git-clone-stream?${q}`);
    // An `EventSource` client cannot read a failing status: a message says it.
    expect(stream.status).toBe(200);
    expect(await stream.text()).toMatch(/^data: \{"error":"[^"]*reserved by Git/);
    expect(existsSync(join(parent, ".git"))).toBe(false);
  });

  it("refuses a fork whose folder would be .git, before running gh", async () => {
    const r = await post("/api/gh-fork", { url: "https://gitwand.invalid/x/.git.git", parentDir: parent });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain("reserved by Git");
  });

  it("refuses a submodule and a worktree named .git", async () => {
    for (const [route, body] of [
      ["/api/git-submodule-add", { cwd: parent, url: "/no/such/repo", path: "sub/.git" }],
      ["/api/git-worktree-add", { cwd: parent, path: join(parent, "wt/.git"), branch: "main" }],
    ]) {
      const r = await post(route, body);
      expect(r.status, route).toBe(400);
      expect((await r.json()).error).toContain("reserved by Git");
    }
    expect(existsSync(join(parent, "wt"))).toBe(false);
  });

  it("refuses both writes from a foreign page", async () => {
    const foreign = { Origin: "https://evil.example" };
    for (const [route, body] of [
      ["/api/git-clone", { url: "/no/such/repo", dest: join(parent, "x") }],
      ["/api/gh-fork", { url: "https://gitwand.invalid/x/y", parentDir: parent }],
    ]) {
      expect((await post(route, body, foreign)).status, route).toBe(403);
    }
  });
});
