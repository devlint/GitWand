import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fsTree } from "../fsTree.mjs";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fstree-"));
  const put = (rel: string, text: string) => {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  put("src/components/A.vue", "<template/>");
  put("src/node_modules/dep/index.js", "x");
  put("src-tauri/src/lib.rs", "// lib");
  put("src-tauri/src/commands/x.rs", "// x");
  put("src-tauri/target/skip.rs", "no");
  put("other/skip.ts", "no");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("fsTree", () => {
  it("lists src and src-tauri/src as POSIX paths relative to the root, skipping node_modules", () => {
    expect(fsTree(root).files).toEqual([
      "src-tauri/src/commands/x.rs",
      "src-tauri/src/lib.rs",
      "src/components/A.vue",
    ]);
  });

  it("leaves out the files git ignores", () => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, ".gitignore"), ".impeccable/\n");
    mkdirSync(join(root, "src/components/.impeccable"), { recursive: true });
    writeFileSync(join(root, "src/components/.impeccable/hook.cache.json"), "{}");
    expect(fsTree(root).files).toEqual([
      "src-tauri/src/commands/x.rs",
      "src-tauri/src/lib.rs",
      "src/components/A.vue",
    ]);
  });

  it("keeps every file outside a git repository", () => {
    mkdirSync(join(root, "src/.impeccable"), { recursive: true });
    writeFileSync(join(root, "src/.impeccable/hook.cache.json"), "{}");
    expect(fsTree(root).files).toContain("src/.impeccable/hook.cache.json");
  });

  it("reads a listed file's content", () => {
    expect(fsTree(root).read("src/components/A.vue")).toBe("<template/>");
  });
});
