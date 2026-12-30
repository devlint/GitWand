/**
 * The tool rail's actions: the v3 tools the workspace keeps one click away.
 * Pure: the component renders them, the palette reuses the list and icons.
 */
import type { ToolIconName } from "../components/icons/toolIcons";

export type RailAction = "stash" | "tags" | "worktrees" | "submodules" | "issue" | "release-notes";

export const RAIL_ACTIONS: readonly RailAction[] = [
  "stash", "tags", "worktrees", "submodules", "issue", "release-notes",
];

export const RAIL_ICON: Record<RailAction, ToolIconName> = {
  stash: "stash",
  tags: "tag",
  worktrees: "worktree",
  submodules: "submodule",
  issue: "issue",
  "release-notes": "release",
};

/** The views a task can show beside it, as toggles. Same disabled rule as the actions. */
export type RailView = "tree" | "pr" | "restore" | "guardrails" | "help";

export const RAIL_VIEWS: readonly RailView[] = ["tree", "pr", "restore", "guardrails", "help"];

/** The rail's upper group. Help is not in it: it sits at the bottom, after Search. */
export const RAIL_TOP_VIEWS: readonly RailView[] = RAIL_VIEWS.filter((v) => v !== "help");

export const RAIL_VIEW_ICON: Record<RailView, ToolIconName> = {
  tree: "tree", pr: "pr", restore: "restore", guardrails: "guardrails", help: "help",
};

export interface RailState {
  /** Why the actions cannot run (no task, unreadable worktree), or null. */
  disabledReason: string | null;
  /** The repository has a forge that can take an issue. */
  issueAvailable: boolean;
  /** An AI provider is set up: release notes are written by it (v3 hides the button otherwise). */
  releaseNotesAvailable: boolean;
}

/** The actions shown: all six, minus "issue" and "release-notes" when unavailable. */
export function visibleRailActions(s: RailState): RailAction[] {
  return RAIL_ACTIONS.filter(
    (a) => (a !== "issue" || s.issueAvailable) && (a !== "release-notes" || s.releaseNotesAvailable),
  );
}

/**
 * Why a view's tile cannot act, or null. The tree, PR, restore and guardrails views follow
 * the rail's reason (no task, unreadable worktree). Help reads no worktree: it
 * needs only a selected task, and with none it gives the rail's reason.
 */
export function viewDisabledReason(view: RailView, s: RailState, hasTask: boolean): string | null {
  if (view === "help") return hasTask ? null : s.disabledReason;
  return s.disabledReason;
}
