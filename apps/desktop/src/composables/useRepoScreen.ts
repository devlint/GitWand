import { computed, nextTick, watch, type Ref } from "vue";
import { focusIsNowhere } from "../utils/focusVisible";
import { blockedLine } from "../utils/repoBlock";
import type { ConfirmOptions } from "../workspace/useConfirmDialog";
import { nameFromPath } from "../utils/paths";
import { fileNames, offerUnsavedWork, type UnsavedIn } from "../utils/unsavedWork";
import { t } from "./useI18n";
import { useRepoAdmission } from "./useRepoAdmission";
import { useRepoGate } from "./useRepoGate";

/**
 * What the classic interface hangs on its gate (`useRepoGate`): which work a
 * refusal would lose, what is said and read while a folder may not be used,
 * and the buttons of a blocked tab. In the main chunk: keep it small.
 */
export function useRepoScreen(deps: Omit<Parameters<typeof useRepoGate>[0], "mayClose" | "mayLeave"> & {
  /** What is lost with the repository on screen. */
  work(): {
    canUndo: boolean;
    conflicted: number;
    editors: ({ editing: boolean } | null)[];
    /** A conflict decided or typed in on screen only: all that quitting loses of the merge. */
    lost: boolean;
  };
  /** The files edited and not saved: they outlive the repository on screen, each project and worktree has its own. */
  files: { unsavedRepos(): string[]; unsavedPaths(folder: string): string[] };
  /** Asks behind any question being read; `still` says whether it has an object yet. */
  ask(options: ConfirmOptions, still: () => boolean): Promise<boolean>;
  error: Ref<string | null>;
  main: Readonly<Ref<HTMLElement | null>>;
  /** Back to the tab, and the worktree, that shows a folder; null when no tab does. */
  wayBack(path: string): (() => void) | null;
  /** Opens a folder in its own tab. */
  openPath(path: string): Promise<void>;
}) {
  const { blockOf, recheck, pickRepo } = useRepoAdmission();

  function hasUnsaved(): boolean {
    const { canUndo, conflicted, editors } = deps.work();
    return (canUndo && conflicted > 0) || editors.some((e) => e?.editing);
  }

  const askToLose = (message: string, still: () => boolean, confirmLabel = t("files.discardChanges")) =>
    deps.ask({ title: t("files.unsavedTitle"), message, confirmLabel, danger: true }, still);

  /** The repository whose loss was agreed to in Settings: not asked again when its refusal comes. */
  let agreed: string | null = null;
  const onScreen = () => (deps.loaded.value && hasUnsaved() ? [deps.loaded.value] : []);
  const what = (folders?: string[]): UnsavedIn => ({
    files: (folders ?? deps.files.unsavedRepos()).flatMap(deps.files.unsavedPaths),
    merge: onScreen().some((path) => !folders || folders.includes(path)),
    prText: false,
  });
  offerUnsavedWork({
    folders: () => [...new Set([...onScreen(), ...deps.files.unsavedRepos()])],
    what,
    quitting: () => ({ ...what(), merge: !!deps.loaded.value && deps.work().lost }),
    async mayForget(folders, entry) {
      const lost = onScreen().find((path) => folders.includes(path));
      const edited = () => what(folders).files;
      const lines = [];
      if (lost) lines.push(t("openedRepos.loseEdits", entry));
      if (edited().length) lines.push(t("openedRepos.keepFiles", entry, fileNames(edited())));
      const still = () => (!!lost && deps.loaded.value === lost) || edited().length > 0;
      if (!(await askToLose(lines.join(" "), still, lost ? undefined : t("openedRepos.forget")))) return null;
      agreed = lost ?? null;
      return () => { agreed = null; };
    },
  });

  /** The question about leaving, and whose it is: a second move meanwhile waits for the same answer. */
  let leaving: Promise<boolean> | null = null;
  async function mayLeave(path: string) {
    // No tab shows it any more: closing it was agreed to.
    if (!hasUnsaved() || !deps.wayBack(path)) return true;
    // Sent elsewhere by `openRepo` before the tab moves: the tab says nothing of the answer.
    const moved = deps.active.value !== path;
    const still = () => deps.loaded.value === path && (!moved || deps.active.value !== path) && hasUnsaved();
    leaving ??= askToLose(t("project.loseMerge", nameFromPath(path)), still).finally(() => (leaving = null));
    if ((await leaving) || !hasUnsaved()) return true;
    const back = deps.wayBack(path);
    back?.();
    // Its tab went away meanwhile: nowhere to stay.
    return !back;
  }

  const gate = useRepoGate({
    ...deps,
    mayLeave,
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
