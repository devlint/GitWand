/** The merge's decisions on screen only, with a monorepo scope that hides some of the conflicts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectScope, ref, shallowRef, type EffectScope } from "vue";

const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "GitWand Test",
  GIT_AUTHOR_EMAIL: "test@gitwand.test",
  GIT_COMMITTER_NAME: "GitWand Test",
  GIT_COMMITTER_EMAIL: "test@gitwand.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
const unmerged = (cwd: string, scope = ".") =>
  git(cwd, "diff", "--name-only", "--diff-filter=U", "--", scope).split("\n").filter(Boolean);
const { conflictedFiles } = vi.hoisted(() => ({ conflictedFiles: vi.fn() }));
vi.mock("../../utils/backend", () => ({ getConflictedFiles: conflictedFiles }));

import { useMergeUnsaved } from "../useMergeUnsaved";

const A = "packages/a/f.txt";
const B = "packages/b/f.txt";
let repo = "";
let run: EffectScope;
const commit = (text: string) => {
  for (const f of [A, B]) writeFileSync(join(repo, f), text);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", text);
};
beforeEach(() => {
  conflictedFiles.mockReset().mockImplementation(async (cwd: string) => unmerged(cwd));
  run = effectScope();
  repo = realpathSync(mkdtempSync(join(tmpdir(), "gw-merge-scope-")));
  for (const p of ["a", "b"]) mkdirSync(join(repo, "packages", p), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  commit("base");
  git(repo, "checkout", "-q", "-b", "topic");
  commit("theirs");
  git(repo, "checkout", "-q", "main");
  commit("ours");
  expect(() => git(repo, "merge", "topic")).toThrow();
});
afterEach(() => {
  run.stop();
  rmSync(repo, { recursive: true, force: true });
});

function setup() {
  const scope = ref<string | null>(null);
  const status = shallowRef<{ conflicted: string[] } | null>({ conflicted: unmerged(repo) });
  const unsaved = ref<string[]>([]);
  const lost = run.run(() => useMergeUnsaved({ cwd: ref(repo), mergeCwd: ref(repo), scope, status, unsaved }))!;
  const read = () => void (status.value = { conflicted: unmerged(repo, scope.value ?? ".") });
  return { scope, status, unsaved, lost, read };
}

describe("useMergeUnsaved", () => {
  it("a decision in packages/a still counts once the scope is packages/b, until git has it settled", { timeout: 60_000 }, async () => {
    const m = setup();
    expect(m.lost.value).toBe(false);
    m.unsaved.value = [A];
    expect(m.lost.value).toBe(true);

    m.scope.value = "packages/b";
    m.read();
    expect(m.status.value!.conflicted).toEqual([B]);
    expect(m.lost.value).toBe(true);
    await vi.waitFor(() => expect(conflictedFiles).toHaveBeenCalled());
    await Promise.resolve();
    expect(m.lost.value).toBe(true);

    git(repo, "add", A);
    m.read();
    await vi.waitFor(() => expect(m.lost.value).toBe(false));
  });

  it("git that does not answer: the decision counts; no scope, or nothing hidden: git is not asked", async () => {
    const m = setup();
    m.unsaved.value = [B];
    m.read();
    m.scope.value = "packages/b";
    m.read();
    await new Promise((r) => setTimeout(r));
    expect(conflictedFiles).not.toHaveBeenCalled();
    conflictedFiles.mockRejectedValue(new Error("locked"));
    m.scope.value = "packages/a";
    m.read();
    await vi.waitFor(() => expect(conflictedFiles).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r));
    expect(m.lost.value).toBe(true);
  });
});
