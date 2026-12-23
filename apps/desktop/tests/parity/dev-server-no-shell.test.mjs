/**
 * Dev-server: a file, branch or submodule name never reaches a shell. A clone
 * chooses those names, and opening it is enough for some of these routes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { commitFile, fixtureSubmodule, mkTempRepo } from "./fixtures.mjs";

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

function repo() {
  const cwd = mkTempRepo("gw-no-shell-");
  made.push(cwd);
  commitFile(cwd, "README.md", "hi\n", "init", 0);
  return cwd;
}

async function post(route, body) {
  const res = await server.fetch(route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  expect(res.status, `${route}: ${JSON.stringify(json)}`).toBe(200);
  return json;
}

const marker = (cwd) => join(cwd, "ran");
// `"` and `$` cannot all be in a Windows file name.
const NAMES = ["with space.txt", "it's.txt", "é à.txt", "$HOME.txt", "a$(touch ran)b.txt", "a`touch ran`b.txt"];
if (process.platform !== "win32") NAMES.push('say "hi".txt', '";touch ran;".txt', "back\\slash.txt");

describe.each(NAMES)("the file %s", (name) => {
  it("is staged, unstaged and discarded by its own name", async () => {
    const cwd = repo();
    commitFile(cwd, name, "one\n", "add", 1);
    writeFileSync(join(cwd, name), "two\n");
    const staged = () => execFileSync("git", ["-C", cwd, "diff", "--cached", "--name-only", "-z"], { encoding: "utf-8" });
    await post("/api/git-stage", { cwd, paths: [name] });
    expect(staged()).toBe(`${name}\0`);
    await post("/api/git-unstage", { cwd, paths: [name] });
    expect(staged()).toBe("");
    await post("/api/git-discard", { cwd, paths: [name] });
    expect(readFileSync(join(cwd, name), "utf-8")).toBe("one\n");
    const untracked = `new ${name}`;
    writeFileSync(join(cwd, untracked), "x\n");
    await post("/api/git-discard", { cwd, paths: [untracked], untracked: true });
    expect(existsSync(join(cwd, untracked))).toBe(false);
    expect(existsSync(marker(cwd))).toBe(false);
  });
});

describe.each(["été/it's", "a$(touch${IFS}ran)", "a`touch${IFS}ran`", "a;touch${IFS}ran"])("the branch %s", (name) => {
  it("is switched to, renamed and deleted by its own name", async () => {
    const cwd = repo();
    git(cwd, "branch", name);
    await post("/api/git-switch-branch", { cwd, name });
    expect(git(cwd, "symbolic-ref", "--short", "HEAD")).toBe(name);
    const status = await server.fetch(`/api/git-status?cwd=${encodeURIComponent(cwd)}`);
    expect((await status.json()).branch).toBe(name);
    await post("/api/git-switch-branch", { cwd, name: "main" });
    await post("/api/git-rename-branch", { cwd, oldName: name, newName: `${name}-2` });
    await post("/api/git-delete-branch", { cwd, name: `${name}-2`, force: true });
    expect(git(cwd, "branch", "--format=%(refname:short)")).toBe("main");
    expect(existsSync(marker(cwd))).toBe(false);
  });
});

it("a stale index.lock is removed before staging", async () => {
  const cwd = repo();
  writeFileSync(join(cwd, ".git", "index.lock"), "");
  writeFileSync(join(cwd, "a.txt"), "a\n");
  await post("/api/git-stage", { cwd, paths: ["a.txt"] });
  expect(git(cwd, "diff", "--cached", "--name-only")).toBe("a.txt");
});

it("a submodule path of .gitmodules is not a command", async () => {
  const { cwd, subPath } = fixtureSubmodule();
  made.push(cwd);
  git(cwd, "config", "--file", ".gitmodules", "submodule.evil.path", "x$(touch ran)");
  git(cwd, "config", "--file", ".gitmodules", "submodule.quote.path", 'x";touch ran;"');
  const res = await server.fetch(`/api/git-commit-submodule-changes?cwd=${encodeURIComponent(cwd)}`);
  expect(res.status).toBe(200);
  expect(Object.values(await res.json()).flat().map((c) => c.path)).toEqual([subPath]);
  expect(existsSync(marker(cwd))).toBe(false);
});
