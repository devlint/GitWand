import { shallowRef, watch } from "vue";

/**
 * Something to tell the user that may happen before an interface is there:
 * kept until the one on screen has shown it. Each time is told once.
 */
export function keptNotice<T extends string | object>() {
  const pending = shallowRef<T | null>(null);
  return {
    pending,
    onNotice(show: (notice: T) => void): void {
      watch(
        pending,
        (notice) => {
          if (notice === null) return;
          pending.value = null;
          show(notice);
        },
        { immediate: true },
      );
    },
  };
}
