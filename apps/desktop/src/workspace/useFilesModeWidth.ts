import { onBeforeUnmount, ref, type Ref } from "vue";

export const FILES_LEFT_WIDTH_KEY = "gitwand-files-mode-left-width";
export const FILES_LEFT_MIN = 200;
export const FILES_LEFT_MAX = 560;
export const FILES_LEFT_DEFAULT = 280;

/** Pure. A width within the range; anything that is not a finite number gives the default. */
export function clampLeftWidth(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return FILES_LEFT_DEFAULT;
  return Math.round(Math.min(FILES_LEFT_MAX, Math.max(FILES_LEFT_MIN, n)));
}

/**
 * The width of Files mode's left pane: stored (clamped), changed by dragging
 * its right edge or with the arrow keys on that edge, stored when a change ends.
 * Shared by every task's Files mode.
 */
// One width for every task's Files mode: resizing in one task resizes the
// others, which are mounted (hidden) too. Read from storage once.
let shared: Ref<number> | null = null;

export function useFilesModeWidth() {
  if (!shared) {
    shared = ref(FILES_LEFT_DEFAULT);
    try {
      shared.value = clampLeftWidth(localStorage.getItem(FILES_LEFT_WIDTH_KEY));
    } catch {
      /* storage unavailable: default width */
    }
  }
  const width = shared;

  function persist() {
    try {
      localStorage.setItem(FILES_LEFT_WIDTH_KEY, String(width.value));
    } catch {
      /* storage unavailable: the width just does not survive a restart */
    }
  }

  let stopDrag: (() => void) | null = null;

  function startDrag(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    stopDrag?.();
    const startX = e.clientX;
    const startWidth = width.value;
    const move = (ev: PointerEvent) => {
      width.value = clampLeftWidth(startWidth + ev.clientX - startX);
    };
    const end = () => {
      stopDrag?.();
      persist();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    stopDrag = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      stopDrag = null;
    };
  }

  function onKeydown(e: KeyboardEvent) {
    const step = e.shiftKey ? 40 : 10;
    if (e.key === "ArrowLeft") width.value = clampLeftWidth(width.value - step);
    else if (e.key === "ArrowRight") width.value = clampLeftWidth(width.value + step);
    else if (e.key === "Home") width.value = FILES_LEFT_MIN;
    else if (e.key === "End") width.value = FILES_LEFT_MAX;
    else return;
    e.preventDefault();
    persist();
  }

  onBeforeUnmount(() => stopDrag?.());

  return { width, startDrag, onKeydown };
}

/** Tests only: forget the shared width, so the next use reads storage again. */
export function resetFilesModeWidthForTests(): void {
  shared = null;
}
