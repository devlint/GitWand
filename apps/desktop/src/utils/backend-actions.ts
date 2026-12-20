// backend-actions.ts — v4 Actions: IPC wrapper for run_actions_list, the .gitwand/actions/*.md of a task.
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).

import { isTauri, tauriInvoke, devFetch, DEV_SERVER } from "./backend-core";

export type RepoActionFileError = "badName" | "symlink" | "unreadable" | "tooLarge" | "notText";

export interface RepoActionFile {
  name: string;
  size: number;
  /** Lowercase hex SHA-256 of the bytes; set only with text. */
  hash: string | null;
  text: string | null;
  error: RepoActionFileError | null;
}

export interface RepoActionListing {
  /** The main worktree's canonical root: what the actions are trusted against. */
  repoRoot: string;
  files: RepoActionFile[];
  /** More than 50 files: the rest are not listed. */
  truncated: boolean;
}

/** The `.gitwand/actions/*.md` files of a task's worktree (never read through a link). */
export async function runActionsList(taskPath: string): Promise<RepoActionListing> {
  if (isTauri()) return tauriInvoke<RepoActionListing>("run_actions_list", { taskPath });
  const res = await devFetch(`${DEV_SERVER}/api/run-actions-list?${new URLSearchParams({ taskPath })}`);
  const data: unknown = await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `run actions list failed: ${res.status}`);
  return data as RepoActionListing;
}
