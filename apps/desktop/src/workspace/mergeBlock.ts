// mergeBlock.ts — why a PR cannot be merged from the Integration mode (step 3). Pure.

import type { PrStanding } from "./usePrStanding";
import { hasUnpushed, type PushStanding } from "./pushStanding";
import type { TaskTarget } from "../utils/backend-task-changes";
import { tw } from "../utils/workspaceStrings";

export type MergeBlock =
  | { kind: "unpushed" }
  | { kind: "pr-ahead" } // the PR's head has commits the task lacks
  | { kind: "ci-failing" }
  | { kind: "ci-running" }
  | { kind: "ci-unreadable" } // the checks read failed with no answer before for this head
  | { kind: "checks-starting" } // no checks read just after the mode opened, readied or pushed (`checksStarting`)
  | { kind: "github-unstable" } // GitHub's UNSTABLE while the checks read shows none failing or running
  | { kind: "conflicts" }
  | { kind: "github-blocked" } // mergeStateStatus BLOCKED (required review, rules)
  | { kind: "behind-base" } // BEHIND
  | { kind: "no-permission" }
  | { kind: "unknown" }; // CI, merge facts or the push standing not read yet, read for another head, or GitHub's UNKNOWN

/**
 * First blocking reason for an open PR, or null. `local.head` is the task's HEAD (null when
 * unknown: unborn, detached, unreadable); `local.push` its push standing (null: not read).
 * The PR holds exactly the task's work only when nothing is unpushed and the heads agree:
 * unpushed commits block as `unpushed` whatever the head, a different head with nothing
 * unpushed is the PR having commits the task lacks (`pr-ahead`). CI not read yet
 * (`ci === null`) is `unknown`, its read failed with no answer before (`ciUnreadable`)
 * `ci-unreadable`: never acted on (R15). Merge facts read for another head than the PR's are
 * not facts about this head (`unknown`). For this head, GitHub's `mergeStateStatus` (`gh`
 * upper-case, the REST mappers upper-case `mergeable_state`; compared case-insensitively):
 * `UNKNOWN` (still computing) is `unknown`; `UNSTABLE` (a check not passing) while the checks
 * read shows none failing or running is `github-unstable`: a check that is starting, or one the
 * checks read cannot see (a commit status, a token without access to checks).
 * GitHub registers a PR's checks a few seconds after it is opened, marked ready or pushed to:
 * no checks read while `checksStarting` (that window, set by the standing) is `checks-starting`.
 * Past it, `ci.kind === "none"` with any other state does not block.
 */
export function mergeBlock(
  pr: Extract<PrStanding, { kind: "pr" }>,
  local: { head: string | null; push: PushStanding | null },
): MergeBlock | null {
  if (pr.state !== "open") return null;
  if (local.push === null) return { kind: "unknown" };
  if (hasUnpushed(local.push)) return { kind: "unpushed" };
  // Pushed to an address: only the same head says that the PR holds the task's work.
  if (local.push.kind === "unchecked" && local.head !== pr.headOid) return { kind: "unknown" };
  if (local.head !== null && local.head !== pr.headOid) return { kind: "pr-ahead" };
  if (pr.ci?.kind === "failing") return { kind: "ci-failing" };
  if (pr.ci?.kind === "running") return { kind: "ci-running" };
  if (pr.ci === null && pr.ciUnreadable) return { kind: "ci-unreadable" };
  if (pr.ci?.kind === "none" && pr.checksStarting) return { kind: "checks-starting" };
  const m = pr.merge;
  if (pr.ci === null || m === null || (m.headSha && m.headSha !== pr.headOid)) return { kind: "unknown" };
  const status = m.mergeStateStatus.toUpperCase();
  if (m.mergeable.toUpperCase() === "CONFLICTING" || status === "DIRTY") return { kind: "conflicts" };
  if (status === "UNKNOWN") return { kind: "unknown" };
  // The checks read shows none failing or running here (both returned above).
  if (status === "UNSTABLE") return { kind: "github-unstable" };
  if (status === "BLOCKED") return { kind: "github-blocked" };
  if (status === "BEHIND") return { kind: "behind-base" };
  if (m.canMerge === false) return { kind: "no-permission" };
  return null;
}

/** The sentence step 3 shows for a block; `base` is the PR's base branch. */
export function mergeBlockSentence(b: MergeBlock, base: string): string {
  switch (b.kind) {
    case "unpushed":
      return tw("integration.block.unpushed");
    case "pr-ahead":
      return tw("integration.block.prAhead");
    case "ci-failing":
      return tw("integration.block.ciFailing");
    case "ci-running":
      return tw("integration.block.ciRunning");
    case "ci-unreadable":
      return tw("integration.block.ciUnreadable");
    case "checks-starting":
      return tw("integration.block.checksStarting");
    case "github-unstable":
      return tw("integration.block.githubUnstable");
    case "conflicts":
      return tw("integration.block.conflicts", base);
    case "github-blocked":
      return tw("integration.block.githubBlocked");
    case "behind-base":
      return tw("integration.block.behindBase", base);
    case "no-permission":
      return tw("integration.block.noPermission");
    case "unknown":
      return tw("integration.block.unknown");
  }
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
