/**
 * A tracked folder may look like a git folder (HEAD + objects + refs, or HEAD +
 * commondir): git run there obeys the `config` that came with the clone. Before
 * a submodule or a nested repository is opened, both backends check it, and the
 * lists name the exact path.
 *
 * That a program ran is only ever told by the file it creates.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { normalize } from "./normalize.mjs";
import { runProbe } from "./probe.mjs";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  // Local submodules, for these temporary folders only.
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const enc = encodeURIComponent;

let server;
let scratch;
let count = 0;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "gw-sub-open-")));
  server = await startDevServer({ env: ENV });
});
afterAll(async () => {
  await server?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

function write(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

function newRepo(name = "repo") {
  const cwd = join(scratch, `${count++}`, name);
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q", "-b", "main");
  write(cwd, { "a.txt": "a\n" });
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "first");
  return cwd;
}

/** What the crafted folder's config names, and the file it creates when run. */
function program() {
  const dir = join(scratch, `${count++}`);
  mkdirSync(dir);
  const marker = join(dir, "ran");
  const path = join(dir, "program.sh");
  writeFileSync(path, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(path, 0o755);
  const config = `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${dir}\n\tuploadpack = ${path}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
  return { marker, config };
}

const SHAPES = {
  "HEAD, objects and refs": (dir, config) => ({
    [`${dir}/HEAD`]: "ref: refs/heads/main\n", [`${dir}/config`]: config,
    [`${dir}/objects/keep`]: "", [`${dir}/refs/keep`]: "",
  }),
  "HEAD and commondir": (dir, config) => ({
    [`${dir}/HEAD`]: "ref: refs/heads/main\n", [`${dir}/commondir`]: "../common\n",
    "common/config": config, "common/objects/keep": "", "common/refs/keep": "",
  }),
};

/** A clone of a repository with `files`, and the submodules `links` declared and in the index. */
function clone(files, links = [], before = null) {
  const origin = newRepo();
  const sha = git(origin, "rev-parse", "HEAD");
  if (before) {
    git(origin, "update-index", "--add", "--cacheinfo", `160000,${sha},${before}`);
    git(origin, "commit", "-qm", "old submodule");
    git(origin, "rm", "-q", "--cached", before);
  }
  write(origin, files);
  const declared = [...links, ...(before ? [before] : [])];
  write(origin, { ".gitmodules": declared.map((p, i) => `[submodule "s${i}"]\n\tpath = ${p}\n\turl = https://example.invalid/s\n`).join("") });
  git(origin, "add", "-A");
  for (const p of links) git(origin, "update-index", "--add", "--cacheinfo", `160000,${sha},${p}`);
  git(origin, "commit", "-qm", "files");
  const cwd = join(scratch, `${count++}`, "clone");
  mkdirSync(dirname(cwd));
  git(dirname(cwd), "clone", "-q", origin, "clone");
  return cwd;
}

/** A repository with a real submodule at `path`. */
function withSubmodule(path, inner = newRepo("inner")) {
  const cwd = newRepo();
  git(cwd, "submodule", "--quiet", "add", inner, path);
  git(cwd, "commit", "-qm", "add submodule");
  return cwd;
}

/** The answer of both backends, which must agree. */
async function both(command, args, url) {
  const probe = runProbe("command-parity", { command, args }, ENV);
  expect(String(probe.error)).not.toMatch(/does not know/);
  const res = await server.fetch(url);
  const body = await res.json();
  if (!probe.ok) {
    expect(res.ok, `${command}: Rust refuses (${probe.error}), node answers ${JSON.stringify(body)}`).toBe(false);
    return { refused: String(probe.error) };
  }
  expect(res.ok, JSON.stringify(body)).toBe(true);
  const answer = normalize(command, body);
  expect(normalize(command, probe.value)).toEqual(answer);
  return answer;
}
const check = (cwd, path) =>
  both("git_check_embedded_repo", { cwd, path }, `/api/git-check-embedded-repo?cwd=${enc(cwd)}&path=${enc(path)}`);
const list = (cwd) => both("git_submodule_list", { cwd }, `/api/git-submodule-list?cwd=${enc(cwd)}`);
const branchesOf = (cwd, path) =>
  both("git_submodule_branches", { cwd, path }, `/api/git-submodule-branches?cwd=${enc(cwd)}&path=${enc(path)}`);
const changes = (cwd) => both("git_commit_submodule_changes", { cwd }, `/api/git-commit-submodule-changes?cwd=${enc(cwd)}`);
const updates = (cwd) => both("git_submodule_check_updates", { cwd }, `/api/git-submodule-check-updates?cwd=${enc(cwd)}`);
const status = (cwd) => both("git_status_cli", { cwd }, `/api/git-status?cwd=${enc(cwd)}`);

/** What `openRepo` does by itself once a tab is open. */
const fetchIn = (cwd) => spawnSync("git", ["fetch", "--prune"], { cwd, env: ENV });

const unix = process.platform !== "win32";

describe.runIf(unix).each(Object.entries(SHAPES))("a tracked folder with %s", (_, shape) => {
  it("runs a program when git works there, and is refused", async () => {
    const { marker, config } = program();
    const cwd = clone(shape("x", config));
    expect(await check(cwd, "x")).toBe("refused");
    expect(existsSync(marker)).toBe(false);
    // The premise: without the check, git obeys it.
    fetchIn(join(cwd, "x"));
    expect(existsSync(marker)).toBe(true);
  });

  it("is refused for what is below it, and through a tracked link", async () => {
    const { config } = program();
    const cwd = clone({ ...shape("x", config), "x/sub/a": "a" }, ["x/lib"]);
    symlinkSync("x/sub", join(cwd, "link"));
    for (const path of ["x/sub", "x/lib", "link"]) expect(await check(cwd, path), path).toBe("refused");
  });

  it("is never what a submodule named `x y` leads to", async () => {
    const { marker, config } = program();
    const cwd = clone(shape("x", config), ["x y"]);
    const entries = await list(cwd);
    expect(entries.map((e) => [e.path, e.status, e.url])).toEqual([["x y", "uninitialized", "https://example.invalid/s"]]);
    for (const { path } of entries) {
      expect(await branchesOf(cwd, path)).toEqual([]);
      const answer = await check(cwd, path);
      expect(answer).toBe("not-initialized");
      if (answer === "ok") fetchIn(join(cwd, path));
    }
    await updates(cwd);
    expect(existsSync(marker)).toBe(false);
  });

  it("is refused from the badge of an older commit, where it was a submodule", async () => {
    const { config } = program();
    const cwd = clone(shape("x", config), [], "x");
    const paths = Object.values(await changes(cwd)).flat().map((c) => c.path);
    expect(paths).toEqual(["x"]);
    expect(await check(cwd, paths[0])).toBe("refused");
    expect((await branchesOf(cwd, "x")).refused).toMatch(/not opened/);
  });

  it("runs nothing when the submodules below it are listed or updated", async () => {
    const { marker, config } = program();
    const cwd = clone(shape("x", config), ["x/lib"]);
    expect((await list(cwd)).map((e) => e.path)).toEqual(["x/lib"]);
    expect((await branchesOf(cwd, "x/lib")).refused).toMatch(/not opened/);
    await updates(cwd);
    const post = (route, body) =>
      server.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    git(cwd, "config", "submodule.s0.url", newRepo("inner"));
    git(cwd, "config", "submodule.s0.active", "true");
    const one = await post("/api/git-submodule-update-one", { cwd, path: "x/lib" });
    expect(one.status).toBe(500);
    const rust = runProbe("command-parity", { command: "git_submodule_update_one", args: { cwd, path: "x/lib" } }, ENV);
    expect(rust.error).toMatch(/not opened/);
    await post("/api/git-submodule-update", { cwd, init: true, recursive: true });
    runProbe("command-parity", { command: "git_submodule_update", args: { cwd } }, ENV);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a submodule or a nested repository", () => {
  it.each(["libs/inner", "a b/é à (v2)", "x (y)"])("is opened and listed at %s", async (path) => {
    const cwd = withSubmodule(path);
    expect((await list(cwd)).map((e) => [e.path, e.status])).toEqual([[path, "clean"]]);
    expect(Object.values(await changes(cwd)).flat().map((c) => c.path)).toEqual([path]);
    expect(await check(cwd, path)).toBe("ok");
    expect(await branchesOf(cwd, path)).toEqual([{ name: "main", isCurrent: true }]);
    git(join(cwd, path), "commit", "-q", "--allow-empty", "-m", "more");
    expect((await list(cwd)).map((e) => [e.path, e.status])).toEqual([[path, "modified"]]);
    expect((await status(cwd)).unstaged.map((f) => f.path)).toEqual([path]);
  });

  it("reports the update of one with spaces and accents", async () => {
    const inner = newRepo("inner");
    const cwd = withSubmodule("a b/é", inner);
    git(cwd, "config", "--file", ".gitmodules", "submodule.a b/é.branch", "main");
    git(inner, "commit", "-q", "--allow-empty", "-m", "more");
    expect(await updates(cwd)).toEqual([{ path: "a b/é", behind: 1, branch: "main" }]);
  });

  it("lists `x` and `x (y)` apart", async () => {
    const cwd = withSubmodule("x (y)");
    git(cwd, "submodule", "--quiet", "add", newRepo("inner"), "x");
    expect((await list(cwd)).map((e) => e.path)).toEqual(["x", "x (y)"]);
  });

  it("is opened when its git folder is its own (old style), and after it is absorbed", async () => {
    const cwd = newRepo();
    git(cwd, "clone", "-q", newRepo("inner"), "old");
    git(cwd, "-c", "advice.addEmbeddedRepo=false", "add", "old");
    expect(await check(cwd, "old")).toBe("ok");
    write(cwd, { ".gitmodules": '[submodule "old"]\n\tpath = old\n\turl = ./inner\n' });
    git(cwd, "submodule", "absorbgitdirs", "old");
    expect(existsSync(join(cwd, ".git/modules/old/HEAD"))).toBe(true);
    expect(await check(cwd, "old")).toBe("ok");
  });

  it("is opened below another one, from either", async () => {
    const mid = withSubmodule("deep er");
    const cwd = withSubmodule("mid", mid);
    git(cwd, "submodule", "--quiet", "update", "--init", "--recursive");
    expect(await check(join(cwd, "mid"), "deep er")).toBe("ok");
    expect(await check(cwd, "mid/deep er")).toBe("ok");
  });

  it("is opened from a linked worktree", async () => {
    const cwd = withSubmodule("lib");
    const wt = join(dirname(cwd), "wt");
    git(cwd, "worktree", "add", "-q", wt);
    expect(await check(wt, "lib")).toBe("not-initialized");
    git(wt, "submodule", "--quiet", "update", "--init");
    expect(await check(wt, "lib")).toBe("ok");
  });

  it("is opened when it is untracked", async () => {
    const cwd = newRepo();
    git(cwd, "clone", "-q", newRepo("inner"), "né sted");
    expect((await status(cwd)).untracked).toEqual(["né sted/"]);
    expect(await check(cwd, "né sted/")).toBe("ok");
    git(cwd, "worktree", "add", "-q", "wt");
    expect(await check(cwd, "wt")).toBe("ok");
  });

  it("is not initialised: the parent's branches are not shown as its own", async () => {
    const cwd = withSubmodule("lib");
    git(cwd, "submodule", "--quiet", "deinit", "-f", "lib");
    expect(await check(cwd, "lib")).toBe("not-initialized");
    expect(await check(cwd, "gone")).toBe("not-initialized");
    expect(await branchesOf(cwd, "lib")).toEqual([]);
  });

  it("is refused when its .git leads out of the repository, or is a link", async () => {
    const other = newRepo("other");
    const cwd = newRepo();
    write(cwd, { "file/.git": `gitdir: ${join(other, ".git")}\n`, "own/.git": "gitdir: ../.git\n", "bad/.git": "nothing\n" });
    mkdirSync(join(cwd, "link"));
    symlinkSync(join(other, ".git"), join(cwd, "link/.git"));
    for (const path of ["file", "own", "bad", "link", ".", ".git", ".git/hooks"]) expect(await check(cwd, path), path).toBe("refused");
    expect((await check(cwd, "../../x")).refused).toBeTruthy();
    // Neither is what is below it.
    git(join(cwd, "file"), "init", "-q", "below");
    expect(await check(cwd, "file/below")).toBe("refused");
  });
});

describe("git-status", () => {
  it("gives a renamed file its whole name", async () => {
    const cwd = newRepo();
    renameSync(join(cwd, "a.txt"), join(cwd, "b é c.txt"));
    git(cwd, "add", "-A");
    expect((await status(cwd)).staged).toEqual([{ path: "b é c.txt", status: "renamed", oldPath: "a.txt" }]);
  });
});
