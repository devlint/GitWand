/**
 * actionResolve.ts: fills in an Action's variables from the task, its PR and its
 * checks. Reads only what the template uses, once each (the PR is looked up once
 * for both PR variables). A variable with nothing to fill refuses with the
 * matching `needs*` code; it never falls back to an empty value. Deps are
 * injected: tests never touch the network.
 */
import { ghBranchPr, ghPrChecks, ghPrComments, type PrReviewComment } from "../utils/backend-pr";
import { taskChanges, type TaskChanges } from "../utils/backend-task-changes";
import { getConflictedFiles, gitRemoteInfo } from "../utils/backend";
import { ghJobLogTail } from "../utils/backend-actions";
import { sendableThreads } from "./agentReviewText";
import { isCheckOnOtherCommit } from "../utils/ciChecks";
import { taskTitle } from "./taskLabel";
import {
  INSTRUCTION_MAX,
  conflictsSection,
  LOGS_MAX,
  THIRD_PARTY_VARIABLES,
  ciLogExcerpt,
  diffSection,
  expandVariables,
  failingChecksSection,
  jobIdFromDetailsUrl,
  prCommentsSection,
  usedVariables,
  type ActionVariable,
} from "./actionVariables";
import { ciRollup, type FailedCheck } from "./usePrStanding";
import type { Task } from "./useTasks";

export type ResolveRefusal =
  | "needsBranch" | "needsTarget" | "needsChanges" | "needsGithub" | "needsPr"
  | "needsFailingChecks" | "needsComments" | "needsConflicts" | "tooLong" | "failed";

export interface ResolveDeps {
  taskChanges: typeof taskChanges;
  isGithub(repoPath: string): Promise<boolean>;
  branchPr: typeof ghBranchPr;
  checks: typeof ghPrChecks;
  comments: typeof ghPrComments;
  jobLogTail: typeof ghJobLogTail;
  /** Optional: a caller without it gets the "no conflicted file" refusal for {conflictedFiles}. */
  conflicted?: typeof getConflictedFiles;
}

export interface KnownFacts {
  prNumber?: number;
  /** The PR's URL: its owner/repo is the base repository a log may be read from. Without it no log is read. */
  prUrl?: string;
  /** The PR's head commit, when the caller knows it: only checks on it count for {failingChecks}. */
  headSha?: string;
  failed?: readonly FailedCheck[];
  comments?: readonly PrReviewComment[];
  conflicted?: readonly string[];
}

export type Resolved =
  | { ok: true; text: string; thirdParty: boolean }
  | { ok: false; refusal: ResolveRefusal; detail?: string };

export function defaultResolveDeps(): ResolveDeps {
  return {
    taskChanges,
    isGithub: async (repoPath) => (await gitRemoteInfo(repoPath))?.provider === "github",
    branchPr: ghBranchPr,
    checks: ghPrChecks,
    comments: ghPrComments,
    jobLogTail: ghJobLogTail,
    conflicted: getConflictedFiles,
  };
}

class Refuse extends Error {
  constructor(readonly refusal: ResolveRefusal, readonly detail?: string) {
    super(refusal);
  }
}

/** Host and "owner/repo" (both lowercase) of a PR URL (`/owner/repo/pull/N`), or null. */
function prOrigin(url: string): { host: string; repo: string } | null {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    return parts.length >= 2 ? { host: u.host.toLowerCase(), repo: `${parts[0]}/${parts[1]}`.toLowerCase() } : null;
  } catch {
    return null;
  }
}

const JOB_PATH = /^\/([^/]+)\/([^/]+)\/actions\/runs\/\d+\/job\/\d+\/?$/;

/** True when `url` is exactly a job URL of the PR's own host and base repository. */
function isJobOfBase(url: string, base: { host: string; repo: string }): boolean {
  try {
    const u = new URL(url);
    const m = JOB_PATH.exec(u.pathname);
    return !!m && u.host.toLowerCase() === base.host && `${m[1]}/${m[2]}`.toLowerCase() === base.repo;
  } catch {
    return false;
  }
}

export async function resolveInstruction(
  template: string,
  task: Task,
  deps: ResolveDeps,
  known: KnownFacts = {},
): Promise<Resolved> {
  const used = usedVariables(template);
  const needs = (...v: ActionVariable[]) => v.some((x) => used.has(x));
  const values: Partial<Record<ActionVariable, string>> = {};
  try {
    if (used.has("branch") || needs("failingChecks", "prComments", "conflictedFiles")) {
      if (!task.branch) throw new Refuse("needsBranch");
    }
    if (used.has("branch")) values.branch = task.branch;
    if (used.has("taskName")) values.taskName = taskTitle(task);

    if (needs("target", "diff")) {
      let changes: TaskChanges;
      try {
        changes = await deps.taskChanges(task.path);
      } catch (e) {
        throw new Refuse("failed", e instanceof Error ? e.message : String(e));
      }
      if (!changes.target) throw new Refuse("needsTarget");
      if (used.has("target")) values.target = changes.target.ref;
      if (used.has("diff")) {
        if (!changes.mergeBase) throw new Refuse("needsTarget");
        if (changes.files.length === 0) throw new Refuse("needsChanges");
        if (!task.branch) throw new Refuse("needsBranch");
        values.diff = diffSection({
          branch: task.branch,
          target: changes.target.ref,
          mergeBase: changes.mergeBase,
          files: changes.files,
          truncated: changes.truncated,
        });
      }
    }

    if (used.has("conflictedFiles")) {
      let files = known.conflicted;
      if (files === undefined) {
        try {
          files = deps.conflicted ? await deps.conflicted(task.path) : [];
        } catch (e) {
          throw new Refuse("failed", e instanceof Error ? e.message : String(e));
        }
      }
      if (files.length === 0) throw new Refuse("needsConflicts");
      values.conflictedFiles = conflictsSection({ branch: task.branch, files });
    }

    if (needs("failingChecks", "prComments")) {
      let prNumber = known.prNumber;
      let prUrl = known.prUrl ?? "";
      let headSha = known.headSha ?? "";
      const needPr = prNumber === undefined;
      const needFailed = used.has("failingChecks") && known.failed === undefined;
      const needComments = used.has("prComments") && known.comments === undefined;
      try {
        if (needPr || needFailed || needComments) {
          if (!(await deps.isGithub(task.repoPath))) throw new Refuse("needsGithub");
        }
        if (needPr) {
          const pr = await deps.branchPr(task.repoPath, task.branch, "open");
          if (!pr) throw new Refuse("needsPr");
          prNumber = pr.number;
          prUrl = pr.url;
          headSha = pr.head_ref_oid;
        }
        const number = prNumber as number;

        if (used.has("failingChecks")) {
          let failed = known.failed;
          if (failed === undefined) {
            // Only the head's checks (as the PR pane counts them): a failure of an older commit is not this code's.
            // The backends already read the head's check runs; with no head known, every check counts.
            const checks = (await deps.checks(task.repoPath, number)).filter((c) => !isCheckOnOtherCommit(c, headSha));
            const roll = ciRollup(checks);
            failed = roll.kind === "failing" ? roll.failed : [];
          }
          if (failed.length === 0) throw new Refuse("needsFailingChecks");
          const excerpts = await readExcerpts(failed, prUrl, task.path, deps);
          values.failingChecks = failingChecksSection({ number, branch: task.branch, failed, excerpts });
        }
        if (used.has("prComments")) {
          const comments = known.comments ?? (await deps.comments(task.repoPath, number));
          const threads = sendableThreads(comments);
          if (threads.length === 0) throw new Refuse("needsComments");
          values.prComments = prCommentsSection({ number, branch: task.branch, threads });
        }
      } catch (e) {
        if (e instanceof Refuse) throw e;
        throw new Refuse("failed", e instanceof Error ? e.message : String(e));
      }
    }
  } catch (e) {
    if (e instanceof Refuse) return e.detail === undefined ? { ok: false, refusal: e.refusal } : { ok: false, refusal: e.refusal, detail: e.detail };
    throw e;
  }

  const text = expandVariables(template, values);
  if ([...text].length > INSTRUCTION_MAX) return { ok: false, refusal: "tooLong" };
  return { ok: true, text, thirdParty: THIRD_PARTY_VARIABLES.some((v) => used.has(v)) };
}

/**
 * Logs of the first LOGS_MAX failing checks that are jobs of the PR's own base
 * repository, read in parallel. A check pointing at another repository is never
 * read (its line stays, no excerpt); a failed read is a null excerpt.
 */
async function readExcerpts(
  failed: readonly FailedCheck[],
  prUrl: string,
  cwd: string,
  deps: ResolveDeps,
): Promise<Map<string, string | null>> {
  const excerpts = new Map<string, string | null>();
  const base = prUrl ? prOrigin(prUrl) : null;
  if (!base) return excerpts;
  const todo: Array<{ key: string; jobId: number }> = [];
  for (const c of failed) {
    if (todo.length >= LOGS_MAX) break;
    const jobId = c.url ? jobIdFromDetailsUrl(c.url) : null;
    if (jobId === null || !isJobOfBase(c.url, base)) continue;
    todo.push({ key: c.url || c.name, jobId });
  }
  await Promise.all(
    todo.map(async ({ key, jobId }) => {
      try {
        // A log read but empty has no excerpt to show: the key stays absent.
        const ex = ciLogExcerpt((await deps.jobLogTail(cwd, jobId)).text);
        if (ex !== null) excerpts.set(key, ex);
      } catch {
        excerpts.set(key, null);
      }
    }),
  );
  return excerpts;
}
