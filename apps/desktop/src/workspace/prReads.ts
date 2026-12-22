/**
 * The two reads of open PRs, merged: the 60 s poll (each repository's latest
 * PRs) and the targeted read of yours (gh_my_prs, GitHub only). Rows are per
 * repository and url; a full row of the targeted read replaces the poll's, a
 * light search hit only says the PR is yours to review or assigned to you.
 */
import type { ForgeName } from "../composables/forge/types";
import type { MyPrsRepo } from "../utils/backend-my-prs";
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

export interface MergedPrReads {
  prs: WorkspacePr[];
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

/** `mine` is null when no targeted read ran (no GitHub repo, offline). */
export function mergePrReads(
  poll: readonly PolledRepoPrs[],
  mine: readonly MyPrsRepo[] | null,
  me: string,
  taskRepos: ReadonlySet<string>,
): MergedPrReads {
  const out: MergedPrReads = { prs: [], repos: [], polled: [] };
  for (const repo of poll) {
    const { repoPath, repoName, forge } = repo;
    const targeted = forge === "github" ? mine?.find((m) => m.repoPath === repoPath) : undefined;
    // A failed targeted read (no gh CLI, say) applies none of its lists: the poll alone, as before it.
    const read = targeted && targeted.error === null ? targeted : null;
    const authoredRead = !!read && taskRepos.has(repoPath);
    const pollOk = repo.error === null;

    const polledRows = pollOk ? repo.prs : [];
    const polledUrls = new Set(polledRows.map((p) => p.url));
    const rows = new Map<string, PullRequest & { source: PrSource }>(
      polledRows.map((p) => [p.url, { ...p, source: "poll" }]),
    );

    if (read) {
      // Full rows first, then `me`: a PR both asked of you and assigned keeps both.
      if (read.detailed) {
        for (const p of [...read.authored, ...read.reviewRequested, ...read.assigned]) rows.set(p.url, { ...p, source: "heavy" });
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
        // Your own PR's review fields only come with the authored list.
        reviewKnown: !!read && me !== "" && (p.author !== me || authoredRead),
        onlyTargeted: !polledUrls.has(p.url),
      });
    }

    const error = targeted?.error === NO_GITHUB_ORIGIN ? null : (repo.error ?? targeted?.error ?? null);
    out.repos.push({ repoPath, repoName, ok: error === null, error });
    const coverage = read ? `poll+search${authoredRead ? "+authored" : ""}${me ? "+me" : ""}` : "poll";
    out.polled.push({ repoPath, ok: pollOk, coverage });
  }
  return out;
}
