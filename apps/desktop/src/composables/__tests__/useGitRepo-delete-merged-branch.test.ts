// @vitest-environment jsdom
/**
 * "Delete the branch, also from the remote" after a merge used to delete a
 * remote TAG of that name, and to hide the failure. Real repositories: a bare
 * remote and a clone; the backend wrappers run the commands of the backend.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../utils/backend");

import { useGitRepo } from "../useGitRepo";
import {
  getGitBranches, gitDeleteBranch, gitDeleteRemoteBranch, gitDeleteRemoteTag, gitRemoteInfo,
  type GitBranch,
} from "../../utils/backend";

let root: string;
let clone: string;

function git(cwd: string, ...args: string[]): string {
  const id = { NAME: "GitWand Test", EMAIL: "test@gitwand.test" };
  return execFileSync("git", args, {
    cwd, encoding: "utf-8", stdio: "pipe",
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: id.NAME, GIT_AUTHOR_EMAIL: id.EMAIL,
      GIT_COMMITTER_NAME: id.NAME, GIT_COMMITTER_EMAIL: id.EMAIL,
    },
  });
}

const refs = (repo: string) => git(join(root, repo), "for-each-ref", "--format=%(refname)").trim().split("\n");

function listBranches(): GitBranch[] {
  const rows = git(clone, "for-each-ref", "--format=%(refname)|%(refname:short)|%(upstream:short)", "refs/heads", "refs/remotes");
  return rows.trim().split("\n").map((l) => {
    const [ref, name, upstream] = l.split("|");
    return { name, isRemote: ref.startsWith("refs/remotes/"), upstream: upstream || null } as GitBranch;
  });
}

async function openedRepo() {
  const repo = useGitRepo();
  repo.folderPath.value = clone;
  await repo.loadBranches();
  return repo;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gw-merged-"));
  clone = join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", "fork.git");
  git(root, "init", "-q", "-b", "main", "clone");
  git(clone, "commit", "-q", "--allow-empty", "-m", "first");
  for (const r of ["origin", "fork"]) {
    git(clone, "remote", "add", r, join(root, `${r}.git`));
    git(clone, "push", "-q", r, "main");
    git(clone, "push", "-q", r, "main:refs/heads/feat");
    git(clone, "push", "-q", r, "main:refs/tags/feat");
  }
  vi.mocked(getGitBranches).mockImplementation(async () => listBranches());
  vi.mocked(gitRemoteInfo).mockResolvedValue({ name: "origin" } as Awaited<ReturnType<typeof gitRemoteInfo>>);
  vi.mocked(gitDeleteBranch).mockImplementation(async (cwd, name) => { git(cwd, "branch", "-d", name); });
  vi.mocked(gitDeleteRemoteBranch).mockImplementation(async (cwd, remote, name) => { git(cwd, "push", "-q", remote, "--delete", `refs/heads/${name}`); });
  vi.mocked(gitDeleteRemoteTag).mockImplementation(async (cwd, remote, name) => { git(cwd, "push", "-q", remote, "--delete", `refs/tags/${name}`); });
});
afterEach(() => { vi.clearAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("deleteMergedBranch", { timeout: 60_000 }, () => {
  it("deletes the branch on the remote, and keeps a tag of the same name", async () => {
    git(clone, "branch", "-q", "--track", "feat", "origin/feat");
    await (await openedRepo()).deleteMergedBranch("feat", true);
    expect(refs("origin.git")).toEqual(["refs/heads/main", "refs/tags/feat"]);
    expect(refs("clone")).not.toContain("refs/heads/feat");
    expect(refs("fork.git")).toContain("refs/heads/feat");
  });

  it("leaves the remote alone when it was not asked", async () => {
    git(clone, "branch", "-q", "--track", "feat", "origin/feat");
    await (await openedRepo()).deleteMergedBranch("feat", false);
    expect(refs("origin.git")).toContain("refs/heads/feat");
  });

  it("uses the remote the branch tracks", async () => {
    git(clone, "branch", "-q", "--track", "feat", "fork/feat");
    await (await openedRepo()).deleteMergedBranch("feat", true);
    expect(refs("fork.git")).not.toContain("refs/heads/feat");
    expect(refs("origin.git")).toContain("refs/heads/feat");
  });

  it("never deletes a branch of another name that this one tracks", async () => {
    git(clone, "branch", "-q", "--track", "feat", "origin/main");
    await (await openedRepo()).deleteMergedBranch("feat", true);
    expect(refs("origin.git")).toEqual(["refs/heads/feat", "refs/heads/main", "refs/tags/feat"]);
  });

  it("finds the remote copy of a branch with no upstream, and does nothing for one never pushed", async () => {
    git(clone, "branch", "-q", "--no-track", "feat");
    git(clone, "branch", "-q", "--no-track", "local-only");
    const repo = await openedRepo();
    await repo.deleteMergedBranch("feat", true);
    expect(refs("origin.git")).not.toContain("refs/heads/feat");
    await repo.deleteMergedBranch("local-only", true);
    expect(repo.error.value).toBeNull();
  });

  it("shows a refusal of the remote", async () => {
    git(clone, "branch", "-q", "--track", "feat", "origin/feat");
    git(join(root, "origin.git"), "config", "receive.denyDeletes", "true");
    const repo = await openedRepo();
    await repo.deleteMergedBranch("feat", true);
    expect(repo.error.value).toMatch(/delete remote branch/);
  });

  it("keeps the remote copy when the local branch is refused", async () => {
    git(clone, "switch", "-q", "--track", "-c", "feat", "origin/feat");
    await expect((await openedRepo()).deleteMergedBranch("feat", true)).rejects.toThrow();
    expect(refs("origin.git")).toContain("refs/heads/feat");
  });
});
