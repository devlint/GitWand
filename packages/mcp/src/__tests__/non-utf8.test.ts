/**
 * No tool rewrites a conflicted file that is not valid UTF-8: its invalid
 * bytes would come back as U+FFFD.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleToolCall } from "../tools/index.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function conflictedRepo(): string {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gitwand-mcp-latin1-")));
  dirs.push(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.test", "-c", "merge.conflictStyle=diff3", ...args], {
      cwd,
      stdio: "pipe",
    });
  const commit = (first: string, msg: string) => {
    writeFileSync(join(cwd, "f.txt"), Buffer.from(`${first}\n1\n2\n3\né\n`, "latin1"));
    git("add", "-A");
    git("commit", "-q", "-m", msg);
  };
  git("init", "-q", "-b", "main");
  commit("a", "base");
  git("checkout", "-q", "-b", "side");
  commit("a  ", "theirs");
  git("checkout", "-q", "main");
  commit("a ", "ours");
  try {
    git("merge", "side");
  } catch {
    /* conflict, as wanted */
  }
  return cwd;
}

describe("a conflicted file that is not UTF-8", () => {
  it.each([
    ["gitwand_resolve_conflicts", { dry_run: false }],
    ["gitwand_apply_resolution", { file: "f.txt", line: 1, content: "a" }],
    ["gitwand_resolve_hunk_llm", { file: "f.txt", line: 1, resolution: "a", dry_run: false }],
  ])("%s leaves it byte for byte and says why", async (name, args) => {
    const cwd = conflictedRepo();
    const before = readFileSync(join(cwd, "f.txt"));
    const res = await handleToolCall(name, args, cwd);
    expect(readFileSync(join(cwd, "f.txt")).equals(before)).toBe(true);
    expect(JSON.stringify(res)).toContain("UTF-8");
  });

  it("does not claim everything is resolved", async () => {
    const res = await handleToolCall("gitwand_resolve_conflicts", { dry_run: false }, conflictedRepo());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(JSON.parse((res as any).content[0].text).summary.allResolved).toBe(false);
  });
});
