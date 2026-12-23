import { describe, it, expect } from "vitest";
import type { GitStatus } from "../../utils/backend";
import {
  remoteChip,
  targetChip,
  pullOffer,
  pushOffered,
  pullRefusal,
  type FetchMeta,
} from "../branchFreshness";
import { updateRefusal } from "../integrationRefusal";

function status(over: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "task",
    remote: "origin/task",
    remoteBranchExists: true,
    ahead: 0,
    behind: 0,
    mainCommitCount: 1,
    pushRemote: null,
    aheadPush: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    ...over,
  };
}
const unpublished = () => status({ remote: null, remoteBranchExists: false });
const OK: FetchMeta = { lastOk: 1000, lastError: null, hasRemote: true };

describe("remoteChip", () => {
  it("is unknown/no-fetch-yet before any fetch", () => {
    expect(remoteChip(status(), { lastOk: null, lastError: null, hasRemote: true })).toEqual({
      kind: "unknown", reason: "no-fetch-yet", lastOk: null,
    });
  });
  it("is unknown/no-remote when there is no remote and the branch is published nowhere", () => {
    expect(remoteChip(unpublished(), { lastOk: null, lastError: null, hasRemote: false })).toEqual({
      kind: "unknown", reason: "no-remote", lastOk: null,
    });
    expect(remoteChip(unpublished(), { lastOk: 5, lastError: null, hasRemote: false }).kind).toBe("unknown");
  });
  it("is unknown/offline and unknown/failed after a failing first fetch", () => {
    expect(remoteChip(status(), { lastOk: null, lastError: "offline", hasRemote: true })).toEqual({
      kind: "unknown", reason: "offline", lastOk: null,
    });
    expect(remoteChip(status(), { lastOk: null, lastError: "failed", hasRemote: true })).toEqual({
      kind: "unknown", reason: "failed", lastOk: null,
    });
  });
  it("is unpublished after a fetch for a never-pushed branch", () => {
    expect(remoteChip(unpublished(), OK)).toEqual({ kind: "unpublished" });
  });
  it("could not be checked where the branch pushes to an address: not up to date, nor not pushed", () => {
    for (const s of [status(), status({ behind: 2 }), unpublished()]) {
      const to = { ...s, pushToAddress: true };
      expect(remoteChip(to, OK)).toEqual({ kind: "unknown", reason: "failed", lastOk: null });
      expect(pushOffered(to)).toBe(false);
    }
    // Pull is about the upstream, a remote of the repository.
    expect(pullOffer({ ...status({ behind: 2 }), pushToAddress: true })).toEqual({ kind: "ff" });
  });
  it("is up-to-date", () => {
    expect(remoteChip(status(), OK)).toEqual({ kind: "up-to-date", stale: false, lastOk: 1000 });
  });
  it("counts ahead and behind", () => {
    expect(remoteChip(status({ ahead: 2, behind: 3 }), OK)).toEqual({
      kind: "counts", ahead: 2, behind: 3, stale: false, lastOk: 1000,
    });
    expect(remoteChip(status({ behind: 1 }), OK)).toMatchObject({ kind: "counts", ahead: 0, behind: 1 });
  });
  it("is up-to-date for an untracked branch at 0/0", () => {
    const s = status({ remote: null, remoteBranchExists: true });
    expect(remoteChip(s, OK)).toEqual({ kind: "up-to-date", stale: false, lastOk: 1000 });
  });
  it("counts both sides when diverged", () => {
    expect(remoteChip(status({ ahead: 1, behind: 2 }), OK)).toMatchObject({ kind: "counts", ahead: 1, behind: 2 });
  });
  it("triangular counts use aheadPush with behind 0", () => {
    const s = status({ pushRemote: "fork", aheadPush: 2, ahead: 9, behind: 7 });
    expect(remoteChip(s, OK)).toEqual({ kind: "counts", ahead: 2, behind: 0, stale: false, lastOk: 1000 });
  });
  it("is stale, keeping the counts, when a later fetch failed", () => {
    const meta: FetchMeta = { lastOk: 1000, lastError: "offline", hasRemote: true };
    expect(remoteChip(status({ ahead: 1, behind: 2 }), meta)).toEqual({
      kind: "counts", ahead: 1, behind: 2, stale: true, lastOk: 1000,
    });
    expect(remoteChip(status(), meta)).toEqual({ kind: "up-to-date", stale: true, lastOk: 1000 });
  });
  it("is unknown for a null status", () => {
    expect(remoteChip(null, OK).kind).toBe("unknown");
  });
});

describe("targetChip", () => {
  it("is null for null or not behind", () => {
    expect(targetChip(null, "task")).toBeNull();
    expect(targetChip({ ref: "main", ahead: 1, behind: 0 }, "task")).toBeNull();
  });
  it("is null when the ref is the branch itself", () => {
    expect(targetChip({ ref: "task", ahead: 0, behind: 2 }, "task")).toBeNull();
    expect(targetChip({ ref: "origin/task", ahead: 0, behind: 2 }, "task")).toBeNull();
  });
  it("is null for any single-segment remote's copy of the branch", () => {
    expect(targetChip({ ref: "upstream/feat", ahead: 0, behind: 2 }, "feat")).toBeNull();
  });
  it("keeps a local branch that only looks like a remote copy, when the remotes are known", () => {
    const t = { ref: "foo/feat", ahead: 0, behind: 2 };
    expect(targetChip(t, "feat", ["origin", "upstream"])).toEqual({ ref: "foo/feat", behind: 2 });
    expect(targetChip(t, "feat", ["foo"])).toBeNull();
    expect(targetChip({ ref: "origin/feat", ahead: 0, behind: 2 }, "feat", ["origin"])).toBeNull();
    expect(targetChip({ ref: "team/eu/feat", ahead: 0, behind: 2 }, "feat", ["team/eu"])).toBeNull();
    expect(targetChip({ ref: "team/eu/feat", ahead: 0, behind: 2 }, "feat", ["origin"])).toEqual({ ref: "team/eu/feat", behind: 2 });
    expect(targetChip({ ref: "a/b/feat", ahead: 0, behind: 2 }, "feat")).toEqual({ ref: "a/b/feat", behind: 2 });
  });
  it("gives ref and behind otherwise", () => {
    expect(targetChip({ ref: "origin/main", ahead: 1, behind: 4 }, "task")).toEqual({ ref: "origin/main", behind: 4 });
    expect(targetChip({ ref: "main", ahead: 0, behind: 1 }, null)).toEqual({ ref: "main", behind: 1 });
  });
});

describe("pullOffer", () => {
  it("is null for no status, not behind, or unpublished", () => {
    expect(pullOffer(null)).toBeNull();
    expect(pullOffer(status())).toBeNull();
    expect(pullOffer(unpublished())).toBeNull();
  });
  it("is null for an untracked branch and for a triangular one", () => {
    expect(pullOffer(status({ remote: null, remoteBranchExists: true, behind: 2 }))).toBeNull();
    expect(pullOffer(status({ pushRemote: "fork", behind: 3 }))).toBeNull();
  });
  it("is ff when behind only, rebase when diverged", () => {
    expect(pullOffer(status({ behind: 2 }))).toEqual({ kind: "ff" });
    expect(pullOffer(status({ behind: 2, ahead: 1 }))).toEqual({ kind: "rebase" });
  });
});

describe("pushOffered", () => {
  it("is true for unpublished, untracked with behind 0, and ahead", () => {
    expect(pushOffered(unpublished())).toBe(true);
    expect(pushOffered(status({ remote: null, remoteBranchExists: true, ahead: 0, behind: 0 }))).toBe(true);
    expect(pushOffered(status({ ahead: 1 }))).toBe(true);
  });
  it("is false otherwise", () => {
    expect(pushOffered(null)).toBe(false);
    expect(pushOffered(status())).toBe(false);
    expect(pushOffered(status({ behind: 1 }))).toBe(false);
    expect(pushOffered(status({ ahead: 1, behind: 1 }))).toBe(false);
  });
});

describe("pullRefusal", () => {
  const base = { state: "clean" as const, detached: false, dirty: false, anyway: false };
  it("ff with an agent working is refused", () => {
    expect(pullRefusal({ ...base, offer: { kind: "ff" }, agent: "working" })).toEqual({ kind: "agent-working" });
  });
  it("ff with an unknown agent is allowed", () => {
    expect(pullRefusal({ ...base, offer: { kind: "ff" }, agent: "unknown" })).toBeNull();
  });
  it("ff on edited tracked files is refused as dirty, after an agent working", () => {
    expect(pullRefusal({ ...base, offer: { kind: "ff" }, agent: null, dirty: true })).toEqual({ kind: "dirty" });
    expect(pullRefusal({ ...base, offer: { kind: "ff" }, agent: "unknown", dirty: true })).toEqual({ kind: "dirty" });
    expect(pullRefusal({ ...base, offer: { kind: "ff" }, agent: "working", dirty: true })).toEqual({ kind: "agent-working" });
  });
  it("no offer refuses nothing", () => {
    expect(pullRefusal({ ...base, offer: null, agent: "working", dirty: true })).toBeNull();
  });
  it("rebase is exactly updateRefusal", () => {
    for (const agent of ["working", "unknown", null] as const) {
      for (const dirty of [false, true]) {
        const i = { ...base, agent, dirty };
        expect(pullRefusal({ ...i, offer: { kind: "rebase" } })).toEqual(updateRefusal(i));
      }
    }
  });
});

describe("no branch to compare (detached HEAD, operation in progress)", () => {
  const detached = (branch: string) => status({ branch, remote: null, remoteBranchExists: false });
  it("a detached HEAD is unknown/no-branch, never unpublished, in both spellings", () => {
    for (const b of ["HEAD", "(detached)"]) {
      expect(remoteChip(detached(b), OK)).toEqual({ kind: "unknown", reason: "no-branch", lastOk: 1000 });
      expect(pullOffer(detached(b))).toBeNull();
      expect(pushOffered(detached(b))).toBe(false);
    }
  });
  it("an operation in progress is unknown/no-branch even on a branch; clean or omitted is not", () => {
    const behind = status({ behind: 2 });
    for (const state of ["rebase", "rebase_interactive", "merge", "cherry_pick", "revert", "bisect"] as const) {
      expect(remoteChip(behind, OK, state)).toMatchObject({ kind: "unknown", reason: "no-branch" });
      expect(pullOffer(behind, state)).toBeNull();
      expect(pushOffered(status({ ahead: 1 }), state)).toBe(false);
    }
    expect(remoteChip(behind, OK, "clean")).toMatchObject({ kind: "counts", behind: 2 });
    expect(pullOffer(behind, "clean")).toEqual({ kind: "ff" });
    expect(pushOffered(status({ ahead: 1 }))).toBe(true);
  });
});
