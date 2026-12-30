/**
 * The reads of open PRs, merged: the 60 s poll (each repository's latest PRs)
 * and, on GitHub, the targeted reads: yours (gh_my_prs) and those of the tasks'
 * branches (gh_task_prs). Rows are per repository and url; a full row of a
 * targeted read replaces the poll's, a light search hit only says the PR is
 * yours to review or assigned to you. The merged PRs the read by branch finds
 * stay apart: `prs` is open ones only, so one that merges leaves it once.
 */
import type { ForgeName } from "../composables/forge/types";
import type { MyPrsRepo, TaskBranchPr } from "../utils/backend-my-prs";
import type { PullRequest } from "../utils/backend-pr";
import type { PrSource, WorkspacePr } from "./prDiff";
import type { WorkspacePolledRepo } from "./prFeedSink";

/** One repository of the 60 s poll (what useLaunchpadPrs().repos holds). */
export interface PolledRepoPrs {
  repoPath: string;
  repoName: string;
  forge?: ForgeName;
  prs: PullRequest[];
  error: string | null;
}

export interface PrRepoRead {
  repoPath: string;
  repoName: string;
  ok: boolean;
  error: string | null;
}

/** One repository's read by branch: its rows, or why there are none. */
export type BranchRead = { prs: readonly TaskBranchPr[] } | { error: string };

export interface MergedPrReads {
  /** Open ones only. */
  prs: WorkspacePr[];
  /** The merged PRs of the task branches, by repository; none for one whose branches were not read. */
  mergedPrs: Map<string, readonly TaskBranchPr[]>;
  repos: PrRepoRead[];
  polled: WorkspacePolledRepo[];
}

/**
 * What gh_my_prs answers for a repository with no GitHub origin (no remote, an
 * upstream only, a host gh does not know). The same text in commands/gh.rs and
 * dev-server.mjs. Nothing to read there: not a failed read, whatever the poll
 * says (it fails for the same reason).
 */
export const NO_GITHUB_ORIGIN = "No GitHub origin";

const withMe = (logins: string[], me: string) => (logins.includes(me) ? logins : [...logins, me]);

/**
 * `mine` is null when no targeted read ran (no GitHub repo, offline);
 * `authoredRepos`: those it was asked to list your PRs of; `byBranch`: the
 * repositories whose task branches were read.
 */
export function mergePrReads(
  poll: readonly PolledRepoPrs[],
  mine: readonly MyPrsRepo[] | null,
  me: string,
  authoredRepos: ReadonlySet<string>,
  byBranch: ReadonlyMap<string, BranchRead> = new Map(),
): MergedPrReads {
  const out: MergedPrReads = { prs: [], mergedPrs: new Map(), repos: [], polled: [] };
  for (const repo of poll) {
    const { repoPath, repoName, forge } = repo;
    const targeted = forge === "github" ? mine?.find((m) => m.repoPath === repoPath) : undefined;
    // A failed targeted read (no gh CLI, say) applies none of its lists: the poll alone, as before it.
    const read = targeted && targeted.error === null ? targeted : null;
    const authoredRead = !!read && authoredRepos.has(repoPath);
    const branches = byBranch.get(repoPath);
    const branchRows = branches && "prs" in branches ? branches.prs : null;
    const pollOk = repo.error === null;

    const polledRows = pollOk ? repo.prs : [];
    const polledUrls = new Set(polledRows.map((p) => p.url));
    const rows = new Map<string, PullRequest & { source: PrSource; headRefOid?: string }>(
      polledRows.map((p) => [p.url, { ...p, source: "poll" }]),
    );

    if (branchRows) {
      const merged = branchRows.filter((p) => p.state === "MERGED");
      out.mergedPrs.set(repoPath, merged);
      // The poll answered first: one that merged between the two is no longer open.
      for (const p of merged) rows.delete(p.url);
      for (const { mergedAt: _, ...p } of branchRows) if (p.state === "OPEN") rows.set(p.url, { ...p, source: "heavy" });
    }
    if (read) {
      // Full rows first, then `me`: a PR both asked of you and assigned keeps both.
      if (read.detailed) {
        for (const p of [...read.authored, ...read.reviewRequested, ...read.assigned]) rows.set(p.url, { ...rows.get(p.url), ...p, source: "heavy" });
      }
      const hits = [
        ["reviewRequested", read.reviewRequested],
        ["assignees", read.assigned],
      ] as const;
      for (const [field, list] of hits) {
        for (const hit of list) {
          const row = rows.get(hit.url) ?? { ...hit, source: "light" as const };
          rows.set(hit.url, me ? { ...row, [field]: withMe(row[field], me) } : row);
        }
      }
    }

    for (const p of rows.values()) {
      out.prs.push({
        ...p,
        repoPath,
        repoName,
        forge,
        // Your own PR's review fields only come with a full row or the authored list.
        reviewKnown: !!read && me !== "" && (p.author !== me || authoredRead || p.headRefOid !== undefined),
        onlyTargeted: !polledUrls.has(p.url),
      });
    }

    const branchError = branches && "error" in branches ? branches.error : null;
    const error = targeted?.error === NO_GITHUB_ORIGIN ? null : (repo.error ?? targeted?.error ?? branchError);
    out.repos.push({ repoPath, repoName, ok: error === null, error });
    const coverage =
      "poll" + (read ? `+search${authoredRead ? "+authored" : ""}${me ? "+me" : ""}` : "") + (branchRows ? "+branches" : "");
    out.polled.push({ repoPath, ok: pollOk, coverage });
  }
  return out;
}
