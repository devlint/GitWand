import { describe, it, expect } from "vitest";
import { isOwnTarget, mergePlanFor } from "../integrationTarget";
import type { TaskTarget } from "../../utils/backend-task-changes";

const facts = (localBranch: boolean, upstream: string | null, remote: string | null) => ({
  localBranch,
  upstream,
  remote,
});

describe("mergePlanFor", () => {
  const cases: Array<[string, TaskTarget, ReturnType<typeof facts>, { ref: string; fetchRemote: string | null }]> = [
    [
      "a local default branch merges its upstream and fetches that remote",
      { ref: "master", source: "default-branch" },
      facts(true, "origin/master", "origin"),
      { ref: "origin/master", fetchRemote: "origin" },
    ],
    [
      "a remote-tracking target merges itself and fetches its remote",
      { ref: "origin/master", source: "default-branch" },
      facts(false, null, "origin"),
      { ref: "origin/master", fetchRemote: "origin" },
    ],
    [
      "a stack parent that is local merges itself without a fetch",
      { ref: "feat-a", source: "stack-parent" },
      facts(true, "origin/feat-a", "origin"),
      { ref: "feat-a", fetchRemote: null },
    ],
    [
      "a stack parent that is only remote fetches its remote",
      { ref: "origin/feat-a", source: "stack-parent" },
      facts(false, null, "origin"),
      { ref: "origin/feat-a", fetchRemote: "origin" },
    ],
    [
      "a local branch with no upstream merges itself",
      { ref: "develop", source: "created-from" },
      facts(true, null, null),
      { ref: "develop", fetchRemote: null },
    ],
    [
      "a local upstream (.) has no remote to fetch",
      { ref: "develop", source: "created-from" },
      facts(true, "main", null),
      { ref: "main", fetchRemote: null },
    ],
    [
      "a tag or an id merges itself without a fetch",
      { ref: "v1.0", source: "created-from" },
      facts(false, null, null),
      { ref: "v1.0", fetchRemote: null },
    ],
  ];
  for (const [name, target, f, expected] of cases) {
    it(name, () => expect(mergePlanFor(target, f)).toEqual(expected));
  }
});

describe("isOwnTarget", () => {
  const plan = { ref: "origin/master", fetchRemote: "origin" };
  it("is true when the target source is upstream", () => {
    expect(isOwnTarget({ ref: "origin/fix", source: "upstream" }, { branch: "fix", upstream: "origin/fix" }, plan)).toBe(true);
  });
  it("is true on the upstream source alone", () => {
    expect(
      isOwnTarget({ ref: "origin/other", source: "upstream" }, { branch: "fix", upstream: "origin/fix" }, { ref: "origin/other", fetchRemote: "origin" }),
    ).toBe(true);
  });
  it("is true when the target is the task's branch", () => {
    expect(isOwnTarget({ ref: "fix", source: "created-from" }, { branch: "fix", upstream: null }, plan)).toBe(true);
  });
  it("is true when the ref merged is the task's own upstream", () => {
    expect(
      isOwnTarget({ ref: "fix", source: "created-from" }, { branch: "other", upstream: "origin/fix" }, { ref: "origin/fix", fetchRemote: "origin" }),
    ).toBe(true);
  });
  it("is false for a task on its own upstream merging another target", () => {
    expect(isOwnTarget({ ref: "master", source: "default-branch" }, { branch: "fix", upstream: "origin/fix" }, plan)).toBe(false);
  });
  it("is false when the task has no upstream and another target", () => {
    expect(isOwnTarget({ ref: "master", source: "default-branch" }, { branch: "fix", upstream: null }, plan)).toBe(false);
  });
});
