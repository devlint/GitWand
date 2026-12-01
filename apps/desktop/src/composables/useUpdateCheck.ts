import { ref } from "vue";
import { checkForUpdates, fetchBetaUpdate, installUpdate, openExternalUrl, type UpdateInfo } from "../utils/backend";

/** What the update modal exposes (`UpdateModal.vue`'s `defineExpose`). */
interface UpdateModalHandle {
  setProgress(fraction: number): void;
  setRelaunchError(msg: string): void;
}

/**
 * The in-app updater, shared by both interfaces: the check (at start and from
 * the menu), the update waiting for the modal, and its install. The caller
 * mounts `UpdateModal` while `pendingUpdate` is set, with `updateModalRef`.
 */
export function useUpdateCheck(channel: () => string | undefined) {
  const pendingUpdate = ref<UpdateInfo | null>(null);
  const updateModalRef = ref<UpdateModalHandle | null>(null);

  async function runUpdateCheck() {
    // Stable channel uses the Tauri plugin's auto-install path; beta channel
    // fetches a separate manifest and points the user at the GitHub release
    // for manual install (Tauri's plugin can't be retargeted at runtime).
    const info = channel() === "beta" ? await fetchBetaUpdate(__APP_VERSION__) : await checkForUpdates();
    if (info) pendingUpdate.value = info;
  }

  async function onInstallUpdate() {
    // Manual install path (beta channel): just open the GitHub release page.
    // The user downloads + installs themselves; we close our modal.
    if (pendingUpdate.value?.installMethod === "manual") {
      if (pendingUpdate.value.downloadUrl) void openExternalUrl(pendingUpdate.value.downloadUrl);
      pendingUpdate.value = null;
      return;
    }
    // Auto-install path (stable channel): Tauri downloads + replaces in place.
    try {
      await installUpdate((fraction) => updateModalRef.value?.setProgress(fraction));
    } catch (err) {
      // relaunch() failed after a successful download (e.g. macOS Gatekeeper
      // delay). Reset the modal so the user isn't stuck on an infinite
      // spinner, and surface a dismissible message to reopen manually.
      updateModalRef.value?.setRelaunchError(String(err));
    }
    // installUpdate either relaunches (normal) or throws (caught above).
    // Either way, clear the pending update so the modal can be closed.
    pendingUpdate.value = null;
  }

  return { pendingUpdate, updateModalRef, runUpdateCheck, onInstallUpdate };
}
