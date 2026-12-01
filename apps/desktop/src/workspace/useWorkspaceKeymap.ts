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

/** A sidebar row: a worktree listed under two repositories has one row in each. */
export interface TaskRowRef {
  repoPath: string;
  path: string;
}

/**
 * The row after (or before) `selected` in sidebar order, wrapping around.
 * Rows, not paths: a worktree two open repositories list is two rows, and
 * the walk starts from the selected task's own one. An unknown selection
 * counts as none (start at an end).
 */
export function adjacentTask(groups: TaskGroup[], selected: TaskRowRef | null, dir: "next" | "prev"): TaskRowRef | null {
  const rows = groups.flatMap((g) => g.tasks.map((t) => ({ repoPath: g.repoPath, path: t.path })));
  if (rows.length === 0) return null;
  const i = selected === null ? -1 : rows.findIndex((r) => r.repoPath === selected.repoPath && r.path === selected.path);
  if (i === -1) return dir === "next" ? rows[0] : rows[rows.length - 1];
  const step = dir === "next" ? 1 : -1;
  return rows[(i + step + rows.length) % rows.length];
}

/** A menu "Close tab" this soon after the keymap closed one is the same key press. */
export const CLOSE_TAB_DEDUPE_MS = 250;

/**
 * Cmd+W, from the keymap (`fromKey`) and from the native menu's "Close tab"
 * (`fromMenu`). Both close only while a terminal has focus. The webview's
 * `preventDefault` is expected to keep the key from the menu (the classic
 * interface relies on the same); should one press reach both anyway, the
 * key handler runs first and the menu call that follows within
 * CLOSE_TAB_DEDUPE_MS is ignored, once. Key presses are never dropped: two
 * quick presses, or a held key's repeats, each close a tab.
 */
export function createCloseTab(
  focused: () => boolean,
  close: () => void,
  now: () => number = () => performance.now(),
): { fromKey(): void; fromMenu(): void } {
  let keyAt = -Infinity;
  return {
    fromKey() {
      if (!focused()) return;
      keyAt = now();
      close();
    },
    fromMenu() {
      if (now() - keyAt < CLOSE_TAB_DEDUPE_MS) {
        keyAt = -Infinity; // the menu echo of that press, absorbed once
        return;
      }
      if (focused()) close();
    },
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
