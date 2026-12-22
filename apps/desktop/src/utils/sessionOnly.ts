import { shallowRef, watch } from "vue";

/**
 * Why what the user last decided about folders (one opened, several, or the
 * answer at the first start) could not be saved: it holds until the app quits.
 * Kept until an interface has shown it. Whoever opens a folder reports it
 * here; the interface on screen shows it.
 */
export const sessionOnlyReason = shallowRef<string | null>(null);

export function reportSessionOnly(reason: string | null): void {
  if (reason) sessionOnlyReason.value = reason;
}

/** Shows each reason once, one reported before the interface was there included. */
export function onSessionOnly(show: (reason: string) => void): void {
  watch(
    sessionOnlyReason,
    (reason) => {
      if (reason === null) return;
      sessionOnlyReason.value = null;
      show(reason);
    },
    { immediate: true },
  );
}
