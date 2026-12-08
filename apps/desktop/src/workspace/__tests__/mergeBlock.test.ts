import { describe, it, expect } from "vitest";
import { mergeBlock, baseMismatch } from "../mergeBlock";
import type { PrStanding, MergeFacts } from "../usePrStanding";
import type { TaskTarget } from "../../utils/backend-task-changes";

type Pr = Extract<PrStanding, { kind: "pr" }>;
const OID = "a".repeat(40);
const cleanMerge: MergeFacts = { headSha: OID, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true };
function pr(over: Partial<Pr> = {}): Pr {
  return {
    kind: "pr", number: 1, url: "u", base: "main", headOid: OID, state: "open",
    ci: { kind: "passing", passing: 2 }, merge: cleanMerge, ...over,
  };
}
const merge = (o: Partial<MergeFacts>): MergeFacts => ({ ...cleanMerge, ...o });

describe("mergeBlock", () => {
  it("is null when nothing blocks", () => expect(mergeBlock(pr(), OID)).toBeNull());
  it("unpushed when the local head differs", () => expect(mergeBlock(pr(), "b".repeat(40))).toEqual({ kind: "unpushed" }));
  it("a null local head does not count as unpushed", () => expect(mergeBlock(pr(), null)).toBeNull());
  it("ci-failing", () => expect(mergeBlock(pr({ ci: { kind: "failing", failing: 1, passing: 0 } }), OID)).toEqual({ kind: "ci-failing" }));
  it("ci-running", () => expect(mergeBlock(pr({ ci: { kind: "running", running: 1, passing: 0 } }), OID)).toEqual({ kind: "ci-running" }));
  it("ci none does not block", () => expect(mergeBlock(pr({ ci: { kind: "none" } }), OID)).toBeNull());
  it("ci null (not read) does not block", () => expect(mergeBlock(pr({ ci: null }), OID)).toBeNull());
  it("conflicts from mergeable", () => expect(mergeBlock(pr({ merge: merge({ mergeable: "CONFLICTING" }) }), OID)).toEqual({ kind: "conflicts" }));
  it("conflicts from DIRTY", () => expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "DIRTY" }) }), OID)).toEqual({ kind: "conflicts" }));
  it("github-blocked", () => expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "BLOCKED" }) }), OID)).toEqual({ kind: "github-blocked" }));
  it("behind-base", () => expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "BEHIND" }) }), OID)).toEqual({ kind: "behind-base" }));
  it("no-permission", () => expect(mergeBlock(pr({ merge: merge({ canMerge: false }) }), OID)).toEqual({ kind: "no-permission" }));
  it("canMerge null does not block", () => expect(mergeBlock(pr({ merge: merge({ canMerge: null }) }), OID)).toBeNull());
  it("unknown when merge facts are not read", () => expect(mergeBlock(pr({ merge: null }), OID)).toEqual({ kind: "unknown" }));
  it("only for an open PR", () => {
    for (const state of ["draft", "closed", "merged"] as const) expect(mergeBlock(pr({ state, merge: null }), "b".repeat(40))).toBeNull();
  });
  it("unpushed beats ci-failing", () =>
    expect(mergeBlock(pr({ ci: { kind: "failing", failing: 1, passing: 0 } }), "b".repeat(40))).toEqual({ kind: "unpushed" }));
  it("ci-failing beats ci-running is moot; failing beats conflicts", () =>
    expect(mergeBlock(pr({ ci: { kind: "failing", failing: 1, passing: 0 }, merge: merge({ mergeable: "CONFLICTING" }) }), OID)).toEqual({ kind: "ci-failing" }));
  it("conflicts beat github-blocked, which beats behind, which beats no-permission, which beats unknown", () => {
    expect(mergeBlock(pr({ merge: merge({ mergeable: "CONFLICTING", mergeStateStatus: "BLOCKED" }) }), OID)).toEqual({ kind: "conflicts" });
    expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "BLOCKED", canMerge: false }) }), OID)).toEqual({ kind: "github-blocked" });
    expect(mergeBlock(pr({ merge: merge({ mergeStateStatus: "BEHIND", canMerge: false }) }), OID)).toEqual({ kind: "behind-base" });
  });
  it("base mismatch warns but does not block", () => {
    const target: TaskTarget = { ref: "feat/x", source: "stack-parent" };
    expect(baseMismatch("main", target)).toBe(true);
    expect(mergeBlock(pr({ base: "main" }), OID)).toBeNull();
  });
});

describe("baseMismatch", () => {
  const t = (ref: string, source: TaskTarget["source"]): TaskTarget => ({ ref, source });
  it("origin/main matches main", () => expect(baseMismatch("main", t("origin/main", "default-branch"))).toBe(false));
  it("a local branch matches itself", () => expect(baseMismatch("feat/x", t("feat/x", "stack-parent"))).toBe(false));
  it("a stack-parent target is compared by branch name", () => {
    expect(baseMismatch("feat/x", t("feat/x", "stack-parent"))).toBe(false);
    expect(baseMismatch("x", t("feat/x", "stack-parent"))).toBe(true);
  });
  it("feat/x vs main mismatches", () => expect(baseMismatch("main", t("feat/x", "created-from"))).toBe(true));
  it("upstream/release/1.0 matches release/1.0", () => expect(baseMismatch("release/1.0", t("upstream/release/1.0", "upstream"))).toBe(false));
  it("a null target never warns", () => expect(baseMismatch("main", null)).toBe(false));
  it("different branches mismatch", () => expect(baseMismatch("develop", t("origin/main", "default-branch"))).toBe(true));
});
