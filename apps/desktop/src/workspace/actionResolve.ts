/**
 * actionResolve.ts: fills in an Action's variables from the task, its PR and its
 * checks. Reads only what the template uses, once each (the PR is looked up once
 * for both PR variables). A variable with nothing to fill refuses with the
 * matching `needs*` code; it never falls back to an empty value. Deps are
 * injected: tests never touch the network.
 */
import { ghBranchPr, ghPrChecks, ghPrComments, type PrReviewComment } from "../utils/backend-pr";
import { taskChanges, type TaskChanges } from "../utils/backend-task-changes";
import { gitRemoteInfo } from "../utils/backend";
import { ghJobLogTail } from "../utils/backend-actions";
import { sendableThreads } from "./agentReviewText";
import {
  INSTRUCTION_MAX,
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
  | "needsFailingChecks" | "needsComments" | "tooLong" | "failed";

export interface ResolveDeps {
  taskChanges: typeof taskChanges;
  isGithub(repoPath: string): Promise<boolean>;
  branchPr: typeof ghBranchPr;
  checks: typeof ghPrChecks;
  comments: typeof ghPrComments;
  jobLogTail: typeof ghJobLogTail;
}

export interface KnownFacts {
  prNumber?: number;
  /** The PR's URL: its owner/repo is the base repository a log may be read from. Without it no log is read. */
  prUrl?: string;
  failed?: readonly FailedCheck[];
  comments?: readonly PrReviewComment[];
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
  };
}

class Refuse extends Error {
  constructor(readonly refusal: ResolveRefusal, readonly detail?: string) {
    super(refusal);
  }
}

/** "owner/repo" (lowercase) of a GitHub-style URL, or null. */
function repoOfUrl(url: string): string | null {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}`.toLowerCase() : null;
  } catch {
    return null;
  }
}

function taskDisplayName(task: Task): string {
  return task.name || task.branch || task.path.split(/[\\/]/).filter(Boolean).pop() || "";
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
    if (used.has("branch") || needs("failingChecks", "prComments")) {
      if (!task.branch) throw new Refuse("needsBranch");
    }
    if (used.has("branch")) values.branch = task.branch;
    if (used.has("taskName")) values.taskName = taskDisplayName(task);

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

    if (needs("failingChecks", "prComments")) {
      let prNumber = known.prNumber;
      let prUrl = known.prUrl ?? "";
      const needPr = prNumber === undefined;
      const needFailed = used.has("failingChecks") && known.failed === undefined;
      const needComments = used.has("prComments") && known.comments === undefined;
      try {
        if (needPr || needFailed || needComments) {
          if (!(await deps.isGithub(task.repoPath))) throw new Refuse("needsGithub");
        }
        if (needPr) {
          const pr = await deps.branchPr(task.path, task.branch, "open");
          if (!pr) throw new Refuse("needsPr");
          prNumber = pr.number;
          prUrl = pr.url;
        }
        const number = prNumber as number;

        if (used.has("failingChecks")) {
          let failed = known.failed;
          if (failed === undefined) {
            const roll = ciRollup(await deps.checks(task.path, number));
            failed = roll.kind === "failing" ? roll.failed : [];
          }
          if (failed.length === 0) throw new Refuse("needsFailingChecks");
          const excerpts = await readExcerpts(failed, prUrl, task.path, deps);
          values.failingChecks = failingChecksSection({ number, branch: task.branch, failed, excerpts });
        }
        if (used.has("prComments")) {
          const comments = known.comments ?? (await deps.comments(task.path, number));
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
  const base = prUrl ? repoOfUrl(prUrl) : null;
  if (!base) return excerpts;
  const todo: Array<{ key: string; jobId: number }> = [];
  for (const c of failed) {
    if (todo.length >= LOGS_MAX) break;
    const jobId = c.url ? jobIdFromDetailsUrl(c.url) : null;
    if (jobId === null || repoOfUrl(c.url) !== base) continue;
    todo.push({ key: c.url || c.name, jobId });
  }
  await Promise.all(
    todo.map(async ({ key, jobId }) => {
      try {
        excerpts.set(key, ciLogExcerpt((await deps.jobLogTail(cwd, jobId)).text));
      } catch {
        excerpts.set(key, null);
      }
    }),
  );
  return excerpts;
}
