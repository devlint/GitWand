/**
 * What a sidebar row says of its task's pull request: the number, where it is,
 * the state of its checks. Pure, over the home's join (`prsOfTask`) and its
 * classifier, so a row and the home never disagree. Null is "nothing known",
 * never "no pull request".
 */
import type { ForgeName } from "../composables/forge/types";
import { tw } from "../utils/workspaceStrings";
import { atHead, prsOfTask, taskPrCase, type TaskPrCase } from "./homeItems";
import type { WorkspacePr } from "./prDiff";
import type { MergedPrHint } from "./useMergedPrHints";
import type { Task, TaskGroup } from "./useTasks";

export type RowCi = "failing" | "running" | "passing";

export interface RowPr {
  number: number;
  url: string;
  forge?: ForgeName;
  state: "open" | "draft" | "merged";
  /** Null when the forge said nothing of the checks: not "passing". */
  ci: RowCi | null;
  case: TaskPrCase | null;
}

/** The PR store as the rows read it. */
export interface RowPrRead {
  prs: readonly WorkspacePr[];
  /** Your GitHub login, "" when unknown. */
  me: string;
  /** Online, and read at least once. */
  ready: boolean;
}

export function rollupToCi(rollup: string): RowCi | null {
  if (rollup === "FAILURE") return "failing";
  if (rollup === "PENDING") return "running";
  return rollup === "SUCCESS" ? "passing" : null;
}

/** `merged`: the merged-PR hint, which is for the task's own HEAD. */
export function rowPr(task: Task, group: TaskGroup, read: RowPrRead, merged: MergedPrHint | null): RowPr | null {
  const pr = read.ready ? prsOfTask(task, group, read.prs)[0] : undefined;
  // Away from the task's HEAD, a fork's pull request joins by its branch name only: the merged one is surer.
  if (pr && !(pr.crossRepo && merged && !atHead(pr.headRefOid, task))) {
    return {
      number: pr.number,
      url: pr.url,
      forge: pr.forge,
      state: pr.draft ? "draft" : "open",
      ci: rollupToCi(pr.checksRollup),
      case: taskPrCase(pr, pr.forge === "github" ? read.me : ""),
    };
  }
  return merged && { number: merged.number, url: merged.url, forge: "github", state: "merged", ci: null, case: null };
}

/** The chip in words, for its tooltip and for assistive tech. */
export function rowPrText(pr: RowPr): string {
  if (pr.state === "merged") return tw("row.prMerged", pr.number);
  return [
    tw(pr.state === "draft" ? "row.prDraft" : "row.prOpen", pr.number),
    pr.ci && tw(`row.ci.${pr.ci}`),
    pr.case && pr.case !== "ci" && tw(`row.prCase.${pr.case}`),
  ]
    .filter(Boolean)
    .join(" · ");
}
