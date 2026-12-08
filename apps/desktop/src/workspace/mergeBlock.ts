// mergeBlock.ts — why a PR cannot be merged from the Integration mode (step 3). Pure.

import type { PrStanding } from "./usePrStanding";
import type { TaskTarget } from "../utils/backend-task-changes";

export type MergeBlock =
  | { kind: "unpushed" }
  | { kind: "ci-failing" }
  | { kind: "ci-running" }
  | { kind: "conflicts" }
  | { kind: "github-blocked" } // mergeStateStatus BLOCKED (required review, rules)
  | { kind: "behind-base" } // BEHIND
  | { kind: "no-permission" }
  | { kind: "unknown" }; // merge facts not read yet

/** First blocking reason for an open PR, or null. A null `ci` (not read) and `ci.kind === "none"` never block. */
export function mergeBlock(pr: Extract<PrStanding, { kind: "pr" }>, localHead: string | null): MergeBlock | null {
  if (pr.state !== "open") return null;
  if (localHead !== null && localHead !== pr.headOid) return { kind: "unpushed" };
  if (pr.ci?.kind === "failing") return { kind: "ci-failing" };
  if (pr.ci?.kind === "running") return { kind: "ci-running" };
  const m = pr.merge;
  if (m === null) return { kind: "unknown" };
  if (m.mergeable === "CONFLICTING" || m.mergeStateStatus === "DIRTY") return { kind: "conflicts" };
  if (m.mergeStateStatus === "BLOCKED") return { kind: "github-blocked" };
  if (m.mergeStateStatus === "BEHIND") return { kind: "behind-base" };
  if (m.canMerge === false) return { kind: "no-permission" };
  return null;
}

/**
 * True when the PR's base branch is not the task's target branch (a warning, never a block).
 * Names are compared, not refs: the remotes are unknown here, so for a target that may be
 * remote-tracking (anything but "stack-parent", always a local branch) a single leading
 * segment is taken as the remote and dropped ("origin/main" is "main", "upstream/release/1.0"
 * is "release/1.0"). A local "feat/x" target is also read as remote "feat" for a base "x":
 * the cost of not knowing the remotes. No target: nothing to compare, false.
 */
export function baseMismatch(prBase: string, target: TaskTarget | null): boolean {
  if (target === null) return false;
  if (target.ref === prBase) return false;
  if (target.source === "stack-parent") return true;
  const slash = target.ref.indexOf("/");
  return slash <= 0 || target.ref.slice(slash + 1) !== prBase;
}
