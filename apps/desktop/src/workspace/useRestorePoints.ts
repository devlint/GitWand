/**
 * v4 restore points: the restore pane's state for one task's worktree.
 *
 * - `sessions`: its agent-turn snapshots, grouped (`groupRestorePoints`).
 * - `compareOf(id)`: what going back to a point would undo. Each listing
 *   reads them for every row shown in ONE `snapshot_compare_many` call (the
 *   backend builds the live tree once), never one call per row: up to 50
 *   rows, each a full `add -A` under the read guard, would queue the next
 *   turn capture (write guard) behind them. Kept until the next listing.
 * - `goBack(id)`: refused while `busyReason()` says an agent of the task is
 *   working or waiting (checked at the click and again once the confirmation
 *   is answered), then `snapshot_restore`, whose `pre-restore` becomes
 *   `undoTarget` until the next restore or the undo.
 * - The confirmation reads the compare afresh (the cached one may predate the
 *   agent's last turn) and caches what it read.
 * - `restored`: the point just restored, for the "Restored to…" line; it
 *   stays until the next restore, the undo or `dismissDone()`.
 * - `undoTarget` and `restored` outlive the pane: they are kept by worktree
 *   (module-level `memory`), so closing the restore view and opening it again
 *   still offers the undo.
 * - A restore that fails after its `pre-restore` was written (HEAD moved,
 *   then the index could not be written) still offers that `pre-restore` as
 *   the undo, the error line staying.
 * - A refusal's reason (an agent busy) leaves the error line once
 *   `busyReason()` is null again.
 *
 * Lazy: imported only by RestorePane.
 */
import { computed, getCurrentInstance, inject, ref, shallowRef, watch, type Ref } from "vue";
import {
  snapshotCompare,
  snapshotCompareMany,
  snapshotList,
  snapshotRestore,
  type SnapshotCompare,
  type SnapshotMeta,
} from "../utils/backend";
import { tw } from "../utils/workspaceStrings";
import { pathKey } from "./paths";
import { confirmTitle, groupRestorePoints, restoreConfirmMessage, type RestoreSession } from "./restorePoints";

export interface RestorePointsApi {
  list: typeof snapshotList;
  compare: typeof snapshotCompare;
  compareMany: typeof snapshotCompareMany;
  restore: typeof snapshotRestore;
}

/** What the last restore of a worktree left to undo, by `pathKey`: survives the pane's unmount. */
interface Remembered {
  undoTarget: SnapshotMeta | null;
  restored: SnapshotMeta | null;
}
const memory = new Map<string, Remembered>();

/** Reset module-level state. Used in tests only. */
export function __resetRestoreMemoryForTests(): void {
  memory.clear();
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
  const api: RestorePointsApi = opts.api ?? {
    list: snapshotList,
    compare: snapshotCompare,
    compareMany: snapshotCompareMany,
    restore: snapshotRestore,
  };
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
  const startCwd = opts.cwd();
  const kept = startCwd === null ? undefined : memory.get(pathKey(startCwd));
  const undoTarget = shallowRef<SnapshotMeta | null>(kept?.undoTarget ?? null);
  const restored = shallowRef<SnapshotMeta | null>(kept?.restored ?? null);
  /** Sets the undo and the done line, and keeps them for the worktree beyond this pane. */
  function setUndo(cwd: string | null, target: SnapshotMeta | null, point: SnapshotMeta | null): void {
    undoTarget.value = target;
    restored.value = point;
    if (cwd === null) return;
    if (target === null && point === null) memory.delete(pathKey(cwd));
    else memory.set(pathKey(cwd), { undoTarget: target, restored: point });
  }
  /** Compares by id; replaced by each listing, so a stale read lands in the old map. */
  /** `settled`: a newer read (the confirmation's) was stored; the first read, if later, is dropped. */
  type CompareEntry = { value: Ref<SnapshotCompare | null>; failed: Ref<boolean>; settled: boolean };
  const compares = shallowRef(new Map<string, CompareEntry>());
  let generation = 0;

  const sessions = computed<RestoreSession[]>(() => {
    const cwd = opts.cwd();
    return cwd === null ? [] : groupRestorePoints(list.value, cwd);
  });

  function newEntry(): CompareEntry {
    return { value: shallowRef<SnapshotCompare | null>(null), failed: ref(false), settled: false };
  }

  /** A row's entry; every listed row has one (`show`), filled by the listing's batch. */
  function entry(id: string): CompareEntry {
    const map = compares.value;
    let e = map.get(id);
    if (!e) {
      e = newEntry();
      map.set(id, e);
    }
    return e;
  }

  /**
   * Shows listing `l`: new compare entries for its rows, all read in one
   * batch. A read the confirmation stored meanwhile (`settled`) wins.
   */
  function show(l: SnapshotMeta[], cwd: string): void {
    list.value = l;
    // The remembered undo outlives the pane, not its snapshot: a pre-restore
    // no longer listed (pruned, the task's worktree removed and its refs
    // with it) is no way back any more.
    const target = undoTarget.value;
    if (target && !l.some((m) => m.id === target.id)) setUndo(cwd, null, null);
    const map = new Map<string, CompareEntry>();
    const ids = groupRestorePoints(l, cwd).flatMap((s) => s.points.map((p) => p.id));
    for (const id of ids) map.set(id, newEntry());
    compares.value = map;
    if (ids.length === 0) return;
    api.compareMany(cwd, ids).then(
      (entries) => {
        const byId = new Map(entries.map((x) => [x.id, x]));
        for (const [id, e] of map) {
          if (e.settled) continue;
          const got = byId.get(id)?.compare ?? null;
          if (got) e.value.value = got;
          else e.failed.value = true;
        }
      },
      () => {
        for (const e of map.values()) if (!e.settled) e.failed.value = true;
      },
    );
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

  /** Reads the list again, and the compares of its rows (one batch). */
  async function load(): Promise<void> {
    const cwd = opts.cwd();
    const gen = ++generation;
    if (cwd === null) {
      list.value = [];
      compares.value = new Map();
      return;
    }
    loading.value = true;
    try {
      const l = await api.list(cwd);
      if (gen !== generation) return;
      show(l, cwd);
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
    setUndo(opts.cwd(), undoTarget.value, null);
  }

  /**
   * After a failed restore of `id` begun at `since`: the `pre-restore` it
   * wrote (its label names `id`, it is not older than the click), newest
   * first; offered as the undo. Its listing is shown too: the restore may
   * have moved HEAD, so the compares are read again.
   */
  async function offerPartialUndo(cwd: string, id: string, since: number): Promise<void> {
    // Loads started before this listing have this generation; a later one, more.
    const startGen = generation;
    let l: SnapshotMeta[];
    try {
      l = await api.list(cwd);
    } catch {
      // A load already running is left to finish and show its listing.
      return;
    }
    const label = `before restoring ${id}`;
    const pre = l
      .filter((m) => m.kind === "pre-restore" && m.label === label && m.timestampMs >= since)
      .sort((a, b) => b.timestampMs - a.timestampMs)[0];
    if (pre) setUndo(cwd, pre, null);
    // A load started since is newer than this listing (and lists the
    // pre-restore too): it shows its own. Otherwise this listing is newer than
    // any load still running, whose listing predates the pre-restore and
    // would drop the undo: they are dropped.
    if (generation !== startGen) return;
    ++generation;
    loading.value = false;
    show(l, cwd);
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
    const clickedAt = Date.now();
    let restoring = false;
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
      restoring = true;
      const pre = await api.restore(cwd, id);
      setUndo(cwd, pre, point);
      clearError();
    } catch (e) {
      setError("action", tw("restore.failed", messageOf(e)));
      // A restore refused before writing (another worktree's branch) left no
      // pre-restore; one that failed halfway did, and it is the way back.
      if (restoring) await offerPartialUndo(cwd, id, clickedAt);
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
      setUndo(cwd, null, null);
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
