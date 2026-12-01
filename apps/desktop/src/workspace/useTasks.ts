import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import { gitWorktreeList, type WorktreeEntry } from "../utils/backend";
import { useRepoTabs } from "../composables/useRepoTabs";
import { useTerminalSessions } from "../composables/useTerminalSessions";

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

const stripSlashes = (p: string) => p.replace(/\/+$/, "");

/** Pure. Bare and prunable entries are left out; main first, then the listing's order. */
export function tasksFromWorktrees(repoPath: string, entries: WorktreeEntry[]): Task[] {
  const tasks: Task[] = entries
    .filter((e) => !e.is_bare && !e.is_prunable)
    .map((e) => ({
      repoPath,
      // The tab's path has no trailing slash; keep the main task on that spelling.
      path: e.is_main && stripSlashes(e.path) === repoPath ? repoPath : e.path,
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
  return t.path === t.repoPath && t.isMain && t.branch === "" && t.head === "";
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
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}): {
  groups: Ref<TaskGroup[]>;
  selected: ComputedRef<Task | null>;
  select(path: string): void;
  refresh(repoPath: string): Promise<void>;
  refreshAll(): Promise<void>;
  /** Stops following `deps.repos` (tests, teardown). */
  stop(): void;
} {
  const { repos, list, disposeScope, storage } = deps;

  const groups = ref<TaskGroup[]>([]);
  /** What the user chose (or the last resolved choice); survives until its repository is listed. */
  const wanted = ref<string | null>(readStored());
  const wantedRepo = ref<string | null>(null);
  /** Latest refresh number per repository: an older answer is dropped. */
  const latest = new Map<string, number>();
  let counter = 0;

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

  const selected = computed<Task | null>(() => {
    const path = resolveSelection(groups.value, wanted.value, wantedRepo.value);
    return groups.value.flatMap((g) => g.tasks).find((t) => t.path === path) ?? null;
  });

  /** Settles the choice once every open repository has been listed, so a half-loaded list never overwrites it. */
  function commitSelection() {
    const open = repos.value;
    if (open.length === 0 || !open.every((r) => groups.value.some((g) => g.repoPath === r.path))) return;
    const path = resolveSelection(groups.value, wanted.value, wantedRepo.value);
    if (path === null) return;
    const repo = groups.value.find((g) => g.tasks.some((t) => t.path === path))?.repoPath ?? null;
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
    await Promise.allSettled(paths.map((p) => disposeScope(p)));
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
    // Superseded by a later refresh, or the repository was closed meanwhile.
    if (latest.get(repoPath) !== mine || !repos.value.some((r) => r.path === repoPath)) return;

    if (failure !== undefined) {
      // A failed listing never closes sessions: keep what an earlier listing
      // gave, flag its main task, dispose nothing, leave the selection alone.
      const existing = groups.value.find((g) => g.repoPath === repoPath)?.tasks ?? [];
      if (!existing.some((t) => !isFallback(t))) {
        tasks = [fallbackTask(repoPath, failure)];
      } else {
        const message = failure ?? "No worktree listed";
        const flagged = existing.find((t) => t.isMain) ?? existing[0];
        tasks = existing.map((t) => (t === flagged ? { ...t, error: message } : t));
      }
      const byRepo = new Map(groups.value.map((g) => [g.repoPath, g]));
      byRepo.set(repoPath, { repoPath, name: "", tasks });
      setGroups(byRepo);
      return;
    }

    const before = groups.value;
    const byRepo = new Map(before.map((g) => [g.repoPath, g]));
    byRepo.set(repoPath, { repoPath, name: "", tasks });
    setGroups(byRepo);
    commitSelection();
    await disposeAll(goneTasks(before, groups.value));
  }

  async function refreshAll(): Promise<void> {
    await Promise.all(repos.value.map((r) => refresh(r.path)));
  }

  function select(path: string): void {
    wanted.value = path;
    const group = groups.value.find((g) => g.tasks.some((t) => t.path === path));
    wantedRepo.value = group?.repoPath ?? null;
    persist(path);
    if (group) void refresh(group.repoPath);
  }

  // Groups follow `repos`.
  const key = (list: readonly { path: string; name: string }[]) =>
    list.map((r) => `${r.path}\n${r.name}`).join("\0");
  let known = new Set(repos.value.map((r) => r.path));
  const stop = watch(
    () => key(repos.value),
    () => {
      const now = new Set(repos.value.map((r) => r.path));
      const before = groups.value;
      const removed = [...known].filter((p) => !now.has(p));
      const added = [...now].filter((p) => !known.has(p));
      known = now;
      for (const p of removed) latest.delete(p);
      setGroups(new Map(before.map((g) => [g.repoPath, g])));
      commitSelection();
      void disposeAll(goneTasks(before, groups.value));
      for (const p of added) void refresh(p);
    },
    { flush: "sync" },
  );

  return { groups, selected, select, refresh, refreshAll, stop };
}

let singleton: ReturnType<typeof createTasks> | null = null;

/** Module singleton on the real dependencies. */
export function useTasks(): ReturnType<typeof createTasks> {
  if (!singleton) {
    singleton = createTasks({
      repos: useRepoTabs().tabs,
      list: gitWorktreeList,
      disposeScope: (path) => useTerminalSessions().disposeScope(path),
      storage: localStorage,
    });
  }
  return singleton;
}
