/**
 * botCiSource.ts: a task's PR CI, read on its own for the Bots (D8). It does
 * not go through the Launchpad poller or the notification settings, which gate
 * by level and filters, keep only the 10 newest PRs and live with the
 * workspace. GitHub only; existing commands only (`gh_branch_pr`,
 * `gh_pr_checks`, `git_remote_info`). The caller owns the cadence.
 */
import { ghBranchPr, ghPrChecks } from "../utils/backend-pr";
import { gitRemoteInfo } from "../utils/backend";
import { isCheckOnOtherCommit } from "../utils/ciChecks";
import { ciRollup, type CiRollup } from "./usePrStanding";
import type { Task } from "./useTasks";

export interface TaskCi {
  prNumber: number;
  prUrl: string;
  headSha: string;
  rollup: CiRollup;
}

export interface TaskCiSource {
  /** The open PR's CI on its head; null for a main or detached task, a repository that is not GitHub, no open PR, or any failure. */
  read(task: Task): Promise<TaskCi | null>;
}

/** How long "this repository is GitHub" is remembered. */
export const GITHUB_CACHE_MS = 10 * 60_000;

/** The text of a failure with any query string removed (a URL may carry a token). */
function safeMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/\?\S*/g, "?…");
}

export function createTaskCiSource(deps: {
  isGithub(repoPath: string): Promise<boolean>;
  branchPr: typeof ghBranchPr;
  checks: typeof ghPrChecks;
  now(): number;
}): TaskCiSource {
  // The in-flight or settled answer per repository: parallel reads share one call.
  const github = new Map<string, { at: number; value: Promise<boolean> }>();

  function isGithub(repoPath: string): Promise<boolean> {
    const hit = github.get(repoPath);
    const now = deps.now();
    if (hit && now - hit.at < GITHUB_CACHE_MS) return hit.value;
    const value = deps.isGithub(repoPath);
    const entry = { at: now, value };
    github.set(repoPath, entry);
    // A failure is not remembered.
    value.catch(() => {
      if (github.get(repoPath) === entry) github.delete(repoPath);
    });
    return value;
  }

  return {
    async read(task) {
      if (task.isMain || !task.branch) return null;
      try {
        if (!(await isGithub(task.repoPath))) return null;
        const pr = await deps.branchPr(task.repoPath, task.branch, "open");
        if (!pr) return null;
        const all = await deps.checks(task.repoPath, pr.number);
        const onHead = all.filter((c) => !isCheckOnOtherCommit(c, pr.head_ref_oid));
        return { prNumber: pr.number, prUrl: pr.url, headSha: pr.head_ref_oid, rollup: ciRollup(onHead) };
      } catch (e) {
        console.warn(`[bots] could not read the CI of ${task.branch}: ${safeMessage(e)}`);
        return null;
      }
    },
  };
}

export function defaultTaskCiSource(): TaskCiSource {
  return createTaskCiSource({
    isGithub: async (repoPath) => (await gitRemoteInfo(repoPath))?.provider === "github",
    branchPr: ghBranchPr,
    checks: ghPrChecks,
    now: () => Date.now(),
  });
}
