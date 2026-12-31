/**
 * What a task lets its agents do, in words: the rules' short name, the gaps
 * the pane owns up to, a refusal's sentence, and what is typed made a rule. Pure.
 */
import type { WorkspaceKey } from "../locales/workspace/en";
import type { GuardCommand, GuardMove, GuardRefusal, GuardRules } from "../utils/backend-guardrails";

export const OPEN_RULES: Readonly<GuardRules> = Object.freeze({ push: "agent", commit: "agent" });

const lists = (r: GuardRules) => JSON.stringify([r.paths ?? [], (r.deny ?? []).map((c) => [c.match, c.text])]);
export const sameRules = (a: GuardRules, b: GuardRules): boolean => a.push === b.push && a.commit === b.commit && lists(a) === lists(b);
/** What can become every task's default: paths are one task's. */
export const withoutPaths = ({ paths: _, ...rules }: GuardRules): GuardRules => rules;
/** Rules only Claude Code asks about. */
export const decides = (r: GuardRules): boolean => !!r.paths?.length || !!r.deny?.length;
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
export function gapKeys(rule: "push" | "commit", windows: boolean): WorkspaceKey[] {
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

/** The status bar's words for all the rules, in order. */
export function heldParts(r: GuardRules, tw: Tw): string[] {
  const git = heldKey(r);
  return [
    ...(git ? [tw(git)] : []),
    ...(r.paths?.length ? [tw("guard.heldPaths", r.paths.length)] : []),
    ...(r.deny?.length ? [tw("guard.heldCommands", r.deny.length)] : []),
  ];
}

const MAX_CHARS = 500;
export const MAX_PATHS = 20;
export const MAX_COMMANDS = 50;
/** What the backends refuse in a rule (`is_hidden`): control and bidirectional characters, the invisible tag block. */
const HIDDEN = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u;
export type RuleError = Extract<WorkspaceKey, `guard.error${string}`>;
const textError = (text: string): RuleError | null => (HIDDEN.test(text) ? "guard.errorHidden" : [...text].length > MAX_CHARS ? "guard.errorLong" : null);

/**
 * A path as typed or pasted, made the rule the backends take: from the task's
 * root (`root`: its folder, which a pasted absolute path loses), with `/`.
 */
export function pathRule(typed: string, root: string, have: readonly string[]): { rule: string } | { error: RuleError } {
  let text = typed.trim().replaceAll("\\", "/");
  const base = `${root.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
  if (text.startsWith(base)) text = text.slice(base.length);
  const error = textError(text);
  if (error) return { error };
  const parts = text.split("/").filter((p) => p !== "" && p !== ".");
  const first = parts[0] ?? "";
  if (/^(\/|~|[A-Za-z]:)/.test(text) || parts.includes("..") || first === "" || first.endsWith(":") || /^\.git$/i.test(first)) return { error: "guard.errorPath" };
  const rule = parts.join("/") + (text.endsWith("/") ? "/" : "");
  if (have.some((p) => p.replace(/\/$/, "") === rule.replace(/\/$/, ""))) return { error: "guard.errorTwice" };
  return have.length >= MAX_PATHS ? { error: "guard.errorMany" } : { rule };
}

export function commandRule(typed: string, match: GuardCommand["match"], have: readonly GuardCommand[]): { rule: GuardCommand } | { error: RuleError } {
  const text = typed.trim();
  const error = text === "" ? "guard.errorEmpty" : textError(text);
  if (error) return { error };
  if (have.some((c) => c.match === match && c.text === text)) return { error: "guard.errorTwice" };
  return have.length >= MAX_COMMANDS ? { error: "guard.errorMany" } : { rule: { match, text } };
}

/** `file` (from the task's root) is not one the task may change. As `is_within` in the backends. */
export function isOutside(file: string, paths: readonly string[] | null | undefined): boolean {
  if (!paths?.length) return false;
  return !paths.some((p) => {
    const bare = p.replace(/\/$/, "");
    return file === bare || file.startsWith(`${bare}/`);
  });
}

/** What was refused: `git push`, the file, the rule, or the sentence for an alias. */
export function refusalText(r: Pick<GuardRefusal, "rule" | "command">, tw: Tw): string {
  if (r.rule === "paths" || r.rule === "deny") {
    if (r.command === "") return tw("guard.refusedUnread");
    return tw(r.rule === "paths" ? "guard.refusedPath" : "guard.refusedCommand", r.command);
  }
  return r.rule === "other" ? tw("guard.refusedOther") : tw("guard.refused", `git ${r.command}`);
}
