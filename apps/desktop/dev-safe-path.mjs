// Dev-server mirror of `safe_repo_path` (`src-tauri/src/git/cmd.rs`), in its
// own module for those that run without the dev-server.

import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, sep } from "node:path";

/**
 * Resolve `relPath` under `cwd`, ensuring the result stays inside the canonical
 * cwd. Mirrors the Rust `safe_repo_path` helper in `src-tauri/src/git/cmd.rs` so
 * dev-server and the Tauri backend enforce the same boundary.
 *
 * Throws if cwd is empty/non-absolute, relPath is empty, or the resolved path
 * escapes cwd (via `..` segments or symlink).
 */
export function safeRepoPath(cwd, relPath) {
  if (!cwd || !cwd.trim()) throw new Error("cwd must not be empty");
  if (!relPath || !relPath.trim()) throw new Error("path must not be empty");
  if (!isAbsolute(cwd)) throw new Error(`cwd must be absolute (got: ${cwd})`);

  let cwdCanonical;
  try {
    // `.native`, like every resolution below: the JS `realpathSync` keeps the
    // caller's spelling (letter case, NFC/NFD on macOS) while the native one
    // returns the on-disk name, and mixing the two made every path an escape.
    cwdCanonical = realpathSync.native(cwd);
  } catch (e) {
    throw new Error(`cwd does not resolve: ${e.message}`);
  }

  // Joined like Rust's `Path::join`: an absolute `relPath` replaces the root,
  // and nothing is folded lexically. `path.resolve`/`join` would fold
  // `linkdir/..` to the repo root, while the OS takes it to the parent of the
  // link's TARGET, so the path is only ever resolved on the filesystem, with
  // `realpathSync.native` (the JS `realpathSync` folds `..` first, too).
  const joined = isAbsolute(relPath)
    ? relPath
    : cwdCanonical.endsWith(sep) ? cwdCanonical + relPath : cwdCanonical + sep + relPath;

  // The path may not exist (a file about to be written, or one whose deletion
  // is being diffed, possibly with its whole directory). Canonicalize the
  // deepest ancestor that does exist and append the missing tail, which holds
  // no symlink since none of it exists; it may only be plain names, never `..`.
  // "Does not exist" means exactly that: a dangling, looping or unreadable
  // symlink is a refusal, not a missing directory to skip. The last component
  // alone may be a symlink that does not resolve (it is not followed here;
  // `/api/write-file` checks for it). Mirrors the Rust helper, messages included.
  let resolved;
  try {
    resolved = realpathSync.native(joined);
  } catch (err) {
    const unresolvable = () =>
      new Error(`path does not resolve: ${joined} (dangling, looping or unreadable component)`);
    let leafIsSymlink = false;
    try { leafIsSymlink = lstatSync(joined).isSymbolicLink(); } catch { /* not a symlink */ }
    // ENOTDIR: a component on the way is a regular file (a deleted `secret/x`
    // whose folder became a file `secret`); absent too, once the file is found
    // to be a regular file and not a symlink. Mirrors Rust.
    let belowAFile = isNotDir(joined, err);
    if (!isAbsent(joined, err) && !belowAFile && !leafIsSymlink) throw unresolvable();

    let ancestor = joined;
    let base;
    for (;;) {
      const up = dirname(ancestor);
      if (up === ancestor) throw new Error("path has no resolvable ancestor");
      ancestor = up;
      try {
        base = realpathSync.native(ancestor);
        break;
      } catch (e) {
        if (isNotDir(ancestor, e)) belowAFile = true;
        else if (!isAbsent(ancestor, e)) throw unresolvable();
      }
    }
    if (belowAFile) {
      let isFile = false;
      try { isFile = lstatSync(ancestor).isFile(); } catch { /* not a file */ }
      if (!isFile) throw unresolvable();
    }
    const segments = [];
    for (const seg of joined.slice(ancestor.length).split(sep)) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        throw new Error(`path does not resolve: ${joined} (\`..\` below a missing directory)`);
      }
      segments.push(seg);
    }
    resolved = segments.length
      ? (base.endsWith(sep) ? base : base + sep) + segments.join(sep)
      : base;
  }

  if (resolved !== cwdCanonical && !resolved.startsWith(cwdCanonical + sep)) {
    throw new Error(`path escapes cwd (resolved: ${resolved}, cwd: ${cwdCanonical})`);
  }
  return resolved;
}

/**
 * `true` when `p` failed to resolve only because nothing exists there: not a
 * dangling or looping symlink, not an unreadable directory. Mirrors Rust's
 * `is_absent` in `src-tauri/src/git/cmd.rs`.
 */
function isAbsent(p, err) {
  if (err?.code !== "ENOENT") return false;
  try {
    lstatSync(p);
    return false;
  } catch (e) {
    return e.code === "ENOENT";
  }
}

/**
 * `true` when `p` failed to resolve because a component on the way is not a
 * directory (ENOTDIR), as seen without following a final symlink. Mirrors
 * Rust's `is_not_dir`.
 */
function isNotDir(p, err) {
  if (err?.code !== "ENOTDIR") return false;
  try {
    lstatSync(p);
    return false;
  } catch (e) {
    return e.code === "ENOTDIR";
  }
}
