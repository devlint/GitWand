/**
 * The run working in a task, as Integration reads it (D7, D15): the origin of an
 * active run (`isActiveRun`: alive, mid-turn; a run at `yourTurn` does not count),
 * and whether that origin locks the residual: a run of the Action key
 * `resolve-conflicts` (the built-in, or whatever replaced it under that key),
 * whether a person or a Bot started it — two writers on the conflicted files either way. WorkspaceBody provides the service over its
 * tabs and run records; this module holds the pure reading.
 */
import type { InjectionKey } from "vue";
import type { TerminalTab } from "../composables/useTerminalSessions";
import { isActiveRun } from "./botDecide";
import type { RunOrigin } from "./runRecords";

export interface RunActivity {
  /** Reactive: the origin of an active run (D7) in the task, else null. */
  activeOrigin(taskPath: string): RunOrigin | null;
}
export const RUN_ACTIVITY_KEY = Symbol.for("gitwand.runActivity") as InjectionKey<RunActivity>;

/** The Action key whose run locks the residual (D15). */
export const RESIDUAL_LOCK_KEY = "resolve-conflicts";

export function isResidualLock(o: RunOrigin | null): boolean {
  return (o?.kind === "action" && o.key === RESIDUAL_LOCK_KEY) || (o?.kind === "bot" && o.actionKey === RESIDUAL_LOCK_KEY);
}

/**
 * The origin of an active run among `tabs`; with several, the one that locks the
 * residual first (another run in the task never hides the lock). null: no active
 * run, or one with no record or started from the run form.
 */
export function activeRunOrigin(tabs: readonly TerminalTab[], originOf: (sessionId: number) => RunOrigin | null): RunOrigin | null {
  let first: RunOrigin | null = null;
  for (const tab of tabs) {
    if (!isActiveRun(tab)) continue;
    const o = originOf(tab.sessionId);
    if (isResidualLock(o)) return o;
    first ??= o;
  }
  return first;
}
