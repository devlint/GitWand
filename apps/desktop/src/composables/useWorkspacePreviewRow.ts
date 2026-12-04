import { computed, ref, watch, type Ref } from "vue";
import { useTerminalSessions } from "./useTerminalSessions";
import { switchInterface } from "../utils/interfaceSwitchAction";
import { useFileExplorer } from "./useFileExplorer";
import { leaveWarning, leaveLabel, tw } from "../utils/workspaceStrings";

/**
 * Settings › General › Preview, "Start in the workspace" (GitWand 4). Not an
 * ordinary setting: switching interface reloads the window, which closes
 * every terminal session and drops the file tabs. With neither open (nor unsaved) it switches at once; otherwise the
 * checkbox springs back and the row asks first.
 *
 * Imported only by `SettingsPanel.vue`, which is lazy in both interfaces:
 * this module (and `workspaceStrings` with it) stays out of the main chunk.
 */
export function useWorkspacePreviewRow(settings: Ref<{ workspacePreview: boolean }>) {
  const { liveCount } = useTerminalSessions();
  const explorer = useFileExplorer();

  /** Ticked only for the boolean `true`, the one value `main.ts` starts the workspace for. */
  const checked = computed(() => settings.value.workspacePreview === true);
  /** The interface asked for while the sessions warning is shown, else null. */
  const requested = ref<boolean | null>(null);
  /**
   * What the warning speaks of: live while it is shown (the sessions are
   * reactive), but never both counts at 0. When everything has closed under
   * the open warning it keeps the last non-empty counts, so the text and the
   * button label always describe the same thing (the switch still happens
   * only on a click).
   */
  const counts = ref({ sessions: 0, unsaved: 0 });
  function noteCounts() {
    const sessions = liveCount();
    const unsaved = explorer.unsavedCount();
    if (sessions > 0 || unsaved > 0) counts.value = { sessions, unsaved };
  }
  watch(() => [liveCount(), explorer.unsavedCount()], noteCounts, { flush: "sync" });
  const sessionsText = computed(() => leaveWarning(counts.value.sessions, counts.value.unsaved));
  /** "Close sessions and reload", or the one for unsaved tabs alone. */
  const confirmLabel = computed(() => leaveLabel(counts.value.sessions));

  function switchTo(workspace: boolean) {
    // Kept in step: a save from the panel before the reload must not write
    // the old value back.
    settings.value.workspacePreview = workspace;
    void switchInterface(workspace);
  }

  function onChange(e: Event) {
    const input = e.target as HTMLInputElement;
    if (liveCount() === 0 && explorer.unsavedCount() === 0) {
      switchTo(input.checked);
      return;
    }
    noteCounts();
    requested.value = input.checked;
    input.checked = checked.value;
  }

  function confirm() {
    if (requested.value !== null) switchTo(requested.value);
  }

  function cancel() {
    requested.value = null;
  }

  return { checked, requested, sessionsText, confirmLabel, onChange, confirm, cancel };
}
