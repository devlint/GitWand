/**
 * Reads the real desktop tree into the `Tree` shape `scan` consumes.
 *
 * Types: see `fsTree.d.mts`.
 *
 * @typedef {import("./fsTree.mjs").Tree} Tree
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOTS = ["src", "src-tauri/src"];

/**
 * The paths git ignores among `files` (a tool's cache, say, such as
 * `.impeccable/hook.cache.json`): not source, so not mapped. Outside a git
 * repository, or without git, nothing is ignored.
 *
 * @param {string} desktopRoot
 * @param {string[]} files
 * @returns {Set<string>}
 */
function ignoredByGit(desktopRoot, files) {
  if (files.length === 0) return new Set();
  const r = spawnSync("git", ["check-ignore", "--stdin"], {
    cwd: desktopRoot,
    input: files.join("\n"),
    encoding: "utf-8",
  });
  // 0: some are ignored, 1: none are, anything else: not a repository or no git.
  if (r.status !== 0) return new Set();
  return new Set(r.stdout.split("\n").filter(Boolean));
}

/**
 * @param {string} desktopRoot absolute path of apps/desktop
 * @returns {Tree} `files` are POSIX paths relative to `desktopRoot`, minus
 *   those git ignores
 */
export function fsTree(desktopRoot) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} rel */
  const walk = (rel) => {
    for (const entry of readdirSync(join(desktopRoot, rel), { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) files.push(child);
    }
  };
  for (const root of ROOTS) walk(root);
  const ignored = ignoredByGit(desktopRoot, files);
  const kept = files.filter((f) => !ignored.has(f)).sort();
  return {
    files: kept,
    read: (path) => readFileSync(join(desktopRoot, path), "utf-8"),
  };
}
