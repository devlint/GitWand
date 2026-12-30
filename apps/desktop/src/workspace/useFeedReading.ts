/**
 * Reading the activity feed by looking at it: while the window has focus, an
 * entry is born read when it is on screen as the agent notifier counts it
 * (its task selected and, for an agent entry, its tab the active one in
 * Session mode); selecting a task reads all its entries, and focus returning
 * reads the selected task's new ones.
 */
import { watch } from "vue";
import type { ActivityFeed } from "./activityFeed";
import type { TaskMode } from "./useTaskMode";

export interface FeedReadingDeps {
  feed: Pick<ActivityFeed, "setSeen" | "markTaskRead">;
  selectedPath: () => string | null;
  hasFocus: () => boolean;
  /** The mode a task shows. */
  modeOf: (taskPath: string) => TaskMode;
  /** The session id of the task's active tab; null when none. */
  activeSessionId: (taskPath: string) => number | null;
  target: Pick<Window, "addEventListener" | "removeEventListener">;
}

/** Starts the wiring; returns its stop function. */
export function startFeedReading(deps: FeedReadingDeps): () => void {
  const { feed, selectedPath, hasFocus, modeOf, activeSessionId, target } = deps;
  feed.setSeen(
    (e) =>
      e.taskPath === selectedPath() &&
      hasFocus() &&
      (e.sessionId === undefined || (modeOf(e.taskPath) === "session" && activeSessionId(e.taskPath) === e.sessionId)),
  );
  const stopWatch = watch(
    selectedPath,
    (p) => {
      if (p) feed.markTaskRead(p);
    },
    { immediate: true },
  );
  const onFocus = () => {
    const p = selectedPath();
    if (p) feed.markTaskRead(p);
  };
  target.addEventListener("focus", onFocus);
  return () => {
    stopWatch();
    target.removeEventListener("focus", onFocus);
    feed.setSeen(null);
  };
}
