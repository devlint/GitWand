/**
 * Real git: a tag or a branch that arrived with a fetch starts a `git log`
 * range, and `git log --output=<file>` writes a file. No such name may be
 * read as an option.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NAME = "--output=written";
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

vi.mock("../useAIProvider", () => ({
  useAIProvider: () => ({ isAvailable: { value: true }, rawPrompt: async () => "text" }),
}));
vi.mock("../../utils/backend", async (original) => ({
  ...(await original<typeof import("../../utils/backend")>()),
  gitExec: async (cwd: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf-8" });
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? 1 };
  },
  gitListTags: async () => [{ name: NAME }],
}));

import { useInteractiveRebase } from "../useInteractiveRebase";
import { usePrDescription } from "../usePrDescription";
import { usePrSummary } from "../usePrSummary";
import { useReleaseNotes } from "../useReleaseNotes";
import { useTagSuggestion } from "../useTagSuggestion";

let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf-8" });

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "gw-rev-names-"));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(cwd, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "first");
  git("update-ref", `refs/tags/${NAME}`, "HEAD");
  git("update-ref", `refs/heads/${NAME}`, "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "second");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const files = () => readdirSync(cwd).filter((f) => f !== ".git");

describe("a name that reads as an option of git log", () => {
  it.each([
    ["release notes from it", () => useReleaseNotes().generate(cwd, NAME, "HEAD")],
    ["release notes from an ordinary ref to it", () => useReleaseNotes().generate(cwd, "HEAD~1", NAME)],
    ["a tag suggestion after it", () => useTagSuggestion().suggest(cwd)],
    ["the summary of a PR onto it", () => usePrSummary().generate({ cwd, base: NAME, head: "main", files: [{ path: "a.txt", raw: "+x" }] })],
    ["the description of a PR onto it", () => usePrDescription().generate(cwd, "main", NAME)],
    ["the commits to rebase on it", () => useInteractiveRebase().listCommits(cwd, NAME)],
  ])("%s writes no file", async (_what, run) => {
    await run().catch(() => {});
    expect(files()).toEqual(["a.txt"]);
  });
});
