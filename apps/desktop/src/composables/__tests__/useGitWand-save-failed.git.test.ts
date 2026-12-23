/**
 * A resolution whose save failed, on a real repository with a file that really
 * cannot be written: `git add` would clear the conflict with git's markers still
 * on disk, so it must not be staged, and nothing may continue the merge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TIMEOUT = 60_000;
const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "GitWand Test",
  GIT_AUTHOR_EMAIL: "test@gitwand.test",
  GIT_COMMITTER_NAME: "GitWand Test",
  GIT_COMMITTER_EMAIL: "test@gitwand.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_EDITOR: "true",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const unmerged = (cwd: string) => git(cwd, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);

vi.mock("../useSnapshots", () => ({ useSnapshots: () => ({ capture: async () => null }) }));
vi.mock("../useFolderHistory", () => ({ useFolderHistory: () => ({ addToHistory: vi.fn() }) }));
vi.mock("@/utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/backend")>()),
  getConflictedFiles: async (cwd: string) => unmerged(cwd),
  getTreeConflicts: async () => [],
  readGitwandrc: async () => "",
  readFile: async (cwd: string, p: string) => readFileSync(join(cwd, p), "utf-8"),
  writeFile: async (cwd: string, p: string, content: string) => writeFileSync(join(cwd, p), content),
  reconstructConflict: async () => {
    throw new Error("not used");
  },
}));

import { useApplyFromPreview, type ApplyDeps } from "../useApplyFromPreview";
import { useGitWand } from "../useGitWand";
import { stageSaved } from "../../utils/stageSaved";

let repo = "";
const commit = (content: string, msg: string) => {
  for (const f of ["locked.ts", "open.ts"]) writeFileSync(join(repo, f), content);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", msg);
};
const merge = () => {
  try {
    git(repo, "merge", "topic");
  } catch {
    /* exits non-zero on conflict */
  }
};
const onDisk = (f: string) => readFileSync(join(repo, f), "utf-8");
const stage = async (paths: string[]) => void git(repo, "add", "--", ...paths);

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "gw-save-failed-")));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "merge.conflictstyle", "diff3");
  commit("const a = 1;\n", "base");
  git(repo, "checkout", "-q", "-b", "topic");
  commit("const   a = 1;\n", "theirs");
  git(repo, "checkout", "-q", "main");
  commit("const a  = 1;\n", "ours");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("a resolution whose save failed", () => {
  it("one file: not staged, still in conflict, and kept on screen; staged once it can be written", { timeout: TIMEOUT }, async () => {
    merge();
    const gw = useGitWand();
    await gw.openPath(repo);
    await gw.resolveHunkManual("locked.ts", 0, "theirs");
    chmodSync(join(repo, "locked.ts"), 0o444);

    const failed = await stageSaved(["locked.ts"], () => gw.saveFile("locked.ts"), stage);

    expect(failed).toEqual([{ path: "locked.ts", message: expect.stringMatching(/EACCES|EPERM/) }]);
    expect(unmerged(repo)).toEqual(["locked.ts", "open.ts"]);
    expect(onDisk("locked.ts")).toContain("<<<<<<<");
    expect(gw.files.value.find((f) => f.path === "locked.ts")!.content).toBe("const   a = 1;\n");

    chmodSync(join(repo, "locked.ts"), 0o644);
    expect(await stageSaved(["locked.ts"], () => gw.saveFile("locked.ts"), stage)).toEqual([]);
    expect(unmerged(repo)).toEqual(["open.ts"]);
    expect(onDisk("locked.ts")).toBe("const   a = 1;\n");
  });

  it("all files: those written are staged, the other is not", { timeout: TIMEOUT }, async () => {
    merge();
    const gw = useGitWand();
    await gw.openPath(repo);
    await gw.resolveAll();
    chmodSync(join(repo, "locked.ts"), 0o444);

    const failed = await stageSaved(["locked.ts", "open.ts"], () => gw.saveAllFiles(), stage);

    expect(failed.map((f) => f.path)).toEqual(["locked.ts"]);
    expect(unmerged(repo)).toEqual(["locked.ts"]);
    expect(onDisk("open.ts")).not.toContain("<<<<<<<");
  });

  it("applying from the preview stops there, says why, and does not finish the merge", { timeout: TIMEOUT }, async () => {
    const gw = useGitWand();
    let conflicted: string[] = [];
    const finalize = vi.fn(async () => {});
    const deps: ApplyDeps = {
      cwd: () => repo,
      repoState: async () => ({ state: "clean" }),
      snapshot: async () => null,
      runMerge: async () => {
        merge();
        chmodSync(join(repo, "locked.ts"), 0o444);
      },
      runCherryPick: async () => {},
      runRebaseOnto: async () => ({ conflict: false }),
      refresh: async () => {
        conflicted = unmerged(repo);
      },
      conflictedPaths: () => conflicted,
      openConflicts: (cwd) => gw.openPath(cwd),
      resolveAll: (o) => gw.resolveAll(o),
      saveAll: () => gw.saveAllFiles(),
      stage,
      files: () => gw.files.value as never,
      finalize,
      applyPredicateFor: () => undefined,
    };

    const out = await useApplyFromPreview(deps).apply("merge", "topic", 2);

    expect(unmerged(repo)).toEqual(["locked.ts"]);
    expect(finalize).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      stoppedReason: "resolve-failed",
      finalized: false,
      appliedHunks: 1,
      filesResolved: ["open.ts"],
      residualFiles: ["locked.ts"],
      residualHunks: 1,
      estimateDrifted: false,
    });
    expect(out.operationError).toMatch(/locked\.ts.*(EACCES|EPERM)/);
  });
});

describe("App.vue", () => {
  it("saves and stages a resolution only through useConflictSave and rebaseAutoResolve", () => {
    const app = readFileSync(join(__dirname, "../../App.vue"), "utf-8");
    // Given to them (and to Apply from the preview), never called here.
    expect(app.match(/(?<!saveAll: \(\) => )\bsave(File|AllFiles)\(/g)).toBeNull();
    expect(app.match(/totalConflicts/g)).toBeNull();
    expect(app.match(/saveIfSettled: checkAndSaveIfResolved, saveAll: saveConflicts \} = useConflictSave\(/g)).toHaveLength(1);
    expect(app.match(/await rebaseAutoResolve\(/g)).toHaveLength(1);
    expect(app.match(/void saveConflicts\(\)/g)).toHaveLength(1);
  });
});
