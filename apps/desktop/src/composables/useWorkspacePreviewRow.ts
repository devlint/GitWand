import { computed, ref, type Ref } from "vue";
import { useTerminalSessions } from "./useTerminalSessions";
import { switchInterface } from "../utils/interfaceSwitchAction";
import { tw } from "../utils/workspaceStrings";

/**
 * Settings › General › Preview, "Start in the workspace" (GitWand 4). Not an
 * ordinary setting: switching interface reloads the window, which closes
 * every terminal session. With none open it switches at once; with some, the
 * checkbox springs back and the row asks first.
 *
 * Imported only by `SettingsPanel.vue`, which is lazy in both interfaces:
 * this module (and `workspaceStrings` with it) stays out of the main chunk.
 */
export function useWorkspacePreviewRow(settings: Ref<{ workspacePreview: boolean }>) {
  const { liveCount } = useTerminalSessions();

  /** Ticked only for the boolean `true`, the one value `main.ts` starts the workspace for. */
  const checked = computed(() => settings.value.workspacePreview === true);
  /** The interface asked for while the sessions warning is shown, else null. */
  const requested = ref<boolean | null>(null);
  /**
   * Live while the warning is shown (the sessions are reactive). At 0 the
   * warning stays, with both buttons: the switch happens only on a click.
   */
  const sessionsText = computed(() => {
    const n = liveCount();
    return n === 1 ? tw("preview.sessionsWarningOne") : tw("preview.sessionsWarningOther", n);
  });

  function switchTo(workspace: boolean) {
    // Kept in step: a save from the panel before the reload must not write
    // the old value back.
    settings.value.workspacePreview = workspace;
    void switchInterface(workspace);
  }

  function onChange(e: Event) {
    const input = e.target as HTMLInputElement;
    if (liveCount() === 0) {
      switchTo(input.checked);
      return;
    }
    requested.value = input.checked;
    input.checked = checked.value;
  }

  function confirm() {
    if (requested.value !== null) switchTo(requested.value);
  }

  function cancel() {
    requested.value = null;
  }

  return { checked, requested, sessionsText, onChange, confirm, cancel };
}
