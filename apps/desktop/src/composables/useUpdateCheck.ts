import { ref } from "vue";
import { checkForUpdates, fetchBetaUpdate, installUpdate, openExternalUrl, type UpdateInfo } from "../utils/backend";
import type { UpdateStep } from "../utils/installUpdate";

/** What the update modal exposes (`UpdateModal.vue`'s `defineExpose`). */
interface UpdateModalHandle {
  setProgress(fraction: number): void;
  setIdle(): void;
  setError(step: UpdateStep): void;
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
      const installed = await installUpdate((fraction) => updateModalRef.value?.setProgress(fraction));
      if (installed) pendingUpdate.value = null;
      // "Later" to the native question: the modal offers the same download again.
      else updateModalRef.value?.setIdle();
    } catch (err) {
      // The modal stays, to say what failed and offer to try again.
      console.warn("[update]", err);
      updateModalRef.value?.setError((err as { step?: UpdateStep }).step ?? "download");
    }
  }

  return { pendingUpdate, updateModalRef, runUpdateCheck, onInstallUpdate };
}
