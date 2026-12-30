/**
 * What the dev-server's gate (`devRepoGate.mjs`) answers: a folder nobody
 * opened is refused on every route, before the route runs, and an opened one
 * reaches it as its canonical path.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv, runProbe } from "./probe.mjs";
import { COMMAND_REGISTRY } from "../../src/utils/commandRegistry.ts";
import { findDevServerRoutes } from "../../src/utils/commandRegistryParse.ts";
import { STREAM_ROUTES } from "../../devRepoGate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../dev-server.mjs"), "utf-8");
/** The exempt routes too: what exempts them is another name than `cwd`. */
const GATED = findDevServerRoutes(source).filter((r) => r !== "/api/image-proxy");

let box, opened, closed, dev, env;

/**
 * What acts with the user's accounts. The tests find these first, never the
 * real ones: each only writes its name in `<box>/tools-ran`, and fails. So
 * does the `fetch` of the dev-server, by which it reaches a forge itself.
 */
const TOOLS = ["gh", "glab", "az", "curl"];
const toolsRan = () => (existsSync(join(box, "tools-ran")) ? readFileSync(join(box, "tools-ran"), "utf-8").trim().split("\n") : []);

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
  // A home of its own, no token, git kept to local remotes: were the gate gone,
  // a route would still reach nothing of the user's.
  mkdirSync(join(box, "bin"));
  for (const tool of TOOLS) {
    writeFileSync(join(box, "bin", tool), `#!/bin/sh\necho ${tool} >> "${join(box, "tools-ran")}"\nexit 1\n`, { mode: 0o755 });
  }
  const noFetch = join(box, "bin/no-fetch.mjs");
  writeFileSync(
    noFetch,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async () => {
  appendFileSync(${JSON.stringify(join(box, "tools-ran"))}, "fetch\\n");
  throw new Error("this test reaches no forge");
};
`,
  );
  env = isolatedEnv({
    NODE_OPTIONS: `--import=${pathToFileURL(noFetch)}`,
    HOME: join(box, "home"),
    CLAUDE_CONFIG_DIR: join(box, "home"),
    GITWAND_DEV_OPEN_REPOS: opened,
    GIT_ALLOW_PROTOCOL: "file",
    PATH: `${join(box, "bin")}${delimiter}${process.env.PATH}`,
    // The dev-server would take a Homebrew one before the PATH's.
    GITWAND_GH_BIN: join(box, "bin/gh"),
    GITWAND_GLAB_BIN: join(box, "bin/glab"),
    GITWAND_PROBE_NO_KEYCHAIN: "1",
  });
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
  it("covers the routes", () => expect(GATED.length).toBeGreaterThanOrEqual(272));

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

  it.each([
    "agent-session-list",
    "git-check-embedded-repo",
    "git-submodule-list",
    "git-submodule-check-updates",
    "git-submodule-branches",
    "git-commit-submodule-changes",
  ])("is asked for by %s, which never takes the dev-server's own", async (route) => {
    const res = await dev.fetch(`/api/${route}?path=x`);
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 400, body: { error: "Missing cwd" } });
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
const OWN_ARM = new Set([
  "git_operation_action",
  "git_rebase_onto",
  "git_commit_submodule_changes",
  "gh_enable_auto_merge",
  "gh_disable_auto_merge",
  "gl_enable_auto_merge",
  "gl_disable_auto_merge",
  "get_conflicted_files",
  "scan_secrets",
  "git_bisect_status",
  "git_show",
  "git_combined_diff",
  "git_file_lineage",
  "git_branches",
  "git_blame",
  "git_stash_list",
  "git_remote_info",
  "git_submodule_branches",
  "task_changes",
  "task_file_diff",
  "git_ahead_behind",
  "predict_merge",
  "read_commit_template",
]);
/** What a command answers in Rust: `{ value }` or `{ error }`. */
function rust(command, args, vars = env) {
  const [arm, input] = OWN_ARM.has(command) ? [command.replaceAll("_", "-"), args] : ["command-parity", { command, args }];
  const { ok, value, error } = runProbe(arm, input, vars, { inherit: false });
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
  identity_rewrite: (sha) => ({ base: "main", head: sha, identity: { name: "Jo", email: "jo@x" } }),
  identity_use_in_repo: () => ({ identity: { name: "Jo", email: "jo@x" } }),
  git_stage: () => ({ path: "src/a.txt", paths: ["src/a.txt"] }),
  git_unstage: () => ({ path: "staged.txt", paths: ["staged.txt"] }),
  git_stage_patch: () => ({ patch: PATCH }),
  git_unstage_patch: () => ({ patch: PATCH }),
  git_discard: () => ({ path: "src/a.txt", paths: ["src/a.txt"], untracked: false, snapshotsEnabled: false }),
  git_untrack_paths: () => ({ paths: ["src/a.txt"] }),
  git_commit: () => ({ message: "m" }),
  git_amend_commit: () => ({ message: "m" }),
  git_commit_fixup: (sha) => ({ target: sha }),
  git_rebase_autosquash: (sha) => ({ base: sha }),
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

/**
 * The commands that reach a remote, or fetch a submodule: the smallest
 * arguments that make them do so in the repository of `beforeEach` below, and
 * what it needs first. A GET is marked; a stream answers its refusal in a 200.
 */
const NETWORK = {
  git_push: { args: () => ({ setUpstream: true }), prepare: (repo) => git(repo, "checkout", "-q", "side") },
  git_push_branch: { args: (lease) => ({ branch: "side", leaseSha: lease }) },
  git_pull: { args: () => ({ strategy: "ff-only" }) },
  git_fast_forward_to_upstream: { args: () => ({}) },
  git_fetch: { args: () => ({}), route: "/api/git-fetch-stream", get: true, status: 200 },
  git_submodule_check_updates: { args: () => ({}), get: true },
  git_submodule_init: { args: () => ({}) },
  git_submodule_update: { args: () => ({ init: true, recursive: false }) },
  git_submodule_update_one: { args: () => ({ path: "libs/new" }) },
  git_submodule_add: { args: () => ({ url: join(box, "lib"), path: "libs/added" }) },
};

describe("a push, a pull, a fetch or a submodule in a repository nobody opened", () => {
  const HOOKS = ["pre-push", "post-merge", "post-checkout", "reference-transaction"];
  let root, repo, bare, lease, count = 0;
  const ran = () => HOOKS.filter((hook) => existsSync(join(root, `ran-${hook}`)));
  const state = () => ({
    remote: git(bare, "for-each-ref"),
    refs: git(repo, "for-each-ref"),
    index: git(repo, "ls-files", "-s"),
    config: readFileSync(join(repo, ".git/config"), "utf-8"),
    modules: readdirSync(join(repo, ".git/modules/libs")),
    submodule: git(join(repo, "libs/known"), "for-each-ref"),
    folders: [existsSync(join(repo, "libs/new/src")), existsSync(join(repo, "libs/added"))],
    hooks: ran(),
  });
  const commit = (dir, file) => {
    writeFileSync(join(dir, file), file);
    git(dir, "add", file);
    git(dir, "-c", "commit.gpgsign=false", "commit", "-qm", file);
  };

  // Fresh each time: a command let through would change what the next one reads.
  beforeEach(() => {
    root = join(box, `net-${count++}`);
    mkdirSync(root);
    const lib = existsSync(join(box, "lib")) ? join(box, "lib") : initRepo(join(box, "lib"));
    const first = initRepo(join(root, "first"));
    for (const path of ["libs/known", "libs/new"]) git(first, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, path);
    git(first, "-c", "commit.gpgsign=false", "commit", "-qm", "submodules");
    bare = join(root, "remote.git");
    execFileSync("git", ["clone", "-q", "--bare", first, bare]);
    repo = join(root, "repo");
    execFileSync("git", ["clone", "-q", bare, repo]);
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "T");
    git(repo, "-c", "protocol.file.allow=always", "submodule", "--quiet", "update", "--init", "libs/known");
    // `side` is on the remote and has a commit of its own; `main` is one commit
    // behind what was fetched, and two behind the remote. So is the submodule.
    git(repo, "checkout", "-q", "-b", "side");
    git(repo, "push", "-q", "-u", "origin", "side");
    lease = git(repo, "rev-parse", "side");
    commit(repo, "side.txt");
    git(repo, "checkout", "-q", "main");
    commit(first, "two.txt");
    git(first, "push", "-q", bare, "main");
    git(repo, "fetch", "-q");
    commit(first, "three.txt");
    git(first, "push", "-q", bare, "main");
    commit(lib, `more-${count}.txt`);
    for (const hook of HOOKS) {
      writeFileSync(join(repo, ".git/hooks", hook), `#!/bin/sh\ntouch "${join(root, `ran-${hook}`)}"\n`, { mode: 0o755 });
    }
  });

  it.each(Object.keys(NETWORK))("%s is refused: no hook, nothing sent, nothing received", async (command) => {
    const { args: argsOf, prepare, route = COMMAND_REGISTRY[command].route, get, status = 400 } = NETWORK[command];
    prepare?.(repo);
    for (const hook of HOOKS) rmSync(join(root, `ran-${hook}`), { force: true });
    const before = state();
    const args = { cwd: repo, ...argsOf(lease) };
    const res = await (get ? dev.fetch(`${route}?${new URLSearchParams(args)}`) : post(route, args));
    const refused = { error: `repo-not-opened: ${repo}` };
    expect(await refusalOf(route, res)).toEqual({ status, ...refused });
    expect(state(), "dev-server").toEqual(before);
    expect(rust(command, args)).toEqual(refused);
    expect(state(), "rust").toEqual(before);
  });
});

/**
 * The commands that write on a forge or check out a pull request: the smallest
 * arguments that make them do so, beside `number` and `iid`. `method` is the
 * route's when it is not a POST. A command with neither a route nor a probe arm
 * is left to its type and to `ipc_guard_tests.rs`.
 */
const FORGE = {
  gh_create_pr: { args: { title: "t", body: "b", base: "main" } },
  gh_create_issue: { args: { input: { title: "t", body: "b" } } },
  gh_checkout_pr: {},
  gh_merge_pr: { args: { method: "merge" } },
  gh_enable_auto_merge: { args: { method: "merge" } },
  gh_disable_auto_merge: {},
  gh_pr_ready: {},
  gh_pr_set_base: { args: { base: "main" } },
  gh_request_reviewers: { args: { logins: ["someone"] } },
  gh_dismiss_review: { args: { reviewId: 1, message: "m" } },
  gh_pr_create_comment: { args: { body: "b" } },
  gh_pr_update_comment: { args: { body: "b" }, method: "PATCH" },
  gh_pr_delete_comment: { method: "DELETE" },
  gh_issue_add_comment: { args: { body: "b" } },
  gh_issue_set_state: { args: { state: "closed" } },
  gl_checkout_mr: {},
  gl_enable_auto_merge: { args: { method: "merge" } },
  gl_disable_auto_merge: {},
  gitea_checkout_pr: {},
  az_checkout_pr: {},
  bb_checkout_pr: {},
};

describe("a forge write or checkout in a repository nobody opened", () => {
  let repo, before;
  const hook = () => join(box, "ran-forge-checkout");
  const state = () => ({
    head: readFileSync(join(repo, ".git/HEAD"), "utf-8"),
    refs: git(repo, "for-each-ref"),
    fetched: existsSync(join(repo, ".git/FETCH_HEAD")),
    hook: existsSync(hook()),
    tools: toolsRan(),
  });

  // Fresh each time, with a pull request git can fetch by itself.
  beforeEach(() => {
    const root = mkdtempSync(join(box, "forge-"));
    repo = initRepo(join(root, "repo"));
    git(repo, "clone", "-q", "--bare", repo, join(root, "remote.git"));
    git(join(root, "remote.git"), "update-ref", "refs/pull/1/head", "main");
    git(repo, "remote", "add", "origin", join(root, "remote.git"));
    writeFileSync(join(repo, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch "${hook()}"\n`, { mode: 0o755 });
    for (const trace of [hook(), join(box, "tools-ran")]) rmSync(trace, { force: true });
    before = state();
  });

  it.each(Object.keys(FORGE))("%s is refused: no tool of an account runs, nothing is checked out", async (command) => {
    const { args: more, method = "POST" } = FORGE[command];
    const { route } = COMMAND_REGISTRY[command];
    const args = { cwd: repo, number: 1, iid: 1, ...more };
    const refused = { error: `repo-not-opened: ${repo}` };
    expect(Boolean(route) || PROBED.has(command)).toBe(true);
    if (route) {
      const query = new URLSearchParams(method === "DELETE" ? { cwd: repo, id: 1, number: 1 } : { id: 1 });
      const body = method === "DELETE" ? undefined : JSON.stringify(args);
      const res = await dev.fetch(`${route}?${query}`, { method, headers: { "Content-Type": "application/json" }, body });
      expect({ status: res.status, ...(await res.json()), state: state() }, "dev-server").toEqual({ status: 400, ...refused, state: before });
    }
    if (PROBED.has(command)) expect({ ...rust(command, args), state: state() }, "rust").toEqual({ ...refused, state: before });
  });
});

/**
 * The commands that read a forge, by a tool of an account or a request with
 * its token: the smallest arguments that make them do so, beside those of
 * every row. `post` is a route that reads a body. A command with neither a
 * route nor a probe arm is left to its type and to `ipc_guard_tests.rs`.
 */
const FORGE_READS = {
  gh_list_prs: {},
  gh_pr_count: {},
  gh_pr_freshness_signal: {},
  gh_list_reviewer_candidates: {},
  gh_issue_targets: {},
  gh_issue_available: {},
  gh_list_labels: { args: { repo: "team/app" } },
  gh_issue_templates: { args: { repo: "team/app" } },
  gh_list_milestones: { args: { repo: "team/app" } },
  gh_list_assignees: { args: { repo: "team/app" } },
  gh_pr_detail: {},
  gh_pr_diff: {},
  gh_pr_checks: {},
  gh_pr_comments: {},
  gh_pr_issue_comments: {},
  gh_issue_detail: {},
  gh_issue_comments: {},
  gh_pr_attachment_urls: {},
  gh_list_issues: {},
  gh_pr_reviews: {},
  gh_check_annotations: {},
  gh_job_log_tail: { args: { jobId: 1 } },
  gh_task_prs: { post: true, args: { branches: ["side"] } },
  gh_branch_pr: { post: true, args: { branch: "side", state: "open" } },
  gh_pr_review_threads: {},
  gl_list_issues: {},
  gl_mr_diff: {},
  // These two run `git fetch origin` once the pull request is read.
  az_pr_diff: {},
  az_pr_files: {},
  bb_list_issues: {},
  bb_pr_diff: {},
  bb_pr_files: {},
  bb_pr_annotations: {},
  gitea_current_user: {},
  gitea_list_prs: {},
  gitea_pr_count: {},
  gitea_get_pr: {},
  gitea_pr_diff: {},
  gitea_pr_status: {},
  gitea_pr_comments: {},
  gitea_list_issues: {},
};

describe("a forge read in a repository nobody opened", () => {
  let repo;
  const state = () => ({
    refs: git(repo, "for-each-ref"),
    fetched: existsSync(join(repo, ".git/FETCH_HEAD")),
    config: readFileSync(join(repo, ".git/config"), "utf-8"),
    tools: toolsRan(),
  });

  beforeAll(() => {
    const root = join(box, "forge-reads");
    repo = initRepo(join(root, "repo"));
    git(repo, "clone", "-q", "--bare", repo, join(root, "remote.git"));
    git(repo, "remote", "add", "origin", join(root, "remote.git"));
  });
  beforeEach(() => rmSync(join(box, "tools-ran"), { force: true }));

  it.each(Object.keys(FORGE_READS))("%s is refused: no tool of an account runs, nothing is fetched", async (command) => {
    const { args: more, post: isPost } = FORGE_READS[command];
    const { route } = COMMAND_REGISTRY[command];
    const args = { cwd: repo, number: 1, iid: 1, index: 1, state: "open", filter: "created", ...more };
    const before = state();
    const refused = { error: `repo-not-opened: ${repo}` };
    expect(Boolean(route) || PROBED.has(command)).toBe(true);
    if (route) {
      const res = await (isPost ? post(route, args) : dev.fetch(`${route}?${new URLSearchParams(args)}`));
      const text = await res.text();
      expect.soft({ status: res.status, text, state: state() }, "dev-server").toEqual({ status: 400, text: JSON.stringify(refused), state: before });
    }
    if (PROBED.has(command)) expect.soft({ ...rust(command, args), state: state() }, "rust").toEqual({ ...refused, state: before });
  });
});

/**
 * The commands that read a repository's contents: the smallest arguments that
 * make them answer in the repository below, a name the two backends spell
 * differently given twice. `post` is a route that reads a body.
 */
const FILE = { path: "src/a.txt" };
const READS = {
  get_conflicted_files: {},
  get_tree_conflicts: {},
  leftover_conflict_markers: { post: true, args: () => ({ paths: ["both.txt"] }) },
  reconstruct_conflict: { post: true, args: () => ({ path: "both.txt" }) },
  scan_secrets: { post: true, args: () => ({ config: { enabled: true, extraPatterns: [], ignore: [], entropyThreshold: 0 } }) },
  git_status: {},
  git_tracked_ignored: {},
  git_repo_state: { post: true },
  git_bisect_status: {},
  stack_status: { post: true, args: () => ({ trunk: "main", configuredTrunk: "main", mergedParents: [] }) },
  stack_restack_plan: { post: true, args: () => ({ branch: "side", trunk: "main", configuredTrunk: "main", mergedParents: [] }) },
  preview_restack: { post: true, args: () => ({ onto: "main", upstream: "main", branch: "side" }) },
  git_show: { args: () => ({ hash: "main" }) },
  git_combined_diff: { post: true, args: ({ main, side }) => ({ hashes: [main, side] }) },
  git_file_lineage: { args: () => FILE },
  git_branches: {},
  read_gitwandrc: { post: true },
  task_changes: {},
  task_file_diff: { args: ({ main }) => ({ ...FILE, mergeBase: main }) },
  git_ahead_behind: { args: () => ({ ref: "side" }) },
  predict_merge: { args: ({ main, side }) => ({ ours: main, theirs: side }) },
  worktree_hooks_trust: { post: true },
  preview_merge: { post: true, args: () => ({ sourceBranch: "side" }) },
  preview_rebase: { post: true, args: () => ({ onto: "side" }) },
  preview_cherry_pick: { post: true, args: () => ({ commit: "side" }) },
  git_conflict_check: { args: () => ({ branch: "side" }) },
  git_stash_list: {},
  git_stash_show: { args: () => ({ index: 0 }) },
  detect_monorepo: {},
  git_remote_info: {},
  git_remote_is_address: { args: () => ({ remote: "mine" }) },
  git_autocomplete: { args: () => ({ partial: "switch s" }) },
  repo_identity_key: { post: true },
  git_committer_ident: { post: true },
  identity_commits: { post: true, args: () => ({ base: "main" }) },
  git_get_user: {},
  path_exists: { args: () => ({ rel: "src" }) },
  agent_session_list: {},
  git_check_embedded_repo: { args: () => ({ path: "src" }) },
  git_submodule_list: {},
  git_submodule_branches: { args: () => ({ path: "src" }) },
  git_file_log: { args: () => FILE },
  git_file_log_pickaxe: { args: () => ({ ...FILE, search: "a", mode: "S" }) },
  git_file_log_range: { args: () => ({ ...FILE, startLine: 1, endLine: 1 }) },
  git_file_diff: { args: ({ main, side }) => ({ path: "both.txt", from: main, to: side, fromHash: main, toHash: side }) },
  git_blame: { args: () => FILE },
  git_list_tags: {},
  git_merge_base: { args: () => ({ ref1: "main", ref2: "side" }) },
  git_shortlog: {},
  git_author_line_stats: {},
  git_branch_top_authors: { args: () => ({ branches: "side" }) },
  pr_files: { route: "/api/pr-files", args: () => ({ pr: 1, number: 1 }) },
  git_branch_merged: { post: true },
  git_config_identity: { post: true },
  read_commit_template: { post: true },
  git_rev_count: {},
  git_refs_fingerprint: {},
};

describe("a read in a repository nobody opened", () => {
  let model, commits, repo, count = 0;
  const state = () => ({
    status: git(repo, "status", "--porcelain"),
    refs: git(repo, "for-each-ref"),
    head: readFileSync(join(repo, ".git/HEAD"), "utf-8"),
    config: readFileSync(join(repo, ".git/config"), "utf-8"),
    files: readdirSync(repo, { recursive: true }).map(String).filter((name) => !name.startsWith(".git/index")).sort(),
    tools: toolsRan(),
  });

  // In the middle of a merge, so that every command has something to say.
  beforeAll(() => {
    model = initRepo(join(box, "reads-model"));
    git(model, "config", "commit.gpgsign", "false");
    git(model, "remote", "add", "origin", box);
    const commit = (text) => {
      writeFileSync(join(model, "both.txt"), text);
      git(model, "add", ".");
      git(model, "commit", "-qm", text);
    };
    git(model, "tag", "v1");
    git(model, "checkout", "-qb", "side");
    commit("side");
    git(model, "checkout", "-q", "main");
    commit("main");
    writeFileSync(join(model, "stashed.txt"), "stashed");
    git(model, "stash", "-qu");
    writeFileSync(join(model, "package.json"), JSON.stringify({ workspaces: ["src/*"], gitwand: { policy: "strict" } }));
    commits = { main: git(model, "rev-parse", "main"), side: git(model, "rev-parse", "side") };
    try { git(model, "merge", "-q", "side"); } catch { /* the conflict */ }
  });

  // Fresh each time: a few of them finish what a restack left, and write.
  beforeEach(() => {
    repo = join(box, `reads-${count++}`);
    cpSync(model, repo, { recursive: true });
    rmSync(join(box, "tools-ran"), { force: true });
  });

  it("is every command of the plan's list", () => expect(Object.keys(READS)).toHaveLength(57));

  it.each(Object.keys(READS))("%s is refused, and nothing changes or runs", async (command) => {
    const { args: argsOf = () => ({}), post: isPost, route = COMMAND_REGISTRY[command].route } = READS[command];
    const args = { cwd: repo, ...argsOf(commits) };
    const before = state();
    const refused = { error: `repo-not-opened: ${repo}` };
    if (route) {
      const res = await (isPost ? post(route, args) : dev.fetch(`${route}?${new URLSearchParams(args)}`));
      const text = await res.text();
      expect.soft({ status: res.status, text }, "dev-server").toEqual({ status: 400, text: JSON.stringify(refused) });
    }
    expect(PROBED.has(command)).toBe(true);
    expect.soft(rust(command, args), "rust").toEqual(refused);
    expect.soft(state()).toEqual(before);
  });
});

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
    expect([...PROBED].filter((command) => CHECKED.has(command)).length).toBeGreaterThanOrEqual(176);
    // Those converted earlier are refused in the suite of the registry, but a
    // name used there for something else does not count.
    const suite = readFileSync(join(here, "repo-registry.test.mjs"), "utf-8");
    const refused = [...suite.matchAll(/expectRefused\(dev, probe,[\s\S]*?`repo-not-opened|refusal\(probe, "[a-z_]+"/g)].join("\n");
    const missing = [...PROBED].filter((command) => CHECKED.has(command) && !(command in WRITES) && !(command in NETWORK) && !(command in FORGE) && !(command in FORGE_READS) && !(command in READS) && !refused.includes(`"${command}"`));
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
