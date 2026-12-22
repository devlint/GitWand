/**
 * The workspace's snapshot diff of open PRs. Same rules as diffLaunchpad
 * (useLaunchpadNotifications), which stays the classic interface's, plus what
 * the targeted read of your PRs needs: review fields are only compared between
 * two reads that both cover them, CI and comments only between two rows of the
 * same coverage, and a PR that only the targeted read lists is neither "new"
 * nor "closed".
 */
import type { LaunchpadEvent, LaunchpadEventKind } from "../composables/useLaunchpadNotifications";
import type { PrWithRepo } from "../composables/useLaunchpadPrs";

export interface WorkspacePr extends PrWithRepo {
  /** The review fields come from a read that covers them. */
  reviewKnown: boolean;
  /** Only the targeted read listed it (the poll did not). */
  onlyTargeted: boolean;
}

/** `firstSeen`: a review request on a PR this diff had never seen. */
export type WorkspacePrEvent = LaunchpadEvent & { firstSeen?: boolean };

/** A per-store snapshot diff: the first call seeds and returns []. `me`: your login, "" when unknown. */
export function createPrDiff(): (prs: readonly WorkspacePr[], me: string) => WorkspacePrEvent[] {
  let snapshot: Map<string, WorkspacePr> | null = null;
  return (prs, me) => {
    const prev = snapshot;
    const next = new Map(prs.map((p) => [`${p.repoPath}\n${p.url}`, p]));
    snapshot = next;
    if (!prev) return [];

    // One event per PR and kind: two tabs of one repository list it twice.
    const events = new Map<string, WorkspacePrEvent>();
    const emit = (pr: WorkspacePr, kind: LaunchpadEventKind, detail?: string, firstSeen?: boolean) => {
      events.set(`${kind}\n${pr.url}`, {
        kind,
        prUrl: pr.url,
        prNumber: pr.number,
        prTitle: pr.title,
        repoName: pr.repoName,
        author: pr.author,
        detail,
        ...(firstSeen ? { firstSeen } : {}),
      });
    };

    for (const [key, cur] of next) {
      const old = prev.get(key);
      const reviewers = cur.reviewRequested ?? [];
      if (!old) {
        if (!cur.onlyTargeted) emit(cur, "new-pr");
        else if (me && reviewers.includes(me)) emit(cur, "review-requested", reviewers.join(", "), true);
        continue;
      }

      // A light row (a search hit, no branch) or one read with another coverage leaves
      // these fields empty: filling them is not a change.
      const sameCoverage = cur.reviewKnown === old.reviewKnown;
      const comparable = sameCoverage && old.branch !== "";

      const rollup = cur.checksRollup ?? "";
      if (comparable && rollup !== (old.checksRollup ?? "") && (rollup === "SUCCESS" || rollup === "FAILURE")) {
        emit(cur, "ci-flip", rollup);
      }

      if (sameCoverage) {
        const before = new Set(old.reviewRequested ?? []);
        const added = reviewers.filter((r) => !before.has(r));
        if (added.length) emit(cur, "review-requested", added.join(", "));

        const decision = cur.reviewDecision ?? "";
        if (decision !== (old.reviewDecision ?? "") && (decision === "APPROVED" || decision === "CHANGES_REQUESTED")) {
          emit(cur, "review-decided", decision);
        }
      }

      const comments = (cur.commentCount ?? 0) - (old.commentCount ?? 0);
      if (comparable && comments > 0) emit(cur, "new-comment", String(comments));
    }

    const listed = new Set(prs.map((p) => p.url));
    for (const [key, old] of prev) {
      if (!next.has(key) && !old.onlyTargeted && !listed.has(old.url)) emit(old, "closed");
    }

    return [...events.values()];
  };
}
