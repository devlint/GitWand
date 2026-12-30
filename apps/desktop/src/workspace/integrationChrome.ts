// integrationChrome.ts — what Integration mode's chrome says, as facts and keys (v4 visual language).
// Pure: no Vue, no strings. The template maps these to classes and `tw()` keys.

import type { RefStanding } from "../utils/backend-integration";
import type { PushStanding } from "./pushStanding";
import type { PrStanding } from "./usePrStanding";

/** What step 1 can say from the snapshot (computed by IntegrationMode). */
export type Step1Fact = "unknown" | "blocked" | "merging" | "behind" | "up-to-date";
/** done: green check; current: warm card, its action primary; open: plain card; later: not available yet. */
export type StepState = "done" | "current" | "open" | "later";

type Raw = StepState | "todo";

/** A step is never `done` because of something the mode did not read. */
export function stepStates(f: {
  step1: Step1Fact;
  push: PushStanding | null;
  pr: PrStanding;
}): [StepState, StepState, StepState] {
  const { step1, push, pr } = f;
  const prState = pr.kind === "pr" ? pr.state : null;

  const s1: Raw = step1 === "merging" || step1 === "behind" ? "todo" : step1 === "up-to-date" ? "done" : "open";

  // Done only when both halves were read: the branch is pushed AND its PR is open or merged.
  // An unreadable forge (no gh, or a failed read) says nothing about the PR, so step 2 stays to do.
  let s2: Raw;
  if (push === null || pr.kind === "loading") s2 = "open";
  else if (push.kind === "up-to-date" && (prState === "open" || prState === "merged")) s2 = "done";
  else s2 = "todo";

  // Unreadable forge: a plain card, not "later" — a "not yet" card that cannot say why would mislead.
  let s3: Raw;
  if (pr.kind === "loading" || pr.kind === "unavailable") s3 = "open";
  else if (prState === "open" || prState === "merged") s3 = "todo";
  else s3 = "later";

  const raw: [Raw, Raw, Raw] = [s1, s2, s3];
  // A merge in progress is finished first (one warm card, Finish its primary), even on a merged PR.
  // Otherwise, after a merged PR the remaining action is Archive: an update or a push is not the next step.
  const current = step1 === "merging" ? 0 : prState === "merged" ? 2 : raw.indexOf("todo");
  return raw.map((r, i): StepState => {
    if (r !== "todo") return r;
    return i === current ? "current" : "open";
  }) as [StepState, StepState, StepState];
}

/**
 * Why step 3 is "later", as a key: no PR, or a closed one. Null otherwise — a draft's body already
 * says why, and an unreadable forge makes step 3 "open", not "later" (`stepStates`).
 */
export function step3LaterKey(pr: PrStanding): "integration.step3Later" | null {
  if (pr.kind === "none") return "integration.step3Later";
  if (pr.kind === "pr" && pr.state === "closed") return "integration.step3Later";
  return null;
}

/** The chip's colour family for the branch's PR. */
export function prChipTone(state: "open" | "draft" | "closed" | "merged"): "open" | "draft" | "closed" | "merged" {
  return state;
}

/** The rows of "Where the branch stands"; null when the standing is not known. */
export function standingRows(s: {
  branch: string;
  ref: string;
  standing: Pick<RefStanding, "ahead" | "behind"> | null;
}):
  | null
  | { kind: "same"; ref: string }
  | { kind: "lanes"; task: { name: string; ahead: number }; target: { name: string; behind: number } } {
  if (!s.standing) return null;
  const { ahead, behind } = s.standing;
  if (ahead === 0 && behind === 0) return { kind: "same", ref: s.ref };
  return { kind: "lanes", task: { name: s.branch, ahead }, target: { name: s.ref, behind } };
}
