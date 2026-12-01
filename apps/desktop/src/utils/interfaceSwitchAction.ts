import { loadSettings, saveSettings } from "../composables/useSettings";
import { useTerminalSessions } from "../composables/useTerminalSessions";

/**
 * Switches the interface `main.ts` mounts: saves the preview setting, closes
 * every terminal session (a failure does not stop the switch), then reloads
 * the window. It asks nothing: the caller confirms first.
 *
 * Its own module, imported only by lazy code: next to `storedInterface`,
 * which `main.ts` imports, the bundler would put it in the main chunk.
 */
export async function switchInterface(workspace: boolean): Promise<void> {
  saveSettings({ ...loadSettings(), workspacePreview: workspace });
  try {
    await useTerminalSessions().disposeAll();
  } catch {
    // Reload anyway: the setting is saved, the switch must not hang on a session.
  }
  window.location.reload();
}
