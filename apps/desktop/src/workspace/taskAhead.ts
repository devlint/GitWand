// taskAhead.ts — how many commits a task has that the ref Integration merges lacks.
// The standing reader is injected (gitAheadBehind in the app, the dev-server's in tests).

import type { TaskTarget } from "../utils/backend-task-changes";
import type { RefStanding } from "../utils/backend-integration";
import { mergePlanFor } from "./integrationTarget";

export interface TargetStanding {
  /** The ref Integration merges (`mergePlanFor`'s ref). */
  ref: string;
  ahead: number;
  behind: number;
}

/**
 * Where the task stands against the ref Integration merges (the target, or its upstream
 * when the target is a local branch with one: `mergePlanFor`). Null without a target, with
 * an unborn HEAD, or when a read fails.
 */
export async function readTargetStanding(
  path: string,
  target: TaskTarget | null,
  standing: (cwd: string, ref: string) => Promise<RefStanding>,
): Promise<TargetStanding | null> {
  if (!target) return null;
  try {
    let st = await standing(path, target.ref);
    const plan = mergePlanFor(target, st);
    if (plan.ref !== target.ref) st = await standing(path, plan.ref);
    return st.headOid === null ? null : { ref: plan.ref, ahead: st.ahead, behind: st.behind };
  } catch {
    return null;
  }
}

/** Commits the task has that the ref Integration merges lacks; null as `readTargetStanding`. */
export async function readAhead(
  path: string,
  target: TaskTarget | null,
  standing: (cwd: string, ref: string) => Promise<RefStanding>,
): Promise<number | null> {
  return (await readTargetStanding(path, target, standing))?.ahead ?? null;
}
