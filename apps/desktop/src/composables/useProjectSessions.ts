import { computed, ref, type Ref } from "vue";
import { fileNames, unsavedNow } from "../utils/unsavedWork";
import { useFileExplorer } from "./useFileExplorer";
import { t } from "./useI18n";
import { useRepoTabs } from "./useRepoTabs";
import { useTerminalSessions } from "./useTerminalSessions";

/**
 * What a project's tab holds beside its repository: the terminals (agents run
 * in them) and the edited files of each checkout it showed. They stay in
 * reach while its folder may not be used, and are named before it is closed.
 * In the main chunk: keep it small.
 */
export function useProjectSessions(deps: {
  /** The repository on screen. */
  loaded: Readonly<Ref<string | null>>;
  /** Why the active tab shows none. */
  blocked: Readonly<Ref<unknown>>;
  showTerminal: Ref<boolean>;
}) {
  const { tabs, activeTabId, activeRepoPath, checkoutsOf, closeTab } = useRepoTabs();
  const sessions = useTerminalSessions();
  const files = useFileExplorer();

  /** The checkouts of a blocked tab that have terminals, the one it shows first. */
  const sessionsHere = computed(() => {
    if (!deps.blocked.value || activeTabId.value === null) return [];
    const shown = activeRepoPath.value;
    return checkoutsOf(activeTabId.value)
      .filter(sessions.hasTabs)
      .sort((a, b) => Number(b === shown) - Number(a === shown))
      .map((path) => ({ path, live: sessions.isLive(path) }));
  });
  const chosen = ref<string | null>(null);
  /** Whose terminals the panel lists. A blocked tab's are there to be seen and stopped only. */
  const termScope = computed(() => {
    if (deps.loaded.value) return deps.loaded.value;
    const here = sessionsHere.value.map((s) => s.path);
    return chosen.value !== null && here.includes(chosen.value) ? chosen.value : here[0] ?? null;
  });

  function toggleTerminalsOf(path: string) {
    const shown = deps.showTerminal.value && termScope.value === path;
    chosen.value = path;
    deps.showTerminal.value = !shown;
  }

  /** The question asked before a project is closed. */
  const closing = ref<{ tabId: number; lines: string[] } | null>(null);

  /** The caret of the worktrees is next to the close button, and easy to miss. */
  function askClose(tabId: number) {
    const tab = tabs.value.find((x) => x.id === tabId);
    if (!tab) return;
    const folders = checkoutsOf(tabId);
    const lines = [t("project.closeBody", tab.name)];
    const lost = unsavedNow(folders);
    if (lost.files.length) lines.push(t("project.closeUnsaved", fileNames(lost.files)));
    if (lost.merge) lines.push(t("project.loseMerge", tab.name));
    if (folders.some(sessions.isLive)) lines.push(t("project.closeSessions"));
    closing.value = { tabId, lines };
  }

  /** Its worktrees stay on disk; what ran or was open in them ends with the tab. */
  function confirmClose() {
    const tabId = closing.value?.tabId;
    closing.value = null;
    if (tabId === undefined) return;
    for (const path of checkoutsOf(tabId)) {
      // Best effort: the tab does not wait for it.
      sessions.disposeScope(path).catch(() => {});
      files.disposeRepo(path);
    }
    closeTab(tabId);
  }

  return { sessionsHere, termScope, toggleTerminalsOf, closing, askClose, confirmClose };
}
