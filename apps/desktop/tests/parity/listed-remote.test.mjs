/**
 * A remote is a name the repository gives (`git remote`), on both sides: git
 * would also take an address, a folder, or a helper that runs a program
 * (`ext::sh -c …`). Anything else is refused before git is given it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { commitFile } from "./fixtures.mjs";
import { isolatedEnv, runProbe } from "./probe.mjs";

let box, dev, env, trace, repo, origin, fork, count = 0;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();

beforeAll(async () => {
  box = realpathSync.native(mkdtempSync(join(tmpdir(), "gw-listed-remote-")));
  // Beside the repositories: a folder that holds the home folder opens nothing.
  for (const dir of ["home", "repos"]) mkdirSync(join(box, dir));
  trace = join(box, "trace");
  // git writes there every command it runs, whoever starts it. `ext::` is
  // allowed, so that only the check stops it.
  env = isolatedEnv({ HOME: join(box, "home"), GITWAND_DEV_OPEN_REPOS: join(box, "repos"), GIT_TRACE: trace, GIT_ALLOW_PROTOCOL: "file:ext" });
  dev = await startDevServer({ inherit: false, env });
});
afterAll(async () => {
  await dev?.stop();
  rmSync(box, { recursive: true, force: true });
});

/** A repository with two remotes, each with a branch and a tag the other tests may delete. */
beforeEach(() => {
  const root = join(box, "repos", `r${count++}`);
  repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  commitFile(repo, "a.txt", "a\n", "init", 0);
  git(repo, "branch", "gone");
  git(repo, "tag", "gone");
  origin = join(root, "origin.git");
  fork = join(root, "fork.git");
  for (const bare of [origin, fork]) execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "remote", "add", "team/fork", fork);
  git(repo, "tag", "new");
});

const COMMANDS = {
  git_fetch: { route: "/api/git-fetch-stream", get: true },
  git_delete_remote_branch: { route: "/api/git-delete-remote-branch", args: { name: "gone" } },
  git_push_tags: { route: "/api/git-push-tags", args: { mode: "all" } },
  git_unpushed_tags: { route: "/api/git-unpushed-tags", get: true },
  git_delete_remote_tag: { route: "/api/git-delete-remote-tag", args: { name: "gone" } },
};

/** The error of an answer, `undefined` when there is none; the last event of a stream. */
async function nodeError({ route, get, args = {} }, remote) {
  const body = { cwd: repo, remote, ...args };
  const res = await (get
    ? dev.fetch(`${route}?${new URLSearchParams(body)}`)
    : dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  const text = await res.text();
  if (!text.startsWith("data: ")) return JSON.parse(text).error;
  const last = JSON.parse(text.trim().split("\n\n").at(-1).replace("data: ", ""));
  return last.error ?? (last.result?.success === false ? last.result.message : undefined);
}
function rustError(command, { args = {} }, remote) {
  const { ok, value, error } = runProbe("command-parity", { command, args: { cwd: repo, remote, ...args } }, env, { inherit: false });
  if (!ok) return error;
  return value?.success === false ? value.message : undefined;
}
/** What git was asked to do meanwhile, its own children included. */
async function gitRuns(call) {
  writeFileSync(trace, "");
  const answer = await call();
  const runs = readFileSync(trace, "utf-8").split("\n").filter((l) => /trace: (built-in|run_command|exec):/.test(l));
  return { answer, runs: runs.map((l) => l.replace(/^.*?trace: [a-z_-]+: /, "")) };
}
const state = () => [repo, origin, fork].map((dir) => git(dir, "for-each-ref"));

describe.each(Object.entries(COMMANDS))("%s", (command, call) => {
  it("refuses what `git remote` does not list, before git is given it", async () => {
    const before = state();
    const ran = join(box, "ran");
    const remotes = [
      "http://127.0.0.1:9/x.git",
      `file://${fork}`,
      origin,
      "../fork.git",
      `ext::sh -c touch% ${ran}`,
      `--upload-pack=touch ${ran}`,
      `--receive-pack=touch ${ran}`,
      "",
      ".",
      "nope",
      "team",
      "origin/main",
    ];
    for (const remote of remotes) {
      const refused = `not a remote of this repository: ${remote}`;
      for (const [side, ask] of [["dev-server", () => nodeError(call, remote)], ["rust", () => rustError(command, call, remote)]]) {
        const { answer, runs } = await gitRuns(ask);
        expect(answer, `${side} ${remote}`).toBe(refused);
        expect(runs, `${side} ${remote}`).toEqual(/^(-|$)/.test(remote) ? [] : ["git remote"]);
      }
    }
    expect(existsSync(ran)).toBe(false);
    expect(state()).toEqual(before);
  });

  it("refuses an address without repeating the credentials in it", async () => {
    const addresses = [
      ["https://user:token@127.0.0.1:9/x.git", "https://127.0.0.1:9/x.git"],
      ["https://token@127.0.0.1:9/x.git", "https://127.0.0.1:9/x.git"],
      ["https://user:to@k/en@127.0.0.1:9/x.git", "https://127.0.0.1:9/x.git"],
      ["user:token@127.0.0.1/x.git", "127.0.0.1/x.git"],
      ["token@127.0.0.1:x.git", "127.0.0.1:x.git"],
      ["--upload-pack=https://user:token@127.0.0.1:9/", "--upload-pack=https://127.0.0.1:9/"],
      ["team@work/fork", "team@work/fork"],
    ];
    for (const [remote, shown] of addresses) {
      const refused = `not a remote of this repository: ${shown}`;
      expect({ node: await nodeError(call, remote), rust: rustError(command, call, remote) }, remote).toEqual({ node: refused, rust: refused });
    }
  });

  it("refuses a listed name git would read as an option", async () => {
    git(repo, "config", "remote.--all.url", origin);
    expect(git(repo, "remote").split("\n")).toContain("--all");
    const before = state();
    expect(await nodeError(call, "--all")).toBe("not a remote of this repository: --all");
    expect(rustError(command, call, "--all")).toBe("not a remote of this repository: --all");
    expect(state()).toEqual(before);
  });

  it.each([["origin", () => origin], ["team/fork", () => fork]])("works with %s", async (remote, bareOf) => {
    for (const ask of [() => nodeError(call, remote), () => rustError(command, call, remote)]) {
      const bare = bareOf();
      git(bare, "update-ref", "refs/heads/gone", "main");
      git(bare, "update-ref", "refs/tags/gone", "main");
      expect(await ask()).toBeUndefined();
      const has = (ref) => git(bare, "for-each-ref", ref) !== "";
      const done = {
        git_fetch: () => git(repo, "for-each-ref", `refs/remotes/${remote}/main`) !== "",
        git_delete_remote_branch: () => !has("refs/heads/gone"),
        git_push_tags: () => has("refs/tags/new"),
        git_unpushed_tags: () => true,
        git_delete_remote_tag: () => !has("refs/tags/gone"),
      };
      expect(done[command]()).toBe(true);
      git(repo, "update-ref", "-d", `refs/remotes/${remote}/main`);
      if (has("refs/tags/new")) git(bare, "update-ref", "-d", "refs/tags/new");
    }
  });
});
