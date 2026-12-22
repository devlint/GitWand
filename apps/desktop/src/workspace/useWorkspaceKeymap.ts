import { onBeforeUnmount, onMounted } from "vue";
import { IS_MAC } from "../utils/platform";
import { isTauri } from "../utils/backend";
import { resolveTerminalShortcut, useTerminalSessions, type TerminalShortcut } from "../composables/useTerminalSessions";
import { leaveWarning, tw } from "../utils/workspaceStrings";
import type { ConfirmOptions } from "./useConfirmDialog";
import type { TaskGroup } from "./useTasks";
import type { TaskMode } from "./useTaskMode";
import { resolvePaletteShortcut } from "./workspacePalette";
import { isNewIssueShortcut } from "../composables/useCreateIssue";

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

type ReloadKeyLike = Pick<KeyboardEvent, "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/**
 * The reload chord: Cmd+Shift+R on macOS, Ctrl+Shift+R elsewhere. Matched on
 * `code` (the physical key), so a non-Latin layout still reaches it. On macOS
 * under Tauri the native menu owns it; elsewhere (no menu) the keymap does.
 */
export function resolveReloadShortcut(e: ReloadKeyLike, isMac: boolean): boolean {
  const chord = isMac
    ? e.metaKey && !e.ctrlKey && e.shiftKey && !e.altKey
    : e.ctrlKey && !e.metaKey && e.shiftKey && !e.altKey;
  return chord && e.code === "KeyR";
}

/**
 * Reload Window. Terminal sessions survive a reload, so it only asks when
 * file tabs hold unsaved edits (they would be lost). Never `disposeAll()`.
 * A confirm already open is answered "no" by the next one (useConfirmDialog).
 */
export function createReloadWindow(deps: {
  unsaved(): number;
  confirm(o: ConfirmOptions): Promise<boolean>;
  reload(): void;
}): () => Promise<void> {
  return async () => {
    const unsaved = deps.unsaved();
    if (unsaved > 0) {
      const ok = await deps.confirm({
        title: tw("menu.reloadWindow"),
        message: leaveWarning(0, unsaved),
        confirmLabel: tw("leave.discardReload"),
        danger: true,
      });
      if (!ok) return;
    }
    deps.reload();
  };
}

type ModeKeyLike = Pick<KeyboardEvent, "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> &
  Partial<Pick<KeyboardEvent, "getModifierState">>;

/**
 * The mode chord: Ctrl+Cmd+1 / 2 / 3 on macOS, Ctrl+Shift+1 / 2 / 3 elsewhere. Matched
 * on `code` (the physical key: Alt changes `key` on macOS). Not Ctrl+Alt on
 * Windows / Linux: that is AltGr, which types `~` (AZERTY AltGr+2, Czech AltGr+1)
 * or `²` (German), so the chord refuses Alt and a live AltGraph state. Plain
 * Cmd/Ctrl+1-9 stay the terminal's (and the file tabs') tab switch.
 */
export function resolveModeShortcut(e: ModeKeyLike, isMac: boolean): "mode-session" | "mode-files" | "mode-integration" | null {
  const chord = isMac
    ? e.ctrlKey && e.metaKey && !e.altKey && !e.shiftKey
    : e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && !e.getModifierState?.("AltGraph");
  if (!chord) return null;
  if (e.code === "Digit1") return "mode-session";
  if (e.code === "Digit2") return "mode-files";
  if (e.code === "Digit3") return "mode-integration";
  return null;
}

/**
 * The home chord: Cmd+0 on macOS, always; Ctrl+0 elsewhere, only outside a
 * terminal (as Ctrl+K: there the key is the program's). Matched on `code` (the
 * physical key: on AZERTY, 0 is behind Shift and the key types `à`).
 */
export function resolveHomeShortcut(e: ModeKeyLike, isMac: boolean, terminalFocused: boolean): boolean {
  if (e.code !== "Digit0" || e.altKey || e.shiftKey || e.getModifierState?.("AltGraph")) return false;
  if (isMac) return e.metaKey && !e.ctrlKey;
  return e.ctrlKey && !e.metaKey && !terminalFocused;
}

const MODE_OF_SHORTCUT = {
  "mode-session": "session",
  "mode-files": "files",
  "mode-integration": "integration",
} as const satisfies Record<string, TaskMode>;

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

/** BaseModal renders role="dialog" (or "alertdialog" through its `role` prop). */
export function dialogOpen(): boolean {
  return typeof document !== "undefined" && document.querySelector("[role=dialog], [role=alertdialog]") !== null;
}

/** A menu "Close tab" this soon after the keymap closed one is the same key press. */
export const CLOSE_TAB_DEDUPE_MS = 250;

/**
 * Cmd+W, from the keymap (`fromKey`) and from the native menu's "Close tab"
 * (`fromMenu`). Both close only while `focused()` (a terminal has focus, or
 * Files mode is on screen: it closes a file tab there). The webview's
 * `preventDefault` is expected to keep the key from the menu (the classic
 * interface relies on the same); should one press reach both anyway, the
 * key handler runs first and the menu call that follows within
 * CLOSE_TAB_DEDUPE_MS is ignored, once. The menu's close also does nothing
 * while a dialog is open. Key presses are never dropped in a terminal:
 * two quick presses, or a held key's repeats, each close a tab. In Files
 * mode the host ignores a held key's repeats (`noteKey`: they only refresh
 * the dedupe), so a held key closes one file tab, not the whole row.
 */
export function createCloseTab(
  focused: () => boolean,
  close: () => void,
  now: () => number = () => performance.now(),
  blocked: () => boolean = dialogOpen,
): { fromKey(): void; fromMenu(): void; noteKey(): void } {
  let keyAt = -Infinity;
  return {
    fromKey() {
      if (!focused()) return;
      keyAt = now();
      close();
    },
    /** A key press the host ignored (a held key's repeat): it still counts for the menu's echo. */
    noteKey() {
      keyAt = now();
    },
    fromMenu() {
      if (now() - keyAt < CLOSE_TAB_DEDUPE_MS) {
        keyAt = -Infinity; // the menu echo of that press, absorbed once
        return;
      }
      // The keymap refuses under a dialog; the menu, which has no key to
      // look at, must too (a file tab would close behind it).
      if (blocked()) return;
      if (focused()) close();
    },
  };
}

/**
 * A text field (input, textarea, select, contenteditable) holds the focus and
 * is not inside `rootSelector`: Cmd+W there is not about the files shown (a
 * sidebar rename, a permission card's reason). The editor, inside the root,
 * is not such a field.
 */
export function foreignTextFieldFocused(rootSelector: string, scope?: string): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const field = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable === true;
  if (!field) return false;
  const root = el.closest<HTMLElement>(rootSelector);
  // With a scope, another root of the same class (a hidden task's Files mode) is foreign too.
  // Compared through the dataset, never built into a selector from a path.
  return root === null || (scope !== undefined && root.dataset.scope !== scope);
}

/** The one window-level key listener of the workspace shell. */
export function useWorkspaceKeymap(handlers: {
  task(dir: "next" | "prev"): void;
  terminal(action: Exclude<TerminalShortcut, null>): void;
  /** Ctrl+Cmd+1/2/3 (Ctrl+Shift+1/2/3): switch the selected task's mode. */
  mode(mode: TaskMode): void;
  /** Cmd+0 (Ctrl+0 outside a terminal): shows the home, or refocuses it. */
  home(): void;
  /** The selected task shows Files mode: Cmd+W then belongs to its file tabs, never a terminal's. */
  filesShown(): boolean;
  /** Cmd+W in Files mode (the host closes the active file tab, if any). */
  closeFile(): void;
  /** Cmd+W repeat of a held key, ignored by the host (refreshes the menu dedupe). */
  noteClose(): void;
  /** Ctrl+Shift+R where there is no native menu: reloads the window. */
  reload(): void;
  /** Cmd+K (Ctrl+K outside a terminal): opens the command palette. */
  palette(): void;
  /** Cmd+Shift+I (Ctrl+Alt+I outside a terminal): a new issue, when the task's repository takes one. */
  newIssue(): void;
  /**
   * A dialog of the shell is open by its state, its lazy chunk perhaps not
   * rendered yet (so `dialogOpen()` cannot see it): the palette and the new
   * issue do not open over it.
   */
  busy(): boolean;
}): void {
  const { terminalFocused } = useTerminalSessions();

  function onKeydown(e: KeyboardEvent): void {
    // Cmd/Ctrl+W is always swallowed, whatever has focus: left alone it would
    // reach the native menu (on macOS Tauri's default one has "Close Window"
    // on Cmd+W), closing the window and every session without asking. It
    // closes the selected task's active terminal tab only when a terminal has
    // focus (resolveTerminalShortcut below); in Files mode it closes the
    // active file tab; it does nothing otherwise.
    const isClose = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "w";
    if (isClose) e.preventDefault();
    // The native menu owns the chord on macOS under Tauri; elsewhere it is
    // taken here (on dev:web it stands in for the browser's hard reload). It
    // comes before the dialog check on purpose: it is a recovery action that a
    // stuck modal must not block. It is not passed on to the terminal.
    if (!(IS_MAC && isTauri()) && resolveReloadShortcut(e, IS_MAC)) {
      e.preventDefault();
      e.stopPropagation();
      handlers.reload();
      return;
    }
    if (dialogOpen()) return;
    // The palette and the new issue: Cmd always (the terminal binds neither);
    // Ctrl off macOS only outside a terminal, which keeps Ctrl+K (kill-line).
    if (resolvePaletteShortcut(e, IS_MAC, terminalFocused.value)) {
      e.preventDefault();
      e.stopPropagation();
      if (!handlers.busy()) handlers.palette();
      return;
    }
    if (isNewIssueShortcut(e, IS_MAC) && (IS_MAC || !terminalFocused.value)) {
      e.preventDefault();
      e.stopPropagation();
      if (!handlers.busy()) handlers.newIssue();
      return;
    }
    // Before the terminal shortcuts: Ctrl+Cmd+1 also reads as Cmd+1 there.
    const mode = resolveModeShortcut(e, IS_MAC);
    if (mode) {
      e.preventDefault();
      e.stopPropagation();
      handlers.mode(MODE_OF_SHORTCUT[mode]);
      return;
    }
    if (resolveHomeShortcut(e, IS_MAC, terminalFocused.value)) {
      e.preventDefault();
      e.stopPropagation();
      handlers.home();
      return;
    }
    if (isClose && handlers.filesShown()) {
      // This listener is capture-phase and handles the press here: stopped, it
      // never reaches FilesMode's own keydown (which forwards Cmd+W to the
      // editor area), so one press closes exactly one file tab.
      e.stopPropagation();
      // A held key repeats: one press closes one tab, not all of them.
      if (e.repeat) handlers.noteClose();
      else handlers.closeFile();
      return;
    }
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
