import type { Task } from "./useTasks";

/** Pure. What names a task: its branch, else its short head (detached), else its folder name. */
export function taskLabel(task: Pick<Task, "branch" | "head" | "path">): string {
  if (task.branch) return task.branch;
  if (task.head) return task.head.slice(0, 7);
  const trimmed = task.path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || task.path;
}
