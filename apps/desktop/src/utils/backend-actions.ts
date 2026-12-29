// backend-actions.ts — v4 Actions: IPC wrapper for the .gitwand/actions and .gitwand/bots files of a task.
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).

import { isTauri, tauriInvoke, devFetch, DEV_SERVER, IPC_TIMEOUT } from "./backend-core";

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

/** The `.gitwand/bots/*.md` files of a task's worktree (never read through a link). */
export async function runBotsList(taskPath: string): Promise<RepoActionListing> {
  if (isTauri()) return tauriInvoke<RepoActionListing>("run_bots_list", { taskPath });
  const res = await devFetch(`${DEV_SERVER}/api/run-bots-list?${new URLSearchParams({ taskPath })}`);
  const data: unknown = await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `run bots list failed: ${res.status}`);
  return data as RepoActionListing;
}

/** Creates `.gitwand/bots/<name>` in a task's worktree. False: a file of that name exists, and is left as it is. */
export async function runBotCreate(taskPath: string, name: string, text: string): Promise<boolean> {
  if (isTauri()) return tauriInvoke<boolean>("run_bot_create", { taskPath, name, text });
  const res = await devFetch(`${DEV_SERVER}/api/run-bot-create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ taskPath, name, text }),
  });
  const data: unknown = await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `run bot create failed: ${res.status}`);
  return data === true;
}

/** The end of a GitHub Actions job log. */
export interface JobLogTail {
  text: string;
  /** The log was longer: `text` starts at the first full line of its last 64 KiB. */
  truncated: boolean;
}

/** The last 64 KiB of a GitHub Actions job's log, for a failing check's excerpt. */
export async function ghJobLogTail(cwd: string, jobId: number): Promise<JobLogTail> {
  if (isTauri()) return tauriInvoke<JobLogTail>("gh_job_log_tail", { cwd, jobId }, IPC_TIMEOUT.NETWORK);
  const res = await devFetch(`${DEV_SERVER}/api/gh-job-log-tail?${new URLSearchParams({ cwd, jobId: String(jobId) })}`);
  const data: unknown = await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `job log tail failed: ${res.status}`);
  return data as JobLogTail;
}
