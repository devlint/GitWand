/**
 * Reads the real desktop tree into the `Tree` shape `scan` consumes.
 *
 * Types: see `fsTree.d.mts`.
 *
 * @typedef {import("./fsTree.mjs").Tree} Tree
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOTS = ["src", "src-tauri/src"];

/**
 * @param {string} desktopRoot absolute path of apps/desktop
 * @returns {Tree} `files` are POSIX paths relative to `desktopRoot`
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
  files.sort();
  return {
    files,
    read: (path) => readFileSync(join(desktopRoot, path), "utf-8"),
  };
}
