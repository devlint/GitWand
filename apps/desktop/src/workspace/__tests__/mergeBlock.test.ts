import { describe, it, expect } from "vitest";
import { mergeBlock, baseMismatch } from "../mergeBlock";
import type { PrStanding, MergeFacts } from "../usePrStanding";
import type { PushStanding } from "../pushStanding";
import type { TaskTarget } from "../../utils/backend-task-changes";

type Pr = Extract<PrStanding, { kind: "pr" }>;
const OID = "a".repeat(40);
const OTHER = "b".repeat(40);
const cleanMerge: MergeFacts = { headSha: OID, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true };
function pr(over: Partial<Pr> = {}): Pr {
  return {
    kind: "pr", number: 1, url: "u", base: "main", headOid: OID, state: "open",
    ci: { kind: "passing", passing: 2 }, merge: cleanMerge, ...over,
  };
}
const merge = (o: Partial<MergeFacts>): MergeFacts => ({ ...cleanMerge, ...o });
const PUSHED: PushStanding = { kind: "up-to-date" };
/** The task at the PR's head, pushed. */
const AT = { head: OID, push: PUSHED };

describe("mergeBlock", () => {
  it("is null when nothing blocks", () => expect(mergeBlock(pr(), AT)).toBeNull());
  it("unpushed when the push standing has local commits or no remote branch", () => {
    for (const push of [
      { kind: "ahead", ahead: 1 },
      { kind: "diverged", ahead: 1, behind: 2 },
      { kind: "unpublished" },
      { kind: "untracked", ahead: 1, behind: 0 },
    ] as PushStanding[]) {
      expect(mergeBlock(pr(), { head: OID, push })).toEqual({ kind: "unpushed" });
      // Without a target the head may be unknown: the push standing alone decides.
      expect(mergeBlock(pr(), { head: null, push })).toEqual({ kind: "unpushed" });
    }
  });
  it("pr-ahead when the head differs and nothing is unpushed (the PR has commits the task lacks)", () => {
    expect(mergeBlock(pr(), { head: OTHER, push: PUSHED })).toEqual({ kind: "pr-ahead" });
    expect(mergeBlock(pr(), { head: OTHER, push: { kind: "behind", behind: 1 } })).toEqual({ kind: "pr-ahead" });
  });
  it("a branch pushed without an upstream, at its remote branch, is not unpushed", () => {
    expect(mergeBlock(pr(), { head: OID, push: { kind: "untracked", ahead: 0, behind: 0 } })).toBeNull();
  });
  it("unpushed beats pr-ahead", () =>
    expect(mergeBlock(pr(), { head: OTHER, push: { kind: "ahead", ahead: 1 } })).toEqual({ kind: "unpushed" }));
  it("a null local head with nothing unpushed does not block", () =>
    expect(mergeBlock(pr(), { head: null, push: PUSHED })).toBeNull());
  it("pushed to an address: only the same head proves that the PR holds the work", () => {
    const push: PushStanding = { kind: "unchecked" };
    expect(mergeBlock(pr(), { head: OID, push })).toBeNull();
    for (const head of [OTHER, null]) expect(mergeBlock(pr(), { head, push })).toEqual({ kind: "unknown" });
  });
  it("the push standing not read yet: unknown", () =>
    expect(mergeBlock(pr(), { head: OID, push: null })).toEqual({ kind: "unknown" }));
  it("ci-failing", () => expect(mergeBlock(pr({ ci: { kind: "failing", failing: 1, passing: 0, failed: [] } }), AT)).toEqual({ kind: "ci-failing" }));
  it("ci-running", () => expect(mergeBlock(pr({ ci: { kind: "running", running: 1, passing: 0 } }), AT)).toEqual({ kind: "ci-running" }));
  it("ci none does not block", () => expect(mergeBlock(pr({ ci: { kind: "none" } }), AT)).toBeNull());
  it("ci null (not read, or its read failed with no answer before) is unknown: Merge waits for it", () =>
    expect(mergeBlock(pr({ ci: null }), AT)).toEqual({ kind: "unknown" }));
  it("conflicts from mergeable", () => expect(mergeBlock(pr({ merge: merge({ mergeable: "CONFLICTING" }) }), AT)).toEqual({ kind: "conflicts" }));
  it("conflicts from DIRTY", () => expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "DIRTY" }) }), AT)).toEqual({ kind: "conflicts" }));
  it("github-blocked", () => expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "BLOCKED" }) }), AT)).toEqual({ kind: "github-blocked" }));
  it("behind-base", () => expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "BEHIND" }) }), AT)).toEqual({ kind: "behind-base" }));
  it("no-permission", () => expect(mergeBlock(pr({ merge: merge({ canMerge: false }) }), AT)).toEqual({ kind: "no-permission" }));
  it("canMerge null does not block", () => expect(mergeBlock(pr({ merge: merge({ canMerge: null }) }), AT)).toBeNull());
  it("unknown when merge facts are not read", () => expect(mergeBlock(pr({ merge: null }), AT)).toEqual({ kind: "unknown" }));
  it("unknown when the merge facts were read for another head", () =>
    expect(mergeBlock(pr({ merge: merge({ headSha: OTHER }) }), AT)).toEqual({ kind: "unknown" }));
  it("only for an open PR", () => {
    for (const state of ["draft", "closed", "merged"] as const) {
      expect(mergeBlock(pr({ state, merge: null }), { head: OTHER, push: { kind: "ahead", ahead: 1 } })).toBeNull();
    }
  });
  it("unpushed beats ci-failing", () =>
    expect(mergeBlock(pr({ ci: { kind: "failing", failing: 1, passing: 0, failed: [] } }), { head: OTHER, push: { kind: "ahead", ahead: 1 } }))
      .toEqual({ kind: "unpushed" }));
  it("ci-failing beats conflicts", () =>
    expect(mergeBlock(pr({ ci: { kind: "failing", failing: 1, passing: 0, failed: [] }, merge: merge({ mergeable: "CONFLICTING" }) }), AT)).toEqual({ kind: "ci-failing" }));
  it("ci-running beats conflicts", () =>
    expect(mergeBlock(pr({ ci: { kind: "running", running: 1, passing: 0 }, merge: merge({ mergeable: "CONFLICTING" }) }), AT)).toEqual({ kind: "ci-running" }));
  it("conflicts beat github-blocked, which beats behind, which beats no-permission, which beats unknown", () => {
    expect(mergeBlock(pr({ merge: merge({ mergeable: "CONFLICTING", mergeStateStatus: "BLOCKED" }) }), AT)).toEqual({ kind: "conflicts" });
    expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "BLOCKED", canMerge: false }) }), AT)).toEqual({ kind: "github-blocked" });
    expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "BEHIND", canMerge: false }) }), AT)).toEqual({ kind: "behind-base" });
  });
  describe("GitHub's merge state seen through the merge facts (D1)", () => {
    it("UNSTABLE with no checks read is github-unstable: GitHub knows a check the checks read does not show (I1)", () =>
      expect(mergeBlock(pr({ ci: { kind: "none" }, merge: merge({ mergeStateStatus: "UNSTABLE" }) }), AT)).toEqual({ kind: "github-unstable" }));
    it("UNSTABLE with every read check passing is github-unstable", () =>
      expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "UNSTABLE" }) }), AT)).toEqual({ kind: "github-unstable" }));
    it("read case-insensitively (a REST mapper that did not upper-case it)", () =>
      expect(mergeBlock(pr({ ci: { kind: "none" }, merge: merge({ mergeStateStatus: "unstable" }) }), AT)).toEqual({ kind: "github-unstable" }));
    it("UNSTABLE with a check running is still ci-running", () =>
      expect(mergeBlock(pr({ ci: { kind: "running", running: 1, passing: 0 }, merge: merge({ mergeStateStatus: "UNSTABLE" }) }), AT)).toEqual({ kind: "ci-running" }));
    it("UNKNOWN (GitHub still computing) is unknown", () => {
      expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "UNKNOWN" }) }), AT)).toEqual({ kind: "unknown" });
      expect(mergeBlock(pr({ ci: { kind: "none" }, merge: merge({ mergeStateStatus: "unknown" }) }), AT)).toEqual({ kind: "unknown" });
    });
    it("UNSTABLE facts read for another head are unknown, not ci-running", () =>
      expect(mergeBlock(pr({ ci: { kind: "none" }, merge: merge({ headSha: OTHER, mergeStateStatus: "UNSTABLE" }) }), AT)).toEqual({ kind: "unknown" }));
    it("conflicts still beat UNKNOWN", () =>
      expect(mergeBlock(pr({ merge: merge({ mergeable: "CONFLICTING", mergeStateStatus: "UNKNOWN" }) }), AT)).toEqual({ kind: "conflicts" }));
    it("CLEAN with no checks does not block", () =>
      expect(mergeBlock(pr({ ci: { kind: "none" } }), AT)).toBeNull());
  });
  describe("checks starting (m6): no checks read just after the mode opened, readied or pushed", () => {
    it("none while checks are starting is checks-starting", () =>
      expect(mergeBlock(pr({ ci: { kind: "none" }, checksStarting: true }), AT)).toEqual({ kind: "checks-starting" }));
    it("it beats UNSTABLE and the merge facts not read", () => {
      expect(mergeBlock(pr({ ci: { kind: "none" }, checksStarting: true, merge: merge({ mergeStateStatus: "UNSTABLE" }) }), AT)).toEqual({ kind: "checks-starting" });
      expect(mergeBlock(pr({ ci: { kind: "none" }, checksStarting: true, merge: null }), AT)).toEqual({ kind: "checks-starting" });
    });
    it("checks read (passing) are not starting", () =>
      expect(mergeBlock(pr({ checksStarting: true }), AT)).toBeNull());
    it("unpushed still comes first", () =>
      expect(mergeBlock(pr({ ci: { kind: "none" }, checksStarting: true }), { head: OID, push: { kind: "ahead", ahead: 1 } })).toEqual({ kind: "unpushed" }));
  });
  describe("CI read failed (D2)", () => {
    it("ci null after a failed read is ci-unreadable, not unknown", () =>
      expect(mergeBlock(pr({ ci: null, ciUnreadable: true }), AT)).toEqual({ kind: "ci-unreadable" }));
    it("even with the merge facts not read", () =>
      expect(mergeBlock(pr({ ci: null, ciUnreadable: true, merge: null }), AT)).toEqual({ kind: "ci-unreadable" }));
    it("unpushed still comes first", () =>
      expect(mergeBlock(pr({ ci: null, ciUnreadable: true }), { head: OID, push: { kind: "ahead", ahead: 1 } })).toEqual({ kind: "unpushed" }));
  });
  it("a PR whose base is not the target still merges (the mismatch is only a warning)", () => {
    const target: TaskTarget = { ref: "feat/x", source: "stack-parent" };
    const p = pr({ base: "main" });
    expect(baseMismatch(p.base, target, "feat/x")).toBe(true);
    expect(mergeBlock(p, AT)).toBeNull();
  });
});

describe("baseMismatch", () => {
  const t = (ref: string, source: TaskTarget["source"]): TaskTarget => ({ ref, source });
  it("a null target never warns", () => expect(baseMismatch("main", null, null)).toBe(false));

  describe("the task's base known (prBaseOf): compared exactly", () => {
    it("origin/main's base main matches", () => expect(baseMismatch("main", t("origin/main", "default-branch"), "main")).toBe(false));
    it("origin/release/1.0 vs release/2.0 mismatches", () =>
      expect(baseMismatch("release/2.0", t("origin/release/1.0", "upstream"), "release/1.0")).toBe(true));
    it("origin/release/1.0 vs release/1.0 matches", () =>
      expect(baseMismatch("release/1.0", t("origin/release/1.0", "upstream"), "release/1.0")).toBe(false));
    it("a local feat/x is not read as remote feat (base x mismatches)", () =>
      expect(baseMismatch("x", t("feat/x", "created-from"), "feat/x")).toBe(true));
    it("different branches mismatch", () => expect(baseMismatch("develop", t("origin/main", "default-branch"), "main")).toBe(true));
  });

  describe("unknown base: the remote guessed from the first segment", () => {
    it("origin/main matches main", () => expect(baseMismatch("main", t("origin/main", "default-branch"), null)).toBe(false));
    it("a local branch matches itself", () => expect(baseMismatch("feat/x", t("feat/x", "stack-parent"), null)).toBe(false));
    it("a stack-parent target is compared by branch name", () => {
      expect(baseMismatch("feat/x", t("feat/x", "stack-parent"), null)).toBe(false);
      expect(baseMismatch("x", t("feat/x", "stack-parent"), null)).toBe(true);
    });
    it("feat/x vs main mismatches", () => expect(baseMismatch("main", t("feat/x", "created-from"), null)).toBe(true));
    it("upstream/release/1.0 matches release/1.0", () =>
      expect(baseMismatch("release/1.0", t("upstream/release/1.0", "upstream"), null)).toBe(false));
    it("origin/release/1.0 vs release/2.0 mismatches", () =>
      expect(baseMismatch("release/2.0", t("origin/release/1.0", "upstream"), null)).toBe(true));
  });
});
