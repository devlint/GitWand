// taskAhead.ts — how many commits a task has that the ref Integration merges lacks.
// The standing reader is injected (gitAheadBehind in the app, the dev-server's in tests).

import type { TaskTarget } from "../utils/backend-task-changes";
import type { RefStanding } from "../utils/backend-integration";
import { mergePlanFor } from "./integrationTarget";

/**
 * Commits the task has that the ref Integration merges lacks (the target, or its upstream
 * when the target is a local branch with one: `mergePlanFor`). Null without a target, with
 * an unborn HEAD, or when a read fails.
 */
export async function readAhead(
  path: string,
  target: TaskTarget | null,
  standing: (cwd: string, ref: string) => Promise<RefStanding>,
): Promise<number | null> {
  if (!target) return null;
  try {
    let st = await standing(path, target.ref);
    const plan = mergePlanFor(target, st);
    if (plan.ref !== target.ref) st = await standing(path, plan.ref);
    return st.headOid === null ? null : st.ahead;
  } catch {
    return null;
  }
}
