import { nextTick, type Ref } from "vue";
import { useFileExplorer } from "../composables/useFileExplorer";
import { t } from "../composables/useI18n";
import { useRepoTabs } from "../composables/useRepoTabs";
import { useTerminalSessions } from "../composables/useTerminalSessions";
import { switchInterface } from "../utils/interfaceSwitchAction";
import { holdsUnsaved, offerUnsavedWork, reloadAgreed, unsavedNow, type UnsavedIn } from "../utils/unsavedWork";
import { leaveLabel, leaveWarning, sessionsLine, tw, unsavedSentences } from "../utils/workspaceStrings";
import type { ConfirmOptions } from "./useConfirmDialog";
import type { TaskGroup } from "./useTasks";
import { createReloadWindow } from "./useWorkspaceKeymap";

/** What an Integration mode holds on screen only. */
export interface IntegrationWork {
  /** Conflicted files with a decision, or text being typed. */
  unsavedFiles(): string[];
  /** A pull request's title or description. */
  writingPr(): boolean;
  /** Of these, what the user decided or typed: a box just opened, or what the AI wrote, is not. */
  lost(): { files: string[]; prText: boolean };
}

/**
 * What the workspace holds that is not saved, and every way out that would
 * lose it: closing a repository, reloading the window, the classic interface.
 * Each asks first, from the one count it offers (`unsavedWork`).
 */
export function useLeaving(deps: {
  groups: Readonly<Ref<readonly TaskGroup[]>>;
  taskPaths: Readonly<Ref<readonly string[]>>;
  /** The task's Integration mode, once it has been shown. */
  integrationOf(path: string): IntegrationWork | undefined;
  confirm(o: ConfirmOptions): Promise<boolean>;
  confirmLater(o: ConfirmOptions): Promise<boolean>;
  /** A repository is about to be closed. */
  closing(repoPath: string): void;
}) {
  const files = useFileExplorer();
  const repoTabs = useRepoTabs();
  const sessions = useTerminalSessions();
  /** Tasks whose unsaved tabs the user already confirmed losing (archive, close repository). */
  const discarding = new Set<string>();

  const what = (paths: readonly string[] = deps.taskPaths.value): UnsavedIn => ({
    files: paths.flatMap((p) => [...files.unsavedPaths(p), ...(deps.integrationOf(p)?.unsavedFiles() ?? [])]),
    merge: false,
    prText: paths.some((p) => deps.integrationOf(p)?.writingPr()),
  });
  const quitting = (): UnsavedIn => {
    const lost = deps.taskPaths.value.map((p) => ({ path: p, ...deps.integrationOf(p)?.lost() }));
    return {
      files: lost.flatMap((l) => [...files.unsavedPaths(l.path), ...(l.files ?? [])]),
      merge: false,
      prText: lost.some((l) => l.prText),
    };
  };
  // Asked before Settings forgets a repository: nothing is lost at once, as its
  // tasks keep their modes, but nothing can be saved there any more.
  offerUnsavedWork({
    folders: () => deps.taskPaths.value.filter((p) => holdsUnsaved(what([p]))),
    what,
    quitting,
    async mayForget(folders, entry) {
      const ok = await deps.confirmLater({
        title: t("files.unsavedTitle"),
        message: `${unsavedSentences(what(folders))} ${tw("access.forgetUnsaved", entry)}`,
        confirmLabel: t("openedRepos.forget"),
        danger: true,
      });
      return ok ? () => {} : null;
    },
  });

  async function closeRepo(repoPath: string) {
    const group = deps.groups.value.find((g) => g.repoPath === repoPath);
    // Sessions of a worktree another open repository also lists are kept (useTasks).
    const elsewhere = new Set(
      deps.groups.value.filter((g) => g.repoPath !== repoPath).flatMap((g) => g.tasks.map((x) => x.path)),
    );
    const leaving = (group?.tasks ?? []).map((x) => x.path).filter((p) => !elsewhere.has(p));
    const live = leaving.reduce((n, p) => n + sessions.tabsFor(p).filter((x) => x.alive).length, 0);
    const message = [live > 0 ? sessionsLine(live) : "", unsavedSentences(unsavedNow(leaving))].filter(Boolean).join(" ");
    if (message) {
      const title = tw("closeRepoConfirm", group?.name ?? repoPath);
      if (!(await deps.confirm({ title, message, confirmLabel: tw("closeRepo"), danger: true }))) return;
    }
    deps.closing(repoPath);
    const tab = repoTabs.tabs.value.find((x) => x.path === repoPath);
    if (!tab) return;
    const marked = leaving.filter((p) => files.unsavedPaths(p).length > 0);
    for (const p of marked) discarding.add(p);
    repoTabs.closeTab(tab.id);
    // The list has changed (its watcher consumed the marks) or nothing left.
    await nextTick();
    for (const p of marked) discarding.delete(p);
  }

  // Sessions survive a reload (they detach and re-attach): no disposeAll().
  const reloadWindow = createReloadWindow({
    unsaved: () => unsavedSentences(unsavedNow()),
    confirm: deps.confirm,
    reload: reloadAgreed,
  });

  async function backToClassic() {
    const live = sessions.liveCount();
    const message = leaveWarning(live, unsavedNow());
    if (message) {
      const title = tw("backToClassicConfirm");
      if (!(await deps.confirm({ title, message, confirmLabel: leaveLabel(live), danger: true }))) return;
    }
    // Our agent locks come off in the switch itself (onBeforeInterfaceSwitch).
    await switchInterface(false, "workspace");
  }

  return {
    discarding,
    /** What the task holds on screen only, in sentences; "" for nothing. */
    unsavedIn: (path: string) => unsavedSentences(what([path])),
    closeRepo,
    reloadWindow,
    backToClassic,
  };
}
