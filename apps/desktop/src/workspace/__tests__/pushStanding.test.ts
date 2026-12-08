import { describe, it, expect } from "vitest";
import { pushStanding, needsUpstream } from "../pushStanding";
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
  it("unpublished: no upstream, no remote branch", () => {
    const p = pushStanding(status({ remote: null, remoteBranchExists: false, ahead: 3 }));
    expect(p).toEqual({ kind: "unpublished" });
    expect(needsUpstream(p)).toBe(true);
  });
  it("untracked: a remote branch exists but no upstream", () => {
    const p = pushStanding(status({ remote: null, remoteBranchExists: true }));
    expect(p).toEqual({ kind: "untracked" });
    expect(needsUpstream(p)).toBe(true);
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
