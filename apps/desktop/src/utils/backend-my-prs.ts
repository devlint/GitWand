// backend-my-prs.ts — the workspace's own pull request reads: yours across the open repositories, and those of the tasks' branches.
// Imported only by the lazy home code, never re-exported from backend.ts (main-chunk budget).

import { devFetch, DEV_SERVER, IPC_TIMEOUT, isTauri, tauriInvoke } from "./backend-core";
import { wordRows } from "./repoRefusal";
import { prFromIpc, type IpcPullRequest, type PullRequest } from "./backend-pr";

export interface MyPrsRepo {
  repoPath: string;
  /** Your PRs, as full rows; read only for a repo in `taskRepos`. */
  authored: PullRequest[];
  /** Full rows when `detailed`. Otherwise light ones (`branch` "", heavy fields empty), except a kind whose list succeeded. */
  reviewRequested: PullRequest[];
  assigned: PullRequest[];
  /** The repo was in `taskRepos` and every list was read; false when one failed (`error`), the others still applied. */
  detailed: boolean;
  error: string | null;
}

type IpcMyPrsRepo = Omit<MyPrsRepo, "authored" | "reviewRequested" | "assigned"> & {
  authored: IpcPullRequest[];
  reviewRequested: IpcPullRequest[];
  assigned: IpcPullRequest[];
};

/** The targeted read of your PRs (GitHub, through gh): one entry per repo, in order. */
export async function ghMyPrs(repos: string[], taskRepos: string[]): Promise<MyPrsRepo[]> {
  let raw: IpcMyPrsRepo[];
  if (isTauri()) {
    raw = await tauriInvoke<IpcMyPrsRepo[]>("gh_my_prs", { repos, taskRepos }, IPC_TIMEOUT.NETWORK);
  } else {
    const res = await devFetch(`${DEV_SERVER}/api/gh-my-prs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repos, taskRepos }),
    });
    if (!res.ok) throw new Error(`gh my PRs failed: ${res.status}`);
    raw = (await res.json()) as IpcMyPrsRepo[];
  }
  return wordRows(raw).map((r) => ({
    ...r,
    authored: r.authored.map(prFromIpc),
    reviewRequested: r.reviewRequested.map(prFromIpc),
    assigned: r.assigned.map(prFromIpc),
  }));
}

/** An open or merged pull request found by its head name. */
export interface TaskBranchPr extends PullRequest {
  /** The commit it is at: the task's own work when that is the task's HEAD. */
  headRefOid: string;
  /** ISO 8601, null while open. */
  mergedAt: string | null;
}

type IpcTaskBranchPr = IpcPullRequest & { head_ref_oid: string; merged_at: string | null };

/** The pull requests headed by `branches` in one GitHub repository (through gh), at most 5 for each. */
export async function ghTaskPrs(cwd: string, branches: string[]): Promise<TaskBranchPr[]> {
  let raw: IpcTaskBranchPr[];
  if (isTauri()) {
    raw = await tauriInvoke<IpcTaskBranchPr[]>("gh_task_prs", { cwd, branches }, IPC_TIMEOUT.NETWORK);
  } else {
    const res = await devFetch(`${DEV_SERVER}/api/gh-task-prs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd, branches }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error ?? `gh task PRs failed: ${res.status}`);
    raw = body as IpcTaskBranchPr[];
  }
  return raw.map((r) => ({ ...prFromIpc(r), headRefOid: r.head_ref_oid, mergedAt: r.merged_at }));
}
