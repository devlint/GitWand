// Whether the Git Tree pane is open beside each task of the workspace. In
// memory only, like the task mode: a task starts with the pane closed, and the
// choice lasts until the app restarts.
import { reactive } from "vue";

const open = reactive(new Map<string, boolean>());

/** Whether the task's Git Tree pane is open; closed for a task never toggled. */
export function isTreeOpen(path: string): boolean {
  return open.get(path) ?? false;
}

export function setTreeOpen(path: string, value: boolean): void {
  open.set(path, value);
}

/** Flips the task's pane; returns the new state. */
export function toggleTree(path: string): boolean {
  const next = !isTreeOpen(path);
  open.set(path, next);
  return next;
}

/** A path that left the task list takes its pane state with it. */
export function forgetTreePanesExcept(paths: readonly string[]): void {
  const keep = new Set(paths);
  for (const p of [...open.keys()]) if (!keep.has(p)) open.delete(p);
}

/** Tests: every pane back to closed. */
export function __resetTreePanesForTests(): void {
  open.clear();
}
