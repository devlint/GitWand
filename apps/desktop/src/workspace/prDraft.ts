/**
 * The "Open the PR" form of the Integration mode: what it is prefilled with,
 * its per-task state while the mode stays mounted, and the text of the merge
 * confirmation.
 */
import { reactive } from "vue";
import { gitExec } from "../utils/backend";
import { tw } from "../utils/workspaceStrings";
import type { MergeMethod } from "./useIntegrationActions";
import type { MergePlan } from "./integrationTarget";
import type { RefStanding } from "../utils/backend-integration";
import type { PrStanding } from "./usePrStanding";
import type { PushStanding } from "./pushStanding";

/** One commit gives its subject as the title; several give the label. The body lists the subjects, oldest first. */
export function prefill(subjects: readonly string[], label: string): { title: string; body: string } {
  return {
    title: subjects.length === 1 ? subjects[0] : label,
    body: subjects.map((s) => `- ${s}`).join("\n"),
  };
}

/**
 * The subjects of the commits the task adds on `baseRef` (oldest first, merge
 * commits left out). A base starting with "-" would be read by git as an
 * option: refused before any spawn. A failing `git log` throws.
 */
export async function readSubjects(cwd: string, baseRef: string, exec: typeof gitExec = gitExec): Promise<string[]> {
  if (!baseRef || baseRef.startsWith("-")) throw new Error(`Invalid base ref: ${baseRef}`);
  const r = await exec(cwd, ["log", "--reverse", "--no-merges", "--format=%s", `${baseRef}..HEAD`]);
  if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `git log exited with ${r.exitCode}`);
  return r.stdout.split("\n").filter((s) => s !== "");
}

/**
 * The PR's base: the branch the task merges from, by name. A local branch is its own
 * name, a remote-tracking ref loses its remote ("origin/release/1.0" is "release/1.0");
 * a tag or an id is no branch, null (no PR can target it).
 */
export function prBaseOf(plan: MergePlan, s: Pick<RefStanding, "localBranch" | "remote">): string | null {
  if (s.localBranch) return plan.ref;
  if (s.remote && plan.ref.startsWith(`${s.remote}/`)) return plan.ref.slice(s.remote.length + 1) || null;
  return null;
}

/**
 * What step 2 offers below the PR line when no PR is open (none, or a closed one):
 * the form; "push-first" while the branch is not published with nothing unpushed;
 * "not-branch" for a target that is no branch. Null: an open / draft / merged PR,
 * no target, or nothing read yet. The mode (prefill) and the step (render) both read it.
 */
export type FormAvailability = "form" | "push-first" | "not-branch" | null;

export function formAvailability(i: {
  pr: PrStanding;
  push: PushStanding | null;
  hasTarget: boolean;
  base: string | null;
}): FormAvailability {
  const noOpenPr = i.pr.kind === "none" || (i.pr.kind === "pr" && i.pr.state === "closed");
  if (!noOpenPr || !i.hasTarget || !i.push) return null;
  if (i.base === null) return "not-branch";
  return i.push.kind === "up-to-date" ? "form" : "push-first";
}

export interface PrFormState {
  title: string;
  body: string;
  draft: boolean;
  /** The user typed in the form: the prefill no longer overwrites it. */
  edited: boolean;
}

/** One form per task path, the same reactive object each time; not persisted. */
export function createPrForms(): { of(taskPath: string): PrFormState } {
  const forms = new Map<string, PrFormState>();
  return {
    of(taskPath) {
      let form = forms.get(taskPath);
      if (!form) {
        form = reactive({ title: "", body: "", draft: false, edited: false });
        forms.set(taskPath, form);
      }
      return form;
    },
  };
}

/** The merge confirmation: names the PR's own base (not the task's target), its number and the method. */
export function mergeConfirmMessage(i: { number: number; base: string; method: MergeMethod }): {
  title: string;
  message: string;
  confirmLabel: string;
} {
  return {
    title: tw("integration.mergeConfirmTitle"),
    // A sentence per method: the option's label ("Squash and merge") does not read inside one.
    message: tw(`integration.mergeConfirmMessage.${i.method}`, i.number, i.base),
    confirmLabel: tw("integration.mergeConfirm"),
  };
}
