import { computed, effectScope, readonly, ref, watch, type ComputedRef, type Ref } from "vue";
import { gitWorktreeList, type WorktreeEntry } from "../utils/backend";
import { tw } from "../utils/workspaceStrings";
import { blockedLine } from "../utils/repoBlock";
import { useRepoAdmission, type BlockedState } from "../composables/useRepoAdmission";
import { useRepoTabs } from "../composables/useRepoTabs";
import { useTerminalSessions } from "../composables/useTerminalSessions";
import { useFileExplorer } from "../composables/useFileExplorer";
import { samePath } from "./paths";
import {
  tasksSync,
  taskRename,
  taskArchive,
  taskRestore,
  taskForget,
  taskDismissPr,
  type TasksSnapshot,
} from "../utils/backend-tasks";

export interface Task {
  repoPath: string;
  path: string;
  /** Branch name; empty when the worktree is detached (the row shows the short head). */
  branch: string;
  head: string;
  isMain: boolean;
  isLocked: boolean;
  error: string | null;
  /** Registry id; null when the registry could not be read (fallback to the listing). */
  id: string | null;
  /** The name the user gave the task, if any. */
  name: string | null;
  /** A worktree GitWand created. */
  owned: boolean;
  /** The merged PR number whose hint the user dismissed (registry), else null. */
  dismissedPr: number | null;
}

/** A registry entry the sidebar hides (shown as its name, else its folder name). */
export interface ArchivedTask {
  id: string;
  path: string;
  name: string | null;
  archivedAt: number | null;
  removed: boolean;
  snapshotId: string | null;
  /** Hidden (not removed) and its worktree is no longer listed: nothing to restore. */
  gone: boolean;
}

export interface TaskGroup {
  repoPath: string;
  name: string;
  tasks: Task[];
  archived: ArchivedTask[];
  defaultBranch: string | null;
  /** Why the registry could not be read, else null. */
  registryError: string | null;
  /** The one group per repository that owns the Archived section and the PR checks. */
  showsArchive: boolean;
  /** The repository's git common dir (null while the registry is unread). */
  commonDir: string | null;
  /**
   * Why GitWand may not use the folder: nothing is read there, and the tasks
   * an earlier listing gave stay (their sessions live on), each with an error
   * and no id, so that nothing is offered on them.
   */
  blocked?: BlockedState | null;
}

export const SELECTED_TASK_KEY = "gitwand-workspace-selected-task";

/** What both backends put in `branch` for a detached HEAD. */
const DETACHED_BRANCH = "(detached HEAD)";

/**
 * Keeps the main task on the tab's spelling (git may add a trailing slash, or
 * print forward slashes on Windows).
 */
const taskPath = (repoPath: string, e: WorktreeEntry) => (e.is_main && samePath(e.path, repoPath) ? repoPath : e.path);

/** Pure. Bare and prunable entries are left out; main first, then the listing's order. */
export function tasksFromWorktrees(repoPath: string, entries: WorktreeEntry[]): Task[] {
  const tasks: Task[] = entries
    .filter((e) => !e.is_bare && !e.is_prunable)
    .map((e) => ({
      repoPath,
      path: taskPath(repoPath, e),
      branch: e.branch === DETACHED_BRANCH ? "" : e.branch,
      head: e.head,
      isMain: e.is_main,
      isLocked: e.is_locked,
      error: null,
      id: null,
      name: null,
      owned: false,
      dismissedPr: null,
    }));
  return [...tasks.filter((t) => t.isMain), ...tasks.filter((t) => !t.isMain)];
}

/** Pure. The task shown for a repository whose listing failed or is empty. */
export function fallbackTask(repoPath: string, error: string | null): Task {
  return { repoPath, path: repoPath, branch: "", head: "", isMain: true, isLocked: false, error, id: null, name: null, owned: false, dismissedPr: null };
}

/** A row no listing gave: a repository's fallback task, or a folder only its terminals tell of. */
function isFallback(t: Task): boolean {
  return t.branch === "" && t.head === "";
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
  const match = wanted ? all.find((t) => t.path === wanted) ?? all.find((t) => t.id === wanted) : undefined;
  if (match) return match.path;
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

/** Pure. A group with no registry data. */
export function taskGroup(repoPath: string, name: string, tasks: Task[]): TaskGroup {
  return { repoPath, name, tasks, archived: [], defaultBranch: null, registryError: null, showsArchive: false, commonDir: null, blocked: null };
}

/** Pure. The repository a new task goes in: `selected`, else the first; never a blocked one. */
export function newTaskRepoOf(groups: readonly TaskGroup[], selected: string | null): string | null {
  const free = groups.filter((g) => !g.blocked);
  return (free.find((g) => g.repoPath === selected) ?? free[0])?.repoPath ?? null;
}

export function createTasks(deps: {
  repos: Ref<readonly { path: string; name: string }[]>;
  list: (repoPath: string) => Promise<WorktreeEntry[]>;
  disposeScope: (path: string) => Promise<void>;
  /** Whether terminal tabs are listed under `path` (their sessions must not be closed by a re-spelling). */
  hasSessions: (path: string) => boolean;
  /** The folders with terminals opened in `repoPath`, itself or its worktrees; reactive. Each has a row, listed or not. */
  held?: (repoPath: string) => readonly string[];
  /** Tells which repository a listed task belongs to, for `held` after a window reload. */
  remember?: (path: string, repoPath: string) => void;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** Shown as the main task's error when a listing has no usable entry (translated by the caller). */
  emptyMessage: () => string;
  /** Merges the registry with the listing (the registry commands' `tasks_sync`). */
  sync: (repoPath: string, listed: string[]) => Promise<TasksSnapshot>;
  /** Shows an error line in the shell. */
  report?: (text: string) => void;
  /** Wraps a registry error (translated by the caller). */
  registryMessage?: (message: string) => string;
  /** Wraps the error of a registry write (translated by the caller). */
  actionMessage?: (message: string) => string;
  /** The registry's write commands. */
  registry: {
    rename(cwd: string, id: string, name: string | null): Promise<void>;
    archive(cwd: string, id: string): Promise<void>;
    restore(cwd: string, id: string): Promise<void>;
    forget(cwd: string, id: string): Promise<void>;
    dismissPr(cwd: string, id: string, number: number): Promise<void>;
  };
  /**
   * Whether a repository's folder may be used (default: always). `enter` asks
   * before each listing; `blockOf` is its last answer, reactive.
   */
  access?: { enter(repoPath: string): Promise<BlockedState | null>; blockOf(repoPath: string): BlockedState | null };
  /** Starts on the home, no task selected (default: on the stored task, else a main one). */
  startOnHome?: boolean;
}): {
  groups: Ref<TaskGroup[]>;
  /** The task on screen; null on the home, and while nothing is listed. */
  selected: ComputedRef<Task | null>;
  /** The home is shown: no task is selected (D1). Only `select` leaves it. */
  home: Readonly<Ref<boolean>>;
  /** Shows the home; persists nothing. */
  showHome(): void;
  /** The task the stored key names, with no fallback (D12, P14); null when none. */
  resumeTask: ComputedRef<{ task: Task; repoPath: string } | null>;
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
  /** `refresh` for what nobody asked for (output, a moved ref): not a folder that did not answer. */
  refreshAnswering(repoPath: string): Promise<void>;
  /** Each calls the registry, then lists the repository again. No-ops for a task without an id. */
  rename(task: Task, name: string | null): Promise<void>;
  archiveHidden(task: Task): Promise<void>;
  restore(group: TaskGroup, archived: ArchivedTask): Promise<void>;
  forget(group: TaskGroup, archived: ArchivedTask): Promise<void>;
  dismissPr(task: Task, number: number): Promise<void>;
  /** Stops following `deps.repos` (tests, teardown). */
  stop(): void;
} {
  const { repos, list, disposeScope, hasSessions, storage, emptyMessage, sync, registry } = deps;
  const { access } = deps;
  const blockOf = (repoPath: string) => access?.blockOf(repoPath) ?? null;
  const report = deps.report ?? (() => {});
  const actionMessage = deps.actionMessage ?? ((m: string) => m);
  const registryMessage = deps.registryMessage ?? ((m: string) => m);
  /** The registry error last reported per repository: one line, not one per refresh. */
  const reported = new Map<string, string>();
  // Detached: the singleton outlives the component that happens to build it first.
  const scope = effectScope(true);

  const groups = ref<TaskGroup[]>([]);
  const home = ref(deps.startOnHome ?? false);
  /** What `SELECTED_TASK_KEY` holds, as it is stored (it may name a task no longer listed). */
  const storedKey = ref<string | null>(readStored());
  /** What the user chose (or the last resolved choice); survives until its repository is listed. */
  const wanted = ref<string | null>(storedKey.value);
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

  /**
   * Stored as the task id (the path while the task has none). A task that lost
   * its id to a registry outage is stored under the id it had when the
   * registry was last read: it is the better key.
   */
  function persist(task: Task | null) {
    const known = task && task.id === null ? [...idToPath].find(([, e]) => e.path === task.path)?.[0] : undefined;
    const key = task === null ? null : (task.id ?? known ?? task.path);
    storedKey.value = key;
    try {
      if (key === null) storage.removeItem(SELECTED_TASK_KEY);
      else storage.setItem(SELECTED_TASK_KEY, key);
    } catch {
      /* storage unavailable: the selection just does not survive a restart */
    }
  }

  /** The group listing `path`: `repo` when it does (a worktree two repositories list), else the first. */
  function groupOf(path: string, repo: string | null | undefined): TaskGroup | undefined {
    const lists = (g: TaskGroup) => g.tasks.some((t) => t.path === path);
    return groups.value.find((g) => g.repoPath === repo && lists(g)) ?? groups.value.find(lists);
  }

  /**
   * Task id -> path (and the repository it was read in) as last read from the
   * registry: it outlives a registry outage, and is rebuilt per repository at
   * each successful sync.
   */
  const idToPath = new Map<string, { path: string; repo: string }>();

  /**
   * A choice (a path or an id) as something the listing can match: itself
   * while a task has that path or id, else (the registry unreadable, tasks
   * without ids) the path the id had when the registry was last read.
   */
  function matchable(choice: string | null): string | null {
    if (choice === null) return null;
    if (groups.value.some((g) => g.tasks.some((t) => t.path === choice || t.id === choice))) return choice;
    return idToPath.get(choice)?.path ?? choice;
  }
  const effectiveWanted = () => matchable(wanted.value);

  const resumeTask = scope.run(() =>
    computed<{ task: Task; repoPath: string } | null>(() => {
      const key = matchable(storedKey.value);
      if (key === null) return null;
      const all = groups.value.flatMap((g) => g.tasks);
      const path = (all.find((t) => t.path === key) ?? all.find((t) => t.id === key))?.path;
      if (path === undefined) return null;
      const group = groupOf(path, wantedRepo.value);
      const task = group?.tasks.find((t) => t.path === path);
      return group && task ? { task, repoPath: group.repoPath } : null;
    }),
  )!;

  const selected = scope.run(() =>
    computed<Task | null>(() => {
      if (home.value) return null;
      const path = resolveSelection(groups.value, effectiveWanted(), wantedRepo.value);
      if (path === null) return null;
      return groupOf(path, wantedRepo.value)?.tasks.find((t) => t.path === path) ?? null;
    }),
  )!;

  /** Settles the choice once every open repository has been listed, so a half-loaded list never overwrites it. */
  function commitSelection() {
    // On the home nothing is chosen: no fallback, and the stored key stays as it is (D12).
    if (home.value) return;
    const open = repos.value;
    if (open.length === 0 || !open.every((r) => groups.value.some((g) => g.repoPath === r.path))) return;
    // A stored choice that is not listed (yet) while a repository has only a
    // fallback task (its listing failed): keep the stored path, it may come back.
    const gs = groups.value;
    const eff = effectiveWanted();
    const wantedListed = eff !== null && gs.some((g) => g.tasks.some((t) => t.path === eff || t.id === eff));
    // Likewise while the registry is unreadable: a stored id (no path separator) cannot be matched.
    if (wanted.value !== null && !wantedListed && gs.some((g) => g.tasks.every(isFallback) || (g.registryError !== null && !/[\\/]/.test(wanted.value!))))
      return;
    // An id the listing only matches through the last known mapping (registry
    // unreadable): keep the stored id and persist nothing, `selected` follows it.
    if (wanted.value !== null && eff !== wanted.value && wantedListed) return;
    const path = resolveSelection(groups.value, wanted.value, wantedRepo.value);
    if (path === null) return;
    const repo = groupOf(path, wantedRepo.value)?.repoPath ?? null;
    wanted.value = path;
    wantedRepo.value = repo;
    persist(groupOf(path, repo)?.tasks.find((t) => t.path === path) ?? null);
  }

  /** Puts `byRepo` in the order of the open repositories. */
  function setGroups(byRepo: Map<string, TaskGroup>) {
    const named = repos.value.flatMap((r) => {
      const g = byRepo.get(r.path);
      return g ? [{ ...g, name: r.name }] : [];
    });
    // One group per repository owns the archive: the main checkout's when open, else the first.
    const ownsOwn = (g: TaskGroup) => g.tasks.some((t) => t.isMain && samePath(t.path, g.repoPath));
    groups.value = named.map((g) => {
      if (g.commonDir === null) return { ...g, showsArchive: false };
      const same = named.filter((o) => o.commonDir !== null && samePath(o.commonDir, g.commonDir!));
      return { ...g, showsArchive: g === (same.find(ownsOwn) ?? same[0]) };
    });
    // The first repository listing a task has the last word.
    for (const g of [...groups.value].reverse()) for (const t of g.tasks) if (!isFallback(t)) deps.remember?.(t.path, g.repoPath);
  }

  /** A row for each folder whose terminals no listed task shows; those whose terminals are gone leave. */
  function showHeld() {
    const shown = groups.value.flatMap((g) => g.tasks);
    const next = new Map(groups.value.map((g) => {
      const kept = g.tasks.filter((t) => !isFallback(t) || (t.isMain && !g.blocked) || hasSessions(t.path));
      const rows = (deps.held?.(g.repoPath) ?? [])
        .filter((path) => !shown.some((t) => samePath(t.path, path)) && (path === g.repoPath || !repos.value.some((r) => r.path === path)))
        .map((path) => ({ ...fallbackTask(g.repoPath, g.blocked ? blockedLine(g.blocked) : null), path, isMain: path === g.repoPath }));
      if (rows.length === 0 && kept.length === g.tasks.length) return [g.repoPath, g];
      const tasks = [...kept, ...rows];
      return [g.repoPath, { ...g, tasks: [...tasks.filter((t) => t.isMain), ...tasks.filter((t) => !t.isMain)] }];
    }));
    if (groups.value.some((g) => next.get(g.repoPath) !== g)) setGroups(next);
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
    let snapshot: TasksSnapshot | null = null;
    let registryError: string | null = null;
    /** Set when the listing failed (message) or had no usable entry (null). */
    let failure: string | null | undefined;
    let entered: BlockedState | null = null;
    try {
      if (access) entered = await access.enter(repoPath);
      const entries = entered ? [] : await list(repoPath);
      tasks = tasksFromWorktrees(repoPath, entries);
      if (entered) failure = null;
      else if (tasks.length === 0) failure = null;
      else {
        try {
          // The prunable ones too, though not shown: the registry drops what is
          // not listed, and their disk may only be disconnected.
          const s = await sync(
            repoPath,
            entries.filter((e) => !e.is_bare).map((e) => taskPath(repoPath, e)),
          );
          if (s.readonlyError) registryError = s.readonlyError;
          else snapshot = s;
        } catch (e) {
          registryError = e instanceof Error ? e.message : String(e);
        }
      }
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

    // As the check says now: a refusal in the middle of the listing changed it.
    const blocked = blockOf(repoPath);
    if (entered && !blocked) return refresh(repoPath);
    if (blocked) {
      const old = groups.value.find((g) => g.repoPath === repoPath) ?? taskGroup(repoPath, "", []);
      const error = blockedLine(blocked);
      // Never listed: no task, not even a fallback one. Closes no session, leaves the selection alone.
      const kept = old.tasks.some((t) => !isFallback(t)) ? old.tasks : old.tasks.filter((t) => hasSessions(t.path));
      const byRepo = new Map(groups.value.map((g) => [g.repoPath, g]));
      byRepo.set(repoPath, { ...old, blocked, archived: [], tasks: kept.map((t) => ({ ...t, error, id: null })) });
      setGroups(byRepo);
      showHeld();
      settled(repoPath);
      return;
    }

    if (failure !== undefined) {
      // A failed listing never closes sessions: keep what an earlier listing
      // gave, flag its main task, dispose nothing, leave the selection alone.
      const existing = groups.value.find((g) => g.repoPath === repoPath)?.tasks ?? [];
      if (!existing.some((t) => !isFallback(t))) {
        // A failure carries its message; an empty listing says so (a bare
        // repository, for instance), as it does after a successful one.
        tasks = [fallbackTask(repoPath, failure ?? emptyMessage()), ...existing.filter((t) => !t.isMain)];
      } else {
        const message = failure ?? emptyMessage();
        const flagged = existing.find((t) => t.isMain) ?? existing[0];
        tasks = existing.map((t) => (t === flagged ? { ...t, error: message } : t));
      }
      const byRepo = new Map(groups.value.map((g) => [g.repoPath, g]));
      const old = groups.value.find((g) => g.repoPath === repoPath);
      byRepo.set(repoPath, { ...(old ?? taskGroup(repoPath, "", [])), repoPath, name: "", tasks, blocked: null });
      setGroups(byRepo);
      settled(repoPath);
      return;
    }

    // The registry on top of the listing: ids, names, ownership; archived
    // entries leave the list (the main checkout never does).
    let archived: ArchivedTask[] = [];
    if (snapshot) {
      const snap: TasksSnapshot = snapshot;
      // A path can have a removed task's archived entry and the active one of
      // a worktree re-created there since: the active one is the listed task.
      const entryOf = (path: string) =>
        snap.tasks.find((e) => e.state === "active" && samePath(e.path, path)) ??
        snap.tasks.find((e) => samePath(e.path, path));
      const listed = tasks.map((t) => t.path);
      tasks = tasks
        .filter((t) => t.isMain || entryOf(t.path)?.state !== "archived")
        .map((t) => {
          const e = entryOf(t.path);
          const owned = snap.owned.some((o) => samePath(o, t.path));
          return e ? { ...t, id: e.id, name: e.name, owned, dismissedPr: e.dismissedPr ?? null } : { ...t, owned };
        });
      archived = snap.tasks
        .filter((e) => e.state === "archived")
        .map((e) => ({
          id: e.id,
          path: e.path,
          name: e.name,
          archivedAt: e.archivedAt,
          removed: e.removed,
          snapshotId: e.snapshotId,
          gone: !e.removed && !listed.some((p) => samePath(p, e.path)),
        }));
      // Rebuilt from this sync: ids the registry no longer has do not linger.
      for (const [id, e] of idToPath) if (e.repo === repoPath) idToPath.delete(id);
      for (const t of tasks) if (t.id !== null) idToPath.set(t.id, { path: t.path, repo: repoPath });
    }
    if (registryError === null) reported.delete(repoPath);
    else if (reported.get(repoPath) !== registryError) {
      reported.set(repoPath, registryError);
      report(registryMessage(registryError));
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
    // Shown for its terminals only, and not listed: they still run there.
    const stray = before.find((g) => g.repoPath === repoPath)?.tasks.filter((t) => isFallback(t) && !t.isMain && hasSessions(t.path)) ?? [];
    tasks = [...tasks, ...stray.filter((t) => !tasks.some((x) => samePath(x.path, t.path))).map((t) => ({ ...t, error: null }))];
    const byRepo = new Map(before.map((g) => [g.repoPath, g]));
    byRepo.set(repoPath, {
      repoPath,
      name: "",
      tasks,
      archived,
      defaultBranch: snapshot?.defaultBranch ?? null,
      registryError,
      showsArchive: false,
      commonDir: snapshot?.commonDir ?? null,
      blocked: null,
    });
    setGroups(byRepo);
    commitSelection();
    settled(repoPath);
    await disposeAll(goneTasks(before, groups.value));
  }

  /**
   * Resolves when every refresh has settled. A listing that never returns
   * leaves this promise pending (the others still apply as they arrive); the
   * backend wrappers own the timeout, so do not await it on a critical path.
   * A folder that did not answer waits for "Try again", one whose parent is busy
   * for the end of its own check (`useBlockedRecheck`).
   */
  async function refreshAll(): Promise<void> {
    await Promise.all(repos.value.map((r) => refreshAnswering(r.path)));
  }

  async function refreshAnswering(repoPath: string): Promise<void> {
    const blocked = groups.value.find((g) => g.repoPath === repoPath)?.blocked;
    if (blocked !== "no-answer" && blocked !== "busy") await refresh(repoPath);
  }

  /** Calls a registry command for a task, then lists its repository again. */
  async function mutate(repoPath: string, run: () => Promise<void>): Promise<void> {
    const g = groups.value.find((x) => x.repoPath === repoPath);
    if (!g || g.registryError !== null) return;
    try {
      await run();
    } catch (e) {
      report(actionMessage(e instanceof Error ? e.message : String(e)));
    }
    // Every open group of the same repository (main checkout, linked worktrees) shows the change.
    const dir = g.commonDir;
    const same = groups.value.filter(
      (x) => x.repoPath === repoPath || (dir !== null && x.commonDir !== null && samePath(x.commonDir, dir)),
    );
    await Promise.all(same.map((x) => refresh(x.repoPath)));
  }

  async function rename(task: Task, name: string | null): Promise<void> {
    const id = task.id;
    if (id) await mutate(task.repoPath, () => registry.rename(task.repoPath, id, name));
  }
  async function archiveHidden(task: Task): Promise<void> {
    const id = task.id;
    if (id) await mutate(task.repoPath, () => registry.archive(task.repoPath, id));
  }
  async function restore(group: TaskGroup, archived: ArchivedTask): Promise<void> {
    await mutate(group.repoPath, () => registry.restore(group.repoPath, archived.id));
  }
  async function forgetArchived(group: TaskGroup, archived: ArchivedTask): Promise<void> {
    await mutate(group.repoPath, () => registry.forget(group.repoPath, archived.id));
  }
  async function dismissPr(task: Task, number: number): Promise<void> {
    const id = task.id;
    if (id) await mutate(task.repoPath, () => registry.dismissPr(task.repoPath, id, number));
  }

  function select(path: string, opts?: { refresh?: boolean; repoPath?: string }): void {
    const group = groupOf(path, opts?.repoPath);
    if (!group) return; // not a task we know: nothing changes, nothing is stored
    // `selected` is read synchronously. The path before the repository: the task
    // left would show under the other repository for an instant. The home last:
    // leaving it first would show the task of the previous choice.
    wanted.value = path;
    wantedRepo.value = group.repoPath;
    home.value = false;
    persist(group.tasks.find((t) => t.path === path) ?? null);
    if (opts?.refresh !== false) void refresh(group.repoPath);
  }

  function showHome(): void {
    home.value = true;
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
  // A folder opened, forgotten or refused since its listing: list it again.
  const outdated = () => groups.value.filter((g) => (g.blocked ?? null) !== blockOf(g.repoPath)).map((g) => g.repoPath);
  scope.run(() =>
    watch(
      () => outdated().join("\0"),
      () => {
        for (const p of outdated()) void refresh(p);
      },
    ),
  );
  // Terminals put back after a listing, or closed.
  scope.run(() => watch(() => groups.value.map((g) => [g.repoPath, ...(deps.held?.(g.repoPath) ?? [])].join("\n")).join("\0"), showHeld));
  const stop = () => scope.stop();

  return {
    groups,
    selected,
    home: readonly(home),
    showHome,
    resumeTask,
    select,
    refresh,
    refreshAll,
    refreshAnswering,
    rename,
    archiveHidden,
    restore,
    forget: forgetArchived,
    dismissPr,
    stop,
  };
}

let reportSink: ((text: string) => void) | null = null;

/** The shell's error line; the singleton reports through it. */
export function setTasksReport(fn: ((text: string) => void) | null): void {
  reportSink = fn;
}

let singleton: ReturnType<typeof createTasks> | null = null;
/** The workspace launches on the home (D2); a window reload is a launch too. */
let startOnHome = true;

/** Module singleton on the real dependencies. */
export function useTasks(): ReturnType<typeof createTasks> {
  if (!singleton) {
    singleton = createTasks({
      repos: useRepoTabs().tabs,
      list: gitWorktreeList,
      emptyMessage: () => tw("task.listEmpty"),
      sync: tasksSync,
      report: (text) => reportSink?.(text),
      registryMessage: (m) => tw("task.registryError", m),
      actionMessage: (m) => tw("task.actionFailed", m),
      registry: {
        rename: taskRename,
        archive: taskArchive,
        restore: taskRestore,
        forget: taskForget,
        dismissPr: taskDismissPr,
      },
      disposeScope: (path) => useTerminalSessions().disposeScope(path),
      hasSessions: hasOpenWork,
      held: (repoPath) => useTerminalSessions().scopesOf(repoPath),
      remember: (path, repoPath) => useTerminalSessions().rememberRepo(path, repoPath),
      storage: localStorage,
      access: useRepoAdmission(),
      startOnHome,
    });
  }
  return singleton;
}

/**
 * Whether a task path holds anything a re-spelled listing must not orphan: a
 * terminal tab, or a Files tab (a scope has an active terminal tab exactly
 * when it has tabs; neither read creates an entry, as `tabsFor` does).
 */
export function hasOpenWork(path: string): boolean {
  return useTerminalSessions().activeTabId(path) !== null || useFileExplorer().hasTabs(path);
}

/** Drops the singleton (it stops following the open repositories). Tests only. */
export function __resetTasksForTests(): void {
  singleton?.stop();
  singleton = null;
}

/** Whether the next singleton starts on the home (default true). Tests only. */
export function __setStartOnHomeForTests(on: boolean): void {
  startOnHome = on;
}
