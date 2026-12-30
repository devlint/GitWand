/**
 * The workspace's snapshot diff of open PRs. Same rules as diffLaunchpad
 * (useLaunchpadNotifications), which stays the classic interface's, plus what
 * the targeted read of your PRs needs. Sources fill different fields, so CI,
 * comments, the verdict and other people's review requests are only compared
 * between two rows of the same source (and never from a light one); your own
 * review request compares across sources when both reads cover it. A PR that
 * only the targeted read lists is neither "new" nor "closed". One rule differs
 * from diffLaunchpad: a PR seen for the first time that already asks for your
 * review is that request, not a "new" PR.
 */
import type { LaunchpadEvent, LaunchpadEventKind } from "../composables/useLaunchpadNotifications";
import type { PrWithRepo } from "../composables/useLaunchpadPrs";

/** Which read a row comes from: the poll, a light search hit, or a full row of the targeted read. */
export type PrSource = "poll" | "light" | "heavy";

export interface WorkspacePr extends PrWithRepo {
  source: PrSource;
  /** The review fields come from a read that covers them. */
  reviewKnown: boolean;
  /** Only a targeted read listed it (the poll did not). */
  onlyTargeted: boolean;
  /** The commit it is at; only the read by branch says it. */
  headRefOid?: string;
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
    const listedBefore = new Set([...prev.values()].map((p) => p.url));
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
        // A second tab on a repository lists PRs already seen.
        if (listedBefore.has(cur.url)) continue;
        // In place of "new": the "reviews" notification level lets only the request through.
        if (me && reviewers.includes(me) && (cur.reviewKnown || cur.onlyTargeted)) emit(cur, "review-requested", reviewers.join(", "), true);
        else if (!cur.onlyTargeted) emit(cur, "new-pr");
        continue;
      }

      // Another source fills other fields (a search hit, none of them): not a change.
      const comparable = cur.source === old.source && cur.source !== "light";

      const rollup = cur.checksRollup ?? "";
      if (comparable && rollup !== (old.checksRollup ?? "") && (rollup === "SUCCESS" || rollup === "FAILURE")) {
        emit(cur, "ci-flip", rollup);
      }

      const before = new Set(old.reviewRequested ?? []);
      let added = reviewers.filter((r) => !before.has(r));
      // A read that does not cover the review fields leaves them empty.
      if (!comparable || cur.reviewKnown !== old.reviewKnown) {
        // The search covers your own request, whatever the row's source.
        added = cur.reviewKnown && old.reviewKnown ? added.filter((r) => r === me) : [];
      }
      if (added.length) emit(cur, "review-requested", added.join(", "));

      if (comparable && cur.reviewKnown === old.reviewKnown) {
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
