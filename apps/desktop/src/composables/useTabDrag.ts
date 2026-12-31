/**
 * Dragging a terminal tab by pointer events: native drag and drop is
 * unreliable in WebKit, the packaged app's webview. This only follows the
 * gesture; the surface says where a point leads and what a drop does.
 */
import { onBeforeUnmount, ref, shallowRef } from "vue";
import type { Drop } from "./terminalLayout";

/** Under this, a press is a click. */
const THRESHOLD_PX = 5;

export function useTabDrag(o: {
  /** Where `tab` would go from this point of the window; null for nowhere. */
  target: (x: number, y: number, tab: number) => Drop | null;
  drop: (tab: number, to: Drop) => void;
  /** The drag is over, dropped or not. */
  end: () => void;
}) {
  /** The tab being dragged; null until the pointer has really moved. */
  const dragged = ref<number | null>(null);
  const over = shallowRef<Drop | null>(null);
  let stop: ((drop: boolean) => void) | null = null;

  function grab(e: PointerEvent, tab: number): void {
    // Ctrl+click is the right click of a Mac.
    if (e.button !== 0 || e.ctrlKey || !e.isPrimary) return;
    stop?.(false);
    const el = e.currentTarget as HTMLElement;
    const { pointerId, clientX, clientY } = e;
    let x = clientX;
    let y = clientY;

    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      x = ev.clientX;
      y = ev.clientY;
      if (dragged.value === null) {
        if (Math.hypot(x - clientX, y - clientY) < THRESHOLD_PX) return;
        dragged.value = tab;
        try {
          el.setPointerCapture(pointerId);
        } catch {
          // Best effort: the window listeners follow the pointer anyway.
        }
      }
      ev.preventDefault();
      over.value = o.target(x, y, tab);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) stop?.(true);
    };
    const cancel = () => stop?.(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || dragged.value === null) return;
      ev.preventDefault();
      ev.stopPropagation();
      stop?.(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", key, true);

    stop = (drop) => {
      stop = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", key, true);
      if (dragged.value === null) return;
      swallowClick();
      // Asked again: the panes may have changed since the last move.
      const to = drop ? o.target(x, y, tab) : null;
      dragged.value = null;
      over.value = null;
      if (to) o.drop(tab, to);
      o.end();
    };
  }
  onBeforeUnmount(() => stop?.(false));

  return { dragged, over, grab };
}

/** The release of a drag is no click on the tab; after Escape the release comes later. */
function swallowClick(): void {
  const eat = (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    done();
  };
  const done = () => {
    window.removeEventListener("click", eat, true);
    window.removeEventListener("pointerdown", done, true);
  };
  window.addEventListener("click", eat, true);
  // No click came (released elsewhere): the next press is a real one.
  window.addEventListener("pointerdown", done, true);
}
