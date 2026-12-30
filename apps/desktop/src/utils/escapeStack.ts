import { getCurrentScope, onScopeDispose, watch } from "vue";

/**
 * The windows Escape closes, one per key press: the one drawn on top, then the
 * one opened last. They all listen here, so that none closes under another.
 * In the main chunk: keep it small.
 */
export const ESC_Z = { view: 0, switchStash: 45, help: 60, modal: 100, folderPicker: 200, commandLog: 300, image: 9999 };

/** `false`: the window does not take this key, which goes on to the others. */
type Close = (e: KeyboardEvent) => unknown;
const layers: { close: Close; z: number }[] = [];
let listening = false;

function onKeydown(e: KeyboardEvent) {
  // Something inside the window (a menu, a field) used it.
  if (e.key !== "Escape" || e.defaultPrevented || !layers.length) return;
  const top = layers.reduce((a, b) => (b.z >= a.z ? b : a));
  if (top.close(e) !== false) e.preventDefault();
}

/** Listens for a window that has just opened, drawn at `z` (its CSS `z-index`), until the returned function is called. */
export function onEscape(close: Close, z: number): () => void {
  if (!listening) window.addEventListener("keydown", onKeydown);
  listening = true;
  const layer = { close, z };
  layers.push(layer);
  return () => {
    const at = layers.indexOf(layer);
    if (at >= 0) layers.splice(at, 1);
  };
}

/** The same for one that opens and closes with `open`, as long as the component lives. */
export function useEscapeLayer(open: () => unknown, close: Close, z: number): void {
  let release: (() => void) | null = null;
  const leave = () => {
    release?.();
    release = null;
  };
  watch(
    () => !!open(),
    (is) => {
      leave();
      if (is) release = onEscape(close, z);
    },
    // At once: the next key must find it there, or gone.
    { immediate: true, flush: "sync" },
  );
  if (getCurrentScope()) onScopeDispose(leave);
}
