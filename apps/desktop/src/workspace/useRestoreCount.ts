// useRestoreCount — the selected task's restore-point count, for the status bar chip.
//   - only the selected task is read, with one `snapshot_list`; one read in flight at most;
//   - a selection change blanks the count at once and reads at once;
//   - refs, window focus and a turn end (a capture for the selected worktree) ask for a read,
//     throttled as the stats reads are: a read < STATS_TASK_MIN_AGE_MS old is not repeated at
//     once, it runs once when that age is reached (trailing); a request during a read reads
//     once more after it;
//   - Time Machine off: nothing is read, the count is null; turned on, the next trigger reads;
//   - null while unknown, when the read fails, and at 0 (the chip never shows a count it has not read).
// An answer for a previous selection is dropped (sequence guard).

import { ref, watch, type Ref } from "vue";
import { snapshotList } from "../utils/backend";
import { samePath } from "./paths";
import { restorePointCount } from "./restorePoints";
import { STATS_TASK_MIN_AGE_MS } from "./taskStats";

export function useRestoreCount(o: {
  selectedPath: Readonly<Ref<string | null>>;
  enabled: () => boolean;
  onCaptured: (cb: (worktreePath: string) => void) => () => void;
  list?: typeof snapshotList;
  now?: () => number;
}): {
  count: Readonly<Ref<number | null>>;
  /** The selected task's refs or head changed. */
  onRefs(): void;
  /** The window got the focus back. */
  onFocus(): void;
  stop(): void;
} {
  const list = o.list ?? snapshotList;
  const now = o.now ?? Date.now;
  const count = ref<number | null>(null);
  let seq = 0;
  let stopped = false;
  let inFlight = false;
  let again = false;
  let lastAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function read(): void {
    clearTimer();
    const path = o.selectedPath.value;
    if (stopped || path === null || !o.enabled()) return;
    const mine = ++seq;
    inFlight = true;
    again = false;
    lastAt = now();
    list(path).then(
      (l) => settle(mine, () => restorePointCount(l, path) || null),
      () => settle(mine, () => null),
    );
  }

  function settle(mine: number, value: () => number | null): void {
    if (stopped || mine !== seq) return;
    inFlight = false;
    count.value = o.enabled() ? value() : null;
    if (again) request();
  }

  /** A targeted request: throttled, trailing, and one more read after a read in flight. */
  function request(): void {
    if (stopped || o.selectedPath.value === null || !o.enabled()) return;
    if (inFlight) {
      again = true;
      return;
    }
    const wait = lastAt + STATS_TASK_MIN_AGE_MS - now();
    if (wait <= 0) {
      read();
      return;
    }
    if (timer !== null) return; // the trailing read is already scheduled
    timer = setTimeout(() => {
      timer = null;
      request();
    }, wait);
  }

  // The selection changing blanks the count at once and reads at once; an answer in flight is dropped.
  const stopSelection = watch(
    o.selectedPath,
    () => {
      // A selection change reads at once: the previous task's read may still be in flight, its answer is dropped by `seq`.
      seq++;
      inFlight = false;
      again = false;
      lastAt = -Infinity;
      clearTimer();
      count.value = null;
      read();
    },
    { flush: "sync", immediate: true },
  );

  // Time Machine turned off: the count goes away and nothing pending runs.
  const stopEnabled = watch(
    () => o.enabled(),
    (on) => {
      if (on) {
        request();
        return;
      }
      seq++;
      inFlight = false;
      again = false;
      clearTimer();
      count.value = null;
    },
    { flush: "sync" },
  );

  const offCaptured = o.onCaptured((worktreePath) => {
    const path = o.selectedPath.value;
    if (path !== null && samePath(worktreePath, path)) request();
  });

  function stop(): void {
    stopped = true;
    seq++;
    clearTimer();
    stopSelection();
    stopEnabled();
    offCaptured();
  }

  return { count, onRefs: request, onFocus: request, stop };
}
