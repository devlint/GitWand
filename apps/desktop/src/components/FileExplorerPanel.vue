<script setup lang="ts">
import { computed, ref, toRef, watch, onActivated, onMounted, nextTick } from "vue";
import FileTreePane from "./FileTreePane.vue";
import FileEditorArea from "./FileEditorArea.vue";
import { useLazyRepoTree, type TreeWatcher } from "../composables/useLazyRepoTree";
import { useTreeScopeRoot } from "../composables/useTreeScopeRoot";
import { useSettings } from "../composables/useSettings";
import { useI18n } from "../composables/useI18n";
import { useLogs } from "../composables/useLogs";
import { useDraggableResizable } from "../composables/useDraggableResizable";
import type { RepoFileEntry } from "../composables/useGitRepo";
import { clipboardWriteText, getGitDiff, listRepoDir, readFileAtRevision, revealInFileManager } from "../utils/backend";

const props = defineProps<{
  repoPath: string;
  changedFiles: RepoFileEntry[];
  /** v3.11.2 — live refresh; optional so existing mounts keep working. */
  watcher?: TreeWatcher | null;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "request-close-tab", tabId: number): void;
  /** v3.11.2 — context menu "Open in editor": App opens the configured external editor. */
  (e: "open-in-editor", path: string): void;
  /** v3.11.2 — the conflicted banner: App opens the merge editor in the Changes view. */
  (e: "open-merge-editor", path: string): void;
  /** v3.11.2 — DiffViewer's history button: App opens the file history in the Changes view. */
  (e: "open-file-history", path: string): void;
}>();

const { t } = useI18n();
const { pushLog } = useLogs();
const { settings, saveSettings } = useSettings();

const repoPathRef = toRef(props, "repoPath");
const changedFilesRef = toRef(props, "changedFiles");
// Lazy, live tree (v3.11.2), rooted at the workspace scope when one is
// active. The panel lives in a KeepAlive and is not remounted on a repo
// switch: the tree and the scope check both follow `repoPath` instead.
const scope = useTreeScopeRoot(repoPathRef);
const treePane = ref<InstanceType<typeof FileTreePane> | null>(null);

/** "Whole repo" removes its own button, so focus would fall to the body. */
async function onWholeRepo(): Promise<void> {
  await scope.wholeRepo();
  await nextTick();
  treePane.value?.focus();
}
const tree = useLazyRepoTree({
  repoPath: repoPathRef,
  root: scope.root,
  repoFiles: changedFilesRef,
  listDir: (dir, includeIgnored) => listRepoDir(props.repoPath, dir, includeIgnored),
  watcher: props.watcher ?? null,
  onRootError: () => void scope.onRootError(),
});
const repoName = computed(() => props.repoPath.split(/[\\/]/).filter(Boolean).pop() ?? props.repoPath);

// The editor (tabs, toolbar, CodeMirror, blame, diff) is FileEditorArea; what
// stays here is the window, the header frame and the tree.
const editor = ref<InstanceType<typeof FileEditorArea> | null>(null);
// The toolbar renders in this header's actions: the area teleports it there.
const actionsHost = ref<HTMLElement | null>(null);
const editorLoaders = {
  readFile: (cwd: string, path: string) => readFileAtRevision(cwd, "", path),
  getDiff: getGitDiff,
};
// Right after a repo switch `changedFiles` still holds the previous repo's
// status until the new one loads: deciding a tab's first side then would
// record "file" for a file changed only in the new repo (see FileEditorArea).
const statusPending = ref(false);
watch(repoPathRef, () => {
  statusPending.value = true;
});
watch(changedFilesRef, () => {
  statusPending.value = false;
});
const statusOf = (path: string) => tree.statusByPath.value.get(path) ?? null;
const sizeOf = (path: string): number => {
  const row = tree.rows.value.find((r) => r.kind === "file" && r.path === path);
  return row?.kind === "file" ? row.size : 0;
};

const mode = computed(() => settings.value.filesMode);
const fullscreen = computed(() => mode.value === "fullscreen");
const bottom = computed(() => mode.value === "bottom");

// The inline header button toggles fullscreen on/off, restoring the layout
// that was active before fullscreen (floating or bottom) on the way out —
// mirrors TerminalPanel.vue's toggleFullscreen exactly.
function toggleFullscreen() {
  if (fullscreen.value) {
    settings.value.filesMode = settings.value.filesPrevMode;
  } else {
    settings.value.filesPrevMode = mode.value as "floating" | "bottom";
    settings.value.filesMode = "fullscreen";
  }
  saveSettings(settings.value);
}

// ── Floating position/size, persisted — via the shared useDraggableResizable
// composable (also used by TerminalPanel.vue). Defaults: docked to the left
// edge, directly under the header (app-body already excludes the header, so
// top:0 lands there for free), full height of the container measured on
// mount (0 is a "not yet set" sentinel — see the onMounted block below).
const feRef = ref<HTMLElement | null>(null);

const {
  height, left, width, top,
  isDragging, isResizingX, isResizingL, isResizingBottom, resizingCorner,
  onDragStart, onMoveStart, onResizeXStart, onResizeLeftStart, onResizeBottomStart, onResizeCornerStart,
} = useDraggableResizable({
  panelRef: feRef,
  keyPrefix: "gitwand-explorer",
  initialHeight: Number(localStorage.getItem("gitwand-explorer-height")) || 0,
  initialLeft: Number(localStorage.getItem("gitwand-explorer-left")) || 0,
  initialWidth: Number(localStorage.getItem("gitwand-explorer-width")) || 0,
  initialTop: Number(localStorage.getItem("gitwand-explorer-top")) || 0,
  canMove: () => !bottom.value,
});

/** Mounted while its container is hidden or off the page, it measures nothing: again once it is shown. */
function defaultSize() {
  const parent = feRef.value?.parentElement;
  if (!width.value) width.value = Math.round((parent?.offsetWidth ?? 0) * 0.5);
  if (!height.value) height.value = parent?.offsetHeight ?? 0;
}
onMounted(defaultSize);
onActivated(defaultSize);

const panelStyle = computed(() => {
  if (fullscreen.value || bottom.value) return {};
  return {
    left: `${left.value}px`,
    top: `${top.value}px`,
    width: width.value ? `${width.value}px` : "50%",
    height: height.value ? `${height.value}px` : "100%",
  };
});

/** A click or Enter opens the preview tab; a double click pins it (FileTreePane's `activate`). */
async function onActivate(path: string, pinned: boolean) {
  tree.selected.value = path;
  await editor.value?.openPath(path, pinned);
}

async function onCopyPath(path: string): Promise<void> {
  // The copy says whether it worked (false), and may still throw.
  let reason = "";
  try {
    if (await clipboardWriteText(path)) return;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  pushLog("error", t("filesView.copyPathFailed", path, reason));
}

async function onReveal(path: string): Promise<void> {
  try {
    await revealInFileManager(props.repoPath, path);
  } catch (err) {
    pushLog("error", t("filesView.revealFailed", path, err instanceof Error ? err.message : String(err)));
  }
}

// The tree's highlight follows the active tab, however it became active.
function onActivePath(path: string | null) {
  if (path) tree.selected.value = path;
}

</script>

<template>
  <div
    ref="feRef"
    class="fe"
    :class="{ 'fe--full': fullscreen, 'fe--bottom': bottom, 'fe--floating': !fullscreen && !bottom }"
    :style="panelStyle"
    tabindex="0"
    @keydown="(e: KeyboardEvent) => editor?.onKeyDown(e)"
  >
    <div v-if="!fullscreen" class="fe__drag" :class="{ 'fe__drag--active': isDragging }" @mousedown="onDragStart" />
    <div class="fe__header" @mousedown="onMoveStart">
      <span class="fe__title">{{ t("files.headerLabel") }}</span>
      <span class="fe__header-divider" aria-hidden="true" />
      <div ref="actionsHost" class="fe__header-actions" />
      <div class="fe__header-spacer" />
      <button
        class="fe__full"
        :title="fullscreen ? t('files.exitFullscreen') : t('files.fullscreen')"
        :aria-label="fullscreen ? t('files.exitFullscreen') : t('files.fullscreen')"
        @click="toggleFullscreen"
      >
        <svg v-if="!fullscreen" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/>
          <line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>
        </svg>
        <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/>
          <line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>
        </svg>
      </button>
      <button class="fe__close" :title="t('common.close')" @click="emit('close')">✕</button>
    </div>

    <div class="fe__body">
      <div class="fe__tree-col">
        <div v-if="scope.root.value" class="fe__scope" role="group" :aria-label="t('scope.picker')">
          <span class="fe__scope-path mono" :title="scope.root.value">{{ t('scope.active', scope.root.value) }}</span>
          <button type="button" class="fe__action-btn" @click="onWholeRepo">{{ t('scope.wholeRepo') }}</button>
        </div>
        <p v-if="scope.goneScope.value" class="fe__scope-notice" role="status">
          {{ t('filesView.scopeGone', scope.goneScope.value) }}
        </p>
        <FileTreePane
          ref="treePane"
          class="fe__tree"
          :rows="tree.rows.value"
          :selected-path="tree.selected.value"
          :show-ignored="tree.showIgnored.value"
          :label="scope.root.value || repoName"
          @select="(p: string) => { tree.selected.value = p; }"
          @activate="onActivate"
          @toggle="(p: string) => void tree.toggle(p)"
          @expand="(p: string) => void tree.expand(p)"
          @collapse="(p: string) => tree.collapse(p)"
          @retry="(d: string) => void tree.retry(d)"
          @update:show-ignored="(v: boolean) => { tree.showIgnored.value = v; }"
          @scope-here="(p: string) => void scope.scopeHere(p)"
          @copy-path="onCopyPath"
          @reveal="onReveal"
          @open-in-editor="(p: string) => emit('open-in-editor', p)"
        />
      </div>

      <FileEditorArea
        ref="editor"
        :store-key="repoPath"
        :cwd="repoPath"
        :status-of="statusOf"
        :size-of="sizeOf"
        :status-pending="statusPending"
        :loaders="editorLoaders"
        :watcher="watcher ?? null"
        :toolbar-target="actionsHost"
        @request-close-tab="(id: number) => emit('request-close-tab', id)"
        @open-in-editor="(p: string) => emit('open-in-editor', p)"
        @open-merge-editor="(p: string) => emit('open-merge-editor', p)"
        @open-file-history="(p: string) => emit('open-file-history', p)"
        @active-path="onActivePath"
      />
    </div>

    <template v-if="!fullscreen && !bottom">
      <div class="fe__resize-x fe__resize-x--left" :class="{ 'fe__resize-x--active': isResizingL }" @mousedown="onResizeLeftStart" />
      <div class="fe__resize-x" :class="{ 'fe__resize-x--active': isResizingX }" @mousedown="onResizeXStart" />
      <div class="fe__resize-y fe__resize-y--bottom" :class="{ 'fe__resize-y--active': isResizingBottom }" @mousedown="onResizeBottomStart" />
      <div class="fe__corner fe__corner--tl" :class="{ 'fe__corner--active': resizingCorner === 'tl' }" @mousedown="onResizeCornerStart('tl', $event)" />
      <div class="fe__corner fe__corner--tr" :class="{ 'fe__corner--active': resizingCorner === 'tr' }" @mousedown="onResizeCornerStart('tr', $event)" />
      <div class="fe__corner fe__corner--bl" :class="{ 'fe__corner--active': resizingCorner === 'bl' }" @mousedown="onResizeCornerStart('bl', $event)" />
      <div class="fe__corner fe__corner--br" :class="{ 'fe__corner--active': resizingCorner === 'br' }" @mousedown="onResizeCornerStart('br', $event)" />
    </template>
  </div>
</template>

<style scoped>
.fe {
  position: absolute;
  display: flex;
  flex-direction: column;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  z-index: 40;
  overflow: hidden;
}

.fe--full {
  position: static;
  inset: 0;
  width: 100%;
  height: 100%;
  border-radius: 0;
}

.fe--bottom {
  position: static;
  width: 100%;
  height: 360px;
  border-radius: 0;
  border-left: none;
  border-right: none;
  border-bottom: none;
}

.fe__drag {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 5px;
  cursor: ns-resize;
  z-index: 3;
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
}

.fe__resize-x {
  position: absolute;
  top: 0;
  right: -4px;
  width: 8px;
  height: 100%;
  cursor: ew-resize;
  z-index: 1;
}

.fe__resize-x--left {
  right: auto;
  left: -4px;
}

.fe__resize-y {
  position: absolute;
  left: 0;
  width: 100%;
  height: 8px;
  cursor: ns-resize;
  z-index: 1;
}

.fe__resize-y--bottom {
  bottom: -4px;
}

.fe__corner {
  position: absolute;
  width: 14px;
  height: 14px;
  z-index: 2;
}

.fe__corner--tl {
  top: -4px;
  left: -4px;
  cursor: nwse-resize;
}

.fe__corner--tr {
  top: -4px;
  right: -4px;
  cursor: nesw-resize;
}

.fe__corner--bl {
  bottom: -4px;
  left: -4px;
  cursor: nesw-resize;
}

.fe__corner--br {
  bottom: -4px;
  right: -4px;
  cursor: nwse-resize;
}

.fe__header {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
  cursor: grab;
}

.fe__title {
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-bold);
}

.fe__header-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.fe__header-spacer {
  flex: 1;
}

.fe__close {
  font-size: var(--font-size-xl);
  color: var(--color-text-muted);
}

.fe__full {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-right: var(--space-2);
  color: var(--color-text-muted);
}

.fe__full:hover,
.fe__close:hover {
  color: var(--color-text);
}

.fe__body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.fe__tree-col {
  width: 220px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.fe__tree {
  flex: 1;
  min-height: 0;
}

.fe__scope {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-3);
  border-bottom: 1px solid var(--color-border);
  border-right: 1px solid var(--color-border);
  font-size: var(--font-size-xs);
}

.fe__scope-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fe__scope-notice {
  margin: 0;
  padding: var(--space-1) var(--space-3);
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  border-bottom: 1px solid var(--color-border);
  border-right: 1px solid var(--color-border);
}
</style>
