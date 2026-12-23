import { useTerminalSessions } from "../composables/useTerminalSessions";
import { switchInterface } from "./interfaceSwitchAction";
import { holdsUnsaved, unsavedNow } from "./unsavedWork";
import { leaveLabel, leaveWarning, loadWorkspaceStrings, tw } from "./workspaceStrings";

/**
 * The classic header's "V4 beta" button. Like Settings › Preview, switching
 * reloads the window, which closes every terminal session and drops what
 * is not saved: with none of that it switches at once, otherwise it returns the
 * question to ask (the caller shows it, then calls `confirmHeaderSwitch`).
 *
 * Imported by `App.vue` through `import()` only: this module (and the
 * workspace strings with it) stays out of the main chunk.
 */
export interface HeaderSwitchQuestion {
  title: string;
  message: string;
  confirmLabel: string;
}

export async function startHeaderSwitch(locale: string): Promise<HeaderSwitchQuestion | null> {
  const sessions = useTerminalSessions().liveCount();
  const unsaved = unsavedNow();
  if (sessions === 0 && !holdsUnsaved(unsaved)) {
    await switchInterface(true, "header");
    return null;
  }
  await loadWorkspaceStrings(locale);
  return { title: tw("openWorkspaceConfirm"), message: leaveWarning(sessions, unsaved), confirmLabel: leaveLabel(sessions) };
}

export function confirmHeaderSwitch(): Promise<void> {
  return switchInterface(true, "header");
}
