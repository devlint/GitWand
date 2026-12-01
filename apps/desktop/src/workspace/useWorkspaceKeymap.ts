import { onBeforeUnmount, onMounted } from "vue";
import { IS_MAC } from "../utils/platform";
import { resolveTerminalShortcut, useTerminalSessions, type TerminalShortcut } from "../composables/useTerminalSessions";
import type { TaskGroup } from "./useTasks";

type KeyLike = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/** Next / previous task chord: Cmd+Alt+Arrow on macOS, Ctrl+Shift+Arrow elsewhere. */
export function resolveTaskShortcut(e: KeyLike, isMac: boolean): "next" | "prev" | null {
  const chord = isMac
    ? e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey
    : e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
  if (!chord) return null;
  if (e.key === "ArrowDown") return "next";
  if (e.key === "ArrowUp") return "prev";
  return null;
}

/** Neighbour of `selected` in the flattened sidebar order, wrapping around. */
export function adjacentTask(groups: TaskGroup[], selected: string | null, dir: "next" | "prev"): string | null {
  const paths = groups.flatMap((g) => g.tasks.map((t) => t.path));
  if (paths.length === 0) return null;
  const i = selected === null ? -1 : paths.indexOf(selected);
  if (i === -1) return dir === "next" ? paths[0] : paths[paths.length - 1];
  const step = dir === "next" ? 1 : -1;
  return paths[(i + step + paths.length) % paths.length];
}

/** A second Cmd+W call closer than this to the first is the same key press. */
export const CLOSE_TAB_DEDUPE_MS = 250;

/**
 * Cmd+W, from the keymap and from the native menu's "Close tab". Closes only
 * while a terminal has focus. The webview's `preventDefault` is expected to
 * keep the key from the menu (the classic interface relies on the same), but
 * should one press reach both, the second call is ignored rather than
 * closing a second tab.
 */
export function createCloseTab(
  focused: () => boolean,
  close: () => void,
  now: () => number = () => performance.now(),
): () => void {
  let last = -Infinity;
  return () => {
    if (!focused()) return;
    const at = now();
    if (at - last < CLOSE_TAB_DEDUPE_MS) return;
    last = at;
    close();
  };
}

/** The one window-level key listener of the workspace shell. */
export function useWorkspaceKeymap(handlers: {
  task(dir: "next" | "prev"): void;
  terminal(action: Exclude<TerminalShortcut, null>): void;
}): void {
  const { terminalFocused } = useTerminalSessions();

  function onKeydown(e: KeyboardEvent): void {
    // Cmd/Ctrl+W is always swallowed, whatever has focus: left alone it would
    // reach the native menu (on macOS Tauri's default one has "Close Window"
    // on Cmd+W), closing the window and every session without asking. It
    // closes the selected task's active tab only when a terminal has focus
    // (resolveTerminalShortcut below), and does nothing otherwise.
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "w") e.preventDefault();
    // BaseModal renders role="dialog" (or "alertdialog" through its `role` prop).
    if (document.querySelector("[role=dialog], [role=alertdialog]")) return;
    const dir = resolveTaskShortcut(e, IS_MAC);
    if (dir) {
      e.preventDefault();
      e.stopPropagation();
      handlers.task(dir);
      return;
    }
    const action = resolveTerminalShortcut(e, terminalFocused.value);
    if (action) {
      e.preventDefault();
      handlers.terminal(action);
    }
  }

  onMounted(() => window.addEventListener("keydown", onKeydown, true));
  onBeforeUnmount(() => window.removeEventListener("keydown", onKeydown, true));
}
