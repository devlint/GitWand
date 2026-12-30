import { readonly, ref, type Ref } from "vue";

export const TREE_WIDTH_KEY = "gitwand-tree-pane-width";
export const TREE_PANE_MIN = 360;
export const TREE_TASK_MIN = 360;
export const TREE_DEFAULT_RATIO = 0.45;
const KEY_STEP = 16;

/**
 * Pure. The pane's width inside a centre of `centre` px: the stored width (or
 * 45 % of the centre when nothing is stored), at least the pane minimum, at
 * most what leaves the task its minimum. Never negative.
 */
export function treePaneWidth(stored: number | null, centre: number): number {
  const wanted = stored ?? Math.round(TREE_DEFAULT_RATIO * centre);
  return Math.max(0, Math.min(Math.max(wanted, TREE_PANE_MIN), centre - TREE_TASK_MIN));
}

function readStored(): number | null {
  try {
    const raw = localStorage.getItem(TREE_WIDTH_KEY);
    if (raw === null || !raw.trim()) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.round(n) : null;
  } catch {
    return null; /* storage unavailable: default width */
  }
}

// One width for every task's pane, read from storage once.
let shared: Ref<number | null> | null = null;

/**
 * The Git Tree pane's width. The stored value is raw; it is clamped when read
 * (`widthFor`), as the centre's width varies.
 */
export function useTreePaneWidth() {
  if (!shared) shared = ref(readStored());
  const stored = shared;

  function persist() {
    try {
      if (stored.value !== null) localStorage.setItem(TREE_WIDTH_KEY, String(stored.value));
    } catch {
      /* storage unavailable: the width just does not survive a restart */
    }
  }

  function widthFor(centre: number): number {
    return treePaneWidth(stored.value, centre);
  }

  function set(px: number): void {
    if (!Number.isFinite(px)) return;
    stored.value = Math.round(px);
    persist();
  }

  /** ArrowLeft widens the pane, ArrowRight narrows it, 16 px a step. */
  function onSeparatorKey(e: KeyboardEvent, centre: number): void {
    let delta: number;
    if (e.key === "ArrowLeft") delta = KEY_STEP;
    else if (e.key === "ArrowRight") delta = -KEY_STEP;
    else return;
    e.preventDefault();
    set(treePaneWidth(widthFor(centre) + delta, centre));
  }

  return { stored: readonly(stored) as Readonly<Ref<number | null>>, widthFor, set, onSeparatorKey };
}

/** Tests only: forget the shared width, so the next use reads storage again. */
export function resetTreePaneWidthForTests(): void {
  shared = null;
}
