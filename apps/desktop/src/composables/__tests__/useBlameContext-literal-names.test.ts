/**
 * A file's name is not a pattern: explaining a line of `[id].tsx` sends the
 * model that file's change alone. Real git, in a temporary repository.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
const prompts: string[] = [];

vi.mock("../../utils/backend", () => ({
  gitExec: async (cwd: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd, env: ENV, encoding: "utf-8" });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status ?? -1 };
  },
}));
vi.mock("../useAIProvider", () => ({
  useAIProvider: () => ({
    isAvailable: { value: true },
    rawPrompt: async (_system: string, user: string) => {
      prompts.push(user);
      return "because";
    },
  }),
}));

import { useBlameContext } from "../useBlameContext";

let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8" }).trim();

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "gw-blame-"));
  git("init", "-q", "-b", "main");
  writeFileSync(join(cwd, "[id].tsx"), "mine\n");
  writeFileSync(join(cwd, "i.tsx"), "neighbour\n");
  git("add", "-A");
  git("commit", "-qm", "first");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

it("explains the change of the chosen file alone", async () => {
  await useBlameContext().explain(cwd, git("rev-parse", "HEAD"), "[id].tsx");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("+mine");
  expect(prompts[0]).not.toContain("neighbour");
});
