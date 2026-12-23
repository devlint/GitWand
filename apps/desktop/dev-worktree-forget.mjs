// Dev-server mirror of `src-tauri/src/worktree/forget.rs`: forgets one
// worktree, where `git worktree prune` forgets every one whose folder is
// absent at that moment, on a disk that is not connected for instance.

import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const MAX_LINKS = 40;
const attempt = (f) => {
  try {
    return f();
  } catch {
    return null;
  }
};
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Mirror of `settled`: where `path` leads, although its end may not exist. */
function settled(path) {
  let at = resolve(path);
  const rest = [];
  let links = 0;
  for (;;) {
    const known = attempt(() => realpathSync.native(at)) ?? (dirname(at) === at ? at : null);
    if (known !== null) return join(known, ...rest);
    const target = attempt(() => readlinkSync(at));
    if (target !== null) {
      if (++links > MAX_LINKS) return null;
      // As the system reads it: the folder of the link first, then its target.
      at = resolve(attempt(() => realpathSync.native(dirname(at))) ?? dirname(at), target);
      continue;
    }
    rest.unshift(basename(at));
    at = dirname(at);
  }
}

/** Whether nothing is there. Not being able to look is not an answer. */
function absent(path) {
  try {
    lstatSync(path);
    return false;
  } catch (e) {
    return e.code === "ENOENT" || e.code === "ENOTDIR";
  }
}

/** Mirror of `folder_of`: the folder of the worktree an entry is about. */
function folderOf(entry) {
  if (!attempt(() => lstatSync(entry).isDirectory())) return null;
  const text = attempt(() => readFileSync(join(entry, "gitdir"), "utf-8"));
  if (text === null) return null;
  const dotGit = resolve(entry, text.replace(/[\r\n]+$/, ""));
  return basename(dotGit) === ".git" ? settled(dirname(dotGit)) : null;
}

/** Mirror of `forget::forget`. */
export function devForgetWorktree(repo, worktree) {
  const folder = settled(worktree);
  if (folder === null) return;
  const root = join(git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "worktrees");
  const found = (attempt(() => readdirSync(root)) ?? []).map((name) => join(root, name)).filter((e) => folderOf(e) === folder);
  if (found.length === 0) return;
  if (found.length > 1) throw new Error(`registered twice: ${folder}`);
  if (!absent(join(found[0], "locked")) || !absent(join(folder, ".git"))) return;
  if (attempt(() => lstatSync(folder)) === null) git(repo, ["worktree", "remove", folder]);
  else rmSync(found[0], { recursive: true });
}
