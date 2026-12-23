/**
 * Archiving and restoring tasks (spec "Archive").
 *
 * - A worktree GitWand created (`owned`): the v3.13 removal sequence, through
 *   `WorktreeRemoveDialog` (the shell mounts it while `removal` is set). Our
 *   own agent lock is lifted right before the dialog opens, not once the user
 *   confirmed: the dialog's guard runs as it opens and would refuse a locked
 *   worktree (ruling, 2026-12-03). Rust's `remove_worktree` archives the task
 *   itself (removed, with the snapshot id): on `done` the repository is listed
 *   again and its main task selected (when the removed task was the one
 *   shown, or the selection is gone). Closed without removing: our lock comes
 *   back while an agent still runs there.
 * - Any other linked worktree: hidden, nothing on disk touched; a confirmation
 *   first only when the task has live sessions, which archiving closes.
 * - The main checkout, or a task without a registry id: never.
 *
 * Restore: a hidden task through the registry; a removed one recreated from
 * its snapshot (trust prompt, `snapshot_restore_as_worktree` under its name),
 * listed, selected, then set up as after a creation. Every line offers Forget;
 * a restore that fails, a removed task whose snapshot is gone, or a hidden one
 * whose worktree is gone offers Forget only.
 */
import { nextTick, ref, type Ref } from "vue";
import type { TerminalTab } from "../composables/useTerminalSessions";
import type { HookTrustDecision } from "../composables/useWorktreeHookTrust";
import { t } from "../composables/useI18n";
import type { CreatedWorktree } from "../utils/backend";
import type { AgentLockResult } from "../utils/backend-tasks";
import { tw } from "../utils/workspaceStrings";
import type { ConfirmOptions } from "./useConfirmDialog";
import { refreshRepository as refreshAll } from "./afterCreation";
import { samePath } from "./paths";
import { taskTitle } from "./taskLabel";
import { forgetTaskDraft } from "./useTaskCommit";
import type { ArchivedTask, Task, TaskGroup } from "./useTasks";

export interface TaskArchiveDeps {
  groups: { readonly value: readonly TaskGroup[] };
  tasks: {
    refresh(repoPath: string): Promise<void>;
    select(path: string, opts?: { refresh?: boolean; repoPath?: string }): void;
    archiveHidden(task: Task): Promise<void>;
    restore(group: TaskGroup, archived: ArchivedTask): Promise<void>;
    forget(group: TaskGroup, archived: ArchivedTask): Promise<void>;
  };
  /** The terminal tabs listed under a task's path. */
  tabsOf(path: string): readonly TerminalTab[];
  disposeScope(path: string): Promise<void>;
  confirm(options: ConfirmOptions): Promise<boolean>;
  /** `worktree_agent_lock`: lifts (false) or sets (true) this process's own lock only. */
  agentLock(cwd: string, path: string, active: boolean): Promise<AgentLockResult>;
  /** Trust prompt, then the snapshot as a worktree; null on Cancel (`useWorktreeCreation().restore`). */
  restoreSnapshot(
    cwd: string,
    id: string,
    name?: string,
  ): Promise<{ created: CreatedWorktree; decision: HookTrustDecision } | null>;
  /** The setup run after a creation (`useWorktreeCreation().runSetup`). */
  runSetup(
    scope: string,
    cwd: string,
    created: Pick<CreatedWorktree, "path" | "name">,
    decision: HookTrustDecision,
  ): Promise<unknown>;
  /** Adds a message to the shell's error lines. */
  report(text: string): void;
  /** What the task holds on screen only, in sentences; "" for nothing. */
  unsavedOf(path: string): string;
  /**
   * The user confirmed losing the task's unsaved tabs (true) / that is over
   * (false): the shell does not warn again when the task leaves the list.
   */
  discarding(path: string, on: boolean): void;
  /** The selected task's path, or null: a removal from elsewhere leaves it alone. */
  selectedPath(): string | null;
  /** The home is shown: no task is selected, and a removal selects none (P22). */
  homeShown(): boolean;
}

/** What `WorktreeRemoveDialog` is opened on. */
export interface RemovalTarget {
  /** A checkout of the repository outside the worktree being removed. */
  cwd: string;
  repoPath: string;
  path: string;
}

const message = (e: unknown) => (e as { message?: string })?.message ?? String(e);

/** A live session in which an agent has been seen and has not exited (spec "Lock while an agent runs"). */
export function hasAgent(tabs: readonly TerminalTab[]): boolean {
  return tabs.some((t) => t.alive && t.agentSeen !== null && t.status !== "exited");
}

export function createTaskArchive(deps: TaskArchiveDeps) {
  const removal = ref<RemovalTarget | null>(null) as Ref<RemovalTarget | null>;
  /** Archived ids whose restore failed: they offer Forget only. */
  const failed = ref<ReadonlySet<string>>(new Set());
  /** Archived ids being restored or forgotten: their buttons wait. */
  const busy = ref<ReadonlySet<string>>(new Set());
  let archiving = false;

  const withId = (set: Ref<ReadonlySet<string>>, id: string, on: boolean) => {
    const next = new Set(set.value);
    if (on) next.add(id);
    else next.delete(id);
    set.value = next;
  };

  /**
   * A checkout of `task`'s repository outside the task: its group's path,
   * unless that is the task itself (a linked worktree opened as the
   * repository), then the main checkout's.
   */
  function outsideCwd(task: Task): string {
    if (!samePath(task.path, task.repoPath)) return task.repoPath;
    const group = deps.groups.value.find((g) => g.repoPath === task.repoPath);
    return group?.tasks.find((t) => t.isMain)?.path ?? task.repoPath;
  }

  /** Every open group of the repository, as `useTasks` does after a registry write. */
  const refreshRepository = (repoPath: string) => refreshAll(deps.groups, (r) => deps.tasks.refresh(r), repoPath);

  /**
   * Why `task` cannot be archived now, or null. The main checkout is not
   * covered: callers that can see it never offer it.
   */
  function refusal(task: Task): string | null {
    if (task.id === null) return tw("archive.noRecord", taskTitle(task));
    if (removal.value !== null || archiving) return tw("archive.busy");
    return null;
  }

  async function archive(task: Task): Promise<void> {
    if (task.isMain || refusal(task) !== null) return;
    archiving = true;
    try {
      // One question for what archiving loses: live sessions (a linked
      // worktree only: an owned one is closed by the removal dialog, which asks
      // for itself) and what is not saved (both).
      const live = task.owned ? 0 : deps.tabsOf(task.path).filter((t) => t.alive).length;
      const unsaved = deps.unsavedOf(task.path);
      if (live > 0 || unsaved) {
        const ok = await deps.confirm({
          title: tw("archive.title", taskTitle(task)),
          message: [live > 0 ? tw("archive.closesSessions", live) : "", unsaved]
            .filter(Boolean)
            .join(" "),
          // Unsaved edits are the loss to name; the sessions are in the message line.
          confirmLabel: unsaved ? tw("archive.confirmDiscard") : tw("archive.confirm"),
          danger: true,
        });
        if (!ok) return;
        if (unsaved) deps.discarding(task.path, true);
      }
      if (task.owned) {
        const cwd = outsideCwd(task);
        try {
          await deps.agentLock(cwd, task.path, false);
        } catch (e) {
          // The guard below says so if a lock is still there (Unlock offered).
          console.warn("[workspace] could not lift the agent lock:", e);
        }
        removal.value = { cwd, repoPath: task.repoPath, path: task.path };
        return;
      }
      // Sessions first, then the registry. Sessions that could not be closed
      // leave the task as it is: it is not hidden with sessions still running.
      try {
        await deps.disposeScope(task.path);
      } catch (e) {
        deps.report(tw("task.actionFailed", message(e)));
        deps.discarding(task.path, false);
        return;
      }
      try {
        await deps.tasks.archiveHidden(task);
        // The list has changed (the shell's watcher consumed the mark) or the task is still there.
        await nextTick();
      } finally {
        // The mark is cleared here whatever happened. Should the follow-up
        // listing fail, the watcher may only see the task go after this, and
        // warn about tabs the user already agreed to lose: fail-safe (a
        // redundant warning, never a silent loss). The same holds in
        // removalDone, and for a removal dialog that ends through
        // removalClosed after the worktree went.
        deps.discarding(task.path, false);
      }
    } finally {
      archiving = false;
    }
  }

  /** The dialog removed the worktree (Rust archived the task). */
  async function removalDone(): Promise<void> {
    const target = removal.value;
    removal.value = null;
    if (!target) return;
    forgetTaskDraft(target.path);
    // The teardown tab (and anything opened meanwhile) has no row left to show it.
    // Only on success: after a failed teardown the dialog stays and "Open the log" needs it.
    try {
      await deps.disposeScope(target.path);
    } catch (e) {
      console.warn("[workspace] could not close the removed task's sessions:", e);
    }
    try {
      await refreshRepository(target.repoPath);
      await nextTick();
    } finally {
      deps.discarding(target.path, false);
    }
    if (deps.homeShown()) return;
    const group = deps.groups.value.find((g) => g.repoPath === target.repoPath);
    // Only when the removed task was the one shown (or the selection is gone):
    // a removal from the worktree manager, opened on another task, keeps it.
    const sel = deps.selectedPath();
    const listed = sel !== null && deps.groups.value.some((g) => g.tasks.some((t) => samePath(t.path, sel)));
    if (sel !== null && !samePath(sel, target.path) && listed) return;
    const main = group?.tasks.find((t) => t.isMain) ?? group?.tasks[0];
    if (main) deps.tasks.select(main.path, { refresh: false, repoPath: target.repoPath });
  }

  /** The dialog closed without removing: our lock comes back while an agent runs there. */
  async function removalClosed(): Promise<void> {
    const target = removal.value;
    removal.value = null;
    if (target) deps.discarding(target.path, false);
    if (!target || !hasAgent(deps.tabsOf(target.path))) return;
    try {
      await deps.agentLock(target.cwd, target.path, true);
    } catch (e) {
      console.warn("[workspace] could not set the agent lock again:", e);
    }
  }

  /**
   * Whether Restore is offered: not for a removed task without a snapshot,
   * nor a hidden one whose worktree is gone, nor after a failure.
   */
  function canRestore(a: ArchivedTask): boolean {
    return !failed.value.has(a.id) && !a.gone && (!a.removed || a.snapshotId !== null);
  }

  async function restore(group: TaskGroup, a: ArchivedTask): Promise<void> {
    if (!canRestore(a) || busy.value.has(a.id)) return;
    withId(busy, a.id, true);
    try {
      if (!a.removed) {
        await deps.tasks.restore(group, a);
        // A success is the task back among the listed ones. Anything else is
        // not: the registry refused (reported in the shell, e.g. its worktree
        // is gone), the listing could not read the registry back, the group is
        // gone, or the entry vanished.
        const now = deps.groups.value.find((g) => g.repoPath === group.repoPath);
        if (!now || now.registryError !== null || !now.tasks.some((x) => x.id === a.id)) withId(failed, a.id, true);
        return;
      }
      let result: Awaited<ReturnType<TaskArchiveDeps["restoreSnapshot"]>>;
      try {
        result = await deps.restoreSnapshot(group.repoPath, a.snapshotId!, a.name ?? undefined);
      } catch (e) {
        deps.report(tw("task.actionFailed", message(e)));
        withId(failed, a.id, true);
        return;
      }
      if (!result) return; // cancelled at the trust prompt
      const { created, decision } = result;
      if (created.warnings.length > 0) {
        deps.report(t("worktree.includeWarnings", created.warnings.map((w) => `${w.path} (${w.reason})`).join(", ")));
      }
      await refreshRepository(group.repoPath);
      const task = deps.groups.value
        .find((g) => g.repoPath === group.repoPath)
        ?.tasks.find((x) => samePath(x.path, created.path));
      if (task) deps.tasks.select(task.path, { refresh: false, repoPath: group.repoPath });
      // Not awaited, as after a creation: a long setup runs in its tab.
      void deps.runSetup(task?.path ?? created.path, group.repoPath, created, decision);
    } finally {
      withId(busy, a.id, false);
    }
  }

  async function forget(group: TaskGroup, a: ArchivedTask): Promise<void> {
    if (busy.value.has(a.id)) return;
    withId(busy, a.id, true);
    try {
      await deps.tasks.forget(group, a);
      withId(failed, a.id, false);
    } finally {
      withId(busy, a.id, false);
    }
  }

  return { removal, failed, busy, refusal, archive, removalDone, removalClosed, canRestore, restore, forget };
}

export type TaskArchive = ReturnType<typeof createTaskArchive>;
