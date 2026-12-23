/**
 * `git checkout docs` restores the file `docs` when no branch has that name
 * any more: its unsaved changes were lost and the switch reported as done. A
 * command given a branch or a commit never falls back on a file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let server;
let scratch;
let count = 0;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "gw-switch-")));
  server = await startDevServer({ env: ENV });
});
afterAll(async () => {
  await server?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const ROUTES = {
  git_switch_branch: ({ cwd, branch }) => ["/api/git-switch-branch", { cwd, name: branch }],
  git_checkout_commit: ({ cwd, hash }) => ["/api/git-checkout-commit", { cwd, sha: hash }],
  git_reset_to_commit: ({ cwd, hash, mode }) => ["/api/git-reset-to-commit", { cwd, sha: hash, mode }],
};
/** Whether the command said it was done. */
const BACKENDS = [
  ["rust", async (command, args) => runProbe("command-parity", { command, args }, ENV).ok],
  ["dev-server", async (command, args) => {
    const [route, body] = ROUTES[command](args);
    const res = await server.fetch(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, snapshotsEnabled: false }),
    });
    return res.ok;
  }],
];

/** `main` with a file `docs` and a folder `lib`, and one more commit on `other`. */
function newRepo() {
  const cwd = join(scratch, `${count++}`);
  mkdirSync(join(cwd, "lib"), { recursive: true });
  git(cwd, "init", "-q", "-b", "main");
  writeFileSync(join(cwd, "docs"), "0\n");
  writeFileSync(join(cwd, "lib/a"), "0\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "first");
  git(cwd, "branch", "other");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "second");
  return cwd;
}
const read = (cwd, f) => readFileSync(join(cwd, f), "utf-8");
/** The branch, or the commit when HEAD is detached. */
const head = (cwd) => {
  const name = git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  return name === "HEAD" ? git(cwd, "rev-parse", "HEAD") : name;
};

describe.each(BACKENDS)("%s: a branch or a commit that is gone", (_side, run) => {
  it.each([
    ["git_switch_branch", "docs", {}],
    ["git_switch_branch", "lib", {}],
    ["git_checkout_commit", "docs", {}],
    ["git_reset_to_commit", "docs", { mode: "mixed" }],
    ["git_reset_to_commit", "lib", { mode: "mixed" }],
  ])("%s %s is refused, and the files keep their changes", async (command, name, more) => {
    const cwd = newRepo();
    writeFileSync(join(cwd, "docs"), "staged\n");
    writeFileSync(join(cwd, "lib/a"), "staged\n");
    git(cwd, "add", "-A");
    writeFileSync(join(cwd, "docs"), "mine\n");
    writeFileSync(join(cwd, "lib/a"), "mine\n");
    const before = [git(cwd, "rev-parse", "HEAD"), git(cwd, "status", "--porcelain")];
    expect(await run(command, { cwd, branch: name, hash: name, ...more })).toBe(false);
    expect([git(cwd, "rev-parse", "HEAD"), git(cwd, "status", "--porcelain")]).toEqual(before);
    expect([read(cwd, "docs"), read(cwd, "lib/a")]).toEqual(["mine\n", "mine\n"]);
    expect(head(cwd)).toBe("main");
  });
});

describe.each(BACKENDS)("%s: switching works as before", (_side, run) => {
  const go = (cwd, branch) => run("git_switch_branch", { cwd, branch });

  it("to a branch, with or without a file or a folder of its name", async () => {
    const cwd = newRepo();
    for (const name of ["other", "docs", "lib", "feat/x"]) {
      if (name !== "other") git(cwd, "branch", name);
      writeFileSync(join(cwd, "docs"), `kept on ${name}\n`);
      expect(await go(cwd, name), name).toBe(true);
      expect([head(cwd), read(cwd, "docs")]).toEqual([name, `kept on ${name}\n`]);
    }
  });

  it("to a tag or a commit, HEAD detached there; not to `-`", async () => {
    const cwd = newRepo();
    const first = git(cwd, "rev-parse", "other");
    git(cwd, "tag", "v1", first);
    expect(await go(cwd, "v1")).toBe(true);
    expect(head(cwd)).toBe(first);
    git(cwd, "checkout", "-q", "main");
    expect(await go(cwd, first)).toBe(true);
    expect(head(cwd)).toBe(first);
    git(cwd, "checkout", "-q", "main");
    expect(await run("git_checkout_commit", { cwd, hash: first })).toBe(true);
    expect(head(cwd)).toBe(first);
    expect(await go(cwd, "-")).toBe(false);
    expect(head(cwd)).toBe(first);
  });

  it("to a branch only a remote has, unless two have it", async () => {
    const from = newRepo();
    git(from, "branch", "feat");
    git(from, "branch", "both");
    const two = newRepo();
    git(two, "branch", "both");
    const cwd = newRepo();
    git(cwd, "remote", "add", "origin", from);
    git(cwd, "remote", "add", "fork", two);
    git(cwd, "fetch", "-q", "--all");
    expect(await go(cwd, "feat")).toBe(true);
    expect([head(cwd), git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}")]).toEqual(["feat", "origin/feat"]);
    expect(await go(cwd, "both")).toBe(false);
    expect(head(cwd)).toBe("feat");
    git(cwd, "config", "checkout.defaultRemote", "fork");
    expect(await go(cwd, "both")).toBe(true);
    expect(git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("fork/both");
  });

  it("resets to a commit", async () => {
    const cwd = newRepo();
    const first = git(cwd, "rev-parse", "other");
    writeFileSync(join(cwd, "docs"), "mine\n");
    for (const mode of ["soft", "mixed", "keep"]) {
      git(cwd, "commit", "-q", "--allow-empty", "-m", mode);
      expect(await run("git_reset_to_commit", { cwd, hash: first, mode }), mode).toBe(true);
      expect([head(cwd), git(cwd, "rev-parse", "HEAD"), read(cwd, "docs")]).toEqual(["main", first, "mine\n"]);
    }
  });
});
