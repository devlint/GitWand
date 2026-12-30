// The workspace's wiring of the permission requests, apart from WorkspaceBody
// so it can be tested without mounting the shell: which cards show above the
// tab on screen, what the Requests panel lists and when it closes, how a
// request is labelled, and Go to tab. Lazy (workspace chunk).
import { computed, ref, watch } from "vue";
import { trackPermissionAnswers } from "./permissionAnswers";
import { taskTitle } from "./taskLabel";
import type { PendingRequest, PermissionRequestsApi } from "./usePermissionRequests";
import type { TaskGroup } from "./useTasks";

export interface PermissionUiDeps {
  store: Pick<PermissionRequestsApi, "list" | "forTab" | "answer">;
  groups(): TaskGroup[];
  /** The repository whose row is selected (a worktree may be listed under two). */
  selectedRepo(): string | null;
  /** The selected task's active tab, where the cards show; null when none. */
  shownTab(): { path: string; tabId: number } | null;
  /**
   * The task whose requests all show, whichever tab asked: set while a mode
   * without terminal tabs (Files, Integration) is on screen, so the cards are
   * never hidden by it, and in Session while the task has a tab (the terminal
   * frame shows every tab's cards, naming a tab not on screen). null: the
   * cards of `shownTab` only.
   */
  wholeTask?(): string | null;
  agentName(r: PendingRequest): string;
  /** Selects a task, in the row of `repoPath`. */
  select(path: string, repoPath: string | undefined): void;
  /** Brings a tab of a task up (when it still exists). */
  activate(scope: string, tabId: number): void;
  defaultReason(): string;
  onError(): void;
}

export function usePermissionUi(deps: PermissionUiDeps) {
  const answers = trackPermissionAnswers({
    answer: deps.store.answer,
    defaultReason: deps.defaultReason,
    onError: deps.onError,
  });

  /** The cards on screen (the tab's, or the whole task's), oldest first, with those being answered or just answered elsewhere. */
  const tabRequests = computed(() => {
    const whole = deps.wholeTask?.() ?? null;
    if (whole !== null) {
      return answers.withStale(
        deps.store.list.value.filter((r) => r.scope === whole),
        (r) => r.scope === whole,
      );
    }
    const at = deps.shownTab();
    if (at === null) return [];
    return answers.withStale(
      deps.store.forTab(at.path, at.tabId),
      (r) => r.scope === at.path && r.tabId === at.tabId,
    );
  });
  const requestCount = computed(() => deps.store.list.value.length);
  const panelRequests = computed(() => answers.withStale(deps.store.list.value));
  const open = ref(false);
  // Nothing left to answer: the panel goes.
  watch(
    () => panelRequests.value.length,
    (n) => {
      if (n === 0) open.value = false;
    },
  );

  /** The group a task path is shown in: the selected repository's row when it lists it, else the first. */
  function groupOf(scope: string | null): TaskGroup | undefined {
    if (scope === null) return undefined;
    const holding = deps.groups().filter((g) => g.tasks.some((t) => t.path === scope));
    return holding.find((g) => g.repoPath === deps.selectedRepo()) ?? holding[0];
  }

  function labelOf(r: PendingRequest): { task: string; repo: string; agent: string } {
    const group = groupOf(r.scope);
    const task = group?.tasks.find((t) => t.path === r.scope);
    return { task: task ? taskTitle(task) : "", repo: group?.name ?? "", agent: deps.agentName(r) };
  }

  function send(r: PendingRequest, decision: "allow" | "deny", reason?: string): Promise<void> {
    return answers.send(r, decision, reason);
  }
  /** An answer from the panel, by id (a request it no longer shows is ignored). */
  function answerById(requestId: string, decision: "allow" | "deny", reason?: string): void {
    const r = panelRequests.value.find((x) => x.requestId === requestId);
    if (r) void answers.send(r, decision, reason);
  }

  /** Go to tab: the task (in its repository's row) and the tab that asked, then the panel closes. */
  function goTo(scope: string, tabId: number): void {
    deps.select(scope, groupOf(scope)?.repoPath);
    deps.activate(scope, tabId);
    open.value = false;
  }

  return {
    answers,
    tabRequests,
    requestCount,
    panelRequests,
    open,
    labelOf,
    send,
    answerById,
    goTo,
    toggle: () => void (open.value = !open.value),
    stop: () => answers.stop(),
  };
}
