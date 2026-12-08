// pushStanding.ts — where the task's branch stands against its remote (v4 Integration mode, step 2).
// Pure: derived from a GitStatus the caller already read.

import type { GitStatus } from "../utils/backend";

export type PushStanding =
  | { kind: "unpublished" } // no upstream, no same-named remote branch
  | { kind: "untracked" } // a remote branch exists but no upstream: push sets it
  | { kind: "ahead"; ahead: number }
  | { kind: "up-to-date" }
  | { kind: "behind"; behind: number } // remote has commits, nothing local: no Push
  | { kind: "diverged"; ahead: number; behind: number };

/** With `pushRemote` set (fork / triangular), only `aheadPush` counts and `behind` is ignored. */
export function pushStanding(s: GitStatus): PushStanding {
  if (s.remote === null) return s.remoteBranchExists ? { kind: "untracked" } : { kind: "unpublished" };
  const triangular = s.pushRemote !== null;
  const ahead = triangular ? s.aheadPush : s.ahead;
  const behind = triangular ? 0 : s.behind;
  if (ahead > 0 && behind > 0) return { kind: "diverged", ahead, behind };
  if (ahead > 0) return { kind: "ahead", ahead };
  if (behind > 0) return { kind: "behind", behind };
  return { kind: "up-to-date" };
}

/** A push has to set the upstream. */
export function needsUpstream(p: PushStanding): boolean {
  return p.kind === "unpublished" || p.kind === "untracked";
}
