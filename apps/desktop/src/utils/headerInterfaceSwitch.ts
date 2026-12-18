import { useFileExplorer } from "../composables/useFileExplorer";
import { useTerminalSessions } from "../composables/useTerminalSessions";
import { switchInterface } from "./interfaceSwitchAction";
import { leaveLabel, leaveWarning, loadWorkspaceStrings, tw } from "./workspaceStrings";

/**
 * The classic header's "V4 beta" button. Like Settings › Preview, switching
 * reloads the window, which closes every terminal session and drops unsaved
 * file tabs: with none of them it switches at once, otherwise it returns the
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
  const unsaved = useFileExplorer().unsavedCount();
  if (sessions === 0 && unsaved === 0) {
    await switchInterface(true, "header");
    return null;
  }
  await loadWorkspaceStrings(locale);
  return { title: tw("openWorkspaceConfirm"), message: leaveWarning(sessions, unsaved), confirmLabel: leaveLabel(sessions) };
}

export function confirmHeaderSwitch(): Promise<void> {
  return switchInterface(true, "header");
}
