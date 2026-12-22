// backend-my-prs.ts — your open pull requests across the open repositories (v4 home screen).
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
