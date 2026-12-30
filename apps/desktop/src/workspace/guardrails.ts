/**
 * What a task lets its agents do with git, in words: the rules' short name,
 * the gaps the pane owns up to, and a refusal's sentence. Pure.
 */
import type { WorkspaceKey } from "../locales/workspace/en";
import type { GuardMove, GuardRefusal, GuardRules } from "../utils/backend-guardrails";

export const OPEN_RULES: Readonly<GuardRules> = Object.freeze({ push: "agent", commit: "agent" });

export const sameRules = (a: GuardRules, b: GuardRules): boolean => a.push === b.push && a.commit === b.commit;
export const holdsAnything = (r: GuardRules): boolean => !sameRules(r, OPEN_RULES);

/** The status bar's words for the rules; null when nothing is held. */
export function heldKey(r: GuardRules): WorkspaceKey | null {
  if (r.push === "blocked") return r.commit === "blocked" ? "guard.heldBoth" : "guard.heldPush";
  return r.commit === "blocked" ? "guard.heldCommit" : null;
}

/**
 * Where a held rule does not hold, as tried with the real CLIs (spike GR-1):
 * Vibe finds the system's git, so only its pushes are stopped (they fail in
 * git's own settings); Antigravity was not tried.
 */
export function gapKeys(rule: keyof GuardRules, windows: boolean): WorkspaceKey[] {
  return [
    ...(rule === "commit" ? (["guard.gapVibeCommit"] as const) : []),
    "guard.gapAntigravity",
    ...(windows ? (["guard.gapWindows"] as const) : []),
  ];
}

/** Why the guardrails refused to start an agent; null for any other error. The prefix is the backends'. */
export function guardRefusalDetail(message: string): string | null {
  return /^guardrails-refused: ([\s\S]+)$/.exec(message)?.[1] ?? null;
}

type Tw = (key: WorkspaceKey, ...args: (string | number)[]) => string;

/** What was noticed afterwards: commits, or a protected branch that moved. */
export function moveText(m: Pick<GuardMove, "branch" | "count">, tw: Tw): string {
  if (m.branch !== null) return tw("guard.movedBranch", m.branch);
  return m.count === 1 ? tw("guard.movedCommitOne") : tw("guard.movedCommitOther", m.count);
}

export const moveIds = (m: Pick<GuardMove, "from" | "to">): string => `${m.from.slice(0, 7)} → ${m.to.slice(0, 7)}`;

/** What was refused: `git push`, or the sentence for an alias. */
export function refusalText(r: Pick<GuardRefusal, "rule" | "command">, tw: Tw): string {
  return r.rule === "other" ? tw("guard.refusedOther") : tw("guard.refused", `git ${r.command}`);
}
