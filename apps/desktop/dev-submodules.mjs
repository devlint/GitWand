/**
 * Dev-server mirror of `src-tauri/src/git/submodules.rs`: which folder below
 * the opened repository is a repository of its own, and what git says of each
 * submodule, by its exact path. The Rust side says why.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** What cannot be looked at may be there. */
function isAbsent(path) {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return err.code === "ENOENT" || err.code === "ENOTDIR";
  }
}

/** Mirrors `git_may_take`. */
function gitMayTake(dir) {
  const has = (name) => !isAbsent(join(dir, name));
  return has("HEAD") && (has("commondir") || (has("objects") && has("refs")));
}

/** Mirrors `read_link`; `null` when it leads nowhere. */
function readLink(dir, name, prefix) {
  const file = join(dir, name);
  try {
    if (!lstatSync(file).isFile()) return null;
    const text = readFileSync(file, "utf-8");
    if (!text.startsWith(prefix)) return null;
    const target = text.slice(prefix.length).replace(/[\r\n]+$/, "");
    if (!target) return null;
    const isAbsolute = target.startsWith("/") || /^[A-Za-z]:/.test(target);
    return realpathSync.native(isAbsolute ? target : dir + sep + target);
  } catch {
    return null;
  }
}

const commonDir = (gitDir) =>
  isAbsent(join(gitDir, "commondir")) ? gitDir : readLink(gitDir, "commondir", "");

/** Mirrors `dot_git`: `{ kind: "absent" | "folder" | "file" | "unusable", gitDir }`. */
function dotGit(dir) {
  const path = join(dir, ".git");
  let isFolder;
  try {
    isFolder = lstatSync(path).isDirectory();
  } catch {
    return { kind: isAbsent(path) ? "absent" : "unusable" };
  }
  if (isFolder) return gitMayTake(path) ? { kind: "folder", gitDir: path } : { kind: "absent" };
  const gitDir = readLink(dir, ".git", "gitdir: ");
  return gitDir !== null && gitMayTake(gitDir) ? { kind: "file", gitDir } : { kind: "unusable" };
}

/** Mirrors `git_takes_dot_git`. */
const gitTakesDotGit = (dir, GIT) =>
  spawnSync(GIT, ["--git-dir=.git", "rev-parse", "--git-dir"], { cwd: dir }).status === 0;

/** Mirrors `checkout_around`: `{ top, around }`. */
function checkoutAround(opened) {
  for (let d = opened; ; d = dirname(d)) {
    const own = dotGit(d);
    if (own.kind !== "absent") return { top: d, around: own.gitDir ? commonDir(own.gitDir) : null };
    if (dirname(d) === d) return { top: opened, around: null };
  }
}

/** Mirrors `locate`: `{ from, target, around }`. */
function locate(cwd, rel, { safeRepoPath }) {
  const opened = safeRepoPath(cwd, ".");
  const { top, around } = checkoutAround(opened);
  try {
    return { from: opened, target: safeRepoPath(cwd, rel), around };
  } catch (err) {
    if (top === opened) throw err;
    return { from: top, target: safeRepoPath(top, relative(top, opened) + sep + rel), around };
  }
}

/** Mirrors `judge`. */
function judge({ from, target, around }, GIT) {
  let dir = from;
  let found = "refused";
  for (const name of relative(from, target).split(sep).filter(Boolean)) {
    dir = join(dir, name);
    const looksLikeOne = gitMayTake(dir);
    if (looksLikeOne && dir !== target) return "refused";
    const own = dotGit(dir);
    if (looksLikeOne && (own.kind === "absent" || !gitTakesDotGit(dir, GIT))) return "refused";
    if (own.kind === "unusable") return "refused";
    if (own.kind === "absent") {
      found = "not-initialized";
      continue;
    }
    if (own.kind === "file" && !(around !== null && own.gitDir.startsWith(around + sep))) return "refused";
    around = commonDir(own.gitDir);
    found = "ok";
  }
  return found;
}

/** Mirrors `check_embedded_repo`: `"ok"`, `"not-initialized"` or `"refused"`. */
export const checkEmbeddedRepo = (cwd, rel, { safeRepoPath, GIT }) => judge(locate(cwd, rel, { safeRepoPath }), GIT);

/** Mirrors `submodule_dir`: `null` when it is not initialised, throws when it is refused. */
export function submoduleDir(cwd, rel, { safeRepoPath, GIT }) {
  const place = locate(cwd, rel, { safeRepoPath });
  const answer = judge(place, GIT);
  if (answer === "refused") {
    throw new Error(`submodule not opened: git would find another repository at ${rel}`);
  }
  return answer === "ok" ? place.target : null;
}

/** Mirrors `gitmodules_entries`: `[name, key, value]` of each `submodule.<name>.<key>`. */
export function gitmodulesEntries(cwd, GIT) {
  const r = spawnSync(GIT, ["config", "--file", ".gitmodules", "-z", "--list"], { cwd, encoding: "utf-8" });
  if (r.status !== 0) return [];
  return r.stdout.split("\0").flatMap((entry) => {
    const eol = entry.indexOf("\n");
    const key = entry.slice(0, eol);
    const dot = key.lastIndexOf(".");
    if (eol < 0 || !key.startsWith("submodule.") || dot < "submodule.".length) return [];
    return [[key.slice("submodule.".length, dot), key.slice(dot + 1), entry.slice(eol + 1)]];
  });
}

/** Mirrors `declared_submodule_paths`. */
export const declaredPaths = (entries) =>
  [...new Set(entries.filter(([, key, value]) => key === "path" && value).map(([, , value]) => value))];

/** Mirrors `by_path`. */
export function byPath(entries, wanted) {
  const values = new Map(entries.filter(([, key]) => key === wanted).map(([name, , value]) => [name, value]));
  return new Map(
    entries.filter(([name, key]) => key === "path" && values.has(name)).map(([name, , path]) => [path, values.get(name)]),
  );
}

/** Mirrors `submodule_states`: `{ path, sha, mark }` of each submodule. */
export function submoduleStates(cwd, GIT) {
  const run = (...args) =>
    spawnSync(GIT, args, { cwd, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "";
  const paths = new Set(
    run("ls-files", "--stage", "-z", "--", ":/")
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
  );
  let rest = run("submodule", "status");
  const states = [];
  for (const path of paths) {
    const space = rest.indexOf(" ", 1);
    if (space < 0 || !rest.startsWith(path, space + 1)) break;
    const after = rest.slice(space + 1 + path.length);
    if (!after.startsWith("\n") && !after.startsWith(" (")) break;
    states.push({ path, sha: rest.slice(1, space), mark: rest[0] });
    const eol = after.indexOf("\n");
    rest = eol < 0 ? "" : after.slice(eol + 1);
  }
  return states;
}
