/**
 * Where an item of the home's "For you" leads: its task, in the mode the item
 * is about, or the new-task dialog for a pull request with no task.
 */
import type { TaskItem, UnownedItem } from "./homeItems";
import { prRowOf, type PrRow } from "./useNewTaskSource";
import type { TaskMode } from "./useTaskMode";

export interface HomeOpenDeps {
  select(path: string, repoPath: string): void;
  setMode(path: string, mode: TaskMode): void;
  /** Brings a tab up and clears its unread mark, while it still exists. */
  activateTab(scope: string, tabId: number): void;
  /** The tab that asked for a permission (its task selected, in Session). */
  goToRequest(scope: string, tabId: number): void;
  /** The new-task dialog with this pull request chosen. */
  makeTask(repoPath: string, pr: PrRow): void;
}

/** Enter or click on a For you item. */
export function createHomeOpen(deps: HomeOpenDeps): (item: TaskItem | UnownedItem) => void {
  return (item) => {
    switch (item.kind) {
      case "permission": {
        const { scope, tabId } = item.request;
        if (scope !== null && tabId !== null) return deps.goToRequest(scope, tabId);
        deps.select(item.taskPath, item.repoPath);
        return deps.setMode(item.taskPath, "session");
      }
      case "agent":
        deps.select(item.taskPath, item.repoPath);
        deps.setMode(item.taskPath, "session");
        return deps.activateTab(item.taskPath, item.tabId);
      case "conflicts":
      case "meeting":
        deps.select(item.taskPath, item.repoPath);
        return deps.setMode(item.taskPath, "integration");
      case "pr":
        // The PR's repository: a worktree can be listed under two, and Integration asks the selected one.
        deps.select(item.taskPath, item.pr.repoPath);
        return deps.setMode(item.taskPath, "integration");
      case "review":
      case "assigned":
        return deps.makeTask(item.pr.repoPath, prRowOf(item.pr));
      default: {
        const unknown: never = item;
        return unknown;
      }
    }
  };
}
