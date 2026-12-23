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

/** Mirrors `check_embedded_repo`: `"ok"`, `"not-initialized"` or `"refused"`. */
export function checkEmbeddedRepo(cwd, rel, { safeRepoPath }) {
  let dir = safeRepoPath(cwd, ".");
  const target = safeRepoPath(cwd, rel);

  let around = null;
  for (let d = dir; ; d = dirname(d)) {
    const own = dotGit(d);
    if (own.kind !== "absent") {
      around = own.gitDir ? commonDir(own.gitDir) : null;
      break;
    }
    if (dirname(d) === d) break;
  }
  let found = "refused";
  for (const name of relative(dir, target).split(sep).filter(Boolean)) {
    dir = join(dir, name);
    if (gitMayTake(dir)) return "refused";
    const own = dotGit(dir);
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

/** Mirrors `submodule_dir`: `null` when it is not initialised, throws when it is refused. */
export function submoduleDir(cwd, rel, { safeRepoPath }) {
  const answer = checkEmbeddedRepo(cwd, rel, { safeRepoPath });
  if (answer === "refused") {
    throw new Error(`submodule not opened: git would find another repository at ${rel}`);
  }
  return answer === "ok" ? safeRepoPath(cwd, rel) : null;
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
    run("ls-files", "--stage", "-z")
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
