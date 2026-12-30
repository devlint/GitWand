// pushStanding.ts — where the task's branch stands against its remote (v4 Integration mode, step 2).
// Pure: derived from a GitStatus the caller already read (`branchPublished` alone reads git config).

import { gitExec, type GitStatus } from "../utils/backend";

export type PushStanding =
  | { kind: "unchecked" } // pushes to an address: what is there is not known
  | { kind: "unpublished" } // no upstream, no same-named remote branch
  // A same-named remote branch exists but no upstream: push sets it. The counts are against
  // that remote branch (ahead 0: pushed without -u, nothing left to push).
  | { kind: "untracked"; ahead: number; behind: number }
  | { kind: "ahead"; ahead: number }
  | { kind: "up-to-date" }
  | { kind: "behind"; behind: number } // remote has commits, nothing local: no Push
  | { kind: "diverged"; ahead: number; behind: number };

/**
 * With `pushRemote` set (fork / triangular, or pushed there with no upstream at all), only
 * `aheadPush` counts and `behind` is ignored: `@{push}` resolves, so a plain push knows
 * where to go. With neither an upstream nor a push remote, whether a remote branch exists.
 */
export function pushStanding(s: GitStatus): PushStanding {
  if (s.pushToAddress) return { kind: "unchecked" };
  const triangular = s.pushRemote !== null;
  if (s.remote === null && !triangular) {
    return s.remoteBranchExists ? { kind: "untracked", ahead: s.ahead, behind: s.behind } : { kind: "unpublished" };
  }
  const ahead = triangular ? s.aheadPush : s.ahead;
  const behind = triangular ? 0 : s.behind;
  if (ahead > 0 && behind > 0) return { kind: "diverged", ahead, behind };
  if (ahead > 0) return { kind: "ahead", ahead };
  if (behind > 0) return { kind: "behind", behind };
  return { kind: "up-to-date" };
}

/** Push is offered: nothing published yet, a remote branch to adopt, or commits to send. Behind / diverged / up to date / unchecked: no button. */
export function canPush(p: PushStanding | null): boolean {
  return p?.kind === "unpublished" || p?.kind === "untracked" || p?.kind === "ahead";
}

/** A push has to set the upstream. */
export function needsUpstream(p: PushStanding): boolean {
  return p.kind === "unpublished" || p.kind === "untracked";
}

/**
 * The task has commits its remote branch lacks, or no remote branch at all. A branch pushed
 * without an upstream counts only for the commits beyond its remote branch.
 */
export function hasUnpushed(p: PushStanding): boolean {
  if (p.kind === "untracked") return p.ahead > 0;
  return p.kind === "ahead" || p.kind === "diverged" || p.kind === "unpublished";
}

/**
 * Whether the branch has ever been pushed: an upstream, a same-named remote branch or a push
 * remote in the status, else an upstream still configured (`branch.<b>.remote`) whose remote
 * branch is gone (deleted once its PR closed: the status then shows none). False: never
 * pushed; null: git could not be read.
 */
export async function branchPublished(cwd: string, s: GitStatus, exec: typeof gitExec = gitExec): Promise<boolean | null> {
  if (s.remote !== null || s.remoteBranchExists || s.pushRemote !== null) return true;
  if (!s.branch) return false;
  try {
    const r = await exec(cwd, ["config", "--get", `branch.${s.branch}.remote`]);
    return r.exitCode === 0 && r.stdout.trim() !== "";
  } catch {
    return null;
  }
}
