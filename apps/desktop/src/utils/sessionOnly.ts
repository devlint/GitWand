import { shallowRef, watch } from "vue";

/**
 * Why the last folder access given by the user could not be saved (it ends
 * when the app quits), until an interface has shown it. Whoever opens a
 * folder reports it here; the interface on screen shows it.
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
