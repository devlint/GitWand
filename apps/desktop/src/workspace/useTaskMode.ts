// Which mode each task of the workspace shows: Session (its terminals),
// Files (its changes, tree and editor) or Integration. In memory only: a task opens in
// Session, and the choice lasts until the app restarts.
import { reactive } from "vue";
import { samePath } from "./paths";

export type TaskMode = "session" | "files" | "integration";

const modes = reactive(new Map<string, TaskMode>());

/** The task's mode; `session` for a task never switched. */
export function modeOf(path: string): TaskMode {
  return modes.get(path) ?? "session";
}

export function setMode(path: string, mode: TaskMode): void {
  modes.set(path, mode);
}

/**
 * A path that left the task list takes its mode with it: a new task at the
 * same path (or one restored) opens in Session, as any new task does.
 */
export function forgetTaskModesExcept(paths: readonly string[]): void {
  const keep = new Set(paths);
  for (const p of [...modes.keys()]) if (!keep.has(p)) modes.delete(p);
}

/**
 * The folder the workspace watcher follows: nothing with the classic "live
 * watcher" setting off (Files mode then refreshes only when shown and on
 * window focus), the task's own folder in Files and Integration modes (a
 * linked worktree's writes are seen there), the repository otherwise. The
 * main task is the repository itself, possibly spelled otherwise
 * (`samePath`): it gets the repository's string so toggling the mode does not
 * restart the watch.
 */
export function watchedFolderFor(live: boolean, mode: TaskMode, path: string | null, repoPath: string | null): string | null {
  if (!live) return null;
  if (mode !== "session" && path !== null && !(repoPath !== null && samePath(path, repoPath))) return path;
  return repoPath;
}

/** Tests: every task back to Session. */
export function __resetTaskModesForTests(): void {
  modes.clear();
}
