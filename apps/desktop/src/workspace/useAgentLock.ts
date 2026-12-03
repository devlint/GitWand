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
}

interface Entry {
  cwd: string;
  /** What the last successful call left. */
  applied: boolean;
  wanted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createAgentLock(deps: AgentLockDeps): { stop(): void } {
  const entries = new Map<string, Entry>();

  /** Each linked worktree with the cwd to lock it from, and whether an agent runs in it. */
  function compute(): Map<string, { cwd: string; has: boolean }> {
    const out = new Map<string, { cwd: string; has: boolean }>();
    const removing = deps.removalPath?.() ?? null;
    for (const t of deps.tasks()) {
      if (t.isMain || out.has(t.path)) continue;
      out.set(t.path, { cwd: t.repoPath, has: t.path !== removing && hasAgent(deps.tabsFor(t.path)) });
    }
    return out;
  }

  async function apply(path: string, e: Entry) {
    e.timer = null;
    if (e.wanted === e.applied) return;
    const active = e.wanted;
    try {
      await deps.setLock(e.cwd, path, active);
      e.applied = active;
    } catch {
      // Left as it was: the next change retries.
    }
  }

  function update(path: string, e: Entry, has: boolean) {
    if (e.wanted === has) return;
    e.wanted = has;
    if (e.timer) clearTimeout(e.timer);
    e.timer = setTimeout(() => void apply(path, e), deps.debounceMs);
  }

  function reconcile() {
    const now = compute();
    for (const [path, { cwd, has }] of now) {
      let e = entries.get(path);
      if (!e) {
        if (!has) continue;
        e = { cwd, applied: false, wanted: false, timer: null };
        entries.set(path, e);
      }
      e.cwd = cwd;
      update(path, e, has);
    }
    // Tasks that are gone (repository closed): our lock, if held, comes off.
    for (const [path, e] of entries) if (!now.has(path)) update(path, e, false);
  }

  const handle: WatchHandle = watch(
    () =>
      [...compute()]
        .map(([p, v]) => `${p}\n${v.cwd}\n${v.has ? 1 : 0}`)
        .sort()
        .join("\0"),
    reconcile,
    { flush: "sync", immediate: true },
  );

  return {
    stop() {
      handle.stop();
      for (const e of entries.values()) if (e.timer) clearTimeout(e.timer);
      entries.clear();
    },
  };
}
