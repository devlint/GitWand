import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleToolCall } from "../tools/index.js";
import { handleResourceRead } from "../resources/index.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.test", "-c", "merge.conflictStyle=diff3", ...args], {
    cwd,
    stdio: "pipe",
  });

/** A merge stopped on two hunks: both sides added the same line, then both rewrote another one. */
function conflictedRepo(): string {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gitwand-mcp-explain-")));
  dirs.push(cwd);
  const lines = (first: string, last: string) => `${first}\n1\n2\n3\n4\n5\n6\n${last}\n`;
  const commit = (content: string, msg: string) => {
    writeFileSync(join(cwd, "f.txt"), content);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", msg);
  };
  git(cwd, "init", "-q", "-b", "main");
  commit(lines("a", "the base sentence"), "base");
  git(cwd, "checkout", "-q", "-b", "side");
  commit(lines("a  ", "theirs says something else entirely"), "theirs");
  git(cwd, "checkout", "-q", "main");
  commit(lines("a ", "ours went another way"), "ours");
  try {
    git(cwd, "merge", "side");
  } catch {
    /* conflicts, as wanted */
  }
  return cwd;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tool = async (cwd: string, name: string, args: Record<string, unknown> = {}): Promise<any> => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res: any = await handleToolCall(name, args, cwd);
  return JSON.parse(res.content[0].text);
};

describe("answers about the current conflicts", () => {
  it("gitwand://repo/conflicts counts the same auto-resolvable hunks as gitwand_status", async () => {
    const cwd = conflictedRepo();
    const status = (await tool(cwd, "gitwand_status")).conflicts[0];
    expect(status.totalConflicts).toBe(2);
    expect(status.autoResolvable).toBe(1);

    const res = await handleResourceRead("gitwand://repo/conflicts", cwd);
    const file = JSON.parse(res.contents[0].text).conflicts[0];
    expect(file.autoResolvable).toBe(status.autoResolvable);
    expect(file.remaining).toBe(status.remaining);
  });

  it("gitwand_explain_hunk says which hunk GitWand settles", async () => {
    const cwd = conflictedRepo();
    const { availableLines } = await tool(cwd, "gitwand_explain_hunk", { file: "f.txt", line: 9999 });
    expect(availableLines).toHaveLength(2);
    const [settled, open] = await Promise.all(
      availableLines.map((line: number) => tool(cwd, "gitwand_explain_hunk", { file: "f.txt", line })),
    );
    expect(settled.resolved).toBe(true);
    expect(open.resolved).toBe(false);
    for (const hunk of [settled, open]) expect(hunk.resolutionReason).not.toMatch(/explain-only/i);
  });
});
