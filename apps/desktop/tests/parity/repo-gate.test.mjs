/**
 * What the dev-server's gate (`devRepoGate.mjs`) answers: a folder nobody
 * opened is refused on every route, before the route runs, and an opened one
 * reaches it as its canonical path.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv, runProbe } from "./probe.mjs";
import { COMMAND_REGISTRY } from "../../src/utils/commandRegistry.ts";
import { findDevServerRoutes } from "../../src/utils/commandRegistryParse.ts";
import { PENDING_ROUTES, STREAM_ROUTES } from "../../devRepoGate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../dev-server.mjs"), "utf-8");
/** The exempt routes too: what exempts them is another name than `cwd`. */
const GATED = findDevServerRoutes(source).filter((r) => !PENDING_ROUTES.has(r) && r !== "/api/image-proxy");

let box, opened, closed, dev, env;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

function initRepo(dir) {
  mkdirSync(join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "T");
  writeFileSync(join(dir, "src/a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "-c", "commit.gpgsign=false", "commit", "-qm", "first");
  return dir;
}

beforeAll(async () => {
  box = mkdtempSync(join(realpathSync.native(tmpdir()), "gitwand-gate-"));
  opened = initRepo(join(box, "opened"));
  closed = initRepo(join(box, "closed"));
  mkdirSync(join(box, "home"));
  // A home of its own, no token: were the gate gone, a route would still reach
  // nothing of the user's.
  env = isolatedEnv({ HOME: join(box, "home"), CLAUDE_CONFIG_DIR: join(box, "home"), GITWAND_DEV_OPEN_REPOS: opened });
  dev = await startDevServer({ inherit: false, env });
  // Asked first, where no route answers: were the query or the body let
  // through, the others must not run at all (some start an agent).
  const cwd = `cwd=${encodeURIComponent(closed)}`;
  for (const res of [await dev.fetch(`/api/no-such-route?${cwd}`), await post("/api/no-such-route", { cwd: closed })]) {
    if (res.status !== 400) throw new Error(`the gate let a closed folder through: ${await res.text()}`);
  }
});

afterAll(async () => {
  await dev?.stop();
  rmSync(box, { recursive: true, force: true });
});

const post = (route, body) =>
  dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

/** The status and the error of an answer, one event long for a stream. */
async function refusalOf(route, res) {
  const text = await res.text();
  if (!STREAM_ROUTES.has(route)) return { status: res.status, ...JSON.parse(text) };
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const [first, rest] = text.split("\n\n");
  expect(rest).toBe("");
  return { status: res.status, ...JSON.parse(first.replace("data: ", "")) };
}

describe("a folder nobody opened", () => {
  it("covers the routes", () => expect(GATED.length).toBeGreaterThanOrEqual(165));

  it.each(GATED)("%s refuses it, in the query and in the body", async (route) => {
    const want = { status: STREAM_ROUTES.has(route) ? 200 : 400, error: `repo-not-opened: ${closed}` };
    expect(await refusalOf(route, await dev.fetch(`${route}?${new URLSearchParams({ cwd: closed })}`))).toEqual(want);
    expect(await refusalOf(route, await post(route, { cwd: closed }))).toEqual(want);
  });

  it("is refused wherever it is given", async () => {
    const both = `/api/read-file?${new URLSearchParams({ cwd: closed })}`;
    expect((await post(both, { cwd: opened, path: "src/a.txt" })).status).toBe(400);
    // The first `cwd` is the one that is checked, and the only one left.
    const twice = await dev.fetch(`/api/git-file-count?cwd=${encodeURIComponent(opened)}&cwd=${encodeURIComponent(closed)}`);
    expect(twice.status).toBe(200);
    for (const cwd of ["", "  ", "relative", 3, [opened], join(box, "gone")]) {
      const res = await post("/api/read-file", { cwd, path: "src/a.txt" });
      expect(res.status, String(cwd)).toBe(400);
    }
    // A body on any method is read by some route: it is checked on all.
    const patch = await dev.fetch("/api/no-such-route", { method: "PATCH", body: JSON.stringify({ cwd: closed }) });
    expect(patch.status).toBe(400);
  });
});

describe("an opened folder", () => {
  it("reaches the route, once the gate has read the body", async () => {
    const res = await post("/api/read-file", { cwd: opened, path: "src/a.txt" });
    expect((await res.json()).content).toBe("a\n");
    expect((await dev.fetch(`/api/git-file-count?${new URLSearchParams({ cwd: opened })}`)).status).toBe(200);
  });

  it("reaches it as its canonical path", async () => {
    const link = join(box, "link");
    symlinkSync(opened, link);
    const list = await dev.fetch(`/api/git-worktree-list?${new URLSearchParams({ cwd: join(link, "src") })}`);
    expect((await list.json())[0].path).toBe(opened);
    const read = await post("/api/read-file", { cwd: link, path: "src/a.txt" });
    expect((await read.json()).content).toBe("a\n");
  });

  it("keeps a long text whole, however it is cut on the way", async () => {
    const content = "é€😀".repeat(200_000);
    expect((await post("/api/write-file", { cwd: opened, path: "long.txt", content })).status).toBe(200);
    expect(readFileSync(join(opened, "long.txt"), "utf-8") === content).toBe(true);
  });
});

it("a body that is not JSON is an answer, not a request left open", async () => {
  const res = await post("/api/read-file", "{ not json");
  expect({ status: res.status, ...(await res.json()) }).toEqual({ status: 400, error: "Invalid JSON body" });
});

/** The commands the probe answers under their own name; the others go through `command-parity`. */
const OWN_ARM = new Set(["git_operation_action", "git_rebase_onto", "git_commit_submodule_changes"]);
/** What a command answers in Rust: `{ value }` or `{ error }`. */
function rust(command, args) {
  const [arm, input] = OWN_ARM.has(command) ? [command.replaceAll("_", "-"), args] : ["command-parity", { command, args }];
  const { ok, value, error } = runProbe(arm, input, env, { inherit: false });
  return ok ? { value } : { error };
}

/** The commands `parity-probe` knows. */
function probedCommands() {
  const read = (file) => readFileSync(join(here, "../..", file), "utf-8");
  const lib = read("src-tauri/src/lib.rs");
  const dispatcher = lib.slice(lib.indexOf("pub fn command_parity("));
  const arms = [...dispatcher.matchAll(/^ {8}"([a-z0-9_]+)" =>/gm), ...read("src-tauri/examples/parity_probe.rs").matchAll(/^ {8}"([a-z0-9-]+)" =>/gm)];
  return new Set(arms.map(([, name]) => name.replaceAll("-", "_")).filter((name) => name in COMMAND_REGISTRY));
}
const PROBED = probedCommands();

/** The commands whose folder is checked: a `RepoDir` in their signature. */
const CHECKED = new Set(
  readdirSync(join(here, "../../src-tauri/src"), { recursive: true })
    .filter((file) => file.endsWith(".rs") && !file.endsWith("ipc_guard_tests.rs"))
    .flatMap((file) => [...readFileSync(join(here, "../../src-tauri/src", file), "utf-8").matchAll(/#\[tauri::command[^{]*?\bfn ([a-z0-9_]+)([^{]*)/g)])
    .filter(([, , signature]) => /\bRepoDir\b/.test(signature))
    .map(([, name]) => name),
);

const PATCH = "diff --git a/src/a.txt b/src/a.txt\n--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-a\n+dirty\n";
/**
 * Command → the smallest arguments that make it act in the folder of
 * `beforeAll` below; a name the two backends spell differently is given twice.
 * `sha` is a commit of the branch `side`.
 */
const WRITES = {
  git_stage: () => ({ path: "src/a.txt", paths: ["src/a.txt"] }),
  git_unstage: () => ({ path: "staged.txt", paths: ["staged.txt"] }),
  git_stage_patch: () => ({ patch: PATCH }),
  git_unstage_patch: () => ({ patch: PATCH }),
  git_discard: () => ({ path: "src/a.txt", paths: ["src/a.txt"], untracked: false, snapshotsEnabled: false }),
  git_untrack_paths: () => ({ paths: ["src/a.txt"] }),
  git_commit: () => ({ message: "m" }),
  git_amend_commit: () => ({ message: "m" }),
  git_split_commit: () => ({ firstPatch: PATCH, firstMessage: "1", secondMessage: "2" }),
  git_commit_submodule_changes: () => ({}),
  git_merge: () => ({ branch: "side" }),
  git_operation_action: () => ({ operation: "merge", action: "abort" }),
  resolve_tree_conflict: () => ({ path: "src/a.txt", choice: "delete" }),
  git_rebase_onto: () => ({ onto: "side" }),
  git_cherry_pick: (sha) => ({ hash: sha, hashes: [sha] }),
  git_checkout_commit: (sha) => ({ hash: sha, sha, snapshotsEnabled: false }),
  git_reset_to_commit: (sha) => ({ hash: sha, sha, mode: "soft", snapshotsEnabled: false }),
  git_revert_commit: (sha) => ({ hash: sha, sha }),
  git_create_branch: () => ({ name: "new", checkout: true }),
  git_switch_branch: () => ({ name: "side", branch: "side", snapshotsEnabled: false }),
  git_delete_branch: () => ({ name: "merged" }),
  git_rename_branch: () => ({ oldName: "side", newName: "renamed" }),
  git_create_tag: () => ({ name: "v2", sha: "HEAD" }),
  git_delete_tag: () => ({ name: "v1" }),
  git_stash: () => ({}),
  git_stash_pop: () => ({}),
  git_stash_apply: () => ({ index: 0 }),
  git_stash_drop: () => ({ index: 0 }),
  git_stash_clear: () => ({}),
  git_bisect_start: (sha) => ({ bad: "HEAD", good: sha }),
  git_bisect_mark: () => ({ verdict: "good" }),
  git_bisect_reset: () => ({}),
  stack_set_parent: () => ({ branch: "side", parent: "main", trunk: "main", configuredTrunk: "main" }),
  stack_unset: () => ({ branch: "side" }),
  stack_delete_merged_parent: (sha) => ({ branch: "side", tip: sha }),
  git_restack: (sha) => ({
    branch: "side",
    trunk: "main",
    configuredTrunk: "main",
    mergedParents: [],
    previewed: { onto_sha: sha, upstream_sha: sha, top_sha: sha, moving: ["side"] },
  }),
};

describe("a write in a repository nobody opened", () => {
  const HOOKS = ["pre-commit", "commit-msg", "post-checkout", "post-merge"];
  let repo, sha, before;
  const ran = () => HOOKS.filter((hook) => existsSync(join(box, `ran-${hook}`)));
  const state = () => ({
    status: git(repo, "status", "--porcelain"),
    refs: git(repo, "for-each-ref"),
    stashes: git(repo, "stash", "list"),
    head: readFileSync(join(repo, ".git/HEAD"), "utf-8"),
    config: readFileSync(join(repo, ".git/config"), "utf-8"),
    file: readFileSync(join(repo, "src/a.txt"), "utf-8"),
    hooks: ran(),
  });

  beforeAll(() => {
    repo = initRepo(join(box, "dirty"));
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "branch", "merged");
    git(repo, "tag", "v1");
    git(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "side.txt"), "side\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "side");
    sha = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "stashed.txt"), "stashed\n");
    git(repo, "stash", "-q", "-u");
    writeFileSync(join(repo, "staged.txt"), "staged\n");
    git(repo, "add", "staged.txt");
    writeFileSync(join(repo, "src/a.txt"), "dirty\n");
    for (const hook of HOOKS) {
      writeFileSync(join(repo, ".git/hooks", hook), `#!/bin/sh\ntouch "${join(box, `ran-${hook}`)}"\n`, { mode: 0o755 });
    }
    before = state();
  });

  it("is asked of every checked command the probe knows", () => {
    expect([...PROBED].filter((command) => CHECKED.has(command)).length).toBeGreaterThanOrEqual(65);
    // Those converted earlier are refused in the suite of the registry, but a
    // name used there for something else does not count.
    const suite = readFileSync(join(here, "repo-registry.test.mjs"), "utf-8");
    const refused = [...suite.matchAll(/expectRefused\(dev, probe,[\s\S]*?`repo-not-opened|refusal\(probe, "[a-z_]+"/g)].join("\n");
    const missing = [...PROBED].filter((command) => CHECKED.has(command) && !(command in WRITES) && !refused.includes(`"${command}"`));
    expect(missing).toEqual([]);
  });

  it.each(Object.keys(WRITES))("%s is refused, and nothing changes or runs", async (command) => {
    const args = { cwd: repo, ...WRITES[command](sha) };
    const { route } = COMMAND_REGISTRY[command];
    const isRead = command === "git_commit_submodule_changes";
    const res = await (isRead ? dev.fetch(`${route}?${new URLSearchParams(args)}`) : post(route, args));
    const { error } = await res.json();
    const answers = { node: { status: res.status, error }, ...(PROBED.has(command) && { rust: rust(command, args) }) };
    const refused = { error: `repo-not-opened: ${repo}` };
    expect({ ...answers, state: state() }).toEqual({
      node: { status: 400, ...refused },
      ...(PROBED.has(command) && { rust: refused }),
      state: before,
    });
  });
});

describe("a write from another checkout of an opened repository", () => {
  let task, sub;
  beforeAll(() => {
    const source = initRepo(join(box, "sub-source"));
    task = join(box, "task");
    git(opened, "worktree", "add", "-q", "-b", "task", task);
    sub = join(opened, "libs/sub");
    git(opened, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "libs/sub");
    for (const dir of [task, sub]) {
      git(dir, "config", "user.email", "t@example.com");
      git(dir, "config", "user.name", "T");
      git(dir, "config", "commit.gpgsign", "false");
      git(dir, "branch", `${dir === task ? "wt" : "sub"}-node`);
      git(dir, "branch", `${dir === task ? "wt" : "sub"}-rust`);
    }
  });

  it.each([["a linked worktree", () => task, "wt"], ["a submodule", () => sub, "sub"]])("commits and switches in %s", async (_, folder, prefix) => {
    const cwd = folder();
    const stage = (name) => {
      writeFileSync(join(cwd, name), name);
      git(cwd, "add", name);
    };
    const last = () => git(cwd, "log", "-1", "--format=%s");
    const branch = () => git(cwd, "symbolic-ref", "--short", "HEAD");

    stage("node.txt");
    expect((await post("/api/git-commit", { cwd, message: "node" })).status).toBe(200);
    expect(last()).toBe("node");
    stage("rust.txt");
    expect(rust("git_commit", { cwd, message: "rust" }).error).toBeUndefined();
    expect(last()).toBe("rust");

    expect((await post("/api/git-switch-branch", { cwd, name: `${prefix}-node`, snapshotsEnabled: false })).status).toBe(200);
    expect(branch()).toBe(`${prefix}-node`);
    expect(rust("git_switch_branch", { cwd, branch: `${prefix}-rust` }).error).toBeUndefined();
    expect(branch()).toBe(`${prefix}-rust`);
  });
});

it("a file outside the opened repository is refused by git, on both sides", async () => {
  const other = initRepo(join(box, "outside"));
  writeFileSync(join(other, "src/a.txt"), "dirty\n");
  writeFileSync(join(other, "new.txt"), "new\n");
  const before = git(other, "status", "--porcelain");
  const calls = [
    ["git_stage", "src/a.txt"],
    ["git_unstage", "src/a.txt"],
    ["git_discard", "src/a.txt"],
    ["git_discard", "new.txt", { untracked: true }],
    ["git_untrack_paths", "src/a.txt"],
  ];
  for (const [command, file, more] of calls) {
    for (const path of [join(other, file), `../outside/${file}`]) {
      const args = { cwd: opened, path, paths: [path], snapshotsEnabled: false, ...more };
      const what = `${command} ${path}`;
      expect((await post(COMMAND_REGISTRY[command].route, args)).status, what).toBe(500);
      expect(rust(command, args).error, what).toBeTruthy();
      expect(git(other, "status", "--porcelain"), what).toBe(before);
      expect(readFileSync(join(other, "src/a.txt"), "utf-8"), what).toBe("dirty\n");
    }
  }
});
