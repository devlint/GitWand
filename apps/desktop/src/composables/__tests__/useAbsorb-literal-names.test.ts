/**
 * A file's name is not a pattern: absorbing `[id].tsx` neither proposes nor
 * commits its neighbour `i.tsx`. Real git, in a temporary repository.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x",
};

vi.mock("../../utils/backend", () => ({
  gitExec: async (cwd: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd, env: ENV, encoding: "utf-8" });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status ?? -1 };
  },
  gitCommitFixup: async (cwd: string, target: string) =>
    void execFileSync("git", ["commit", `--fixup=${target}`], { cwd, env: ENV }),
}));
vi.mock("../useAIProvider", () => ({ useAIProvider: () => ({}) }));

import { useAbsorb } from "../useAbsorb";

let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8" }).trim();
const write = (text: string) => {
  for (const f of ["[id].tsx", "i.tsx"]) writeFileSync(join(cwd, f), text);
};

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "gw-absorb-"));
  git("init", "-q", "-b", "main");
  write("0\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  write("1\n");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe("useAbsorb with a name git reads as a pattern", () => {
  it("proposes and commits the chosen file alone", async () => {
    const { analyze, absorb } = useAbsorb();
    const found = await analyze(cwd, ["[id].tsx"]);
    expect(found.map((c) => c.filePath)).toEqual(["[id].tsx"]);
    await absorb(cwd, found[0]);
    expect(git("show", "--format=%s", "--name-only", "HEAD").split(/\n+/)).toEqual(["fixup! first", "[id].tsx"]);
    expect(git("diff", "--name-only")).toBe("i.tsx");
  });
});
