// integrationTarget.ts — which ref "Update from target" merges into a task's worktree (v4 Integration mode).
// Pure: the caller reads the facts (gitAheadBehind on the target) and passes them in.

import type { TaskTarget } from "../utils/backend-task-changes";
import type { RefStanding } from "../utils/backend-integration";

export interface MergePlan {
  ref: string;
  /** The remote to fetch before merging, or null when nothing to fetch. */
  fetchRemote: string | null;
}

/** The ref the update merges, by the target's source. */
export function mergePlanFor(
  target: TaskTarget,
  facts: Pick<RefStanding, "localBranch" | "upstream" | "remote">,
): MergePlan {
  if (target.source === "stack-parent") {
    return { ref: target.ref, fetchRemote: facts.localBranch ? null : facts.remote };
  }
  if (facts.localBranch) {
    // A local branch with an upstream merges that upstream; the remote is null for a "." upstream.
    if (facts.upstream) return { ref: facts.upstream, fetchRemote: facts.remote };
    return { ref: target.ref, fetchRemote: null };
  }
  // A remote-tracking ref has a remote; a tag or an id has none.
  return { ref: target.ref, fetchRemote: facts.remote };
}

/** Step 1 offers nothing: the task's branch is the target, or the ref merged is the task's own upstream. */
export function isOwnTarget(
  target: TaskTarget,
  task: { branch: string; upstream: string | null },
  plan: MergePlan,
): boolean {
  return (
    target.source === "upstream" ||
    target.ref === task.branch ||
    (task.upstream !== null && plan.ref === task.upstream)
  );
}
