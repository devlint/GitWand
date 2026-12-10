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
 * - The confirmation reads the compare afresh (the cached one may predate the
 *   agent's last turn) and caches what it read.
 * - `restored`: the point just restored, for the "Restored to…" line; it
 *   stays until the next restore, the undo or `dismissDone()`.
 * - A refusal's reason (an agent busy) leaves the error line once
 *   `busyReason()` is null again.
 *
 * Lazy: imported only by RestorePane.
 */
import { computed, getCurrentInstance, inject, ref, shallowRef, watch, type Ref } from "vue";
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
  /**
   * What the error line is: a failed listing (Retry), a refusal under a busy
   * agent, a point no longer listed, or a failed action. Any can be dismissed.
   */
  type ErrorKind = "load" | "busy" | "gone" | "action";
  const errorKind = ref<ErrorKind | null>(null);
  function setError(kind: ErrorKind, message: string): void {
    error.value = message;
    errorKind.value = kind;
  }
  function clearError(): void {
    error.value = null;
    errorKind.value = null;
  }
  const loadFailed = computed(() => errorKind.value === "load");
  /** A restore or an undo is running. */
  const running = ref(false);
  const undoTarget = shallowRef<SnapshotMeta | null>(null);
  const restored = shallowRef<SnapshotMeta | null>(null);
  /** Compares by id; replaced (not cleared) on refresh, so a stale read lands in the old map. */
  /** `settled`: a newer read (the confirmation's) was stored; the first read, if later, is dropped. */
  type CompareEntry = { value: Ref<SnapshotCompare | null>; failed: Ref<boolean>; settled: boolean };
  const compares = shallowRef(new Map<string, CompareEntry>());
  let generation = 0;

  const sessions = computed<RestoreSession[]>(() => {
    const cwd = opts.cwd();
    return cwd === null ? [] : groupRestorePoints(list.value, cwd);
  });

  function entry(id: string): CompareEntry {
    const map = compares.value;
    let e = map.get(id);
    if (!e) {
      const made: CompareEntry = { value: shallowRef<SnapshotCompare | null>(null), failed: ref(false), settled: false };
      const cwd = opts.cwd();
      if (cwd !== null) {
        api.compare(cwd, id).then(
          (c) => {
            if (!made.settled) made.value.value = c;
          },
          () => {
            if (!made.settled) made.failed.value = true;
          },
        );
      }
      e = made;
      map.set(id, e);
    }
    return e;
  }

  /** Puts a compare read outside `entry` (the confirmation's) in the cache. */
  function storeCompare(id: string, c: SnapshotCompare | null): void {
    const map = compares.value;
    const e = map.get(id);
    if (e) {
      e.settled = true;
      e.value.value = c;
      e.failed.value = c === null;
    } else {
      map.set(id, { value: shallowRef(c), failed: ref(c === null), settled: true });
    }
  }

  /** What going back to `id` would undo; null until read (or when the read failed). */
  function compareOf(id: string): Ref<SnapshotCompare | null> {
    return entry(id).value;
  }

  /** The compare of `id` could not be read. */
  function compareFailed(id: string): boolean {
    return entry(id).failed.value;
  }

  /** Reads the list again; compares are read again when next asked. */
  async function load(): Promise<void> {
    const cwd = opts.cwd();
    const gen = ++generation;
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
      // A listing read: its own failure is over, and a point found gone is no longer listed.
      if (errorKind.value === "load" || errorKind.value === "gone") clearError();
    } catch (e) {
      if (gen === generation) setError("load", tw("restore.loadError", messageOf(e)));
    } finally {
      if (gen === generation) loading.value = false;
    }
  }

  function refresh(): Promise<void> {
    return load();
  }

  /** The error line closed. */
  function dismissError(): void {
    clearError();
  }

  /** The "Restored to…" line closed; the undo stays at the bottom. */
  function dismissDone(): void {
    restored.value = null;
  }

  // The agent no longer busy: its refusal is no longer the reason.
  watch(
    () => opts.busyReason(),
    (now) => {
      if (now === null && errorKind.value === "busy") clearError();
    },
  );

  async function goBack(id: string): Promise<GoBackResult> {
    if (running.value) return "refused";
    const busy = opts.busyReason();
    if (busy) {
      setError("busy", busy);
      return "refused";
    }
    const point = list.value.find((m) => m.id === id);
    const cwd = opts.cwd();
    if (!point || cwd === null) {
      setError("gone", tw("restore.gone"));
      return "failed";
    }
    running.value = true;
    try {
      // Fresh: the cached compare may predate the agent's last turn.
      let fresh: SnapshotCompare | null = null;
      try {
        fresh = await api.compare(cwd, id);
      } catch {
        // The confirmation says it could not be read.
      }
      storeCompare(id, fresh);
      const ok = await confirm({
        title: confirmTitle(point),
        message: restoreConfirmMessage(fresh),
        confirmLabel: tw("restore.goBack"),
        danger: true,
      });
      if (!ok) return "cancelled";
      const busyNow = opts.busyReason();
      if (busyNow) {
        setError("busy", busyNow);
        return "refused";
      }
      const pre = await api.restore(cwd, id);
      undoTarget.value = pre;
      restored.value = point;
      clearError();
    } catch (e) {
      setError("action", tw("restore.failed", messageOf(e)));
      return "failed";
    } finally {
      running.value = false;
    }
    await load();
    return "restored";
  }

  /** Restores the `pre-restore` of the last restore (the redo); refused while an agent is busy. */
  async function undo(): Promise<void> {
    const target = undoTarget.value;
    const cwd = opts.cwd();
    if (!target || cwd === null || running.value) return;
    const busy = opts.busyReason();
    if (busy) {
      setError("busy", busy);
      return;
    }
    running.value = true;
    try {
      await api.restore(cwd, target.id);
      undoTarget.value = null;
      restored.value = null;
      clearError();
    } catch (e) {
      setError("action", tw("restore.undoFailed", messageOf(e)));
      return;
    } finally {
      running.value = false;
    }
    await load();
  }

  return {
    sessions, loading, error, loadFailed, running, undoTarget, restored,
    compareOf, compareFailed, goBack, undo, refresh, dismissDone, dismissError,
  };
}
