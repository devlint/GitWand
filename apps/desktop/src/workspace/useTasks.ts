import { computed, effectScope, ref, watch, type ComputedRef, type Ref } from "vue";
import { gitWorktreeList, type WorktreeEntry } from "../utils/backend";
import { tw } from "../utils/workspaceStrings";
import { useRepoTabs } from "../composables/useRepoTabs";
import { useTerminalSessions } from "../composables/useTerminalSessions";
import { samePath } from "./paths";

export interface Task {
  repoPath: string;
  path: string;
  /** Branch name; empty when the worktree is detached (the row shows the short head). */
  branch: string;
  head: string;
  isMain: boolean;
  isLocked: boolean;
  error: string | null;
}

export interface TaskGroup {
  repoPath: string;
  name: string;
  tasks: Task[];
}

export const SELECTED_TASK_KEY = "gitwand-workspace-selected-task";

/** What both backends put in `branch` for a detached HEAD. */
const DETACHED_BRANCH = "(detached HEAD)";

/** Pure. Bare and prunable entries are left out; main first, then the listing's order. */
export function tasksFromWorktrees(repoPath: string, entries: WorktreeEntry[]): Task[] {
  const tasks: Task[] = entries
    .filter((e) => !e.is_bare && !e.is_prunable)
    .map((e) => ({
      repoPath,
      // Keep the main task on the tab's spelling (git may add a trailing
      // slash, or print forward slashes on Windows).
      path: e.is_main && samePath(e.path, repoPath) ? repoPath : e.path,
      branch: e.branch === DETACHED_BRANCH ? "" : e.branch,
      head: e.head,
      isMain: e.is_main,
      isLocked: e.is_locked,
      error: null,
    }));
  return [...tasks.filter((t) => t.isMain), ...tasks.filter((t) => !t.isMain)];
}

/** Pure. The task shown for a repository whose listing failed or is empty. */
export function fallbackTask(repoPath: string, error: string | null): Task {
  return { repoPath, path: repoPath, branch: "", head: "", isMain: true, isLocked: false, error };
}

function isFallback(t: Task): boolean {
  return samePath(t.path, t.repoPath) && t.isMain && t.branch === "" && t.head === "";
}

/**
 * Pure. `wanted` if it is still there; else the main task of `wantedRepo` if
 * that repository is still open; else the first task; else null.
 */
export function resolveSelection(
  groups: TaskGroup[],
  wanted: string | null,
  wantedRepo: string | null,
): string | null {
  const all = groups.flatMap((g) => g.tasks);
  if (wanted && all.some((t) => t.path === wanted)) return wanted;
  if (wantedRepo) {
    const group = groups.find((g) => g.repoPath === wantedRepo);
    const main = group?.tasks.find((t) => t.isMain) ?? group?.tasks[0];
    if (main) return main.path;
  }
  return all[0]?.path ?? null;
}

/** Pure. Paths present in `before` and absent from `after`. */
export function goneTasks(before: TaskGroup[], after: TaskGroup[]): string[] {
  const kept = new Set(after.flatMap((g) => g.tasks.map((t) => t.path)));
  return before.flatMap((g) => g.tasks.map((t) => t.path)).filter((p) => !kept.has(p));
}

export function createTasks(deps: {
  repos: Ref<readonly { path: string; name: string }[]>;
  list: (repoPath: string) => Promise<WorktreeEntry[]>;
  disposeScope: (path: string) => Promise<void>;
  /** Whether terminal tabs are listed under `path` (their sessions must not be closed by a re-spelling). */
  hasSessions: (path: string) => boolean;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** Shown as the main task's error when a listing has no usable entry (translated by the caller). */
  emptyMessage: () => string;
}): {
  groups: Ref<TaskGroup[]>;
  selected: ComputedRef<Task | null>;
  /**
   * `refresh: false` when the task's repository has just been listed (default:
   * list it again). `repoPath`: the group the path was picked in, for a
   * worktree two open repositories list (default: the first that lists it).
   */
  select(path: string, opts?: { refresh?: boolean; repoPath?: string }): void;
  /**
   * Lists `repoPath` again. Resolves once the repository's latest listing has
   * been applied (or has failed): a refresh superseded by a later one waits
   * for it, so the groups read after `await refresh(r)` hold that listing.
   * Resolves at once for a repository that is not open, or closed meanwhile.
   */
  refresh(repoPath: string): Promise<void>;
  refreshAll(): Promise<void>;
  /** Stops following `deps.repos` (tests, teardown). */
  stop(): void;
} {
  const { repos, list, disposeScope, hasSessions, storage, emptyMessage } = deps;
  // Detached: the singleton outlives the component that happens to build it first.
  const scope = effectScope(true);

  const groups = ref<TaskGroup[]>([]);
  /** What the user chose (or the last resolved choice); survives until its repository is listed. */
  const wanted = ref<string | null>(readStored());
  const wantedRepo = ref<string | null>(null);
  /** Latest refresh number per repository: an older answer is dropped. */
  const latest = new Map<string, number>();
  /** The refresh number whose listing was last applied (or failed), per repository. */
  const applied = new Map<string, number>();
  /** Superseded refreshes, waiting for the repository's latest listing to be applied. */
  const waiting = new Map<string, Array<() => void>>();
  let counter = 0;

  /** The latest listing of `repoPath` has been applied (or failed): release the superseded refreshes. */
  function settled(repoPath: string) {
    const n = latest.get(repoPath);
    if (n !== undefined) applied.set(repoPath, n);
    const done = waiting.get(repoPath) ?? [];
    waiting.delete(repoPath);
    for (const resolve of done) resolve();
  }

  /** `repoPath` was closed: whatever waits for it is released. */
  function forget(repoPath: string) {
    latest.delete(repoPath);
    applied.delete(repoPath);
    const done = waiting.get(repoPath) ?? [];
    waiting.delete(repoPath);
    for (const resolve of done) resolve();
  }

  function readStored(): string | null {
    try {
      return storage.getItem(SELECTED_TASK_KEY);
    } catch {
      return null;
    }
  }

  function persist(path: string | null) {
    try {
      if (path === null) storage.removeItem(SELECTED_TASK_KEY);
      else storage.setItem(SELECTED_TASK_KEY, path);
    } catch {
      /* storage unavailable: the selection just does not survive a restart */
    }
  }

  /** The group listing `path`: `repo` when it does (a worktree two repositories list), else the first. */
  function groupOf(path: string, repo: string | null | undefined): TaskGroup | undefined {
    const lists = (g: TaskGroup) => g.tasks.some((t) => t.path === path);
    return groups.value.find((g) => g.repoPath === repo && lists(g)) ?? groups.value.find(lists);
  }

  const selected = scope.run(() =>
    computed<Task | null>(() => {
      const path = resolveSelection(groups.value, wanted.value, wantedRepo.value);
      if (path === null) return null;
      return groupOf(path, wantedRepo.value)?.tasks.find((t) => t.path === path) ?? null;
    }),
  )!;

  /** Settles the choice once every open repository has been listed, so a half-loaded list never overwrites it. */
  function commitSelection() {
    const open = repos.value;
    if (open.length === 0 || !open.every((r) => groups.value.some((g) => g.repoPath === r.path))) return;
    // A stored choice that is not listed (yet) while a repository has only a
    // fallback task (its listing failed): keep the stored path, it may come back.
    const gs = groups.value;
    const wantedListed = wanted.value !== null && gs.some((g) => g.tasks.some((t) => t.path === wanted.value));
    if (wanted.value !== null && !wantedListed && gs.some((g) => g.tasks.every(isFallback))) return;
    const path = resolveSelection(groups.value, wanted.value, wantedRepo.value);
    if (path === null) return;
    const repo = groupOf(path, wantedRepo.value)?.repoPath ?? null;
    wanted.value = path;
    wantedRepo.value = repo;
    persist(path);
  }

  /** Puts `byRepo` in the order of the open repositories. */
  function setGroups(byRepo: Map<string, TaskGroup>) {
    groups.value = repos.value.flatMap((r) => {
      const g = byRepo.get(r.path);
      return g ? [{ ...g, name: r.name }] : [];
    });
  }

  async function disposeAll(paths: string[]) {
    const results = await Promise.allSettled(paths.map((p) => disposeScope(p)));
    results.forEach((r, i) => {
      if (r.status === "rejected") console.warn(`workspace: could not close the sessions of ${paths[i]}`);
    });
  }

  async function refresh(repoPath: string): Promise<void> {
    if (!repos.value.some((r) => r.path === repoPath)) return;
    const mine = ++counter;
    latest.set(repoPath, mine);
    let tasks: Task[];
    /** Set when the listing failed (message) or had no usable entry (null). */
    let failure: string | null | undefined;
    try {
      tasks = tasksFromWorktrees(repoPath, await list(repoPath));
      if (tasks.length === 0) failure = null;
    } catch (e) {
      tasks = [];
      failure = e instanceof Error ? e.message : String(e);
    }
    // The repository was closed meanwhile: nothing to apply.
    if (!repos.value.some((r) => r.path === repoPath)) return;
    // Superseded by a later refresh: resolve with it, once the latest listing
    // is applied (at once if it already is), so whoever awaits this refresh
    // reads the groups with that listing in them.
    if (latest.get(repoPath) !== mine) {
      if (applied.get(repoPath) === latest.get(repoPath)) return;
      return new Promise<void>((resolve) => {
        const list = waiting.get(repoPath) ?? [];
        list.push(resolve);
        waiting.set(repoPath, list);
      });
    }

    if (failure !== undefined) {
      // A failed listing never closes sessions: keep what an earlier listing
      // gave, flag its main task, dispose nothing, leave the selection alone.
      const existing = groups.value.find((g) => g.repoPath === repoPath)?.tasks ?? [];
      if (!existing.some((t) => !isFallback(t))) {
        // A failure carries its message; an empty listing says so (a bare
        // repository, for instance), as it does after a successful one.
        tasks = [fallbackTask(repoPath, failure ?? emptyMessage())];
      } else {
        const message = failure ?? emptyMessage();
        const flagged = existing.find((t) => t.isMain) ?? existing[0];
        tasks = existing.map((t) => (t === flagged ? { ...t, error: message } : t));
      }
      const byRepo = new Map(groups.value.map((g) => [g.repoPath, g]));
      byRepo.set(repoPath, { repoPath, name: "", tasks });
      setGroups(byRepo);
      settled(repoPath);
      return;
    }

    // The main worktree listed under another spelling than the task that has
    // sessions (a symlinked folder: the tab, or a fallback task, is on the
    // link, git prints the real path): keep the spelling that has sessions,
    // or they would be closed as a task that is gone.
    const before = groups.value;
    const was = before.find((g) => g.repoPath === repoPath)?.tasks.find((t) => t.isMain);
    const main = tasks.find((t) => t.isMain);
    if (was && main && main.path !== was.path && !tasks.some((t) => t.path === was.path) && hasSessions(was.path)) {
      tasks = tasks.map((t) => (t === main ? { ...t, path: was.path } : t));
    }
    const byRepo = new Map(before.map((g) => [g.repoPath, g]));
    byRepo.set(repoPath, { repoPath, name: "", tasks });
    setGroups(byRepo);
    commitSelection();
    settled(repoPath);
    await disposeAll(goneTasks(before, groups.value));
  }

  /**
   * Resolves when every refresh has settled. A listing that never returns
   * leaves this promise pending (the others still apply as they arrive); the
   * backend wrappers own the timeout, so do not await it on a critical path.
   */
  async function refreshAll(): Promise<void> {
    await Promise.all(repos.value.map((r) => refresh(r.path)));
  }

  function select(path: string, opts?: { refresh?: boolean; repoPath?: string }): void {
    const group = groupOf(path, opts?.repoPath);
    if (!group) return; // not a task we know: nothing changes, nothing is stored
    wanted.value = path;
    wantedRepo.value = group.repoPath;
    persist(path);
    if (opts?.refresh !== false) void refresh(group.repoPath);
  }

  // Groups follow `repos`.
  const key = (list: readonly { path: string; name: string }[]) =>
    list.map((r) => `${r.path}\n${r.name}`).join("\0");
  let known = new Set(repos.value.map((r) => r.path));
  scope.run(() =>
    watch(
      () => key(repos.value),
      () => {
        const now = new Set(repos.value.map((r) => r.path));
        const before = groups.value;
        const removed = [...known].filter((p) => !now.has(p));
        const added = [...now].filter((p) => !known.has(p));
        known = now;
        for (const p of removed) forget(p);
        setGroups(new Map(before.map((g) => [g.repoPath, g])));
        commitSelection();
        void disposeAll(goneTasks(before, groups.value));
        for (const p of added) void refresh(p);
      },
      { flush: "sync" },
    ),
  );
  const stop = () => scope.stop();

  return { groups, selected, select, refresh, refreshAll, stop };
}

let singleton: ReturnType<typeof createTasks> | null = null;

/** Module singleton on the real dependencies. */
export function useTasks(): ReturnType<typeof createTasks> {
  if (!singleton) {
    singleton = createTasks({
      repos: useRepoTabs().tabs,
      list: gitWorktreeList,
      emptyMessage: () => tw("task.listEmpty"),
      disposeScope: (path) => useTerminalSessions().disposeScope(path),
      // A scope has an active tab exactly when it has tabs (and this does not
      // create an entry, as `tabsFor` does).
      hasSessions: (path) => useTerminalSessions().activeTabId(path) !== null,
      storage: localStorage,
    });
  }
  return singleton;
}

/** Drops the singleton (it stops following the open repositories). Tests only. */
export function __resetTasksForTests(): void {
  singleton?.stop();
  singleton = null;
}
