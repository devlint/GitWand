import { computed, nextTick, watch, type Ref } from "vue";
import { focusIsNowhere } from "../utils/focusVisible";
import { blockedLine } from "../utils/repoBlock";
import type { ConfirmOptions } from "../workspace/useConfirmDialog";
import { offerUnsavedWork } from "../utils/unsavedWork";
import { t } from "./useI18n";
import { useRepoAdmission } from "./useRepoAdmission";
import { useRepoGate } from "./useRepoGate";

/**
 * What the classic interface hangs on its gate (`useRepoGate`): which work a
 * refusal would lose, what is said and read while a folder may not be used,
 * and the buttons of a blocked tab. In the main chunk: keep it small.
 */
export function useRepoScreen(deps: Omit<Parameters<typeof useRepoGate>[0], "mayClose"> & {
  /** What may be unsaved. The File Explorer's tabs are not: they outlive the repository. */
  work(): { canUndo: boolean; conflicted: number; editors: ({ editing: boolean } | null)[] };
  /** Asks behind any question being read; `still` says whether it has an object yet. */
  ask(options: ConfirmOptions, still: () => boolean): Promise<boolean>;
  error: Ref<string | null>;
  main: Readonly<Ref<HTMLElement | null>>;
  /** Opens a folder in its own tab. */
  openPath(path: string): Promise<void>;
}) {
  const { blockOf, recheck, pickRepo } = useRepoAdmission();

  function hasUnsaved(): boolean {
    const { canUndo, conflicted, editors } = deps.work();
    return (canUndo && conflicted > 0) || editors.some((e) => e?.editing);
  }

  const askToLose = (message: string, still: () => boolean) =>
    deps.ask(
      { title: t("files.unsavedTitle"), message, confirmLabel: t("files.discardChanges"), danger: true },
      still,
    );

  /** The repository whose loss was agreed to in Settings: not asked again when its refusal comes. */
  let agreed: string | null = null;
  offerUnsavedWork({
    folders: () => (deps.loaded.value && hasUnsaved() ? [deps.loaded.value] : []),
    async mayForget([path], entry) {
      if (!(await askToLose(t("openedRepos.loseEdits", entry), () => deps.loaded.value === path))) return null;
      agreed = path;
      return () => { agreed = null; };
    },
  });

  const gate = useRepoGate({
    ...deps,
    mayClose: (path) =>
      !hasUnsaved() ||
      path === agreed ||
      askToLose(t("repoAccess.loseEdits", path), () => deps.loaded.value === path && !!blockOf(path)),
  });
  const { blocked, notice } = gate;

  // The notice says why the last read failed.
  watch(notice, (state) => { if (state) deps.error.value = null; });
  // The folder may have gone away (a disk disconnected): nothing else says so.
  watch(deps.error, (error) => {
    if (error && deps.loaded.value) void recheck([deps.loaded.value]);
  });

  /** The button that had the focus is gone. */
  async function placeFocus() {
    await nextTick();
    if (focusIsNowhere()) deps.main.value?.focus();
  }

  return {
    ...gate,
    /** The folder background reads follow: none while the one on screen may not be used. */
    liveFolder: computed(() => (notice.value ? null : deps.loaded.value)),
    blockedText: computed(() => {
      const state = blocked.value ?? notice.value;
      return state ? blockedLine(state) : "";
    }),
    /** "Open…" on a tab whose folder was not opened: that folder loads here, another one in its own tab. */
    async openBlocked(path: string) {
      try {
        const picked = await pickRepo(path);
        if (picked && picked !== path && blockOf(path)) await deps.openPath(picked);
        await placeFocus();
      } catch (err: any) {
        deps.error.value = err?.message ?? String(err);
      }
    },
    /** "Try again" on a folder that did not answer. */
    async retryBlocked(path: string) {
      await recheck([path]);
      await placeFocus();
    },
  };
}
