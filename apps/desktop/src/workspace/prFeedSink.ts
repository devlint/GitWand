/**
 * PR and CI events into the activity feed. The poller (usePrActivityNotifications)
 * hands over the events its gates allow; each is routed to a task (the one on
 * the PR's branch, else the repository's main task), recorded, then echoed as
 * the OS notification the classic interface sends.
 */
import type { LaunchpadEvent } from "../composables/useLaunchpadNotifications";
import type { PrWithRepo } from "../composables/useLaunchpadPrs";
import { notifyBody } from "../composables/usePrActivityNotifications";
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

export function createPrFeedSink(deps: {
  groups(): TaskGroup[];
  record(e: NewEntry): void;
  echo(title: string, body: string): void;
}): (events: LaunchpadEvent[], prs: readonly PrWithRepo[]) => void {
  // The previous call's PRs, by url: a closed PR is no longer in the new list.
  let memory = new Map<string, PrWithRepo>();
  return (events, prs) => {
    const current = new Map(prs.map((p) => [p.url, p]));
    for (const ev of events) {
      const pr = current.get(ev.prUrl) ?? memory.get(ev.prUrl);
      if (!pr) continue;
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
  };
}
