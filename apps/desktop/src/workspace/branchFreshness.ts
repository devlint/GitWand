// branchFreshness.ts — Session's status bar: is the task's branch up to date, and which of
// Pull / Push is offered. Pure: derived from a GitStatus and the fetch bookkeeping the caller holds.

import type { GitStatus, RepoOperationState } from "../utils/backend";
import { canPush, pushStanding } from "./pushStanding";
import { isDetached, updateRefusal, type AgentState, type Refusal } from "./integrationRefusal";
import type { TargetStanding } from "./taskAhead";

export type RemoteChip =
  | { kind: "unknown"; reason: "no-fetch-yet" | "offline" | "no-remote" | "failed" | "no-branch"; lastOk: number | null }
  | { kind: "unpublished" }
  | { kind: "up-to-date"; stale: boolean; lastOk: number }
  | { kind: "counts"; ahead: number; behind: number; stale: boolean; lastOk: number };

export interface FetchMeta {
  /** When the last fetch succeeded (ms), null if none has. */
  lastOk: number | null;
  /** Why the last fetch failed, null when it did not. */
  lastError: "offline" | "failed" | null;
  hasRemote: boolean;
}

/**
 * No branch to compare: a detached HEAD (a rebase in progress detaches it), or a git operation
 * in progress (`state` other than clean). The status then carries no upstream, which would
 * read as "unpublished": the chip is unknown instead, and neither Pull nor Push is offered.
 */
export function noBranch(status: GitStatus, state?: RepoOperationState["state"] | null): boolean {
  return isDetached(status.branch) || (state != null && state !== "clean");
}

/**
 * The remote chip. Without a remote and a branch published nowhere it is unknown (nowhere to
 * push), never "unpublished"; with no branch to compare (`noBranch`), unknown too. Before a
 * first successful fetch the counts are not trusted. After one, a later failed fetch keeps the
 * counts and marks them stale.
 */
export function remoteChip(status: GitStatus | null, meta: FetchMeta, state?: RepoOperationState["state"] | null): RemoteChip {
  if (status && noBranch(status, state)) return { kind: "unknown", reason: "no-branch", lastOk: meta.lastOk };
  // Pushed to an address: no fetch of a remote says anything of it.
  if (status?.pushToAddress) return { kind: "unknown", reason: "failed", lastOk: null };
  if (
    status &&
    !meta.hasRemote &&
    status.remote === null &&
    !status.remoteBranchExists &&
    status.pushRemote === null
  ) {
    return { kind: "unknown", reason: "no-remote", lastOk: meta.lastOk };
  }
  if (meta.lastOk === null) {
    return { kind: "unknown", reason: meta.lastError ?? "no-fetch-yet", lastOk: null };
  }
  if (!status) return { kind: "unknown", reason: "failed", lastOk: meta.lastOk };
  const stale = meta.lastError !== null;
  const p = pushStanding(status);
  switch (p.kind) {
    case "unchecked":
      return { kind: "unknown", reason: "failed", lastOk: null };
    case "unpublished":
      return { kind: "unpublished" };
    case "up-to-date":
      return { kind: "up-to-date", stale, lastOk: meta.lastOk };
    case "ahead":
      return { kind: "counts", ahead: p.ahead, behind: 0, stale, lastOk: meta.lastOk };
    case "behind":
      return { kind: "counts", ahead: 0, behind: p.behind, stale, lastOk: meta.lastOk };
    case "untracked":
    case "diverged":
      if (p.ahead === 0 && p.behind === 0) return { kind: "up-to-date", stale, lastOk: meta.lastOk };
      return { kind: "counts", ahead: p.ahead, behind: p.behind, stale, lastOk: meta.lastOk };
  }
}

/**
 * The target chip: only when the target moved on, and not for the branch's own ref (its
 * upstream, `<remote>/<branch>`). A ref ending in `/<branch>` is the branch's own when its
 * prefix is a single path segment. A local branch `foo/feat` looks the same as remote `foo`
 * and would be hidden by mistake: a caller that knows the remote names passes `remotes`, and
 * then only those exact remote names count (even one holding a slash).
 */
export function targetChip(
  t: TargetStanding | null,
  branch: string | null,
  remotes?: readonly string[],
): { ref: string; behind: number } | null {
  if (!t || t.behind <= 0) return null;
  if (branch !== null) {
    if (t.ref === branch) return null;
    if (remotes) {
      // Known remotes: exactly `<remote>/<branch>`, whatever the remote's name holds (`team/eu`).
      if (remotes.some((r) => t.ref === `${r}/${branch}`)) return null;
    } else {
      const suffix = `/${branch}`;
      if (t.ref.endsWith(suffix)) {
        const remote = t.ref.slice(0, -suffix.length);
        if (remote !== "" && !remote.includes("/")) return null;
      }
    }
  }
  return { ref: t.ref, behind: t.behind };
}

export type PullOffer = { kind: "ff" } | { kind: "rebase" } | null;

/** Pull is offered against the upstream only: fast-forward when behind, rebase when diverged. None without a branch (`noBranch`). */
export function pullOffer(status: GitStatus | null, state?: RepoOperationState["state"] | null): PullOffer {
  if (!status || noBranch(status, state)) return null;
  const p = pushStanding({ ...status, pushToAddress: false });
  if (p.kind === "behind") return { kind: "ff" };
  if (p.kind === "diverged") return { kind: "rebase" };
  return null;
}

/** The rule `IntegrationPublish` uses for its Push button; none without a branch (`noBranch`). */
export function pushOffered(status: GitStatus | null, state?: RepoOperationState["state"] | null): boolean {
  return status && !noBranch(status, state) ? canPush(pushStanding(status)) : false;
}

/**
 * A fast-forward is refused while an agent works, then when tracked files are edited,
 * staged or conflicted (the backend's fast-forward refuses them: better a disabled Pull
 * with its reason than one refused after the click; untracked files do not count). A
 * rebase rewrites the working tree and the branch: the rule of "Update from target".
 */
export function pullRefusal(i: {
  offer: PullOffer;
  agent: AgentState;
  state: RepoOperationState["state"];
  detached: boolean;
  dirty: boolean;
  anyway: boolean;
}): Refusal | null {
  // Nothing to pull: nothing to refuse.
  if (i.offer === null) return null;
  if (i.offer.kind === "ff") {
    if (i.agent === "working") return { kind: "agent-working" };
    return i.dirty ? { kind: "dirty" } : null;
  }
  return updateRefusal({ state: i.state, detached: i.detached, agent: i.agent, dirty: i.dirty, anyway: i.anyway });
}
