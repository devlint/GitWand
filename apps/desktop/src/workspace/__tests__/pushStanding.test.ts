import { describe, it, expect } from "vitest";
import { pushStanding, needsUpstream } from "../pushStanding";
import { pushRefusal, mergeRefusal } from "../integrationRefusal";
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
});

const base = { state: "clean" as const, detached: false, agent: null, anyway: false };

describe("pushRefusal / mergeRefusal", () => {
  it("clean allows both", () => {
    expect(pushRefusal(base)).toBeNull();
    expect(mergeRefusal(base)).toBeNull();
  });
  it("dirty does not refuse a push (no dirty input)", () => {
    expect(pushRefusal({ ...base })).toBeNull();
  });
  it("agent working refuses push and merge", () => {
    expect(pushRefusal({ ...base, agent: "working" })).toEqual({ kind: "agent-working" });
    expect(mergeRefusal({ ...base, agent: "working" })).toEqual({ kind: "agent-working" });
  });
  it("unknown refuses unless anyway", () => {
    expect(pushRefusal({ ...base, agent: "unknown" })).toEqual({ kind: "agent-unknown" });
    expect(mergeRefusal({ ...base, agent: "unknown" })).toEqual({ kind: "agent-unknown" });
    expect(pushRefusal({ ...base, agent: "unknown", anyway: true })).toBeNull();
    expect(mergeRefusal({ ...base, agent: "unknown", anyway: true })).toBeNull();
  });
  it("rebase in progress refuses", () => {
    expect(pushRefusal({ ...base, state: "rebase" })).toEqual({ kind: "operation", op: "rebase" });
    expect(mergeRefusal({ ...base, state: "rebase" })).toEqual({ kind: "operation", op: "rebase" });
  });
  it("detached refuses", () => {
    expect(pushRefusal({ ...base, detached: true })).toEqual({ kind: "detached" });
  });
});
