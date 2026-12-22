// The activity panel's wiring, apart from WorkspaceBody so it can be tested
// without mounting the shell: where a click on an entry goes, how an entry's
// title reads (here and on the home), how its task is labelled, and the Clear
// question. Lazy (workspace chunk).
import { t } from "../composables/useI18n";
import type { LocaleKey } from "../locales";
import type { FeedEntry, FeedKind } from "./activityFeed";
import { taskTitle } from "./taskLabel";
import type { ConfirmOptions } from "./useConfirmDialog";
import type { TaskGroup } from "./useTasks";
import { tw, twCount } from "../utils/workspaceStrings";

const AGENT_KINDS: ReadonlySet<FeedKind> = new Set<FeedKind>([
  "blocked", "your-turn", "agent-finished", "agent-failed", "bot-started", "bot-skipped",
]);

/** Pure. An agent event (Session mode); the rest are PR / CI events (Files mode). */
export function isAgentKind(kind: FeedKind): boolean {
  return AGENT_KINDS.has(kind);
}

export interface GoToEntryDeps {
  /** Marks the feed entry read. */
  markRead(id: string): void;
  /** Selects a task, in the row of `repoPath`. */
  select(path: string, repoPath: string): void;
  setMode(path: string, mode: "session" | "files"): void;
  tabBySession(sessionId: number): { scope: string; tab: { id: number } } | null;
  setActive(scope: string, tabId: number): void;
  /** Clears the tab's unread output mark. */
  markTabRead(scope: string, tabId: number): void;
  /** Closes the panel. */
  close(): void;
}

/**
 * A click on a row: the entry is read, its task selected in its repository's
 * row, in Session mode for an agent event (and the tab of its session, while
 * that tab is still open in this task) or Files mode for a PR / CI event; the
 * panel closes.
 */
export function createGoToEntry(deps: GoToEntryDeps): (e: FeedEntry) => void {
  return (e) => {
    deps.markRead(e.id);
    deps.select(e.taskPath, e.repoPath);
    const agent = isAgentKind(e.kind);
    deps.setMode(e.taskPath, agent ? "session" : "files");
    if (agent && e.sessionId !== undefined) {
      const at = deps.tabBySession(e.sessionId);
      if (at && at.scope === e.taskPath) {
        deps.setActive(at.scope, at.tab.id);
        deps.markTabRead(at.scope, at.tab.id);
      }
    }
    deps.close();
  };
}

/** The forge's review decisions, in the words the Launchpad's badges use. */
const DECISION: ReadonlyMap<string, LocaleKey> = new Map([
  ["APPROVED", "launchpad.prApproved"],
  ["CHANGES_REQUESTED", "launchpad.prChangesRequested"],
]);

/**
 * An entry's title as it is drawn. A review decision is stored with the
 * forge's code in front ("APPROVED — #12: …"): said in words here, an unknown
 * code left as it is.
 */
export function feedTitle(e: Pick<FeedEntry, "kind" | "title">): string {
  if (e.kind !== "review-decided") return e.title;
  const code = /^[A-Z_]+(?= )/.exec(e.title)?.[0] ?? "";
  const words = DECISION.get(code);
  return words ? t(words) + e.title.slice(code.length) : e.title;
}

/**
 * Pure. How a row names its task: the task's title and its repository (the
 * entry's repository when the worktree is listed under two), or, once the task
 * is gone, its folder name, marked gone.
 */
export function feedLabel(
  e: FeedEntry,
  groups: readonly TaskGroup[],
  join: (parts: readonly string[]) => string,
): { task: string; gone: boolean } {
  const holding = groups.filter((g) => g.tasks.some((t) => t.path === e.taskPath));
  const group = holding.find((g) => g.repoPath === e.repoPath) ?? holding[0];
  const task = group?.tasks.find((t) => t.path === e.taskPath);
  if (group && task) return { task: join([taskTitle(task), group.name]), gone: false };
  const trimmed = e.taskPath.replace(/[\\/]+$/, "");
  return { task: trimmed.split(/[\\/]/).pop() || e.taskPath, gone: true };
}

/**
 * Pure. The bell's count: unread entries whose task is open (feedLabel's
 * lookup: a task at that path in any group). A gone task's entries still list,
 * dimmed, but cannot be opened; they count again when the task comes back.
 */
export function openUnreadCount(entries: readonly FeedEntry[], groups: readonly TaskGroup[]): number {
  const open = new Set(groups.flatMap((g) => g.tasks.map((t) => t.path)));
  return entries.reduce((n, e) => n + (!e.read && open.has(e.taskPath) ? 1 : 0), 0);
}

/** Clear: asks first (with the count), clears only on yes. */
export async function confirmClear(deps: {
  count: number;
  confirm(options: ConfirmOptions): Promise<boolean>;
  clear(): void;
}): Promise<void> {
  const ok = await deps.confirm({
    title: tw("feed.clearTitle"),
    message: twCount(deps.count, "feed.clearMessageOne", "feed.clearMessageOther"),
    confirmLabel: tw("feed.clearConfirm"),
    danger: true,
  });
  if (ok) deps.clear();
}
