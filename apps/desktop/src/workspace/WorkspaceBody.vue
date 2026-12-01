<script setup lang="ts">
/**
 * The workspace shell (GitWand 4 preview): the task sidebar on the left, the
 * selected task's Session mode in the centre, and the dialogs around them.
 * Mounted by `WorkspaceShell.vue`, which only guards its start.
 */
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, provide, ref, watch } from "vue";
import BaseModal from "../components/BaseModal.vue";
import TerminalSurface from "../components/terminal/TerminalSurface.vue";
import { useI18n } from "../composables/useI18n";
import { useRepoTabs } from "../composables/useRepoTabs";
import { useRepoWatcher } from "../composables/useRepoWatcher";
import { refreshSettings, useSettings } from "../composables/useSettings";
import { dispatchTerminalShortcut, useTerminalSessions, type TerminalTabType } from "../composables/useTerminalSessions";
import { openSession } from "../composables/terminalOutput";
import { isTauri, pickFolder, registerBrowserFolderPicker, setGitConfig } from "../utils/backend";
import { switchInterface } from "../utils/interfaceSwitchAction";
import { tw } from "../utils/workspaceStrings";
import TaskLauncher from "./TaskLauncher.vue";
import TaskSidebar from "./TaskSidebar.vue";
import { taskLabel } from "./taskLabel";
import { summarizeSessions, type SessionSummary } from "./taskSummary";
import { useConfirmDialog } from "./useConfirmDialog";
import { SIDEBAR_MAX, SIDEBAR_MIN, useSidebarWidth } from "./useSidebarWidth";
import { useTasks } from "./useTasks";
import { adjacentTask, useWorkspaceKeymap } from "./useWorkspaceKeymap";

const emit = defineEmits<{ ready: [] }>();

const SettingsPanel = defineAsyncComponent(() => import("../components/SettingsPanel.vue"));
const FolderPicker = defineAsyncComponent(() => import("../components/FolderPicker.vue"));

const { t } = useI18n();
const { settings } = useSettings();
const sessions = useTerminalSessions();
const repoTabs = useRepoTabs();
const tasks = useTasks();
const { width: sidebarWidth, startDrag, onKeydown: onResizerKeydown } = useSidebarWidth();

// ─── Confirmation (also what Settings → Hooks asks through) ──────────
const { pending: pendingConfirm, confirm, settle: settleConfirm } = useConfirmDialog();
provide("askConfirm", confirm);

function sessionsWarning(n: number): string {
  return n === 1 ? tw("preview.sessionsWarningOne") : tw("preview.sessionsWarningOther", n);
}

// ─── Tasks, sessions and what the sidebar shows ──────────────────────
const groups = tasks.groups;
const selected = tasks.selected;
const selectedPath = computed(() => selected.value?.path ?? null);
const noRepo = computed(() => repoTabs.tabs.value.length === 0);

/** Every task path once, in sidebar order: a worktree listed under two repositories is one scope. */
const taskPaths = computed(() => [...new Set(groups.value.flatMap((g) => g.tasks.map((t) => t.path)))]);
const summaries = computed<Record<string, SessionSummary>>(() =>
  Object.fromEntries(taskPaths.value.map((p) => [p, summarizeSessions(sessions.tabsFor(p))])),
);
/** One surface per task that has tabs; it stays mounted (hidden) while another task is selected. */
const surfacePaths = computed(() => taskPaths.value.filter((p) => sessions.tabsFor(p).length > 0));
const selectedHasTabs = computed(() => selectedPath.value !== null && sessions.tabsFor(selectedPath.value).length > 0);

// ─── Errors: one dismissible line at the top of the centre ───────────
const errorLine = ref<string | null>(null);
const AGENT_NAMES: Partial<Record<TerminalTabType, () => string>> = {
  claude: () => t("terminal.menuClaude"),
  codex: () => t("terminal.menuCodex"),
  opencode: () => t("terminal.menuOpenCode"),
  antigravity: () => t("terminal.menuAntigravity"),
};

/** As the classic `reportAgentLaunchError`: a missing agent CLI gets a clear sentence. */
function reportLaunchError(type: TerminalTabType, err: unknown) {
  console.error("Launch failed:", err);
  const name = AGENT_NAMES[type];
  errorLine.value = name
    ? t("terminal.agentOpenFailed", name())
    : (err as { message?: string })?.message ?? String(err);
}

/** Opens a session in the selected task's worktree (launcher, Cmd+T). */
async function launch(type?: TerminalTabType) {
  const task = selected.value;
  if (!task) return;
  try {
    await openSession(task.path, task.path, type);
  } catch (err) {
    reportLaunchError(type ?? "shell", err);
  }
}

// ─── Selection: what is on screen, what is watched ───────────────────
const repoWatcher = useRepoWatcher();
const offWatcher = repoWatcher.on(["refs", "worktree"], () => {
  const task = selected.value;
  if (task) void tasks.refresh(task.repoPath);
});

watch(
  [selectedPath, () => selected.value?.repoPath ?? null, () => settings.value.liveRepoWatcher],
  ([path, repoPath, live], old) => {
    sessions.setShownScope(path);
    if (path !== null && path !== old?.[0]) {
      const active = sessions.activeTabId(path);
      if (active !== null) sessions.markRead(path, active);
    }
    // The classic setting that turns the live watcher off applies here too.
    repoWatcher.setFolderPath(live ? repoPath : null);
  },
  { immediate: true },
);

// Output in a task's terminal may have changed its worktree list (a branch
// switch, a worktree added): refresh the repositories that list it.
sessions.setMutationHandler((scope) => {
  for (const g of groups.value) {
    if (g.tasks.some((t) => t.path === scope)) void tasks.refresh(g.repoPath);
  }
});

const onWindowFocus = () => void tasks.refreshAll();

useWorkspaceKeymap({
  task(dir) {
    const path = adjacentTask(groups.value, selectedPath.value, dir);
    if (path !== null) tasks.select(path);
  },
  terminal(action) {
    dispatchTerminalShortcut(action, selectedPath.value, () => void launch());
  },
});

onMounted(() => {
  window.addEventListener("focus", onWindowFocus);
  void tasks.refreshAll();
  emit("ready");
});

onBeforeUnmount(() => {
  window.removeEventListener("focus", onWindowFocus);
  offWatcher();
  repoWatcher.setFolderPath(null);
  sessions.setMutationHandler(() => {});
  sessions.setShownScope(undefined);
  settleConfirm(false);
});

// ─── Repositories ────────────────────────────────────────────────────
const showFolderPicker = ref(false);
let folderPickerResolve: ((path: string | null) => void) | null = null;

if (!isTauri()) {
  registerBrowserFolderPicker(
    () =>
      new Promise<string | null>((resolve) => {
        folderPickerResolve?.(null);
        folderPickerResolve = resolve;
        showFolderPicker.value = true;
      }),
  );
}

function onFolderPicked(path: string | null) {
  showFolderPicker.value = false;
  folderPickerResolve?.(path);
  folderPickerResolve = null;
}

async function openRepo() {
  let path: string | null;
  try {
    path = await pickFolder();
  } catch (err) {
    errorLine.value = (err as { message?: string })?.message ?? String(err);
    return;
  }
  if (!path) return;
  const tab = repoTabs.openTab(path);
  // This repository only: `refreshAll` would wait on every other listing too.
  await tasks.refresh(tab.path);
  const group = groups.value.find((g) => g.repoPath === tab.path);
  const main = group?.tasks.find((t) => t.isMain) ?? group?.tasks[0];
  if (main) tasks.select(main.path);
}

async function closeRepo(repoPath: string) {
  const group = groups.value.find((g) => g.repoPath === repoPath);
  // Sessions of a worktree another open repository also lists are kept (useTasks).
  const elsewhere = new Set(
    groups.value.filter((g) => g.repoPath !== repoPath).flatMap((g) => g.tasks.map((t) => t.path)),
  );
  const live = (group?.tasks ?? [])
    .filter((t) => !elsewhere.has(t.path))
    .reduce((n, t) => n + summarizeSessions(sessions.tabsFor(t.path)).live, 0);
  if (live > 0) {
    const ok = await confirm({
      title: tw("closeRepoConfirm", group?.name ?? repoPath),
      message: sessionsWarning(live),
      confirmLabel: tw("closeRepo"),
      danger: true,
    });
    if (!ok) return;
  }
  const tab = repoTabs.tabs.value.find((t) => t.path === repoPath);
  if (tab) repoTabs.closeTab(tab.id);
}

/** Creating a task comes with the next step of the slice. */
function onNewTask(_repoPath: string) {}

// ─── Settings, back to classic ───────────────────────────────────────
const showSettings = ref(false);
const NO_LOG: never[] = [];

async function onSettingsClose() {
  showSettings.value = false;
  refreshSettings();
  try {
    // A git path changed in Settings applies now, as in the classic interface.
    await setGitConfig(settings.value.gitPath);
  } catch {
    // Non-fatal: falls back to the system "git".
  }
}

async function backToClassic() {
  const live = sessions.liveCount();
  if (live > 0) {
    const ok = await confirm({
      title: tw("backToClassicConfirm"),
      message: sessionsWarning(live),
      confirmLabel: tw("preview.reload"),
      danger: true,
    });
    if (!ok) return;
  }
  await switchInterface(false);
}
</script>

<template>
  <div class="ws-body" :style="{ '--ws-sidebar-width': `${sidebarWidth}px` }">
    <TaskSidebar
      class="ws-body__sidebar"
      :groups="groups"
      :selected="selectedPath"
      :summaries="summaries"
      @select="tasks.select"
      @new-task="onNewTask"
      @close-repo="closeRepo"
      @open-repo="openRepo"
      @settings="showSettings = true"
      @classic="backToClassic"
    />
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

    <main class="ws-centre">
      <div v-if="errorLine" class="ws-error" role="alert">
        <span class="ws-error__text">{{ errorLine }}</span>
        <button type="button" class="btn btn--icon ws-error__close" v-tooltip="t('common.close')" @click="errorLine = null">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <div v-if="noRepo" class="ws-centre__empty">
        <button type="button" class="btn btn--primary" @click="openRepo">{{ tw("openRepo") }}</button>
      </div>
      <template v-else>
        <header v-if="selected" class="ws-centre__head">
          <span class="ws-centre__branch">{{ taskLabel(selected) }}</span>
          <div class="ws-modes" role="tablist" :aria-label="tw('modes')">
            <button type="button" role="tab" aria-selected="true" class="btn btn--secondary btn--sm">
              {{ tw("modeSession") }}
            </button>
          </div>
        </header>
        <TaskLauncher v-if="selected && !selectedHasTabs" class="ws-centre__main" :task="selected" @launch="launch" />
        <div v-show="selectedHasTabs" class="ws-centre__main ws-surfaces">
          <TerminalSurface
            v-for="path in surfacePaths"
            v-show="path === selectedPath"
            :key="path"
            class="ws-surface"
            :data-scope="path"
            :scope="path"
            :cwd="path"
            :shown="path === selectedPath"
            @launch-error="reportLaunchError"
          />
        </div>
      </template>
    </main>

    <FolderPicker v-if="showFolderPicker" @select="onFolderPicked" @cancel="onFolderPicked(null)" />
    <SettingsPanel v-if="showSettings" :error-log="NO_LOG" :cwd="selected?.repoPath" @close="onSettingsClose" />
    <BaseModal v-if="pendingConfirm" :title="pendingConfirm.title" size="sm" role="alertdialog" @close="settleConfirm(false)">
      <p class="ws-confirm__message">{{ pendingConfirm.message }}</p>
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
  grid-template-columns: var(--ws-sidebar-width) 4px minmax(0, 1fr);
  height: 100vh;
  overflow: hidden;
  background: var(--color-bg);
  color: var(--color-text);
}
.ws-body__sidebar {
  border-right: 1px solid var(--color-border);
}
.ws-resizer {
  cursor: col-resize;
  margin-left: -2px;
  width: 6px;
  z-index: 1;
  background: transparent;
  transition: background var(--transition-base);
}
.ws-resizer:hover,
.ws-resizer:focus-visible {
  background: var(--color-accent-soft);
}
.ws-centre {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.ws-error {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  background: var(--color-danger-soft);
  color: var(--color-text);
  font-size: var(--font-size-base);
  border-bottom: 1px solid var(--color-border);
}
.ws-error__text {
  flex: 1;
  min-width: 0;
}
.ws-error__close {
  width: 22px;
  height: 22px;
  border-radius: var(--radius-sm);
}
.ws-centre__empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}
.ws-centre__head {
  display: flex;
  align-items: center;
  gap: var(--space-5);
  padding: var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--color-border);
}
.ws-centre__branch {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
}
.ws-modes {
  display: flex;
  gap: var(--space-2);
}
.ws-centre__main {
  flex: 1;
  min-height: 0;
}
.ws-surfaces {
  display: flex;
  flex-direction: column;
}
.ws-surface {
  flex: 1;
  min-height: 0;
}
.ws-confirm__message {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-size-md);
  line-height: 1.5;
}
</style>
