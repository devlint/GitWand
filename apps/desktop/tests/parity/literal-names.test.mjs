/**
 * git reads `*`, `[id]` or `:(top)` in a file's name as a pattern. A command
 * given a name by the interface must act on that file alone: discarding a file
 * named `*` also reverted every other modified file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  // Local submodules, for these temporary folders only.
  GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let server;
let scratch;
let count = 0;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "gw-literal-")));
  // A submodule is only added from a server's address: these repositories, seen as one.
  Object.assign(ENV, { GIT_CONFIG_KEY_1: `url.${scratch}/.insteadOf`, GIT_CONFIG_VALUE_1: "https://example.invalid/" });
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
const read = (root, rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf-8") : null);

function newRepo(files = { "keep.txt": "0\n" }) {
  const cwd = join(scratch, `${count++}`, "repo");
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q", "-b", "main");
  write(cwd, files);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "first");
  return cwd;
}

/** Names in the index that differ from HEAD. */
const staged = (cwd) => git(cwd, "diff", "--cached", "--name-only", "--no-renames", "-z").split("\0").filter(Boolean).sort();

async function post(route, body) {
  const res = await server.fetch(route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${route}: ${await res.text()}`);
}
const ROUTES = {
  git_stage: ({ cwd, path, paths = [path] }) => post("/api/git-stage", { cwd, paths }),
  git_unstage: ({ cwd, path, paths = [path] }) => post("/api/git-unstage", { cwd, paths }),
  git_discard: ({ cwd, path, paths = [path], untracked }) =>
    post("/api/git-discard", { cwd, paths, untracked, snapshotsEnabled: false }),
  resolve_tree_conflict: (args) => post("/api/resolve-tree-conflict", args),
  git_submodule_update_one: (args) => post("/api/git-submodule-update-one", args),
  git_submodule_add: (args) => post("/api/git-submodule-add", args),
};
const BACKENDS = [
  ["rust", async (command, args) => {
    const r = runProbe("command-parity", { command, args }, ENV);
    if (!r.ok) throw new Error(`${command}: ${r.error}`);
  }],
  ["dev-server", (command, args) => ROUTES[command](args)],
];

/** What `git_diff` answers, on each side. */
const DIFF = {
  rust: async (cwd, path, isStaged) => {
    const r = runProbe("git-diff", { cwd, path, staged: isStaged }, ENV);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  },
  "dev-server": async (cwd, path, isStaged) => {
    const res = await server.fetch(`/api/git-diff?${new URLSearchParams({ cwd, path, staged: String(isStaged) })}`);
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  },
};
/** The changed lines of a diff: `-old`, `+new`. */
const changes = (diff) =>
  diff.hunks.flatMap((h) => h.lines)
    .filter((l) => l.type !== "context")
    .map((l) => (l.type === "add" ? "+" : "-") + l.content);

// Windows allows none of `*`, `?` and `:` in a name.
const unix = process.platform !== "win32";
/** Each name, and a neighbour git takes for it. */
const NAMES = [
  ["[id].tsx", "i.tsx"],
  ["-f", "f"],
  ...(unix ? [["*", "a"], ["?", "a"], [":(top)a", "a"], [":a", "a"], [":/a", "a"], [":!b", "a"]] : []),
];
const CASES = BACKENDS.flatMap(([side, run]) => NAMES.map(([name, neighbour]) => [side, name, neighbour, run]));

describe.each(CASES)("%s: a file named %j", (_side, name, neighbour, run) => {
  const both = () => newRepo({ [name]: "0\n", [neighbour]: "0\n" });

  it("is discarded alone", async () => {
    const cwd = both();
    write(cwd, { [name]: "1\n", [neighbour]: "1\n" });
    await run("git_discard", { cwd, path: name, untracked: false });
    expect([read(cwd, name), read(cwd, neighbour)]).toEqual(["0\n", "1\n"]);
  });

  it("is discarded alone when untracked", async () => {
    const cwd = newRepo();
    write(cwd, { [name]: "1\n", [neighbour]: "1\n" });
    await run("git_discard", { cwd, path: name, untracked: true });
    expect([read(cwd, name), read(cwd, neighbour)]).toEqual([null, "1\n"]);
  });

  it("is staged, then unstaged, alone", async () => {
    const cwd = both();
    write(cwd, { [name]: "1\n", [neighbour]: "1\n" });
    await run("git_stage", { cwd, path: name });
    expect(staged(cwd)).toEqual([name]);
    git(cwd, "add", "-A");
    await run("git_unstage", { cwd, path: name });
    expect(staged(cwd)).toEqual([neighbour]);
  });

  it("is the only conflict its choice settles", async () => {
    for (const [choice, left] of [["ours", "mine\n"], ["theirs", "theirs\n"], ["delete", null]]) {
      // One side deleted both files, the other changed them.
      const cwd = both();
      const keeps = choice === "theirs" ? "other" : "main";
      const text = choice === "theirs" ? "theirs\n" : "mine\n";
      git(cwd, "branch", "other");
      for (const branch of ["main", "other"]) {
        git(cwd, "checkout", "-q", branch);
        if (branch === keeps) write(cwd, { [name]: text, [neighbour]: text });
        else for (const f of [name, neighbour]) rmSync(join(cwd, f));
        git(cwd, "add", "-A");
        git(cwd, "commit", "-qm", branch);
      }
      git(cwd, "checkout", "-q", "main");
      expect(spawnSync("git", ["merge", "-q", "other"], { cwd, env: ENV }).status).not.toBe(0);
      write(cwd, { [neighbour]: "being edited\n" });
      await run("resolve_tree_conflict", { cwd, path: name, choice });
      expect([read(cwd, name), read(cwd, neighbour)], choice).toEqual([left, "being edited\n"]);
      const unmerged = git(cwd, "ls-files", "-u", "-z").split("\0").filter(Boolean).map((l) => l.split("\t")[1]);
      expect(new Set(unmerged), choice).toEqual(new Set([neighbour]));
    }
  });
});

describe.each(BACKENDS)("%s: names that are not one plain file", (_side, run) => {
  it("an untracked folder, with its trailing slash, is discarded, staged and unstaged", async () => {
    const cwd = newRepo();
    const files = { "[d]/one": "1\n", "[d]/in/two": "2\n", "d/one": "1\n" };
    write(cwd, files);
    await run("git_stage", { cwd, path: "[d]/" });
    expect(staged(cwd)).toEqual(["[d]/in/two", "[d]/one"]);
    await run("git_unstage", { cwd, path: "[d]/" });
    expect(staged(cwd)).toEqual([]);
    await run("git_discard", { cwd, path: "[d]/", untracked: true });
    expect(Object.keys(files).map((f) => read(cwd, f))).toEqual([null, null, "1\n"]);
  });

  it("`.` is still the whole folder", async () => {
    const cwd = newRepo();
    write(cwd, { "keep.txt": "1\n", new: "1\n" });
    await run("git_stage", { cwd, path: "." });
    expect(staged(cwd)).toEqual(["keep.txt", "new"]);
  });

  it("a name counts from the opened sub-folder", async () => {
    const top = newRepo({ "[a]": "0\n", a: "0\n", "sub/[a]": "0\n", "sub/a": "0\n" });
    const names = ["[a]", "a", "sub/[a]", "sub/a"];
    const edit = () => write(top, Object.fromEntries(names.map((n) => [n, "1\n"])));
    const cwd = join(top, "sub");
    edit();
    await run("git_stage", { cwd, path: "[a]" });
    expect(staged(top)).toEqual(["sub/[a]"]);
    await run("git_unstage", { cwd, path: "[a]" });
    expect(staged(top)).toEqual([]);
    await run("git_discard", { cwd, path: "[a]", untracked: false });
    expect(names.map((n) => read(top, n))).toEqual(["1\n", "1\n", "0\n", "1\n"]);
    await run("git_discard", { cwd, path: "../[a]", untracked: false });
    expect(names.map((n) => read(top, n))).toEqual(["0\n", "1\n", "0\n", "1\n"]);
  });

  it("a submodule is reset, updated and added alone", async () => {
    const inner = newRepo();
    const cwd = newRepo();
    for (const p of ["[l]", "l"]) git(cwd, "submodule", "--quiet", "add", "--name", `n${p.length}`, inner, p);
    git(cwd, "commit", "-qm", "submodules");
    const recorded = git(cwd, "rev-parse", "HEAD:l");
    git(inner, "commit", "-q", "--allow-empty", "-m", "more");
    const tip = git(inner, "rev-parse", "HEAD");
    const heads = () => ["[l]", "l"].map((p) => git(join(cwd, p), "rev-parse", "HEAD"));
    const move = () => {
      for (const p of ["[l]", "l"]) git(join(cwd, p), "pull", "-q", "--ff-only");
    };
    move();
    await run("git_discard", { cwd, path: "[l]", untracked: false });
    expect(heads()).toEqual([recorded, tip]);

    for (const p of ["[l]", "l"]) git(join(cwd, p), "checkout", "-q", recorded);
    await run("git_submodule_update_one", { cwd, path: "[l]" });
    expect(heads()).toEqual([tip, recorded]);

    write(cwd, { m: "1\n" });
    await run("git_submodule_add", { cwd, url: inner.replace(scratch, "https://example.invalid"), path: "[m]" });
    expect(staged(cwd)).toEqual([".gitmodules", "[m]"]);
  });
});

const DIFF_CASES = Object.keys(DIFF).flatMap((side) =>
  [...NAMES, ["app/[id]/page.tsx", "app/i/page.tsx"], ["!b", "b"], ["a b ", "a b"]]
    .filter(([name]) => unix || !name.endsWith(" "))
    .map(([name, neighbour]) => [side, name, neighbour]));

describe.each(DIFF_CASES)("%s: the diff of a file named %j", (side, name, neighbour) => {
  const diff = (cwd, isStaged) => DIFF[side](cwd, name, isStaged);

  it("is its own, staged and not", async () => {
    const cwd = newRepo({ [name]: "0\n", [neighbour]: "0\n" });
    write(cwd, { [neighbour]: "theirs\n" });
    expect(changes(await diff(cwd, false))).toEqual([]);
    write(cwd, { [name]: "1\n" });
    git(cwd, "add", "-A");
    write(cwd, { [name]: "2\n", [neighbour]: "theirs 2\n" });
    expect(changes(await diff(cwd, true))).toEqual(["-0", "+1"]);
    expect(changes(await diff(cwd, false))).toEqual(["-1", "+2"]);
    // Staged whole: nothing left to show, and not taken for a new file.
    git(cwd, "add", "-A");
    expect(changes(await diff(cwd, false))).toEqual([]);
  });

  it("shows it whole when it is untracked, its neighbour tracked", async () => {
    const cwd = newRepo({ [neighbour]: "0\n" });
    write(cwd, { [name]: "new\n" });
    for (const text of ["0\n", "1\n"]) {
      write(cwd, { [neighbour]: text });
      const d = await diff(cwd, false);
      expect([d.status, changes(d)]).toEqual(["added", ["+new"]]);
    }
  });
});

describe.each(Object.keys(DIFF))("%s: the diff of what is not one plain file", (side) => {
  const diff = DIFF[side];

  it("a folder lists its own new files", async () => {
    const cwd = newRepo();
    write(cwd, { "[d]/one": "1\n", "d/two": "1\n" });
    expect(await diff(cwd, "[d]/", false)).toMatchObject({ isDirectory: true, newFiles: ["[d]/one"] });
  });

  it("a name counts from the opened sub-folder", async () => {
    const top = newRepo({ "[a]": "0\n", a: "0\n", "sub/[a]": "0\n", "sub/a": "0\n" });
    write(top, { "[a]": "top\n", a: "top a\n", "sub/[a]": "1\n", "sub/a": "sub a\n", "sub/[n]": "new\n", "sub/n": "n\n" });
    git(top, "add", "sub/n");
    const cwd = join(top, "sub");
    expect(changes(await diff(cwd, "[a]", false))).toEqual(["-0", "+1"]);
    expect(changes(await diff(cwd, "[n]", false))).toEqual(["+new"]);
    git(top, "add", "-A");
    expect(changes(await diff(cwd, "[a]", true))).toEqual(["-0", "+1"]);
  });

  it("deleted, renamed, in conflict", async () => {
    const cwd = newRepo({ "[a]": "0\n", a: "0\n", "[b]": "b\n" });
    write(cwd, { a: "1\n" });
    rmSync(join(cwd, "[a]"));
    expect(changes(await diff(cwd, "[a]", false))).toEqual(["-0"]);
    git(cwd, "add", "-A");
    expect(changes(await diff(cwd, "[a]", true))).toEqual(["-0"]);
    git(cwd, "mv", "[b]", "[c]");
    expect(changes(await diff(cwd, "[c]", true))).toEqual(["+b"]);
    expect(changes(await diff(cwd, "[b]", true))).toEqual(["-b"]);

    const both = newRepo({ "[a]": "0\n", a: "0\n" });
    git(both, "checkout", "-q", "-b", "other");
    write(both, { "[a]": "other\n", a: "other\n" });
    git(both, "commit", "-qam", "other");
    git(both, "checkout", "-q", "main");
    write(both, { "[a]": "main\n", a: "main\n" });
    git(both, "commit", "-qam", "main");
    expect(spawnSync("git", ["merge", "-q", "other"], { cwd: both, env: ENV }).status).not.toBe(0);
    write(both, { a: "main\nneighbour\nother\n" });
    const d = JSON.stringify(await diff(both, "[a]", false));
    expect(d).toContain("<<<<<<<");
    expect(d).not.toContain("neighbour");
  });

  it("a submodule shows its own commits", async () => {
    const inner = newRepo();
    const cwd = newRepo();
    for (const p of ["[l]", "l"]) git(cwd, "submodule", "--quiet", "add", "--name", `n${p.length}`, inner, p);
    git(cwd, "commit", "-qm", "submodules");
    const old = git(cwd, "rev-parse", "HEAD:l");
    for (const p of ["[l]", "l"]) git(join(cwd, p), "commit", "-q", "--allow-empty", "-m", p);
    const expected = [`-Subproject commit ${old}`, `+Subproject commit ${git(join(cwd, "[l]"), "rev-parse", "HEAD")}`];
    expect(changes(await diff(cwd, "[l]", false))).toEqual(expected);
    git(cwd, "add", "-A");
    expect(changes(await diff(cwd, "[l]", true))).toEqual(expected);
  });
});

describe.each(BACKENDS)("%s: an empty list of names", (_side, run) => {
  it("does nothing", async () => {
    const inner = newRepo();
    const cwd = newRepo({ "keep.txt": "0\n", staged: "0\n" });
    git(cwd, "submodule", "--quiet", "add", inner, "l");
    git(cwd, "commit", "-qm", "submodule");
    git(join(cwd, "l"), "commit", "-q", "--allow-empty", "-m", "more");
    write(cwd, { "keep.txt": "1\n", staged: "1\n", new: "1\n" });
    git(cwd, "add", "staged");
    const state = () => git(cwd, "status", "--porcelain");
    const before = state();
    for (const [command, args] of [
      ["git_stage", {}], ["git_unstage", {}], ["git_discard", { untracked: true }], ["git_discard", { untracked: false }],
    ]) {
      await run(command, { cwd, paths: [], ...args });
      expect(state(), JSON.stringify([command, args])).toBe(before);
    }
  });
});

it("the hotspots of a file are its own", async () => {
  const cwd = newRepo({ "[a]": "0\n", a: "0\n" });
  write(cwd, { a: "1\n" });
  git(cwd, "commit", "-qam", "a alone");
  const res = await server.fetch(`/api/gh-pr-hotspots?${new URLSearchParams({ cwd, paths: "[a]" })}`);
  const [spot] = await res.json();
  expect(spot.totalCount).toBe(1);
  expect(spot.lastChange).toMatch(/ first$/);
});
