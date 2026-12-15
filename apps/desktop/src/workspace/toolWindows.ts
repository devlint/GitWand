/**
 * The v3 windows the tool rail opens (stash, tags, worktrees, submodules,
 * release notes): which one is open, on which folder, and what the workspace
 * does with their events. The folder is captured at open: selecting another
 * task meanwhile does not move a window that is already up.
 */
import { readonly, ref, type Ref } from "vue";
import type { LocaleKey } from "../locales/en";
import type { GitBranch } from "../utils/backend";
import type { WorktreeCreatedEvent } from "../components/WorktreeManager.vue";
import type { TerminalTab } from "../composables/useTerminalSessions";
import { tw } from "../utils/workspaceStrings";
import type { RailAction } from "./toolRail";
import type { TaskMode } from "./useTaskMode";
import type { Task } from "./useTasks";

export type WindowAction = Exclude<RailAction, "issue">;

export interface OpenWindow {
  action: WindowAction;
  /** The task's worktree: the window's `cwd`. */
  cwd: string;
  /** The task's repository. */
  repoPath: string;
  /** In the split pane beside its task (embedded), or the modal fallback when the pane had no room. */
  where: "pane" | "modal";
}

export interface ToolWindowDeps {
  /** Lists the task's repository again, and reloads the task's Files data if mounted. */
  refreshTask(path: string): void;
  /**
   * Selects a task (listing it first if needed); `tabHint` "setup" shows its
   * setup tab: `tabId` when the task has it, its newest setup tab otherwise.
   */
  selectTask(path: string, mode?: TaskMode, tabHint?: "setup", tabId?: number): void;
  /** Opens a folder (a submodule) as a repository of the workspace. */
  openRepository(path: string): void;
  loadBranches(repoPath: string): Promise<GitBranch[]>;
  /** Submodule path → new commits on its tracked branch. Network-bound: on open and on request only. */
  submoduleUpdates(cwd: string): Promise<Record<string, number>>;
  /** What follows a creation from the worktree manager (include warnings, the open flag, the setup run). */
  afterCreated(e: WorktreeCreatedEvent): void;
  /** The task listed at `path`, under any spelling of it. */
  taskAt(path: string): Task | null;
  /** The workspace's archive flow (its confirmation, teardown and unlock). */
  archive(task: Task): void;
  /** Why the archive would not run now (no registry id, another archive under way), or null. */
  archiveRefusal(task: Task): string | null;
  /** An error line of the workspace. */
  report(message: string): void;
  /** A window closed itself or was closed by a handler (not hidden by a task switch): the pane's view goes with it. */
  closed(w: OpenWindow): void;
}

/** The setup tab "Open the log" shows: `tabId` when the task has it, else its newest setup tab. */
export function setupTabOf<T extends Pick<TerminalTab, "id" | "type">>(tabs: readonly T[], tabId?: number): T | undefined {
  return (tabId !== undefined ? tabs.find((x) => x.id === tabId) : undefined) ?? [...tabs].reverse().find((x) => x.type === "setup");
}

/** The v3 label key (main locale) of each rail action, as App.vue / AppHeader.vue show them. */
export const RAIL_LABEL_KEY: Record<RailAction, LocaleKey> = {
  stash: "stash.title",
  tags: "tags.title",
  worktrees: "worktree.title",
  submodules: "submodule.title",
  issue: "createIssue.toolbarTitle",
  "release-notes": "dashboard.releaseNotes",
};

export function createToolWindows(deps: ToolWindowDeps) {
  const open = ref<OpenWindow | null>(null);
  /** The worktree manager's branches, loaded when it asks. */
  const branches = ref<GitBranch[]>([]);
  /** The submodule panel's update counts, loaded when it opens and when it asks. */
  const updates = ref<Record<string, number>>({});

  function show(action: WindowAction, task: Task, where: OpenWindow["where"] = "modal"): void {
    open.value = { action, cwd: task.path, repoPath: task.repoPath, where };
    branches.value = [];
    updates.value = {};
    if (action === "submodules") void refreshUpdates();
  }

  /** Closed by the user or a handler: `deps.closed` is told. */
  function close(): void {
    const w = open.value;
    open.value = null;
    if (w) deps.closed(w);
  }

  /** Taken off screen without closing (the pane switched task or view, or lost its room): nothing is told. */
  function hide(): void {
    open.value = null;
  }

  /** The current window's folder, for a call made on its behalf. */
  function cwd(): string | null {
    return open.value?.cwd ?? null;
  }

  async function loadBranches(): Promise<void> {
    const w = open.value;
    if (!w) return;
    let list: GitBranch[] = [];
    try {
      list = await deps.loadBranches(w.repoPath);
    } catch {
      // The manager keeps working without branches (its free-text field).
    }
    // A window closed or opened elsewhere meanwhile: not its branches.
    if (open.value === w) branches.value = list;
  }

  async function refreshUpdates(): Promise<void> {
    const w = open.value;
    if (!w) return;
    let found: Record<string, number> = {};
    try {
      found = await deps.submoduleUpdates(w.cwd);
    } catch {
      // Offline or no remote: no counts, as v3.
    }
    if (open.value === w) updates.value = found;
  }

  /** A window that sends the user to a task closes: the task is behind it. */
  function leaveTo(go: () => void): void {
    close();
    go();
  }

  const handlers = {
    stashRefresh(): void {
      const at = cwd();
      if (at !== null) deps.refreshTask(at);
    },
    tagsRefresh(): void {
      const at = cwd();
      if (at !== null) deps.refreshTask(at);
    },
    worktreeLoadBranches: loadBranches,
    worktreeOpenTab(path: string): void {
      leaveTo(() => deps.selectTask(path));
    },
    worktreeMergeBack(path: string): void {
      leaveTo(() => deps.selectTask(path, "integration"));
    },
    worktreeOpenSetupLog(path: string, tabId?: number): void {
      leaveTo(() => deps.selectTask(path, "session", "setup", tabId));
    },
    /**
     * The manager's removal, through the task's archive. The manager closes
     * first: the archive's own confirmation must not stack under it, and a
     * refusal goes to the workspace's error lines, which the window would hide.
     * Every refusal is said: the user asked for a removal and the window is gone.
     */
    worktreeRemove(path: string): void {
      const task = deps.taskAt(path);
      close();
      if (!task) return deps.report(tw("worktreeRemove.noTask", path));
      if (task.isMain) return deps.report(tw("worktreeRemove.main"));
      const why = deps.archiveRefusal(task);
      if (why !== null) deps.report(why);
      else deps.archive(task);
    },
    /** The task a setup retried from the manager runs under: its tab shows in that task. */
    worktreeSetupScope(path: string): string {
      return deps.taskAt(path)?.path ?? path;
    },
    worktreeCreated(e: WorktreeCreatedEvent): void {
      // Asked to open it (quick create): the new task is selected behind the window.
      if (e.open) close();
      deps.afterCreated(e);
    },
    submoduleOpenTab(path: string): void {
      leaveTo(() => deps.openRepository(path));
    },
    submoduleRefreshUpdates: refreshUpdates,
  };

  return {
    open: readonly(open) as Readonly<Ref<OpenWindow | null>>,
    branches: readonly(branches) as Readonly<Ref<GitBranch[]>>,
    updates: readonly(updates) as Readonly<Ref<Record<string, number>>>,
    show,
    close,
    hide,
    handlers,
  };
}

export type ToolWindows = ReturnType<typeof createToolWindows>;
