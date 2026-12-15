// Which view the split pane shows beside each task of the workspace: the Git
// Tree, the task's pull request, its restore points, one of the rail's windows
// (slice 7b), or none. In memory only, like the task mode:
// a task starts with the pane closed, and the choice lasts until the app
// restarts.
import { reactive } from "vue";
import { RAIL_ACTIONS, type RailAction } from "./toolRail";

/** The Git Tree, the task's PR, its restore points, or one of the rail's windows (slice 7b). */
export type PaneView = "tree" | "pr" | "restore" | RailAction;

/** A rail window (stash, tags, worktrees, submodules, issue, release notes), not one of the three views. */
export function isWindowView(v: PaneView | null): v is RailAction {
  return v !== null && (RAIL_ACTIONS as readonly string[]).includes(v);
}

const views = reactive(new Map<string, PaneView>());

/** The view the task's pane shows; null for a task never toggled (pane closed). */
export function paneView(path: string): PaneView | null {
  return views.get(path) ?? null;
}

export function setPaneView(path: string, view: PaneView | null): void {
  if (view === null) views.delete(path);
  else views.set(path, view);
}

/** The shown view's button closes the pane; another view's replaces it. Returns the new view. */
export function togglePaneView(path: string, view: PaneView): PaneView | null {
  const next = paneView(path) === view ? null : view;
  setPaneView(path, next);
  return next;
}

/** A path that left the task list takes its pane state with it. */
export function forgetPaneViewsExcept(paths: readonly string[]): void {
  const keep = new Set(paths);
  for (const p of [...views.keys()]) if (!keep.has(p)) views.delete(p);
}

/** Tests: every pane back to closed. */
export function __resetPaneViewsForTests(): void {
  views.clear();
}
