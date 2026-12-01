import { onBeforeUnmount, ref } from "vue";

export const SIDEBAR_WIDTH_KEY = "gitwand-workspace-sidebar-width";
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 480;
export const SIDEBAR_DEFAULT = 260;

/** Pure. A width within the range; anything that is not a finite number gives the default. */
export function clampSidebarWidth(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return SIDEBAR_DEFAULT;
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, n)));
}

/**
 * The workspace sidebar's width: read from storage (clamped, a corrupt value
 * gives the default), changed by dragging its right edge or with the arrow
 * keys on that edge, stored when a change ends.
 */
export function useSidebarWidth() {
  const width = ref(SIDEBAR_DEFAULT);
  try {
    width.value = clampSidebarWidth(localStorage.getItem(SIDEBAR_WIDTH_KEY));
  } catch {
    /* storage unavailable: default width */
  }

  function persist() {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width.value));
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
      width.value = clampSidebarWidth(startWidth + ev.clientX - startX);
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
    if (e.key === "ArrowLeft") width.value = clampSidebarWidth(width.value - step);
    else if (e.key === "ArrowRight") width.value = clampSidebarWidth(width.value + step);
    else if (e.key === "Home") width.value = SIDEBAR_MIN;
    else if (e.key === "End") width.value = SIDEBAR_MAX;
    else return;
    e.preventDefault();
    persist();
  }

  onBeforeUnmount(() => stopDrag?.());

  return { width, startDrag, onKeydown };
}
