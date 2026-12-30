// Which view the split pane shows beside each task of the workspace: the Git
// Tree, the task's pull request, its restore points, one of the rail's windows
// (slice 7b), or none. In memory only, like the task mode:
// a task starts with the pane closed, and the choice lasts until the app
// restarts.
import { reactive } from "vue";
import { RAIL_ACTIONS, type RailAction } from "./toolRail";
import type { HelpTopicId } from "./helpTopics";

/** The Git Tree, the task's PR, its restore points, its guardrails, the help, or one of the rail's windows (slice 7b). */
export type PaneView = "tree" | "pr" | "restore" | "guardrails" | "help" | RailAction;

/** A rail window (stash, tags, worktrees, submodules, issue, release notes), not one of the views. */
export function isWindowView(v: PaneView | null): v is RailAction {
  return v !== null && (RAIL_ACTIONS as readonly string[]).includes(v);
}

const views = reactive(new Map<string, PaneView>());
const helpTopics = reactive(new Map<string, HelpTopicId>());

/** The topic a task's help pane shows; null: the topic list. In memory, per task. */
export function helpTopicOf(path: string): HelpTopicId | null {
  return helpTopics.get(path) ?? null;
}

export function setHelpTopic(path: string, topic: HelpTopicId | null): void {
  if (topic === null) helpTopics.delete(path);
  else helpTopics.set(path, topic);
}

/** The view the task's pane shows; null for a task never toggled (pane closed). */
export function paneView(path: string): PaneView | null {
  return views.get(path) ?? null;
}

export function setPaneView(path: string, view: PaneView | null): void {
  if (view === null) views.delete(path);
  else views.set(path, view);
}

/** A path that left the task list takes its pane state with it. */
export function forgetPaneViewsExcept(paths: readonly string[]): void {
  const keep = new Set(paths);
  for (const p of [...views.keys()]) if (!keep.has(p)) views.delete(p);
  for (const p of [...helpTopics.keys()]) if (!keep.has(p)) helpTopics.delete(p);
}

/** Tests: every pane back to closed. */
export function __resetPaneViewsForTests(): void {
  views.clear();
  helpTopics.clear();
}
