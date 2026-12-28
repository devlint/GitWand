// integrationTarget.ts — which ref "Update from target" merges into a task's worktree (v4 Integration mode).
// The standing reader is injected (gitAheadBehind in the app).

import type { TaskTarget } from "../utils/backend-task-changes";
import type { RefStanding } from "../utils/backend-integration";
import { isDetached } from "./integrationRefusal";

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

/**
 * The ref the update merges and where the task stands against it: the target's standing, the
 * plan, then (when `plan.ref` differs from `target.ref`) the standing against `plan.ref`.
 *
 * The task's own upstream (for `isOwnTarget`) comes from the standing of its branch, read only
 * when the answer is not already decided by the target's source or by `target.ref` being the
 * task's branch.
 */
export async function readTargetFacts(
  path: string,
  target: TaskTarget,
  branch: string,
  read: (cwd: string, ref: string) => Promise<RefStanding>,
): Promise<{ plan: MergePlan; standing: RefStanding; ownTarget: boolean }> {
  const decided = target.source === "upstream" || target.ref === branch;
  // The branch's standing does not depend on the target's: start both together, the target's first.
  const targetRead = read(path, target.ref);
  // `upstreamRead` never rejects (a synchronous throw included), so a failing target read
  // leaves nothing unhandled.
  const upstreamRead: Promise<string | null> =
    !decided && branch && !isDetached(branch)
      ? Promise.resolve()
          .then(() => read(path, branch))
          .then(
            (b) => b.upstream,
            () => null, // an unborn or unreadable branch: it has no upstream to match
          )
      : Promise.resolve(null);
  let standing = await targetRead;
  const plan = mergePlanFor(target, standing);
  if (plan.ref !== target.ref) standing = await read(path, plan.ref);
  return { plan, standing, ownTarget: isOwnTarget(target, { branch, upstream: await upstreamRead }, plan) };
}
