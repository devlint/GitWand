/**
 * Names that come from a remote, not from what the user types: git must read
 * them as names, never as an option. The Rust side, which also covers the
 * forges' answers, is `commands/server_ref_tests.rs`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { commitFile } from "./fixtures.mjs";
import { assertParity } from "./harness.mjs";

let server;
const made = [];

beforeAll(async () => {
  server = await startDevServer();
});
afterAll(async () => {
  await server?.stop();
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();

/** `<scratch>/repo`, on `main`, with `<scratch>/remote.git` as its `origin`. */
function repo() {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "gw-server-ref-")));
  made.push(scratch);
  const cwd = join(scratch, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "commit.gpgsign", "false");
  commitFile(cwd, "README.md", "hi\n", "init", 0);
  execFileSync("git", ["clone", "-q", "--bare", cwd, join(scratch, "remote.git")]);
  git(cwd, "remote", "add", "origin", join(scratch, "remote.git"));
  git(cwd, "fetch", "-q", "origin");
  git(cwd, "branch", "-q", "-u", "origin/main");
  const program = join(scratch, "program.sh");
  const marker = join(scratch, "ran");
  writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(program, 0o755);
  return { cwd, program, ran: () => existsSync(marker) };
}

/** `origin/HEAD` points at `branch`, which `origin` really has. */
function originHeadAt(cwd, branch) {
  git(cwd, "push", "-q", "origin", `main:refs/heads/${branch}`);
  git(cwd, "update-ref", `refs/remotes/origin/${branch}`, "main");
  git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
}

const get = (route, params) => server.fetch(`${route}?${new URLSearchParams(params)}`);
const post = (route, body) =>
  server.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function refused(pending, what) {
  const res = await pending;
  const json = await res.json();
  expect(res.status, `${what}: ${JSON.stringify(json)}`).toBeGreaterThanOrEqual(400);
  expect(json.error).toEqual(expect.any(String));
}

const resolveBase = async (cwd) => (await post("/api/worktree-resolve-base", { cwd })).json();

describe.skipIf(process.platform === "win32")("a name a remote gives", () => {
  it("is never an option of fetch", async () => {
    const { cwd, program, ran } = repo();
    originHeadAt(cwd, `--upload-pack=${program}`);
    const answer = await resolveBase(cwd);
    expect(ran()).toBe(false);
    expect(answer.base.base_ref).toBe("origin/main");
  });

  it("is never an option of fetch in a clone that took it for its branch", async () => {
    const { cwd, program, ran } = repo();
    const bare = join(cwd, "../remote.git");
    const clone = join(cwd, "../clone");
    git(bare, "update-ref", `refs/heads/--upload-pack=${program}`, "main");
    git(bare, "symbolic-ref", "HEAD", `refs/heads/--upload-pack=${program}`);
    git(bare, "update-ref", "-d", "refs/heads/main");
    execFileSync("git", ["clone", "-q", bare, clone]);
    const answer = await resolveBase(clone);
    expect(ran()).toBe(false);
    expect(answer.base).toMatchObject({ base_ref: "HEAD", fallback_reason: "no-default-branch" });
    const created = await post("/api/worktree-create", { cwd: clone, name: "task", kind: "manual" });
    expect(created.status).toBe(200);
    expect((await created.json()).base.commit).toBe(git(clone, "rev-parse", "HEAD"));
    expect(ran()).toBe(false);
    await assertParity(server, {
      command: "worktree-resolve-base",
      args: { cwd: clone },
      httpPath: "/api/worktree-resolve-base",
      method: "POST",
      body: { cwd: clone },
    });
  });

  it("is never an option of push or ls-remote", async () => {
    const { cwd, program, ran } = repo();
    git(cwd, "tag", "v1");
    const receive = `--receive-pack=${program}`;
    await refused(post("/api/git-delete-remote-branch", { cwd, remote: "origin", name: receive }), "delete");
    await refused(post("/api/git-push-tags", { cwd, remote: "origin", mode: "single", tagName: receive }), "tag");
    expect(ran()).toBe(false);
    for (const remote of [receive, `--upload-pack=${program}`]) {
      await refused(post("/api/git-delete-remote-branch", { cwd, remote, name: "main" }), remote);
      await refused(post("/api/git-delete-remote-tag", { cwd, remote, name: "v1" }), remote);
      await refused(post("/api/git-push-tags", { cwd, remote, mode: "all" }), remote);
      await refused(get("/api/git-unpushed-tags", { cwd, remote }), remote);
    }
    expect(ran()).toBe(false);
  });

  it("is never an option of log or diff", async () => {
    const { cwd } = repo();
    const name = "--output=written";
    git(cwd, "update-ref", `refs/heads/${name}`, "HEAD");
    const written = () => existsSync(join(cwd, "written")) || existsSync(join(cwd, "written:README.md"));
    await refused(get("/api/git-log", { cwd, branch: name }), "log");
    await refused(get("/api/git-rev-count", { cwd, branch: name }), "rev-count");
    await refused(post("/api/folder-diff", { cwd, refA: name, refB: "" }), "folder-diff");
    await refused(post("/api/folder-diff", { cwd, refA: "HEAD", refB: name }), "folder-diff");
    await refused(post("/api/read-file-at-revision", { cwd, rev: name, path: "README.md" }), "show");
    await refused(post("/api/preview-merge", { cwd, sourceBranch: name }), "preview-merge");
    const authors = await (await get("/api/git-branch-top-authors", { cwd, branches: `main,${name}` })).json();
    expect(authors.map((a) => a.branch)).toEqual(["main"]);
    expect(written()).toBe(false);
  });

  it("is never an option of checkout", async () => {
    const { cwd } = repo();
    git(cwd, "update-ref", "refs/heads/-f", "HEAD");
    const file = join(cwd, "README.md");
    writeFileSync(file, "not committed\n");
    const switched = await post("/api/git-switch-branch", { cwd, name: "-f" });
    expect(readFileSync(file, "utf-8"), "switch").toBe("not committed\n");
    await refused(switched, "switch");
    const checkedOut = await post("/api/git-checkout-commit", { cwd, sha: "-f" });
    expect(readFileSync(file, "utf-8"), "checkout").toBe("not committed\n");
    await refused(checkedOut, "checkout");
  });

  it("is never an option of the branch commands", async () => {
    const { cwd } = repo();
    git(cwd, "branch", "work");
    const name = "--quiet";
    const not = async (route, body) => {
      const json = await (await post(route, { cwd, ...body })).json();
      expect(json.error ?? json.message, `${route} ${JSON.stringify(body)}`).toMatch(/^not a revision/);
    };
    await not("/api/git-merge", { branch: name });
    for (const checkout of [false, true]) {
      await not("/api/git-create-branch", { name: "new", checkout, startPoint: name });
      await not("/api/git-create-branch", { name, checkout });
    }
    await not("/api/git-delete-branch", { name, force: true });
    await not("/api/git-rename-branch", { oldName: name, newName: "work2" });
    await not("/api/git-rename-branch", { oldName: "work", newName: name });
    await not("/api/git-interactive-rebase", { base: "--exec=touch ran", todoLines: ["noop"] });
    await not("/api/git-worktree-add", { path: join(cwd, "../tree"), branch: name });
    expect(git(cwd, "branch", "--format=%(refname:short)")).toBe("main\nwork");
  });

  it("is never the default branch when it reads as an option", async () => {
    const { cwd } = repo();
    git(cwd, "remote", "remove", "origin");
    git(cwd, "update-ref", "refs/heads/--output=written", "HEAD");
    git(cwd, "symbolic-ref", "HEAD", "refs/heads/--output=written");
    git(cwd, "branch", "-D", "main");
    const authors = await (await get("/api/git-branch-top-authors", { cwd, branches: "x" })).json();
    expect(authors).toEqual([]);
    expect(existsSync(join(cwd, "written..x"))).toBe(false);
  });
});

describe("an ordinary name", () => {
  it.each(["feature/é+1", "a@b", "v1.x"])("%s keeps working", async (branch) => {
    const { cwd } = repo();
    originHeadAt(cwd, branch);
    // The remote moves on; the tracking ref does not know yet.
    const moved = git(cwd, "commit-tree", "main^{tree}", "-p", "main", "-m", "moved on");
    git(cwd, "push", "-q", "origin", `${moved}:refs/heads/${branch}`);
    git(cwd, "update-ref", `refs/remotes/origin/${branch}`, "main");
    const { base } = await resolveBase(cwd);
    expect(base.commit).toBe(moved);
    expect(git(cwd, "rev-parse", `refs/remotes/origin/${branch}`)).toBe(moved);
    expect(base.base_ref).toBe(`origin/${branch}`);
    expect(base.fallback_reason).toBe(null);
    expect((await post("/api/git-delete-remote-branch", { cwd, remote: "origin", name: branch })).status).toBe(200);
    expect(git(cwd, "ls-remote", "--heads", "origin", branch)).toBe("");
  });

  it("a tag named like a branch is pushed", async () => {
    const { cwd } = repo();
    git(cwd, "branch", "v1");
    git(cwd, "tag", "v1");
    expect((await post("/api/git-push-tags", { cwd, remote: "origin", mode: "single", tagName: "v1" })).status).toBe(200);
    expect(git(cwd, "ls-remote", "--tags", "origin")).toMatch(/refs\/tags\/v1$/);
  });
});

describe("parity", () => {
  it("the default branch of a remote that reads as an option", async () => {
    const { cwd } = repo();
    originHeadAt(cwd, "-x");
    git(cwd, "remote", "set-url", "origin", join(cwd, "missing.git"));
    await assertParity(server, {
      command: "worktree-resolve-base",
      args: { cwd },
      httpPath: "/api/worktree-resolve-base",
      method: "POST",
      body: { cwd },
    });
  });
});
