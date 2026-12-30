// backend-task-changes.ts — what a task changed since it left its target branch (v4 Files mode).
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).

import { devFetch, DEV_SERVER, isTauri, tauriInvoke } from "./backend-core";
import type { GitDiff } from "./backend";

export type TargetSource = "stack-parent" | "created-from" | "default-branch" | "upstream" | "none";

export interface TaskTarget {
  ref: string;
  source: TargetSource;
}

export interface TaskChangedFile {
  path: string;
  /** Set for a rename (status `R`). */
  oldPath: string | null;
  /** Added, modified, deleted, renamed (a copy is an addition) or type-changed. */
  status: "A" | "M" | "D" | "R" | "T";
  additions: number;
  deletions: number;
  binary: boolean;
  /** Also differs in the index or the working tree (not only committed). */
  uncommitted: boolean;
  conflicted: boolean;
}

export interface TaskChanges {
  target: TaskTarget | null;
  mergeBase: string | null;
  /**
   * The commit the rows were diffed against: the merge-base, or `HEAD` when only
   * the uncommitted changes are listed; null for an unborn `HEAD`.
   */
  diffBase: string | null;
  files: TaskChangedFile[];
  /** The list was cut at the 5,000-file cap. */
  truncated: boolean;
  uncommittedOnly: boolean;
  /** `no-target`, `detached` or `no-merge-base`, when `uncommittedOnly`. */
  reason: string | null;
}

async function devGet<T>(route: string, params: Record<string, string>, what: string): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}?${new URLSearchParams(params)}`, { method: "GET" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `${what}: ${res.status}`);
  return data as T;
}

/** The files the task changed against its target, plus what is uncommitted. */
export async function taskChanges(cwd: string): Promise<TaskChanges> {
  if (isTauri()) return tauriInvoke<TaskChanges>("task_changes", { cwd });
  return devGet<TaskChanges>("/api/task-changes", { cwd }, "Failed to read the task changes");
}

/** One file's diff between `mergeBase` and the working tree; `oldPath` follows a rename. */
export async function taskFileDiff(
  cwd: string,
  path: string,
  mergeBase: string,
  oldPath?: string,
): Promise<GitDiff> {
  if (isTauri()) {
    return tauriInvoke<GitDiff>("task_file_diff", { cwd, path, mergeBase, oldPath: oldPath || null });
  }
  const params: Record<string, string> = { cwd, path, mergeBase };
  if (oldPath) params.oldPath = oldPath;
  return devGet<GitDiff>("/api/task-file-diff", params, "Failed to read the file diff");
}
