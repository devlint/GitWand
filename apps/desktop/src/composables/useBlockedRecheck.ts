import { onScopeDispose, watch } from "vue";
import { useRepoAdmission, type BlockedState } from "./useRepoAdmission";

/** Between two looks at a missing folder: its disk may be plugged back in. */
const MISSING_MS = 4_000;

/**
 * While blocked repositories are on screen, looks at them again by itself: all
 * of them when the window gets its focus back, the missing ones every few
 * seconds too. Nothing runs when none is missing, nor in a hidden window. One
 * that did not answer waits for "Try again": each look at a dead network disk
 * may hold a thread of the backend for ever.
 */
export function useBlockedRecheck(blocked: () => readonly { path: string; state: BlockedState }[]): void {
  const { recheck } = useRepoAdmission();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let looking = false;
  let gone = false;

  const missing = () => blocked().filter((b) => b.state === "missing").map((b) => b.path);

  function plan() {
    clearTimeout(timer);
    timer = undefined;
    if (gone || looking || document.hidden || missing().length === 0) return;
    timer = setTimeout(async () => {
      looking = true;
      await recheck(missing()).catch(() => {});
      looking = false;
      plan();
    }, MISSING_MS);
  }

  function onFocus() {
    const paths = blocked().filter((b) => b.state !== "no-answer").map((b) => b.path);
    if (paths.length) void recheck(paths);
  }

  watch(() => missing().join("\0"), plan, { immediate: true });
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", plan);
  onScopeDispose(() => {
    gone = true;
    clearTimeout(timer);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", plan);
  });
}
