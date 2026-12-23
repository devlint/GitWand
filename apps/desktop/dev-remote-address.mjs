// Dev-server mirror of `remote_is_address` (`src-tauri/src/commands/read.rs`),
// also run by the tests that use real git.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gitMayTake } from "./devRepoRegistry.mjs";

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
    const isRepository = (dir) => existsSync(join(dir, ".git")) || (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects"))) || gitMayTake(dir);
    if (isRepository(join(top, name)) || isRepository(join(top, `${name}.git`))) return true;
    const config = run(["config", "--list", "--null"]).split("\0").map((entry) => entry.split("\n"));
    if (config.some(([key, ...value]) => /^url\..*\.pushinsteadof$/s.test(key) && name.startsWith(value.join("\n")))) return true;
    return run(["ls-remote", "--get-url", "--", name]) !== name;
  } catch {
    return true;
  }
}

/** Mirrors `is_local_url` in `commands/ops.rs`: `file://`, or no server's address at all. */
function isLocalUrl(url) {
  const host = url.split(/[\\/]/)[0];
  return !host.includes(":") || (process.platform === "win32" && host.length === 2) || /^file:/i.test(host);
}

/** Mirrors `url_depth`: how many folders the path of a server's address has. */
function urlDepth(url) {
  const path = url.includes("://") ? url.replace(/^.*?:\/\/[^/]*/s, "") : url.slice(url.indexOf(":") + 1);
  return path.split("/").filter(Boolean).length;
}

/** The only remote, which git takes since 2.51 when the branch names none, or null. */
function onlyRemote(ask) {
  const [major, minor] = /(\d+)\.(\d+)/.exec(ask(["--version"]) ?? "")?.slice(1).map(Number) ?? [0, 0];
  if (major < 2 || (major === 2 && minor < 51)) return null;
  const keys = (ask(["config", "--null", "--name-only", "--get-regexp", "^remote\\."]) ?? "").split("\0");
  // Any setting makes a remote; a name may hold dots, not start with `/`.
  const names = new Set(keys.map((key) => /^remote\.([^/].*)\.[^.]*$/s.exec(key)?.[1]).filter(Boolean));
  return names.size === 1 ? [...names][0] : null;
}

/** Mirrors `submodule_base_url`: what git resolves a submodule's relative address against, or null. */
function submoduleBaseUrl(cwd, git) {
  const ask = (args) => {
    try { return execFileSync(git, args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null; }
    catch { return null; }
  };
  const branch = ask(["symbolic-ref", "--short", "-q", "HEAD"]);
  const remote = (branch && ask(["config", "--get", `branch.${branch}.remote`])) ?? onlyRemote(ask) ?? "origin";
  return ask(["config", "--get", `remote.${remote}.url`]);
}

/** Mirrors `check_submodule_url`, which says why: the refusal, or null. */
export function submoduleUrlError(cwd, url, git = "git") {
  const [dots] = /^(\.\.?\/)*/.exec(url);
  let isLocal;
  if (dots) {
    const base = submoduleBaseUrl(cwd, git);
    isLocal = base === null || isLocalUrl(base) || dots.split("../").length - 1 > urlDepth(base);
  } else {
    isLocal = isLocalUrl(url) || ["", ".git", ".bundle"].some((end) => existsSync(join(cwd, url + end)));
  }
  return isLocal ? `a submodule is added from a server's address, not from a folder of this computer: ${url}` : null;
}
