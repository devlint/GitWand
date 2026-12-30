/**
 * PR and CI events into the activity feed. The PR store (useWorkspacePrs)
 * hands over the events the notification gate allows; each is routed to a task (the one on
 * the PR's branch, else the repository's main task), recorded, then echoed as
 * the OS notification the classic interface sends.
 *
 * The snapshot diff calls every PR it has not seen "new" and every PR missing
 * from the list "closed", so a repository that just appeared (opened, or
 * fetched again after a failure) and one whose fetch failed would fill the
 * feed with PRs nobody opened or closed. The same goes for a repository whose
 * reads changed (`coverage`): PRs they did not list before look new. Dropped
 * here, neither recorded nor echoed: a new PR, or a review request on a PR seen
 * for the first time, of a repository not fetched with the same coverage on the
 * previous tick; a closed PR of a repository not fetched on this one.
 */
import type { LaunchpadEvent } from "../composables/useLaunchpadNotifications";
import type { PrWithRepo } from "../composables/useLaunchpadPrs";
import { notifyBody, type PolledRepo } from "../composables/usePrActivityNotifications";
import type { WorkspacePrEvent } from "./prDiff";
import type { FeedKind, NewEntry } from "./activityFeed";
import type { TaskGroup } from "./useTasks";

export function feedKindOf(ev: LaunchpadEvent): FeedKind {
  switch (ev.kind) {
    case "new-pr": return "pr-new";
    case "closed": return "pr-closed";
    // A ci-flip only ever carries SUCCESS or FAILURE (useLaunchpadNotifications lets nothing else through): not FAILURE means passed.
    case "ci-flip": return ev.detail === "FAILURE" ? "ci-failed" : "ci-passed";
    case "review-requested": return "review-requested";
    case "review-decided": return "review-decided";
    case "new-comment": return "pr-comment";
  }
}

/** A polled repository and the reads that listed its PRs. */
export type WorkspacePolledRepo = PolledRepo & { coverage: string };

export function createPrFeedSink(deps: {
  groups(): TaskGroup[];
  record(e: NewEntry): void;
  echo(title: string, body: string): void;
}): (events: WorkspacePrEvent[], prs: readonly PrWithRepo[], polled: readonly WorkspacePolledRepo[]) => void {
  // The previous call's PRs, by url: a closed PR is no longer in the new list.
  let memory = new Map<string, PrWithRepo>();
  // The repositories whose PRs the previous call fetched, with their coverage.
  let fetchedBefore = new Map<string, string>();
  return (events, prs, polled) => {
    const current = new Map(prs.map((p) => [p.url, p]));
    const coverage = new Map(polled.map((r) => [r.repoPath, r.coverage]));
    const fetched = new Map(polled.filter((r) => r.ok).map((r) => [r.repoPath, r.coverage]));
    for (const ev of events) {
      const pr = current.get(ev.prUrl) ?? memory.get(ev.prUrl);
      if (!pr) continue;
      const before = fetchedBefore.get(pr.repoPath);
      if ((ev.kind === "new-pr" || ev.firstSeen) && (before === undefined || before !== coverage.get(pr.repoPath))) continue;
      if (ev.kind === "closed" && !fetched.has(pr.repoPath)) continue;
      const group = deps.groups().find((g) => g.repoPath === pr.repoPath);
      if (!group) continue;
      const task = group.tasks.find((t) => t.branch === pr.branch) ?? group.tasks.find((t) => t.isMain);
      if (!task) continue;
      const title = notifyBody(ev);
      deps.record({
        kind: feedKindOf(ev),
        repoPath: group.repoPath,
        taskPath: task.path,
        title,
        body: ev.repoName,
        prNumber: ev.prNumber,
      });
      deps.echo(ev.repoName, title);
    }
    memory = current;
    fetchedBefore = fetched;
  };
}
