// useTaskStats — wires the throttled task stats (taskStats.ts) to the sidebar's
// refresh triggers, and reads the selected task's ahead count.
//   - the listing changing reads only what changed (new tasks, and the tasks of a repository whose
//     list changed; a read < 15 s old is skipped, no trailing), never while the window is hidden;
//   - terminal output in a task, debounced per task, asks for that task alone;
//   - refs / head changes ask for the selected task and read its ahead again;
//   - window focus sweeps every task and reads the ahead again;
//   - the ahead re-read an output asks for is throttled to once per 5 s per path (trailing).
// Nothing is read in a repository whose folder may not be used; its tasks are new again once it may.
// An ahead answer for a previously selected task is dropped (sequence guard).

import { ref, watch, type Ref, type ShallowRef } from "vue";
import { useRepoAdmission } from "../composables/useRepoAdmission";
import { taskChanges, type TaskChanges } from "../utils/backend-task-changes";
import { gitAheadBehind, type RefStanding } from "../utils/backend-integration";
import { readAhead } from "./taskAhead";
import {
  STATS_SWEEP_MIN_AGE_MS,
  STATS_TASK_MIN_AGE_MS,
  createTaskStats,
  statTargets,
  type TaskStat,
} from "./taskStats";
import { TREE_OUTPUT_DEBOUNCE_MS } from "./treePaneRefresh";
import type { TaskGroup } from "./useTasks";

export function useTaskStats(opts: {
  groups: Readonly<Ref<readonly TaskGroup[]>>;
  selectedPath: Readonly<Ref<string | null>>;
  load?: (path: string) => Promise<TaskChanges>;
  standing?: (cwd: string, ref: string) => Promise<RefStanding>;
}): {
  stats: Readonly<ShallowRef<ReadonlyMap<string, TaskStat>>>;
  /** The selected task's ahead count; null while unknown, and at once when the selection changes. */
  ahead: Readonly<Ref<number | null>>;
  onOutput(scope: string): void;
  onRefs(): void;
  onFocus(): void;
  accept(path: string, c: TaskChanges): void;
  stop(): void;
} {
  const standing = opts.standing ?? gitAheadBehind;
  const core = createTaskStats({ load: opts.load ?? taskChanges });
  const ahead = ref<number | null>(null);
  const debounces = new Map<string, ReturnType<typeof setTimeout>>();
  let aheadSeq = 0;
  let stopped = false;
  // Start of the selected path's last ahead read, and the trailing re-read an output left waiting.
  const aheadAt = new Map<string, number>();
  let aheadTimer: ReturnType<typeof setTimeout> | null = null;

  const { blockOf } = useRepoAdmission();
  /** The groups to read: a folder's state changes before its tasks are listed again. */
  const usable = (): readonly TaskGroup[] => opts.groups.value.filter((g) => !blockOf(g.repoPath));

  const sweep = { minAgeMs: STATS_SWEEP_MIN_AGE_MS, trailing: false };
  const targeted = { minAgeMs: STATS_TASK_MIN_AGE_MS, trailing: true };

  function readSelectedAhead(): void {
    const seq = ++aheadSeq;
    const path = opts.selectedPath.value;
    if (stopped || path === null) {
      ahead.value = null;
      return;
    }
    const target = core.stats.value.get(path)?.target ?? null;
    if (!target) {
      ahead.value = null;
      return;
    }
    aheadAt.set(path, Date.now());
    void readAhead(path, target, standing).then((n) => {
      if (!stopped && seq === aheadSeq) ahead.value = n;
    });
  }

  /** The eligible task paths of each repository, as of the previous listing. */
  let known = new Map<string, string>();
  const stopGroups = watch(
    usable,
    (groups) => {
      const next = new Map<string, string>();
      const changed: string[] = [];
      for (const g of groups) {
        const paths = statTargets([g]);
        const key = paths.join("\u0000");
        next.set(g.repoPath, key);
        if (known.get(g.repoPath) !== key) changed.push(...paths);
      }
      core.retain(statTargets(groups));
      // Hidden: `known` stays as it was, so the first visible listing (or the
      // visibilitychange sweep below) still finds these tasks new.
      if (typeof document !== "undefined" && document.hidden) return;
      known = next;
      if (changed.length > 0) core.request(changed, sweep);
    },
    { immediate: true, flush: "sync" },
  );

  // The selection changing blanks the previous task's count at once, then re-reads.
  const stopSelection = watch(
    opts.selectedPath,
    () => {
      ahead.value = null;
      aheadSeq++;
      // The throttle follows the selection: no trailing read for the old path, no stale stamps.
      if (aheadTimer !== null) clearTimeout(aheadTimer);
      aheadTimer = null;
      aheadAt.clear();
    },
    { flush: "sync" },
  );

  const stopAhead = watch(
    () => {
      const path = opts.selectedPath.value;
      const t = path === null ? null : (core.stats.value.get(path)?.target ?? null);
      return `${path ?? ""}\u0000${t ? `${t.ref}\u0000${t.source}` : ""}`;
    },
    readSelectedAhead,
    { immediate: true, flush: "sync" },
  );

  /** An output-driven re-read: at most one per STATS_TASK_MIN_AGE_MS for a path, the last one deferred. */
  function readSelectedAheadThrottled(path: string): void {
    const wait = (aheadAt.get(path) ?? -Infinity) + STATS_TASK_MIN_AGE_MS - Date.now();
    if (wait <= 0) {
      readSelectedAhead();
      return;
    }
    if (aheadTimer !== null) return; // the trailing read is already scheduled
    aheadTimer = setTimeout(() => {
      aheadTimer = null;
      if (!stopped) readSelectedAhead();
    }, wait);
  }

  function onOutput(scope: string): void {
    if (stopped) return;
    const prev = debounces.get(scope);
    if (prev !== undefined) clearTimeout(prev);
    debounces.set(
      scope,
      setTimeout(() => {
        debounces.delete(scope);
        if (stopped || !statTargets(usable()).includes(scope)) return;
        core.request([scope], targeted);
        // An agent's commit moves no ref the watcher sees: output in the selected task re-reads its ahead.
        if (scope === opts.selectedPath.value) readSelectedAheadThrottled(scope);
      }, TREE_OUTPUT_DEBOUNCE_MS),
    );
  }

  function onRefs(): void {
    if (stopped) return;
    const path = opts.selectedPath.value;
    if (path !== null && statTargets(usable()).includes(path)) core.request([path], targeted);
    readSelectedAhead();
  }

  function onFocus(): void {
    if (stopped) return;
    core.request(statTargets(usable()), sweep);
    readSelectedAhead();
  }

  // A window shown again without a focus event (tab switch, un-minimise) catches up too.
  const onVisible = () => {
    if (!document.hidden) onFocus();
  };
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("visibilitychange", onVisible);
  }

  function stop(): void {
    if (typeof document !== "undefined" && document.removeEventListener) {
      document.removeEventListener("visibilitychange", onVisible);
    }
    stopped = true;
    aheadSeq++;
    stopGroups();
    stopSelection();
    stopAhead();
    if (aheadTimer !== null) clearTimeout(aheadTimer);
    aheadTimer = null;
    for (const t of debounces.values()) clearTimeout(t);
    debounces.clear();
    core.stop();
  }

  return { stats: core.stats, ahead, onOutput, onRefs, onFocus, accept: core.accept, stop };
}
