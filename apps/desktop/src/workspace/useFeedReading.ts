/**
 * Reading the activity feed by looking at it: while the window has focus, the
 * selected task is "seen" (its entries are born read), selecting a task reads
 * its entries, and focus returning reads the selected task's new ones.
 */
import { watch } from "vue";
import type { ActivityFeed } from "./activityFeed";

export interface FeedReadingDeps {
  feed: Pick<ActivityFeed, "setSeen" | "markTaskRead">;
  selectedPath: () => string | null;
  hasFocus: () => boolean;
  target: Pick<Window, "addEventListener" | "removeEventListener">;
}

/** Starts the wiring; returns its stop function. */
export function startFeedReading(deps: FeedReadingDeps): () => void {
  const { feed, selectedPath, hasFocus, target } = deps;
  feed.setSeen((p) => p === selectedPath() && hasFocus());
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
