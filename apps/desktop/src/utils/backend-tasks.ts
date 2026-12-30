// backend-tasks.ts — the task registry and the agent lock of a worktree.
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).

import { devFetch, DEV_SERVER, isTauri, tauriInvoke } from "./backend-core";

export interface TaskEntry {
  id: string;
  path: string;
  name: string | null;
  state: "active" | "archived";
  createdAt: number;
  archivedAt: number | null;
  removed: boolean;
  snapshotId: string | null;
  dismissedPr: number | null;
  [extra: string]: unknown;
}

export interface TasksSnapshot {
  tasks: TaskEntry[];
  /** Paths of the worktrees GitWand created (the registry owns them). */
  owned: string[];
  defaultBranch: string | null;
  commonDir: string;
  /** Set when the registry could not be read or written: the listing is all there is. */
  readonlyError: string | null;
}

export type AgentLockResult = "locked" | "unlocked" | "alreadyLockedByOther" | "notLinked" | "unchanged";

async function devPost<T>(route: string, body: unknown, what: string): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `${what}: ${res.status}`);
  return data as T;
}

/** Merges the registry with `listed` (the worktrees git lists) and returns it. */
export async function tasksSync(cwd: string, listed: string[]): Promise<TasksSnapshot> {
  if (isTauri()) return tauriInvoke<TasksSnapshot>("tasks_sync", { cwd, listed });
  return devPost<TasksSnapshot>("/api/tasks-sync", { cwd, listed }, "Failed to read the tasks");
}

export async function taskRename(cwd: string, id: string, name: string | null): Promise<void> {
  if (isTauri()) return tauriInvoke<void>("task_rename", { cwd, id, name });
  await devPost<unknown>("/api/task-rename", { cwd, id, name }, "Failed to rename the task");
}

/** Hides the task from the sidebar; nothing on disk changes. */
export async function taskArchive(cwd: string, id: string): Promise<void> {
  if (isTauri()) return tauriInvoke<void>("task_archive", { cwd, id });
  await devPost<unknown>("/api/task-archive", { cwd, id }, "Failed to archive the task");
}

export async function taskRestore(cwd: string, id: string): Promise<void> {
  if (isTauri()) return tauriInvoke<void>("task_restore", { cwd, id });
  await devPost<unknown>("/api/task-restore", { cwd, id }, "Failed to restore the task");
}

export async function taskForget(cwd: string, id: string): Promise<void> {
  if (isTauri()) return tauriInvoke<void>("task_forget", { cwd, id });
  await devPost<unknown>("/api/task-forget", { cwd, id }, "Failed to forget the task");
}

export async function taskDismissPr(cwd: string, id: string, number: number): Promise<void> {
  if (isTauri()) return tauriInvoke<void>("task_dismiss_pr", { cwd, id, number });
  await devPost<unknown>("/api/task-dismiss-pr", { cwd, id, number }, "Failed to dismiss the pull request");
}

export async function worktreeAgentLock(cwd: string, path: string, active: boolean): Promise<AgentLockResult> {
  if (isTauri()) return tauriInvoke<AgentLockResult>("worktree_agent_lock", { cwd, path, active });
  const data = await devPost<AgentLockResult | { result?: AgentLockResult }>(
    "/api/worktree-agent-lock",
    { cwd, path, active },
    "Failed to lock the worktree",
  );
  return typeof data === "string" ? data : (data.result ?? "unchanged");
}
