<script setup lang="ts">
/**
 * FilesMode — a task's second mode (v4): what the task changed since it left
 * its target branch (Changes) or the whole tree (All files) on the left, the
 * File Explorer's editor and diff (FileEditorArea) on the right. Mounted once
 * per task, kept alive, so each task keeps its tabs: the tab store is keyed by
 * the task's path.
 *
 * Mount it when its task first shows Files mode (it loads at mount, shown or
 * not), then keep it: hidden, it ignores the watcher and window focus, and
 * reads everything again when shown (`useGatedWatcher`).
 *
 * Small fixes and commits: the commit section under the list (TaskCommitPanel)
 * stages, discards and commits through the classic commit gates. No merge
 * editor, no file history (the conflicted placeholder points to the classic
 * interface). Loaded lazily (`defineAsyncComponent`); nothing in the main
 * chunk imports it.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, toRef, watch } from "vue";
import FileEditorArea from "../components/FileEditorArea.vue";
import FileTreePane from "../components/FileTreePane.vue";
import ChangesList from "./ChangesList.vue";
import TaskCommitPanel from "./TaskCommitPanel.vue";
import { useTaskChanges, useWatchedLoad, statusToEntries } from "./useTaskChanges";
import { useFilesModeWidth, FILES_LEFT_MIN, FILES_LEFT_MAX } from "./useFilesModeWidth";
import { useGatedWatcher } from "./useGatedWatcher";
import { useFileExplorer } from "../composables/useFileExplorer";
import { useLazyRepoTree, WATCH_DEBOUNCE_MS, type TreeWatcher, type FileStatusInfo } from "../composables/useLazyRepoTree";
import { useI18n } from "../composables/useI18n";
import { useLogs } from "../composables/useLogs";
import type { RepoChangeEvent } from "../utils/backend";
import { clipboardWriteText, getGitDiff, getGitStatus, listRepoDir, readFileAtRevision, revealInFileManager } from "../utils/backend";
import { taskFileDiff, type TaskChanges } from "../utils/backend-task-changes";
import type { TaskChangeRef } from "../composables/useFilePreview";
import { tw } from "../utils/workspaceStrings";
import { waitFor } from "../utils/waitFor";
import { focusIsNowhere } from "../utils/focusVisible";
import { changedCount, dirOf, nameOf } from "./filesChrome";

const props = defineProps<{
  /** The task's worktree (or checkout) path: where git and the disk are read from. */
  taskPath: string;
  /** Files mode is the one on screen. While hidden nothing refreshes; on show everything is read again. */
  shown: boolean;
  /** The workspace watcher (it follows the task on screen; it may change or arrive after mount). */
  watcher: TreeWatcher | null;
  /** A live tab of this task has an agent working: a commit asks first. */
  agentWorking?: boolean;
  /** Opened from where the focus was lost: the view takes it, then says so (`focused`). */
  takeFocus?: boolean;
}>();

const emit = defineEmits<{
  /** A dirty tab's close: the host asks before it is lost. */
  "request-close-tab": [tabId: number];
  "open-in-editor": [path: string];
  /** The task's changes, each time a read lands (the sidebar's +/− reuses it). */
  changes: [changes: TaskChanges];
  /** `takeFocus` is settled: the focus was taken, or somebody else has it. */
  focused: [];
}>();

const { t } = useI18n();
const { pushLog } = useLogs();
const explorer = useFileExplorer();
const taskPath = toRef(props, "taskPath");

// ── Data: the task's changes, and git status (the tree's badges and the
// uncommitted side of each tab). Both follow the watcher, gated: a hidden
// Files mode ignores it and reads everything again when shown.
const shown = toRef(props, "shown");
const gatedWatcher = useGatedWatcher(toRef(props, "watcher"), shown);
const { changes, error: changesError, refresh: refreshChanges, byPath } = useTaskChanges(taskPath, gatedWatcher, { active: shown });
watch(changes, (c) => {
  if (c) emit("changes", c);
});
const status = useWatchedLoad(taskPath, gatedWatcher, (p) => getGitStatus(p), { active: shown });
const repoFiles = computed(() => (status.data.value ? statusToEntries(status.data.value) : []));

const treeRoot = ref("");
const tree = useLazyRepoTree({
  repoPath: taskPath,
  root: treeRoot,
  repoFiles,
  listDir: (dir, includeIgnored) => listRepoDir(props.taskPath, dir, includeIgnored),
  watcher: gatedWatcher,
});
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const askConfirm = inject<((o: { title: string; message: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>) | null>("askConfirm", null);
// The shell's dialog holds one question at a time (a new one answers the open one "no").
const askConfirmBusy = inject<(() => boolean) | null>("askConfirmBusy", null);
// A dirty tab the agent rewrote: Save and "Reload" ask here (the shell's dialog).
// `notice` and `reload` are getters, read at render: they follow the language
// and the dictionary arriving.
const diskChange = {
  ask: async (kind: "overwrite" | "reload", path: string) => {
    // Another question is open: do not supersede it. Not asked means "no" (the
    // save does not happen, the notice stays); so does no provider at all.
    if (!askConfirm || askConfirmBusy?.()) return false;
    return !!(await askConfirm({
      title: tw("filesModeDiskTitle"),
      message: kind === "overwrite" ? tw("filesModeOverwriteMsg", path) : tw("filesModeReloadMsg", path),
      confirmLabel: kind === "overwrite" ? tw("filesModeOverwrite") : tw("filesModeReload"),
      danger: true,
    }));
  },
  readFailed: (path: string, err: unknown) => pushLog("error", tw("filesModeReloadFailed", path, errText(err))),
  saveFailed: (path: string, err: unknown) => pushLog("error", tw("filesModeSaveFailed", path, errText(err))),
  get notice() {
    return tw("filesModeDiskNotice");
  },
  get reload() {
    return tw("filesModeReload");
  },
};
const taskName = computed(() => props.taskPath.split(/[\\/]/).filter(Boolean).pop() ?? props.taskPath);

// ── The editor area's inputs.
const editor = ref<InstanceType<typeof FileEditorArea> | null>(null);
const editorLoaders = {
  readFile: (cwd: string, path: string) => readFileAtRevision(cwd, "", path),
  getDiff: getGitDiff,
};
const handoffs = { mergeEditor: false, fileHistory: false };
const statusOf = (path: string): FileStatusInfo | null => tree.statusByPath.value.get(path) ?? null;
const sizeOf = (path: string): number => {
  const row = tree.rows.value.find((r) => r.kind === "file" && r.path === path);
  return row?.kind === "file" ? row.size : 0;
};
/**
 * A file the list has a row for opens on its diff since start, against the
 * commit the rows were diffed against (the merge-base, or HEAD when only the
 * uncommitted changes are listed: that side is then "Since last commit", and
 * renamed and deleted rows still get their diff). No row, or an unborn HEAD:
 * the classic diff.
 */
const taskChanges = {
  of(path: string): TaskChangeRef | null {
    const row = byPath.value.get(path);
    const base = changes.value?.diffBase ?? null;
    if (!row || base === null) return null;
    return { mergeBase: base, oldPath: row.oldPath ?? undefined, deleted: row.status === "D" };
  },
  loadDiff: taskFileDiff,
  sinceStartLabel: () => (changes.value?.uncommittedOnly ? tw("filesModeSideSinceHead") : null),
};
// Until both lists have answered, a tab does not record its first side.
const statusPending = computed(
  () =>
    (status.data.value === null && status.error.value === null) ||
    (changes.value === null && changesError.value === null),
);

// ── Left pane.
const leftView = ref<"changes" | "all">("changes");
/** The Changes segment's count: only once read, not truncated, at least one file. */
const segCount = computed(() => changedCount(changes.value));
/** The commit section's fold, kept here so it survives switching views. */
const commitCollapsed = ref(false);

function refreshAfterCommitAction() {
  void status.refresh();
  void refreshChanges();
}

/**
 * The editor's shortcuts (Cmd+S, Cmd+W, Cmd+1…9) act on its active tab: not
 * from the commit section, where the keys belong to the message being typed.
 */
const commitPanelEl = ref<HTMLElement | null>(null);
function onKeyDown(e: KeyboardEvent) {
  const target = e.target as Node | null;
  if (target && commitPanelEl.value?.contains(target)) return;
  editor.value?.onKeyDown(e);
}
const activePath = ref<string | null>(null);
/** The header row the editor teleports its toolbar into (FileEditorArea `toolbarTarget`). */
const headEl = ref<HTMLElement | null>(null);
const { width, startDrag, onKeydown: onResizeKey } = useFilesModeWidth();

function onActivePath(path: string | null) {
  activePath.value = path;
  if (path) tree.selected.value = path;
}

async function onActivate(path: string, pinned: boolean) {
  tree.selected.value = path;
  await editor.value?.openPath(path, pinned);
}

async function onCopyPath(path: string) {
  // The copy says whether it worked (false), and may still throw.
  let reason = "";
  try {
    if (await clipboardWriteText(path)) return;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  pushLog("error", t("filesView.copyPathFailed", path, reason));
}
async function onReveal(path: string) {
  try {
    await revealInFileManager(props.taskPath, path);
  } catch (err) {
    pushLog("error", t("filesView.revealFailed", path, err instanceof Error ? err.message : String(err)));
  }
}

// ── An agent writes files: the clean tabs it wrote are re-read (a dirty
// buffer is never touched); a truncated batch, or coming back on screen (the
// gated watcher's catch-up event), re-reads them all.
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
/** Paths to re-read at the next flush; null: every tab. */
let reloadPaths: Set<string> | null = new Set();
function scheduleReload(ev: RepoChangeEvent) {
  if (ev.truncated) reloadPaths = null;
  else if (reloadPaths) for (const p of ev.paths) reloadPaths.add(p);
  if (reloadTimer !== null) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    const paths = reloadPaths;
    reloadPaths = new Set();
    void editor.value?.reloadCleanTabs(paths);
  }, WATCH_DEBOUNCE_MS);
}
const offReload = gatedWatcher.on(["worktree"], scheduleReload);
// Hidden: a reload scheduled just before does not run (the catch-up on show
// re-reads every tab).
// Also: hidden with the keyboard focus inside (the editor's contenteditable),
// it gives the focus up, as TerminalSurface does, so no keystroke reaches a
// hidden file (WebKit does not reliably blur a `display: none` subtree) and a
// terminal shown next may take the focus. A default (pre) watcher: it runs in
// the flush that hides us, before the terminal's own focus-on-show `nextTick`.
const rootRef = ref<HTMLElement | null>(null);
watch(shown, (now) => {
  if (now) return;
  const el = document.activeElement as HTMLElement | null;
  if (el && rootRef.value?.contains(el)) el.blur();
  if (reloadTimer === null) return;
  clearTimeout(reloadTimer);
  reloadTimer = null;
  reloadPaths = new Set();
});
// Opened from the home, whose focused line is gone: the view's first control,
// the Changes / All files switch. Never taken from an element.
function takeFocus() {
  if (!props.takeFocus || !props.shown || !rootRef.value) return;
  if (focusIsNowhere()) rootRef.value.querySelector<HTMLElement>('.fm__seg-btn[aria-checked="true"]')?.focus();
  emit("focused");
}
onMounted(takeFocus);
watch([() => props.takeFocus, shown], takeFocus, { flush: "post" });
onBeforeUnmount(() => {
  // Mounted once per listed task and unmounted only when it leaves the list
  // (or the shell goes): its tabs go with it, a task later at the same path starts empty.
  explorer.disposeRepo(props.taskPath);
  offReload();
  if (reloadTimer !== null) clearTimeout(reloadTimer);
});

defineExpose({
  /** Open a changed file as the Changes row does (pinned tab, selected); waits for the editor to mount. */
  async openChange(path: string): Promise<void> {
    leftView.value = "changes";
    await waitFor(() => editor.value, 2000);
    await onActivate(path, true);
  },
  /** Close the active file tab; false when there is none (the caller then does nothing). */
  closeActiveTab(): boolean {
    if (explorer.tabsFor(props.taskPath).length === 0) return false;
    editor.value?.closeActiveTab();
    return true;
  },
  /** A new watch is up: read the changes, status, tree and clean tabs again (nothing while hidden). */
  catchUp(): void {
    gatedWatcher.catchUp();
  },
  /** Close a tab whatever its state: the host asked the user first (`request-close-tab`). No-op when it is gone. */
  forceCloseTab(tabId: number): void {
    explorer.closeTab(props.taskPath, tabId);
  },
  /** A tab's repository-relative path, for the host's question (two tabs can share a file name); "" for a tab that is gone (the host then asks nothing). */
  tabPath(tabId: number): string {
    return explorer.tabsFor(props.taskPath).find((x) => x.id === tabId)?.path ?? "";
  },
  /** Tabs with unsaved edits. */
  dirtyCount(): number {
    return explorer.tabsFor(props.taskPath).filter((tab) => explorer.isDirty(tab)).length;
  },
});
</script>

<template>
  <div ref="rootRef" v-show="shown" class="fm" :data-scope="taskPath" @keydown="onKeyDown">
    <div class="fm__left" :style="{ width: `${width}px` }">
      <div class="fm__seg" role="radiogroup" :aria-label="tw('filesModeViewLabel')">
        <button
          type="button"
          role="radio"
          class="fm__seg-btn"
          :aria-checked="leftView === 'changes'"
          @click="leftView = 'changes'"
        >{{ tw("filesModeChanges") }}<span v-if="segCount !== null" class="fm__seg-count" aria-hidden="true">{{ segCount }}</span></button>
        <button
          type="button"
          role="radio"
          class="fm__seg-btn"
          :aria-checked="leftView === 'all'"
          @click="leftView = 'all'"
        >{{ tw("filesModeAllFiles") }}</button>
      </div>
      <!-- v-show: the list keeps its scroll and cursor across All files and back. -->
      <ChangesList
        v-show="leftView === 'changes'"
        :changes="changes"
        :selected="activePath"
        :error="changesError"
        @activate="onActivate"
        @retry="refreshChanges"
      />
      <div v-if="leftView === 'all'" class="fm__tree">
        <div v-if="treeRoot" class="fm__scope" role="group" :aria-label="t('scope.picker')">
          <span class="fm__scope-path" :title="treeRoot">{{ t('scope.active', treeRoot) }}</span>
          <button type="button" class="btn ws-btn--link ws-btn--sm" @click="treeRoot = ''">{{ t('scope.wholeRepo') }}</button>
        </div>
        <!-- Rows are measured: the pane is not mounted while Files mode is hidden. -->
        <FileTreePane
          v-if="shown"
          class="fm__tree-pane"
          :rows="tree.rows.value"
          :selected-path="tree.selected.value"
          :show-ignored="tree.showIgnored.value"
          :label="treeRoot || taskName"
          @select="(p: string) => { tree.selected.value = p; }"
          @activate="onActivate"
          @toggle="(p: string) => void tree.toggle(p)"
          @expand="(p: string) => void tree.expand(p)"
          @collapse="(p: string) => tree.collapse(p)"
          @retry="(d: string) => void tree.retry(d)"
          @update:show-ignored="(v: boolean) => { tree.showIgnored.value = v; }"
          @scope-here="(p: string) => { treeRoot = p; }"
          @copy-path="onCopyPath"
          @reveal="onReveal"
          @open-in-editor="(p: string) => emit('open-in-editor', p)"
        />
      </div>
      <div v-if="status.data.value" ref="commitPanelEl" class="fm__commit" :class="{ 'fm__commit--open': !commitCollapsed }">
        <TaskCommitPanel
          v-model:collapsed="commitCollapsed"
          :task-path="taskPath"
          :entries="repoFiles"
          :agent-working="agentWorking ?? false"
          @refresh="refreshAfterCommitAction"
          @open-file="(p: string) => void onActivate(p, true)"
        />
      </div>
    </div>
    <div
      class="fm__resize"
      role="separator"
      aria-orientation="vertical"
      tabindex="0"
      :aria-label="tw('filesModeResize')"
      :aria-valuenow="width"
      :aria-valuemin="FILES_LEFT_MIN"
      :aria-valuemax="FILES_LEFT_MAX"
      @pointerdown="startDrag"
      @keydown="onResizeKey"
    />
    <div class="fm__right">
      <div ref="headEl" class="fm__head">
        <span v-if="activePath" class="fm__path" :title="activePath"
          ><span v-if="dirOf(activePath)" class="fm__path-dir">{{ dirOf(activePath) }}/</span
          ><span class="fm__path-name">{{ nameOf(activePath) }}</span></span>
        <!-- FileEditorArea teleports its toolbar here (display: contents) -->
      </div>
      <FileEditorArea
        ref="editor"
        class="fm__area"
        :toolbar-target="headEl"
        hide-idle-actions
        :store-key="taskPath"
        :cwd="taskPath"
        :status-of="statusOf"
        :size-of="sizeOf"
        :status-pending="statusPending"
        :task-changes="taskChanges"
        :loaders="editorLoaders"
        :watcher="gatedWatcher"
        :handoffs="handoffs"
        :disk-change="diskChange"
        :empty-hint="leftView === 'changes' && changes?.files.length ? tw('filesModeEmptyChanges') : undefined"
        @request-close-tab="(id: number) => emit('request-close-tab', id)"
        @open-in-editor="(p: string) => emit('open-in-editor', p)"
        @active-path="onActivePath"
      >
        <template #conflicted>
          <span class="fm__hint">{{ tw("filesModeResolveInClassic") }}</span>
        </template>
      </FileEditorArea>
    </div>
  </div>
</template>

<style scoped>
.fm { display: flex; flex: 1; min-height: 0; min-width: 0; height: 100%; padding: 4px 20px 20px; background: transparent; }
.fm__left {
  display: flex; flex-direction: column; min-height: 0; flex-shrink: 0;
  background: var(--ws-inset);
  border: 1px solid var(--ws-inset-border); border-right-color: var(--ws-line);
  border-radius: var(--ws-radius-frame) 0 0 var(--ws-radius-frame);
  overflow: hidden;
}
.fm__right {
  flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column;
  background: var(--ws-inset);
  border: 1px solid var(--ws-inset-border); border-left: none;
  border-radius: 0 var(--ws-radius-frame) var(--ws-radius-frame) 0;
  overflow: hidden;
}
.fm__head {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex: none; flex-wrap: wrap;
  min-height: 44px; padding: 8px 14px; border-bottom: 1px solid var(--ws-inset-border);
}
/*
 * The path keeps a floor: with no room beside it, the toolbar wraps onto the
 * next line (`.fm__head` wraps) rather than squeezing the name. The folder
 * gives way first; the name ellipsizes only past the whole width.
 */
.fm__path {
  display: flex; flex: 1 1 160px; min-width: 120px; overflow: hidden; white-space: nowrap;
  font-family: var(--font-mono); font-size: var(--font-size-sm); color: var(--ws-text);
}
.fm__path-dir { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--ws-text-muted); }
.fm__path-name { flex-shrink: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.fm__seg {
  display: inline-flex; gap: 2px; margin: 12px 12px 8px; padding: 3px; align-self: flex-start;
  background: var(--ws-track); border: none; border-radius: 9px; overflow: visible;
}
.fm__seg-btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; white-space: nowrap;
  border: none; border-radius: var(--ws-radius-sm);
  font-size: var(--font-size-sm); color: var(--ws-text-muted); background: transparent;
}
.fm__seg-btn[aria-checked="true"] { background: var(--ws-seg-on-bg); color: var(--ws-text); box-shadow: var(--ws-seg-on-shadow); }
.fm__seg-count {
  font-size: var(--font-size-xs); font-weight: 700; padding: 1px 6px; border-radius: 5px;
  background: var(--ws-seg-count-bg); color: var(--ws-text-secondary);
}
.fm__seg-btn[aria-checked="true"] .fm__seg-count { color: var(--ws-text); }
.fm__commit { display: flex; flex-direction: column; min-height: 0; border-top: 1px solid var(--ws-inset-border); }
/* Open, it is as tall as its content up to 60 % of the column: nothing to commit leaves no empty half. */
.fm__commit--open { flex: 0 1 auto; max-height: 60%; }
.fm__commit > * { flex: 1; min-height: 0; }
.fm__tree { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.fm__tree-pane { flex: 1; min-height: 0; border-right: 0; }
.fm__scope { display: flex; align-items: center; gap: 8px; padding: 4px 10px; font-size: 12px; }
.fm__scope-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); }
.fm__resize { width: 5px; margin-left: -3px; cursor: col-resize; flex-shrink: 0; z-index: 1; }
.fm__resize:hover { background: var(--ws-accent-soft); }
/* The keyboard mark is solid: the soft tint is about 1.1:1 on the inset, the accent 3:1 or more. */
.fm__resize:focus-visible { background: var(--ws-accent); outline: none; }
.fm__area { flex: 1; min-height: 0; min-width: 0; }
.fm__hint { color: var(--color-text-muted); font-size: 12px; }
</style>
