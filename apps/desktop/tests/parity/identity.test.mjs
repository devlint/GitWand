/**
 * Parity tests — `repo_identity_key` and `git_committer_ident` (Rust,
 * `commands/identity.rs`) vs `dev-identity.mjs`, and what they are for: a
 * commit made in a linked worktree is by the person it announced.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";
import { mkTempRepo } from "./fixtures.mjs";

describe("parity: identity", () => {
  let dev, cwd, task, link;
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8" }).trim();

  beforeAll(async () => {
    dev = await startDevServer();
    cwd = mkTempRepo("gw-parity-identity-");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "base");
    task = `${cwd}-task`;
    git(cwd, "worktree", "add", "-q", "-b", "task", task);
    link = `${cwd}-link`;
    symlinkSync(cwd, link);
  });
  afterAll(async () => {
    await dev?.stop();
    for (const p of [link, task, cwd]) if (p) rmSync(p, { recursive: true, force: true });
  });

  /** The answer of both backends, which must be one. */
  async function both(command, args) {
    const res = await dev.fetch(`/api/${command.replaceAll("_", "-")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const node = await res.json();
    const rust = runProbe("command-parity", { command, args });
    expect(node).toEqual("value" in rust ? rust.value : rust);
    return node;
  }

  it("every way into a repository has one key", async () => {
    const main = await both("repo_identity_key", { cwd });
    expect(main.mainRoot).toBe(realpathSync.native(cwd));
    expect(await both("repo_identity_key", { cwd: task })).toEqual(main);
    expect(await both("repo_identity_key", { cwd: link })).toEqual(main);
  });

  it("announces the committer git then writes", async () => {
    const identityName = "Zoé <3 Git";
    const args = { cwd: task, identityName, identityEmail: "zoe@work" };
    for (const committerName of [null, "Release Bot"]) {
      if (committerName) git(cwd, "config", "committer.name", committerName);
      const said = await both("git_committer_ident", args);
      writeFileSync(join(task, "a.txt"), String(committerName));
      git(task, "add", "-A");
      const res = await dev.fetch("/api/git-commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, message: "x" }),
      });
      expect(res.status).toBe(200);
      expect(git(task, "log", "-1", "--format=%cn|%ce")).toBe(`${said.name}|${said.email}`);
    }
    expect(await both("git_committer_ident", { cwd: task })).toMatchObject({ name: "Release Bot" });
  });

  it("nobody to name", async () => {
    git(cwd, "config", "--unset", "committer.name");
    git(cwd, "config", "user.useConfigOnly", "true");
    git(cwd, "config", "user.name", "");
    git(cwd, "config", "user.email", "");
    expect(await both("git_committer_ident", { cwd: task })).toBeNull();
  });
});
