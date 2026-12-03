import { loadSettings, saveSettings } from "../composables/useSettings";
import { useTerminalSessions } from "../composables/useTerminalSessions";

/** Work the mounted interface must finish before the window reloads (a reload does not unmount). */
const beforeSwitch = new Set<() => Promise<void>>();

/** How long the switch waits for that work before reloading anyway. */
export const BEFORE_SWITCH_TIMEOUT_MS = 3_000;

/**
 * Runs `fn` before every interface switch, whoever asks for it (the
 * workspace's own button, Settings): the workspace lifts its agent locks this
 * way. Returns what unregisters it.
 */
export function onBeforeInterfaceSwitch(fn: () => Promise<void>): () => void {
  beforeSwitch.add(fn);
  return () => void beforeSwitch.delete(fn);
}

/**
 * Switches the interface `main.ts` mounts: saves the preview setting, runs the
 * pre-switch work (bounded, a failure does not stop the switch), closes every
 * terminal session (likewise), then reloads the window. It asks nothing: the
 * caller confirms first.
 *
 * Its own module, imported only by lazy code: next to `storedInterface`,
 * which `main.ts` imports, the bundler would put it in the main chunk.
 */
export async function switchInterface(workspace: boolean): Promise<void> {
  saveSettings({ ...loadSettings(), workspacePreview: workspace });
  await Promise.allSettled(
    [...beforeSwitch].map(
      (fn) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, BEFORE_SWITCH_TIMEOUT_MS);
          fn().then(
            () => (clearTimeout(timer), resolve()),
            () => (clearTimeout(timer), resolve()),
          );
        }),
    ),
  );
  try {
    await useTerminalSessions().disposeAll();
  } catch {
    // Reload anyway: the setting is saved, the switch must not hang on a session.
  }
  window.location.reload();
}
