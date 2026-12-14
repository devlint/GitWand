// useTaskStats — wires the throttled task stats (taskStats.ts) to the sidebar's
// refresh triggers, and reads the selected task's ahead count.
//   - the listing changing sweeps every listed task (skips a read < 15 s old, no trailing);
//   - terminal output in a task, debounced per task, asks for that task alone;
//   - refs / head changes ask for the selected task and read its ahead again;
//   - window focus reads the ahead again (the listing refresh it causes sweeps).
// An ahead answer for a previously selected task is dropped (sequence guard).

import { ref, watch, type Ref, type ShallowRef } from "vue";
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
    void readAhead(path, target, standing).then((n) => {
      if (!stopped && seq === aheadSeq) ahead.value = n;
    });
  }

  const stopGroups = watch(
    opts.groups,
    (groups) => {
      core.retain(statTargets(groups));
      core.request(statTargets(groups), { minAgeMs: STATS_SWEEP_MIN_AGE_MS, trailing: false });
    },
    { immediate: true, flush: "sync" },
  );

  // The selection changing blanks the previous task's count at once, then re-reads.
  const stopSelection = watch(
    opts.selectedPath,
    () => {
      ahead.value = null;
      aheadSeq++;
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

  function onOutput(scope: string): void {
    if (stopped) return;
    const prev = debounces.get(scope);
    if (prev !== undefined) clearTimeout(prev);
    debounces.set(
      scope,
      setTimeout(() => {
        debounces.delete(scope);
        if (stopped || !statTargets(opts.groups.value).includes(scope)) return;
        core.request([scope], targeted);
        // An agent's commit moves no ref the watcher sees: output in the selected task re-reads its ahead.
        if (scope === opts.selectedPath.value) readSelectedAhead();
      }, TREE_OUTPUT_DEBOUNCE_MS),
    );
  }

  function onRefs(): void {
    if (stopped) return;
    const path = opts.selectedPath.value;
    if (path !== null) core.request([path], targeted);
    readSelectedAhead();
  }

  function onFocus(): void {
    if (!stopped) readSelectedAhead();
  }

  function stop(): void {
    stopped = true;
    aheadSeq++;
    stopGroups();
    stopSelection();
    stopAhead();
    for (const t of debounces.values()) clearTimeout(t);
    debounces.clear();
    core.stop();
  }

  return { stats: core.stats, ahead, onOutput, onRefs, onFocus, accept: core.accept, stop };
}
