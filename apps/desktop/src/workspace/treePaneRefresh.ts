/**
 * When the Git Tree pane reloads (v4, slice 13). Pure: the shell feeds it the
 * events it already listens to. Only the visible pane reloads, and output only
 * from its own task's terminal (an agent's commit in a linked worktree moves
 * no ref the workspace watcher sees). Never on plain file changes.
 */
import { samePath } from "./paths";

export type TreePaneTrigger =
  /** The workspace watcher's `refs` / `head` events. */
  | { kind: "watcher" }
  /** Output in the terminal of the task `scope`. */
  | { kind: "output"; scope: string }
  /** The window regained focus. */
  | { kind: "focus" };

/** Terminal output comes in bursts: the pane reloads once they pause this long. */
export const TREE_OUTPUT_DEBOUNCE_MS = 1500;

/** Pure: whether the shown pane reloads on this trigger. */
export function paneRefreshes(t: TreePaneTrigger, shownPath: string | null): boolean {
  if (shownPath === null) return false;
  return t.kind === "output" ? samePath(t.scope, shownPath) : true;
}
