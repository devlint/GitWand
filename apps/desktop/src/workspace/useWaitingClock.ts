import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from "vue";

/**
 * A clock (ms) for the waiting minutes. It ticks only while `active()` is true
 * and the page is visible, and catches up at once when it wakes.
 */
export function useWaitingClock(active: () => boolean, intervalMs = 30_000): Ref<number> {
  const now = ref(Date.now());
  let timer: ReturnType<typeof setInterval> | null = null;

  function stop() {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }
  function arm() {
    stop();
    if (!active() || document.hidden) return;
    now.value = Date.now();
    timer = setInterval(() => {
      now.value = Date.now();
    }, intervalMs);
  }

  watch(active, arm, { immediate: true, flush: "sync" });
  document.addEventListener("visibilitychange", arm);
  if (getCurrentScope()) {
    onScopeDispose(() => {
      stop();
      document.removeEventListener("visibilitychange", arm);
    });
  }
  return now;
}
