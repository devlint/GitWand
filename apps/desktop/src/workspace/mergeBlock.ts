// mergeBlock.ts — why a PR cannot be merged from the Integration mode (step 3). Pure.

import type { PrStanding } from "./usePrStanding";
import { hasUnpushed, type PushStanding } from "./pushStanding";
import type { TaskTarget } from "../utils/backend-task-changes";

export type MergeBlock =
  | { kind: "unpushed" }
  | { kind: "pr-ahead" } // the PR's head has commits the task lacks
  | { kind: "ci-failing" }
  | { kind: "ci-running" }
  | { kind: "conflicts" }
  | { kind: "github-blocked" } // mergeStateStatus BLOCKED (required review, rules)
  | { kind: "behind-base" } // BEHIND
  | { kind: "no-permission" }
  | { kind: "unknown" }; // CI, merge facts or the push standing not read yet, or read for another head

/**
 * First blocking reason for an open PR, or null. `local.head` is the task's HEAD (null when
 * unknown: unborn, detached, unreadable); `local.push` its push standing (null: not read).
 * The PR holds exactly the task's work only when nothing is unpushed and the heads agree:
 * unpushed commits block as `unpushed` whatever the head, a different head with nothing
 * unpushed is the PR having commits the task lacks (`pr-ahead`). CI not read yet (or its
 * read failed with no answer before: `ci === null`) is `unknown`, never acted on (R15);
 * `ci.kind === "none"` (no checks) does not block. Merge facts read for another head than
 * the PR's are not facts about this head (`unknown`).
 */
export function mergeBlock(
  pr: Extract<PrStanding, { kind: "pr" }>,
  local: { head: string | null; push: PushStanding | null },
): MergeBlock | null {
  if (pr.state !== "open") return null;
  if (local.push === null) return { kind: "unknown" };
  if (hasUnpushed(local.push)) return { kind: "unpushed" };
  if (local.head !== null && local.head !== pr.headOid) return { kind: "pr-ahead" };
  if (pr.ci?.kind === "failing") return { kind: "ci-failing" };
  if (pr.ci?.kind === "running") return { kind: "ci-running" };
  const m = pr.merge;
  if (pr.ci === null || m === null || (m.headSha && m.headSha !== pr.headOid)) return { kind: "unknown" };
  if (m.mergeable === "CONFLICTING" || m.mergeStateStatus === "DIRTY") return { kind: "conflicts" };
  if (m.mergeStateStatus === "BLOCKED") return { kind: "github-blocked" };
  if (m.mergeStateStatus === "BEHIND") return { kind: "behind-base" };
  if (m.canMerge === false) return { kind: "no-permission" };
  return null;
}

/**
 * True when the PR's base branch is not the task's target branch (a warning, never a block).
 * `taskBase` is the branch a PR from the task targets (`prBaseOf`, the remote known): compared
 * exactly. Unknown (null), names are compared and, for a target that may be remote-tracking
 * (anything but "stack-parent", always a local branch), a single leading segment is taken as
 * the remote and dropped ("origin/main" is "main", "upstream/release/1.0" is "release/1.0");
 * a local "feat/x" target is then also read as remote "feat" for a base "x". No target:
 * nothing to compare, false.
 */
export function baseMismatch(prBase: string, target: TaskTarget | null, taskBase: string | null): boolean {
  if (target === null) return false;
  if (taskBase !== null) return prBase !== taskBase;
  if (target.ref === prBase) return false;
  if (target.source === "stack-parent") return true;
  const slash = target.ref.indexOf("/");
  return slash <= 0 || target.ref.slice(slash + 1) !== prBase;
}
