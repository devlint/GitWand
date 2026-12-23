/**
 * The v3 windows the tool rail opens (stash, tags, worktrees, submodules,
 * release notes): which one is open, on which folder, and what the workspace
 * does with their events. The folder is captured at open: selecting another
 * task meanwhile does not move a window that is already up. A pane window
 * that leaves the screen without closing is kept (its instance kept alive),
 * and its events still act on its own folder and window.
 */
import { computed, reactive, shallowRef, type Ref } from "vue";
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
  /** This open's own number: a window closed and opened again is a new one. */
  id: number;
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
  /** Opens a submodule, `path` in the checkout `cwd`, as a repository of the workspace. */
  openSubmodule(cwd: string, path: string): void;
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

/** The KeepAlive name of a pane window's instance: one per open, so a closed window's name leaves the cache. */
export function paneWindowName(w: OpenWindow): string {
  return `RailWindow${w.id}`;
}

/** How many hidden pane windows stay alive (the least recently shown goes first). */
export const KEPT_PANE_WINDOWS = 6;

export function createToolWindows(deps: ToolWindowDeps) {
  let seq = 0;
  /** The window on screen: in the pane, or the fallback modal. */
  const open = shallowRef<OpenWindow | null>(null);
  /**
   * The pane's windows still open, on screen or hidden (another task, another
   * view, no room): their instances are kept alive, so work in flight and
   * typed text survive. Closed ones leave the list (and the cache).
   */
  const kept = shallowRef<OpenWindow[]>([]);
  /** Each live window's branches (the worktree manager asks) and update counts (the submodule panel). */
  const extras = reactive(new Map<number, { branches: GitBranch[]; updates: Record<string, number> }>());
  const bound = new Map<number, Handlers>();

  const isLive = (w: OpenWindow) => open.value?.id === w.id || kept.value.some((k) => k.id === w.id);

  function drop(w: OpenWindow): void {
    kept.value = kept.value.filter((k) => k.id !== w.id);
    extras.delete(w.id);
    bound.delete(w.id);
  }

  function show(action: WindowAction, task: Task, where: OpenWindow["where"] = "modal"): void {
    const prev = open.value;
    if (where === "pane") {
      const again = kept.value.find((k) => k.action === action && k.cwd === task.path);
      if (again) {
        if (prev?.where === "modal") drop(prev);
        open.value = again;
        return;
      }
    }
    const w: OpenWindow = { id: ++seq, action, cwd: task.path, repoPath: task.repoPath, where };
    extras.set(w.id, { branches: [], updates: {} });
    if (where === "pane") kept.value = [...kept.value, w];
    // A modal replaced is gone for good; a pane window replaced stays kept.
    if (prev?.where === "modal") drop(prev);
    open.value = w;
    if (action === "submodules") void refreshUpdates(w);
  }

  /** Closed by the user or a handler (the window on screen by default): `deps.closed` is told, and its instance goes. */
  function close(w: OpenWindow | null = open.value): void {
    if (!w || !isLive(w)) return;
    if (open.value?.id === w.id) open.value = null;
    drop(w);
    deps.closed(w);
  }

  /** Taken off screen without closing (the pane switched task or view, or lost its room): nothing is told, a pane window is kept. */
  function hide(): void {
    const w = open.value;
    open.value = null;
    if (w?.where === "modal") drop(w);
  }

  /** The tasks still listed: the kept windows of the others go, untold (their views go with the task). */
  function forgetExcept(paths: readonly string[]): void {
    for (const w of kept.value) if (!paths.includes(w.cwd)) drop(w);
    const w = open.value;
    if (w?.where === "pane" && !paths.includes(w.cwd)) open.value = null;
  }

  /** The task's pane window for `action`, open (on screen or hidden), or null. */
  function paneWindowAt(path: string, action: WindowAction): OpenWindow | null {
    return kept.value.find((k) => k.action === action && k.cwd === path) ?? null;
  }

  async function loadBranches(w: OpenWindow): Promise<void> {
    let list: GitBranch[] = [];
    try {
      list = await deps.loadBranches(w.repoPath);
    } catch {
      // The manager keeps working without branches (its free-text field).
    }
    // A window closed meanwhile: not its branches.
    const x = extras.get(w.id);
    if (x) x.branches = list;
  }

  async function refreshUpdates(w: OpenWindow): Promise<void> {
    let found: Record<string, number> = {};
    try {
      found = await deps.submoduleUpdates(w.cwd);
    } catch {
      // Offline or no remote: no counts, as v3.
    }
    const x = extras.get(w.id);
    if (x) x.updates = found;
  }

  /**
   * The handlers of one window: they act on that window's folder and close
   * that window, whether it is on screen or kept hidden (an event that lands
   * after a task switch).
   */
  function bind(w: OpenWindow) {
    /** A window that sends the user to a task closes: the task is behind it. */
    const leaveTo = (go: () => void) => {
      close(w);
      go();
    };
    return {
      stashRefresh(): void {
        deps.refreshTask(w.cwd);
      },
      tagsRefresh(): void {
        deps.refreshTask(w.cwd);
      },
      worktreeLoadBranches: () => loadBranches(w),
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
        close(w);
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
        if (e.open) close(w);
        deps.afterCreated(e);
      },
      submoduleOpen(path: string): void {
        leaveTo(() => deps.openSubmodule(w.cwd, path));
      },
      submoduleRefreshUpdates: () => refreshUpdates(w),
    };
  }
  type Handlers = ReturnType<typeof bind>;

  /** One window's handlers, the same object for as long as it lives. */
  function handlersFor(w: OpenWindow): Handlers {
    let h = bound.get(w.id);
    if (!h) {
      h = bind(w);
      if (isLive(w)) bound.set(w.id, h);
    }
    return h;
  }

  /** A handler of the window on screen (nothing happens with none). */
  function onOpen<K extends keyof Handlers>(k: K): Handlers[K] {
    return ((...args: unknown[]) => {
      const w = open.value;
      if (w) return (handlersFor(w)[k] as (...a: unknown[]) => unknown)(...args);
    }) as Handlers[K];
  }
  /** The window on screen's handlers. */
  const handlers: Handlers = {
    stashRefresh: onOpen("stashRefresh"),
    tagsRefresh: onOpen("tagsRefresh"),
    worktreeLoadBranches: async () => {
      const w = open.value;
      if (w) await loadBranches(w);
    },
    worktreeOpenTab: onOpen("worktreeOpenTab"),
    worktreeMergeBack: onOpen("worktreeMergeBack"),
    worktreeOpenSetupLog: onOpen("worktreeOpenSetupLog"),
    worktreeRemove: onOpen("worktreeRemove"),
    worktreeSetupScope: (path) => deps.taskAt(path)?.path ?? path,
    worktreeCreated: onOpen("worktreeCreated"),
    submoduleOpen: onOpen("submoduleOpen"),
    submoduleRefreshUpdates: async () => {
      const w = open.value;
      if (w) await refreshUpdates(w);
    },
  };

  return {
    open: computed(() => open.value) as Readonly<Ref<OpenWindow | null>>,
    /** The pane windows open, shown or kept hidden. */
    kept: computed(() => kept.value) as Readonly<Ref<readonly OpenWindow[]>>,
    branches: computed(() => (open.value ? (extras.get(open.value.id)?.branches ?? []) : [])) as Readonly<Ref<GitBranch[]>>,
    updates: computed(() => (open.value ? (extras.get(open.value.id)?.updates ?? {}) : {})) as Readonly<Ref<Record<string, number>>>,
    branchesOf: (w: OpenWindow): GitBranch[] => extras.get(w.id)?.branches ?? [],
    updatesOf: (w: OpenWindow): Record<string, number> => extras.get(w.id)?.updates ?? {},
    show,
    close,
    hide,
    forgetExcept,
    paneWindowAt,
    handlersFor,
    handlers,
  };
}

export type ToolWindows = ReturnType<typeof createToolWindows>;
