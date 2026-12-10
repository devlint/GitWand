// Which view the split pane shows beside each task of the workspace: the Git
// Tree, the task's pull request, its restore points, or none. In memory only, like the task mode:
// a task starts with the pane closed, and the choice lasts until the app
// restarts.
import { reactive } from "vue";

export type PaneView = "tree" | "pr" | "restore";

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
