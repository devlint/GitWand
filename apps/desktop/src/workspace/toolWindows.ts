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
}

export interface ToolWindowDeps {
  /** Lists the task's repository again, and reloads the task's Files data if mounted. */
  refreshTask(path: string): void;
  /** Selects a task (listing it first if needed); `tabHint` "setup" shows its setup tab. */
  selectTask(path: string, mode?: TaskMode, tabHint?: "setup"): void;
  /** Opens a folder (a submodule) as a repository of the workspace. */
  openRepository(path: string): void;
  loadBranches(repoPath: string): Promise<GitBranch[]>;
  /** Submodule path → new commits on its tracked branch. Network-bound: on open and on request only. */
  submoduleUpdates(cwd: string): Promise<Record<string, number>>;
  /** What follows a creation from the worktree manager (include warnings, the open flag, the setup run). */
  afterCreated(e: WorktreeCreatedEvent): void;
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

  function show(action: WindowAction, task: Task): void {
    open.value = { action, cwd: task.path, repoPath: task.repoPath };
    branches.value = [];
    updates.value = {};
    if (action === "submodules") void refreshUpdates();
  }

  function close(): void {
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
    worktreeOpenSetupLog(path: string): void {
      leaveTo(() => deps.selectTask(path, "session", "setup"));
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
    handlers,
  };
}

export type ToolWindows = ReturnType<typeof createToolWindows>;
