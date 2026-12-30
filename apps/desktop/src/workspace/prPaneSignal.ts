/**
 * prPaneSignal.ts: Integration tells the pull request view that the task's PR may have
 * changed (push, PR opened, marked ready, merged). A module-level listener set, no Vue:
 * both sides live in the workspace chunk and need nothing more than a callback.
 */

type Listener = (taskPath: string) => void;

const listeners = new Set<Listener>();

/** Integration just changed `taskPath`'s PR or its branch on the remote. */
export function notifyPrChanged(taskPath: string): void {
  for (const fn of [...listeners]) fn(taskPath);
}

/** Listen to `notifyPrChanged`; returns the unsubscribe. */
export function onPrChanged(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
