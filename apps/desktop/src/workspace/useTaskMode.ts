// Which mode each task of the workspace shows: Session (its terminals) or
// Files (its changes, tree and editor). In memory only: a task opens in
// Session, and the choice lasts until the app restarts.
import { reactive } from "vue";

export type TaskMode = "session" | "files";

const modes = reactive(new Map<string, TaskMode>());

/** The task's mode; `session` for a task never switched. */
export function modeOf(path: string): TaskMode {
  return modes.get(path) ?? "session";
}

export function setMode(path: string, mode: TaskMode): void {
  modes.set(path, mode);
}

/** Tests: every task back to Session. */
export function __resetTaskModesForTests(): void {
  modes.clear();
}
