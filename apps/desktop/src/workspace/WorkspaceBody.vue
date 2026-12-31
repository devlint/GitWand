<script setup lang="ts">
/**
 * The workspace shell (GitWand 4 preview): the task sidebar on the left, the
 * selected task's Session mode in the centre, and the dialogs around them.
 * Mounted by `WorkspaceShell.vue`, which only guards its start.
 */
import {
  computed,
  defineAsyncComponent,
  defineComponent,
  h,
  KeepAlive,
  markRaw,
  nextTick,
  onBeforeUnmount,
  onMounted,
  provide,
  reactive,
  ref,
  shallowReactive,
  shallowRef,
  watch,
  watchEffect,
  type Component,
} from "vue";
import BaseModal from "../components/BaseModal.vue";
import TerminalSurface from "../components/terminal/TerminalSurface.vue";
import { useTerminalLayout } from "../composables/useTerminalLayout";
import type { SplitDir } from "../composables/terminalLayout";
import { useI18n } from "../composables/useI18n";
import { setTabRules, useRepoTabs } from "../composables/useRepoTabs";
import { useBrowserFolderPicker } from "../composables/useBrowserFolderPicker";
import { useRepoAdmission } from "../composables/useRepoAdmission";
import { useFolderHistory } from "../composables/useFolderHistory";
import { useSubmoduleTabs } from "../composables/useSubmoduleTabs";
import { blockedLine } from "../utils/repoBlock";
import RepoBlockAction from "../components/RepoBlockAction.vue";
import { useBlockedRecheck } from "../composables/useBlockedRecheck";
import { repoNotOpenedPath } from "../utils/repoRefusal";
import { applyGitPath, onGitPathRefused } from "../utils/gitPath";
import { onSessionOnly } from "../utils/sessionOnly";
import { useRepoWatcher } from "../composables/useRepoWatcher";
import { useUpdateCheck } from "../composables/useUpdateCheck";
import { useLaunchpadPins } from "../composables/useLaunchpadPins";
import { useLaunchpadPrs } from "../composables/useLaunchpadPrs";
import { notifyBody, notifyEventAllowed } from "../composables/usePrActivityNotifications";
import { useLogs } from "../composables/useLogs";
import { useNetworkStatus } from "../composables/useNetworkStatus";
import { osNotify } from "../composables/useOsNotification";
import { createPrFeedSink } from "./prFeedSink";
import { createWorkspacePrs, needsHomeRefresh } from "./useWorkspacePrs";
import { rowPr, type RowPr } from "./rowPr";
import { homeModel as composeHome, taskBranches, type TaskItem } from "./homeItems";
import { createHomeOpen } from "./homeOpen";
import { loadSettings, refreshSettings, useSettings } from "../composables/useSettings";
import {
  dispatchTerminalShortcut,
  useTerminalSessions,
  type TerminalTab,
  type TerminalTabType,
} from "../composables/useTerminalSessions";
import { useFileExplorer } from "../composables/useFileExplorer";
import { openSession, runHookTab } from "../composables/terminalOutput";
import { adoptUnclaimed, attachUnclaimed } from "../composables/terminalRestore";
import { registerCreationConfirm, registerCreationWarning, registerSetupRunner, useWorktreeCreation } from "../composables/useWorktreeCreation";
import { registerRemovalHost } from "../composables/useWorktreeRemoval";
import { useWorktreeHookTrust } from "../composables/useWorktreeHookTrust";
import {
  clipboardWriteText,
  getGitBranches,
  getGitLog,
  gitRemoteInfo,
  gitSubmoduleCheckUpdates,
  isTauri,
  openExternalUrl,
  terminalClose,
} from "../utils/backend";
import { worktreeAgentLock } from "../utils/backend-tasks";
import { ghMyPrs, ghTaskPrs } from "../utils/backend-my-prs";
import { ghBranchPr, ghCurrentUser } from "../utils/backend-pr";
import { IS_MAC, platformName } from "../utils/platform";
import { openInExternalEditor } from "../utils/openInExternalEditor";
import { MODAL_SCOPE_KEY } from "../utils/modalScope";
import { onBeforeInterfaceSwitch } from "../utils/interfaceSwitchAction";
import { focusIsNowhere } from "../utils/focusVisible";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";
import TaskLauncher from "./TaskLauncher.vue";
import TaskSidebar from "./TaskSidebar.vue";
import UnclaimedSessions from "./UnclaimedSessions.vue";
import WorkspaceEmpty from "./WorkspaceEmpty.vue";
import { useUnclaimedSessions } from "./useUnclaimedSessions";
import { taskTitle, uniqueTabTitle } from "./taskLabel";
import { createTaskArchive } from "./useTaskArchive";
import { createAgentLock } from "./useAgentLock";
import { createMergedPrHints } from "./useMergedPrHints";
import { trayTasks } from "./agentAttention";
import { startAgentNotifications } from "./useAgentAttention";
import { useActivityFeed, type FeedEntry } from "./activityFeed";
import { inFilter, type FeedFilter } from "./activityFilter";
import { startFeedReading } from "./useFeedReading";
import { useLeaving, type IntegrationWork } from "./useLeaving";
import { followListedTaskDrafts } from "./useTaskCommit";
import { summarizeSessions, type SessionSummary } from "./taskSummary";
import { STATUS_LABEL_KEY, taskSubtitle } from "./taskSubtitle";
import { agentLineVar, headerAgent, modeCount, statusChips, tabAgent } from "./sessionChrome";
import SessionStatusBar from "./SessionStatusBar.vue";
import { agentFactsOf } from "./agentFacts";
import { interruptLabel, stopLabel, taskControls, useSessionControl } from "./sessionControl";
import { useSilence } from "./silence";
import { useSessionRecords } from "./useSessionRecords";
import type { SessionRecord } from "./sessionRecords";
import { terminalStop } from "../utils/backend-agent";
import AgentIcon from "../components/AgentIcon.vue";
import { useTaskStats } from "./useTaskStats";
import { ASK_MEETING_KEY } from "./taskMeeting";
import { useTaskMeetings } from "./useTaskMeetings";
import { useBranchFreshness, type FreshnessView } from "./useBranchFreshness";
import type { TaskChanges } from "../utils/backend-task-changes";
import ClaudeHooksBanner from "./ClaudeHooksBanner.vue";
import PermissionCard from "./PermissionCard.vue";
import RequestsPanel from "./RequestsPanel.vue";
import ActivityPanel from "./ActivityPanel.vue";
import { confirmClear, createGoToEntry, feedLabel, openUnreadCount, type GoToEntryDeps } from "./feedNavigation";
import { startPermissionRequests, type PendingRequest } from "./usePermissionRequests";
import { usePermissionUi } from "./usePermissionUi";
import { useClaudeHooksConsent } from "./useClaudeHooksConsent";
import { useConfirmDialog } from "./useConfirmDialog";
import { SIDEBAR_MAX, SIDEBAR_MIN, useSidebarWidth } from "./useSidebarWidth";
import { useNewTask } from "./useNewTask";
import { createAfterCreation } from "./afterCreation";
import { useWaitingClock } from "./useWaitingClock";
import { useWaitingFirst } from "./useWaitingFirst";
import { joinTaskPath, samePath } from "./paths";
import { newTaskRepoOf, useTasks, setTasksReport, taskGroup, type Task, type TaskGroup } from "./useTasks";
import { useRuns } from "./useRuns";
import { endSentence, exitText } from "./runChrome";
import { exitOutcome } from "./runState";
import type { RunOrigin, RunRecord } from "./runRecords";
import type { ActionPreset, RunStartRequest } from "./runLaunch";
import { ACTION_RUN_KEY } from "./actionRun";
import { RUN_ACTIVITY_KEY, activeRunOrigin } from "./runActivity";
import { defaultResolveDeps } from "./actionResolve";
import { sharedActionTrust } from "./actionTrust";
import { readPersonalActions } from "./personalActions";
import { createActionLaunch } from "./useActionLaunch";
import { runActionsList, runBotCreate, runBotsList } from "../utils/backend-actions";
import { sharedBotStore } from "./botStore";
import { defaultTaskCiSource } from "./botCiSource";
import { isOpenRun, isPersonSession, taskBusy } from "./botDecide";
import { launchBot } from "./botLaunch";
import { createBotEngine, hostBotEngine } from "./useBotEngine";
import { createBotControls } from "./useBotControls";
import { runAgentInfo } from "../utils/backend-runs";
import { waitFor } from "../utils/waitFor";
import { adjacentTask, createCloseTab, dialogOpen, foreignTextFieldFocused, useWorkspaceKeymap } from "./useWorkspaceKeymap";
import { forgetTaskModesExcept, modeOf, setMode, watchedFolderFor, type TaskMode } from "./useTaskMode";
import { agentStateOf } from "./integrationRefusal";
import { useWorkspaceMenu } from "./workspaceMenu";
import ToolRail from "./ToolRail.vue";
import ToolWindows from "./ToolWindows.vue";
import RailWindowPane from "./RailWindowPane.vue";
import { RAIL_ACTIONS, RAIL_VIEWS, type RailAction, type RailState, type RailView } from "./toolRail";
import { forgetPaneViewsExcept, helpTopicOf, isWindowView, paneView, setHelpTopic, setPaneView, type PaneView } from "./usePaneView";
import { TREE_PANE_MIN, TREE_TASK_MIN, treePaneWidth, useTreePaneWidth } from "./useTreePaneWidth";
import { useTreePaneRepo } from "./useTreePaneRepo";
import { paneRefreshes, TREE_OUTPUT_DEBOUNCE_MS, type TreePaneTrigger } from "./treePaneRefresh";
import { usePrPaneStanding } from "./usePrPaneStanding";
import { usePrPaneRepo } from "./usePrPaneRepo";
import { onPrChanged } from "./prPaneSignal";
import { createPrSendToAgent, PR_SEND_PROVIDE_KEY } from "./usePrSendToAgent";
import { AGENT_SEND_KEY, createAgentSend } from "./agentSend";
import { createTurnCapture } from "./turnCapture";
import { restoreBusyReason } from "./restorePoints";
import { useRestoreCount } from "./useRestoreCount";
import { guardRefusalDetail, heldParts, moveIds, moveText, refusalText } from "./guardrails";
import { useGuardrails } from "./useGuardrails";
import { useResizeObserver } from "../composables/useResizeObserver";
import {
  createToolWindows,
  KEPT_PANE_WINDOWS,
  paneWindowName,
  RAIL_LABEL_KEY,
  setupTabOf,
  type OpenWindow,
  type WindowAction,
} from "./toolWindows";
import { useWorkspaceNotices } from "./useWorkspaceNotices";
import { CREATE_ISSUE_KEY, newIssueShortcutLabel, useCreateIssue } from "../composables/useCreateIssue";
import { githubProvider } from "../composables/forge/useForge";
import { useTheme } from "../composables/useTheme";
import { useAiAvailability } from "./useAiAvailability";
import { helpTopic, isHelpTopicId, type HelpTopicId } from "./helpTopics";
import { routeWorkspacePaletteAction, workspacePaletteActions, type WsPaletteId } from "./workspacePalette";
import type { WorktreeCreatedEvent } from "../components/WorktreeManager.vue";
import "./workspaceTheme.css";
import "./workspaceTerminal.css";
import "./workspaceFiles.css";

const emit = defineEmits<{ ready: [] }>();

const SettingsPanel = defineAsyncComponent(() => import("../components/SettingsPanel.vue"));
const FolderPicker = defineAsyncComponent(() => import("../components/FolderPicker.vue"));
const WorktreeHookTrustModal = defineAsyncComponent(() => import("../components/WorktreeHookTrustModal.vue"));
const UpdateModal = defineAsyncComponent(() => import("../components/UpdateModal.vue"));
const NewTaskDialog = defineAsyncComponent(() => import("./NewTaskDialog.vue"));
const RunLaunchForm = defineAsyncComponent(() => import("./RunLaunchForm.vue"));
// A chunk that fails to load must not leave its state set (the keymap stays held, a launch waits for ever).
const releaseOnError = (release: () => void) => (error: unknown, _retry: () => void, fail: () => void) => {
  console.error("[actions] a dialog failed to load:", error);
  release();
  fail();
};
const ActionPicker = defineAsyncComponent({
  loader: () => import("./ActionPicker.vue"),
  onError: releaseOnError(() => actionLaunch.close()),
});
const ActionTrustDialog = defineAsyncComponent({
  loader: () => import("./ActionTrustDialog.vue"),
  onError: releaseOnError(() => {
    const ask = trustAsk.value;
    if (ask) void actionLaunch.answerTrust(false, ask.id);
  }),
});
const BotEnableDialog = defineAsyncComponent({
  loader: () => import("./BotEnableDialog.vue"),
  onError: releaseOnError(() => void botControls.answerEnable(null)),
});
const BotCreateDialog = defineAsyncComponent({
  loader: () => import("./BotCreateDialog.vue"),
  onError: releaseOnError(() => void botControls.answerCreate(null)),
});
const ActionEditDialog = defineAsyncComponent({
  loader: () => import("./ActionEditDialog.vue"),
  onError: releaseOnError(closeActionEditor),
});
const RunResumeStrip = defineAsyncComponent(() => import("./RunResumeStrip.vue"));
const FilesMode = defineAsyncComponent(() => import("./FilesMode.vue"));
const IntegrationMode = defineAsyncComponent(() => import("./IntegrationMode.vue"));
const GitTreePane = defineAsyncComponent(() => import("./GitTreePane.vue"));
const PrPane = defineAsyncComponent(() => import("./PrPane.vue"));
const RestorePane = defineAsyncComponent(() => import("./RestorePane.vue"));
const HelpPane = defineAsyncComponent(() => import("./HelpPane.vue"));
const GuardrailsPane = defineAsyncComponent(() => import("./GuardrailsPane.vue"));
const HomeView = defineAsyncComponent(() => import("./HomeView.vue"));
const WorktreeRemoveDialog = defineAsyncComponent(() => import("../components/WorktreeRemoveDialog.vue"));
const CreateIssueModal = defineAsyncComponent(() => import("../components/CreateIssueModal.vue"));
const SearchPalette = defineAsyncComponent(() => import("../components/header/SearchPalette.vue"));

const { t } = useI18n();
const { settings } = useSettings();
const sessions = useTerminalSessions();
const repoTabs = useRepoTabs();
const tasks = useTasks();
const access = useRepoAdmission();
const { width: sidebarWidth, startDrag, onKeydown: onResizerKeydown } = useSidebarWidth();

// ─── Confirmation (also what Settings → Hooks asks through) ──────────
const { pending: pendingConfirm, confirm, confirmLater, settle: settleConfirm } = useConfirmDialog();
provide("askConfirm", confirm);
provide("askConfirmBusy", () => pendingConfirm.value !== null);
// Every dialog opened below the workspace takes its frame (BaseModal, FolderPicker).
provide(MODAL_SCOPE_KEY, "modal");

// ─── Tasks, sessions and what the sidebar shows ──────────────────────
const groups = tasks.groups;
const selected = tasks.selected;
const selectedPath = computed(() => selected.value?.path ?? null);
const taskStats = useTaskStats({ groups, selectedPath });
/** What each task will run into against its target and the other tasks: the sidebar, the home and Integration read the same answers. */
const taskMeetings = useTaskMeetings({ groups, stats: taskStats.stats, selectedPath });
provide(ASK_MEETING_KEY, taskMeetings.ask);
const noRepo = computed(() => repoTabs.tabs.value.length === 0);

/**
 * One group per open repository, in tab order. A repository whose first
 * listing has not returned shows its name and a loading line, and can be
 * closed meanwhile.
 */
const sidebarGroups = computed<TaskGroup[]>(() =>
  repoTabs.tabs.value.map(
    (r) => groups.value.find((g) => g.repoPath === r.path) ?? taskGroup(r.path, r.name, []),
  ),
);
const loadingRepos = computed(() =>
  repoTabs.tabs.value.filter((r) => !groups.value.some((g) => g.repoPath === r.path)).map((r) => r.path),
);

/** A repository whose folder may not be used, for the centre. */
function blockedGroup(repoPath?: string) {
  const g = groups.value.find((x) => x.blocked && (repoPath === undefined || x.repoPath === repoPath));
  return g?.blocked ? { repoPath: g.repoPath, blocked: g.blocked } : null;
}
/** The selected task's, when it is one. */
const selectedBlocked = computed(() => (selected.value ? blockedGroup(selected.value.repoPath) : null));
/** Every repository is listed, and none has a task to show. */
const centreBlocked = computed(() =>
  selected.value || tasks.home.value || loadingRepos.value.length > 0 ? null : blockedGroup(),
);

const NO_TABS: readonly TerminalTab[] = [];
/**
 * The tabs listed under `path`, read without creating an entry in the
 * session store (`tabsFor` adds an empty list for a scope it has not seen,
 * which a computed must not do). A scope has an active tab exactly when it
 * has tabs: opening one sets it, and every removal moves it to a remaining
 * tab or to null.
 */
function tabsOf(path: string): readonly TerminalTab[] {
  return sessions.activeTabId(path) === null ? NO_TABS : sessions.tabsFor(path);
}

/** Every task path once, in sidebar order: a worktree listed under two repositories is one scope. */
const taskPaths = computed(() => [...new Set(groups.value.flatMap((g) => g.tasks.map((t) => t.path)))]);
const summaries = computed<Record<string, SessionSummary>>(() =>
  Object.fromEntries(taskPaths.value.map((p) => [p, summarizeSessions(tabsOf(p))])),
);
const waitingFirst = useWaitingFirst();
const waitingNow = useWaitingClock(() =>
  Object.values(summaries.value).some((s) => s.status === "blocked" || s.status === "yourTurn"),
);
/** One surface per task that has tabs; it stays mounted (hidden) while another task, or the home, is shown. */
const surfacePaths = computed(() => taskPaths.value.filter((p) => tabsOf(p).length > 0));
const selectedHasTabs = computed(() => selectedPath.value !== null && tabsOf(selectedPath.value).length > 0);

// ─── Modes: Session (terminals), Files or Integration, per task ───────
/** Files' changed-file count on the mode path; null while unknown, at 0 or truncated. */
const filesCount = computed(() => (selectedPath.value === null ? null : modeCount(taskStats.stats.value.get(selectedPath.value))));
const selectedMode = computed<TaskMode>(() => (selectedPath.value === null ? "session" : modeOf(selectedPath.value)));
const sessionShown = computed(() => selectedMode.value === "session");
const MODES: readonly TaskMode[] = ["session", "files", "integration"];
const MODE_LABEL = { session: "modeSession", files: "modeFiles", integration: "modeIntegration" } as const satisfies Record<TaskMode, string>;
function chooseMode(mode: TaskMode) {
  if (selectedPath.value !== null) setMode(selectedPath.value, mode);
}
/** Arrow keys move between the modes (wrapping), Home / End jump to an end, as in any radio group. */
function onModeKeydown(e: KeyboardEvent) {
  if (e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return;
  const i = MODES.indexOf(selectedMode.value);
  let next: TaskMode;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") next = MODES[(i + 1) % MODES.length];
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = MODES[(i - 1 + MODES.length) % MODES.length];
  else if (e.key === "Home") next = MODES[0];
  else if (e.key === "End") next = MODES[MODES.length - 1];
  else return;
  e.preventDefault();
  chooseMode(next);
  void nextTick(() => document.querySelector<HTMLElement>(`.ws-mode[data-mode="${next}"]`)?.focus());
}
/**
 * The tasks whose Files mode has been shown once. A FilesMode loads its data
 * at mount, shown or not, so it is mounted on first use only, then kept
 * (hidden) so each task keeps its tabs. A task that leaves the list lets go.
 */
const filesSeen = ref<ReadonlySet<string>>(new Set());
const fileExplorer = useFileExplorer();
/**
 * A dialog of the shell is open, by its state: true before its lazy chunk has
 * rendered (when `dialogOpen()`, which reads the DOM, cannot see it yet).
 */
function shellDialogOpen(): boolean {
  return (
    pendingConfirm.value !== null ||
    removal.value !== null ||
    newTask.repoPath.value !== null ||
    hookTrust.pending.value !== null ||
    showSettings.value ||
    pendingUpdate.value !== null ||
    showFolderPicker.value ||
    showPalette.value ||
    // A window in the pane is not a dialog: the palette and the new issue open beside it.
    toolWindows.open.value?.where === "modal" ||
    // The issue form in a task's pane is not a dialog either.
    (createIssue.isOpen.value && issueHost.value === null) ||
    // The Actions picker, its trust question and its editor (set before their lazy chunks render).
    actionPicker.value !== null ||
    trustAsk.value !== null ||
    actionEditor.value !== null ||
    botControls.enableAsk.value !== null ||
    botControls.createAsk.value !== null
  );
}
/**
 * A task left the list with unsaved file tabs and nothing was asked first (its
 * worktree was removed from outside): there is nowhere left to save, so the
 * warning offers the paths.
 */
async function reportLostUnsaved(taskPath: string, name: string, files: string[]) {
  const message = tw("unsaved.goneMessage", name, "\n" + files.join("\n"));
  // A question or dialog the user has open is theirs: opening this one would
  // answer a confirm "no" (a confirm settles the one before), and one Escape
  // would close both a removal / new-task / trust dialog and this warning. Then
  // the error line carries the paths alone.
  // An async dialog whose chunk has not rendered yet is not in the DOM: ask the state too.
  if (shellDialogOpen() || dialogOpen()) {
    reportError(message);
    return;
  }
  const ok = await confirm({
    title: tw("unsaved.goneTitle", name),
    message,
    confirmLabel: tw("unsaved.copyPaths"),
    cancelLabel: tw("unsaved.dismiss"),
  });
  // Dismissed, or answered "no" by a later question: the paths must outlive it.
  if (!ok) {
    reportError(message);
    return;
  }
  // The copy never throws: it says whether it worked. A failed one leaves the paths on the error line.
  if (!(await clipboardWriteText(files.map((f) => joinTaskPath(taskPath, f)).join(platformName() === "Windows" ? "\r\n" : "\n")))) reportError(message);
}
async function openInTaskEditor(taskPath: string, file: string) {
  const failure = await openInExternalEditor(taskPath, file, settings.value.editor);
  if (failure) reportError(failure);
}
/**
 * The tasks whose Integration mode has been shown once: mounted on first use,
 * then kept (hidden, it reads and polls nothing), as Files mode.
 */
const integrationSeen = ref<ReadonlySet<string>>(new Set());
/**
 * The selected task's repository is not available: Files and Integration give
 * their place to the reason, unless they hold work that is on screen only.
 */
const modeKept = ref(false);
const modeReplaced = computed(() => selectedBlocked.value !== null && !sessionShown.value && !modeKept.value);
watch(
  [selectedPath, selectedMode, modeReplaced],
  ([path, mode, replaced]) => {
    // Nothing is read there: mounted once the repository is available.
    if (replaced) return;
    if (path !== null && mode === "files" && !filesSeen.value.has(path)) filesSeen.value = new Set([...filesSeen.value, path]);
    if (path !== null && mode === "integration" && !integrationSeen.value.has(path))
      integrationSeen.value = new Set([...integrationSeen.value, path]);
  },
  { immediate: true },
);
const filesPaths = computed(() => taskPaths.value.filter((p) => filesSeen.value.has(p)));
const integrationPaths = computed(() => taskPaths.value.filter((p) => integrationSeen.value.has(p)));
/**
 * The task at `path`. The selected task is the one picked, in the repository it
 * was picked under (a worktree listed under two repositories: the one the rest
 * of the shell uses, `selected.repoPath`); another is its first listing.
 */
function taskAt(path: string): Task | undefined {
  if (selected.value?.path === path) return selected.value;
  for (const g of groups.value) {
    const found = g.tasks.find((t) => t.path === path);
    if (found) return found;
  }
  return undefined;
}
/** The repository the task's PR is asked of. */
function taskRepoOf(path: string): string {
  return taskAt(path)?.repoPath ?? path;
}
/**
 * The task's branch, the PR's head. `""` when the task is not listed or its
 * worktree is detached: `usePrStanding` reads `""` as "no PR" and asks nothing.
 */
function taskBranchOf(path: string): string {
  return taskAt(path)?.branch ?? "";
}
/**
 * The issue form opened from the rail: the task whose pane holds it and the
 * open it made (`createIssue.openId`). Read through `issueHost`, which drops it
 * once that form is closed or another took its place; null: a form is a modal.
 */
const issueHostOf = ref<{ path: string; openId: number } | null>(null);
// A task that leaves the list lets go of its mode and of its Files mode: a new
// task at the same path (or a restored one) opens in Session, nothing mounted.
// The titles come along so the warning names a gone task as the sidebar did.
const titlesByPath = computed(
  () => new Map(groups.value.flatMap((g) => g.tasks.map((t) => [t.path, taskTitle(t)] as const))),
);
watch(titlesByPath, (_titles, beforeTitles) => {
  const paths = taskPaths.value;
  forgetTaskModesExcept(paths);
  forgetPaneViewsExcept(paths);
  // Its rail windows kept alive in the pane go too.
  toolWindows.forgetExcept(paths);
  // The task holding the issue form is gone: its draft shows as a modal.
  if (issueHostOf.value !== null && !paths.includes(issueHostOf.value.path)) issueHostOf.value = null;
  followListedTaskDrafts(groups.value);
  // Read before the render that unmounts FilesMode, which disposes the task's
  // file tabs (this watcher is "pre": it runs ahead of that render).
  for (const [path, title] of beforeTitles ?? []) {
    if (paths.includes(path)) continue;
    const unsaved = fileExplorer.unsavedPaths(path);
    fileExplorer.disposeRepo(path);
    if (discarding.delete(path) || unsaved.length === 0) continue;
    void reportLostUnsaved(path, title, unsaved);
  }
  if ([...filesSeen.value].some((p) => !paths.includes(p))) filesSeen.value = new Set([...filesSeen.value].filter((p) => paths.includes(p)));
  if ([...integrationSeen.value].some((p) => !paths.includes(p)))
    integrationSeen.value = new Set([...integrationSeen.value].filter((p) => paths.includes(p)));
});
type FilesModeHandle = {
  closeActiveTab(): boolean;
  forceCloseTab(tabId: number): void;
  tabPath(tabId: number): string;
  catchUp(): void;
  openChange(path: string): Promise<void>;
};
const filesModes = new Map<string, FilesModeHandle>();
function setFilesRef(path: string, el: unknown) {
  if (el) filesModes.set(path, el as FilesModeHandle);
  else filesModes.delete(path);
}
type IntegrationModeHandle = IntegrationWork & { catchUp(): void };
// Reactive: the quit report sees the work of a mode mounted after it.
const integrationModes = shallowReactive(new Map<string, IntegrationModeHandle>());
function setIntegrationRef(path: string, el: unknown) {
  if (el) integrationModes.set(path, el as IntegrationModeHandle);
  else integrationModes.delete(path);
}

const { discarding, unsavedIn, closeRepo, reloadWindow, backToClassic } = useLeaving({
  groups,
  taskPaths,
  integrationOf: (path) => integrationModes.get(path),
  confirm,
  confirmLater,
  // A request to select it once listed ends with it.
  closing: (repoPath) => void (selectWhenListed.value === repoPath && (selectWhenListed.value = null)),
});

// Settled when the repository is blocked, or on arriving there: a view does not
// go from under the user as they save or clear the last of it. Kept on screen,
// it is not shown again when the repository is back: told to read, then.
watch([() => selectedBlocked.value !== null, selectedPath, selectedMode], ([blocked, path, mode], [, before]) => {
  const view = path === null ? undefined : mode === "files" ? filesModes.get(path) : mode === "integration" ? integrationModes.get(path) : undefined;
  if (!blocked && modeKept.value && path === before) view?.catchUp();
  modeKept.value =
    blocked && path !== null && view !== undefined &&
    (mode === "files" ? fileExplorer.unsavedPaths(path).length > 0 : integrationModes.get(path)!.unsavedFiles().length > 0 || integrationModes.get(path)!.writingPr());
});

// ─── Claude Code hooks: asked once, in a shell tab where claude runs ──
const hooksConsent = useClaudeHooksConsent();
/** The selected task's active tab, where the banner speaks. */
const hooksTab = computed(() => {
  const path = selectedPath.value;
  if (path === null) return null;
  const id = sessions.activeTabId(path);
  const tab = id === null ? undefined : tabsOf(path).find((x) => x.id === id);
  return tab ? { path, tab } : null;
});
/** The restart note after an install, in the tab where Install was clicked only. */
const hooksNoteHere = computed(() => {
  const at = hooksTab.value;
  return at !== null && hooksConsent.installedNoteFor(at.path, at.tab.id);
});
const showHooksBanner = computed(() => {
  const at = hooksTab.value;
  return at !== null && (hooksNoteHere.value || hooksConsent.offerFor(at.tab));
});
/** Install, remembering the tab whose banner asked. */
function installHooks() {
  const at = hooksTab.value;
  return hooksConsent.install(at ? { scope: at.path, tabId: at.tab.id } : undefined);
}
onMounted(() => void hooksConsent.refreshOnStart());
/** The banner closing leaves the focus nowhere: the selected task's terminal takes it back. */
async function afterHooksChoice(choose: () => void | Promise<void>) {
  const path = selectedPath.value;
  await choose();
  await nextTick();
  // Installed: the banner now says to restart running sessions; its OK takes the focus.
  if (hooksNoteHere.value) {
    document.querySelector<HTMLElement>(".ws-hooks__ok")?.focus();
    return;
  }
  if (path === null || showHooksBanner.value || hooksConsent.error.value) return;
  const surface = document.querySelector(`.ws-surface[data-scope="${CSS.escape(path)}"]`);
  for (const input of surface?.querySelectorAll<HTMLElement>(".gw-vt-input") ?? []) {
    input.focus();
    if (document.activeElement === input) break;
  }
}

// ─── Errors: dismissible lines at the top of the centre ──────────────
// A line this long wraps past the error line's max-height and scrolls: it needs a tab stop as a multi-line one does.
const LONG_ERROR_CHARS = 200;
const needsScroll = (line: string) => line.includes("\n") || line.length > LONG_ERROR_CHARS;
/** Each message once, oldest first. */
const errorLines = ref<string[]>([]);
function reportError(text: string) {
  if (!errorLines.value.includes(text)) errorLines.value = [...errorLines.value, text];
}
function dismissError(text: string) {
  errorLines.value = errorLines.value.filter((e) => e !== text);
}
setTasksReport(reportError);
// A folder access that could not be saved (a pick, or the start's question).
onSessionOnly((reason) => reportError(t("repoAccess.sessionOnly", reason)));
onGitPathRefused((path, why) => reportError(`${t("settings.gitPathRefused", path)} ${why}`));
onBeforeUnmount(() => setTasksReport(null));
/** Informational lines beside the errors (an issue created), each gone after 8 s. */
const { notices, push: pushNotice, dismiss: dismissNotice, pause: pauseNotice, resume: resumeNotice } = useWorkspaceNotices();
/** The focus entering or leaving a notice (not moving inside it) holds or releases it. */
function onNoticeFocus(e: FocusEvent, id: number, entering: boolean): void {
  const box = e.currentTarget as HTMLElement;
  if (e.relatedTarget instanceof Node && box.contains(e.relatedTarget)) return;
  if (entering) pauseNotice(id, "focus");
  else resumeNotice(id, "focus");
}
/**
 * "Open": the click leaves the focus on the button (Chromium, Windows,
 * Linux), which would hold the notice for good once the pointer leaves. The
 * link is followed, so the focus no longer holds it.
 */
function openNoticeLink(id: number, url: string): void {
  void openExternalUrl(url);
  resumeNotice(id, "focus");
}
const errorText = (err: unknown) => (err as { message?: string })?.message ?? String(err);
const AGENT_NAMES: Partial<Record<TerminalTabType, () => string>> = {
  claude: () => t("terminal.menuClaude"),
  codex: () => t("terminal.menuCodex"),
  opencode: () => t("terminal.menuOpenCode"),
  antigravity: () => t("terminal.menuAntigravity"),
  vibe: () => t("terminal.menuVibe"),
};

/** The agent a tab has seen run, else Claude Code (the only agent with hooks). */
function agentNameOfTab(tab: TerminalTab | undefined): string {
  const name = tab?.agentSeen ? AGENT_NAMES[tab.agentSeen] : undefined;
  return name ? name() : tw("perm.agent");
}

/** The selected task's active tab, what the status bar is about. */
const selectedTab = computed(() => {
  const path = selectedPath.value;
  const id = path === null ? null : sessions.activeTabId(path);
  return path === null || id === null ? null : (tabsOf(path).find((t) => t.id === id) ?? null);
});
/** Interrupt and Stop, for the active tab (the bar) or a task's agents (its row, the palette). */
const control = useSessionControl({
  write: (id, data) => sessions.write(id, data),
  stopTerminal: terminalStop,
  stopRun: (tab) => runs.stopRun(tab),
  confirm,
  agentName: agentNameOfTab,
  report: reportError,
});
const silence = useSilence(() => taskPaths.value.flatMap(tabsOf));
const selectedControls = computed(() => control.controlsOf(selectedTab.value));
/** The agent sessions that ended and can be continued, offered above the terminal. */
const agentSessions = useSessionRecords({
  tabsOf,
  isLive: (id) => sessions.tabBySession(id)?.tab.alive ?? false,
  stoppedByUser: control.stoppedByUser,
  open: (path, agent, resume) => openSession(path, path, agent, resume, true),
  close: (path, tabId) => sessions.closeTab(path, tabId),
});
const resumableSessions = computed<SessionRecord[]>(() => (selectedPath.value === null ? [] : agentSessions.continuable(selectedPath.value)));
async function continueSession(r: SessionRecord): Promise<void> {
  try {
    await agentSessions.resume(r);
  } catch (err) {
    reportLaunchError(r.agent, err);
  }
}

/** The status bar's chips: the selected task's active tab only. */
const selectedChips = computed(() => {
  const path = selectedPath.value;
  if (path === null) return null;
  const tab = selectedTab.value;
  return statusChips({
    tab,
    model: tab && (tab.type === "run" ? runs.stateOf(path, tab).model : agentFactsOf(tab).model),
    stopped: tab !== null && control.stoppedByUser(tab),
    agentName: (a) => AGENT_NAMES[a]?.() ?? a,
    statusWord: (s) => tw(`status.${s}`),
    restorePoints: restoreCount.count.value,
  });
});

/** What the centre header says under the task's title: its repository, agents, status, merged PR. */
const selectedSubtitle = computed(() => {
  const task = selected.value;
  if (!task) return "";
  const summary = summaries.value[task.path];
  return taskSubtitle({
    repoName: groups.value.find((g) => g.repoPath === task.repoPath)?.name ?? "",
    summary: summary ?? summarizeSessions(NO_TABS),
    mergedPr: mergedPrs.hintFor(task)?.number ?? null,
    agentName: (a) => AGENT_NAMES[a]?.() ?? "",
    statusLabel: (s) => tw(STATUS_LABEL_KEY[s]),
    mergedLabel: (n) => tw("integration.prMerged", n),
    listSep: tw("status.sep"),
    ahead: taskStats.ahead.value,
    aheadLabel: (n) => twCount(n, "header.aheadOne", "header.aheadOther"),
  });
});

/** The agent the centre header's tile shows: the active tab's, else the task's deciding or first live one. */
const headerAgentType = computed(() => {
  const path = selectedPath.value;
  if (path === null) return null;
  return headerAgent(tabsOf(path), sessions.activeTabId(path), summaries.value[path] ?? summarizeSessions(NO_TABS));
});

/** The agent of a task's active tab (null for a shell or setup tab, or none): its colour is the tab's top line. */
function activeTabAgent(path: string) {
  const id = sessions.activeTabId(path);
  return tabAgent(id === null ? undefined : tabsOf(path).find((t) => t.id === id));
}

/** As the classic `reportAgentLaunchError`: a missing agent CLI gets a clear sentence. */
function reportLaunchError(type: TerminalTabType, err: unknown) {
  console.error("Launch failed:", err);
  const name = AGENT_NAMES[type];
  const held = guardRefusalDetail(errorText(err));
  if (name && held !== null) return reportError(tw("guard.notStarted", name(), held));
  // A refused folder is not a missing agent: the error says what it is.
  reportError(name && repoNotOpenedPath(err) === null ? t("terminal.agentOpenFailed", name()) : errorText(err));
}

// Sessions from before a window reload that no tab record claimed: a live one
// started in a task's own folder becomes a tab of that task. One in a
// subfolder, or ended, stays unclaimed for the sidebar notice.
let bodyGone = false;
onBeforeUnmount(() => (bodyGone = true));
/** Lists the tabs synchronously; their attach goes on (a slow one must not hold the cards back). */
function adoptByTask(): void {
  if (bodyGone || sessions.unclaimed.value.length === 0) return;
  for (const p of taskPaths.value) void adoptUnclaimed(p, (i) => i.alive && samePath(i.cwd, p));
}
/** Longest the permission cards wait for the open repositories' first listing. */
const FIRST_LISTING_CAP_MS = 5_000;
/**
 * Every open repository listed once (a failed listing counts: it shows a
 * group too), or the cap: a listing that never returns must not hold the
 * cards back forever.
 */
function firstListing(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => done(), FIRST_LISTING_CAP_MS);
    let off: (() => void) | null = null;
    let finished = false;
    function done() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      off?.();
      resolve();
    }
    off = watch(() => loadingRepos.value.length === 0, (all) => all && done(), { immediate: true });
    if (finished) off();
    onBeforeUnmount(done);
  });
}
/**
 * The first pass, once the restore has settled and the open repositories are
 * listed: the permission cards wait for it, so a card for a session it adopts
 * is never listed unlocated.
 */
const listedOnce = firstListing();
const firstAdoption = Promise.all([sessions.whenRestored(), listedOnce]).then(adoptByTask);
// Again whenever the task list or the unclaimed list changes (a repository
// opened later). A session is taken at once, so overlapping passes adopt it once.
watch([taskPaths, () => sessions.unclaimed.value], () => {
  if (sessions.unclaimed.value.length === 0) return;
  void sessions
    .whenRestored()
    .then(adoptByTask)
    .catch((err) => console.error("[terminal] adoption failed:", err));
});

// What the passes above leave (a subfolder, outside every task, ended): the
// sidebar notice, until each is closed or opened in a task.
const unclaimedNotice = useUnclaimedSessions({
  unclaimed: () => sessions.unclaimed.value,
  taskPaths: () => taskPaths.value,
  async close(id) {
    // Also removes an ended one from the backend's list.
    await terminalClose(id);
    sessions.takeUnclaimed(id);
  },
  async openInTask(path, info) {
    // Taken off the list at once (a pass running meanwhile cannot list it
    // twice); back on it if the attach fails while the session still runs.
    const attached = attachUnclaimed(path, info.id, { activate: true });
    const repoPath = groups.value.find((g) => g.tasks.some((t) => t.path === path))?.repoPath;
    tasks.select(path, { repoPath });
    await attached;
  },
  confirm,
});
function onUnclaimed(action: Promise<void>): void {
  action.catch((err) => reportError(errorText(err)));
}

// ─── Permission requests: a card in the tab that asked, the Requests panel ──
const permissions = startPermissionRequests({
  locate(sessionId) {
    const at = sessions.tabBySession(sessionId);
    return at ? { scope: at.scope, tabId: at.tab.id } : null;
  },
  // A card for a session the first pass adopts is never listed unlocated.
  ready: firstAdoption,
});
/** The agent a card names: what the tab has seen run, else Claude Code (the only agent with this hook). */
function agentNameOf(r: PendingRequest): string {
  return agentNameOfTab(r.scope === null ? undefined : tabsOf(r.scope).find((x) => x.id === r.tabId));
}
/** The agent of the tab that asked (its tile on the card); null for a shell tab or a tab gone. */
function agentOfRequest(r: PendingRequest) {
  return tabAgent(r.scope === null ? undefined : tabsOf(r.scope).find((x) => x.id === r.tabId));
}
/** In Session the cards sit in the terminal frame; elsewhere (or before a first tab) above the content. */
const permsInFrame = computed(() => sessionShown.value && selectedHasTabs.value);
/** A card in the frame from a tab that is not on screen: it names its tab and offers Go to tab. */
function fromHiddenTab(r: PendingRequest): boolean {
  return r.scope !== null && r.tabId !== null && !sessions.isVisible(r.scope, r.tabId);
}
/** The title of the terminal tab that asked (Files mode shows no tab: the card says which). */
function tabLabelOf(r: PendingRequest): string | undefined {
  return r.scope === null || r.tabId === null ? undefined : uniqueTabTitle(tabsOf(r.scope), r.tabId, (title, n) => tw("tabTitleNth", title, n)) || undefined;
}
/** Brings a tab of a task up and clears its unread mark; false when it is gone. */
function activateTab(scope: string, tabId: number): boolean {
  if (!tabsOf(scope).some((x) => x.id === tabId)) return false;
  sessions.setActive(scope, tabId);
  sessions.markRead(scope, tabId);
  return true;
}
const perm = usePermissionUi({
  store: permissions,
  groups: () => groups.value,
  selectedRepo: () => selected.value?.repoPath ?? null,
  shownTab: () => (hooksTab.value ? { path: hooksTab.value.path, tabId: hooksTab.value.tab.id } : null),
  // Files and Integration show no terminal tab, and Session's frame shows every
  // tab's cards: every request of the task keeps its card.
  wholeTask: () => (selectedMode.value !== "session" || selectedHasTabs.value ? selectedPath.value : null),
  agentName: agentNameOf,
  select: (path, repoPath) => tasks.select(path, { repoPath }),
  activate(scope, tabId) {
    if (!activateTab(scope, tabId)) return;
    // Go to tab: the terminal, not the files.
    setMode(scope, "session");
  },
  defaultReason: () => tw("perm.defaultReason"),
  onError: () => reportError(tw("perm.failed")),
});
const permAnswers = perm.answers;
const tabRequests = perm.tabRequests;
const panelRequests = perm.panelRequests;
const showRequests = perm.open;
/** Each shown card's height state, by request id (it reports it with `shape`). */
const cardShapes = reactive(new Map<string, string>());
function onCardShape(r: PendingRequest, shape: { expanded: boolean; denying: boolean; stale: boolean }) {
  cardShapes.set(r.requestId, `${shape.expanded ? "e" : ""}${shape.denying ? "d" : ""}${shape.stale ? "s" : ""}`);
}
// A card gone takes its entry along.
watch(tabRequests, (rs) => {
  for (const id of [...cardShapes.keys()]) if (!rs.some((r) => r.requestId === id)) cardShapes.delete(id);
});
/**
 * What reflows the cards' list: a card expanding, opening its reason field, or
 * turning stale (its action row becomes a one-line note).
 * A card coming or going is not in it: `position` re-arms the cards it moves.
 */
const cardsShapeKey = computed(() =>
  tabRequests.value
    .filter((r) => cardShapes.get(r.requestId))
    .map((r) => `${r.requestId}:${cardShapes.get(r.requestId)}`)
    .join("|"),
);
/**
 * The frame also reflows when the active tab or the tabs on screen change (each
 * card's tab line and Go to tab come and go): every card in it re-arms Allow then.
 */
const frameLayoutKey = computed(() => {
  const path = selectedPath.value;
  const tabs = path === null ? "" : `${sessions.activeTabId(path)}:${sessions.visibleTabs(path).map((t) => t.id).join(",")}`;
  return `${tabs}#${cardsShapeKey.value}`;
});
onBeforeUnmount(() => {
  permissions.stop();
  perm.stop();
});

// ─── Background runs ───────────────────────────────────────────
const runs = useRuns();
/** The launch form: for the selected task, or to continue an ended run. */
const runForm = ref<{ seq: number; task: Task; resumeOf: RunRecord | null; preset: ActionPreset | null; thirdParty: boolean } | null>(null);
/** Bumped with every form: a form opened over another one (an Action chosen) is a new component, its preset pinned. */
let runFormSeq = 0;
function showRunForm(task: Task, resumeOf: RunRecord | null, preset: ActionPreset | null, thirdParty: boolean) {
  runForm.value = { seq: ++runFormSeq, task, resumeOf, preset, thirdParty };
}
function openRunForm(resumeOf?: RunRecord | null) {
  const task = selected.value;
  // A run works in a task's own worktree, never in the main checkout.
  if (!task || task.isMain || task.error !== null) return;
  showRunForm(task, resumeOf ?? null, null, false);
}
/** Starts a run on `task`. Throws when it cannot start: the form reports it, an Action's direct start falls back to the form. */
async function startRunOn(task: Task, req: RunStartRequest) {
  await runs.startRun({ scope: task.path, taskPath: task.path, ...req, resumeOf: req.resumeOf ?? undefined, origin: req.origin ?? null });
  // The run shows in Session mode.
  setMode(task.path, "session");
}
async function startRunFromForm(req: RunStartRequest) {
  const form = runForm.value;
  runForm.value = null;
  if (!form) return;
  // A resumed run keeps the origin of the run it resumes; a new one records the Action its form came from.
  const p = form.preset;
  const origin: RunOrigin | null = req.resumeOf
    ? req.resumeOf.origin
    : p
      ? { kind: "action", key: p.key, source: p.source, name: p.name }
      : null;
  try {
    await startRunOn(form.task, { ...req, origin });
  } catch (err) {
    console.error("Run failed to start:", err);
    reportError(errorText(err));
  }
}

// ─── Actions: a saved run form, started from the picker or a contextual button ──
const actionLaunch = createActionLaunch({
  task: (path) => taskAt(path) ?? null,
  list: runActionsList,
  trust: sharedActionTrust(),
  personal: () => readPersonalActions(loadSettings()),
  resolve: defaultResolveDeps(),
  agentInfo: runAgentInfo,
  settings: () => settings.value,
  openForm: (task, preset, thirdParty) => showRunForm(task, null, preset, thirdParty),
  start: startRunOn,
  confirm,
});
provide(ACTION_RUN_KEY, actionLaunch.run);
// The residual lock (D15): reactive through the task's tabs (their status and life).
provide(RUN_ACTIVITY_KEY, {
  activeOrigin: (p) => activeRunOrigin(sessions.tabsFor(p), (id) => runs.records.recordForSession(id)?.origin ?? null),
});
const { picker: actionPicker, trustAsk, editor: actionEditor } = actionLaunch;
// The picker's Bots section and the dialog that turns a Bot on (D3, D4). Turning one on kicks the
// engine: its first pass comes BOT_FIRST_TICK_MS later, not at the next 60 s poll.
const botControls = createBotControls({
  list: runBotsList,
  create: runBotCreate,
  listActions: runActionsList,
  trust: sharedActionTrust(),
  store: sharedBotStore(),
  builtinText: (k) => tw(k),
  onEnabled: () => botEngine.kick(),
});
const botEnableAsk = botControls.enableAsk;
const botCreateAsk = botControls.createAsk;
// The picker's task: its Bots are read when it opens (or opens on another task), dropped when it closes.
// Watched by path: a new object for the same task never reloads the list under an open enable dialog.
watch(
  () => actionPicker.value?.task.path ?? null,
  (path) => {
    const task = actionPicker.value?.task;
    if (path !== null && task) void botControls.load(task);
    else botControls.close();
  },
);
function openActionPicker(task: Task | null | undefined) {
  // The main task never runs an Action (its buttons are hidden too).
  if (!task || actionLaunch.run.disabledReason(task.path) !== null) return;
  void actionLaunch.openPicker(task);
}
function closeActionEditor() {
  actionEditor.value = null;
}
function runActionFromRow(task: Task) {
  tasks.select(task.path, { repoPath: task.repoPath });
  openActionPicker(task);
}
// Every run tab is fed whether or not it is shown (its status drives the task row), and after a reload.
watchEffect(() => {
  for (const path of taskPaths.value) {
    for (const tab of tabsOf(path)) if (tab.type === "run" && tab.sessionId >= 0) runs.ensureFed(path, tab);
  }
});
// ─── Runs to continue: the records whose process is gone ────────
/** Bumped when the records change (they are plain data, not reactive). */
const runTick = ref(0);
/** The record ids of the run tabs listed under `paths`. */
function liveRunRecordIds(paths: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const p of paths) {
    for (const tab of tabsOf(p)) {
      const rec = tab.type === "run" ? runs.records.recordForSession(tab.sessionId) : null;
      if (rec) ids.add(rec.id);
    }
  }
  return ids;
}
// A record that never ended when GitWand closed reads "GitWand closed".
void sessions
  .whenRestored()
  .then(() => {
    runs.records.settleOrphans(liveRunRecordIds(taskPaths.value));
    runTick.value++;
    agentSessions.settle();
  })
  .catch((err) => console.error("[runs] settling records failed:", err));
const resumable = computed<RunRecord[]>(() => {
  void runTick.value;
  const task = selected.value;
  if (!task || task.isMain) return [];
  return runs.records.continuable(task.path, liveRunRecordIds([task.path]));
});
function dismissRun(id: string) {
  runs.records.update(id, { dismissed: true });
  runTick.value++;
}
/** A file a run changed: Files mode of that task, on that change. */
async function openRunFile(path: string, rel: string) {
  setMode(path, "files");
  const files = await waitFor(() => filesModes.get(path), 2000);
  await files?.openChange(rel);
}

/** Opens a session in the selected task's worktree (launcher, Cmd+T). */
async function launch(type?: TerminalTabType) {
  const task = selected.value;
  if (!task) return;
  try {
    await openSession(task.path, task.path, type, undefined, true);
  } catch (err) {
    reportLaunchError(type ?? "shell", err);
  }
}

// ─── The split pane beside the selected task: Git Tree, pull request or restore points ─
// Which view is open is per task (in memory). One instance per view, only
// for the selected task's open pane and only while that view is the one
// shown: closing the pane, switching view or moving the selection disposes it.
const paneRepo = useTreePaneRepo();
/** Whether the repository of the task at `path` may not be used for now. */
const taskBlocked = (path: string) => access.blockOf(taskRepoOf(path));
const prRepo = usePrPaneRepo(taskBlocked);
/** The task whose pane is open (any view), or null. */
const panePath = computed(() => (selectedPath.value !== null && paneView(selectedPath.value) !== null ? selectedPath.value : null));
/** The open pane's view. */
const paneViewShown = computed(() => (panePath.value === null ? null : paneView(panePath.value)));
/** The task whose pane shows the Git Tree, or null. */
const treePanePath = computed(() => (paneViewShown.value === "tree" ? panePath.value : null));
watch(treePanePath, (path) => void paneRepo.show(path), { immediate: true });
let paneOutputTimer: ReturnType<typeof setTimeout> | undefined;
/** Only a tree on screen reloads (`shownTreePath`): one open without room is not rendered.
 *  The refs-watcher and terminal-output triggers are the tree's only. */
function refreshPane(trigger: TreePaneTrigger): void {
  if (paneRefreshes(trigger, shownTreePath.value)) void paneRepo.refresh();
}
const treeWidth = useTreePaneWidth();
/** The centre's element: measured to size the pane. */
const centreEl = ref<HTMLElement | null>(null);
/**
 * The width the task and the pane share: the centre and the pane, not the
 * pane's resizer (so a clamped pane leaves the task exactly its minimum).
 * While no pane shows, the centre less what the pane would bring: the 10 px gap
 * column that is its resizer, and the centre's own 1 px borders (clientWidth
 * excludes them, the pane's arrival does not give them back).
 */
const splitWidth = ref(0);
const PANE_RESIZER_PX = 10;
/** The pane's width; 0 (not rendered) when the window leaves no room beside the task's minimum. */
const paneWidth = computed(() => (panePath.value === null ? 0 : treeWidth.widthFor(splitWidth.value)));
const paneShown = computed(() => paneWidth.value > 0);
/**
 * The task whose pane is on screen: null also while its open pane has no room
 * (not rendered). Its instance stays (the pane is still open for the task, and
 * the rail stays pressed), but it reloads on nothing until it shows again.
 */
const shownPanePath = computed(() => (paneShown.value ? panePath.value : null));
const shownTreePath = computed(() => (paneViewShown.value === "tree" ? shownPanePath.value : null));
// Back on screen for the same task and view (the window widened): one reload
// for what it missed meanwhile. Not on a pane just opened, re-pointed or
// switched to the other view: its open reads. (The PR view reads again by
// itself: its standing on `shown`, its panel opened afresh.)
watch([paneShown, panePath, paneViewShown], ([shown, path, view], [wasShown, oldPath, oldView]) => {
  if (!shown || wasShown || path === null || path !== oldPath || view !== oldView) return;
  if (view === "tree") void paneRepo.refresh();
});

// The pull request view: the task's PR (its own standing, per task path,
// polling nothing while not on screen) and one `usePrPanel` instance on it.
/** The task whose pane shows the PR view (on screen or without room), or null. */
const prPanePath = computed(() => (paneViewShown.value === "pr" ? panePath.value : null));
/** The PR view is on screen: the standing reads only then. */
const prShown = computed(() => prPanePath.value !== null && shownPanePath.value === prPanePath.value);
/** The task whose PR view is on screen: the `usePrPanel` instance exists only then
 *  (an open view without room keeps its standing, idle, but no panel polling). */
const prShownPath = computed(() => (prShown.value ? prPanePath.value : null));
type PrPaneStanding = ReturnType<typeof usePrPaneStanding>;
/**
 * One standing per shown PR task, created when its PR view opens and stopped
 * when it leaves: another task's view never starts from the previous one's
 * standing (whose PR number would be opened on the wrong worktree). `stop()`
 * ends every effect it has (its watches and its signal listener).
 */
const prStanding = shallowRef<{ path: string; standing: PrPaneStanding } | null>(null);
/** The PR open in the panel of the shown PR task, or null. */
let prOpened: number | null = null;
function stopPrStanding(): void {
  prStanding.value?.standing.stop();
  prStanding.value = null;
}
watch(
  prPanePath,
  (path) => {
    if (prStanding.value?.path === path) return;
    stopPrStanding();
    prOpened = null;
    if (path !== null) {
      const readable = computed(() => prShown.value && !taskBlocked(path));
      const standing = usePrPaneStanding({ taskPath: () => path, repoPath: () => taskRepoOf(path), branch: () => taskBranchOf(path), shown: readable });
      prStanding.value = { path, standing };
    }
  },
  { immediate: true },
);
/**
 * The panel follows the standing of the PR view on screen: a PR (another
 * number, or the first) is opened; `none` or `unavailable` (the agent switched
 * to a branch without one, or the forge cannot say) drops the panel of the
 * earlier PR, so nothing revalidates a PR no longer the task's. The standing
 * must be this path's: on a task switch the previous one may still be in place.
 */
function syncPrPanel(): void {
  const path = prShownPath.value;
  const e = prStanding.value;
  const st = e?.standing.standing.value;
  if (path === null || e?.path !== path || !st || st.kind === "loading") return;
  if (st.kind !== "pr") {
    if (prOpened === null) return;
    prOpened = null;
    prRepo.show(null);
    prRepo.show(path);
    return;
  }
  if (st.number === prOpened) return;
  prOpened = st.number;
  void prRepo.open(st.number);
}
watch(
  prShownPath,
  (path) => {
    // Another path, or on / off screen: a fresh panel (none off screen).
    prRepo.show(path);
    prOpened = null;
    syncPrPanel();
  },
  { immediate: true },
);
watch(() => {
  const st = prStanding.value?.standing.standing.value;
  return !st || st.kind === "loading" ? null : st.kind === "pr" ? st.number : "none";
}, syncPrPanel);
/**
 * Window focus, Retry, `refresh` from the view, only while the PR view is on
 * screen: the standing (an agent's `git switch` is followed; focus is its
 * owner's, see usePrPaneStanding) and the open PR's detail. After a failed
 * open, the standing first, then its PR opened again (a new number is opened
 * by `syncPrPanel`, so no detail is read for a number already gone). A read
 * superseded by a newer one reopens nothing: the watch opens the newer read's
 * PR if it is another number; the same number waits for the next focus or Retry.
 */
async function refreshPrPane(): Promise<void> {
  const e = prStanding.value;
  if (!e || !prShown.value) return;
  if (prRepo.error.value === null) {
    await Promise.all([e.standing.refresh(), prRepo.refresh()]);
    return;
  }
  // Superseded by a newer read: never reopen the number this read did not confirm.
  if (!(await e.standing.refresh())) return;
  await nextTick(); // `syncPrPanel` has seen the new standing
  const st = e.standing.standing.value;
  if (prStanding.value === e && prShown.value && prRepo.error.value !== null && st.kind === "pr") void prRepo.open(st.number);
}
// Integration's push / PR / Ready / merge: the standing hears it itself; the
// open PR's detail is revalidated here (a new PR is opened by `syncPrPanel`).
const offPrChanged = onPrChanged((taskPath) => {
  if (taskPath === prStanding.value?.path && prShown.value) void prRepo.refresh();
});
// "Send to agent" (the PR view, and the senders injecting `AGENT_SEND_KEY`):
// pasted into the task's agent tab through its terminal surface (collected by
// the template's function ref).
type SurfaceHandle = {
  pasteText(tabId: number, text: string): Promise<boolean>;
  splitWithShell(dir: SplitDir): Promise<void>;
  joinPanes(): void;
};
const surfaces = new Map<string, SurfaceHandle>();
const terminalLayout = useTerminalLayout();
/** The panes of the selected task, for the palette: only while its terminals are on screen. */
const selectedPanes = computed(() => {
  const path = selectedPath.value;
  return path === null || !sessionShown.value || !selectedHasTabs.value ? null : { split: terminalLayout.layoutOf(path) !== null };
});
const selectedSurface = () => (selectedPath.value === null ? undefined : surfaces.get(selectedPath.value));
function setSurfaceRef(path: string, el: unknown) {
  if (el) surfaces.set(path, el as SurfaceHandle);
  else surfaces.delete(path);
}
const agentSend = createAgentSend({
  sessions,
  taskPaths: () => taskPaths.value,
  modeOf,
  setMode,
  surface: (path) => surfaces.get(path),
});
provide(AGENT_SEND_KEY, agentSend.api);
// Restore points: a snapshot of the task's worktree before each agent turn,
// and before an agent tab the workspace launches. Off with Time Machine.
const turnCapture = createTurnCapture({
  enabled: () => settings.value.snapshotsEnabled,
  worktreeOf: (scope) => {
    const task = taskAt(scope);
    return task ? { path: task.path, branch: task.branch || null, name: taskTitle(task) } : null;
  },
});
// The status bar's restore-point count: the selected task only, throttled, off with Time Machine.
const restoreCount = useRestoreCount({
  selectedPath,
  enabled: () => settings.value.snapshotsEnabled,
  onCaptured: turnCapture.onCaptured,
});
// Session's status bar: is the shown task's branch up to date with its remote and its
// target, Pull and Push. Fetches only while Session shows a task (the poller stops otherwise).
const freshnessTask = computed(() => {
  const task = selected.value;
  return task && sessionShown.value ? { path: task.path, repo: task.repoPath } : null;
});
const freshness = useBranchFreshness({
  task: freshnessTask,
  target: computed(() => {
    const path = freshnessTask.value?.path;
    return path ? (taskStats.stats.value.get(path)?.target ?? null) : null;
  }),
  agent: computed(() => (freshnessTask.value ? agentStateOf(tabsOf(freshnessTask.value.path)) : null)),
});
const freshnessView = computed<FreshnessView | null>(() =>
  freshnessTask.value
    ? {
        remote: freshness.remote.value,
        remoteRef: freshness.remoteRef.value,
        target: freshness.target.value,
        pull: freshness.pull.value,
        push: freshness.push.value,
        busy: freshness.busy.value,
        line: freshness.line.value,
      }
    : null,
);
/** The shown task's files left to commit; null when not known (not read, or a list cut short). */
const uncommittedCount = computed(() => {
  const stat = freshnessTask.value ? taskStats.stats.value.get(freshnessTask.value.path) : undefined;
  return stat && !stat.truncated ? stat.uncommitted : null;
});
/** Session's status bar has something to show (under the launcher, or in the terminal frame). */
const barShown = computed(() => !selectedBlocked.value && (selectedChips.value !== null || freshnessView.value !== null));
/** The target chip: Integration's step 1 updates from the target. */
function openIntegrationFromBar() {
  const path = freshnessTask.value?.path;
  if (path) setMode(path, "integration");
}
const prSend = createPrSendToAgent({
  send: agentSend.api,
  path: () => prShownPath.value,
  prNumber: () => {
    const e = prStanding.value;
    const st = e?.path === prShownPath.value ? e?.standing.standing.value : undefined;
    return st?.kind === "pr" ? st.number : null;
  },
  branch: taskBranchOf,
});
provide(PR_SEND_PROVIDE_KEY, prSend.api);
useResizeObserver(centreEl, () => {
  const c = centreEl.value;
  if (c) splitWidth.value = paneShown.value ? c.clientWidth + paneWidth.value : Math.max(0, c.clientWidth - PANE_RESIZER_PX);
});
let stopPaneDrag: (() => void) | null = null;
/** The separator's range: what leaves the task its minimum; the low end never above it. */
const paneMax = computed(() => Math.max(0, splitWidth.value - TREE_TASK_MIN));
const paneMin = computed(() => Math.min(TREE_PANE_MIN, paneMax.value));
/** Dragging the pane's left edge: left widens the pane. */
function startPaneDrag(e: PointerEvent): void {
  if (e.button !== 0) return;
  e.preventDefault();
  stopPaneDrag?.();
  const startX = e.clientX;
  const startWidth = paneWidth.value;
  const move = (ev: PointerEvent) => treeWidth.set(treePaneWidth(startWidth - (ev.clientX - startX), splitWidth.value));
  const end = () => stopPaneDrag?.();
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  stopPaneDrag = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    stopPaneDrag = null;
  };
}
onBeforeUnmount(() => stopPaneDrag?.());
/** Rail and palette: the selected task's pane, when the rail can act. */
function togglePane(): void {
  toggleSelectedView("tree");
}
function togglePrView(): void {
  toggleSelectedView("pr");
}
function toggleRestoreView(): void {
  toggleSelectedView("restore");
}
function toggleGuardrailsView(): void {
  toggleSelectedView("guardrails");
}
/** Help needs only a selected task (it reads no worktree); the other views need the rail able to act. */
function toggleSelectedView(view: RailView): void {
  const path = selectedPath.value;
  if (path === null || (view !== "help" && railState.value.disabledReason !== null)) return;
  setPaneView(path, paneView(path) === view ? viewAfterClosing(path, view) : view);
}
/** "?" and the palette: shows that topic for the selected task; never closes (D6). */
function openHelp(topic: HelpTopicId): void {
  const path = selectedPath.value;
  if (path === null) return;
  setHelpTopic(path, topic);
  setPaneView(path, "help");
}
/**
 * A palette "Help: …" entry ends with focus on the page's heading: the palette
 * has no trigger in the pane to give focus back to. Asked once the palette is
 * gone (its modal restores focus as it unmounts), for the task it was chosen
 * on; the pane honours it, mounted or not yet, and the ask is then dropped.
 */
const helpFocusAsk = ref<string | null>(null);
let helpFromPalette = false;
// An ask the pane has not answered yet (its chunk still loading) dies with what it was for:
// another task selected, or the pane no longer on Help. Raised after these settle (nextTick below).
watch([selectedPath, () => paneViewShown.value === "help"], () => {
  helpFocusAsk.value = null;
});
function closePalette(): void {
  showPalette.value = false;
  if (!helpFromPalette) return;
  helpFromPalette = false;
  const path = selectedPath.value;
  // Not for a pane without room: the ask would fire whenever room came back.
  void nextTick(() => {
    if (selectedPath.value === path && paneShown.value) helpFocusAsk.value = path;
  });
}
/**
 * What a task's pane shows once `view` closes: the issue form it still holds
 * (hidden by that view, its draft kept), or nothing.
 */
function viewAfterClosing(path: string, view: PaneView): PaneView | null {
  return view !== "issue" && issueHost.value === path ? "issue" : null;
}
/** The status bar chip: show the restore view, never toggle it away. */
function showRestoreView(): void {
  if (paneViewShown.value !== "restore") toggleRestoreView();
}
/** The status bar's guardrails chip and the feed: show them, never toggle them away. */
function showGuardrails(): void {
  if (paneViewShown.value !== "guardrails") toggleGuardrailsView();
}
/** The Help tile toggles the pane, which shows the task's last topic (or the list). */
function onRailView(view: RailView): void {
  if (view === "tree") togglePane();
  else if (view === "pr") togglePrView();
  else if (view === "restore") toggleRestoreView();
  else if (view === "guardrails") toggleGuardrailsView();
  else if (view === "help") toggleSelectedView("help");
  else {
    const unknown: never = view;
    return unknown;
  }
}
/**
 * Why the restore pane refuses to go back now: an agent tab of the task is
 * working or waiting for an answer. Read again on confirm by the pane.
 */
function restoreBusyOf(path: string): string | null {
  return restoreBusyReason(tabsOf(path));
}
const agentDisplayName = (a: string): string => AGENT_NAMES[a as TerminalTabType]?.() ?? a;
/** The restore pane's way to the Time Machine setting (Settings → Git). */
const settingsInitialTab = ref<"git" | undefined>(undefined);
function openTimeMachineSetting(): void {
  settingsInitialTab.value = "git";
  showSettings.value = true;
}
/**
 * A view closed, by ✕, its tile or the window itself; focus held in the pane
 * goes back to its rail tile (the issue tile when the form it hid comes back).
 */
async function closeView(path: string, view: PaneView): Promise<void> {
  if (paneView(path) !== view) return;
  const hadFocus =
    shownPanePath.value === path &&
    document.activeElement instanceof Node &&
    !!document.querySelector(".ws-tree-pane")?.contains(document.activeElement);
  const next = viewAfterClosing(path, view);
  setPaneView(path, next);
  if (!hadFocus) return;
  await nextTick();
  // A handler that closed the window may have moved on (another task selected,
  // a confirmation up, focus taken elsewhere): the focus stays where it put it.
  if (selectedPath.value !== path || shellDialogOpen() || dialogOpen()) return;
  const active = document.activeElement;
  if (active && active !== document.body) return;
  document.querySelector<HTMLElement>(`.ws-body__rail [data-rail="${next ?? view}"]`)?.focus();
}
/** The pane's ✕ (the tree, PR, restore, guardrails and help views). */
async function closePane(): Promise<void> {
  const path = panePath.value;
  const view = paneViewShown.value;
  if (path !== null && view !== null) await closeView(path, view);
}

// ─── Selection: what is on screen, what is watched ───────────────────
const repoWatcher = useRepoWatcher();
// Only what can add, remove or re-point a worktree or its branch: refs (a
// branch created, deleted or moved) and the main worktree's HEAD. Plain file
// changes ("worktree") are not: an agent at work would list on every batch.
// No kind covers `.git/worktrees/`; output in a task's terminal (below) and
// window focus catch the rest.
const offWatcher = repoWatcher.on(["refs", "head"], () => {
  taskStats.onRefs();
  taskMeetings.onRefs();
  restoreCount.onRefs();
  const task = selected.value;
  if (task) void tasks.refreshAnswering(task.repoPath);
  refreshPane({ kind: "watcher" });
});

watch(
  [selectedPath, () => selected.value?.repoPath ?? null, () => settings.value.liveRepoWatcher, selectedMode],
  ([path, repoPath, live, mode], old) => {
    // Files and Integration show no terminal: output there is not seen (null: tracked, none shown).
    sessions.setShownScope(mode === "session" ? path : null);
    if (path !== null && mode === "session" && (path !== old?.[0] || old?.[3] !== "session")) {
      sessions.markVisibleRead(path);
    }
    // The classic setting that turns the live watcher off applies here too:
    // Files mode then refreshes only when shown and on window focus.
    // Files mode reads the task's own folder (a linked worktree's writes are
    // seen there); Session keeps the repository (watchedFolderFor).
    repoWatcher.setFolderPath(watchedFolderFor(live, mode, path, repoPath));
  },
  { immediate: true },
);

// A restarted watch (mode or task changed) misses what happened before it was
// up: once the restart has settled, success or failure, the Files or
// Integration mode on screen reads everything again, once. Not on activation
// (useGatedWatcher defers to this) and not on `healthy`: a write between the
// first snapshot and the watch going up is still seen by this read.
// A load already in flight absorbs the request (useWatchedLoad runs exactly
// one more after it), so this never runs two at once.
watch(repoWatcher.restarting, (now, before) => {
  if (!before || now || selectedPath.value === null) return;
  if (selectedMode.value === "files") filesModes.get(selectedPath.value)?.catchUp();
  else if (selectedMode.value === "integration") integrationModes.get(selectedPath.value)?.catchUp();
});

// Output in a task's terminal may have changed its worktree list (a branch
// switch, a worktree added): refresh the repositories that list it.
sessions.setMutationHandler((scope) => {
  taskStats.onOutput(scope);
  for (const g of groups.value) {
    if (g.tasks.some((t) => t.path === scope)) void tasks.refreshAnswering(g.repoPath);
  }
  // The pane's task too: an agent's commit in a linked worktree moves no ref
  // the watcher sees. Output comes in bursts: one reload once it pauses.
  if (!paneRefreshes({ kind: "output", scope }, shownTreePath.value)) return;
  clearTimeout(paneOutputTimer);
  paneOutputTimer = setTimeout(() => refreshPane({ kind: "output", scope }), TREE_OUTPUT_DEBOUNCE_MS);
});

const onWindowFocus = () => {
  taskStats.onFocus();
  restoreCount.onFocus();
  guardrails.reload();
  void tasks.refreshAll();
  refreshPane({ kind: "focus" });
  void refreshPrPane();
};

/**
 * Cmd+W (keymap and native menu). Files mode: the selected task's active file
 * tab, nothing when it has none (a terminal tab is never closed from there).
 * Session mode: the active terminal tab, only while a terminal has focus.
 * Integration mode: nothing (it has no tabs; a hidden terminal is not closed).
 */
const filesShown = () => selectedMode.value === "files" && selectedPath.value !== null;
const closeTab = createCloseTab(
  // In Files mode, not from an unrelated text field (a sidebar rename, a card's
  // reason): there Cmd+W is that field's, as in Session mode. The key is swallowed regardless.
  () =>
    filesShown()
      ? !foreignTextFieldFocused(".fm", selectedPath.value!)
      : selectedMode.value === "session" && sessions.terminalFocused.value,
  () => {
    if (filesShown()) filesModes.get(selectedPath.value!)?.closeActiveTab();
    else dispatchTerminalShortcut("close", selectedPath.value, () => {});
  },
);

/** A dirty file tab's close (Cmd+W, the tab's x): asked here, with the shell's own dialog. */
async function onRequestCloseTab(path: string, tabId: number) {
  const files = filesModes.get(path);
  // A tab that is gone has nothing to lose: no question about "" .
  const tabAt = files?.tabPath(tabId);
  if (!files || !tabAt) return;
  const ok = await confirm({
    title: tw("closeFileConfirm"),
    message: tw("closeFileMessage", tabAt),
    confirmLabel: tw("closeFileLabel"),
    danger: true,
  });
  if (ok) filesModes.get(path)?.forceCloseTab(tabId);
}

useWorkspaceKeymap({
  task(dir) {
    const row = adjacentTask(groups.value, selected.value, dir);
    if (row !== null) tasks.select(row.path, { repoPath: row.repoPath });
  },
  terminal(action) {
    if (action === "close") closeTab.fromKey();
    else if (typeof action === "object" && selectedPath.value !== null) {
      // Split, the tabs count in the order the panes show them.
      const id = terminalLayout.orderOf(selectedPath.value)[action.switch];
      if (id !== undefined) activateTab(selectedPath.value, id);
    } else dispatchTerminalShortcut(action, selectedPath.value, () => void launch());
  },
  mode: chooseMode,
  home: goHome,
  filesShown,
  closeFile: () => closeTab.fromKey(),
  noteClose: () => closeTab.noteKey(),
  reload: () => void reloadWindow(),
  palette: () => {
    showPalette.value = true;
  },
  newIssue: () => {
    if (railState.value.disabledReason === null && createIssue.available.value) void createIssue.openFromShortcut();
  },
  busy: shellDialogOpen,
});

onMounted(() => {
  window.addEventListener("focus", onWindowFocus);
  void tasks.refreshAll();
  emit("ready");
});

onBeforeUnmount(() => {
  window.removeEventListener("focus", onWindowFocus);
  taskStats.stop();
  taskMeetings.stop();
  restoreCount.stop();
  guardrails.stop();
  offWatcher();
  clearTimeout(paneOutputTimer);
  void paneRepo.show(null);
  offPrChanged();
  prSend.stop();
  agentSend.stop();
  turnCapture.stop();
  stopPrStanding();
  prRepo.show(null);
  repoWatcher.setFolderPath(null);
  sessions.setMutationHandler(() => {});
  sessions.setShownScope(undefined);
  settleConfirm(false);
  // `backend.ts` has no way to unregister the browser picker; at least a pick
  // still open is answered.
  onFolderPicked(null);
});

// ─── Repositories ────────────────────────────────────────────────────
const { showFolderPicker, pickerStart, onFolderPicked } = useBrowserFolderPicker();

/** A repository just opened whose main task is selected once its listing is in. */
const selectWhenListed = ref<string | null>(null);

/** `fresh`: the group has just been listed, so selecting need not list it again. */
function selectMainTask(group: TaskGroup, fresh = false) {
  const main = group.tasks.find((t) => t.isMain) ?? group.tasks[0];
  if (main) tasks.select(main.path, { refresh: !fresh, repoPath: group.repoPath });
}

watch(
  () => (selectWhenListed.value === null ? null : groups.value.find((g) => g.repoPath === selectWhenListed.value)),
  (group) => {
    if (!group) return;
    selectWhenListed.value = null;
    // The home shown meanwhile: it stays.
    if (!tasks.home.value) selectMainTask(group, true);
  },
);

async function openRepo() {
  try {
    const path = await access.pickRepo();
    if (path) openRepoAt(path);
  } catch (err) {
    reportError(errorText(err));
  }
}

/** "Open…" on a repository whose folder was not opened: it is listed in place, another folder opens beside it. */
async function openBlocked(repoPath: string) {
  try {
    const path = await access.pickRepo(repoPath);
    if (path && path !== repoPath && access.blockOf(repoPath)) openRepoAt(path);
    if (path) await listUnblocked(repoPath);
  } catch (err) {
    reportError(errorText(err));
  }
}
/** "Try again" on a repository whose folder did not answer. */
async function retryBlocked(repoPath: string) {
  await access.recheck([repoPath]);
  if (!access.blockOf(repoPath)) await listUnblocked(repoPath);
}
/** The button that had the focus is gone: its repository's row takes it. */
async function listUnblocked(repoPath: string) {
  await tasks.refresh(repoPath);
  await nextTick();
  if (focusIsNowhere()) groupToggle(repoPath)?.focus();
}
function groupToggle(repoPath: string) {
  const groupEls = [...document.querySelectorAll<HTMLElement>(".ws-group")];
  return groupEls.find((el) => el.dataset.repo === repoPath)?.querySelector<HTMLElement>(".ws-group__toggle");
}

const blockedGroups = computed(() => groups.value.flatMap((g) => (g.blocked ? [{ path: g.repoPath, name: g.name, state: g.blocked }] : [])));
useBlockedRecheck(() => blockedGroups.value);
/** For the live region, filled only once it is on the page. */
const blockedStatus = ref("");
onMounted(() =>
  watchEffect(() => (blockedStatus.value = blockedGroups.value.map((b) => `${b.name}: ${blockedLine(b.state)}`).join(" ")), { flush: "post" }),
);

/**
 * Opens `path` as a repository (picked, or a submodule already checked) and
 * selects its main task. On the home nothing is selected: the user asked for
 * the repository, not for a task, and the home stays.
 */
setTabRules({
  onScreen: () => [tasks.selected.value?.repoPath ?? null],
  full: (open) => reportError(t("project.tooMany", open)),
  closed: (name) => pushNotice({ text: t("project.closedForRoom", name) }),
  mainOf: (path) => groups.value.find((g) => g.repoPath === path)?.tasks.find((x) => x.isMain)?.path ?? null,
});
function openRepoAt(path: string) {
  // Already open under another spelling (a trailing separator, `\` for `/`,
  // a drive letter's case): reuse that tab rather than open a second one.
  const existing = repoTabs.tabs.value.find((t) => samePath(t.path, path));
  const wasOpen = existing !== undefined;
  // A new repository is listed by `useTasks` as it opens: no second listing here.
  const tab = repoTabs.openTab(existing?.path ?? path);
  if (!tab) return;
  const group = groups.value.find((g) => g.repoPath === tab.path);
  if (wasOpen && group) {
    // Already there: keep the selection when it is one of its tasks.
    if (!tasks.home.value && !group.tasks.some((t) => t.path === selectedPath.value)) {
      selectMainTask(group);
    }
    return;
  }
  if (!tasks.home.value) selectWhenListed.value = tab.path;
}

const { history: folderHistory } = useFolderHistory();
const submoduleTabs = useSubmoduleTabs({
  openTab: openRepoAt,
  knownPaths: () => [...repoTabs.tabs.value, ...folderHistory.value].map(({ path }) => path),
  report: reportError,
});

// ─── Cmd+Shift+G from anywhere (Tauri) ───────────────────────────────
// The backend brings the window forward; with no repository open, it opens
// one, as the classic interface opens its folder picker.
let unlistenGlobalShortcut: (() => void) | null = null;
let unmounted = false;
onMounted(async () => {
  if (!isTauri()) return;
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const off = await listen("global-shortcut-activate", () => {
      if (noRepo.value) void openRepo();
    });
    if (unmounted) off();
    else unlistenGlobalShortcut = off;
  } catch {
    // The global shortcut's event is not available.
  }
});
onBeforeUnmount(() => {
  unmounted = true;
  unlistenGlobalShortcut?.();
});

// ─── New task ────────────────────────────────────────────────────────
/** What had the focus when the new-task dialog opened. */
let newTaskOpener: HTMLElement | null = null;
const newTask = useNewTask({
  groups,
  isOpen: (repoPath) => repoTabs.tabs.value.some((t) => t.path === repoPath),
  refresh: tasks.refresh,
  select(path, opts) {
    tasks.select(path, opts);
    // The closed dialog gave the focus back to its opener: the new task takes it from there only.
    if (document.activeElement === newTaskOpener) newTaskOpener?.blur();
    void focusOpened();
  },
  report: reportError,
  // The home shows that PR on its task at once, not at the next tick.
  madeFromPr: () => workspacePrs.taskCreated(),
});
watch(newTask.repoPath, (path) => {
  if (path !== null) newTaskOpener = document.activeElement as HTMLElement | null;
}, { flush: "sync" });
// The trust question of the worktree service (module state), above the dialog.
const hookTrust = useWorktreeHookTrust();

// A new task's setup runs in a read-only tab of its own surface. Only one
// shell is mounted at a time: this replaces the classic interface's runner.
registerCreationConfirm(confirmLater);
registerCreationWarning(reportError);
registerSetupRunner(async (scope, cwd, path, name, hash) => {
  try {
    return await runHookTab("setup", scope, cwd, path, name, hash);
  } catch (err) {
    reportError(t("worktree.setupStartFailed", errorText(err)));
    throw err;
  }
});

// ─── Archive and restore ─────────────────────────────────────────────
const creation = useWorktreeCreation();
const archiver = createTaskArchive({
  groups,
  tasks,
  tabsOf,
  disposeScope: (path) => sessions.disposeScope(path),
  confirm,
  agentLock: worktreeAgentLock,
  restoreSnapshot: (cwd, id, name) => creation.restore(cwd, id, name),
  runSetup: (scope, cwd, created, decision) => creation.runSetup(scope, cwd, created, decision),
  report: reportError,
  unsavedOf: unsavedIn,
  discarding: (path, on) => void (on ? discarding.add(path) : discarding.delete(path)),
  selectedPath: () => selectedPath.value,
  homeShown: () => tasks.home.value,
});
const removal = archiver.removal;
/** Archive from the Integration mode: the same task object the sidebar passes. */
function archiveTaskAt(path: string): void {
  const t = taskAt(path);
  if (t) void archiver.archive(t);
}

// ─── The window's focus and the agent lock ──────────────────────────────
const windowFocused = ref(typeof document === "undefined" ? true : document.hasFocus());
const syncFocus = () => (windowFocused.value = document.hasFocus());
onMounted(() => {
  window.addEventListener("focus", syncFocus);
  window.addEventListener("blur", syncFocus);
  document.addEventListener("visibilitychange", syncFocus);
});
const agentLock = createAgentLock({
  tasks: () => groups.value.flatMap((g) => g.tasks),
  tabsFor: tabsOf,
  setLock: worktreeAgentLock,
  removalPath: () => removal.value?.path ?? null,
  debounceMs: 1500,
});
// A reload does not unmount: every interface switch (this shell's button,
// Settings) lifts our locks first, and a page going away tries to.
const releaseLocks = () => agentLock.stop();
const offBeforeSwitch = onBeforeInterfaceSwitch(releaseLocks);
// A page kept in the back-forward cache (`persisted`) comes back running:
// its watcher must still be alive then.
const onPageHide = (e: PageTransitionEvent) => {
  if (!e.persisted) void releaseLocks();
};
onMounted(() => window.addEventListener("pagehide", onPageHide));
onBeforeUnmount(() => {
  window.removeEventListener("focus", syncFocus);
  window.removeEventListener("blur", syncFocus);
  document.removeEventListener("visibilitychange", syncFocus);
  window.removeEventListener("pagehide", onPageHide);
  offBeforeSwitch();
  mergedPrs.stop();
  // Lifts the locks it applied, best effort (a no-op after an interface switch).
  void agentLock.stop();
});

/**
 * The removal sequence's terminal host (ruling, 2026-12-03): the workspace
 * registers its own on mount, replacing App.vue's. The classic interface and
 * the workspace never run in the same window session (switching reloads the
 * window), so neither has to be put back. The teardown runs in a read-only
 * tab of the task's own surface (its scope is the worktree's path, as a
 * setup's); the worktree's tabs are closed by scope and by directory; there
 * are no classic repository tabs to close.
 */
onMounted(() =>
  registerRemovalHost({
    runTeardown: async (_repoPath, cwd, path, name, hash) => {
      try {
        return await runHookTab("teardown", path, cwd, path, name, hash);
      } catch (err) {
        reportError(errorText(err));
        throw err;
      }
    },
    disposeTabs: async (path) => {
      await sessions.disposeScope(path).catch(() => {});
      await sessions.disposeCwd(path).catch(() => {});
    },
    closeRepoTabs: () => {},
  }),
);

/** "Open the log" of a failed teardown: its tab, in the task's surface. */
function openRemovalLog(payload: { repoPath: string; tabId: number }) {
  const target = removal.value;
  if (!target) return;
  tasks.select(target.path, { repoPath: target.repoPath });
  if (!tabsOf(target.path).some((x) => x.id === payload.tabId)) return;
  sessions.setActive(target.path, payload.tabId);
  sessions.markRead(target.path, payload.tabId);
}

// ─── The tool rail and the v3 windows it opens ───────────────────────
// New issue (#301), as v3 wires it, on the selected task's worktree. The form
// reads `cwd` when it opens and keeps that repository if the selection changes.
const issueCwd = computed(() => (selected.value && selected.value.error === null ? selected.value.path : null));
const createIssue = useCreateIssue({
  cwd: issueCwd,
  provider: ref(githubProvider),
  // No "Add to commit" here: the notice says it and links to it.
  onCreated: (issue) =>
    pushNotice({ text: tw("notice.issueCreated", issue.number), link: { label: tw("notice.open"), url: issue.url } }),
});
provide(CREATE_ISSUE_KEY, createIssue);
/**
 * The task whose pane holds the issue form opened from the rail; null: the
 * form, when open, is a modal. Valid only for the open the rail made: a surface
 * that closes and reopens the form in one tick (`makeRoom`) gets a modal.
 */
const issueHost = computed(() => {
  const h = issueHostOf.value;
  return h !== null && createIssue.isOpen.value && h.openId === createIssue.openId.value ? h.path : null;
});
/** The selected task's pane shows the issue form, on screen (with room). */
const issueInPane = computed(
  () => paneViewShown.value === "issue" && issueHost.value !== null && issueHost.value === shownPanePath.value,
);
const paneIssue = ref<{ cancel(): Promise<void> } | null>(null);

function openIssueFromRail(path: string): void {
  const room = treeWidth.widthFor(splitWidth.value) > 0;
  if (paneView(path) === "issue") return closeIssueView(path); // the tile again: as ✕
  if (createIssue.isOpen.value) {
    // One form at a time. This task's draft, hidden by another view, comes back;
    // a form open elsewhere (another task's pane, a modal) is left as it is.
    if (issueHost.value !== path) return;
    if (room) setPaneView(path, "issue");
    else issueHostOf.value = null; // no room: the draft as a modal
    return;
  }
  if (!createIssue.available.value) return;
  if (!room) return void createIssue.open(); // no room: the modal, as before
  setPaneView(path, "issue");
  void createIssue.open();
  // `open()` set its id before its first await: the host is tied to this open.
  issueHostOf.value = { path, openId: createIssue.openId.value };
}
/** ✕ or the tile: the form's own Cancel (asks before dropping a draft); its close clears the view. */
function closeIssueView(path: string): void {
  if (issueInPane.value) {
    if (paneIssue.value) return void paneIssue.value.cancel();
    // Its chunk is still loading: nothing can have been typed, the form just closes.
    return createIssue.close();
  }
  // Open for the task but not on screen (no room): the draft moves to the modal, nothing is lost.
  if (issueHost.value === path) issueHostOf.value = null;
  void closeView(path, "issue");
}
// The rail's form closed (Cancel, created) or another took its place: its view
// goes, and the focus goes back to the tile if it was in the pane.
watch(issueHost, (path) => {
  const h = issueHostOf.value;
  if (path !== null || h === null) return;
  issueHostOf.value = null;
  void closeView(h.path, "issue");
});
// Asked again only when the repository or the worktree's readability changes:
// switching between two tasks of one repository keeps the answer (no flicker).
watch(
  [() => selected.value?.repoPath ?? null, () => (selected.value ? selected.value.error === null : null)],
  () => {
    // The previous repository's answer must not show the button for this one.
    createIssue.forgetAvailability();
    void createIssue.refreshAvailability();
  },
  { immediate: true },
);
// A `gh auth login` done meanwhile can make issues possible: asked again when
// the window comes back, as v3 does.
const onIssueVisibility = () => {
  if (document.visibilityState === "visible") void createIssue.refreshAvailability();
};
onMounted(() => document.addEventListener("visibilitychange", onIssueVisibility));
onBeforeUnmount(() => document.removeEventListener("visibilitychange", onIssueVisibility));
/**
 * Release notes are written by the AI provider: offered only when one is set
 * up, as v3's header does. Live (the Claude CLI detection answers after the
 * start), read again when Settings closes (the provider's settings are not reactive).
 */
const aiAvailability = useAiAvailability();
const aiAvailable = aiAvailability.available;
const railState = computed<RailState>(() => ({
  disabledReason: !selected.value ? tw("rail.noTask") : selected.value.error !== null ? tw("rail.taskError") : null,
  issueAvailable: createIssue.available.value,
  releaseNotesAvailable: aiAvailable.value,
}));
const railLabel = (a: RailAction) => t(RAIL_LABEL_KEY[a]);
/** The rail's views and windows shown beside the task: never pressed while the rail cannot act,
 *  except Help, pressed whenever it is open for the selected task (D1).
 *  Pressed means open for the task, even when the pane has no room to show. */
const railPressed = computed(() => {
  const path = selectedPath.value;
  const open = path !== null ? paneView(path) : null;
  const view = railState.value.disabledReason === null ? open : null;
  const pressed: Partial<Record<PaneView, boolean>> = {};
  for (const k of [...RAIL_VIEWS, ...RAIL_ACTIONS]) pressed[k] = k === "help" ? open === "help" : view === k;
  return pressed;
});
/** The task at `path`, under any spelling of it. */
function findTask(path: string): Task | undefined {
  return taskAt(path) ?? groups.value.flatMap((g) => g.tasks).find((x) => samePath(x.path, path));
}
/** The listing git actions refresh, and the task's Files data when its Files mode is mounted. */
function refreshTask(path: string): void {
  const task = findTask(path);
  void tasks.refresh(task?.repoPath ?? path);
  filesModes.get(task?.path ?? path)?.catchUp();
}
async function selectTaskAt(path: string, mode?: TaskMode, tabHint?: "setup", tabId?: number): Promise<void> {
  let task = findTask(path);
  // A worktree the listing has not seen yet (just created): list again first.
  if (!task) {
    // The first listing that has it is enough: a folder may never answer.
    let stop = () => {};
    const found = new Promise<void>((r) => (stop = watch(() => findTask(path), (t) => t && r())));
    await Promise.race([tasks.refreshAll(), found]);
    stop();
    task = findTask(path);
  }
  if (!task) return;
  tasks.select(task.path, { repoPath: task.repoPath });
  if (mode) setMode(task.path, mode);
  if (tabHint === "setup") {
    // The tab asked for, else the newest setup (or teardown) tab of the task.
    const tab = setupTabOf(tabsOf(task.path), tabId);
    if (tab) {
      sessions.setActive(task.path, tab.id);
      sessions.markRead(task.path, tab.id);
    }
  }
}
/**
 * A worktree created from the worktree manager: what v3's `onWorktreeCreated`
 * does, through the sequence a new task follows (`afterCreation`): its
 * include warnings, its repository listed again, the new task selected when
 * asked (quick create), then its setup run under the new task, so the setup
 * tab shows in that task's surface, not in the task the manager was opened on.
 */
const afterCreation = createAfterCreation({
  groups,
  isOpen: (repoPath) => repoTabs.tabs.value.some((t) => t.path === repoPath),
  refresh: tasks.refresh,
  select: tasks.select,
  report: reportError,
  runSetup: (scope, cwd, created, decision) => creation.runSetup(scope, cwd, created, decision),
});
function afterWorktreeCreated(e: WorktreeCreatedEvent): Promise<void> {
  return afterCreation({ repo: findTask(e.cwd)?.repoPath ?? e.cwd, created: e.created, decision: e.decision, select: e.open });
}
const toolWindows = createToolWindows({
  refreshTask,
  selectTask: (path, mode, tabHint, tabId) =>
    void selectTaskAt(path, mode, tabHint, tabId).catch((err) => reportError(errorText(err))),
  openSubmodule: (cwd, path) => void submoduleTabs.openInside(cwd, path),
  loadBranches: (repoPath) => getGitBranches(repoPath, settings.value.defaultBranch),
  async submoduleUpdates(cwd) {
    const map: Record<string, number> = {};
    for (const u of await gitSubmoduleCheckUpdates(cwd)) map[u.path] = u.behind;
    return map;
  },
  afterCreated: (e) => void afterWorktreeCreated(e).catch((err) => reportError(errorText(err))),
  taskAt: (path) => findTask(path) ?? null,
  archive: (task) => void archiver.archive(task).catch((err) => reportError(errorText(err))),
  archiveRefusal: (task) => archiver.refusal(task),
  report: reportError,
  closed: (w) => {
    if (w.where === "pane") void closeView(w.cwd, w.action);
  },
});
/** The rail window the selected task's pane shows, once its instance is up (the issue form: `issueInPane`). */
const railWindowView = computed<RailAction | null>(() => {
  const path = panePath.value;
  const v = paneViewShown.value;
  if (path === null || !isWindowView(v) || v === "issue") return null;
  const w = toolWindows.open.value;
  return w?.where === "pane" && w.action === v && w.cwd === path ? v : null;
});
/** The pane on screen wants a window: show it for that task; it left the screen: hide it (not closed). */
const paneWindowWanted = computed(() => {
  const path = shownPanePath.value;
  const v = paneViewShown.value;
  return path !== null && isWindowView(v) && v !== "issue" ? `${v}\n${path}` : null;
});
watch(
  [paneWindowWanted, () => toolWindows.open.value?.where ?? null],
  ([want]) => {
    const cur = toolWindows.open.value;
    // A fallback modal stays up as the room comes back; once it closes, the pane's window shows again.
    if (cur?.where === "modal") return;
    if (want === null) {
      if (cur?.where === "pane") toolWindows.hide();
      return;
    }
    const [action, path] = want.split("\n") as [WindowAction, string];
    if (cur?.where === "pane" && cur.action === action && cur.cwd === path) return;
    const task = findTask(path);
    if (!task) return; // cannot happen: `shownPanePath` is the selected task's
    toolWindows.show(action, task, "pane");
  },
  { immediate: true },
);
function onRail(action: RailAction): void {
  const task = selected.value;
  if (!task || task.error !== null) return;
  if (action === "release-notes" && !aiAvailable.value) return;
  if (action === "issue") return openIssueFromRail(task.path);
  const room = treeWidth.widthFor(splitWidth.value) > 0;
  if (paneView(task.path) === action) {
    // The shown window's tile closes it, as ✕ does.
    closeRailWindow(task.path, action);
    // Open but hidden for lack of room: the same press opens it as the modal, as New issue does.
    if (!room) toolWindows.show(action, task, "modal");
    return;
  }
  // No room beside the task's minimum: the modal, with the workspace frame (spec: never nothing).
  if (!room) return toolWindows.show(action, task, "modal");
  setPaneView(task.path, action);
  toolWindows.show(action, task, "pane");
}
/** ✕ in the pane, or the tile again: the task's window goes, on screen or kept hidden. */
function closeRailWindow(path: string, action: RailAction): void {
  if (action === "issue") return closeIssueView(path);
  const w = toolWindows.paneWindowAt(path, action);
  if (w) toolWindows.close(w); // `closed` clears the view
  else void closeView(path, action); // no instance (never shown)
}
/**
 * The pane's rail windows, each kept alive while hidden (another task, another
 * view, no room) so that work in flight and typed text survive; one component
 * per open, named after it, so that a closed window leaves the KeepAlive's
 * `include` and its instance is unmounted (a fresh one next time).
 */
const paneWindowShims = new Map<number, Component>();
function paneWindowShim(w: OpenWindow): Component {
  let shim = paneWindowShims.get(w.id);
  if (!shim) {
    shim = markRaw(
      defineComponent({
        name: paneWindowName(w),
        setup: () => () =>
          h(
            RailWindowPane,
            { class: "ws-tree-pane", action: w.action, title: railLabel(w.action), onClose: () => closeRailWindow(w.cwd, w.action) },
            { default: () => h(ToolWindows, { windows: toolWindows, where: "pane", window: w }) },
          ),
      }),
    );
    paneWindowShims.set(w.id, shim);
  }
  return shim;
}
const keptWindowNames = computed(() => toolWindows.kept.value.map(paneWindowName));
watch(toolWindows.kept, (kept) => {
  for (const id of [...paneWindowShims.keys()]) if (!kept.some((w) => w.id === id)) paneWindowShims.delete(id);
});
/** The pane window on screen, if any. */
const shownPaneWindow = computed(() => (paneShown.value && railWindowView.value !== null ? toolWindows.open.value : null));

// ─── The command palette (v3's, actions only) ─────────────────────────
// No branch or commit rows: a branch row would switch the branch of a
// worktree an agent may be using, a commit row has no history view to open.
// Its `load-branches` / `load-log` are left unanswered for the same reason.
const showPalette = ref(false);
const { toggle: toggleTheme } = useTheme();
/** A palette id naming a help topic: one branch for every topic, the other ids stay exhaustive below. */
function isHelpPaletteId(id: WsPaletteId): id is `help:${HelpTopicId}` {
  return id.startsWith("help:") && isHelpTopicId(id.slice(5));
}
function paletteLabel(id: WsPaletteId): string {
  // The guard checked the topic: the slice is a HelpTopicId.
  if (isHelpPaletteId(id)) return tw("help.named", tw(helpTopic(id.slice(5) as HelpTopicId).title));
  switch (id) {
    case "view:tree": return tw("palette.view.tree");
    case "view:pr": return tw("palette.view.pr");
    case "view:restore": return tw("palette.view.restore");
    case "view:guardrails": return tw("palette.view.guardrails");
    case "rail:stash":
    case "rail:tags":
    case "rail:worktrees":
    case "rail:submodules":
    case "rail:issue":
    case "rail:release-notes":
      return railLabel(id.slice(5) as RailAction);
    case "mode:session": return tw(MODE_LABEL.session);
    case "mode:files": return tw(MODE_LABEL.files);
    case "mode:integration": return tw(MODE_LABEL.integration);
    case "agent:interrupt": return interruptLabel(selectedAgents.value.interrupt);
    case "agent:stop": return stopLabel(selectedAgents.value.stop);
    case "terminal:right": return tw("split.palette.right");
    case "terminal:down": return tw("split.palette.down");
    case "terminal:join": return tw("split.palette.join");
    case "home": return tw("palette.home");
    case "new-task": return tw("palette.newTask");
    case "open-repo": return tw("palette.openRepo");
    case "settings": return tw("settings");
    case "back-to-classic": return tw("palette.backToClassic");
    case "toggle-theme": return tw("palette.toggleTheme");
    default: {
      const unknown: never = id;
      return unknown;
    }
  }
}
/** The repository a new task goes in: the selected task's, else the first listed. */
const newTaskRepo = computed(() => newTaskRepoOf(groups.value, selected.value?.repoPath ?? null));
const selectedAgents = computed(() => taskControls(selectedPath.value === null ? NO_TABS : tabsOf(selectedPath.value)));
const paletteActions = computed(() =>
  workspacePaletteActions({
    rail: railState.value,
    hasTask: selected.value != null,
    hasRepo: newTaskRepo.value !== null,
    issueHint: newIssueShortcutLabel(IS_MAC),
    agents: selectedAgents.value,
    panes: selectedPanes.value,
    label: paletteLabel,
  }),
);
function onPaletteAction(id: string): void {
  routeWorkspacePaletteAction(id, {
    rail: onRail,
    toggleTree: togglePane,
    togglePr: togglePrView,
    toggleRestore: toggleRestoreView,
    toggleGuardrails: toggleGuardrailsView,
    mode: chooseMode,
    interruptAgents: () => void (selectedPath.value !== null && control.interrupt(tabsOf(selectedPath.value))),
    splitTerminal: (dir) => void selectedSurface()?.splitWithShell(dir),
    joinTerminals: () => selectedSurface()?.joinPanes(),
    stopAgents: () => void (selectedPath.value !== null && control.stop(tabsOf(selectedPath.value))),
    home: goHome,
    newTask: () => {
      if (newTaskRepo.value !== null) newTask.open(newTaskRepo.value);
    },
    openRepo: () => void openRepo(),
    settings: () => {
      showSettings.value = true;
    },
    backToClassic: () => void backToClassic(),
    toggleTheme,
    help: (topic) => {
      openHelp(topic);
      helpFromPalette = true;
    },
  });
}

// ─── Settings, back to classic ───────────────────────────────────────
const showSettings = ref(false);

async function onSettingsClose() {
  showSettings.value = false;
  settingsInitialTab.value = undefined;
  refreshSettings();
  aiAvailability.reread();
  // A git path changed in Settings applies now, as in the classic interface.
  await applyGitPath(settings.value.gitPath);
}

// ─── Updates: as the classic interface, a check 5 s after start ──────
const { pendingUpdate, updateModalRef, runUpdateCheck, onInstallUpdate } = useUpdateCheck(
  () => settings.value.updateChannel,
);
let updateTimer: ReturnType<typeof setTimeout> | undefined;
onMounted(() => {
  // After a short delay, so the shell renders first.
  updateTimer = setTimeout(() => void runUpdateCheck(), 5_000);
});
onBeforeUnmount(() => clearTimeout(updateTimer));

// ─── Open PRs and their activity notifications ───────────────────────
// The open repositories' PRs, read at launch then in the background; each event
// the notification settings allow goes to the app log (Settings › Logs) and the
// feed, and with the window hidden to an OS notification.
// Offline as useNetworkStatus says. Classic also ORs useConnectivity's probe,
// but only its repository poller runs that probe: here it would stay "online".
const { isOffline } = useNetworkStatus();
// The activity feed: what happened in the workspace, kept 7 days. Before the PR store, whose sink records into it.
const feed = useActivityFeed();
function tellGuard(kind: "guard-refused" | "guard-moved", e: { cwd: string; sessionId: number }, title: string) {
  const group = groups.value.find((g) => g.tasks.some((task) => samePath(task.path, e.cwd)));
  const task = group?.tasks.find((x) => samePath(x.path, e.cwd));
  if (!group || !task) return;
  // A branch that moved is seen from every task of its repository that has an agent.
  const told = (x: FeedEntry) => x.kind === kind && !x.read && x.title === title && (kind === "guard-moved" ? x.repoPath === group.repoPath : x.taskPath === task.path);
  if (feed.entries.value.some(told)) return;
  feed.record({ kind, repoPath: group.repoPath, taskPath: task.path, title, body: taskTitle(task), sessionId: e.sessionId });
}
/** The selected task's guardrails, and what they refused (told once in the feed, while unread there). */
const guardrails = useGuardrails({
  selectedPath,
  anyLive: () => groups.value.some((g) => g.tasks.some((task) => tabsOf(task.path).some((tab) => tab.alive && tab.type !== "shell"))),
  announce: (r) => tellGuard("guard-refused", r, refusalText(r, tw)),
  announceMove: (m) => tellGuard("guard-moved", m, `${moveText(m, tw)} (${moveIds(m)})`),
});
const guardChip = computed(() => {
  const held = guardrails.data.value ? heldParts(guardrails.data.value.rules, tw) : [];
  const n = guardrails.refusals.value.length;
  const seen = guardrails.moves.value.length;
  if (held.length === 0 && n === 0 && seen === 0) return null;
  const parts = [...held, ...(seen > 0 ? [tw("guard.movedCount", seen)] : []), ...(n > 0 ? [n === 1 ? tw("guard.refusedCountOne") : tw("guard.refusedCount", n)] : [])];
  return { text: parts.join(" · "), label: tw("guard.chipLabel", parts.join(" · ")) };
});
const prSink = createPrFeedSink({
  groups: () => groups.value,
  record: (e) => void feed.record(e),
  echo: (title, body) => {
    if (settings.value.notifications && document.hidden) void osNotify(title, body);
  },
});
const { entries: logEntries, log } = useLogs();
const launchpadPrs = useLaunchpadPrs();
const { isSnoozed } = useLaunchpadPins();
const workspacePrs = createWorkspacePrs({
  repos: () => repoTabs.tabs.value.filter((r) => access.isUsable(r.path)).map((r) => ({ path: r.path, name: r.name })),
  taskBranches: () => taskBranches(groups.value),
  online: () => !isOffline.value,
  // The unfiltered list: a snoozed PR is still a task's PR.
  poll: async (repos) => {
    await launchpadPrs.refresh(repos);
    return launchpadPrs.repos.value;
  },
  myPrs: ghMyPrs,
  taskPrs: ghTaskPrs,
  currentUser: ghCurrentUser,
  onRead: (events, prs, polled) => {
    // A PR snoozed in the classic Today stays muted. Filtered here, not in the
    // poll: the diff must keep seeing it, or unsnoozing would announce it as new.
    const allowed = events.filter((ev) => !isSnoozed(ev.prUrl) && notifyEventAllowed(ev, settings.value));
    for (const ev of allowed) log("info", `${ev.repoName}: ${notifyBody(ev)}`, "notifications");
    // The sink also needs the call with no event: it remembers the PRs.
    prSink(allowed, prs, polled);
  },
  now: Date.now,
});
// Once the repositories are listed: one read, which knows their tasks.
onMounted(() => void listedOnce.then(() => bodyGone || workspacePrs.start()));
onBeforeUnmount(() => workspacePrs.stop());
// Integration pushed, opened, marked ready or merged: the rows follow before the next tick.
const offRowPrChanged = onPrChanged(() => workspacePrs.readSoon());
onBeforeUnmount(offRowPrChanged);
const mergedPrs = createMergedPrHints({
  groups,
  branchPr: ghBranchPr,
  isGithub: async (repoPath) => (await gitRemoteInfo(repoPath))?.provider === "github",
  merged: (repoPath) => workspacePrs.mergedOf(repoPath),
  focused: windowFocused,
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
});
/** A sidebar row's pull request, from what the home reads. */
function rowPrOf(task: Task, group: TaskGroup): RowPr | null {
  const read = { prs: workspacePrs.prs.value, me: workspacePrs.me.value, ready: !isOffline.value && workspacePrs.state.value === "ready" };
  return rowPr(task, group, read, mergedPrs.hintFor(task));
}
const prFailed = computed(() => new Set(workspacePrs.repos.value.filter((r) => !r.ok).map((r) => r.repoPath)));
/**
 * "Show pull request": the task and its pull request view. In the browser on
 * another forge (the view reads GitHub only), and where the view cannot show.
 */
function showRowPr(task: Task, repoPath: string, pr: RowPr): void {
  tasks.select(task.path, { repoPath });
  const room = treeWidth.widthFor(splitWidth.value) > 0;
  if (pr.forge === "github" && room && task.error === null && !taskBlocked(task.path)) setPaneView(task.path, "pr");
  else void openExternalUrl(pr.url);
}

// ─── Bots: started by a failing CI on a task's PR, beside the runs they start (D13) ──
// A Bot's run waiting on a permission card waits for a person: nothing answers it (B5).
const botEngine = createBotEngine({
  groups: () => groups.value,
  store: sharedBotStore(),
  trust: sharedActionTrust(),
  listBots: runBotsList,
  listActions: runActionsList,
  ci: defaultTaskCiSource(),
  activeRun: (path) => sessions.tabsFor(path).some(isOpenRun),
  liveSession: (path) => sessions.tabsFor(path).some(isPersonSession),
  // HEAD's own commit: the log of HEAD alone, its first entry.
  worktreeHead: async (path) => (await getGitLog(path, 1, false, undefined, undefined, "HEAD"))[0]?.hashFull ?? null,
  // runs.startRun directly: nobody is looking at the task, its mode stays as it is.
  launch: (task, bot, level, ev) =>
    launchBot(task, bot, level, ev, {
      resolve: defaultResolveDeps(),
      agentInfo: runAgentInfo,
      settings: () => settings.value,
      busy: (t) => taskBusy(sessions.tabsFor(t.path)),
      start: (t, req) => runs.startRun({ scope: t.path, taskPath: t.path, ...req, resumeOf: undefined }),
    }),
  record: (e) => void feed.record(e),
  label: taskTitle,
  builtinText: (k) => tw(k),
  offline: () => isOffline.value,
  setTimer: (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
});
// One running engine for the app: two over the same store could both start a run on one head.
let releaseBotEngine: (() => void) | null = null;
onMounted(() => (releaseBotEngine = hostBotEngine(botEngine)));
onBeforeUnmount(() => releaseBotEngine?.());

/** The feed's "Run <Action>…" on a Bot's skip line: the form, with the Action the Bot would start (R14, R24). */
const feedLaunchBusy = ref(false);
async function launchFromFeed(e: FeedEntry): Promise<void> {
  const l = e.launch;
  if (!l || feedLaunchBusy.value) return;
  // Another Action launch in flight would make runByKey ignore this one: say so, never a silent click.
  if (actionLaunch.isLaunching()) {
    reportError(tw("action.launchBusy"));
    return;
  }
  feedLaunchBusy.value = true;
  const formsBefore = runFormSeq;
  try {
    const refusal = await actionLaunch.run.runByKey(
      e.taskPath,
      l.key,
      // No head: the line may be days old, the checks are read for the PR's current head (M5).
      { prNumber: l.prNumber, prUrl: l.prUrl },
      { withoutPersonal: true },
    );
    if (refusal) reportError(refusal);
    // The form opened: the panel's work is done. On a refusal (or a cancelled trust) it stays.
    else if (runFormSeq !== formsBefore) showActivity.value = false;
  } catch (err) {
    reportError(errorText(err));
  } finally {
    feedLaunchBusy.value = false;
  }
}

/** The task at `scope` and its group (the first one, for a worktree listed under two repositories). */
function taskGroupOf(scope: string): { group: TaskGroup; task: Task } | null {
  for (const group of groups.value) {
    const task = group.tasks.find((t) => t.path === scope);
    if (task) return { group, task };
  }
  return null;
}

// Looking at a task reads its entries; an entry on screen (its task, and its tab in Session mode for an agent's) is born read while the window has focus.
const stopFeedReading = startFeedReading({
  feed,
  selectedPath: () => selectedPath.value,
  hasFocus: () => document.hasFocus(),
  modeOf,
  // -1 until the PTY is spawned: such a tab's entries carry no session id.
  sessionVisible: (path, sessionId) => sessionId >= 0 && sessions.visibleTabs(path).some((t) => t.sessionId === sessionId),
  target: window,
});
onBeforeUnmount(stopFeedReading);

// The Activity panel, from the sidebar's bell. One sidebar popover at a time:
// it and the Requests panel close each other.
const showActivity = ref(false);
/** "Today" and "Yesterday" are read against the moment the panel opened. */
const activityNow = ref(Date.now());
function toggleActivity(): void {
  showActivity.value = !showActivity.value;
  if (showActivity.value) {
    activityNow.value = Date.now();
    showRequests.value = false;
  }
}
watch(showRequests, (open) => {
  if (open) showActivity.value = false;
});
/** The bell's count: an entry of a gone task (its repository closed) cannot be opened, so it does not count. */
const activityUnread = computed(() => openUnreadCount(feed.entries.value, groups.value));
function feedLabelOf(e: FeedEntry): { task: string; gone: boolean } {
  return feedLabel(e, groups.value, twJoin);
}
const goToEntryDeps: GoToEntryDeps = {
  markRead: (id) => feed.markRead(id),
  select: (path, repoPath) => tasks.select(path, { repoPath }),
  setMode,
  tabBySession: (id) => sessions.tabBySession(id),
  setActive: (scope, tabId) => sessions.setActive(scope, tabId),
  markTabRead: (scope, tabId) => sessions.markRead(scope, tabId),
  close: () => (showActivity.value = false),
};
const goToEntry = createGoToEntry(goToEntryDeps);
/** What the panel shows, and only that: a filter hides the rest. */
function clearActivity(filter: FeedFilter): void {
  const only = inFilter(filter);
  void confirmClear({ count: feed.entries.value.filter(only).length, confirm, clear: () => feed.clear(only) });
}

// ─── The home: what waits for you across the open repositories ───────
const home = computed(() =>
  composeHome({
    groups: groups.value,
    summaries: summaries.value,
    tabs: Object.fromEntries(taskPaths.value.map((p) => [p, tabsOf(p)])),
    requests: panelRequests.value,
    prs: workspacePrs.prs.value,
    prRead: isOffline.value ? "offline" : workspacePrs.state.value,
    prRepos: workspacePrs.repos.value,
    me: workspacePrs.me.value,
    feed: feed.entries.value,
    stats: taskStats.stats.value,
    meetings: taskMeetings.meetings.value,
  }),
);
/** Durations and "today" on the home; ticks only while it is shown. */
const homeNow = useWaitingClock(() => tasks.home.value);
const homeResume = computed(() => {
  const r = tasks.resumeTask.value;
  if (!r) return null;
  return { title: taskTitle(r.task), repoName: groups.value.find((g) => g.repoPath === r.repoPath)?.name ?? "" };
});
function resumeLastTask(): void {
  const r = tasks.resumeTask.value;
  if (r) tasks.select(r.task.path, { repoPath: r.repoPath });
}
/** The agent of an item's tab, and whether it is a background run (it words its end of turn). */
function homeAgentOf(item: Extract<TaskItem, { kind: "agent" }>): { name: string; run: boolean } {
  const tab = tabsOf(item.taskPath).find((x) => x.id === item.tabId);
  return { name: agentNameOfTab(tab), run: tab?.type === "run" };
}
const openHomeItem = createHomeOpen({
  select: (path, repoPath) => tasks.select(path, { repoPath }),
  setMode,
  activateTab,
  goToRequest: perm.goTo,
  makeTask: (repoPath, pr) => newTask.open(repoPath, { pr }),
});
/** As the Activity panel's rows; there is no panel to close. */
const goToHomeEntry = createGoToEntry({ ...goToEntryDeps, close: () => {} });
/**
 * The focus goes to the home's heading: whenever the home is shown (nothing in
 * a hidden view keeps it), and on request while it is. Honoured once no dialog
 * is open: a closing dialog gives the focus back to where it was opened from.
 */
const homeFocusAsk = ref(tasks.home.value);
/** The task whose mode (Files, Integration) takes the focus once it shows; null when settled. */
const openedFocusAsk = ref<string | null>(null);
/**
 * The home left with the line that had the focus, or a task was created: what
 * opened takes a focus nobody has.
 * Session: its terminal, by itself, else the launcher. Files and Integration
 * may still have to mount: asked, they answer `focused`.
 */
async function focusOpened(): Promise<void> {
  // The next tick but one: the terminal shown takes the focus in the next.
  await nextTick();
  await nextTick();
  const path = selectedPath.value;
  if (path === null || shellDialogOpen() || !focusIsNowhere()) return;
  if (selectedMode.value !== "session") openedFocusAsk.value = path;
  else if (!selectedHasTabs.value) document.querySelector<HTMLElement>(".ws-launcher [data-launch]")?.focus();
}
/**
 * A row of the sidebar. Chosen with the keyboard, a task with nothing running gives the
 * focus to "Start a shell": a second Enter starts it. Chosen with the mouse, or with a
 * session, the focus stays on the row.
 */
async function selectFromSidebar(path: string, repoPath: string, keyboard?: boolean): Promise<void> {
  tasks.select(path, { repoPath });
  const row = document.activeElement;
  if (!keyboard || !row?.classList.contains("ws-row")) return;
  await nextTick();
  await nextTick();
  if (document.activeElement !== row || selectedPath.value !== path || shellDialogOpen()) return;
  if (sessionShown.value && !selectedHasTabs.value) document.querySelector<HTMLElement>('.ws-launcher [data-launch="shell"]')?.focus();
}
/** From Integration's list of tasks: the line that had the focus goes with its view. */
async function showMetTask(path: string): Promise<void> {
  await selectTaskAt(path, "integration");
  await focusOpened();
}
// Another task or mode chosen before it was settled: that click has the focus.
watch([selectedPath, selectedMode], () => (openedFocusAsk.value = null));
const focusHome = computed(() => homeFocusAsk.value && !shellDialogOpen());
watch(tasks.home, (shown) => {
  homeFocusAsk.value = shown;
  if (!shown) void focusOpened();
  // At launch the store's own start reads.
  if (shown && needsHomeRefresh(workspacePrs.lastReadAt.value, Date.now())) void workspacePrs.refresh();
});
/** The Home row, the palette and Cmd/Ctrl+0. Already there, only the focus moves (P19). */
function goHome(): void {
  if (tasks.home.value) homeFocusAsk.value = true;
  else tasks.showHome();
}
/** On the home, a task or repository that leaves the sidebar can take the focus with it: the heading gets it. */
async function thenFocusHome(leaving: Promise<unknown>): Promise<void> {
  await leaving;
  await nextTick();
  if (tasks.home.value && focusIsNowhere()) homeFocusAsk.value = true;
}

// Agent events in the feed (blocked, your turn, ended), and their OS
// notifications when a Claude Code session waits.
const stopAgentNotifications = startAgentNotifications({
  label: (scope) => {
    const at = taskGroupOf(scope);
    return at ? taskTitle(at.task) : null;
  },
  shownScope: () => selectedPath.value,
  isVisible: (scope, tabId) => sessions.isVisible(scope, tabId),
  enabled: () => settings.value.notifications,
  focused: () => document.hasFocus(),
  notify: (title, body) => void osNotify(title, body),
  record: (e) => void feed.record(e),
  agentName: (_scope, tab) => agentNameOfTab(tab),
  runExit: (scope, tab, code) => {
    const st = runs.stateOf(scope, tab);
    const outcome = exitOutcome(st, code);
    return { outcome, sentence: st.lastEnd ? endSentence(st.lastEnd, st) : exitText(outcome) };
  },
  repoOf: (scope) => taskGroupOf(scope)?.group.repoPath ?? null,
  // A Bot's run names the Bot when it waits on a card and when it ends (B5).
  runOrigin: (tab) => runs.records.recordForSession(tab.sessionId)?.origin ?? null,
  // The tray (macOS, Windows): what waits and what works, named by its deciding tab's agent.
  trayTasks: () =>
    trayTasks(groups.value, summaries.value, (tabId, path) => {
      const tab = tabsOf(path).find((x) => x.id === tabId);
      const name = tab?.agentSeen ? AGENT_NAMES[tab.agentSeen] : undefined;
      return name ? name() : (tab?.title ?? "");
    }),
  trayLabels: () => ({
    waiting: tw("tray.waiting"),
    working: tw("tray.working"),
    markAllRead: tw("tray.markAllRead"),
    showWindow: tw("tray.show"),
    settings: tw("tray.settings"),
    quit: tw("tray.quit"),
  }),
  tabs: () => taskPaths.value.flatMap((p) => tabsOf(p)),
  onSelect: (taskPath, tabId) => {
    tasks.select(taskPath);
    if (!tabsOf(taskPath).some((x) => x.id === tabId)) return;
    sessions.setActive(taskPath, tabId);
    sessions.markRead(taskPath, tabId);
  },
  onSettings: () => (showSettings.value = true),
});
onBeforeUnmount(stopAgentNotifications);

// The native menu (macOS, Tauri): without it Tauri's default one closes the window on Cmd+W.
useWorkspaceMenu({
  openSettings: () => (showSettings.value = true),
  openRepository: () => void openRepo(),
  closeTab: closeTab.fromMenu,
  checkForUpdates: () => void runUpdateCheck(),
  reloadWindow: () => void reloadWindow(),
});

</script>

<template>
  <div
    class="ws-body ws-root"
    :class="{ 'ws-body--tree': paneShown }"
    :style="{ '--ws-sidebar-width': `${sidebarWidth}px`, '--ws-tree-width': `${paneWidth}px` }"
  >
    <TaskSidebar
      class="ws-body__sidebar"
      :groups="sidebarGroups"
      :home-shown="tasks.home.value"
      :home-count="home.count"
      @home="goHome"
      :selected="selectedPath"
      :selected-repo="selected?.repoPath ?? null"
      :loading="loadingRepos"
      :summaries="summaries"
      :waiting-first="waitingFirst.on.value"
      :now="waitingNow"
      :request-count="perm.requestCount.value"
      :requests-open="showRequests"
      :activity-unread="activityUnread"
      :activity-open="showActivity"
      :feed-unread-by-task="feed.unreadByTask.value"
      :stats="taskStats.stats.value"
      :meetings="taskMeetings.meetings.value"
      :encounters="taskMeetings.encounters.value"
      :archive-failed="archiver.failed.value"
      :archive-busy="archiver.busy.value"
      :pr-of="rowPrOf"
      :pr-failed="prFailed"
      @toggle-waiting-first="waitingFirst.toggle"
      @requests="perm.toggle"
      @activity="toggleActivity"
      @select="selectFromSidebar"
      @new-task="newTask.open"
      @close-repo="(path) => void thenFocusHome(closeRepo(path))"
      @open-repo="openRepo"
      @open-blocked="openBlocked"
      @retry-blocked="retryBlocked"
      @settings="showSettings = true"
      @classic="backToClassic"
      @rename="(task, name) => tasks.rename(task, name)"
      @archive="(task) => void thenFocusHome(archiver.archive(task))"
      @show-pr="showRowPr"
      @dismiss-pr="(task, n) => tasks.dismissPr(task, n)"
      :controls-of="(task) => taskControls(tabsOf(task.path))"
      :silence-of="(task) => silence.longest(tabsOf(task.path))"
      @run-action="runActionFromRow"
      @interrupt-agents="(task) => void control.interrupt(tabsOf(task.path))"
      @stop-agents="(task) => void control.stop(tabsOf(task.path))"
      @restore="archiver.restore"
      @forget="archiver.forget"
    >
      <UnclaimedSessions
        :rows="unclaimedNotice.rows.value"
        @close="(id) => onUnclaimed(unclaimedNotice.closeOne(id))"
        @close-all="onUnclaimed(unclaimedNotice.closeAll())"
        @open="(id) => onUnclaimed(unclaimedNotice.open(id))"
      />
    </TaskSidebar>
    <div
      class="ws-resizer"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      :aria-label="tw('resizeSidebar')"
      :aria-valuenow="sidebarWidth"
      :aria-valuemin="SIDEBAR_MIN"
      :aria-valuemax="SIDEBAR_MAX"
      @pointerdown="startDrag"
      @keydown="onResizerKeydown"
    />

    <main ref="centreEl" class="ws-centre">
      <div v-for="line in errorLines" :key="line" class="ws-error" role="alert">
        <span class="ws-error__text" :tabindex="needsScroll(line) ? 0 : undefined">{{ line }}</span>
        <button type="button" class="btn btn--icon ws-error__close" v-tooltip="t('common.close')" @click="dismissError(line)">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <p class="ws-mode__sr" role="status" data-blocked-status>{{ blockedStatus }}</p>
      <!-- One live region, always there: a region inserted with its text is not announced. -->
      <div class="ws-notices" role="status" aria-live="polite">
        <div
          v-for="n in notices"
          :key="n.id"
          class="ws-error ws-notice"
          @mouseenter="pauseNotice(n.id, 'hover')"
          @mouseleave="resumeNotice(n.id, 'hover')"
          @focusin="(e: FocusEvent) => onNoticeFocus(e, n.id, true)"
          @focusout="(e: FocusEvent) => onNoticeFocus(e, n.id, false)"
        >
          <span class="ws-error__text">{{ n.text }}</span>
          <button v-if="n.link" type="button" class="btn ws-btn--secondary ws-btn--sm" @click="openNoticeLink(n.id, n.link.url)">{{ n.link.label }}</button>
          <button type="button" class="btn btn--icon ws-error__close" v-tooltip="t('common.close')" @click="dismissNotice(n.id)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      <WorkspaceEmpty v-if="noRepo" class="ws-centre__empty ws-centre__norepo" icon="folder" :line="tw('noRepoLine')">
        <button type="button" class="btn ws-btn--primary" @click="openRepo">{{ tw("openRepo") }}</button>
      </WorkspaceEmpty>
      <template v-else>
        <!-- Off the home with nothing to select: a repository that is not available is why. -->
        <WorkspaceEmpty v-if="centreBlocked" class="ws-centre__empty" icon="folder" :line="blockedLine(centreBlocked.blocked)">
          <template #detail><p class="ws-centre__blockedpath">{{ centreBlocked.repoPath }}</p></template>
          <RepoBlockAction class="btn ws-btn--primary" :path="centreBlocked.repoPath" :state="centreBlocked.blocked" @open="openBlocked(centreBlocked.repoPath)" @retry="retryBlocked(centreBlocked.repoPath)" />
        </WorkspaceEmpty>
        <div v-else-if="!selected && !tasks.home.value" class="ws-centre__empty ws-centre__loading" role="status">
          {{ tw("loadingTasks") }}
        </div>
        <!-- No task is selected, everything below stays mounted, hidden. Shown while a repository
             is being listed too: the home says so itself. -->
        <div v-else-if="tasks.home.value" class="ws-centre__main ws-home-slot">
          <HomeView
            :model="home"
            :resume="homeResume"
            :listing="loadingRepos.length > 0"
            :now="homeNow"
            :agent-name-of="agentNameOf"
            :tab-label-of="tabLabelOf"
            :agent-of="homeAgentOf"
            :agent-type-name="agentDisplayName"
            :feed-label-of="feedLabelOf"
            :busy="permAnswers.busy.value"
            :stale="permAnswers.stale.value"
            :focus-heading="focusHome"
            @resume="resumeLastTask"
            @open="openHomeItem"
            @answer="(r, decision, reason) => void perm.send(r, decision, reason)"
            @entry="goToHomeEntry"
            @mark-all-read="feed.markAllRead()"
            @activity="showActivity || toggleActivity()"
            @running="(path, repoPath) => tasks.select(path, { repoPath })"
            @quiet="(path, repoPath) => tasks.select(path, { repoPath })"
            @focused="homeFocusAsk = false"
          />
        </div>
        <template v-if="selected">
          <header class="ws-centre__head">
            <span v-if="headerAgentType" class="ws-centre__agent" aria-hidden="true"><AgentIcon :agent="headerAgentType" :size="16" /></span>
            <div class="ws-centre__title">
              <span class="ws-centre__branch">{{ taskTitle(selected) }}</span>
              <span v-if="selectedSubtitle" class="ws-centre__subtitle">{{ selectedSubtitle }}</span>
            </div>
            <div class="ws-modes" :aria-label="tw('modes')" role="radiogroup" data-keeps-focus @keydown="onModeKeydown">
              <template v-for="(m, i) in MODES" :key="m">
                <span v-if="i > 0" class="ws-modes__chev" aria-hidden="true">›</span>
                <button
                  type="button"
                  role="radio"
                  class="ws-mode"
                  :class="{ 'ws-mode--current': selectedMode === m }"
                  :data-mode="m"
                  :aria-checked="selectedMode === m"
                  :tabindex="selectedMode === m ? 0 : -1"
                  @click="chooseMode(m)"
                ><span class="ws-mode__label">{{ tw(MODE_LABEL[m]) }}</span><template v-if="m === 'files' && filesCount !== null"><span class="ws-mode__count" aria-hidden="true">{{ filesCount }}</span><span class="ws-mode__sr">{{ tw("status.sep") }}{{ twCount(filesCount, "mode.filesCountOne", "mode.filesCountOther") }}</span></template></button>
              </template>
            </div>
          </header>
          <ClaudeHooksBanner
            v-if="sessionShown && showHooksBanner && hooksConsent.status.value"
            :status="hooksConsent.status.value"
            :error="hooksConsent.error.value"
            :busy="hooksConsent.busy.value"
            :done="hooksNoteHere"
            @install="afterHooksChoice(installHooks)"
            @close="afterHooksChoice(hooksConsent.closeInstalled)"
            @not-now="afterHooksChoice(hooksConsent.notNow)"
            @never="afterHooksChoice(hooksConsent.never)"
          />
          <RunResumeStrip
            v-if="sessionShown && (resumable.length > 0 || resumableSessions.length > 0)"
            class="ws-centre__resume"
            :runs="resumable"
            @continue="(r: RunRecord) => openRunForm(r)"
            @dismiss="dismissRun"
            :sessions="resumableSessions"
            :agent-name="(a: SessionRecord['agent']) => AGENT_NAMES[a]?.() ?? a"
            @continue-session="continueSession"
            @dismiss-session="agentSessions.dismiss"
          />
          <!-- The cards show in one place only: here, or in the terminal frame (Session with tabs). -->
          <div v-if="tabRequests.length > 0 && !permsInFrame" class="ws-perms">
            <PermissionCard
              v-for="(r, i) in tabRequests"
              :key="r.requestId"
              :request="r"
              :position="i"
              :agent-name="agentNameOf(r)"
              :agent="agentOfRequest(r)"
              :layout="cardsShapeKey"
              :tab-label="sessionShown ? undefined : tabLabelOf(r)"
              :busy="permAnswers.busy.value.has(r.requestId)"
              :stale="permAnswers.stale.value.has(r.requestId)"
              @answer="(decision, reason) => void perm.send(r, decision, reason)"
              @shape="(shape) => onCardShape(r, shape)"
            />
          </div>
          <!-- Over a view that keeps unsaved work on screen. -->
          <div v-if="selectedBlocked && modeKept" class="ws-error ws-notice">
            <span class="ws-error__text">{{ blockedLine(selectedBlocked.blocked) }}</span>
            <RepoBlockAction class="btn ws-btn--secondary ws-btn--sm" :path="selectedBlocked.repoPath" :state="selectedBlocked.blocked" @open="openBlocked(selectedBlocked.repoPath)" @retry="retryBlocked(selectedBlocked.repoPath)" />
          </div>
          <!-- No tab yet: the launcher, and under it the bar, so the branch's freshness reads
               before an agent starts. With tabs, the one bar sits in the terminal frame.
               Or why the repository is not available, in any mode. -->
          <div v-if="modeReplaced || (sessionShown && !selectedHasTabs)" class="ws-centre__main ws-launch">
            <WorkspaceEmpty v-if="selectedBlocked" class="ws-launch__launcher" icon="folder" :line="blockedLine(selectedBlocked.blocked)">
              <template #detail><p class="ws-centre__blockedpath">{{ selectedBlocked.repoPath }}</p></template>
              <RepoBlockAction class="btn ws-btn--primary" :path="selectedBlocked.repoPath" :state="selectedBlocked.blocked" @open="openBlocked(selectedBlocked.repoPath)" @retry="retryBlocked(selectedBlocked.repoPath)" />
            </WorkspaceEmpty>
            <TaskLauncher v-else class="ws-launch__launcher" :task="selected" @launch="launch" @run="openRunForm()" @action="openActionPicker(selected)" @help="openHelp" @new-task="newTask.open(selected.repoPath)" />
            <SessionStatusBar
              v-if="barShown"
              class="ws-launch__bar"
              :chips="selectedChips"
              :restore-opens="railState.disabledReason === null"
              :freshness="freshnessView"
              :uncommitted="uncommittedCount"
              :guard="guardChip"
              @restore="showRestoreView"
              @guardrails="showGuardrails"
              @refresh="freshness.refresh"
              @pull="freshness.doPull"
              @push="freshness.doPush"
              @open-integration="openIntegrationFromBar"
            />
          </div>
        </template>
        <!-- From here on, never under a condition on the selected task: a surface unmounted loses
             its terminals' view, a Files mode its tabs. Each hides itself (v-show, `shown`). -->
        <div
          v-show="selectedHasTabs && sessionShown"
          class="ws-centre__main ws-surfaces"
          :class="{ 'ws-surfaces--bar': selectedHasTabs && barShown, 'ws-surfaces--perms': permsInFrame && tabRequests.length > 0 }"
        >
          <!-- A direct child of .ws-surfaces (CSS order puts it under the tabs), outside every
               TerminalSurface: a key typed in a card never reaches the terminal. First in the
               DOM: the cards come before the terminal in the focus order (the terminal keeps
               Tab for the PTY) and for screen readers. -->
          <div v-if="permsInFrame && tabRequests.length > 0" class="ws-frame-perms">
            <PermissionCard
              v-for="(r, i) in tabRequests"
              :key="r.requestId"
              :request="r"
              :position="i"
              :agent-name="agentNameOf(r)"
              :agent="agentOfRequest(r)"
              :layout="frameLayoutKey"
              :tab-label="fromHiddenTab(r) ? tabLabelOf(r) : undefined"
              :busy="permAnswers.busy.value.has(r.requestId)"
              :stale="permAnswers.stale.value.has(r.requestId)"
              @answer="(decision, reason) => void perm.send(r, decision, reason)"
              @shape="(shape) => onCardShape(r, shape)"
            >
              <template v-if="fromHiddenTab(r)" #header>
                <button
                  type="button"
                  class="btn ws-btn--secondary ws-btn--sm ws-frame-perms__go"
                  @click="r.scope !== null && r.tabId !== null && perm.goTo(r.scope, r.tabId)"
                >
                  {{ tw("perm.goToTab") }}
                </button>
              </template>
            </PermissionCard>
          </div>
          <TerminalSurface
            v-for="path in surfacePaths"
            v-show="path === selectedPath"
            :key="path"
            :ref="(el: unknown) => setSurfaceRef(path, el)"
            class="ws-surface"
            :style="{ '--ws-tab-agent': agentLineVar(activeTabAgent(path)) }"
            :data-scope="path"
            :scope="path"
            :cwd="path"
            :shown="path === selectedPath && sessionShown"
            keep-focus
            guarded
            splits
            @split-refused="reportError(tw('split.noRoom'))"
            :no-new="!!access.blockOf(taskAt(path)?.repoPath ?? path)"
            :runs="taskAt(path)?.isMain === false"
            @launch-error="reportLaunchError"
            @new-run="openRunForm()"
            @new-action-run="openActionPicker(taskAt(path))"
            @open-file="(rel: string) => void openRunFile(path, rel)"
            @continue="(r: RunRecord) => openRunForm(r)"
          />
          <!-- The rail disabled, the restore view cannot open: the count shows as text. -->
          <SessionStatusBar
            v-if="selectedHasTabs && barShown"
            :chips="selectedChips"
            :controls="selectedControls"
            :silent="silence.of(selectedTab)"
            @interrupt="selectedTab && control.interrupt([selectedTab])"
            @stop="selectedTab && control.stop([selectedTab])"
            :restore-opens="railState.disabledReason === null"
            :freshness="freshnessView"
            :uncommitted="uncommittedCount"
            :guard="guardChip"
            @restore="showRestoreView"
            @guardrails="showGuardrails"
            @refresh="freshness.refresh"
            @pull="freshness.doPull"
            @push="freshness.doPush"
            @open-integration="openIntegrationFromBar"
          />
        </div>
        <!-- Mounted when a task first shows Files mode, then kept: each task keeps its tabs. -->
        <FilesMode
          v-for="path in filesPaths"
          :key="path"
          :ref="(el: unknown) => setFilesRef(path, el)"
          class="ws-centre__main ws-files"
          :task-path="path"
          :shown="path === selectedPath && selectedMode === 'files' && !modeReplaced"
          :watcher="repoWatcher"
          :agent-working="tabsOf(path).some((tab) => tab.alive && tab.status === 'working')"
          :allowed-paths="path === selectedPath ? guardrails.data.value?.rules.paths : undefined"
          :take-focus="openedFocusAsk === path"
          @focused="openedFocusAsk = null"
          @request-close-tab="(id: number) => void onRequestCloseTab(path, id)"
          @open-in-editor="(file: string) => void openInTaskEditor(path, file)"
          @changes="(c: TaskChanges) => taskStats.accept(path, c)"
        />
        <!-- Mounted when a task first shows Integration mode, then kept (hidden, it reads nothing). -->
        <IntegrationMode
          v-for="path in integrationPaths"
          :key="path"
          :ref="(el: unknown) => setIntegrationRef(path, el)"
          class="ws-centre__main ws-integration"
          :task-path="path"
          :repo-path="taskRepoOf(path)"
          :branch="taskBranchOf(path)"
          :shown="path === selectedPath && selectedMode === 'integration' && !modeReplaced"
          :watcher="repoWatcher"
          :agent-state="agentStateOf(tabsOf(path))"
          :label="titlesByPath.get(path) ?? taskBranchOf(path)"
          :encounters="taskMeetings.encounters.value.get(path) ?? null"
          :take-focus="openedFocusAsk === path"
          @focused="openedFocusAsk = null"
          @pr-moved="workspacePrs.readSoon()"
          @show-files="setMode(path, 'files')"
          @show-task="(other: string) => void showMetTask(other)"
          @open-in-editor="(file: string) => void openInTaskEditor(path, file)"
          @archive="archiveTaskAt(path)"
        />
      </template>
      <RequestsPanel
        v-if="showRequests && panelRequests.length > 0"
        :requests="panelRequests"
        :label-of="perm.labelOf"
        :now="waitingNow"
        :busy="permAnswers.busy.value"
        :stale="permAnswers.stale.value"
        @answer="perm.answerById"
        @go="perm.goTo"
        @close="perm.open.value = false"
      />
      <ActivityPanel
        v-if="showActivity"
        :entries="feed.entries.value"
        :label-of="feedLabelOf"
        :now="activityNow"
        :launch-busy="feedLaunchBusy"
        @go="goToEntry"
        @launch="launchFromFeed"
        @mark-all-read="(filter: FeedFilter) => feed.markAllRead(inFilter(filter))"
        @clear="clearActivity"
        @close="showActivity = false"
      />
    </main>
    <!-- The selected task's Git Tree, pull request, restore points, help or rail window, between the centre and the rail (lazy: mounted while open). -->
    <!-- One view's instance at a time: the tree's repository only on the tree view, the PR standing only on the PR view. -->
    <template v-if="paneShown && panePath !== null && (paneRepo.repo.value || prStanding || paneViewShown === 'restore' || paneViewShown === 'guardrails' || paneViewShown === 'help' || railWindowView !== null || issueInPane)">
      <div
        class="ws-resizer ws-tree-resizer"
        role="separator"
        tabindex="0"
        aria-orientation="vertical"
        :aria-label="tw('tree.resize')"
        :aria-valuenow="paneWidth"
        :aria-valuemin="paneMin"
        :aria-valuemax="paneMax"
        @pointerdown="startPaneDrag"
        @keydown="(e: KeyboardEvent) => treeWidth.onSeparatorKey(e, splitWidth)"
      />
      <GitTreePane
        v-if="paneRepo.repo.value"
        :key="panePath"
        class="ws-tree-pane"
        :repo="paneRepo.repo.value"
        :cwd="panePath"
        :open-error="paneRepo.openError.value"
        @close="closePane"
        @open-files="setMode(panePath, 'files')"
      />
      <PrPane
        v-else-if="prStanding"
        :key="`pr:${panePath}`"
        class="ws-tree-pane"
        :standing="prStanding.standing.standing.value"
        :panel="prRepo.panel.value"
        :error="prRepo.error.value"
        :send-error="prSend.error.value"
        :task-path="panePath"
        @close="closePane"
        @open-integration="setMode(panePath, 'integration')"
        @retry="refreshPrPane"
      />
      <RestorePane
        v-else-if="paneViewShown === 'restore'"
        :key="`restore:${panePath}`"
        class="ws-tree-pane"
        :cwd="panePath"
        :enabled="settings.snapshotsEnabled"
        :busy-reason="restoreBusyOf(panePath)"
        :agent-name="agentDisplayName"
        :on-captured="turnCapture.onCaptured"
        @close="closePane"
        @open-settings="openTimeMachineSetting"
      />
      <GuardrailsPane
        v-else-if="paneViewShown === 'guardrails'"
        :key="`guardrails:${panePath}`"
        :root="panePath"
        class="ws-tree-pane"
        :data="guardrails.data.value"
        :error="guardrails.error.value"
        :saving="guardrails.saving.value"
        :refusals="guardrails.refusals.value"
        :moves="guardrails.moves.value"
        :stale="guardrails.stale.value"
        @set="guardrails.set"
        @follow-default="guardrails.followDefault"
        @use-as-default="guardrails.useAsDefault"
        @retry="guardrails.reload"
        @help="openHelp('guardrails')"
        @close="closePane"
      />
      <HelpPane
        v-else-if="paneViewShown === 'help'"
        :key="`help:${panePath}`"
        class="ws-tree-pane"
        :topic="helpTopicOf(panePath)"
        :focus-heading="helpFocusAsk !== null && helpFocusAsk === panePath"
        @open="(t: HelpTopicId | null) => setHelpTopic(panePath!, t)"
        @focused="helpFocusAsk = null"
        @close="closePane"
      />
      <RailWindowPane
        v-else-if="issueInPane"
        :key="`win:issue:${panePath}`"
        class="ws-tree-pane"
        action="issue"
        :title="railLabel('issue')"
        @close="closeRailWindow(panePath, 'issue')"
      >
        <CreateIssueModal ref="paneIssue" />
      </RailWindowPane>
    </template>
    <!-- The other rail windows, after the resizer above: kept alive while hidden, dropped once closed. -->
    <KeepAlive :include="keptWindowNames" :max="KEPT_PANE_WINDOWS">
      <component :is="paneWindowShim(shownPaneWindow)" v-if="shownPaneWindow" :key="shownPaneWindow.id" />
    </KeepAlive>
    <ToolRail
      class="ws-body__rail"
      :state="railState"
      :label-of="railLabel"
      :pressed="railPressed"
      :has-task="selected != null"
      @run="onRail"
      @view="onRailView"
      @palette="showPalette = true"
    />

    <ToolWindows where="modal" :windows="toolWindows" />
    <CreateIssueModal v-if="createIssue.isOpen.value && issueHost === null" />
    <SearchPalette
      v-if="showPalette"
      :branches="[]"
      :commits="[]"
      :actions="paletteActions"
      @close="closePalette"
      @run-action="onPaletteAction"
    />
    <FolderPicker v-if="showFolderPicker" :start="pickerStart" @select="onFolderPicked" @cancel="onFolderPicked(null)" />
    <SettingsPanel
      v-if="showSettings"
      :error-log="logEntries"
      :cwd="selected?.repoPath"
      :initial-tab="settingsInitialTab"
      @close="onSettingsClose"
      @open-update-modal="(info) => (pendingUpdate = info)"
    />
    <UpdateModal
      v-if="pendingUpdate"
      ref="updateModalRef"
      :update="pendingUpdate"
      @close="pendingUpdate = null"
      @install="onInstallUpdate"
    />
    <NewTaskDialog
      v-if="newTask.repoPath.value !== null"
      :key="newTask.repoPath.value"
      :repo-name="newTask.repoName.value"
      :base-line="newTask.baseLine.value"
      :busy="newTask.busy.value"
      :error="newTask.error.value"
      :picker="newTask.picker"
      @create="newTask.create"
      @cancel="newTask.cancel"
    />
    <RunLaunchForm
      v-if="runForm"
      :key="runForm.seq"
      :task="runForm.task"
      :resume-of="runForm.resumeOf"
      :preset="runForm.preset"
      :third-party="runForm.thirdParty"
      @start="startRunFromForm"
      @cancel="runForm = null"
    />
    <ActionPicker
      v-if="actionPicker"
      :key="actionPicker.task.path"
      :task="actionPicker.task"
      :catalog="actionPicker.catalog"
      :list-error="actionPicker.listError"
      :truncated="actionPicker.listing?.truncated ?? false"
      :refusal="actionPicker.refusal"
      :busy="actionPicker.busy"
      @run="actionLaunch.choose"
      @trust="actionLaunch.reviewTrust"
      @new="actionLaunch.openEditor(null)"
      @edit="actionLaunch.openEditor"
      @delete="actionLaunch.deleteAction"
      @blank="actionLaunch.blank"
      @cancel="actionLaunch.close()"
      :bots="botControls.state.value"
      @enable-bot="(file) => void botControls.askEnable(file)"
      @disable-bot="botControls.disable"
      @create-bot="() => void botControls.askCreate()"
    />
    <BotCreateDialog
      v-if="botCreateAsk"
      :choices="botCreateAsk.choices"
      :taken="botCreateAsk.taken"
      :busy="botCreateAsk.busy"
      :error="botCreateAsk.error"
      @create="(draft) => void botControls.answerCreate(draft)"
      @cancel="() => void botControls.answerCreate(null)"
    />
    <BotEnableDialog
      v-if="botEnableAsk"
      :key="botEnableAsk.entry.file"
      :entry="botEnableAsk.entry"
      :bot-text="botEnableAsk.botText"
      :action-text="botEnableAsk.actionText"
      :action-label="botEnableAsk.actionLabel"
      :suggested="botEnableAsk.suggested"
      :current="botEnableAsk.current"
      :busy="botEnableAsk.busy"
      :error="botEnableAsk.error"
      @enable="(level) => void botControls.answerEnable(level)"
      @cancel="() => void botControls.answerEnable(null)"
    />
    <ActionTrustDialog
      v-if="trustAsk"
      :key="trustAsk.id"
      :id="trustAsk.id"
      :entries="trustAsk.entries"
      :busy="trustAsk.busy"
      @trust="(id, files) => void actionLaunch.answerTrust(true, id, files)"
      @cancel="(id) => void actionLaunch.answerTrust(false, id)"
    />
    <ActionEditDialog
      v-if="actionEditor"
      :key="actionEditor.action?.id ?? 'new'"
      :action="actionEditor.action"
      :others="actionEditor.others"
      :error="actionEditor.error"
      :refusals="actionEditor.refusals"
      @save="actionLaunch.saveEditor"
      @cancel="closeActionEditor"
    />
    <WorktreeRemoveDialog
      v-if="removal"
      :key="removal.path"
      :cwd="removal.cwd"
      :repo-path="removal.repoPath"
      :path="removal.path"
      @close="archiver.removalClosed"
      @done="thenFocusHome(archiver.removalDone())"
      @open-log="openRemovalLog"
    />
    <WorktreeHookTrustModal
      v-if="hookTrust.pending.value"
      :status="hookTrust.pending.value"
      :error="hookTrust.error.value"
      :busy="hookTrust.busy.value"
      @answer="hookTrust.answer"
    />
    <BaseModal v-if="pendingConfirm" :title="pendingConfirm.title" size="sm" role="alertdialog" @close="settleConfirm(false)">
      <!-- The modal body scrolls, not the message: the tab stop lets a keyboard user read a long path list in place. -->
      <p class="ws-confirm__message" :tabindex="pendingConfirm.message.includes('\n') ? 0 : undefined">{{ pendingConfirm.message }}</p>
      <template #footer>
        <button type="button" class="bm-btn bm-btn--ghost" @click="settleConfirm(false)">{{ pendingConfirm.cancelLabel }}</button>
        <button
          type="button"
          class="bm-btn"
          :class="pendingConfirm.danger ? 'bm-btn--danger' : 'bm-btn--primary'"
          @click="settleConfirm(true)"
        >
          {{ pendingConfirm.confirmLabel }}
        </button>
      </template>
    </BaseModal>
  </div>
</template>

<style scoped>
.ws-body {
  display: grid;
  /* Sidebar, gap (the resizer), centre, tool rail. */
  grid-template-columns: var(--ws-sidebar-width) var(--ws-gap) minmax(0, 1fr) auto;
  /* One row the height of the window: a tall column scrolls inside it rather than stretching it. */
  grid-template-rows: minmax(0, 1fr);
  height: 100vh;
  padding: var(--ws-gap);
  overflow: hidden;
  background: var(--ws-ground);
  color: var(--color-text);
}
.ws-body__sidebar {
  min-height: 0;
  background: transparent;
}
/* Sidebar, gap, centre, gap (pane resizer), Git Tree pane, tool rail. */
.ws-body--tree {
  grid-template-columns: var(--ws-sidebar-width) var(--ws-gap) minmax(0, 1fr) var(--ws-gap) var(--ws-tree-width) auto;
}
.ws-body__rail {
  grid-column: -2;
  grid-row: 1;
  margin-left: var(--ws-gap);
}
.ws-tree-pane {
  min-width: 0;
  min-height: 0;
  background: var(--ws-panel);
  border: 1px solid var(--ws-panel-border);
  border-radius: var(--ws-radius-panel);
  box-shadow: var(--ws-panel-shadow);
  overflow: hidden;
}
/* The gap column is the handle; the tint is a 2 px line centred in it. */
.ws-resizer {
  cursor: col-resize;
  z-index: 1;
  background: transparent;
  transition: background var(--transition-base);
}
.ws-resizer:hover,
.ws-resizer:focus-visible {
  background: linear-gradient(var(--color-accent-soft), var(--color-accent-soft)) center / 2px 100% no-repeat;
}
.ws-centre {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--ws-panel);
  border: 1px solid var(--ws-panel-border);
  border-radius: var(--ws-radius-panel);
  box-shadow: var(--ws-panel-shadow);
  overflow: hidden;
}
/* The terminal keeps at least half the height under a stack of cards. */
.ws-centre__resume {
  flex: none;
  margin: 12px 20px 0;
}
.ws-perms {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 20px 0;
  max-height: 50%;
  overflow-y: auto;
}
/* Go to tab, at the head of a frame card from a tab not on screen. */
.ws-frame-perms__go {
  align-self: flex-start;
}
.ws-error {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  background: var(--ws-danger-bg);
  color: var(--ws-text);
  font-size: var(--font-size-base);
  border-bottom: 1px solid var(--ws-line);
}
.ws-error__text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  /* A long list of paths scrolls inside the line, it does not push the terminal away. */
  max-height: 6em;
  overflow-y: auto;
  /* One path per line in the list the warning writes. */
  white-space: pre-line;
}
.ws-error__text:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: 2px;
}
/* The notices' live region: a column of lines, nothing when empty. */
.ws-notices {
  display: flex;
  flex-direction: column;
  flex: none;
}
/* The informational variant: same line, the accent's soft tint instead of the danger's. */
.ws-notice {
  background: var(--ws-accent-soft);
}
.ws-error__close {
  width: 22px;
  height: 22px;
  border-radius: var(--ws-radius-sm);
}
/* Shared with a WorkspaceEmpty root (no repository): same specificity as .ws-empty, so
   nothing here beyond the identical centring (no gap, padding, flex-direction). */
.ws-centre__empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}
.ws-centre__head {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 20px 24px 16px;
  background: radial-gradient(600px 120px at 10% 0%, var(--ws-halo-header), transparent);
  border-bottom: 1px solid var(--ws-line);
}
.ws-centre__agent {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--ws-radius-sm);
  background: var(--ws-tile);
  box-shadow: var(--ws-tile-shadow);
}
.ws-centre__title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.ws-centre__branch,
.ws-centre__subtitle {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-centre__branch {
  font-family: var(--font-mono);
  font-size: 19px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--ws-text);
}
.ws-centre__subtitle {
  font-size: var(--font-size-sm);
  color: var(--ws-text-muted);
  margin-top: 2px;
}
/* The modes as a path: a track, chevrons between the segments, one filled segment. */
.ws-modes {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  gap: 2px;
  padding: 4px;
  background: var(--ws-track);
  border: none;
  border-radius: 11px;
}
.ws-modes__chev {
  color: var(--ws-chevron);
  font-size: var(--font-size-xs);
  padding: 0 2px;
  user-select: none;
}
.ws-mode {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 14px;
  border-radius: var(--ws-radius-btn);
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
  color: var(--ws-text-muted);
  background: transparent;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.ws-mode:hover { color: var(--ws-text); }
.ws-mode:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}
.ws-mode--current,
.ws-mode--current:hover {
  background: var(--ws-accent-soft);
  color: var(--ws-text);
  font-weight: var(--font-weight-semibold);
}
.ws-mode__count {
  font-size: var(--font-size-xs);
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--ws-waiting-counter-bg);
  color: var(--ws-waiting-counter-text);
}
.ws-mode__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
.ws-centre__blockedpath {
  margin: 0;
  max-width: 100%;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  color: var(--ws-text-muted);
  overflow-wrap: anywhere;
}
.ws-centre__loading {
  color: var(--ws-text-muted);
  font-size: var(--font-size-md);
}
.ws-centre__main {
  flex: 1;
  min-height: 0;
}
.ws-home-slot {
  display: flex;
}
.ws-surfaces {
  display: flex;
  flex-direction: column;
  padding: 4px 20px 20px;
}
.ws-launch {
  display: flex;
  flex-direction: column;
}
.ws-launch__launcher {
  flex: 1;
  min-height: 0;
}
/* Under the launcher, not closing a terminal frame: the panel's own foot, a line above it.
   Two classes: the bar's own scoped rule must not win on load order. */
.ws-launch .ws-launch__bar {
  padding: 10px 16px 10px 24px;
  background: transparent;
  border: 0;
  border-top: 1px solid var(--ws-line);
  border-radius: 0;
}
.ws-confirm__message {
  margin: 0;
  overflow-wrap: anywhere;
  /* One path per line; the modal body scrolls a long list (the panel caps at 85vh). */
  white-space: pre-line;
  color: var(--color-text-muted);
  font-size: var(--font-size-md);
  line-height: 1.5;
}
</style>
