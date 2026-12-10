/**
 * v4 restore points: the restore pane's state for one task's worktree.
 *
 * - `sessions`: its agent-turn snapshots, grouped (`groupRestorePoints`).
 * - `compareOf(id)`: what going back to a point would undo, read on first
 *   ask (the rows rendered) and cached by id until the next `refresh`. The
 *   confirmation uses the same value.
 * - `goBack(id)`: refused while `busyReason()` says an agent of the task is
 *   working or waiting (checked at the click and again once the confirmation
 *   is answered), then `snapshot_restore`, whose `pre-restore` becomes
 *   `undoTarget` until the next restore or the undo.
 * - `restored`: the point just restored, for the "Restored to…" line; a
 *   refresh from outside (capture, focus) drops it, the undo stays.
 *
 * Lazy: imported only by RestorePane.
 */
import { getCurrentInstance, inject, ref, shallowRef, computed, type Ref } from "vue";
import {
  snapshotCompare,
  snapshotList,
  snapshotRestore,
  type SnapshotCompare,
  type SnapshotMeta,
} from "../utils/backend";
import { tw } from "../utils/workspaceStrings";
import { confirmTitle, groupRestorePoints, restoreConfirmMessage, type RestoreSession } from "./restorePoints";

export interface RestorePointsApi {
  list: typeof snapshotList;
  compare: typeof snapshotCompare;
  restore: typeof snapshotRestore;
}

export type AskConfirm = (o: { title: string; message: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;

export type GoBackResult = "restored" | "refused" | "cancelled" | "failed";

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function useRestorePoints(opts: {
  cwd: () => string | null;
  busyReason: () => string | null;
  /** Tests: the backend calls (default: the real ones). */
  api?: RestorePointsApi;
  /** Tests: the confirmation (default: the workspace's dialog, "askConfirm"; none answers no). */
  confirm?: AskConfirm;
}) {
  const api: RestorePointsApi = opts.api ?? { list: snapshotList, compare: snapshotCompare, restore: snapshotRestore };
  const injected = getCurrentInstance() ? inject<AskConfirm | null>("askConfirm", null) : null;
  const injectedBusy = getCurrentInstance() ? inject<(() => boolean) | null>("askConfirmBusy", null) : null;
  const confirm: AskConfirm =
    opts.confirm ?? (async (o) => (!injected || injectedBusy?.() ? false : !!(await injected(o))));

  const list = shallowRef<SnapshotMeta[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  /** A restore or an undo is running. */
  const running = ref(false);
  const undoTarget = shallowRef<SnapshotMeta | null>(null);
  const restored = shallowRef<SnapshotMeta | null>(null);
  /** Compares by id; replaced (not cleared) on refresh, so a stale read lands in the old map. */
  const compares = shallowRef(new Map<string, { value: Ref<SnapshotCompare | null>; failed: Ref<boolean>; done: Promise<void> }>());
  let generation = 0;

  const sessions = computed<RestoreSession[]>(() => {
    const cwd = opts.cwd();
    return cwd === null ? [] : groupRestorePoints(list.value, cwd);
  });

  function entry(id: string) {
    const map = compares.value;
    let e = map.get(id);
    if (!e) {
      const value = shallowRef<SnapshotCompare | null>(null);
      const failed = ref(false);
      const cwd = opts.cwd();
      const done =
        cwd === null
          ? Promise.resolve()
          : api.compare(cwd, id).then(
              (c) => void (value.value = c),
              () => void (failed.value = true),
            );
      e = { value, failed, done };
      map.set(id, e);
    }
    return e;
  }

  /** What going back to `id` would undo; null until read (or when the read failed). */
  function compareOf(id: string): Ref<SnapshotCompare | null> {
    return entry(id).value;
  }

  /** The compare of `id` could not be read. */
  function compareFailed(id: string): boolean {
    return entry(id).failed.value;
  }

  /** Reads the list again; compares are read again when next asked. `keepDone` keeps the "Restored to…" line. */
  async function load(keepDone: boolean): Promise<void> {
    const cwd = opts.cwd();
    const gen = ++generation;
    if (!keepDone) restored.value = null;
    compares.value = new Map();
    if (cwd === null) {
      list.value = [];
      return;
    }
    loading.value = true;
    try {
      const l = await api.list(cwd);
      if (gen !== generation) return;
      list.value = l;
      if (!running.value) error.value = null;
    } catch (e) {
      if (gen === generation) error.value = tw("restore.loadError", messageOf(e));
    } finally {
      if (gen === generation) loading.value = false;
    }
  }

  function refresh(): Promise<void> {
    return load(false);
  }

  async function goBack(id: string): Promise<GoBackResult> {
    if (running.value) return "refused";
    const busy = opts.busyReason();
    if (busy) {
      error.value = busy;
      return "refused";
    }
    const point = list.value.find((m) => m.id === id);
    const cwd = opts.cwd();
    if (!point || cwd === null) return "failed";
    running.value = true;
    try {
      const e = entry(id);
      await e.done;
      const ok = await confirm({
        title: confirmTitle(point),
        message: restoreConfirmMessage(e.value.value),
        confirmLabel: tw("restore.goBack"),
        danger: true,
      });
      if (!ok) return "cancelled";
      const busyNow = opts.busyReason();
      if (busyNow) {
        error.value = busyNow;
        return "refused";
      }
      const pre = await api.restore(cwd, id);
      undoTarget.value = pre;
      restored.value = point;
      error.value = null;
    } catch (e) {
      error.value = tw("restore.failed", messageOf(e));
      return "failed";
    } finally {
      running.value = false;
    }
    await load(true);
    return "restored";
  }

  /** Restores the `pre-restore` of the last restore (the redo); refused while an agent is busy. */
  async function undo(): Promise<void> {
    const target = undoTarget.value;
    const cwd = opts.cwd();
    if (!target || cwd === null || running.value) return;
    const busy = opts.busyReason();
    if (busy) {
      error.value = busy;
      return;
    }
    running.value = true;
    try {
      await api.restore(cwd, target.id);
      undoTarget.value = null;
      restored.value = null;
      error.value = null;
    } catch (e) {
      error.value = tw("restore.undoFailed", messageOf(e));
      return;
    } finally {
      running.value = false;
    }
    await load(false);
  }

  return { sessions, loading, error, running, undoTarget, restored, compareOf, compareFailed, goBack, undo, refresh };
}
