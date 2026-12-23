// Dev-server mirror of `remote_is_address` (`src-tauri/src/commands/read.rs`),
// also run by the tests that use real git.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** The names of the repository's remotes. Mirrors `remote_names`. */
export function remoteNames(cwd, git = "git") {
  return execFileSync(git, ["remote"], { cwd, encoding: "utf-8" }).split("\n").filter(Boolean);
}

/** Mirrors `may_be_address` in `commands/read.rs`: not the plain name of a remote. */
const mayBeAddress = (remote) => remote === ".." || /[\\/:]/.test(remote);

/** Mirrors `remote_is_address` in `commands/read.rs`: no remote has that name, and git would go somewhere with it. */
export function remoteIsAddress(cwd, remote, git = "git") {
  if (remote === "" || remote === "." || remoteNames(cwd, git).includes(remote)) return false;
  return mayBeAddress(remote) || plainNameIsAddress(cwd, remote, git);
}

/** Mirrors `plain_name_is_address`: `insteadOf`, `pushInsteadOf`, or a repository of that name in the worktree. */
function plainNameIsAddress(cwd, name, git) {
  const run = (args) => execFileSync(git, args, { cwd, encoding: "utf-8" }).replace(/\r?\n$/, "");
  try {
    const bare = run(["rev-parse", "--is-bare-repository"]) === "true";
    const top = run(["rev-parse", bare ? "--absolute-git-dir" : "--show-toplevel"]);
    const isRepository = (dir) => existsSync(join(dir, ".git")) || (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")));
    if (isRepository(join(top, name)) || isRepository(join(top, `${name}.git`))) return true;
    const config = run(["config", "--list", "--null"]).split("\0").map((entry) => entry.split("\n"));
    if (config.some(([key, ...value]) => /^url\..*\.pushinsteadof$/s.test(key) && name.startsWith(value.join("\n")))) return true;
    return run(["ls-remote", "--get-url", "--", name]) !== name;
  } catch {
    return true;
  }
}
