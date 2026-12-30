import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchPublished, canPush, hasUnpushed, pushStanding, needsUpstream } from "../pushStanding";
import type { GitStatus } from "../../utils/backend";

const status = (o: Partial<GitStatus> = {}): GitStatus => ({
  branch: "feat",
  remote: "origin/feat",
  remoteBranchExists: true,
  ahead: 0,
  behind: 0,
  mainCommitCount: 0,
  pushRemote: null,
  aheadPush: 0,
  staged: [],
  unstaged: [],
  untracked: [],
  conflicted: [],
  ...o,
});

describe("pushStanding", () => {
  it("unchecked: it pushes to an address, whatever the counts say of another branch", () => {
    for (const over of [{}, { ahead: 2 }, { behind: 1 }, { remote: null }, { remote: null, remoteBranchExists: false }]) {
      const p = pushStanding(status({ ...over, pushToAddress: true }));
      expect(p).toEqual({ kind: "unchecked" });
      expect([needsUpstream(p), canPush(p), hasUnpushed(p)]).toEqual([false, false, false]);
    }
  });
  it("unpublished: no upstream, no remote branch", () => {
    const p = pushStanding(status({ remote: null, remoteBranchExists: false, ahead: 3 }));
    expect(p).toEqual({ kind: "unpublished" });
    expect(needsUpstream(p)).toBe(true);
  });
  it("untracked: a remote branch exists but no upstream; the counts against it are carried", () => {
    const p = pushStanding(status({ remote: null, remoteBranchExists: true }));
    expect(p).toEqual({ kind: "untracked", ahead: 0, behind: 0 });
    expect(needsUpstream(p)).toBe(true);
    expect(pushStanding(status({ remote: null, remoteBranchExists: true, ahead: 2, behind: 1 })))
      .toEqual({ kind: "untracked", ahead: 2, behind: 1 });
  });
  it("hasUnpushed: an untracked branch only with local commits the remote branch lacks", () => {
    expect(hasUnpushed({ kind: "untracked", ahead: 0, behind: 0 })).toBe(false);
    expect(hasUnpushed({ kind: "untracked", ahead: 0, behind: 3 })).toBe(false);
    expect(hasUnpushed({ kind: "untracked", ahead: 1, behind: 0 })).toBe(true);
    expect(hasUnpushed({ kind: "unpublished" })).toBe(true);
    expect(hasUnpushed({ kind: "ahead", ahead: 1 })).toBe(true);
    expect(hasUnpushed({ kind: "diverged", ahead: 1, behind: 1 })).toBe(true);
    expect(hasUnpushed({ kind: "up-to-date" })).toBe(false);
    expect(hasUnpushed({ kind: "behind", behind: 1 })).toBe(false);
  });
  it("ahead", () => {
    const p = pushStanding(status({ ahead: 2 }));
    expect(p).toEqual({ kind: "ahead", ahead: 2 });
    expect(needsUpstream(p)).toBe(false);
  });
  it("up-to-date", () => {
    expect(pushStanding(status())).toEqual({ kind: "up-to-date" });
  });
  it("behind", () => {
    expect(pushStanding(status({ behind: 4 }))).toEqual({ kind: "behind", behind: 4 });
  });
  it("diverged", () => {
    expect(pushStanding(status({ ahead: 1, behind: 2 }))).toEqual({ kind: "diverged", ahead: 1, behind: 2 });
  });
  it("pushRemote set uses aheadPush and ignores behind", () => {
    expect(pushStanding(status({ pushRemote: "fork", aheadPush: 3, ahead: 0, behind: 5 }))).toEqual({
      kind: "ahead",
      ahead: 3,
    });
    expect(pushStanding(status({ pushRemote: "fork", aheadPush: 0, ahead: 2, behind: 5 }))).toEqual({
      kind: "up-to-date",
    });
  });
  it("no upstream but a push remote (pushed there without one): measured against the push remote", () => {
    const ahead = pushStanding(status({ remote: null, remoteBranchExists: false, pushRemote: "fork/feat", aheadPush: 2 }));
    expect(ahead).toEqual({ kind: "ahead", ahead: 2 });
    // `git push` knows where to push (`@{push}` resolves): no upstream to set.
    expect(needsUpstream(ahead)).toBe(false);
    expect(pushStanding(status({ remote: null, remoteBranchExists: true, pushRemote: "fork/feat", aheadPush: 0, behind: 3 })))
      .toEqual({ kind: "up-to-date" });
  });
});

describe("branchPublished (real git)", () => {
  const ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t.test", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t.test",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const git = (cwd: string, ...a: string[]) =>
    execFileSync("git", a, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const exec = async (cwd: string, args: string[]) => {
    try {
      return { stdout: git(cwd, ...args) + "\n", stderr: "", exitCode: 0 };
    } catch (e) {
      return { stdout: "", stderr: String((e as { stderr?: string }).stderr ?? ""), exitCode: (e as { status?: number }).status ?? 1 };
    }
  };
  function repo(): string {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-published-")));
    dirs.push(d);
    git(d, "init", "-q", "-b", "feat");
    writeFileSync(join(d, "f"), "x\n");
    git(d, "add", "f");
    git(d, "commit", "-q", "-m", "x");
    return d;
  }
  const gone = status({ remote: null, remoteBranchExists: false, pushRemote: null });

  it("an upstream, a remote branch or a push remote in the status is published, without asking git", async () => {
    const calls: string[][] = [];
    const spy = async (c: string, a: string[]) => (calls.push(a), exec(c, a));
    expect(await branchPublished("/nowhere", status(), spy)).toBe(true);
    expect(await branchPublished("/nowhere", status({ remote: null, remoteBranchExists: true }), spy)).toBe(true);
    expect(await branchPublished("/nowhere", status({ remote: null, remoteBranchExists: false, pushRemote: "fork/feat" }), spy)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("an upstream still configured whose remote branch is gone (deleted after the PR closed) is published", { timeout: 30_000 }, async () => {
    const d = repo();
    git(d, "config", "branch.feat.remote", "origin");
    git(d, "config", "branch.feat.merge", "refs/heads/feat");
    expect(await branchPublished(d, gone, exec)).toBe(true);
  });

  it("no upstream configured and nothing on a remote: never pushed", { timeout: 30_000 }, async () => {
    expect(await branchPublished(repo(), gone, exec)).toBe(false);
  });

  it("git unreadable: unknown", async () => {
    const failing = async () => {
      throw new Error("spawn failed");
    };
    expect(await branchPublished("/x", gone, failing)).toBeNull();
  });
});
