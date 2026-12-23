import { onScopeDispose, watch } from "vue";
import { useRepoAdmission, type BlockedState } from "./useRepoAdmission";

/** Between two looks at a missing folder, whose disk may be plugged back in, or at a submodule not initialized. */
const AGAIN_MS = 4_000;

/**
 * While blocked repositories are on screen, looks at them again by itself: all
 * of them when the window gets its focus back, every few seconds too those that
 * are missing, or not initialized. Nothing runs when there is none, nor in a
 * hidden window. One that did not answer waits for "Try again": each look at a
 * dead network disk may hold a thread of the backend for ever. One whose parent
 * is busy is checked again when that ends (`useRepoAdmission`).
 */
export function useBlockedRecheck(blocked: () => readonly { path: string; state: BlockedState }[]): void {
  const { recheck } = useRepoAdmission();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let looking = false;
  let gone = false;

  const mayChange = () => blocked().filter((b) => b.state === "missing" || b.state === "not-initialized").map((b) => b.path);

  function plan() {
    clearTimeout(timer);
    timer = undefined;
    if (gone || looking || document.hidden || mayChange().length === 0) return;
    timer = setTimeout(async () => {
      looking = true;
      await recheck(mayChange()).catch(() => {});
      looking = false;
      plan();
    }, AGAIN_MS);
  }

  function onFocus() {
    const paths = blocked().filter((b) => b.state !== "no-answer" && b.state !== "busy").map((b) => b.path);
    if (paths.length) void recheck(paths);
  }

  watch(() => mayChange().join("\0"), plan, { immediate: true });
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", plan);
  onScopeDispose(() => {
    gone = true;
    clearTimeout(timer);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", plan);
  });
}
