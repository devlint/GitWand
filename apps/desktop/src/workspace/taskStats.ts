// taskStats.ts — the +/− line counts shown on a sidebar row, read through a
// throttled queue so ~40 tasks never mean 40 parallel git processes.
// Pure apart from the shallow ref holding the result: the reader and the clock
// are injected; timers are plain setTimeout.

import { shallowRef, type ShallowRef } from "vue";
import type { TaskChanges, TaskTarget } from "../utils/backend-task-changes";
import type { TaskGroup } from "./useTasks";

export interface TaskStat {
  additions: number;
  deletions: number;
  files: number;
  truncated: boolean;
  target: TaskTarget | null;
  /** Files left in conflict. */
  conflicts: number;
  /** Files with changes no commit holds yet (the task's committed files are not counted). */
  uncommitted: number;
}

/** Sum of the rows' additions / deletions (a binary row counts as a file, 0 lines). */
export function statOf(c: TaskChanges): TaskStat {
  let additions = 0;
  let deletions = 0;
  for (const f of c.files) {
    additions += f.additions;
    deletions += f.deletions;
  }
  const conflicts = c.files.filter((f) => f.conflicted).length;
  const uncommitted = c.files.filter((f) => f.uncommitted).length;
  return { additions, deletions, files: c.files.length, truncated: c.truncated, target: c.target, conflicts, uncommitted };
}

/** Shown on a row: known, not truncated, and at least one line added or removed. */
export function showsStat(s: TaskStat | null | undefined): s is TaskStat {
  return !!s && !s.truncated && s.additions + s.deletions > 0;
}

/** Intl compact notation in `locale`: two significant digits, so at most one fraction digit (1.2K, 12K). */
export function formatStatCount(n: number, locale: string): string {
  return new Intl.NumberFormat(locale, { notation: "compact" }).format(n);
}

/** The paths to read: tasks without an error, each path once, in listing order. */
export function statTargets(groups: readonly TaskGroup[]): string[] {
  const seen = new Set<string>();
  for (const g of groups) for (const t of g.tasks) if (!t.error) seen.add(t.path);
  return [...seen];
}

export const STATS_CONCURRENCY = 2;
export const STATS_SWEEP_MIN_AGE_MS = 15_000;
export const STATS_TASK_MIN_AGE_MS = 5_000;

interface Entry {
  path: string;
  /** Start time of the last read, or of the last accept. */
  lastStart: number | undefined;
  /** Bumped by each read start and each accept; a result of an older one is dropped. */
  seq: number;
  inflight: boolean;
  queued: boolean;
  rerun: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createTaskStats(deps: { load(path: string): Promise<TaskChanges>; now?: () => number }) {
  const now = deps.now ?? Date.now;
  const stats = shallowRef<ReadonlyMap<string, TaskStat>>(new Map());
  const entries = new Map<string, Entry>();
  let queue: Entry[] = [];
  let running = 0;
  let stopped = false;
  let waiters: Array<() => void> = [];

  function setValue(path: string, v: TaskStat | null): void {
    const next = new Map(stats.value);
    if (v) next.set(path, v);
    else if (!next.delete(path)) return;
    stats.value = next;
  }

  function checkIdle(): void {
    if (running === 0 && queue.length === 0) {
      const w = waiters;
      waiters = [];
      for (const fn of w) fn();
    }
  }

  function entryFor(path: string): Entry {
    let e = entries.get(path);
    if (!e) {
      e = { path, lastStart: undefined, seq: 0, inflight: false, queued: false, rerun: false, timer: null };
      entries.set(path, e);
    }
    return e;
  }

  function clearTimer(e: Entry): void {
    if (e.timer !== null) {
      clearTimeout(e.timer);
      e.timer = null;
    }
  }

  function enqueue(e: Entry): void {
    if (e.queued || e.inflight) return;
    e.queued = true;
    queue.push(e);
  }

  function pump(): void {
    while (!stopped && running < STATS_CONCURRENCY && queue.length) {
      const e = queue.shift()!;
      e.queued = false;
      start(e);
    }
    checkIdle();
  }

  function start(e: Entry): void {
    clearTimer(e);
    e.lastStart = now();
    const seq = ++e.seq;
    e.inflight = true;
    running++;
    let p: Promise<TaskChanges>;
    try {
      p = deps.load(e.path);
    } catch (err) {
      p = Promise.reject(err);
    }
    const current = () => !stopped && entries.get(e.path) === e && e.seq === seq;
    p.then(
      (c) => {
        if (current()) setValue(e.path, statOf(c));
      },
      () => {
        if (current()) setValue(e.path, null);
      },
    ).finally(() => {
      running--;
      e.inflight = false;
      if (e.rerun) {
        e.rerun = false;
        if (!stopped && entries.get(e.path) === e) enqueue(e);
      }
      pump();
    });
  }

  function request(paths: readonly string[], opts: { minAgeMs: number; trailing: boolean }): void {
    if (stopped) return;
    for (const path of paths) {
      const e = entryFor(path);
      if (e.inflight) {
        if (opts.trailing) e.rerun = true;
        continue;
      }
      if (e.queued) continue;
      const age = e.lastStart === undefined ? Infinity : now() - e.lastStart;
      if (age >= opts.minAgeMs) {
        clearTimer(e);
        enqueue(e);
      } else if (opts.trailing && e.timer === null) {
        e.timer = setTimeout(() => {
          e.timer = null;
          if (stopped || entries.get(path) !== e) return;
          enqueue(e);
          pump();
        }, opts.minAgeMs - age);
      }
    }
    pump();
  }

  function accept(path: string, c: TaskChanges): void {
    // A path no listing has asked for (never requested, or dropped by `retain`) is not kept.
    const e = entries.get(path);
    if (stopped || !e) return;
    clearTimer(e);
    if (e.queued) {
      queue = queue.filter((q) => q !== e);
      e.queued = false;
    }
    e.rerun = false;
    e.lastStart = now();
    e.seq++;
    setValue(path, statOf(c));
    checkIdle();
  }

  function retain(paths: readonly string[]): void {
    const keep = new Set(paths);
    let dropped = false;
    for (const [path, e] of entries) {
      if (keep.has(path)) continue;
      clearTimer(e);
      e.rerun = false;
      entries.delete(path);
      dropped = true;
    }
    if (!dropped) return;
    queue = queue.filter((e) => {
      if (entries.get(e.path) === e) return true;
      e.queued = false;
      return false;
    });
    const next = new Map(stats.value);
    let changed = false;
    for (const path of next.keys()) {
      if (!keep.has(path)) {
        next.delete(path);
        changed = true;
      }
    }
    if (changed) stats.value = next;
    checkIdle();
  }

  function idle(): Promise<void> {
    if (running === 0 && queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => waiters.push(resolve));
  }

  function stop(): void {
    stopped = true;
    for (const e of entries.values()) clearTimer(e);
    entries.clear();
    queue = [];
    checkIdle();
  }

  return { stats: stats as Readonly<ShallowRef<ReadonlyMap<string, TaskStat>>>, request, accept, retain, idle, stop };
}
