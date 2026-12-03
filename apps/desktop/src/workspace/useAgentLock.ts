/**
 * Lock a linked worktree while an agent runs in it (spec "Lock while an agent
 * runs"), so `git worktree remove` / prune elsewhere cannot take it away.
 *
 * "Has an agent": a live tab where an agent has been seen and that has not
 * exited (`hasAgent`). Only linked worktrees: the main checkout never locks.
 * Each false -> true / true -> false change is applied once, after `debounceMs`
 * of staying that way, so a flapping status costs one call. A task that
 * disappears (its repository closed) counts as "no agent". A path whose removal
 * dialog is open is "no agent" too: Task 6 lifted our lock on purpose and it
 * must not come back until the dialog closes.
 */
import { watch, type WatchHandle } from "vue";
import type { TerminalTab } from "../composables/useTerminalSessions";
import type { AgentLockResult } from "../utils/backend-tasks";
import { samePath } from "./paths";
import { hasAgent } from "./useTaskArchive";
import type { Task } from "./useTasks";

export interface AgentLockDeps {
  /** Every task of every open repository (a worktree listed twice is one). */
  tasks(): readonly Task[];
  /** The tabs under a task's path, read without creating a scope. */
  tabsFor(scope: string): readonly TerminalTab[];
  setLock(cwd: string, path: string, active: boolean): Promise<AgentLockResult>;
  /** The worktree whose removal dialog is open, if any. */
  removalPath?(): string | null;
  debounceMs: number;
  /** A lock call that takes longer counts as failed (default 15 s). */
  callTimeoutMs?: number;
  /** How long `stop` waits for the locks to come off before giving up (default 2 s). */
  releaseTimeoutMs?: number;
}

interface Entry {
  cwd: string;
  /** What the last successful call left (the listing's flag for a path first seen locked). */
  applied: boolean;
  wanted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  /** The call in flight and what it asked for (`stop` undoes a lock it lands). */
  call: { promise: Promise<unknown>; active: boolean } | null;
  /** Consecutive failed calls since the state last changed. */
  tries: number;
  /** The task is gone from the listing. */
  gone: boolean;
}

/** A failed call is retried at the debounce interval, this many times. */
const MAX_TRIES = 3;

export function createAgentLock(deps: AgentLockDeps): {
  /**
   * Stops watching and lifts, best effort, the locks this watcher applied (or
   * was applying): before an interface switch and on unmount, so none is left
   * behind. Resolves once those calls have settled.
   */
  stop(): Promise<void>;
} {
  const entries = new Map<string, Entry>();
  /** Timeouts of the calls in flight: cleared by `stop`. */
  const timeouts = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;
  /** The entries as they were when `stop` ran (it empties `entries`). */
  let atStop: ReadonlyMap<string, Entry> = new Map();

  /** Each linked worktree with the cwd to lock it from, and whether an agent runs in it. */
  function compute(): Map<string, { cwd: string; has: boolean; locked: boolean }> {
    const out = new Map<string, { cwd: string; has: boolean; locked: boolean }>();
    const removing = deps.removalPath?.() ?? null;
    for (const t of deps.tasks()) {
      if (t.isMain || [...out.keys()].some((p) => samePath(p, t.path))) continue;
      out.set(t.path, {
        cwd: t.repoPath,
        has: !(removing !== null && samePath(t.path, removing)) && hasAgent(deps.tabsFor(t.path)),
        locked: t.isLocked,
      });
    }
    return out;
  }

  /** `call`, or a rejection once it has taken longer than the timeout. */
  function bounded<T>(call: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        timeouts.delete(timer);
        reject(new Error("lock call timed out"));
      }, deps.callTimeoutMs ?? 15_000);
      timeouts.add(timer);
      const done = () => (clearTimeout(timer), timeouts.delete(timer));
      call.then(
        (v) => (done(), resolve(v)),
        (err) => (done(), reject(err)),
      );
    });
  }

  function drop(path: string, e: Entry) {
    if (e.gone && !e.applied && !e.wanted && !e.timer && !e.inFlight) entries.delete(path);
  }

  function schedule(path: string, e: Entry) {
    if (stopped) return;
    if (e.timer) clearTimeout(e.timer);
    e.timer = setTimeout(() => {
      e.timer = null;
      void run(path, e);
    }, deps.debounceMs);
  }

  /** Brings the lock to what is wanted; one call at a time, again if the want changed meanwhile. */
  async function run(path: string, e: Entry) {
    if (e.inFlight || stopped) return;
    while (e.wanted !== e.applied && !stopped) {
      const active = e.wanted;
      e.inFlight = true;
      const promise = deps.setLock(e.cwd, path, active);
      e.call = { promise, active };
      try {
        await bounded(promise);
        e.applied = active;
        e.tries = 0;
      } catch {
        e.inFlight = false;
        e.call = null;
        // A lock call that timed out may still land: a lock it takes after
        // all is undone unless it is (still) wanted, else it counts as ours.
        if (active) {
          void promise.then(
            (outcome) => {
              if (outcome !== "locked") return;
              // The path is someone else's to manage now: this entry was
              // dropped and a new one took over (which may want the lock, or,
              // once stopped, lifts it itself). As it was at stop, since
              // `stop` empties the map.
              const current = (stopped ? atStop : entries).get(path);
              if (current !== undefined && current !== e) return;
              if (stopped || !e.wanted) void deps.setLock(e.cwd, path, false).catch(() => {});
              else if (!e.inFlight) e.applied = true;
            },
            () => {},
          );
        }
        if (++e.tries < MAX_TRIES) schedule(path, e);
        return;
      }
      e.inFlight = false;
      e.call = null;
    }
    drop(path, e);
  }

  function update(path: string, e: Entry, has: boolean) {
    if (e.wanted === has) return;
    e.wanted = has;
    e.tries = 0;
    schedule(path, e);
  }

  function reconcile() {
    const now = compute();
    for (const [path, { cwd, has, locked }] of now) {
      let e = entries.get(path);
      if (!e) {
        // A path first seen already locked may hold a lock of ours from an
        // earlier page life (the backend leaves our own pid's locks to this
        // watcher): lift it unless an agent runs. The backend lifts only our own.
        if (!has && !locked) continue;
        e = { cwd, applied: locked, wanted: locked, timer: null, inFlight: false, call: null, tries: 0, gone: false };
        entries.set(path, e);
      }
      e.cwd = cwd;
      e.gone = false;
      update(path, e, has);
    }
    // Tasks that are gone (repository closed): our lock, if held, comes off.
    for (const [path, e] of entries) {
      if (now.has(path)) continue;
      e.gone = true;
      update(path, e, false);
      drop(path, e);
    }
  }

  const handle: WatchHandle = watch(
    () =>
      [...compute()]
        .map(([p, v]) => `${p}\n${v.cwd}\n${v.has ? 1 : 0}${v.locked ? 1 : 0}`)
        .sort()
        .join("\0"),
    reconcile,
    { flush: "sync", immediate: true },
  );

  return {
    stop() {
      if (stopped) return Promise.resolve();
      stopped = true;
      handle.stop();
      for (const e of entries.values()) if (e.timer) clearTimeout(e.timer);
      for (const t of timeouts) clearTimeout(t);
      timeouts.clear();
      // Ours, or being made ours by a call still running (undone once it
      // lands): the backend unlocks only a lock carrying our pid.
      const unlock = (path: string, e: Entry) => deps.setLock(e.cwd, path, false);
      const releases = [...entries].flatMap(([path, e]): Promise<unknown>[] => {
        if (e.call) {
          const { promise, active } = e.call;
          return [promise.then(() => (active ? unlock(path, e) : undefined))];
        }
        return e.applied ? [unlock(path, e)] : [];
      });
      atStop = new Map(entries);
      entries.clear();
      // Best effort, bounded: the interface switch and unmount go on after it.
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deps.releaseTimeoutMs ?? 2_000);
        void Promise.allSettled(releases).then(() => (clearTimeout(timer), resolve()));
      });
    },
  };
}
