/**
 * Shared by the dev-server concurrency tests: a real repository whose
 * `core.fsmonitor` hook sleeps, so real git is slow on `status` / `diff-files`
 * without any mock. Not a test file: it registers nothing.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
}

/** A repository with one commit, a modified file and an fsmonitor hook that sleeps `delayMs`. */
export function slowStatusRepo(delayMs: number): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gitwand-slow-")));
  made.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const hook = join(root, "slow-fsmonitor.sh");
  writeFileSync(hook, `#!/bin/sh\nsleep ${delayMs / 1000}\n`);
  chmodSync(hook, 0o755);
  git(repo, "config", "core.fsmonitor", hook);
  writeFileSync(join(repo, "a.txt"), "two\n");
  return repo;
}

/** A plain temporary directory, removed by `cleanSlowRepos` too. */
export function tmpDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(d);
  return d;
}

/** Removes every repository and directory made through this module. */
export function cleanSlowRepos(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}
